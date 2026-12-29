// Checker rejection (0025, 0026): a checker who will not approve says so, with a reason. A payout under review is
// rejected and released at once; a settlement batch proposal, and since 0026 any other proposal of the approval
// envelope, is rejected and consumed. Each is decided once, by a person other than its maker, on its exact digest,
// and nothing rejected is approved afterwards or takes effect. Since 0027 the table of decisions itself refuses
// one by the proposal's maker, whoever writes it.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, apiKey, approveBatch, approveMatch, approveResume, approveUnfreeze, askAll, assertBookIntegrity, bound, collectedAmount, commitBatch,
  creditedTotal,
  dispatch, executed, feeConsumed, financeFor, invoiceState, journals, limitsOf, limitsWorld, merchantWorld, nonZero, orderState, outboxTypes,
  payout, PAYOUT_LIMITS, person, platformWorld, prefund, proposeBatch, proposeCollectionCorrection, proposeCollectionMatch,
  proposeCorrection, proposeCreditNote,
  proposeDebitCorrection, proposeDestination, proposeFeeCorrection, proposeLimits, proposePaymentReversal, proposeResume, proposeReversal, proposeUnfreeze, rejectsWith,
  returnedAmount, reviewOf, row, scalar, settle, settlementDestination, settlementFinance, sha, sleep, uid, uuid, type Accepted, type BatchProposal,
  type MerchantWorld, type PayoutInput, type Proposed,
} from './harness.ts';

interface Rejection {
  instruction_id: string; order_id: string; state: string; journal_id?: string; rejected_at: string;
  rejection_reason: string; replayed: boolean;
}
interface BatchRejection { proposal_id: string; decision: string; rejected_at: string; rejection_reason: string }
interface ProposalRejection extends BatchRejection { action: string }

const UNKNOWN_SUPPLIER = 'the beneficiary is not a supplier the merchant knows';
const WRONG_LINES = 'the lines do not match the payable statement';
const NOT_JUSTIFIED = 'the evidence does not justify it';

/** The payout's exact instruction digest, as its checker sees it. */
const digestOf = (a: Accepted) =>
  scalar<string>('SELECT payload_digest FROM vr.execution_instruction WHERE instruction_id = $1', [a.instruction_id]);
const rejectPayout = async (k: Kernel, a: Accepted, reason = UNKNOWN_SUPPLIER, digest?: string) =>
  k.call<Rejection>('reject_payout', [a.instruction_id, digest ?? await digestOf(a), reason]);
const approvePayout = async (k: Kernel, a: Accepted) =>
  k.call<{ approved_at: string; replayed: boolean }>('approve_payout', [a.instruction_id, await digestOf(a)]);
const rejectBatch = (k: Kernel, p: BatchProposal, reason = WRONG_LINES, digest?: string) =>
  k.call<BatchRejection>('reject_settlement_batch', [p.proposal_id, digest ?? p.payload_digest, reason]);
const rejectProposal = (k: Kernel, p: Proposed, reason = NOT_JUSTIFIED, digest?: string) =>
  k.call<ProposalRejection>('reject_proposal', [p.proposal_id, digest ?? p.payload_digest, reason]);
/** The person behind a world's operations login, who proposes its resumes, unfreezes and raises of payout limits. */
const opsPerson = (w: MerchantWorld) =>
  scalar<string>('SELECT person_id::text FROM vr.login_binding WHERE login_name = $1', [w.ops.login]);
const register = async (k: Kernel) => (await k.call<{ beneficiary_version_id: string }>(
  'register_beneficiary', ['MTN_MOMO_GH', sha(`dest-${uid()}`)])).beneficiary_version_id;
/** The order, its instruction and its reservation's principal, as the superuser sees them. */
const statesOf = (a: Accepted) => row<{ order_state: string; instruction_state: string; principal_state: string }>(
  `SELECT o.state AS order_state, i.state AS instruction_state, r.principal_state
     FROM vr.payment_order o JOIN vr.execution_instruction i ON i.order_id = o.order_id
     JOIN vr.reservation r ON r.reservation_id = i.reservation_id
    WHERE o.order_id = $1`, [a.order_id]);
const decisionOf = (a: Accepted) => row<{ approved: boolean; rejected: boolean }>(
  `SELECT approved_at IS NOT NULL AS approved, rejected_at IS NOT NULL AS rejected FROM vr.payout_review
    WHERE instruction_id = $1`, [a.instruction_id]);

