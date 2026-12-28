// The correction of a debit (0042): the kernel took a debit of the processor for the execution of a payment, or for a
// disputed debit, and the processor's statement shows another amount on that line. Two people correct it. What was
// recorded is taken back, and the debit is recorded as its recognition would record it, so the books end as if the
// statement had come first. A payment whose execution is taken back is unknown again and its principal stays in flight.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  admin, approveUnfreeze, askAll, assertBookIntegrity, behindTheTriggers, collect, collectionFee, debitStatement, dispatch,
  executed,
  executedPayout, fee, financeFor, journals, lines, merchantWorld, nonZero, notExecuted, observe, orderState,
  outboxTypes, payout, payoutFee, person, prefund, proposeCorrection, proposeReturn, proposeUnfreeze, rejectsWith, reportReturn,
  row, scalar, settle, sleep, stopsAtCommit, uid, uuid, waitsForLock, type CorrectedDebit, type Debited, type DebitProposal,
  type FinancePair, type MerchantWorld, type ObservationInput, type Proposed,
} from './harness.ts';
import type { Kernel } from '../../modules/finance/kernel.ts';

const REASON = 'the processor statement shows another debit';
type Line = Pick<Debited, 'provider_execution_id' | 'debit'>;
const propose = (k: Kernel, statement: string, ttl = 600) =>
  k.call<DebitProposal>('propose_debit_correction', [statement, REASON, ttl]);
const approve = (k: Kernel, p: Proposed) =>
  k.call<CorrectedDebit>('approve_debit_correction', [p.proposal_id, p.payload_digest]);
/** The statement shows another debit on the line, and two people correct it. */
const correct = async (w: MerchantWorld, f: FinancePair, d: Line, amount: string, o: Partial<ObservationInput> = {}) =>
  approve(f.checkerB, await propose(f.makerA, await debitStatement(w, d, amount, o)));
const journalRow = (id: string) => row<{ journal_kind: string; reverses_journal_id: string | null; order_id: string | null;
  evidence_ref: string; occurred_at: Date; recorded_at: Date }>(
  `SELECT journal_kind, reverses_journal_id, order_id, evidence_ref, occurred_at, recorded_at
     FROM vr.journal WHERE journal_id = $1`, [id]);
const consumed = (proposal: string) =>
  scalar<number>('SELECT count(*)::int FROM vr.approval_consumption WHERE proposal_id = $1', [proposal]);
const incidents = async (book: string) => (await admin.query<{ kind: string }>(
  'SELECT kind FROM vr.financial_incident WHERE book_id = $1 ORDER BY created_at', [book])).rows.map((r) => r.kind);
const frozen = (book: string) => scalar<string>('SELECT restriction_state FROM vr.book WHERE book_id = $1', [book]);
/** Order, instruction and principal, which end together. */
const states = async (orderId: string) => {
  const r = await row<{ o: string; i: string; p: string; ended: boolean; journal: string | null }>(
    `SELECT o.state AS o, i.state AS i, r.principal_state AS p, i.terminal_at IS NOT NULL AS ended, r.principal_journal_id AS journal
       FROM vr.payment_order o JOIN vr.execution_instruction i USING (order_id) JOIN vr.reservation r USING (order_id)
      WHERE o.order_id = $1`, [orderId]);
  return [r.o, r.i, r.p, r.ended, r.journal];
};
const IN_FLIGHT = ['UNKNOWN', 'UNKNOWN', 'IN_FLIGHT', false, null];
/** A payout of `amount` whose debit the callback reported as `reported`. */
async function debited(w: MerchantWorld, amount: string, reported: string) {
  const p = await payout(w, { amount });
  await dispatch(w, p.instruction_id);
  const debit = `exec-${uid()}`;
  const obs = await observe(w, { assertion: 'EXECUTED', amount: reported, providerExecutionId: p.provider_execution_id, movementRef: debit });
  return { ...p, debit, obs, result: await w.recon.call<{ outcome: string; journal_id: string }>('recognize_execution', [obs]) };
}
const world = async (funds?: string): Promise<{ w: MerchantWorld; f: FinancePair }> => {
  const w = await merchantWorld();
  if (funds) await prefund(w, funds);
  return { w, f: await financeFor(w.tenant) };
};

