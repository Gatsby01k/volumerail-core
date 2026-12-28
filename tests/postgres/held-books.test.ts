// A book is held for what changes its money, and by nobody else (0053): the outcome of a send, and evidence of what is recorded
// already, do not wait for it. What they answer is what they would have answered while they held it, and the rows of a payment
// are still taken in one order by all.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Command, Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, approveResume, assertBookIntegrity, beneficiary, bound, collect, dispatch, executed, financeFor, journalsOf, merchantWorld,
  observe, orderState, orderStates, outboxTypes, payout, prefund, proposeResume, rejectsWith, scalar, settle, sha, uid, uuid,
  waitsForLock, type MerchantWorld, type ObservationInput,
} from './harness.ts';

type Answer = Record<string, unknown>;
const LOCK_TIMEOUT = '55P03';

/** Runs something while another transaction holds these rows. */
async function whileHeld<T>(sql: string, params: unknown[], run: () => Promise<T>): Promise<T> {
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    assert.equal((await c.query(`${sql} FOR UPDATE`, params)).rowCount, 1);
    return await run();
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}
const kinds = async (order: string): Promise<string[]> => (await journalsOf(admin, order)).map((j) => j.split(' ')[0]!);
const bookHeld = <T>(w: MerchantWorld, run: () => Promise<T>): Promise<T> =>
  whileHeld('SELECT 1 FROM vr.book WHERE book_id = $1', [w.book], run);
/** A login that gives up when it has to wait. */
const impatient = (w: MerchantWorld, purpose: 'gateway' | 'reconciliation'): Promise<Kernel> =>
  bound(purpose, w.tenant, null, { beforeCommand: async (c) => { await c.query(`SET LOCAL lock_timeout = '500ms'`); } });

