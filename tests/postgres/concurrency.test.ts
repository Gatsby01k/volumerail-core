// Concurrency on a real PostgreSQL: atomic reservations, one effect per identity under races,
// dispatch-vs-cancel, callback-vs-poller, and a mixed load that must stay exactly consistent.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  admin, assertBookIntegrity, beneficiary, dispatch, executed, fee, journals, merchantWorld, nonZero, observe, payout,
  prefund, rejectsWith, row, settle, uid,
} from './harness.ts';

describe('concurrency', () => {
  test('40 concurrent reservations against one balance: exactly the fundable ones succeed, nothing overdraws', async () => {
    const w = await merchantWorld({ poolMax: 25 });
    await prefund(w, '10000');
    const ben = await beneficiary(w);
    const r = await settle(Array.from({ length: 40 }, () => payout(w, { amount: '600', feeCap: '0', beneficiary: ben })));
    assert.equal(r.ok.length, 16);
    assert.equal(r.errors.length, 24);
    assert.ok(r.errors.every((e) => e.code === 'VR402'), `unexpected errors: ${r.errors.map((e) => e.code).join(',')}`);
    assert.deepEqual(await nonZero(w.book), { P100: 400n, P120: 9600n, M200: 400n, M220: 9600n });
    assert.equal((await journals(w.book, 'J05')).length, 16);
    await assertBookIntegrity(w.book);
  });

  test('20 concurrent requests with one idempotency key create one order', async () => {
    const w = await merchantWorld({ poolMax: 20 });
    await prefund(w, '10000');
    const ben = await beneficiary(w);
    const key = `idem-${uid()}`;
    const ref = `ref-${uid()}`;
    const r = await settle(Array.from({ length: 20 }, () =>
      payout(w, { amount: '250', feeCap: '5', beneficiary: ben, idemKey: key, merchantRef: ref })));
    assert.equal(r.errors.length, 0, r.errors.map((e) => e.message).join('\n'));
    assert.equal(new Set(r.ok.map((x) => x.order_id)).size, 1);
    assert.equal(r.ok.filter((x) => !x.replayed).length, 1);
    assert.equal((await journals(w.book, 'J05')).length, 1);
    assert.deepEqual(await nonZero(w.book), { P100: 9745n, P120: 255n, M200: 9745n, M220: 255n });
  });

  test('10 concurrent dispatch commitments of one instruction post J06 once', async () => {
    const w = await merchantWorld({ poolMax: 10 });
    await prefund(w, '2000');
    const p = await payout(w, { amount: '900', feeCap: '9' });
    const r = await settle(Array.from({ length: 10 }, () =>
      w.gateway.call<{ replayed: boolean; state: string }>('commit_dispatch', [p.instruction_id])));
    assert.equal(r.errors.length, 0);
    assert.equal(r.ok.filter((x) => !x.replayed).length, 1);
    assert.equal((await journals(w.book, 'J06')).length, 1);
    const sends = await settle(Array.from({ length: 10 }, () =>
      w.gateway.call<{ replayed: boolean }>('authorize_send', [p.instruction_id, 'one-send-of-one-gateway'])));
    assert.equal(sends.ok.filter((x) => !x.replayed).length, 1);
    await assertBookIntegrity(w.book);
  });

  test('dispatch commitment racing cancellation ends in exactly one outcome, never both', async () => {
    const w = await merchantWorld({ poolMax: 10 });
    await prefund(w, '100000');
    const ben = await beneficiary(w);
    const outcomes = { cancelled: 0, committed: 0 };
    for (let i = 0; i < 20; i++) {
      const p = await payout(w, { amount: '1000', feeCap: '10', beneficiary: ben });
      const [d, c] = await Promise.allSettled([
        w.gateway.call<{ replayed: boolean }>('commit_dispatch', [p.instruction_id]),
        w.api.call<{ state: string; cancellation?: string }>('cancel_order', [p.order_id]),
      ]);
      const state = await row<{ state: string }>('SELECT state FROM vr.payment_order WHERE order_id = $1', [p.order_id]);
      const kinds = (await admin.query<{ journal_kind: string }>(
        `SELECT journal_kind FROM vr.journal WHERE order_id = $1 ORDER BY db_seq`, [p.order_id])).rows.map((x) => x.journal_kind);
      if (state.state === 'CANCELLED') {
        outcomes.cancelled++;
        assert.equal(d.status, 'rejected');
        assert.equal((d as PromiseRejectedResult).reason.code, 'VR412');
        assert.deepEqual(kinds, ['J05', 'R05']);
      } else {
        outcomes.committed++;
        assert.equal(state.state, 'DISPATCH_COMMITTED');
        assert.equal(c.status, 'fulfilled');
        assert.equal((c as PromiseFulfilledResult<{ cancellation?: string }>).value.cancellation, 'REQUESTED');
        assert.deepEqual(kinds, ['J05', 'J06']);
      }
    }
    assert.equal(outcomes.cancelled + outcomes.committed, 20);
    await assertBookIntegrity(w.book);
  });

  test('callback and status poller reporting the same movement concurrently recognise it once', async () => {
    const w = await merchantWorld({ poolMax: 20 });
    await prefund(w, '50000');
    const ben = await beneficiary(w);
    const orders = await Promise.all(Array.from({ length: 10 }, () => payout(w, { amount: '1000', feeCap: '10', beneficiary: ben })));
    for (const p of orders) await dispatch(w, p.instruction_id);
    await Promise.all(orders.map(async (p) => {
      const movementRef = `exec-${uid()}`;
      const results = await Promise.all((['CALLBACK', 'STATUS_QUERY', 'STATEMENT'] as const).map((source) =>
        executed(w, p.provider_execution_id, '1000', { movementRef, source })));
      const fresh = results.filter((r) => r.replayed === false);
      assert.equal(fresh.length, 1, 'exactly one delivery recognises the movement');
      assert.equal(fresh[0]!.outcome, 'EXECUTED');
      assert.ok(results.filter((r) => r.replayed === true).every((r) => r.outcome === 'ALREADY_RECORDED'));
    }));
    assert.equal((await journals(w.book, 'J07')).length, 10);
    assert.deepEqual(await nonZero(w.book), { P100: 39900n, P120: 100n, M200: 39900n, M220: 100n });
    await assertBookIntegrity(w.book);
  });

  test('a redelivered message id with different content is refused; identical redelivery replays', async () => {
    const w = await merchantWorld();
    const messageId = `msg-${uid()}`;
    const movementRef = `pf-${uid()}`;
    const a = await observe(w, { messageId, assertion: 'PREFUND_RECEIPT', amount: '100', movementRef });
    const b = await observe(w, { messageId, assertion: 'PREFUND_RECEIPT', amount: '100', movementRef });
    assert.equal(a, b);
    await rejectsWith(observe(w, { messageId, assertion: 'PREFUND_RECEIPT', amount: '101', movementRef }), 'VR409');
    // The same movement reported with a different amount by another delivery conflicts at recognition.
    await w.recon.call('recognize_prefund', [a]);
    const other = await observe(w, { assertion: 'PREFUND_RECEIPT', amount: '999', movementRef });
    await rejectsWith(w.recon.call('recognize_prefund', [other]), 'VR409', /different facts/);
    assert.deepEqual(await nonZero(w.book), { P100: 100n, M200: 100n });
  });

  test('mixed concurrent load: lifecycles, cancellations, prefunds and fees stay exactly consistent', async () => {
    const w = await merchantWorld({ poolMax: 20 });
    await prefund(w, '30000');
    const ben = await beneficiary(w);
    const expected = { executed: 0n, fees: 0n, prefunds: 30000n };
    const lifecycle = async (i: number) => {
      const amount = BigInt(100 + i * 7);
      const cap = BigInt(i % 5);
      const p = await payout(w, { amount: amount.toString(), feeCap: cap.toString(), beneficiary: ben });
      if (i % 4 === 0) {
        await w.api.call('cancel_order', [p.order_id]);
        return;
      }
      await dispatch(w, p.instruction_id, i % 3 === 0 ? 'UNKNOWN' : 'ACKNOWLEDGED');
      if (i % 4 === 1) {
        const obs = await observe(w, { assertion: 'NO_EXECUTION', providerExecutionId: p.provider_execution_id, source: 'STATUS_QUERY' });
        await w.recon.call('recognize_no_execution', [obs]);
        await fee(w, p.provider_execution_id, '0');
        return;
      }
      await executed(w, p.provider_execution_id, amount.toString());
      const actual = cap === 0n ? 0n : cap - 1n;
      await fee(w, p.provider_execution_id, actual.toString());
      expected.executed += amount;
      expected.fees += actual;
    };
    const extraPrefunds = Array.from({ length: 10 }, async () => {
      await prefund(w, '500');
      expected.prefunds += 500n;
    });
    await Promise.all([...Array.from({ length: 40 }, (_, i) => lifecycle(i)), ...extraPrefunds]);
    const end = expected.prefunds - expected.executed - expected.fees;
    assert.deepEqual(await nonZero(w.book), { P100: end, M200: end });
    const open = await admin.query(`SELECT 1 FROM vr.reservation WHERE book_id = $1 AND (principal_state IN ('HELD', 'IN_FLIGHT') OR fee_state = 'HELD')`, [w.book]);
    assert.equal(open.rowCount, 0, 'every reservation resolved');
    await assertBookIntegrity(w.book);
  });
});
