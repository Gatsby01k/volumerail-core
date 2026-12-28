// The correction of a fee (0041): the processor took a fee, the kernel recorded one amount, and the processor's statement
// shows another. Two people correct the fee of a payment or of a collection, as linked reversals plus corrected journals
// at the original event time. What is above the cap or above the available money is an exception that both people saw, and
// one debit line is one fact.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  admin, approveUnfreeze, askAll, assertBookIntegrity, behindTheTriggers, collect, collectionFee, dispatch, executed,
  executedPayout,
  feeConsumed, feeStatement, financeFor, journals, lines, merchantWorld, nonZero, observe, outboxTypes, payout, payoutFee,
  person, prefund, proposeCorrection, proposeUnfreeze, rejectsWith, row, scalar, settle, sleep, stopsAtCommit, uid, uuid,
  waitsForLock, type CorrectedFee, type FeeProposal, type FinancePair, type MerchantWorld, type RecordedFee,
} from './harness.ts';
import type { Kernel } from '../../modules/finance/kernel.ts';

const REASON = 'the processor statement shows another fee';
const propose = (k: Kernel, statement: string, ttl = 600) =>
  k.call<FeeProposal>('propose_fee_correction', [statement, REASON, ttl]);
const approve = (k: Kernel, p: Pick<FeeProposal, 'proposal_id' | 'payload_digest'>) =>
  k.call<CorrectedFee>('approve_fee_correction', [p.proposal_id, p.payload_digest]);
/** The statement shows another amount, and two people correct the fee to it. */
const correct = async (w: MerchantWorld, f: FinancePair, recorded: RecordedFee, amount: string) =>
  approve(f.checkerB, await propose(f.makerA, await feeStatement(w, recorded, amount)));
const journalRow = (id: string) => row<{ journal_kind: string; reverses_journal_id: string | null; reference_id: string | null;
  order_id: string | null; evidence_ref: string; occurred_at: Date; recorded_at: Date }>(
  `SELECT journal_kind, reverses_journal_id, reference_id, order_id, evidence_ref, occurred_at, recorded_at
     FROM vr.journal WHERE journal_id = $1`, [id]);
const reservation = (orderId: string) => row<{ consumed: string; released: string; excess: string; fee_journal_id: string }>(
  `SELECT fee_consumed::text AS consumed, fee_released::text AS released, fee_excess::text AS excess, fee_journal_id
     FROM vr.reservation WHERE order_id = $1`, [orderId]);
const split = async (orderId: string) => { const r = await reservation(orderId); return [r.consumed, r.released, r.excess]; };
const consumed = (proposal: string) =>
  scalar<number>('SELECT count(*)::int FROM vr.approval_consumption WHERE proposal_id = $1', [proposal]);
const incidents = async (book: string) => (await admin.query<{ kind: string }>(
  'SELECT kind FROM vr.financial_incident WHERE book_id = $1 ORDER BY kind', [book])).rows.map((r) => r.kind);
const frozen = (book: string) => scalar<string>('SELECT restriction_state FROM vr.book WHERE book_id = $1', [book]);
const flagged = (orderId: string) =>
  scalar<boolean>('SELECT has_financial_exception FROM vr.payment_order WHERE order_id = $1', [orderId]);
const world = async (): Promise<{ w: MerchantWorld; f: FinancePair }> => {
  const w = await merchantWorld();
  return { w, f: await financeFor(w.tenant) };
};