describe('who holds a book', { concurrency: 4 }, () => {
  test('evidence of what is recorded already is answered while the book is held, just as it is by whoever waited for the book', async () => {
    const w = await merchantWorld();
    await prefund(w, '10000');
    const collected = await collect(w, '500');
    const [paid, other] = [await payout(w, { amount: '100', feeCap: '5' }), await payout(w, { amount: '200', feeCap: '5' })];
    for (const p of [paid, other]) await dispatch(w, p.instruction_id);
    const quick = await impatient(w, 'reconciliation');
    const credit = { movementRef: `credit-${uid()}`, payerRef: sha('payer'), amount: '70' };
    const evidence: [Command, ObservationInput, Answer][] = [
      ['recognize_prefund', { assertion: 'PREFUND_RECEIPT', amount: '40', movementRef: `prefund-${uid()}` }, {}],
      ['recognize_collection', { assertion: 'COLLECTION_CREDIT', ...credit }, {}],
      ['recognize_collection_fee', { assertion: 'COLLECTION_FEE', amount: '2', movementRef: `fee-${uid()}`,
                                     relatedMovementRef: collected.movementRef }, { outcome: 'ALREADY_RECORDED' }],
      ['recognize_execution', { assertion: 'EXECUTED', amount: '100', movementRef: `exec-${uid()}`,
                                providerExecutionId: paid.provider_execution_id },
        { outcome: 'ALREADY_RECORDED', classification: 'EXECUTION', order_id: paid.order_id }],
      ['recognize_fee', { assertion: 'FEE', amount: '3', movementRef: `fee-${uid()}`, providerExecutionId: paid.provider_execution_id },
        { outcome: 'ALREADY_RECORDED', order_id: paid.order_id }],
      // What the books do not explain is recorded too, and stops the book.
      ['recognize_execution', { assertion: 'EXECUTED', amount: '201', movementRef: `exec-${uid()}`,
                                providerExecutionId: other.provider_execution_id },
        { outcome: 'ALREADY_RECORDED', classification: 'EXCEPTION', order_id: other.order_id }],
      ['recognize_execution', { assertion: 'EXECUTED', amount: '9', movementRef: `exec-${uid()}`, providerExecutionId: uuid() },
        { outcome: 'ALREADY_RECORDED', classification: 'EXCEPTION', order_id: null }],
      ['recognize_fee', { assertion: 'FEE', amount: '1', movementRef: `fee-${uid()}`, providerExecutionId: uuid() },
        { outcome: 'ALREADY_RECORDED' }],
    ];
    for (const [command, said, expected] of evidence) {
      // Twice at the same time: the second one waits for the book, and finds there what the first one recorded.
      const [first, second] = [await observe(w, said), await observe(w, { ...said, source: 'STATEMENT' })];
      let after: Promise<Answer> | undefined;
      const slow = await bound('reconciliation', w.tenant, null, {
        beforeCommit: async () => {
          after = w.recon.call<Answer>(command, [second]);
          await waitsForLock(w.recon);
        },
      });
      const recorded = await slow.call<Answer>(command, [first]);
      const waited = await after!;
      assert.deepEqual([recorded.replayed, waited.replayed, waited.journal_id === undefined], [false, true, false], command);
      const third = await observe(w, { ...said, source: 'STATEMENT' });
      const meanwhile = await bookHeld(w, () => quick.call<Answer>(command, [third]));
      assert.deepEqual(meanwhile, waited, command);
      assert.deepEqual(Object.fromEntries(Object.keys(expected).map((k) => [k, meanwhile[k]])), expected, command);
    }

    // What says anything else is for the book to decide, and so is what is new.
    const [prefunded, charged, execution, unexplained] = [0, 2, 3, 6].map((i) => evidence[i]![1]) as [
      ObservationInput, ObservationInput, ObservationInput, ObservationInput];
    const decided: [Command, ObservationInput, string][] = [
      ['recognize_prefund', { ...prefunded, amount: '41' }, 'VR409'],
      ['recognize_prefund', { ...prefunded, asset: 'FIAT:PEN' }, 'VR422'],
      ['recognize_prefund', { ...prefunded, movementRef: `prefund-${uid()}` }, 'nothing'],
      ['recognize_collection', { assertion: 'COLLECTION_CREDIT', ...credit, payerRef: sha('another payer') }, 'VR409'],
      ['recognize_execution', { ...execution, amount: '99' }, 'VR409'],
      ['recognize_execution', { ...execution, asset: 'FIAT:PEN' }, 'VR422'],
      ['recognize_execution', { ...execution, providerExecutionId: other.provider_execution_id }, 'VR409'],
      ['recognize_fee', { ...execution, assertion: 'FEE' }, 'VR409'],
      ['recognize_execution', { ...unexplained, providerExecutionId: uuid() }, 'VR409'],
      ['recognize_collection_fee', { ...charged, relatedMovementRef: credit.movementRef }, 'VR409'],
    ];
    for (const [command, said, code] of decided) {
      const what = `${command} ${JSON.stringify(said)}`;
      const o = await observe(w, { ...said, source: 'STATEMENT' });
      await rejectsWith(bookHeld(w, () => quick.call(command, [o])), LOCK_TIMEOUT);
      if (code === 'nothing') assert.equal((await quick.call<Answer>(command, [o])).replayed, false, what);
      else await rejectsWith(quick.call(command, [o]), code);
    }
    await assertBookIntegrity(w.book);
  });

  test('the outcome of a send is recorded while the book is held, and what changes money waits', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const [p, q] = [await payout(w, { amount: '100' }), await payout(w, { amount: '200' })];
    for (const x of [p, q]) await dispatch(w, x.instruction_id, null);
    const quick = await impatient(w, 'gateway');
    await bookHeld(w, async () => {
      for (const [outcome, replayed] of [['UNKNOWN', false], ['UNKNOWN', true], ['ACKNOWLEDGED', false]] as const) {
        assert.deepEqual(await quick.call('record_dispatch_outcome', [p.instruction_id, outcome]),
          { instruction_id: p.instruction_id, state: outcome, replayed });
      }
      await rejectsWith(quick.call('authorize_send', [q.instruction_id, `send-${uid()}`]), LOCK_TIMEOUT);
    });
    assert.deepEqual([await orderState(p.order_id), await orderState(q.order_id)], ['PROCESSING', 'DISPATCH_COMMITTED']);
    const stranger = await merchantWorld();
    await rejectsWith(stranger.gateway.call('record_dispatch_outcome', [p.instruction_id, 'UNKNOWN']), 'VR403');
    await assertBookIntegrity(w.book);
  });

  test('the outcome of a send and the result of the payment wait for each other, and the result stands', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const [p, q] = [await payout(w, { amount: '100' }), await payout(w, { amount: '200' })];
    for (const x of [p, q]) await dispatch(w, x.instruction_id, null);

    // The result comes first. The report of the send finds the payment executed.
    let late: Promise<Answer> | undefined;
    const slowResult = await bound('reconciliation', w.tenant, null, {
      beforeCommit: async () => {
        late ??= w.gateway.call<Answer>('record_dispatch_outcome', [p.instruction_id, 'UNKNOWN']);
        await waitsForLock(w.gateway);
      },
    });
    const obs = await observe(w, { assertion: 'EXECUTED', amount: '100', movementRef: `exec-${uid()}`, providerExecutionId: p.provider_execution_id });
    assert.equal((await slowResult.call<Answer>('recognize_execution', [obs])).outcome, 'EXECUTED');
    assert.deepEqual(await late, { instruction_id: p.instruction_id, state: 'EXECUTED', ignored: true });

    // The report comes first. The result waits for it, and ends the payment.
    let result: Promise<Answer> | undefined;
    const slowReport = await bound('gateway', w.tenant, null, {
      beforeCommit: async () => {
        result ??= executed(w, q.provider_execution_id, '200');
        await waitsForLock(w.recon);
      },
    });
    assert.equal((await slowReport.call<Answer>('record_dispatch_outcome', [q.instruction_id, 'UNKNOWN'])).state, 'UNKNOWN');
    assert.equal((await result!).outcome, 'EXECUTED');
    assert.deepEqual([await orderStates(admin, p.order_id), await orderStates(admin, q.order_id)].map((s) => [s.order, s.instruction]),
      [['EXECUTED', 'EXECUTED'], ['EXECUTED', 'EXECUTED']]);
    await assertBookIntegrity(w.book);
  });

  test('the rows of a payment are taken in one order: while it waits for the order, the report of a send holds nothing', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const p = await payout(w, { amount: '100' });
    await dispatch(w, p.instruction_id, null);
    let report: Promise<Answer> | undefined;
    await whileHeld('SELECT 1 FROM vr.payment_order WHERE order_id = $1', [p.order_id], async () => {
      report = w.gateway.call<Answer>('record_dispatch_outcome', [p.instruction_id, 'ACKNOWLEDGED']);
      await waitsForLock(w.gateway);
      const free = await scalar<number>(
        'SELECT count(*)::int FROM (SELECT 1 FROM vr.execution_instruction WHERE instruction_id = $1 FOR UPDATE SKIP LOCKED) i', [p.instruction_id]);
      assert.equal(free, 1, 'the report of a send holds the instruction while it waits for the order');
    });
    assert.equal((await report!).state, 'ACKNOWLEDGED');
  });

  test('all that can happen to a payment at once: nothing waits in a circle, and every payment ends as its evidence says', async () => {
    const w = await merchantWorld({ poolMax: 10 });
    await prefund(w, '100000');
    const ben = await beneficiary(w);
    const [gateway, recon, api] = [await bound('gateway', w.tenant, null, { maxAttempts: 1 }),
      await bound('reconciliation', w.tenant, null, { maxAttempts: 1 }), await bound('api', w.tenant, null, { maxAttempts: 1 })];
    const paid = await Promise.all(Array.from({ length: 24 }, (_, i) => payout(w, { amount: String(100 + i), feeCap: '5', beneficiary: ben })));
    for (const p of paid) await dispatch(w, p.instruction_id, null);
    const evidence = await Promise.all(paid.map(async (p, i) => ({
      executed: i % 3 === 2 ? null : await observe(w, { assertion: 'EXECUTED', amount: String(100 + i), movementRef: `exec-${uid()}`,
                                                        providerExecutionId: p.provider_execution_id }),
      rejected: i % 3 !== 2 ? null : await observe(w, { assertion: 'NO_EXECUTION', providerExecutionId: p.provider_execution_id }),
      fee: await observe(w, { assertion: 'FEE', amount: '3', movementRef: `fee-${uid()}`, providerExecutionId: p.provider_execution_id }),
    })));
    const r = await settle(paid.flatMap((p, i) => {
      const e = evidence[i]!;
      const result = e.executed ? ['recognize_execution', e.executed] as const : ['recognize_no_execution', e.rejected!] as const;
      return [
        gateway.call('record_dispatch_outcome', [p.instruction_id, i % 2 ? 'ACKNOWLEDGED' : 'UNKNOWN']),
        recon.call(result[0], [result[1]]), recon.call(result[0], [result[1]]),
        gateway.call('record_dispatch_outcome', [p.instruction_id, 'UNKNOWN']),
        recon.call('recognize_fee', [e.fee]),
        gateway.call('authorize_send', [p.instruction_id, `send-${uid()}`]),
        api.call('cancel_order', [p.order_id]),
      ];
    }));
    // A payment that has ended is not sent again. Nothing else is refused.
    assert.deepEqual([...new Set(r.errors.map((e) => e.code))].filter((c) => c !== 'VR412'), [], r.errors.map((e) => e.message).join('\n'));
    assert.deepEqual(await Promise.all(paid.map((p) => orderState(p.order_id))), paid.map((_, i) => (i % 3 === 2 ? 'NOT_EXECUTED' : 'EXECUTED')));
    await assertBookIntegrity(w.book);
  });
});

