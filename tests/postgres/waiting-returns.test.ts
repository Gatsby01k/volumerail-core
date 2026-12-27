// The return of a payment that two people still have to post (0050). The processor's statement shows it and the books do not
// have it yet, so the two do not match, and that alone stops nothing. A line that no case explains exactly stops the book as
// before, and so does a return whose evidence finance rejects.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  admin, approveUnfreeze, assertBookIntegrity, compareStatement, executed, executedPayout, exportStatement, financeFor,
  merchantWorld, payout, prefund, proposeUnfreeze, rejectsWith, reportReturn, scalar, settle, uid, uuid,
  type Compared, type Debited, type Exported, type FinancePair, type MerchantWorld, type Proposed, type ReversalCase, type StatementLine,
} from './harness.ts';

/** A merchant with a payment of 1000 that came back in part: the line of the return, and its evidence from the statement. */
async function world(source: 'STATEMENT' | 'CALLBACK' = 'STATEMENT') {
  const w = await merchantWorld();
  const f = await financeFor(w.tenant);
  await prefund(w, '5000');
  const p = await executedPayout(w, '1000');
  const back = returned(p, '400');
  const r = await reportReturn(w, p, { amount: '400', movementRef: back.movement_ref, source });
  return { w, f, p, back, r };
}
const returned = (p: Debited, amount: string): StatementLine =>
  ({ movement_ref: `return-${uid()}`, event_type: 'EXECUTION_REVERSAL', direction: 'CREDIT', amount, related_ref: p.debit });
/** The movements of the books, as a statement that is right shows them. */
const lines = async (w: MerchantWorld): Promise<StatementLine[]> => (await admin.query<{ l: StatementLine }>(
  `SELECT jsonb_strip_nulls(jsonb_build_object('movement_ref', r.movement_ref, 'event_type', r.event_type, 'direction', r.direction,
                                               'amount', r.amount::text, 'related_ref', r.related_ref)) AS l
     FROM vr.recorded_movement r WHERE r.perimeter_id = $1 ORDER BY r.received_at`, [w.perimeter])).rows.map((r) => r.l);
/** A statement that shows them and these lines, compared with the books. */
async function compared(w: MerchantWorld, ...more: StatementLine[]): Promise<Exported & Compared> {
  const s = await exportStatement(w, [...await lines(w), ...more]);
  return { ...s, ...await compareStatement(w, s) };
}
const found = (c: Compared) => [c.state, c.breaks, c.waiting, c.new_breaks, c.froze];
const STOPS = ['BREAKS', 1, 0, 1, true];
const WAITS = ['BREAKS', 1, 1, 0, false];
const MATCHES = ['MATCHED', 0, 0, 0, false];
/** The breaks that the last comparison of a statement found. */
const kinds = async (s: Pick<Exported, 'statement_id'>): Promise<string[]> => (await admin.query<{ kind: string }>(
  `SELECT b.kind FROM vr.statement_break b WHERE b.comparison_id = (
     SELECT c.comparison_id FROM vr.statement_comparison c WHERE c.statement_id = $1 ORDER BY c.run_no DESC LIMIT 1)
    ORDER BY b.break_no`, [s.statement_id])).rows.map((r) => r.kind);
const incidents = async (w: MerchantWorld): Promise<string[]> => (await admin.query<{ id: string }>(
  'SELECT incident_id::text AS id FROM vr.financial_incident WHERE book_id = $1 ORDER BY created_at', [w.book])).rows.map((r) => r.id);
const says = async (w: MerchantWorld, p: { order_id: string }) => {
  const s = await w.api.call<Record<string, unknown>>('payment_status', [p.order_id]);
  return [`${s.execution_status}, ${s.reconciliation_status}: ${s.next_action}`, s.exception_refs];
};
const post = async (f: FinancePair, r: Pick<ReversalCase, 'reversal_id'>): Promise<void> => {
  const p = await f.makerA.call<Proposed>('propose_payment_reversal', [r.reversal_id, 'the network gave it back', 600]);
  await f.checkerB.call('approve_payment_reversal', [p.proposal_id, p.payload_digest]);
};
const reject = (f: FinancePair, r: Pick<ReversalCase, 'reversal_id'>) =>
  f.checkerB.call<{ state: string; froze: boolean }>('reject_reversal_evidence', [r.reversal_id, 'the network knows no such return']);