describe('corrections of a fee', () => {
  test('the fee of a payment recorded too high is corrected by two people: corrected journals and linked reversals at the '
     + 'original event time, more of the cap is released, and replays follow', async () => {
    const { w, f } = await world();
    await prefund(w, '1000');
    const paid = await payoutFee(w, { amount: '100', feeCap: '50', fee: '40' });
    const original = paid.result.fee_journal_id as string;
    assert.deepEqual(await nonZero(w.book), { P100: 860n, M200: 860n });
    const statement = await feeStatement(w, paid, '30');
    // Before a correction, the contradicting statement cannot change the books.
    await rejectsWith(w.recon.call('recognize_fee', [statement]), 'VR409', /already recorded with different facts/);

    const before = await reservation(paid.orderId!);
    const p = await propose(f.makerA, statement);
    assert.deepEqual([p.movement_ref, p.order_id, p.collection_id, p.amount, p.corrected_amount, p.exception_amount],
      [paid.movementRef, paid.orderId, null, '40', '30', '0']);
    assert.deepEqual(await reservation(paid.orderId!), before, 'a proposal changes nothing');
    const r = await approve(f.checkerB, p);
    assert.deepEqual([r.amount, r.corrected_amount, r.exception_amount], ['40', '30', '0']);
    assert.deepEqual(await nonZero(w.book), { P100: 870n, M200: 870n });
    assert.deepEqual(await reservation(paid.orderId!),
      { consumed: '30', released: '20', excess: '0', fee_journal_id: r.corrected_fee_journal_id });

    assert.deepEqual(await lines(r.corrected_fee_journal_id!), [['D', 'M220', '30'], ['C', 'P120', '30']]);
    assert.deepEqual(await lines(r.fee_reversal_journal_id!), [['D', 'P120', '40'], ['C', 'M220', '40']]);
    assert.deepEqual(await lines(r.release_journal_id!),
      [['D', 'P100', '10'], ['D', 'M220', '10'], ['C', 'P120', '10'], ['C', 'M200', '10']]);
    assert.deepEqual([r.corrected_exception_journal_id, r.exception_reversal_journal_id], [null, null]);
    const o = await journalRow(original);
    for (const [id, kind, reverses] of [[r.corrected_fee_journal_id!, 'J08', null], [r.fee_reversal_journal_id!, 'R08', original],
                                        [r.release_journal_id!, 'J09', null]] as const) {
      const j = await journalRow(id);
      assert.deepEqual([j.journal_kind, j.reverses_journal_id, j.order_id, j.evidence_ref], [kind, reverses, paid.orderId, statement]);
      assert.ok(j.occurred_at.getTime() === o.occurred_at.getTime(), 'the original event time');
      assert.ok(j.recorded_at > o.recorded_at, 'its own recording time');
    }
    assert.ok((await outboxTypes(w.tenant)).includes('fee.corrected'));
    assert.equal(await frozen(w.book), 'OPEN', 'a fee within the cap freezes nothing');

    // Replays follow: the statement answers with the corrected journal, and the superseded evidence is refused.
    assert.deepEqual(await w.recon.call('recognize_fee', [statement]),
      { outcome: 'ALREADY_RECORDED', journal_id: r.corrected_fee_journal_id, order_id: paid.orderId, replayed: true });
    await rejectsWith(w.recon.call('recognize_fee', [paid.observation]), 'VR409', /different facts/);

    // The merchant reads its corrections; another tenant reads none.
    const count = 'SELECT count(*)::int AS n FROM vr.fee_correction';
    assert.equal((await w.api.pool.query<{ n: number }>(count)).rows[0]!.n, 1);
    const other = await merchantWorld();
    assert.equal((await other.api.pool.query<{ n: number }>(count)).rows[0]!.n, 0);
    await assertBookIntegrity(w.book);
  });

  test('a fee recorded too low takes back its released cap; above the cap it is an exception, which a later correction '
     + 'takes back', async () => {
    const { w, f } = await world();
    await prefund(w, '1000');
    const paid = await payoutFee(w, { amount: '100', feeCap: '50', fee: '20' });
    const higher = await correct(w, f, paid, '45');
    assert.deepEqual(await split(paid.orderId!), ['45', '5', '0']);
    assert.equal((await journalRow(higher.release_journal_id!)).journal_kind, 'R09');
    assert.deepEqual(await lines(higher.release_journal_id!),
      [['D', 'P120', '25'], ['D', 'M200', '25'], ['C', 'P100', '25'], ['C', 'M220', '25']]);
    assert.deepEqual(await nonZero(w.book), { P100: 855n, M200: 855n });
    assert.deepEqual([await flagged(paid.orderId!), await frozen(w.book)], [false, 'OPEN']);

    // Above the cap: the cap is consumed, and the rest is disputed. The merchant's claim keeps it.
    const p = await propose(f.makerA, await feeStatement(w, paid, '80'));
    assert.deepEqual([p.amount, p.corrected_amount, p.exception_amount], ['45', '80', '30']);
    const above = await approve(f.checkerB, p);
    assert.deepEqual(await split(paid.orderId!), ['50', '0', '30']);
    assert.deepEqual(await lines(above.corrected_exception_journal_id!), [['D', 'X900', '30'], ['C', 'P100', '30']]);
    assert.ok((await journalRow(above.corrected_exception_journal_id!)).occurred_at.getTime()
              === (await journalRow(paid.result.fee_journal_id as string)).occurred_at.getTime(), 'the original event time');
    assert.equal((await journalRow(above.fee_reversal_journal_id!)).reverses_journal_id, higher.corrected_fee_journal_id);
    assert.deepEqual(await nonZero(w.book), { P100: 820n, M200: 850n, X900: 30n });
    assert.deepEqual([await flagged(paid.orderId!), await frozen(w.book), await incidents(w.book)], [true, 'FROZEN', ['FEE_ABOVE_CAP']]);

    // The final statement is lower again: nothing is disputed, and two people may lift the freeze.
    const lower = await correct(w, f, paid, '35');
    assert.deepEqual(await split(paid.orderId!), ['35', '15', '0']);
    assert.deepEqual(await lines(lower.exception_reversal_journal_id!), [['C', 'X900', '30'], ['D', 'P100', '30']]);
    assert.equal((await journalRow(lower.exception_reversal_journal_id!)).reverses_journal_id, above.corrected_exception_journal_id);
    assert.deepEqual(await nonZero(w.book), { P100: 865n, M200: 865n });
    assert.equal(await frozen(w.book), 'FROZEN', 'a correction lifts no freeze');
    assert.deepEqual(await askAll(w), ['REFUSED', 'REFUSED', 'ACTED'], 'the books hold the last statement');
    await approveUnfreeze(f.checkerB, await proposeUnfreeze(w));
    assert.equal(await frozen(w.book), 'OPEN');
    assert.deepEqual((await admin.query('SELECT version FROM vr.fee_correction WHERE order_id = $1 ORDER BY version', [paid.orderId])).rows
      .map((x) => x.version), [1, 2, 3]);
    await assertBookIntegrity(w.book);
  });

  test('a fee is corrected within its cap also when the released cap was spent: what is missing is a deficit, and '
     + 'the available balances stay nonnegative', async () => {
    const { w, f } = await world();
    await prefund(w, '150');
    const paid = await payoutFee(w, { amount: '100', feeCap: '50', fee: '20' });
    await payout(w, { amount: '30' });
    const held = await nonZero(w.book);
    assert.equal(held.P100, undefined, 'nothing is left');
    const p = await propose(f.makerA, await feeStatement(w, paid, '45'));
    assert.equal(p.exception_amount, '25');
    const r = await approve(f.checkerB, p);
    assert.deepEqual([r.corrected_fee_journal_id, r.fee_reversal_journal_id, r.release_journal_id],
      [paid.result.fee_journal_id, null, null], 'the fee itself did not change');
    assert.deepEqual(await split(paid.orderId!), ['20', '30', '25']);
    assert.deepEqual(await nonZero(w.book), { ...held, X900: 25n, X901: 25n });
    assert.deepEqual(await incidents(w.book), ['FEE_ABOVE_AVAILABLE']);

    // Ten more arrive and the statement shows ten more: they pay for the fee, and the deficit stays as it is.
    await prefund(w, '10');
    const more = await correct(w, f, paid, '55');
    assert.deepEqual([more.exception_amount, await split(paid.orderId!)], ['25', ['30', '20', '25']]);
    assert.deepEqual(await nonZero(w.book), { ...held, X900: 25n, X901: 25n });
    // Lower than what was consumed: the deficit is covered first, and only the rest of the cap is accessible again.
    const less = await correct(w, f, paid, '12');
    assert.deepEqual(await lines(less.exception_reversal_journal_id!), [['C', 'X900', '25'], ['D', 'X901', '25']]);
    assert.deepEqual(await split(paid.orderId!), ['12', '38', '0']);
    assert.deepEqual(await nonZero(w.book), { ...held, P100: 18n, M200: 18n });
    await assertBookIntegrity(w.book);
  });

  test('the fee of a collection is corrected up or down, and as a whole it is an exception when it is above what is '
     + 'available', async () => {
    const { w, f } = await world();
    const c = await collect(w, '1000');
    const taken = await collectionFee(w, c, '30');
    const lower = await correct(w, f, taken, '20');
    assert.deepEqual([lower.collection_id, lower.order_id, lower.release_journal_id], [c.collectionId, null, null]);
    assert.deepEqual(await lines(lower.fee_reversal_journal_id!), [['D', 'P100', '30'], ['C', 'M200', '30']]);
    assert.deepEqual(await lines(lower.corrected_fee_journal_id!), [['D', 'M200', '20'], ['C', 'P100', '20']]);
    const [o, n, x] = await Promise.all([taken.result.journal_id as string, lower.corrected_fee_journal_id!,
                                         lower.fee_reversal_journal_id!].map(journalRow));
    assert.deepEqual([n!.journal_kind, n!.reference_id, n!.reverses_journal_id], ['J04', c.collectionId, null]);
    assert.deepEqual([x!.journal_kind, x!.reference_id, x!.reverses_journal_id], ['R04', c.collectionId, taken.result.journal_id]);
    assert.ok([n!, x!].every((j) => j.occurred_at.getTime() === o!.occurred_at.getTime()), 'the original event time');
    assert.deepEqual(await nonZero(w.book), { P100: 980n, M200: 980n });
    assert.ok((await outboxTypes(w.tenant)).includes('collection.fee_corrected'));
    await correct(w, f, taken, '50');
    assert.deepEqual(await nonZero(w.book), { P100: 950n, M200: 950n });
    // Exactly what is available still covers it.
    await correct(w, f, taken, '1000');
    assert.deepEqual(await nonZero(w.book), {});

    const p = await propose(f.makerA, await feeStatement(w, taken, '1010'));
    assert.equal(p.exception_amount, '1010');
    const above = await approve(f.checkerB, p);
    assert.equal(above.corrected_fee_journal_id, null);
    assert.deepEqual(await nonZero(w.book), { M200: 1000n, X900: 1010n, X901: 10n });
    assert.deepEqual([await frozen(w.book), await incidents(w.book)], ['FROZEN', ['FEE_ABOVE_AVAILABLE']]);
    assert.deepEqual(await w.recon.call('recognize_collection_fee', [await feeStatement(w, taken, '1010')]),
      { outcome: 'ALREADY_RECORDED', journal_id: above.corrected_exception_journal_id, replayed: true });
    const back = await correct(w, f, taken, '30');
    assert.deepEqual(await lines(back.exception_reversal_journal_id!), [['C', 'X900', '1010'], ['D', 'X901', '10'], ['D', 'P100', '1000']]);
    assert.deepEqual(await nonZero(w.book), { P100: 970n, M200: 970n });

    // A fee that was recognised as an exception is corrected too.
    const d = await world();
    const small = await collect(d.w, '100');
    const whole = await collectionFee(d.w, small, '150');
    assert.equal(whole.result.outcome, 'FEE_EXCEPTION');
    const right = await correct(d.w, d.f, whole, '15');
    assert.equal((await journalRow(right.exception_reversal_journal_id!)).reverses_journal_id, whole.result.journal_id);
    assert.deepEqual(await nonZero(d.w.book), { P100: 85n, M200: 85n });
    await assertBookIntegrity(w.book);
    await assertBookIntegrity(d.w.book);
  });

  test('a correction rests on a verified statement line about the same fee: its movement, payment or collection, and '
     + 'currency', async () => {
    const { w, f } = await world();
    await prefund(w, '2000');
    const paid = await payoutFee(w, { amount: '100', feeCap: '50', fee: '40' });
    const second = await payoutFee(w, { amount: '100', feeCap: '50', fee: '40' });
    const [c, d] = [await collect(w, '500'), await collect(w, '500')];
    const taken = await collectionFee(w, c, '30');
    const refused = async (of: RecordedFee, o: Parameters<typeof feeStatement>[3], code: string, message: RegExp, amount = '20') =>
      rejectsWith(propose(f.makerA, await feeStatement(w, of, amount, o)), code, message);
    await refused(paid, { source: 'CALLBACK' }, 'VR422', /only from a statement line asserting the fee/);
    await refused(paid, { authenticity: 'UNVERIFIED' }, 'VR412', /unverified evidence cannot correct a fee/);
    await refused(paid, { movementRef: `fee-${uid()}` }, 'VR412', /no debit is recorded for this line/);
    await refused(paid, { asset: 'FIAT:PEN' }, 'VR422', /asset FIAT:PEN does not match book asset FIAT:GHS/);
    await refused(paid, {}, 'VR422', /nothing to correct/, '40');
    const another = /the fee of another payment or collection/;
    await refused(paid, { providerExecutionId: second.about.providerExecutionId }, 'VR422', another);
    await refused(taken, { relatedMovementRef: d.movementRef }, 'VR422', another);
    await refused(paid, { ...taken.about }, 'VR422', another);
    await refused(taken, { ...paid.about }, 'VR422', another);
    const none = await observe(w, { source: 'STATEMENT', ...paid.about, amount: '0' });
    await rejectsWith(propose(f.makerA, none), 'VR422', /without a line of the fee/);
    // Only a recognised fee: not the payment itself, a second fee, a deposit or an unknown debit.
    const out = await executedPayout(w, '100');
    const deposit = `prefund-${uid()}`;
    await w.recon.call('recognize_prefund', [await observe(w, { assertion: 'PREFUND_RECEIPT', amount: '10', movementRef: deposit })]);
    const extra = `fee-${uid()}`;
    await w.recon.call('recognize_fee', [await observe(w, { ...paid.about, amount: '5', movementRef: extra })]);
    for (const movementRef of [out.debit, deposit, extra]) {
      await refused(paid, { movementRef }, 'VR412', /is not a recognised fee/);
    }
    const statement = await feeStatement(w, paid, '30');
    await rejectsWith(f.makerA.call('propose_fee_correction', [statement, 'x', 600]), 'VR422', /reason/);
    await rejectsWith(propose(f.makerA, statement, 0), 'VR422', /lifetime/);

    // Only in the caller's tenant, and each approval command consumes only its own action.
    const other = await world();
    await rejectsWith(propose(other.f.makerA, statement), 'VR403', /observation is not in the caller's scope/);
    const p = await propose(f.makerA, statement);
    await rejectsWith(approve(other.f.checkerB, p), 'VR403', /proposal is not in the caller's scope/);
    await rejectsWith(f.checkerB.call('approve_collection_correction', [p.proposal_id, p.payload_digest]), 'VR412',
      /FEE_CORRECTION, not a collection correction/);
    const q = await proposeCorrection(w, f.makerA);
    await rejectsWith(approve(f.checkerB, q), 'VR412', /PREFUND_CORRECTION, not a fee correction/);
    assert.deepEqual([await consumed(p.proposal_id), await consumed(q.proposal_id)], [0, 0]);
    assert.equal(await feeConsumed(paid.orderId!), '40');
  });

  test('another person approves the exact digest, once, before it expires; a fee corrected since is proposed again', async () => {
    const { w, f } = await world();
    await prefund(w, '1000');
    const paid = await payoutFee(w, { amount: '100', feeCap: '50', fee: '40' });
    const statement = await feeStatement(w, paid, '30');
    const p = await propose(f.makerA, statement);
    const second = await propose(f.makerA, statement);
    for (const k of [f.makerA, f.makerA2]) await rejectsWith(approve(k, p), 'VR428', /different people/);
    await rejectsWith(approve(f.checkerB, { ...p, payload_digest: '0'.repeat(64) }), 'VR409', /digest/);
    // Whatever the checker did not see is not approved: a proposal edited in the store no longer digests.
    for (const [column, value] of [['corrected_amount', '31'], ['exception_amount', '1'], ['fee_version', '1']] as const) {
      const was = await scalar(`SELECT ${column}::text FROM vr.approval_proposal WHERE proposal_id = $1`, [p.proposal_id]);
      const write = (v: unknown) => behindTheTriggers(`UPDATE vr.approval_proposal SET ${column} = $2 WHERE proposal_id = $1`, [p.proposal_id, v]);
      await write(value);
      await rejectsWith(approve(f.checkerB, p), 'VR409', /digest does not match/);
      await write(was);
    }
    const short = await propose(f.makerA, statement, 1);
    await sleep(1_100);
    await rejectsWith(approve(f.checkerB, short), 'VR410', /expired/);
    assert.equal(await feeConsumed(paid.orderId!), '40');

    await approve(f.checkerB, p);
    await rejectsWith(approve(f.checkerB, p), 'VR409', /already consumed/);
    await rejectsWith(approve(f.checkerB, second), 'VR412', /corrected after the proposal/);
    await rejectsWith(propose(f.makerA, statement), 'VR422', /nothing to correct/);
    // Corrected away and back again, the fee has its old amount and is still not what the second proposal saw.
    await correct(w, f, paid, '40');
    await rejectsWith(approve(f.checkerB, second), 'VR412', /corrected after the proposal/);
    assert.equal((await journals(w.book, 'R08')).length, 2);
    await assertBookIntegrity(w.book);
  });

  test('two people approve an exception knowingly: when the available money changed since the proposal, it is refused and '
     + 'stays open', async () => {
    const { w, f } = await world();
    await prefund(w, '150');
    const paid = await payoutFee(w, { amount: '100', feeCap: '50', fee: '20' });
    const p = await propose(f.makerA, await feeStatement(w, paid, '45'));
    assert.equal(p.exception_amount, '0');
    const out = await payout(w, { amount: '15' });
    const held = await nonZero(w.book);
    await rejectsWith(approve(f.checkerB, p), 'VR412', /would now record 10 as an exception, not the 0 that was proposed/);
    assert.deepEqual([await nonZero(w.book), await consumed(p.proposal_id), await frozen(w.book)], [held, 0, 'OPEN']);
    assert.deepEqual(await journals(w.book, 'R08'), [], 'a refused approval posts nothing');
    await w.api.call('cancel_order', [out.order_id]);
    await approve(f.checkerB, p);
    assert.deepEqual([await split(paid.orderId!), await nonZero(w.book)], [['45', '5', '0'], { P100: 5n, M200: 5n }]);
    await assertBookIntegrity(w.book);
  });

  test('a correction does not pass the execution gate: it applies while the tenant is paused and the perimeter is frozen', async () => {
    const { w, f } = await world();
    await prefund(w, '1000');
    const paid = await payoutFee(w, { amount: '100', feeCap: '50', fee: '40' });
    await executed(w, uuid(), '50');  // An unknown debit freezes the perimeter.
    await w.ops.call('pause_tenant', ['statement review']);
    const before = await nonZero(w.book);
    await correct(w, f, paid, '30');
    assert.deepEqual(await nonZero(w.book), { ...before, P100: before.P100! + 10n, M200: before.M200! + 10n });
    await rejectsWith(payout(w, { amount: '1' }), 'VR423');
    await assertBookIntegrity(w.book);
  });

  test('one debit line is one fact: the line of another debit is not a replay of it, and a fee is in the currency of the book', async () => {
    const { w } = await world();
    await prefund(w, '1000');
    const recorded = /already recorded with different facts/;
    const [c, d] = [await collect(w, '500'), await collect(w, '500')];
    const taken = await collectionFee(w, c, '30');
    const line = { source: 'STATEMENT', amount: '30', movementRef: taken.movementRef } as const;
    const unknown = { providerExecutionId: uuid() };
    await rejectsWith(w.recon.call('recognize_collection_fee',
      [await observe(w, { ...line, assertion: 'COLLECTION_FEE', relatedMovementRef: d.movementRef })]), 'VR409', recorded);
    await rejectsWith(w.recon.call('recognize_fee', [await observe(w, { ...line, assertion: 'FEE', ...unknown })]), 'VR409', recorded);
    await rejectsWith(w.recon.call('recognize_execution', [await observe(w, { ...line, assertion: 'EXECUTED', ...unknown })]),
      'VR409', recorded);
    // The fee of a payment is not the payment, also when both are of one amount.
    const p = await payout(w, { amount: '40', feeCap: '50' });
    await dispatch(w, p.instruction_id);
    const about = { amount: '40', movementRef: `fee-${uid()}`, providerExecutionId: p.provider_execution_id };
    await rejectsWith(w.recon.call('recognize_fee', [await observe(w, { ...about, assertion: 'FEE', asset: 'FIAT:PEN' })]), 'VR422',
      /asset does not match/);
    assert.equal(await scalar('SELECT fee_state FROM vr.reservation WHERE order_id = $1', [p.order_id]), 'HELD');
    const fee = await observe(w, { ...about, assertion: 'FEE' });
    await w.recon.call('recognize_fee', [fee]);
    await rejectsWith(w.recon.call('recognize_execution', [await observe(w, { ...about, assertion: 'EXECUTED' })]), 'VR409', recorded);
    assert.equal(await scalar('SELECT state FROM vr.payment_order WHERE order_id = $1', [p.order_id]), 'PROCESSING');
    // An unknown execution's debit is not the fee of a collection, and not the debit of another unknown execution.
    const lost = { amount: '7', movementRef: `exec-${uid()}` };
    await executed(w, unknown.providerExecutionId, '7', { movementRef: lost.movementRef });
    await rejectsWith(w.recon.call('recognize_collection_fee',
      [await observe(w, { ...lost, assertion: 'COLLECTION_FEE', relatedMovementRef: c.movementRef })]), 'VR409', recorded);
    await rejectsWith(executed(w, uuid(), '7', { movementRef: lost.movementRef }), 'VR409', recorded);
    // The same fact from another source still replays.
    for (const [command, obs] of [
      ['recognize_collection_fee', await observe(w, { ...line, ...taken.about })],
      ['recognize_fee', await observe(w, { ...about, assertion: 'FEE', source: 'STATEMENT' })],
      ['recognize_execution', await observe(w, { ...lost, assertion: 'EXECUTED', source: 'STATEMENT', ...unknown })]] as const) {
      assert.equal((await w.recon.call<{ replayed: boolean }>(command, [obs])).replayed, true);
    }
    await assertBookIntegrity(w.book);
  });

  test('approvals at the same time correct a fee once, and a payout at the same time sees what the correction left', async () => {
    const { w, f } = await world();
    await prefund(w, '150');
    const paid = await payoutFee(w, { amount: '100', feeCap: '50', fee: '20' });
    const statement = await feeStatement(w, paid, '30');
    const proposals = await Promise.all([0, 1, 2].map(() => propose(f.makerA, statement)));
    const { ok, errors } = await settle(proposals.flatMap((p) => [0, 1].map(() => approve(f.checkerB, p))));
    assert.equal(ok.length, 1);
    assert.ok(errors.length === 5 && errors.every((e) => e.code === 'VR409' || e.code === 'VR412'),
      `unexpected errors: ${errors.map((e) => `${e.code} ${e.message}`).join('; ')}`);
    assert.equal((await journals(w.book, 'R08')).length, 1);

    // Twenty are left. The correction takes fifteen, and a payout of ten waits for it.
    const higher = await propose(f.makerA, await feeStatement(w, paid, '45'));
    const slow = await stopsAtCommit('finance', w.tenant, await person('finance-c'));
    try {
      const correcting = settle([approve(slow.k, higher)]);
      await Promise.race([slow.atCommit, correcting]);
      const paying = settle([payout(w, { amount: '10' })]);
      await waitsForLock(w.api);
      slow.release();
      assert.deepEqual((await correcting).errors, []);
      assert.deepEqual((await paying).errors.map((e) => e.code), ['VR402']);
    } finally {
      slow.release();
    }
    assert.deepEqual(await nonZero(w.book), { P100: 5n, M200: 5n });
    await assertBookIntegrity(w.book);
  });

  test('the tables refuse a fee that does not match its journals and a correction that did not happen, whoever writes it', async () => {
    const { w, f } = await world();
    await prefund(w, '1000');
    const paid = await payoutFee(w, { amount: '100', feeCap: '50', fee: '40' });
    const unmatched = /the fee of order .* does not match its journals/;
    const set = (change: string) => admin.query(`UPDATE vr.reservation SET ${change} WHERE order_id = $1`, [paid.orderId]);
    await rejectsWith(set('fee_consumed = 30, fee_released = 20'), 'VR500', unmatched);
    await rejectsWith(set('fee_excess = 5'), 'VR500', unmatched);
    const first = await correct(w, f, paid, '30');
    await rejectsWith(set(`fee_journal_id = '${paid.result.fee_journal_id as string}'`), 'VR500', unmatched);

    const copy = (change: Record<string, unknown>) => admin.query(
      `INSERT INTO vr.fee_correction
       SELECT (jsonb_populate_record(x, $2::jsonb)).* FROM vr.fee_correction x WHERE x.order_id = $1`,
      [paid.orderId, JSON.stringify(change)]);
    await rejectsWith(copy({}), '23505');
    await rejectsWith(copy({ collection_id: uuid() }), '23514', /fee_correction_of_one/);
    await rejectsWith(copy({ corrected_exception: 5 }), '23514', /fee_correction_parts/);
    await rejectsWith(copy({ fee_reversal_journal_id: null }), '23514', /fee_correction_reversals/);
    await rejectsWith(copy({ release_journal_id: null }), '23514', /fee_correction_cap/);
    // A second correction that nobody posted: it starts from the fee in force, but no journal carries it.
    const p = await propose(f.makerA, await feeStatement(w, paid, '35'));
    const posted = await journals(w.book, 'J01');
    const invented = { proposal_id: p.proposal_id, version: 2, original_amount: 30, corrected_amount: 35,
                       original_fee_journal_id: first.corrected_fee_journal_id, corrected_fee_journal_id: paid.result.fee_journal_id,
                       fee_reversal_journal_id: posted[0]!.journal_id, release_journal_id: paid.result.release_journal_id };
    await rejectsWith(copy({ ...invented, version: 3 }), 'VR500', /does not start from the fee that was in force/);
    await rejectsWith(copy(invented), 'VR500', /does not match its journals \(J08, R08, R09\)/);
    await rejectsWith(admin.query('UPDATE vr.fee_correction SET corrected_amount = 1 WHERE order_id = $1', [paid.orderId]), 'VR500');
    await assertBookIntegrity(w.book);
  });
});