describe('the commit of a dispatch hands out the first send', { concurrency: 4 }, () => {
  test('with a send key it commits the dispatch and answers as authorize_send does, also when it is asked again', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const [p, q] = [await payout(w, { amount: '100' }), await payout(w, { amount: '100' })];
    const key = `send-${uid()}`;
    const answer = await w.gateway.call<Answer>('commit_dispatch', [p.instruction_id, key]);
    await w.gateway.call('commit_dispatch', [q.instruction_id]);
    const apart = await w.gateway.call<Answer>('authorize_send', [q.instruction_id, `send-${uid()}`]);
    assert.deepEqual(Object.keys(answer).sort(), Object.keys(apart).sort());
    assert.deepEqual([answer.exchange, answer.authorized, answer.replayed, (answer.payload as Answer).instruction_id],
      [1, true, false, p.instruction_id]);
    // What is left behind is the same, too.
    const [one, two] = [p, q].map(async (x) => ({ states: await orderStates(admin, x.order_id), journals: await kinds(x.order_id),
      events: await outboxTypes(w.tenant, x.order_id) }));
    assert.deepEqual(await one, await two);

    // The same key again gets the same answer, from either command. Another one asks for a second send.
    for (const command of ['commit_dispatch', 'authorize_send'] as const) {
      assert.deepEqual(await w.gateway.call(command, [p.instruction_id, key]), { ...answer, replayed: true });
    }
    assert.equal((await w.gateway.call<Answer>('commit_dispatch', [p.instruction_id, `send-${uid()}`])).exchange, 2);
    await w.gateway.call('record_dispatch_outcome', [p.instruction_id, 'ACKNOWLEDGED']);
    await rejectsWith(w.gateway.call('commit_dispatch', [p.instruction_id, key]), 'VR412', /not ACKNOWLEDGED/);
    assert.deepEqual(await w.gateway.call('commit_dispatch', [p.instruction_id]),
      { instruction_id: p.instruction_id, state: 'ACKNOWLEDGED', provider_execution_id: p.provider_execution_id, replayed: true });
    await assertBookIntegrity(w.book);
  });

  test('gateways that ask at the same time under one key share one send; under keys of their own each asks for a send', async () => {
    const w = await merchantWorld({ poolMax: 10 });
    await prefund(w, '1000');
    const [p, q] = [await payout(w, { amount: '100' }), await payout(w, { amount: '200' })];
    const key = `send-${uid()}`;
    const same = await Promise.all(Array.from({ length: 6 }, () => w.gateway.call<Answer>('commit_dispatch', [p.instruction_id, key])));
    assert.deepEqual(same.map((a) => a.exchange), [1, 1, 1, 1, 1, 1]);
    assert.equal(same.filter((a) => !a.replayed).length, 1);
    const own = await Promise.all(Array.from({ length: 3 }, () => w.gateway.call<Answer>('commit_dispatch', [q.instruction_id, `send-${uid()}`])));
    assert.deepEqual(own.map((a) => a.exchange).sort(), [1, 2, 3]);
    for (const x of [p, q]) assert.deepEqual(await kinds(x.order_id), ['J05', 'J06']);
    await assertBookIntegrity(w.book);
  });

  test('what is refused commits nothing, and a stop holds for whoever asks again', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const [p, q] = [await payout(w, { amount: '100' }), await payout(w, { amount: '200' })];
    await rejectsWith(w.gateway.call('commit_dispatch', [p.instruction_id, 'short']), 'VR422');
    assert.equal(await orderState(p.order_id), 'RESERVED');
    const key = `send-${uid()}`;
    await w.gateway.call('commit_dispatch', [p.instruction_id, key]);
    await w.ops.call('pause_tenant', ['the merchant asked for it']);
    for (const x of [p, q]) await rejectsWith(w.gateway.call('commit_dispatch', [x.instruction_id, key]), 'VR423', /paused/);
    assert.deepEqual([await orderState(p.order_id), await orderState(q.order_id)], ['DISPATCH_COMMITTED', 'RESERVED']);
    const f = await financeFor(w.tenant);
    await approveResume(f.checkerB, await proposeResume(w));
    assert.equal((await w.gateway.call<Answer>('commit_dispatch', [p.instruction_id, key])).replayed, true);
    await assertBookIntegrity(w.book);
  });
});