describe('checker rejection', () => {
  test('a checker rejects a payout under review with a reason: its hold returns at once, and it can never be approved '
     + 'or dispatched, by a replay or a later request', async () => {
    // Under the book's default policy every payout waits for a checker.
    const w = await merchantWorld({ payoutReview: 'default' });
    await prefund(w, '10000');
    const makerPerson = await person('maker');
    const checkerPerson = await person('checker');
    const maker = await apiKey(w.tenant, ['payout', 'read'], makerPerson);
    const makerAsChecker = await apiKey(w.tenant, ['checker', 'read'], makerPerson);
    const checker = await apiKey(w.tenant, ['checker', 'read'], checkerPerson);
    const reader = await apiKey(w.tenant, ['read'], await person('reader'));
    const ben = await register(maker);
    const other = await payout(w, { amount: '100', beneficiary: ben, kernel: maker });
    const withoutP = await nonZero(w.book);
    const idemKey = `idem-${uid()}`;
    const merchantRef = `ref-${uid()}`;
    const p = await payout(w, { amount: '700', feeCap: '30', beneficiary: ben, kernel: maker, idemKey, merchantRef });
    assert.deepEqual(p.review, reviewOf('high_value', 'new_beneficiary'));
    assert.deepEqual(await nonZero(w.book), { ...withoutP, P100: withoutP.P100! - 730n, P120: withoutP.P120! + 730n,
                                              M200: withoutP.M200! - 730n, M220: withoutP.M220! + 730n });

    // A rejection names a reason and the exact instruction digest, and comes from a checker who is not the maker.
    await rejectsWith(rejectPayout(checker, p, 'no'), 'VR422', /reason of 3-500 characters/);
    await rejectsWith(rejectPayout(checker, p, UNKNOWN_SUPPLIER, sha(`made-up-${uid()}`)), 'VR409',
      /the rejected digest does not match the instruction/);
    await rejectsWith(rejectPayout(checker, p, UNKNOWN_SUPPLIER, await digestOf(other)), 'VR409',
      /the rejected digest does not match the instruction/);
    await rejectsWith(rejectPayout(makerAsChecker, p), 'VR428', /maker and checker must be different people/);
    for (const k of [reader, maker, w.api]) {
      await rejectsWith(rejectPayout(k, p), 'VR403', /scopes do not include checker/);
    }
    const stranger = await merchantWorld({ payoutReview: 'default' });
    const strangerChecker = await apiKey(stranger.tenant, ['checker', 'read'], await person('stranger-checker'));
    await rejectsWith(rejectPayout(strangerChecker, p), 'VR403', /not in the caller's scope/);
    assert.deepEqual(await statesOf(p), { order_state: 'RESERVED', instruction_state: 'PREPARED', principal_state: 'HELD' });

    // The checker rejects it. A repeat returns the rejection already given, whatever reason it names.
    const r = await rejectPayout(checker, p);
    assert.deepEqual([r.instruction_id, r.order_id, r.state, r.rejection_reason, r.replayed],
                     [p.instruction_id, p.order_id, 'CANCELLED', UNKNOWN_SUPPLIER, false]);
    const again = await rejectPayout(checker, p, 'a different reason');
    assert.deepEqual([again.state, again.rejected_at, again.rejection_reason, again.replayed],
                     ['CANCELLED', r.rejected_at, UNKNOWN_SUPPLIER, true]);

    // Rejected internally, not unknown: the hold returned at once, principal and fee cap, in one journal.
    assert.deepEqual(await nonZero(w.book), withoutP);
    assert.deepEqual(await statesOf(p),
                     { order_state: 'CANCELLED', instruction_state: 'CANCELLED_BEFORE_DISPATCH', principal_state: 'RELEASED' });
    assert.equal(await scalar('SELECT journal_kind FROM vr.journal WHERE journal_id = $1', [r.journal_id]), 'R05');
    assert.deepEqual(await outboxTypes(w.tenant, p.order_id), ['order.reserved', 'payout.review_required', 'payout.rejected']);
    assert.deepEqual((await row<{ payload: unknown }>(
      `SELECT payload FROM vr.outbox WHERE tenant_id = $1 AND event_type = 'payout.rejected'`, [w.tenant])).payload,
      { order_id: p.order_id, state: 'CANCELLED', journal_id: r.journal_id });

    // It can never be approved or dispatched: not by its checker, the gateway, a replay of its acceptance or a new
    // request under its reference.
    await rejectsWith(approvePayout(checker, p), 'VR412', /only a prepared payout can be approved, not CANCELLED_BEFORE_DISPATCH/);
    await rejectsWith(w.gateway.call('commit_dispatch', [p.instruction_id]), 'VR412', /cancelled before dispatch/);
    assert.deepEqual(await w.gateway.call('expire_hold', [p.instruction_id]),
                     { instruction_id: p.instruction_id, state: 'CANCELLED_BEFORE_DISPATCH', replayed: true });
    const replay = await payout(w, { amount: '700', feeCap: '30', beneficiary: ben, kernel: maker, idemKey, merchantRef });
    assert.deepEqual([replay.order_id, replay.instruction_id, replay.replayed], [p.order_id, p.instruction_id, true]);
    await rejectsWith(payout(w, { amount: '700', feeCap: '30', beneficiary: ben, kernel: maker, merchantRef }), 'VR409',
      /merchant reference is already used/);
    assert.equal((await maker.call<{ replayed: boolean }>('cancel_order', [p.order_id])).replayed, true);
    assert.equal(await scalar<number>(
      'SELECT count(*)::int FROM vr.execution_instruction WHERE tenant_id = $1 AND dispatch_committed_at IS NOT NULL',
      [w.tenant]), 0);

    // The merchant's logins read the rejection and its reason, without the people in it; staff see who rejected it.
    assert.deepEqual((await reader.pool.query(
      `SELECT approved_at, rejected_at IS NOT NULL AS rejected, rejection_reason FROM vr.payout_review
        WHERE instruction_id = $1`, [p.instruction_id])).rows,
      [{ approved_at: null, rejected: true, rejection_reason: UNKNOWN_SUPPLIER }]);
    await rejectsWith(reader.pool.query('SELECT checker_person_id FROM vr.payout_review'), '42501');
    assert.deepEqual(await row(
      'SELECT checker_login::text, checker_person_id::text FROM vr.payout_review WHERE instruction_id = $1',
      [p.instruction_id]), { checker_login: checker.login, checker_person_id: checkerPerson });

    // A rejection does not make the beneficiary known: only an approval does.
    assert.equal((await payout(w, { amount: '100', beneficiary: ben, kernel: maker })).review?.new_beneficiary, true);
    // The other payout still waits for its own decision, and goes out once approved.
    await approvePayout(checker, other);
    await dispatch(w, other.instruction_id);
    await assertBookIntegrity(w.book);
  });

  test('a payout is decided once: an approved payout is not rejected, a rejected one is not approved, and an approval '
     + 'and a rejection at the same time cannot both stand', async () => {
    const w = await merchantWorld({ payoutReview: 'default' });
    await prefund(w, '10000');
    const maker = await apiKey(w.tenant, ['payout', 'read'], await person('maker'));
    const alice = await apiKey(w.tenant, ['checker', 'read'], await person('checker-alice'));
    const bob = await apiKey(w.tenant, ['checker', 'read'], await person('checker-bob'));
    const ben = await register(maker);
    const pay = (o: Partial<PayoutInput> = {}) => payout(w, { amount: '100', beneficiary: ben, kernel: maker, ...o });

    // Approved first: a rejection afterwards is refused, by the same checker or another, and the payout goes out.
    const p = await pay();
    await approvePayout(alice, p);
    await rejectsWith(rejectPayout(bob, p), 'VR409', /this payout was already approved; a checker decides once/);
    await rejectsWith(rejectPayout(alice, p), 'VR409', /already approved/);
    await dispatch(w, p.instruction_id);

    // An approval and a rejection at the same time: one decision stands, and the payout follows it.
    for (let i = 0; i < 4; i++) {
      const q = await pay();
      const both = await settle<unknown>([approvePayout(alice, q), rejectPayout(bob, q)]);
      assert.equal(both.ok.length, 1);
      const d = await decisionOf(q);
      assert.notEqual(d.approved, d.rejected);
      assert.deepEqual(both.errors.map((e) => e.code), [d.approved ? 'VR409' : 'VR412']);
      assert.equal((await statesOf(q)).instruction_state, d.approved ? 'PREPARED' : 'CANCELLED_BEFORE_DISPATCH');
      if (d.approved) await dispatch(w, q.instruction_id);
    }

    // The table holds one decision whoever writes it: no approval beside a rejection, no rejection undone, and no
    // decision without a person.
    const r = await pay();
    await rejectPayout(alice, r);
    await rejectsWith(admin.query(
      'UPDATE vr.payout_review SET approved_digest = $2, approved_at = now() WHERE instruction_id = $1',
      [r.instruction_id, await digestOf(r)]), '23514', /payout_review_one_decision/);
    await rejectsWith(admin.query(
      'UPDATE vr.payout_review SET rejected_at = NULL, rejection_reason = NULL WHERE instruction_id = $1',
      [r.instruction_id]), 'VR500', /can be set only once/);
    const s = await pay();
    await rejectsWith(admin.query(
      `UPDATE vr.payout_review SET rejected_at = now(), rejection_reason = 'forged', checker_login = 'nobody'
        WHERE instruction_id = $1`, [s.instruction_id]), '23514', /payout_review_approval/);

    // Only a prepared payout under review is rejected: not one its maker withdrew, nor one that needs no checker.
    const withdrawn = await pay();
    await maker.call('cancel_order', [withdrawn.order_id]);
    await rejectsWith(rejectPayout(alice, withdrawn), 'VR412',
      /only a prepared payout can be rejected, not CANCELLED_BEFORE_DISPATCH/);
    const free = await merchantWorld();
    await prefund(free, '1000');
    const unreviewed = await payout(free, { amount: '100' });
    assert.equal(unreviewed.review, null);
    const freeChecker = await apiKey(free.tenant, ['checker', 'read'], await person('free-checker'));
    await rejectsWith(rejectPayout(freeChecker, unreviewed), 'VR412', /this payout needs no checker/);

    // A rejection gives no authority: it releases after the hold has run out and while the tenant is paused,
    // when nothing can be approved.
    const late = await pay({ holdSeconds: 1 });
    const paused = await pay();
    await sleep(1100);
    await rejectsWith(approvePayout(alice, late), 'VR410', /hold has expired/);
    assert.equal((await rejectPayout(alice, late)).state, 'CANCELLED');
    await w.ops.call('pause_tenant', ['the merchant reported a stolen session']);
    await rejectsWith(approvePayout(alice, paused), 'VR423');
    assert.equal((await rejectPayout(bob, paused)).state, 'CANCELLED');
    assert.deepEqual(await statesOf(paused),
                     { order_state: 'CANCELLED', instruction_state: 'CANCELLED_BEFORE_DISPATCH', principal_state: 'RELEASED' });
    await assertBookIntegrity(w.book);
    await assertBookIntegrity(free.book);
  });

  test('a finance checker rejects a settlement batch proposal with a reason: no batch, nothing moves, and the proposal '
     + 'is consumed, never approved or committed', async () => {
    const w = await merchantWorld();
    const f = await settlementFinance(w);
    const d = await settlementDestination(w);
    await prefund(w, '10000');
    const before = await nonZero(w.book);
    const p = await proposeBatch(f.makerA, w.book, d.destination_id, ['600', '400']);

    // A rejection names a reason and the exact digest, and comes from a finance person who is not the maker.
    await rejectsWith(rejectBatch(f.checkerB, p, 'no'), 'VR422', /reason of 3-500 characters/);
    await rejectsWith(rejectBatch(f.makerA, p), 'VR428', /maker and checker must be different people/);
    await rejectsWith(rejectBatch(f.makerA2, p), 'VR428', /maker and checker must be different people/);
    await rejectsWith(rejectBatch(f.checkerB, p, WRONG_LINES, '0'.repeat(64)), 'VR409',
      /the rejected digest does not match the proposal/);
    await rejectsWith(w.ops.call('reject_settlement_batch', [p.proposal_id, p.payload_digest, WRONG_LINES]), '42501');
    const stranger = await merchantWorld();
    await rejectsWith(rejectBatch(await bound('finance', stranger.tenant, await person('stranger-finance')), p), 'VR403',
      /proposal is not in the caller's scope/);
    const other = await proposeDestination(f.makerA, w.book);
    await rejectsWith(f.checkerB.call('reject_settlement_batch', [other.proposal_id, other.payload_digest, WRONG_LINES]),
      'VR412', /proposal is a SETTLEMENT_DESTINATION, not a settlement batch/);

    // The checker rejects it.
    const r = await rejectBatch(f.checkerB, p);
    assert.deepEqual([r.proposal_id, r.decision, r.rejection_reason], [p.proposal_id, 'REJECTED', WRONG_LINES]);
    // The rejection consumed the proposal: no second decision, no approval, and no batch to commit.
    await rejectsWith(rejectBatch(f.checkerB, p), 'VR409', /this proposal was already approved, rejected or withdrawn/);
    await rejectsWith(approveBatch(f.checkerB, p), 'VR409', /this approval was already consumed/);
    await rejectsWith(commitBatch(w.ops, p.proposal_id, p.payload_digest), 'VR403', /not in the caller's scope/);
    assert.equal(await scalar<number>('SELECT count(*)::int FROM vr.settlement_batch WHERE tenant_id = $1', [w.tenant]), 0);
    assert.deepEqual(await nonZero(w.book), before);

    // The consumption records the decision, who made it and why, and no result.
    assert.deepEqual(await row(
      `SELECT decision, rejection_reason, checker_person_id::text,
              num_nonnulls(result_journal_id, result_destination_id, result_control_change_id, result_limit_change_id,
                           result_batch_id) AS results
         FROM vr.approval_consumption WHERE proposal_id = $1`, [p.proposal_id]),
      { decision: 'REJECTED', rejection_reason: WRONG_LINES, checker_person_id: f.personB, results: 0 });
    // The merchant reads the decision and its reason, not who made it.
    assert.deepEqual((await w.api.pool.query(
      'SELECT decision, rejection_reason FROM vr.approval_consumption WHERE proposal_id = $1', [p.proposal_id])).rows,
      [{ decision: 'REJECTED', rejection_reason: WRONG_LINES }]);
    await rejectsWith(w.api.pool.query('SELECT checker_login FROM vr.approval_consumption'), '42501');
    assert.deepEqual(await outboxTypes(w.tenant, p.proposal_id), ['approval.proposed', 'approval.rejected']);
    assert.deepEqual((await row<{ payload: unknown }>(
      `SELECT payload FROM vr.outbox WHERE aggregate_id = $1 AND event_type = 'approval.rejected'`, [p.proposal_id])).payload,
      { proposal_id: p.proposal_id, action: 'SETTLEMENT_BATCH', book_id: w.book });

    // The rejection blocks nothing else: the corrected batch is proposed, approved and committed. An approved batch
    // is not rejected afterwards.
    const fixed = await proposeBatch(f.makerA, w.book, d.destination_id, ['600', '350']);
    await approveBatch(f.checkerB, fixed);
    await rejectsWith(rejectBatch(f.checkerB, fixed), 'VR409', /this proposal was already approved, rejected or withdrawn/);
    assert.equal((await commitBatch(w.ops, fixed.proposal_id, fixed.payload_digest)).state, 'COMMITTED');

    // A rejection moves nothing, so an expired proposal can still be rejected; it can no longer be approved.
    const lapsed = await proposeBatch(f.makerA, w.book, d.destination_id, ['100'], { ttlSeconds: 1 });
    await sleep(1100);
    await rejectsWith(approveBatch(f.checkerB, lapsed), 'VR410', /expired/);
    assert.equal((await rejectBatch(f.checkerB, lapsed)).decision, 'REJECTED');

    // An approval and a rejection at the same time, by two checkers: one decision stands, and a batch exists only
    // for an approval.
    const checkerC = await bound('finance', w.tenant, await person('finance-c'));
    for (let i = 0; i < 3; i++) {
      const q = await proposeBatch(f.makerA, w.book, d.destination_id, ['10']);
      const both = await settle<unknown>([approveBatch(f.checkerB, q), rejectBatch(checkerC, q)]);
      assert.equal(both.ok.length, 1);
      assert.deepEqual(both.errors.map((e) => e.code), ['VR409']);
      const decided = await row<{ decision: string; batches: number }>(
        `SELECT a.decision, (SELECT count(*)::int FROM vr.settlement_batch b WHERE b.batch_id = a.proposal_id) AS batches
           FROM vr.approval_consumption a WHERE a.proposal_id = $1`, [q.proposal_id]);
      assert.equal(decided.batches, decided.decision === 'APPROVED' ? 1 : 0);
    }

    // The table: a decision never changes; a rejection has a reason and no result, an approval one result and no reason.
    await rejectsWith(admin.query(`UPDATE vr.approval_consumption SET decision = 'APPROVED' WHERE proposal_id = $1`,
                                  [p.proposal_id]), 'VR500', /append-only/);
    const forged = await proposeBatch(f.makerA, w.book, d.destination_id, ['10']);
    const forge = (decision: string, reason: string | null, journal: string | null) => admin.query(
      `INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, decision,
                                            rejection_reason, result_journal_id)
       VALUES ($1, $2, 'nobody', $3, $4, $5, $6)`, [forged.proposal_id, w.tenant, f.personB, decision, reason, journal]);
    await rejectsWith(forge('REJECTED', null, null), '23514', /approval_consumption_result/);
    await rejectsWith(forge('REJECTED', 'a forged rejection', uuid()), '23514', /approval_consumption_result/);
    await rejectsWith(forge('APPROVED', 'a forged approval', uuid()), '23514', /approval_consumption_result/);
    await rejectsWith(forge('CANCELLED', 'a forged decision', null), '23514', /approval_consumption_decision_check/);
    await assertBookIntegrity(w.book);
  });

  test('a finance checker rejects any other proposal of the envelope with a reason: a correction, a destination, a '
     + 'raise of payout limits, an unfreeze, a resume, an invoice reversal, a credit note, a payment reversal '
     + 'and the corrections of a collection, of a fee and of a debit are consumed, and none takes effect',
  async () => {
    const w = await limitsWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '5000');
    const correction = await proposeCorrection(w, f.makerA);
    const destination = await proposeDestination(f.makerA, w.book);
    const raise = await proposeLimits(w.ops, w.book, { ...PAYOUT_LIMITS, payout_velocity_amount: '50000', payout_velocity_count: 20 });
    const balances = await nonZero(w.book);
    const limits = await limitsOf(w.book);

    // A rejection names a reason and the exact digest, and comes from a finance person of the proposal's tenant who
    // is not its maker, in any login. A settlement batch proposal has its own command (0025).
    await rejectsWith(rejectProposal(f.checkerB, destination, 'no'), 'VR422', /reason of 3-500 characters/);
    await rejectsWith(rejectProposal(f.makerA, destination), 'VR428', /maker and checker must be different people/);
    await rejectsWith(rejectProposal(f.makerA2, destination), 'VR428', /maker and checker must be different people/);
    await rejectsWith(rejectProposal(f.checkerB, destination, NOT_JUSTIFIED, sha(`made-up-${uid()}`)), 'VR409',
      /the rejected digest does not match the proposal/);
    await rejectsWith(rejectProposal(f.checkerB, destination, NOT_JUSTIFIED, correction.payload_digest), 'VR409',
      /the rejected digest does not match the proposal/);
    const opsAsFinance = await bound('finance', w.tenant, await opsPerson(w));
    await rejectsWith(rejectProposal(opsAsFinance, raise), 'VR428', /maker and checker must be different people/);
    await rejectsWith(w.ops.call('reject_proposal', [raise.proposal_id, raise.payload_digest, NOT_JUSTIFIED]), '42501');
    const other = await merchantWorld();
    const otherFinance = await settlementFinance(other);
    await rejectsWith(rejectProposal(otherFinance.checkerB, destination), 'VR403', /proposal is not in the caller's scope/);
    const batch = await proposeBatch(otherFinance.makerA, other.book, (await settlementDestination(other)).destination_id,
                                     ['10']);
    await rejectsWith(rejectProposal(otherFinance.checkerB, batch), 'VR412',
      /a settlement batch proposal is rejected with reject_settlement_batch/);

    // The checker rejects each. Nothing it proposed takes effect: no correction, no destination, no new limits.
    for (const p of [correction, destination, raise]) {
      const r = await rejectProposal(f.checkerB, p);
      assert.deepEqual([r.proposal_id, r.decision, r.rejection_reason], [p.proposal_id, 'REJECTED', NOT_JUSTIFIED]);
    }
    assert.deepEqual(await nonZero(w.book), balances);
    assert.deepEqual(await journals(w.book, 'R01'), []);
    assert.deepEqual(await limitsOf(w.book), limits);
    assert.equal(await scalar<number>('SELECT count(*)::int FROM vr.settlement_destination WHERE book_id = $1', [w.book]), 0);
    // Each rejection consumed its proposal: no approval and no second decision follow.
    await rejectsWith(f.checkerB.call('approve_prefund_correction', [correction.proposal_id, correction.payload_digest]),
      'VR409', /this approval was already consumed/);
    await rejectsWith(f.checkerB.call('approve_settlement_destination', [destination.proposal_id, destination.payload_digest]),
      'VR409', /this approval was already consumed/);
    await rejectsWith(f.checkerB.call('approve_payout_limits', [raise.proposal_id, raise.payload_digest]), 'VR409',
      /this approval was already consumed/);
    await rejectsWith(rejectProposal(f.checkerB, raise), 'VR409', /this proposal was already approved, rejected or withdrawn/);

    // An approved proposal is not rejected afterwards. An expired one can no longer be approved, but is still rejected.
    const approved = await proposeDestination(f.makerA, w.book);
    await f.checkerB.call('approve_settlement_destination', [approved.proposal_id, approved.payload_digest]);
    await rejectsWith(rejectProposal(f.checkerB, approved), 'VR409', /this proposal was already approved, rejected or withdrawn/);
    const lapsed = await proposeDestination(f.makerA, w.book, sha(`bank-account-${uid()}`), 'GH', 1);
    await sleep(1100);
    await rejectsWith(f.checkerB.call('approve_settlement_destination', [lapsed.proposal_id, lapsed.payload_digest]),
      'VR410', /expired/);
    assert.equal((await rejectProposal(f.checkerB, lapsed)).decision, 'REJECTED');

    // A rejection gives no authority, so it needs neither an open book nor an open tenant: the unfreeze proposed over a
    // frozen book and the resume proposed for the paused tenant are rejected, and both stay closed.
    assert.equal((await executed(w, uuid(), '50')).outcome, 'UNKNOWN_IDENTITY_DEBIT');
    assert.deepEqual(await askAll(w), ['REFUSED'], 'the evidence of the correction that was rejected');
    const unfreeze = await proposeUnfreeze(w);
    await w.ops.call('pause_tenant', ['the merchant reported a stolen session']);
    const resumal = await proposeResume(w);
    for (const p of [unfreeze, resumal]) {
      await rejectsWith(rejectProposal(opsAsFinance, p), 'VR428', /maker and checker must be different people/);
      assert.equal((await rejectProposal(f.checkerB, p)).decision, 'REJECTED');
    }
    await rejectsWith(approveUnfreeze(f.checkerB, unfreeze), 'VR409', /this approval was already consumed/);
    await rejectsWith(approveResume(f.checkerB, resumal), 'VR409', /this approval was already consumed/);
    assert.deepEqual(await row(
      `SELECT t.execution_state, b.restriction_state FROM vr.tenant t JOIN vr.book b ON b.tenant_id = t.tenant_id
        WHERE b.book_id = $1`, [w.book]), { execution_state: 'PAUSED', restriction_state: 'FROZEN' });

    // An invoice reversal in the corporate book, the same way: the invoice stays issued.
    const pw = await platformWorld();
    const reversal = await proposeReversal(pw);
    await rejectsWith(rejectProposal(pw.makerA2, reversal), 'VR428', /maker and checker must be different people/);
    assert.equal((await rejectProposal(pw.checkerB, reversal)).decision, 'REJECTED');
    await rejectsWith(pw.checkerB.call('approve_invoice_reversal', [reversal.proposal_id, reversal.payload_digest]),
      'VR409', /this approval was already consumed/);
    assert.equal(await invoiceState(reversal.invoice_id), 'ISSUED');
    assert.deepEqual(await journals(pw.book, 'J16'), []);
    // A credit note too: nothing is credited, and nothing is owed back.
    const credit = await proposeCreditNote(pw);
    await rejectsWith(rejectProposal(pw.makerA2, credit), 'VR428', /maker and checker must be different people/);
    assert.equal((await rejectProposal(pw.checkerB, credit)).decision, 'REJECTED');
    await rejectsWith(pw.checkerB.call('approve_credit_note', [credit.proposal_id, credit.payload_digest]),
      'VR409', /this approval was already consumed/);
    assert.equal(await creditedTotal(credit.invoice_id), '0');
    assert.deepEqual(await journals(pw.book, 'R11'), []);
    // A payment reversal too: nothing is posted, and its case stays open for another proposal.
    const m = await merchantWorld();
    const mf = await financeFor(m.tenant);
    const back = await proposePaymentReversal(m, mf.makerA);
    await rejectsWith(rejectProposal(mf.makerA2, back), 'VR428', /maker and checker must be different people/);
    assert.equal((await rejectProposal(mf.checkerB, back)).decision, 'REJECTED');
    await rejectsWith(mf.checkerB.call('approve_payment_reversal', [back.proposal_id, back.payload_digest]),
      'VR409', /this approval was already consumed/);
    assert.equal(await returnedAmount(back.order_id), '0');
    assert.deepEqual(await journals(m.book, 'R07'), []);
    assert.equal(await scalar('SELECT state FROM vr.payment_reversal WHERE reversal_id = $1', [back.reversal_id]), 'VALIDATING');
    // The correction of a collection too: nothing is posted, and the collection keeps its amount.
    const lower = await proposeCollectionCorrection(m, mf.makerA);
    await rejectsWith(rejectProposal(mf.makerA2, lower), 'VR428', /maker and checker must be different people/);
    assert.equal((await rejectProposal(mf.checkerB, lower)).decision, 'REJECTED');
    await rejectsWith(mf.checkerB.call('approve_collection_correction', [lower.proposal_id, lower.payload_digest]),
      'VR409', /this approval was already consumed/);
    assert.equal(await collectedAmount(lower.collection_id), '1000');
    assert.deepEqual(await journals(m.book, 'R02'), []);
    const matched = await proposeCollectionMatch(m, mf.makerA);
    await rejectsWith(rejectProposal(mf.makerA2, matched), 'VR428', /maker and checker must be different people/);
    assert.equal((await rejectProposal(mf.checkerB, matched)).decision, 'REJECTED');
    await rejectsWith(approveMatch(mf.checkerB, matched), 'VR409', /this approval was already consumed/);
    const taken = await proposeFeeCorrection(m, mf.makerA);
    await rejectsWith(rejectProposal(mf.makerA2, taken), 'VR428', /maker and checker must be different people/);
    assert.equal((await rejectProposal(mf.checkerB, taken)).decision, 'REJECTED');
    await rejectsWith(mf.checkerB.call('approve_fee_correction', [taken.proposal_id, taken.payload_digest]),
      'VR409', /this approval was already consumed/);
    assert.equal(await feeConsumed(taken.order_id), '40');
    assert.deepEqual(await journals(m.book, 'R08'), []);
    const debited = await proposeDebitCorrection(m, mf.makerA);
    await rejectsWith(rejectProposal(mf.makerA2, debited), 'VR428', /maker and checker must be different people/);
    assert.equal((await rejectProposal(mf.checkerB, debited)).decision, 'REJECTED');
    await rejectsWith(mf.checkerB.call('approve_debit_correction', [debited.proposal_id, debited.payload_digest]),
      'VR409', /this approval was already consumed/);
    assert.equal(await orderState(debited.order_id), 'EXECUTED');
    assert.deepEqual(await journals(m.book, 'R06'), []);

    // Each consumption records the decision, who made it and why, and no result; the outbox announces each rejection.
    const rejected = [correction, destination, raise, lapsed, unfreeze, resumal, reversal, credit, back, lower, matched, taken, debited];
    assert.deepEqual((await admin.query(
      `SELECT p.action, a.decision, a.rejection_reason, a.checker_person_id::text AS checker,
              num_nonnulls(a.result_journal_id, a.result_destination_id, a.result_control_change_id,
                           a.result_limit_change_id, a.result_batch_id, a.result_match_id) AS results
         FROM vr.approval_consumption a JOIN vr.approval_proposal p USING (proposal_id)
        WHERE a.proposal_id = ANY ($1::uuid[]) ORDER BY a.consumed_at`, [rejected.map((p) => p.proposal_id)])).rows,
      [['PREFUND_CORRECTION', f.personB], ['SETTLEMENT_DESTINATION', f.personB], ['PAYOUT_LIMITS', f.personB],
       ['SETTLEMENT_DESTINATION', f.personB], ['BOOK_UNFREEZE', f.personB], ['TENANT_RESUME', f.personB],
       ['INVOICE_REVERSAL', pw.personB], ['CREDIT_NOTE', pw.personB], ['PAYMENT_REVERSAL', mf.personB],
       ['COLLECTION_CORRECTION', mf.personB], ['COLLECTION_MATCH', mf.personB], ['FEE_CORRECTION', mf.personB],
       ['DEBIT_CORRECTION', mf.personB]].map(([action, checker]) =>
        ({ action, decision: 'REJECTED', rejection_reason: NOT_JUSTIFIED, checker, results: 0 })));
    assert.deepEqual((await admin.query(
      `SELECT array_agg(event_type ORDER BY outbox_id) AS events,
              (array_agg(payload ORDER BY outbox_id) FILTER (WHERE event_type = 'approval.rejected'))[1] AS rejected
         FROM vr.outbox WHERE aggregate_id = ANY ($1::uuid[]) GROUP BY aggregate_id ORDER BY min(outbox_id)`,
      [rejected.map((p) => p.proposal_id)])).rows,
      [[correction, 'PREFUND_CORRECTION', w.book], [destination, 'SETTLEMENT_DESTINATION', w.book],
       [raise, 'PAYOUT_LIMITS', w.book], [lapsed, 'SETTLEMENT_DESTINATION', w.book], [unfreeze, 'BOOK_UNFREEZE', w.book],
       [resumal, 'TENANT_RESUME', null], [reversal, 'INVOICE_REVERSAL', pw.book],
       [credit, 'CREDIT_NOTE', pw.book], [back, 'PAYMENT_REVERSAL', m.book],
       [lower, 'COLLECTION_CORRECTION', m.book], [matched, 'COLLECTION_MATCH', m.book], [taken, 'FEE_CORRECTION', m.book],
       [debited, 'DEBIT_CORRECTION', m.book]].map(([p, action, book]) => ({
        events: ['approval.proposed', 'approval.rejected'],
        rejected: { proposal_id: (p as Proposed).proposal_id, action, book_id: book },
      })));
    await assertBookIntegrity(w.book);
    await assertBookIntegrity(pw.book);
  });

  test('an approval and a rejection of one proposal at the same time leave one decision, and what it proposed takes '
     + 'effect only if it was approved', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    const checkerC = await bound('finance', w.tenant, await person('finance-c'));
    await prefund(w, '5000');
    const pw = await platformWorld();
    const corporateC = await bound('finance', pw.tenant, await person('finance-c'));
    for (let i = 0; i < 3; i++) {
      // A correction: its journals exist only for an approval.
      const p = await proposeCorrection(w, f.makerA);
      const both = await settle<unknown>([
        f.checkerB.call('approve_prefund_correction', [p.proposal_id, p.payload_digest]), rejectProposal(checkerC, p)]);
      assert.equal(both.ok.length, 1);
      assert.deepEqual(both.errors.map((e) => e.code), ['VR409']);
      const d = await row<{ decision: string; journals: number }>(
        `SELECT a.decision, (SELECT count(*)::int FROM vr.journal j WHERE j.journal_id = a.result_journal_id) AS journals
           FROM vr.approval_consumption a WHERE a.proposal_id = $1`, [p.proposal_id]);
      assert.equal(d.journals, d.decision === 'APPROVED' ? 1 : 0);

      // An invoice reversal: the invoice is reversed only for an approval.
      const r = await proposeReversal(pw);
      const either = await settle<unknown>([
        pw.checkerB.call('approve_invoice_reversal', [r.proposal_id, r.payload_digest]), rejectProposal(corporateC, r)]);
      assert.equal(either.ok.length, 1);
      assert.deepEqual(either.errors.map((e) => e.code), ['VR409']);
      const decision = await scalar<string>('SELECT decision FROM vr.approval_consumption WHERE proposal_id = $1',
                                            [r.proposal_id]);
      assert.equal(await invoiceState(r.invoice_id), decision === 'APPROVED' ? 'REVERSED' : 'ISSUED');
    }
    await assertBookIntegrity(w.book);
    await assertBookIntegrity(pw.book);
  });

  test('the table of decisions itself refuses one by the proposal\'s maker, whoever writes it: an approval or a '
     + 'rejection, of a finance or an operations proposal, even a superuser\'s insert; the proposal stays undecided, '
     + 'and another person decides it', async () => {
    const w = await limitsWorld();
    const f = await financeFor(w.tenant);
    const correction = await proposeCorrection(w, f.makerA);
    const raise = await proposeLimits(w.ops, w.book, { ...PAYOUT_LIMITS, payout_velocity_amount: '50000', payout_velocity_count: 20 });
    const ops = await opsPerson(w);
    // The row a command would write, written past every command: the superuser passes grants and row security, and
    // the rule reads the proposal as its writer does (0027).
    const decide = (p: Proposed, checker: string, decision: 'APPROVED' | 'REJECTED') => admin.query(
      `INSERT INTO vr.approval_consumption (proposal_id, tenant_id, checker_login, checker_person_id, decision,
                                            result_journal_id, rejection_reason)
       VALUES ($1, $2, current_user, $3, $4::text, CASE $4::text WHEN 'APPROVED' THEN gen_random_uuid() END,
               CASE $4::text WHEN 'REJECTED' THEN 'decided past the commands' END)`,
      [p.proposal_id, w.tenant, checker, decision]);
    for (const decision of ['APPROVED', 'REJECTED'] as const) {
      await rejectsWith(decide(correction, f.personA, decision), 'VR428', /maker and checker must be different people/);
      await rejectsWith(decide(raise, ops, decision), 'VR428', /maker and checker must be different people/);
    }
    const decisions = async () => (await admin.query<{ proposal_id: string; decision: string; checker: string }>(
      `SELECT proposal_id::text, decision, checker_person_id::text AS checker FROM vr.approval_consumption
        WHERE proposal_id = ANY ($1::uuid[]) ORDER BY decision`, [[correction.proposal_id, raise.proposal_id]])).rows;
    assert.deepEqual(await decisions(), []);

    // Undecided: a person other than each maker decides them through the commands, and the rule lets them.
    await f.checkerB.call('approve_prefund_correction', [correction.proposal_id, correction.payload_digest]);
    await rejectProposal(f.checkerB, raise);
    assert.deepEqual(await decisions(), [
      { proposal_id: correction.proposal_id, decision: 'APPROVED', checker: f.personB },
      { proposal_id: raise.proposal_id, decision: 'REJECTED', checker: f.personB },
    ]);
    await assertBookIntegrity(w.book);
  });
});