const lift = async (w: MerchantWorld, f: FinancePair) => approveUnfreeze(f.checkerB, await proposeUnfreeze(w));
const pays = async (w: MerchantWorld): Promise<void> => assert.equal((await payout(w, { amount: '1' })).state, 'RESERVED');
const stopped = (w: MerchantWorld) => rejectsWith(payout(w, { amount: '1' }), 'VR423', /frozen: statement_breaks/);

describe('the return of a payment that waits for two people', { concurrency: 4 }, () => {
  test('stops nothing and is shown until they have posted it; then the statement matches', async () => {
    const { w, f, p, back, r } = await world();
    const s = await compared(w, back);
    assert.deepEqual([found(s), await kinds(s), await incidents(w)], [WAITS, ['WAITING'], []]);
    await pays(w);
    assert.deepEqual(await says(w, p), ['EXECUTED, PENDING: AWAIT_RETURN', []]);
    const again = await compareStatement(w, s);
    assert.deepEqual([found(again), again.replayed], [WAITS, true]);
    // A later version of the statement shows the same, and so does the exposure to whoever would lift a stop.
    const later = await compared(w, back);
    assert.deepEqual([later.version, found(later), await incidents(w)], [2, WAITS, []]);

    await post(f, r);
    const done = await compareStatement(w, later);
    assert.deepEqual([found(done), done.replayed, await kinds(later)], [MATCHES, false, []]);
    assert.deepEqual(await says(w, p), ['EXECUTED, MATCHED: NONE', []]);
    await assertBookIntegrity(w.book);
  });

  test('only the line that the case explains exactly waits: every other one stops the book', async () => {
    const other: [string, Partial<StatementLine>][] = [
      ['another amount', { amount: '399' }], ['money that left', { direction: 'DEBIT' }],
      ['the return of another debit', { related_ref: `exec-${uid()}` }], ['money of its own', { event_type: 'PREFUND_RECEIPT' }],
      ['another line', { movement_ref: `return-${uid()}` }],
    ];
    const seen = await Promise.all(other.map(async ([what, change]) => {
      const { w, p, back } = await world();
      const s = await compared(w, { ...back, ...change });
      return { what, w, p, says: [found(s), await kinds(s)] };
    }));
    for (const s of seen) {
      assert.deepEqual(s.says, [STOPS, ['UNRECORDED']], s.what);
      await stopped(s.w);
    }
    const { w: first, p: paid } = seen[0]!;
    assert.deepEqual(await says(first, paid), ['EXECUTED, CONFLICT: INVESTIGATE', await incidents(first)]);
    // A line that does not say which debit came back is explained by the evidence that does.
    const { w, p, back } = await world();
    const { related_ref: _, ...unnamed } = back;
    assert.deepEqual(found(await compared(w, unnamed)), WAITS);
    // Another line stops the book next to it, and that is no conflict of the payment that came back.
    const stray: StatementLine = { movement_ref: `stray-${uid()}`, event_type: 'PREFUND_RECEIPT', direction: 'CREDIT', amount: '5' };
    assert.deepEqual(found(await compared(w, back, stray)), ['BREAKS', 2, 1, 1, true]);
    assert.deepEqual([await says(w, p), (await incidents(w)).length], [['EXECUTED, PENDING: AWAIT_RETURN', []], 1]);
  });

  test('a return that only a callback has reported explains no line; once the line itself is evidence the stop is not repeated', async () => {
    const { w, f, p, back, r } = await world('CALLBACK');
    const s = await compared(w, back);
    assert.deepEqual([r.state, found(s)], ['REPORTED', STOPS]);
    const shown = await reportReturn(w, p, { amount: '400', movementRef: back.movement_ref, source: 'STATEMENT' });
    assert.deepEqual([shown.reversal_id, shown.state], [r.reversal_id, 'VALIDATING']);
    assert.deepEqual(found(await compareStatement(w, s)), WAITS);
    await stopped(w);
    await lift(w, f);
    await pays(w);
    assert.equal((await incidents(w)).length, 1);
  });

  test('stops the book when finance rejects its evidence, once; new evidence is a new case', async () => {
    const { w, f, p, back, r } = await world();
    const s = await compared(w, back);
    await pays(w);
    assert.deepEqual(await reject(f, r), { reversal_id: r.reversal_id, order_id: p.order_id, state: 'REJECTED_EVIDENCE', froze: true });
    await stopped(w);
    const [incident, ...more] = await incidents(w);
    assert.deepEqual([await kinds(s), more, await says(w, p)], [['UNRECORDED'], [], ['EXECUTED, CONFLICT: INVESTIGATE', [incident]]]);
    assert.equal(await scalar('SELECT kind FROM vr.financial_incident WHERE incident_id = $1', [incident]), 'statement_breaks');

    // Two people have looked at it. The same line does not stop the book again.
    await lift(w, f);
    const same = await compareStatement(w, s);
    assert.deepEqual([found(same), same.replayed], [['BREAKS', 1, 0, 0, false], true]);
    await pays(w);
    const again = await reportReturn(w, p, { amount: '400', movementRef: back.movement_ref, source: 'STATEMENT' });
    assert.notEqual(again.reversal_id, r.reversal_id);
    assert.deepEqual(found(await compareStatement(w, s)), WAITS);
    await post(f, again);
    assert.deepEqual(found(await compareStatement(w, s)), MATCHES);
    await assertBookIntegrity(w.book);
  });

  test('a rejection stops nothing before a statement that shows the line was compared; the comparison does', async () => {
    const { w, f, p, back, r } = await world();
    // The version that was compared does not show the line, and the one that shows it was not compared.
    assert.deepEqual(found(await compared(w)), MATCHES);
    const s = await exportStatement(w, [...await lines(w), back]);
    assert.equal((await reject(f, r)).froze, false);
    await pays(w);
    assert.deepEqual(await says(w, p), ['EXECUTED, PENDING: INVESTIGATE', []]);
    assert.deepEqual([found(await compareStatement(w, s)), await kinds(s)], [STOPS, ['UNRECORDED']]);
    await stopped(w);
  });

  test('the return of a disputed debit waits as well, and adds nothing to the stop that the debit caused', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '5000');
    const debit: Debited = { provider_execution_id: uuid(), amount: '700', debit: `exec-${uid()}` };
    await executed(w, debit.provider_execution_id, '700', { movementRef: debit.debit, source: 'STATEMENT' });
    const back = returned(debit, '700');
    const r = await reportReturn(w, debit, { movementRef: back.movement_ref, source: 'STATEMENT' });
    const s = await compared(w, back);
    assert.deepEqual([r.debit_class, found(s), (await incidents(w)).length], ['EXCEPTION', WAITS, 1]);
    await post(f, r);
    assert.deepEqual(found(await compareStatement(w, s)), MATCHES);
  });

  test('at the same time: a rejection and a comparison always end with a stop, a decision to post and a comparison never', async () => {
    await Promise.all(Array.from({ length: 6 }, async (_, i) => {
      const { w, f, back, r } = await world();
      const s = await exportStatement(w, [...await lines(w), back]);
      const { errors } = await settle<unknown>([compareStatement(w, s), i % 2 ? reject(f, r) : post(f, r)]);
      assert.deepEqual(errors, []);
      if (i % 2) await stopped(w);
      else await pays(w);
      await assertBookIntegrity(w.book);
    }));
  });
});
