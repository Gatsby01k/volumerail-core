// Payout lifecycle (T1-T4): reserve, dispatch commitment, send authorization, transport outcome,
// execution and fee evidence; cancellation, hold expiry, unknown outcomes, epochs and pause.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  admin, assertBookIntegrity, beneficiary, dispatch, executed, fee, journals, merchantWorld, nonZero, notExecuted,
  outboxTypes, payout, prefund, provisioner, rejectsWith, resume, row, sleep, uid,
} from './harness.ts';

const order = (id: string) => row<{ state: string; has_financial_exception: boolean; cancel_requested_at: Date | null }>(
  'SELECT state, has_financial_exception, cancel_requested_at FROM vr.payment_order WHERE order_id = $1', [id]);
const reservation = (orderId: string) => row<{
  principal_state: string; fee_state: string; fee_consumed: string | null; fee_released: string | null; fee_excess: string | null;
}>('SELECT principal_state, fee_state, fee_consumed::text, fee_released::text, fee_excess::text FROM vr.reservation WHERE order_id = $1',
  [orderId]);
const instruction = (id: string) => row<{ state: string; payload: Record<string, unknown>; payload_digest: string }>(
  'SELECT state, payload, payload_digest FROM vr.execution_instruction WHERE instruction_id = $1', [id]);

