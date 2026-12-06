// Checker rejection (0025): a checker who will not approve says so, with a reason. A payout under review is
// rejected and released at once; a settlement batch proposal is rejected and consumed. Each is decided once,
// by a person other than its maker, on its exact digest, and nothing rejected is approved afterwards.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, apiKey, approveBatch, assertBookIntegrity, bound, commitBatch, dispatch, merchantWorld, nonZero, outboxTypes,
  payout, person, prefund, proposeBatch, proposeDestination, rejectsWith, row, scalar, settle, settlementDestination,
  settlementFinance, sha, sleep, uid, uuid, type Accepted, type BatchProposal, type PayoutInput,
} from './harness.ts';

interface Rejection {
  instruction_id: string; order_id: string; state: string; journal_id?: string; rejected_at: string;
  rejection_reason: string; replayed: boolean;
}
interface BatchRejection { proposal_id: string; decision: string; rejected_at: string; rejection_reason: string }

const UNKNOWN_SUPPLIER = 'the beneficiary is not a supplier the merchant knows';
const WRONG_LINES = 'the lines do not match the payable statement';

/** The payout's exact instruction digest, as its checker sees it. */
const digestOf = (a: Accepted) =>
  scalar<string>('SELECT payload_digest FROM vr.execution_instruction WHERE instruction_id = $1', [a.instruction_id]);
const rejectPayout = async (k: Kernel, a: Accepted, reason = UNKNOWN_SUPPLIER, digest?: string) =>
  k.call<Rejection>('reject_payout', [a.instruction_id, digest ?? await digestOf(a), reason]);
const approvePayout = async (k: Kernel, a: Accepted) =>
  k.call<{ approved_at: string; replayed: boolean }>('approve_payout', [a.instruction_id, await digestOf(a)]);
const rejectBatch = (k: Kernel, p: BatchProposal, reason = WRONG_LINES, digest?: string) =>
  k.call<BatchRejection>('reject_settlement_batch', [p.proposal_id, digest ?? p.payload_digest, reason]);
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
    assert.deepEqual(p.review, { high_value: true, new_beneficiary: true, over_velocity: false, over_beneficiary_velocity: false });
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
    await rejectsWith(rejectBatch(f.checkerB, p), 'VR409', /this proposal was already approved or rejected/);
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
    await rejectsWith(rejectBatch(f.checkerB, fixed), 'VR409', /this proposal was already approved or rejected/);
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
    await rejectsWith(forge('WITHDRAWN', 'a forged decision', null), '23514', /approval_consumption_decision_check/);
    await assertBookIntegrity(w.book);
  });
});