describe('corrections of a debit', () => {
  test('a payment whose debit was another amount than ordered is not executed by it: two people take the execution back, '
     + 'the principal is in flight again, and the real debit is disputed', async () => {
    const { w, f } = await world('1000');
    const p = await debited(w, '100', '100');
    assert.deepEqual(await nonZero(w.book), { P100: 900n, M200: 900n });
    const statement = await debitStatement(w, p, '90');
    // Before a correction, the contradicting statement cannot change the books.
    await rejectsWith(w.recon.call('recognize_execution', [statement]), 'VR409', /already recorded with different facts/);

    const before = await states(p.order_id);
    const proposal = await propose(f.makerA, statement);
    assert.deepEqual([proposal.movement_ref, proposal.order_id, proposal.outcome, proposal.amount, proposal.corrected_amount,
                      proposal.exception_amount], [p.debit, p.order_id, 'AMOUNT_MISMATCH', '100', '90', '90']);
    assert.deepEqual([await states(p.order_id), await nonZero(w.book)], [before, { P100: 900n, M200: 900n }], 'a proposal changes nothing');
    const r = await approve(f.checkerB, proposal);
    assert.deepEqual([r.outcome, r.order_state, r.amount, r.corrected_amount, r.exception_amount],
      ['AMOUNT_MISMATCH', 'UNKNOWN', '100', '90', '90']);
    assert.deepEqual(await states(p.order_id), IN_FLIGHT);
    // What the processor holds: the principal that was not debited, and ten more than the books said.
    assert.deepEqual(await nonZero(w.book), { P100: 810n, P130: 100n, M200: 900n, M230: 100n, X900: 90n });
    assert.deepEqual([await frozen(w.book), await incidents(w.book)], ['FROZEN', ['AMOUNT_MISMATCH']]);

    assert.deepEqual(await lines(r.reversal_journal_id), [['D', 'P130', '100'], ['C', 'M230', '100']]);
    assert.deepEqual(await lines(r.corrected_journal_id), [['D', 'X900', '90'], ['C', 'P100', '90']]);
    const o = await journalRow(p.result.journal_id);
    for (const [id, kind, reverses] of [[r.reversal_journal_id, 'R06', p.result.journal_id], [r.corrected_journal_id, 'X01', null]] as const) {
      const j = await journalRow(id);
      assert.deepEqual([j.journal_kind, j.reverses_journal_id, j.order_id, j.evidence_ref], [kind, reverses, p.order_id, statement]);
      assert.ok(j.occurred_at.getTime() === o.occurred_at.getTime(), 'the original event time');
      assert.ok(j.recorded_at > o.recorded_at, 'its own recording time');
    }
    assert.deepEqual((await outboxTypes(w.tenant, p.order_id)).slice(-2), ['order.executed', 'order.debit_corrected']);

    // Replays follow: the statement answers with the corrected journal, and the superseded evidence is refused.
    assert.deepEqual(await w.recon.call('recognize_execution', [statement]),
      { outcome: 'ALREADY_RECORDED', classification: 'EXCEPTION', journal_id: r.corrected_journal_id, order_id: p.order_id, replayed: true });
    await rejectsWith(w.recon.call('recognize_execution', [p.obs]), 'VR409', /different facts/);
    // The external movement keeps what was recorded first.
    assert.deepEqual(await row('SELECT amount::text, classification FROM vr.external_movement WHERE movement_ref = $1', [p.debit]),
      { amount: '100', classification: 'EXECUTION' });

    // The merchant reads its corrections; another tenant reads none.
    const count = 'SELECT count(*)::int AS n FROM vr.debit_correction';
    assert.equal((await w.api.pool.query<{ n: number }>(count)).rows[0]!.n, 1);
    const other = await merchantWorld();
    assert.equal((await other.api.pool.query<{ n: number }>(count)).rows[0]!.n, 0);
    await assertBookIntegrity(w.book);
  });

  test('a payment whose debit was reported wrong first is executed when the statement shows the ordered amount: what was '
     + 'disputed covers the deficit first, and two people may lift the freeze', async () => {
    const { w, f } = await world('130');
    const p = await debited(w, '100', '90');
    assert.equal(p.result.outcome, 'AMOUNT_MISMATCH');
    assert.deepEqual(await nonZero(w.book), { P130: 100n, M200: 30n, M230: 100n, X900: 90n, X901: 60n });
    await rejectsWith(proposeUnfreeze(w), 'VR423', /deficit of 60/);

    const proposal = await propose(f.makerA, await debitStatement(w, p, '100'));
    assert.deepEqual([proposal.outcome, proposal.amount, proposal.corrected_amount, proposal.exception_amount], ['EXECUTED', '90', '100', '0']);
    const r = await approve(f.checkerB, proposal);
    assert.deepEqual([r.outcome, r.order_state, r.exception_amount], ['EXECUTED', 'EXECUTED', '0']);
    assert.deepEqual(await lines(r.reversal_journal_id), [['C', 'X900', '90'], ['D', 'X901', '60'], ['D', 'P100', '30']]);
    assert.deepEqual(await lines(r.corrected_journal_id), [['D', 'M230', '100'], ['C', 'P130', '100']]);
    const o = await journalRow(p.result.journal_id);
    for (const [id, kind, reverses] of [[r.reversal_journal_id, 'X04', p.result.journal_id], [r.corrected_journal_id, 'J07', null]] as const) {
      const j = await journalRow(id);
      assert.deepEqual([j.journal_kind, j.reverses_journal_id, j.order_id], [kind, reverses, p.order_id]);
      assert.ok(j.occurred_at.getTime() === o.occurred_at.getTime(), 'the original event time');
    }
    assert.deepEqual(await states(p.order_id), ['EXECUTED', 'EXECUTED', 'CONSUMED', true, r.corrected_journal_id]);
    assert.deepEqual(await nonZero(w.book), { P100: 30n, M200: 30n });
    assert.deepEqual((await outboxTypes(w.tenant, p.order_id)).slice(-2), ['order.executed', 'order.debit_corrected']);
    assert.equal(await frozen(w.book), 'FROZEN', 'a correction lifts no freeze');
    assert.deepEqual(await askAll(w), ['ACTED'], 'the books hold what the statement shows');
    await approveUnfreeze(f.checkerB, await proposeUnfreeze(w));
    assert.equal((await payout(w, { amount: '30' })).state, 'RESERVED');
    // Its fee and a second debit are recognised as those of any executed payment.
    assert.equal((await fee(w, p.provider_execution_id, '0')).outcome, 'FEE_RESOLVED');
    assert.equal((await executed(w, p.provider_execution_id, '100')).outcome, 'EXTRA_DEBIT');
    await assertBookIntegrity(w.book);
  });

  test('the books end as if the statement had come first, whatever the debit was taken for', async () => {
    type Case = [name: string, funds: string, recorded: string, shown: string, outcome: string,
                 prepare: (w: MerchantWorld) => Promise<{ execution: string; order?: string }>, assertion?: 'FEE'];
    const sent = async (w: MerchantWorld) => {
      const p = await payout(w, { amount: '100', feeCap: '10' });
      await dispatch(w, p.instruction_id);
      return { execution: p.provider_execution_id, order: p.order_id };
    };
    const cases: Case[] = [
      ['executed, then less', '300', '100', '90', 'AMOUNT_MISMATCH', sent],
      ['executed, then more than there is', '150', '100', '120', 'AMOUNT_MISMATCH', sent],
      ['less, then the ordered amount', '150', '90', '100', 'EXECUTED', sent],
      ['less, then more', '150', '90', '95', 'AMOUNT_MISMATCH', sent],
      ['a second debit', '300', '100', '40', 'EXTRA_DEBIT', async (w) => {
        const s = await sent(w);
        await executed(w, s.execution, '100');
        return s;
      }],
      ['a debit after proof of no execution', '300', '70', '100', 'CONTRADICTS_NO_EXECUTION', async (w) => {
        const s = await sent(w);
        await notExecuted(w, s.execution);
        return s;
      }],
      ['a debit before the dispatch', '300', '70', '100', 'UNDISPATCHED_IDENTITY_DEBIT', async (w) => {
        const p = await payout(w, { amount: '100' });
        return { execution: p.provider_execution_id, order: p.order_id };
      }],
      ['a debit of an unknown execution', '50', '70', '40', 'UNKNOWN_IDENTITY_DEBIT', async () => ({ execution: uuid() })],
      ['a second fee', '300', '7', '5', 'EXTRA_FEE_DEBIT', async (w) => {
        const s = await sent(w);
        await executed(w, s.execution, '100');
        await fee(w, s.execution, '10');
        return s;
      }, 'FEE'],
      ['a fee of an unknown execution', '50', '7', '5', 'UNKNOWN_IDENTITY_FEE', async () => ({ execution: uuid() }), 'FEE'],
    ];
    await Promise.all(cases.map(async ([name, funds, recorded, shown, outcome, prepare, assertion]) => {
      const command = assertion ? 'recognize_fee' : 'recognize_execution';
      const run = async (corrected: boolean) => {
        const { w, f } = await world(funds);
        const { execution, order } = await prepare(w);
        const d: Line = { provider_execution_id: execution, debit: `exec-${uid()}` };
        const statement = await debitStatement(w, d, shown, assertion ? { assertion } : {});
        if (corrected) {
          await w.recon.call(command, [await debitStatement(w, d, recorded, { source: 'CALLBACK', ...(assertion ? { assertion } : {}) })]);
          const r = await approve(f.checkerB, await propose(f.makerA, statement));
          assert.deepEqual([r.outcome, r.order_id], [outcome, order ?? null], name);
          assert.equal((await outboxTypes(w.tenant)).includes(order ? 'order.debit_corrected' : 'exception.debit_corrected'), true, name);
          assert.equal((await w.recon.call<{ outcome: string }>(command, [statement])).outcome, 'ALREADY_RECORDED', name);
        } else {
          assert.equal((await w.recon.call<{ outcome: string }>(command, [statement])).outcome, outcome, name);
        }
        await assertBookIntegrity(w.book);
        return { balances: await nonZero(w.book), states: order && (await states(order)).slice(0, 4) };
      };
      const [first, second] = await Promise.all([run(false), run(true)]);
      // Before the correction the result of the payment may have been recorded, and after it is unknown, not acknowledged.
      if (outcome === 'AMOUNT_MISMATCH' && recorded === '100') first.states = IN_FLIGHT.slice(0, 4);
      assert.deepEqual(second, first, name);
    }));
  });

  test('a line that was taken for the execution is corrected away, and the line of the ordered amount executes the payment, '
     + 'by a correction or by its recognition', async () => {
    const { w, f } = await world('1000');
    const p = await debited(w, '100', '100');
    const second = `exec-${uid()}`;
    assert.equal((await executed(w, p.provider_execution_id, '100', { movementRef: second })).outcome, 'EXTRA_DEBIT');
    const other: Line = { provider_execution_id: p.provider_execution_id, debit: second };
    const same = await debitStatement(w, other, '100');
    await rejectsWith(propose(f.makerA, same), 'VR422', /nothing to correct/);
    await correct(w, f, p, '90');
    assert.deepEqual(await states(p.order_id), IN_FLIGHT);
    // The second debit is of the ordered amount, and no other one executes the payment now.
    const proposal = await propose(f.makerA, same);
    assert.deepEqual([proposal.outcome, proposal.amount, proposal.corrected_amount, proposal.exception_amount], ['EXECUTED', '100', '100', '0']);
    const r = await approve(f.checkerB, proposal);
    assert.deepEqual(await states(p.order_id), ['EXECUTED', 'EXECUTED', 'CONSUMED', true, r.corrected_journal_id]);
    assert.deepEqual(await nonZero(w.book), { P100: 810n, M200: 900n, X900: 90n });
    await rejectsWith(propose(f.makerA, same), 'VR422', /nothing to correct/);

    // The same when the second debit is recognised after the first was corrected away: a journal of its own, not the
    // reversed one.
    const d = await world('1000');
    const q = await debited(d.w, '100', '100');
    await correct(d.w, d.f, q, '90');
    const late = await executed(d.w, q.provider_execution_id, '100');
    assert.equal(late.outcome, 'EXECUTED');
    assert.notEqual(late.journal_id, q.result.journal_id);
    assert.deepEqual(await states(q.order_id), ['EXECUTED', 'EXECUTED', 'CONSUMED', true, late.journal_id]);
    assert.deepEqual(await nonZero(d.w.book), { P100: 810n, M200: 900n, X900: 90n });
    // The first line again, at the ordered amount: the payment has its execution, so this one stays a second debit.
    const again = await correct(d.w, d.f, q, '100');
    assert.deepEqual([again.outcome, again.order_state], ['EXTRA_DEBIT', 'EXECUTED']);
    assert.deepEqual(await nonZero(d.w.book), { P100: 800n, M200: 900n, X900: 100n });
    for (const book of [w.book, d.w.book]) await assertBookIntegrity(book);
  });

  test('evidence decides a payment whose execution was taken back, no new send is authorised, and a refund keeps its budget', async () => {
    const { w, f } = await world('1000');
    // Executed straight from the dispatch commitment: the gateway never asked to send it.
    const p = await payout(w, { amount: '100' });
    await w.gateway.call('commit_dispatch', [p.instruction_id]);
    const debit = `exec-${uid()}`;
    await executed(w, p.provider_execution_id, '100', { movementRef: debit });
    await correct(w, f, { ...p, debit }, '90');
    await rejectsWith(w.gateway.call('authorize_send', [p.instruction_id]), 'VR412', /not UNKNOWN/);
    assert.equal((await w.api.call<{ state: string }>('cancel_order', [p.order_id])).state, 'UNKNOWN');
    assert.equal((await notExecuted(w, p.provider_execution_id)).outcome, 'NOT_EXECUTED');
    assert.deepEqual(await nonZero(w.book), { P100: 910n, M200: 1000n, X900: 90n });

    const d = await world();
    const col = await collect(d.w, '500');
    const refund = await d.w.api.call<{ order_id: string; instruction_id: string; provider_execution_id: string }>(
      'accept_refund', [`idem-${uid()}`, `refund-${uid()}`, col.collectionId, '200', '0']);
    await dispatch(d.w, refund.instruction_id);
    const line: Line = { provider_execution_id: refund.provider_execution_id, debit: `exec-${uid()}` };
    await executed(d.w, refund.provider_execution_id, '200', { movementRef: line.debit });
    const budget = () => row('SELECT refund_allocated::text AS allocated, contradiction_flag AS blocked FROM vr.collection WHERE collection_id = $1', [col.collectionId]);
    await correct(d.w, d.f, line, '150');
    assert.deepEqual([await orderState(refund.order_id), await budget()], ['UNKNOWN', { allocated: '200', blocked: false }]);
    await notExecuted(d.w, refund.provider_execution_id);
    assert.deepEqual(await budget(), { allocated: '0', blocked: false });
    // The statement shows the debit after all, although the refund was proven not executed: no second refund to this payer.
    assert.equal((await correct(d.w, d.f, line, '200')).outcome, 'CONTRADICTS_NO_EXECUTION');
    assert.deepEqual(await budget(), { allocated: '0', blocked: true });
    await assertBookIntegrity(w.book);
    await assertBookIntegrity(d.w.book);
  });

  test('a correction rests on a verified statement line about the same debit: its movement, execution, kind and currency', async () => {
    const { w, f } = await world('2000');
    const [p, second] = [await debited(w, '100', '100'), await debited(w, '100', '100')];
    const refused = async (o: Partial<ObservationInput>, code: string, message: RegExp, amount = '90') =>
      rejectsWith(propose(f.makerA, await debitStatement(w, p, amount, o)), code, message);
    await refused({ source: 'CALLBACK' }, 'VR422', /only from a statement line asserting the debit/);
    await refused({ authenticity: 'UNVERIFIED' }, 'VR412', /unverified evidence cannot correct a debit/);
    await refused({ movementRef: `exec-${uid()}` }, 'VR412', /no debit is recorded for this line/);
    await refused({ asset: 'FIAT:PEN' }, 'VR422', /asset FIAT:PEN does not match book asset FIAT:GHS/);
    await refused({}, 'VR422', /nothing to correct/, '100');
    await refused({ providerExecutionId: second.provider_execution_id }, 'VR422', /the debit of another execution/);
    await refused({ assertion: 'FEE' }, 'VR422', /the debit of another execution/);
    // Only an executed payment or a disputed debit: not a fee, which is corrected as a fee, and not a deposit.
    const taken = await payoutFee(w, { amount: '100', feeCap: '50', fee: '40' });
    const col = await collect(w, '100');
    const whole = await collectionFee(w, col, String((await nonZero(w.book)).P100! + 1n));
    assert.equal(whole.result.outcome, 'FEE_EXCEPTION');
    for (const movementRef of [taken.movementRef, whole.movementRef, col.movementRef]) {
      await refused({ movementRef }, 'VR412', /neither an executed payment nor a disputed debit/);
    }
    await rejectsWith(propose(f.makerA, col.credit), 'VR422', /only from a statement line/);
    const statement = await debitStatement(w, p, '90');
    await rejectsWith(f.makerA.call('propose_debit_correction', [statement, 'x', 600]), 'VR422', /reason/);
    await rejectsWith(propose(f.makerA, statement, 0), 'VR422', /lifetime/);

    // Only in the caller's tenant, and each approval command consumes only its own action.
    const other = await world();
    await rejectsWith(propose(other.f.makerA, statement), 'VR403', /observation is not in the caller's scope/);
    const proposal = await propose(f.makerA, statement);
    await rejectsWith(approve(other.f.checkerB, proposal), 'VR403', /proposal is not in the caller's scope/);
    await rejectsWith(f.checkerB.call('approve_fee_correction', [proposal.proposal_id, proposal.payload_digest]), 'VR412',
      /DEBIT_CORRECTION, not a fee correction/);
    const q = await proposeCorrection(w, f.makerA);
    await rejectsWith(approve(f.checkerB, q), 'VR412', /PREFUND_CORRECTION, not a debit correction/);
    assert.deepEqual([await consumed(proposal.proposal_id), await consumed(q.proposal_id)], [0, 0]);
    assert.equal(await orderState(p.order_id), 'EXECUTED');
  });

  test('another person approves the exact digest, once, before it expires; a debit corrected since is proposed again', async () => {
    const { w, f } = await world('1000');
    const p = await debited(w, '100', '100');
    const statement = await debitStatement(w, p, '90');
    const proposal = await propose(f.makerA, statement);
    const second = await propose(f.makerA, statement);
    for (const k of [f.makerA, f.makerA2]) await rejectsWith(approve(k, proposal), 'VR428', /different people/);
    await rejectsWith(approve(f.checkerB, { ...proposal, payload_digest: '0'.repeat(64) }), 'VR409', /digest/);
    // Whatever the checker did not see is not approved: a proposal edited in the store no longer digests.
    for (const [column, value] of [['corrected_amount', '91'], ['exception_amount', '0'], ['debit_version', '1']] as const) {
      const was = await scalar(`SELECT ${column}::text FROM vr.approval_proposal WHERE proposal_id = $1`, [proposal.proposal_id]);
      const write = (v: unknown) => behindTheTriggers(
        `UPDATE vr.approval_proposal SET ${column} = $2${column === 'corrected_amount' ? ', exception_amount = $2' : ''} WHERE proposal_id = $1`,
        [proposal.proposal_id, v]);
      await write(value);
      await rejectsWith(approve(f.checkerB, proposal), 'VR409', /digest does not match/);
      await write(was);
    }
    const short = await propose(f.makerA, statement, 1);
    await sleep(1_100);
    await rejectsWith(approve(f.checkerB, short), 'VR410', /expired/);
    assert.equal(await orderState(p.order_id), 'EXECUTED');

    await approve(f.checkerB, proposal);
    await rejectsWith(approve(f.checkerB, proposal), 'VR409', /already consumed/);
    await rejectsWith(approve(f.checkerB, second), 'VR412', /corrected after the proposal/);
    await rejectsWith(propose(f.makerA, statement), 'VR422', /nothing to correct/);
    // Corrected away and back again, the payment is executed as before and is still not what the second proposal saw.
    const back = await correct(w, f, p, '100');
    assert.deepEqual(await states(p.order_id), ['EXECUTED', 'EXECUTED', 'CONSUMED', true, back.corrected_journal_id]);
    await rejectsWith(approve(f.checkerB, second), 'VR412', /corrected after the proposal/);
    assert.deepEqual(await nonZero(w.book), { P100: 900n, M200: 900n });
    assert.deepEqual((await admin.query('SELECT version FROM vr.debit_correction WHERE order_id = $1 ORDER BY version', [p.order_id])).rows
      .map((x) => x.version), [1, 2]);
    await assertBookIntegrity(w.book);
  });

  test('two people approve an execution knowingly: when the payment was decided since the proposal, it is refused and stays '
     + 'open', async () => {
    const { w, f } = await world('1000');
    const p = await debited(w, '100', '90');
    const proposal = await propose(f.makerA, await debitStatement(w, p, '100'));
    assert.equal(proposal.exception_amount, '0');
    await notExecuted(w, p.provider_execution_id);
    const held = await nonZero(w.book);
    await rejectsWith(approve(f.checkerB, proposal), 'VR412',
      /would now record 100 as an exception \(CONTRADICTS_NO_EXECUTION\), not the 0 that was proposed/);
    assert.deepEqual([await nonZero(w.book), await orderState(p.order_id), await consumed(proposal.proposal_id)], [held, 'NOT_EXECUTED', 0]);
    assert.deepEqual(await journals(w.book, 'X04'), [], 'a refused approval posts nothing');
    const r = await correct(w, f, p, '100');
    assert.deepEqual([r.outcome, r.order_state], ['CONTRADICTS_NO_EXECUTION', 'NOT_EXECUTED']);
    assert.deepEqual(await nonZero(w.book), { P100: 900n, M200: 1000n, X900: 100n });
    await assertBookIntegrity(w.book);
  });

  test('a debit with a return is not corrected, and a return follows the debit in force', async () => {
    const { w, f } = await world('5000');
    const p = await executedPayout(w, '100');
    const statement = await debitStatement(w, p, '90');
    const proposal = await propose(f.makerA, statement);
    const reported = await reportReturn(w, p, { amount: '30' });
    const returned = /reports that this debit came back; a debit with a reported or posted return is not corrected/;
    await rejectsWith(approve(f.checkerB, proposal), 'VR412', returned);
    await rejectsWith(propose(f.makerA, statement), 'VR412', returned);
    // Finance closed the case: it was the line of another debit.
    await f.makerA.call('reject_reversal_evidence', [reported.reversal_id, 'the line belongs to another debit']);
    const r = await approve(f.checkerB, proposal);
    assert.deepEqual([r.order_state, r.outcome], ['UNKNOWN', 'AMOUNT_MISMATCH']);

    // The debit in force is a disputed one of 90, and that is what can come back.
    await rejectsWith(reportReturn(w, p, { amount: '91' }), 'VR412', /returns of this disputed debit would exceed what it took \(0 of 90/);
    const back = await proposeReturn(w, f.makerA, p, { amount: '90' });
    const posted = await f.checkerB.call<{ debit_class: string; journal_id: string }>('approve_payment_reversal',
      [back.proposal_id, back.payload_digest]);
    assert.equal(posted.debit_class, 'EXCEPTION');
    assert.equal(await scalar('SELECT debit_journal_id FROM vr.payment_reversal WHERE reversal_id = $1', [back.reversal_id]), r.corrected_journal_id);
    assert.deepEqual(await nonZero(w.book), { P100: 4900n, P130: 100n, M200: 4900n, M230: 100n });
    await rejectsWith(propose(f.makerA, await debitStatement(w, p, '100')), 'VR412', returned);

    // A payment that a correction executed comes back as a payment.
    const q = await debited(w, '200', '150').catch(() => null);
    assert.equal(q, null, 'the perimeter is frozen');
    // The statement that the correction was made from, the return of 91, and a statement of 100 for a debit that came back.
    assert.deepEqual(await askAll(w), ['ACTED', 'WAITS', 'REFUSED']);
    await approveUnfreeze(f.checkerB, await proposeUnfreeze(w));
    const late = await debited(w, '200', '150');
    const fixed = await correct(w, f, late, '200');
    const whole = await proposeReturn(w, f.makerA, { ...late, amount: '200' });
    assert.equal((await f.checkerB.call<{ returned_amount: string }>('approve_payment_reversal', [whole.proposal_id, whole.payload_digest])).returned_amount, '200');
    assert.equal(await scalar('SELECT debit_journal_id FROM vr.payment_reversal WHERE reversal_id = $1', [whole.reversal_id]), fixed.corrected_journal_id);
    await assertBookIntegrity(w.book);
  });

  test('a correction does not pass the execution gate: it applies while the tenant is paused and the perimeter is frozen', async () => {
    const { w, f } = await world('1000');
    const p = await debited(w, '100', '90');  // The mismatch freezes the perimeter.
    await w.ops.call('pause_tenant', ['statement review']);
    await correct(w, f, p, '100');
    assert.deepEqual(await nonZero(w.book), { P100: 900n, M200: 900n });
    await rejectsWith(payout(w, { amount: '1' }), 'VR423');
    await assertBookIntegrity(w.book);
  });

  test('approvals at the same time correct a debit once, and evidence at the same time sees what the correction left', async () => {
    const { w, f } = await world('1000');
    const p = await debited(w, '100', '100');
    const statement = await debitStatement(w, p, '90');
    const proposals = await Promise.all([0, 1, 2].map(() => propose(f.makerA, statement)));
    const { ok, errors } = await settle(proposals.flatMap((x) => [0, 1].map(() => approve(f.checkerB, x))));
    assert.equal(ok.length, 1);
    assert.ok(errors.length === 5 && errors.every((e) => e.code === 'VR409' || e.code === 'VR412'),
      `unexpected errors: ${errors.map((e) => `${e.code} ${e.message}`).join('; ')}`);
    assert.equal((await journals(w.book, 'R06')).length, 1);

    // The statement shows the ordered amount after all. Proof of no execution arrives while the approval commits, waits for
    // it, and then contradicts an executed payment instead of releasing its principal.
    const back = await propose(f.makerA, await debitStatement(w, p, '100'));
    const slow = await stopsAtCommit('finance', w.tenant, await person('finance-c'));
    try {
      const correcting = settle([approve(slow.k, back)]);
      await Promise.race([slow.atCommit, correcting]);
      const proving = notExecuted(w, p.provider_execution_id);
      await waitsForLock(w.recon);
      slow.release();
      assert.deepEqual((await correcting).errors, []);
      assert.equal((await proving).outcome, 'CONTRADICTS_EXECUTION');
    } finally {
      slow.release();
    }
    assert.deepEqual(await nonZero(w.book), { P100: 900n, M200: 900n });
    await assertBookIntegrity(w.book);
  });

  test('the tables refuse an execution that its journal and its debit do not show, and a correction that did not happen, '
     + 'whoever writes it', async () => {
    const { w, f } = await world('1000');
    const p = await debited(w, '100', '100');
    const unmatched = /the execution of order .* does not match/;
    const set = (table: string, change: string) => admin.query(`UPDATE vr.${table} SET ${change} WHERE order_id = $1`, [p.order_id]);
    await rejectsWith(set('payment_order', `state = 'UNKNOWN'`), 'VR500', unmatched);
    await rejectsWith(set('execution_instruction', `state = 'UNKNOWN', terminal_at = NULL`), 'VR500', unmatched);
    await rejectsWith(set('reservation', `principal_state = 'IN_FLIGHT', principal_journal_id = NULL`), 'VR500', unmatched);
    await rejectsWith(set('execution_instruction', 'terminal_at = NULL'), '23514', /execution_instruction_terminal/);
    await rejectsWith(set('reservation', 'principal_journal_id = NULL'), '23514', /reservation_principal_journal/);
    const open = await payout(w, { amount: '10' });
    await dispatch(w, open.instruction_id);
    await rejectsWith(admin.query(`UPDATE vr.payment_order SET state = 'EXECUTED' WHERE order_id = $1`, [open.order_id]), 'VR500', unmatched);
    // A second line that executes the same payment.
    await rejectsWith(admin.query(
      `INSERT INTO vr.external_movement SELECT (jsonb_populate_record(m, jsonb_build_object('movement_ref', $2::text))).*
         FROM vr.external_movement m WHERE m.movement_ref = $1`, [p.debit, `exec-${uid()}`]), 'VR500', unmatched);

    const first = await correct(w, f, p, '90');
    const copy = (change: Record<string, unknown>) => admin.query(
      `INSERT INTO vr.debit_correction
       SELECT (jsonb_populate_record(x, $2::jsonb)).* FROM vr.debit_correction x WHERE x.order_id = $1`,
      [p.order_id, JSON.stringify(change)]);
    await rejectsWith(copy({}), '23505');
    await rejectsWith(copy({ order_id: null }), '23514', /debit_correction_payment/);
    await rejectsWith(copy({ original_class: 'EXCEPTION', original_amount: 90 }), '23514', /debit_correction_changes/);
    await rejectsWith(copy({ corrected_class: 'EXECUTION' }), '23514', /debit_correction_changes/);
    // A second correction that nobody posted: it starts from the debit in force, but no journal carries it.
    const proposal = await propose(f.makerA, await debitStatement(w, p, '80'));
    const [deposit, reserved] = [(await journals(w.book, 'J01'))[0]!.journal_id, (await journals(w.book, 'J05'))[0]!.journal_id];
    const invented = { proposal_id: proposal.proposal_id, version: 2, original_amount: 90, original_class: 'EXCEPTION',
                       original_journal_id: first.corrected_journal_id, corrected_amount: 80, corrected_journal_id: deposit,
                       reversal_journal_id: reserved };
    await rejectsWith(copy({ ...invented, version: 3 }), 'VR500', /does not start from the debit that was in force/);
    await rejectsWith(copy(invented), 'VR500', /does not match its journals \(X01, X04\)/);
    await rejectsWith(admin.query('UPDATE vr.debit_correction SET corrected_amount = 1 WHERE order_id = $1', [p.order_id]), 'VR500');
    assert.equal(await orderState(p.order_id), 'UNKNOWN');
    await assertBookIntegrity(w.book);
  });
});