describe('payout lifecycle', () => {
  test('reserve -> dispatch -> send -> ack -> executed -> fee posts J05, J06, J07, J08, J09 with exact balances', async () => {
    const w = await merchantWorld();
    await prefund(w, '10000');
    const p = await payout(w, { amount: '1000', feeCap: '50' });
    assert.equal(p.state, 'RESERVED');
    assert.deepEqual(await nonZero(w.book), { P100: 8950n, P120: 1050n, M200: 8950n, M220: 1050n });

    const committed = await w.gateway.call<{ state: string; replayed: boolean }>('commit_dispatch', [p.instruction_id]);
    assert.deepEqual([committed.state, committed.replayed], ['DISPATCH_COMMITTED', false]);
    assert.deepEqual(await nonZero(w.book), { P100: 8950n, P120: 50n, P130: 1000n, M200: 8950n, M220: 50n, M230: 1000n });

    const send = await w.gateway.call<{ payload: Record<string, unknown>; provider_execution_id: string }>('authorize_send', [p.instruction_id]);
    const ins = await instruction(p.instruction_id);
    assert.deepEqual(send.payload, ins.payload, 'the gateway sends exactly the persisted payload');
    assert.equal(send.provider_execution_id, p.provider_execution_id);
    assert.equal(send.payload.amount, '1000');
    assert.equal(send.payload.fee_cap, '50');

    await w.gateway.call('record_dispatch_outcome', [p.instruction_id, 'ACKNOWLEDGED']);
    assert.equal((await order(p.order_id)).state, 'PROCESSING');
    assert.deepEqual(await nonZero(w.book), { P100: 8950n, P120: 50n, P130: 1000n, M200: 8950n, M220: 50n, M230: 1000n },
      'an acknowledgement is not execution');

    const ex = await executed(w, p.provider_execution_id, '1000');
    assert.equal(ex.outcome, 'EXECUTED');
    assert.equal((await order(p.order_id)).state, 'EXECUTED');
    assert.deepEqual(await nonZero(w.book), { P100: 8950n, P120: 50n, M200: 8950n, M220: 50n });

    const f = await fee(w, p.provider_execution_id, '30');
    assert.deepEqual([f.outcome, f.consumed, f.released, f.excess], ['FEE_RESOLVED', '30', '20', '0']);
    assert.deepEqual(await nonZero(w.book), { P100: 8970n, M200: 8970n });
    assert.deepEqual(await reservation(p.order_id),
      { principal_state: 'CONSUMED', fee_state: 'RESOLVED', fee_consumed: '30', fee_released: '20', fee_excess: '0' });
    assert.deepEqual((await journals(w.book)).map((j) => j.journal_kind), ['J01', 'J05', 'J06', 'J07', 'J08', 'J09']);
    assert.deepEqual(await outboxTypes(w.tenant, p.order_id),
      ['order.reserved', 'order.dispatch_committed', 'order.send_authorized', 'order.processing', 'order.executed', 'fee.resolved']);
    await assertBookIntegrity(w.book);
  });

  test('cancel before dispatch releases principal and the whole fee cap once; the instruction can never be sent', async () => {
    const w = await merchantWorld();
    await prefund(w, '5000');
    const p = await payout(w, { amount: '1200', feeCap: '40' });
    const c1 = await w.api.call<{ state: string; replayed: boolean }>('cancel_order', [p.order_id]);
    assert.deepEqual([c1.state, c1.replayed], ['CANCELLED', false]);
    const c2 = await w.api.call<{ replayed: boolean }>('cancel_order', [p.order_id]);
    assert.equal(c2.replayed, true);
    assert.deepEqual(await nonZero(w.book), { P100: 5000n, M200: 5000n });
    assert.deepEqual(await reservation(p.order_id),
      { principal_state: 'RELEASED', fee_state: 'RESOLVED', fee_consumed: '0', fee_released: '40', fee_excess: '0' });
    await rejectsWith(w.gateway.call('commit_dispatch', [p.instruction_id]), 'VR412', /cancelled before dispatch/);
    await rejectsWith(w.gateway.call('authorize_send', [p.instruction_id]), 'VR412');
    assert.equal((await journals(w.book, 'R05')).length, 1);
    await assertBookIntegrity(w.book);
  });

  test('cancel after dispatch commitment is only recorded; principal waits for evidence, fee cap for fee evidence', async () => {
    const w = await merchantWorld();
    await prefund(w, '5000');
    const p = await payout(w, { amount: '1000', feeCap: '25' });
    await dispatch(w, p.instruction_id, null);
    const c = await w.api.call<{ state: string; cancellation: string }>('cancel_order', [p.order_id]);
    assert.deepEqual([c.state, c.cancellation], ['DISPATCH_COMMITTED', 'REQUESTED']);
    const o = await order(p.order_id);
    assert.equal(o.state, 'DISPATCH_COMMITTED');
    assert.ok(o.cancel_requested_at);
    assert.deepEqual(await nonZero(w.book), { P100: 3975n, P120: 25n, P130: 1000n, M200: 3975n, M220: 25n, M230: 1000n });

    const ne = await notExecuted(w, p.provider_execution_id);
    assert.equal(ne.outcome, 'NOT_EXECUTED');
    assert.deepEqual(await nonZero(w.book), { P100: 4975n, P120: 25n, M200: 4975n, M220: 25n }, 'fee cap stays held');
    assert.deepEqual(await reservation(p.order_id),
      { principal_state: 'RELEASED', fee_state: 'HELD', fee_consumed: null, fee_released: null, fee_excess: null });
    const again = await notExecuted(w, p.provider_execution_id);
    assert.equal(again.replayed, true);

    await fee(w, p.provider_execution_id, '0');
    assert.deepEqual(await nonZero(w.book), { P100: 5000n, M200: 5000n });
    const replay = await fee(w, p.provider_execution_id, '0');
    assert.equal(replay.replayed, true);
    await rejectsWith(w.api.call('cancel_order', [p.order_id]), 'VR412', /final result/);
    await assertBookIntegrity(w.book);
  });

  test('a pre-dispatch hold expires exactly once; dispatch-committed or unknown authority never expires', async () => {
    const w = await merchantWorld();
    await prefund(w, '5000');
    const expiring = await payout(w, { amount: '700', feeCap: '10', holdSeconds: 1 });
    const unknown = await payout(w, { amount: '800', feeCap: '10', holdSeconds: 1 });
    await dispatch(w, unknown.instruction_id, 'UNKNOWN');
    await rejectsWith(w.gateway.call('expire_hold', [expiring.instruction_id]), 'VR412', /not expired/);
    await sleep(1200);

    await rejectsWith(w.gateway.call('commit_dispatch', [expiring.instruction_id]), 'VR412', /expired/);
    const e1 = await w.gateway.call<{ replayed: boolean }>('expire_hold', [expiring.instruction_id]);
    const e2 = await w.gateway.call<{ replayed: boolean }>('expire_hold', [expiring.instruction_id]);
    assert.deepEqual([e1.replayed, e2.replayed], [false, true]);
    assert.equal((await order(expiring.order_id)).state, 'CANCELLED');

    await rejectsWith(w.gateway.call('expire_hold', [unknown.instruction_id]), 'VR412', /only a pre-dispatch hold/);
    assert.equal((await order(unknown.order_id)).state, 'UNKNOWN');
    assert.deepEqual(await nonZero(w.book), { P100: 4190n, P120: 10n, P130: 800n, M200: 4190n, M220: 10n, M230: 800n });
    assert.deepEqual(await outboxTypes(w.tenant, expiring.order_id), ['order.reserved', 'order.hold_expired']);
    await assertBookIntegrity(w.book);
  });

  test('idempotency: same key and request replays, same key with another request conflicts, merchant ref is unique', async () => {
    const w = await merchantWorld();
    await prefund(w, '5000');
    const ben = await beneficiary(w);
    const key = `idem-${uid()}`;
    const ref = `ref-${uid()}`;
    const first = await payout(w, { amount: '300', feeCap: '3', beneficiary: ben, idemKey: key, merchantRef: ref });
    const second = await payout(w, { amount: '300', feeCap: '3', beneficiary: ben, idemKey: key, merchantRef: ref });
    assert.equal(first.replayed, false);
    assert.equal(second.replayed, true);
    assert.equal(second.order_id, first.order_id);
    assert.equal(second.instruction_id, first.instruction_id);
    await rejectsWith(payout(w, { amount: '301', feeCap: '3', beneficiary: ben, idemKey: key, merchantRef: ref }), 'VR409', /different/);
    await rejectsWith(payout(w, { amount: '300', feeCap: '3', beneficiary: ben, merchantRef: ref }), 'VR409', /merchant reference/);
    assert.equal((await journals(w.book, 'J05')).length, 1);
    await rejectsWith(payout(w, { amount: '300', idemKey: 'short' }), 'VR422');
  });

  test('unknown transport outcome keeps the reservation; later evidence resolves it', async () => {
    const w = await merchantWorld();
    await prefund(w, '3000');
    const p = await payout(w, { amount: '1000', feeCap: '20' });
    await rejectsWith(w.gateway.call('record_dispatch_outcome', [p.instruction_id, 'ACKNOWLEDGED']), 'VR412', /no dispatch commitment/);
    await w.gateway.call('commit_dispatch', [p.instruction_id]);
    await rejectsWith(w.gateway.call('record_dispatch_outcome', [p.instruction_id, 'UNKNOWN']), 'VR412', /send authorization/);
    await w.gateway.call('authorize_send', [p.instruction_id]);
    await w.gateway.call('record_dispatch_outcome', [p.instruction_id, 'UNKNOWN']);
    assert.equal((await order(p.order_id)).state, 'UNKNOWN');
    await w.gateway.call('record_dispatch_outcome', [p.instruction_id, 'ACKNOWLEDGED']);
    assert.equal((await order(p.order_id)).state, 'PROCESSING');
    await rejectsWith(w.gateway.call('record_dispatch_outcome', [p.instruction_id, 'EXECUTED']), 'VR422');
    await executed(w, p.provider_execution_id, '1000');
    const late = await w.gateway.call<{ ignored: boolean }>('record_dispatch_outcome', [p.instruction_id, 'UNKNOWN']);
    assert.equal(late.ignored, true, 'a late transport outcome cannot reopen a final result');
    await fee(w, p.provider_execution_id, '20');
    assert.deepEqual(await nonZero(w.book), { P100: 1980n, M200: 1980n });
    await assertBookIntegrity(w.book);
  });

  test('the authority epoch fences instructions prepared or committed under an older epoch', async () => {
    const w = await merchantWorld();
    await prefund(w, '5000');
    const prepared = await payout(w, { amount: '100' });
    const committed = await payout(w, { amount: '200' });
    await w.gateway.call('commit_dispatch', [committed.instruction_id]);
    const prov = await provisioner();
    await prov.call('prov_advance_epoch');
    await rejectsWith(w.gateway.call('commit_dispatch', [prepared.instruction_id]), 'VR423', /epoch/);
    await rejectsWith(w.gateway.call('authorize_send', [committed.instruction_id]), 'VR423', /epoch/);
    // The fenced reservation is released by cancellation; the committed one waits for evidence.
    await w.api.call('cancel_order', [prepared.order_id]);
    await notExecuted(w, committed.provider_execution_id);
    const fresh = await payout(w, { amount: '300' });
    await dispatch(w, fresh.instruction_id);
    assert.equal((await order(fresh.order_id)).state, 'PROCESSING');
    await assertBookIntegrity(w.book);
  });

  test('pause blocks new reservations, dispatch and sends; it reports committed authority; evidence still applies', async () => {
    const w = await merchantWorld();
    await prefund(w, '5000');
    const inflight = await payout(w, { amount: '1000' });
    await w.gateway.call('commit_dispatch', [inflight.instruction_id]);
    const held = await payout(w, { amount: '400' });

    const pause = await w.ops.call<{ execution_state: string; committed_unresolved: { instruction_id: string }[]; held_principal: string; changed: boolean }>(
      'pause_tenant', ['incident 42: processor degraded']);
    assert.equal(pause.execution_state, 'PAUSED');
    assert.equal(pause.changed, true);
    assert.deepEqual(pause.committed_unresolved.map((x) => x.instruction_id), [inflight.instruction_id]);
    assert.equal(pause.held_principal, '400');
    assert.equal((await w.ops.call<{ changed: boolean }>('pause_tenant', ['again'])).changed, false);

    await rejectsWith(payout(w, { amount: '1' }), 'VR423', /paused/);
    await rejectsWith(w.gateway.call('commit_dispatch', [held.instruction_id]), 'VR423', /paused/);
    await rejectsWith(w.gateway.call('authorize_send', [inflight.instruction_id]), 'VR423', /paused/);
    await w.api.call('cancel_order', [held.order_id]);
    const ex = await executed(w, inflight.provider_execution_id, '1000');
    assert.equal(ex.outcome, 'EXECUTED', 'evidence for committed authority is still recognised while paused');

    // Resuming takes two people (0013): operations proposes, a different person in finance approves.
    await resume(w);
    const after = await payout(w, { amount: '10' });
    assert.equal(after.state, 'RESERVED');
    const t = await row<{ control_version: string }>('SELECT control_version::text FROM vr.tenant WHERE tenant_id = $1', [w.tenant]);
    assert.equal(t.control_version, '4', 'the pause, the pause while paused, the resume');
    assert.deepEqual((await admin.query('SELECT event_type FROM vr.outbox WHERE aggregate_id = $1 ORDER BY outbox_id', [w.tenant]))
      .rows.map((r) => r.event_type), ['tenant.paused', 'tenant.paused', 'tenant.resumed']);
    await assertBookIntegrity(w.book);
  });
});
