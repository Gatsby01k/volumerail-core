// Withdrawal by the maker (0028): the person who proposed takes their proposal back, with a reason, while no one has
// decided it. The withdrawal consumes the proposal as an approval or a rejection does: nothing it proposed takes
// effect, and nothing decides it afterwards. Only its maker withdraws a proposal, in any of their logins of the
// purpose that proposes its action, and the table of decisions holds that whoever writes it. A rejection or a
// withdrawal of a resume and its approval at the same time wait for each other; before 0028 the rejection
// deadlocked with the approval.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, approveBatch, approveMatch, approveResume, approveUnfreeze, assertBookIntegrity, bound, collectedAmount, creditedTotal, executed,
  feeConsumed, financeFor, proposeCollectionMatch,
  invoiceState, journals, limitsOf, limitsWorld, merchantWorld, nonZero, orderState, PAYOUT_LIMITS, person, platformWorld, prefund,
  proposeBatch, proposeCollectionCorrection, proposeCorrection, proposeCreditNote, proposeDebitCorrection, proposeDestination, proposeFeeCorrection, proposeLimits, proposePaymentReversal,
  proposeResume, proposeReversal, proposeUnfreeze, rejectsWith, returnedAmount, row, scalar, settle, settlementDestination, settlementFinance, sha, sleep, uid, uuid,
  waitsForLock, type MerchantWorld, type Proposed,
} from './harness.ts';

interface Withdrawal {
  proposal_id: string; action: string; decision: string; withdrawn_at: string; withdrawal_reason: string;
}

const MISTAKEN = 'proposed in error; the maker will propose again';
const NOT_JUSTIFIED = 'the evidence does not justify it';

const withdraw = (k: Kernel, p: Proposed, reason = MISTAKEN, digest?: string) =>
  k.call<Withdrawal>('withdraw_finance_proposal', [p.proposal_id, digest ?? p.payload_digest, reason]);
const withdrawOps = (k: Kernel, p: Proposed, reason = MISTAKEN, digest?: string) =>
  k.call<Withdrawal>('withdraw_operations_proposal', [p.proposal_id, digest ?? p.payload_digest, reason]);
const rejectProposal = (k: Kernel, p: Proposed) =>
  k.call<{ decision: string }>('reject_proposal', [p.proposal_id, p.payload_digest, NOT_JUSTIFIED]);
/** The person behind a world's operations login, who proposes its resumes, unfreezes and raises of payout limits. */
const opsPerson = (w: MerchantWorld) =>
  scalar<string>('SELECT person_id::text FROM vr.login_binding WHERE login_name = $1', [w.ops.login]);
/** Operations proposes larger caps for the book. */
const proposeRaise = (k: Kernel, book: string) =>
  proposeLimits(k, book, { ...PAYOUT_LIMITS, payout_velocity_amount: '50000', payout_velocity_count: 20 });
/** Each decision on these proposals, as the superuser reads it, in the order it was made. */
const decisions = async (ps: Proposed[]) => (await admin.query(
  `SELECT p.action, a.decision, a.withdrawal_reason, a.rejection_reason, a.withdrawn_by_login::text AS login,
          a.withdrawn_by_person_id::text AS withdrawn_by, num_nonnulls(a.checker_login, a.checker_person_id) AS checker,
          num_nonnulls(a.result_journal_id, a.result_destination_id, a.result_control_change_id,
                       a.result_limit_change_id, a.result_batch_id) AS results
     FROM vr.approval_consumption a JOIN vr.approval_proposal p USING (proposal_id)
    WHERE a.proposal_id = ANY ($1::uuid[]) ORDER BY a.consumed_at`, [ps.map((p) => p.proposal_id)])).rows;
/** A withdrawal as the table records it: by the maker, with the reason, no checker and no result. */
const withdrawal = (action: string, k: Kernel, maker: string) => ({
  action, decision: 'WITHDRAWN', withdrawal_reason: MISTAKEN, rejection_reason: null, login: k.login,
  withdrawn_by: maker, checker: 0, results: 0,
});
/** The events about each proposal, in order, and the payload that announced its withdrawal. */
const events = async (ps: Proposed[]) => (await admin.query(
  `SELECT array_agg(event_type ORDER BY outbox_id) AS events,
          (array_agg(payload ORDER BY outbox_id) FILTER (WHERE event_type = 'approval.withdrawn'))[1] AS withdrawn
     FROM vr.outbox WHERE aggregate_id = ANY ($1::uuid[]) GROUP BY aggregate_id ORDER BY min(outbox_id)`,
  [ps.map((p) => p.proposal_id)])).rows;
const announced = (p: Proposed, action: string, book: string | null) => ({
  events: ['approval.proposed', 'approval.withdrawn'], withdrawn: { proposal_id: p.proposal_id, action, book_id: book },
});

describe('withdrawal by the maker', () => {
  test('a maker withdraws their own proposal with a reason and its exact digest, in any of their logins of the '
     + 'purpose that proposes it: nothing it proposed takes effect, and nothing decides it afterwards', async () => {
    const w = await limitsWorld();
    const f = await settlementFinance(w);
    const d = await settlementDestination(w);
    await prefund(w, '10000');
    const correction = await proposeCorrection(w, f.makerA);
    const destination = await proposeDestination(f.makerA, w.book);
    const batch = await proposeBatch(f.makerA, w.book, d.destination_id, ['600', '400']);
    const raise = await proposeRaise(w.ops, w.book);
    const ops = await opsPerson(w);
    const balances = await nonZero(w.book);
    const limits = await limitsOf(w.book);
    const count = (table: string) =>
      scalar<number>(`SELECT count(*)::int FROM vr.${table} WHERE book_id = $1`, [w.book]);
    const versions = await count('settlement_destination');

    // A withdrawal names a reason and the exact digest, and comes from the maker.
    await rejectsWith(withdraw(f.makerA, destination, 'no'), 'VR422', /reason of 3-500 characters/);
    await rejectsWith(withdraw(f.makerA, destination, MISTAKEN, sha(`made-up-${uid()}`)), 'VR409',
      /the withdrawn digest does not match the proposal/);
    await rejectsWith(withdraw(f.makerA, destination, MISTAKEN, correction.payload_digest), 'VR409',
      /the withdrawn digest does not match the proposal/);
    await rejectsWith(withdraw(f.checkerB, destination), 'VR403', /only its maker withdraws a proposal/);
    const opsB = await bound('operations', w.tenant, await person('operations-b'));
    await rejectsWith(withdrawOps(opsB, raise), 'VR403', /only its maker withdraws a proposal/);
    // Through the purpose that proposes the action: operations withdraws its own, finance its own. The operations
    // person's finance login withdraws nothing operations proposed, and a merchant login nothing at all.
    const opsAsFinance = await bound('finance', w.tenant, ops);
    await rejectsWith(withdraw(opsAsFinance, raise), 'VR412',
      /a PAYOUT_LIMITS proposal is withdrawn with withdraw_operations_proposal/);
    await rejectsWith(withdrawOps(w.ops, destination), 'VR412',
      /a SETTLEMENT_DESTINATION proposal is withdrawn with withdraw_finance_proposal/);
    await rejectsWith(w.ops.call('withdraw_finance_proposal', [raise.proposal_id, raise.payload_digest, MISTAKEN]),
      '42501');
    await rejectsWith(f.makerA.call('withdraw_operations_proposal', [destination.proposal_id,
      destination.payload_digest, MISTAKEN]), '42501');
    await rejectsWith(w.api.call('withdraw_finance_proposal', [destination.proposal_id, destination.payload_digest,
      MISTAKEN]), '42501');
    // In the maker's own tenant: the same person, through a login of another tenant, finds no such proposal.
    const other = await merchantWorld();
    const makerElsewhere = await bound('finance', other.tenant, f.personA);
    await rejectsWith(withdraw(makerElsewhere, destination), 'VR403', /proposal is not in the caller's scope/);

    // The maker withdraws each, through any of their logins of that purpose.
    const opsA2 = await bound('operations', w.tenant, ops);
    const made = [
      await withdraw(f.makerA2, destination), await withdraw(f.makerA, correction), await withdraw(f.makerA, batch),
      await withdrawOps(opsA2, raise),
    ];
    assert.deepEqual(made.map((r) => [r.proposal_id, r.action, r.decision, r.withdrawal_reason]), [
      [destination.proposal_id, 'SETTLEMENT_DESTINATION', 'WITHDRAWN', MISTAKEN],
      [correction.proposal_id, 'PREFUND_CORRECTION', 'WITHDRAWN', MISTAKEN],
      [batch.proposal_id, 'SETTLEMENT_BATCH', 'WITHDRAWN', MISTAKEN],
      [raise.proposal_id, 'PAYOUT_LIMITS', 'WITHDRAWN', MISTAKEN],
    ]);

    // Nothing they proposed takes effect: no correction, no destination version, no batch, no new limits.
    assert.deepEqual(await nonZero(w.book), balances);
    assert.deepEqual(await journals(w.book, 'R01'), []);
    assert.deepEqual(await limitsOf(w.book), limits);
    assert.equal(await count('settlement_destination'), versions);
    assert.equal(await count('settlement_batch'), 0);

    // Each withdrawal consumed its proposal: no approval, no rejection and no second withdrawal follows.
    await rejectsWith(f.checkerB.call('approve_prefund_correction', [correction.proposal_id, correction.payload_digest]),
      'VR409', /this approval was already consumed/);
    await rejectsWith(f.checkerB.call('approve_settlement_destination', [destination.proposal_id,
      destination.payload_digest]), 'VR409', /this approval was already consumed/);
    await rejectsWith(approveBatch(f.checkerB, batch), 'VR409', /this approval was already consumed/);
    await rejectsWith(f.checkerB.call('approve_payout_limits', [raise.proposal_id, raise.payload_digest]), 'VR409',
      /this approval was already consumed/);
    await rejectsWith(rejectProposal(f.checkerB, correction), 'VR409',
      /this proposal was already approved, rejected or withdrawn/);
    await rejectsWith(f.checkerB.call('reject_settlement_batch', [batch.proposal_id, batch.payload_digest,
      NOT_JUSTIFIED]), 'VR409', /this proposal was already approved, rejected or withdrawn/);
    await rejectsWith(withdraw(f.makerA, destination), 'VR409', /this proposal was already approved, rejected or withdrawn/);
    await rejectsWith(withdrawOps(w.ops, raise), 'VR409', /this proposal was already approved, rejected or withdrawn/);

    // Each consumption records the withdrawal, by whom, through which login and why, with no checker and no result;
    // the outbox announces each.
    assert.deepEqual(await decisions([destination, correction, batch, raise]), [
      withdrawal('SETTLEMENT_DESTINATION', f.makerA2, f.personA), withdrawal('PREFUND_CORRECTION', f.makerA, f.personA),
      withdrawal('SETTLEMENT_BATCH', f.makerA, f.personA), withdrawal('PAYOUT_LIMITS', opsA2, ops),
    ]);
    assert.deepEqual(await events([correction, destination, batch, raise]), [
      announced(correction, 'PREFUND_CORRECTION', w.book), announced(destination, 'SETTLEMENT_DESTINATION', w.book),
      announced(batch, 'SETTLEMENT_BATCH', w.book), announced(raise, 'PAYOUT_LIMITS', w.book),
    ]);
    await assertBookIntegrity(w.book);
  });

  test('a withdrawal gives no authority: an expired proposal, an unfreeze of a frozen book, a resume of a paused '
     + 'tenant, an invoice reversal, a credit note, a payment reversal and the corrections of a collection, '
     + 'of a fee and of a debit are withdrawn and stay as they were; a decided proposal is not withdrawn',
  async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    const ops = await opsPerson(w);
    await prefund(w, '5000');

    // An expired proposal can no longer be approved; its maker still withdraws it.
    const lapsed = await proposeDestination(f.makerA, w.book, sha(`bank-account-${uid()}`), 'GH', 1);
    await sleep(1100);
    await rejectsWith(f.checkerB.call('approve_settlement_destination', [lapsed.proposal_id, lapsed.payload_digest]),
      'VR410', /expired/);
    assert.equal((await withdraw(f.makerA, lapsed)).decision, 'WITHDRAWN');

    // An approved or a rejected proposal is not withdrawn afterwards.
    const approved = await proposeDestination(f.makerA, w.book);
    await f.checkerB.call('approve_settlement_destination', [approved.proposal_id, approved.payload_digest]);
    const rejected = await proposeDestination(f.makerA, w.book);
    assert.equal((await rejectProposal(f.checkerB, rejected)).decision, 'REJECTED');
    for (const p of [approved, rejected]) {
      await rejectsWith(withdraw(f.makerA, p), 'VR409', /this proposal was already approved, rejected or withdrawn/);
    }

    // Over a frozen book and a paused tenant, operations withdraws the unfreeze and the resume it proposed. Neither
    // needs an open book or tenant, and both stay closed.
    assert.equal((await executed(w, uuid(), '50')).outcome, 'UNKNOWN_IDENTITY_DEBIT');
    const unfreeze = await proposeUnfreeze(w);
    await w.ops.call('pause_tenant', ['the merchant reported a stolen session']);
    const resumal = await proposeResume(w);
    for (const p of [unfreeze, resumal]) {
      assert.equal((await withdrawOps(w.ops, p)).decision, 'WITHDRAWN');
    }
    await rejectsWith(approveUnfreeze(f.checkerB, unfreeze), 'VR409', /this approval was already consumed/);
    await rejectsWith(approveResume(f.checkerB, resumal), 'VR409', /this approval was already consumed/);
    assert.deepEqual(await row(
      `SELECT t.execution_state, b.restriction_state FROM vr.tenant t JOIN vr.book b ON b.tenant_id = t.tenant_id
        WHERE b.book_id = $1`, [w.book]), { execution_state: 'PAUSED', restriction_state: 'FROZEN' });

    // An invoice reversal in the corporate book, the same way: the invoice stays issued.
    const pw = await platformWorld();
    const reversal = await proposeReversal(pw);
    await rejectsWith(withdraw(pw.checkerB, reversal), 'VR403', /only its maker withdraws a proposal/);
    assert.equal((await withdraw(pw.makerA2, reversal)).decision, 'WITHDRAWN');
    await rejectsWith(pw.checkerB.call('approve_invoice_reversal', [reversal.proposal_id, reversal.payload_digest]),
      'VR409', /this approval was already consumed/);
    assert.equal(await invoiceState(reversal.invoice_id), 'ISSUED');
    assert.deepEqual(await journals(pw.book, 'J16'), []);
    // A credit note too: nothing is credited.
    const credit = await proposeCreditNote(pw);
    await rejectsWith(withdraw(pw.checkerB, credit), 'VR403', /only its maker withdraws a proposal/);
    assert.equal((await withdraw(pw.makerA2, credit)).decision, 'WITHDRAWN');
    await rejectsWith(pw.checkerB.call('approve_credit_note', [credit.proposal_id, credit.payload_digest]),
      'VR409', /this approval was already consumed/);
    assert.equal(await creditedTotal(credit.invoice_id), '0');
    assert.deepEqual(await journals(pw.book, 'R11'), []);
    // A payment reversal too: nothing is posted, and its case stays open for another proposal.
    const m = await merchantWorld();
    const mf = await financeFor(m.tenant);
    const back = await proposePaymentReversal(m, mf.makerA);
    await rejectsWith(withdraw(mf.checkerB, back), 'VR403', /only its maker withdraws a proposal/);
    assert.equal((await withdraw(mf.makerA2, back)).decision, 'WITHDRAWN');
    await rejectsWith(mf.checkerB.call('approve_payment_reversal', [back.proposal_id, back.payload_digest]),
      'VR409', /this approval was already consumed/);
    assert.equal(await returnedAmount(back.order_id), '0');
    assert.deepEqual(await journals(m.book, 'R07'), []);
    // The correction of a collection too: nothing is posted, and the collection keeps its amount.
    const lower = await proposeCollectionCorrection(m, mf.makerA);
    await rejectsWith(withdraw(mf.checkerB, lower), 'VR403', /only its maker withdraws a proposal/);
    assert.equal((await withdraw(mf.makerA2, lower)).decision, 'WITHDRAWN');
    await rejectsWith(mf.checkerB.call('approve_collection_correction', [lower.proposal_id, lower.payload_digest]),
      'VR409', /this approval was already consumed/);
    assert.equal(await collectedAmount(lower.collection_id), '1000');
    assert.deepEqual(await journals(m.book, 'R02'), []);
    const matched = await proposeCollectionMatch(m, mf.makerA);
    await rejectsWith(withdraw(mf.checkerB, matched), 'VR403', /only its maker withdraws a proposal/);
    assert.equal((await withdraw(mf.makerA2, matched)).decision, 'WITHDRAWN');
    await rejectsWith(approveMatch(mf.checkerB, matched), 'VR409', /this approval was already consumed/);
    const taken = await proposeFeeCorrection(m, mf.makerA);
    await rejectsWith(withdraw(mf.checkerB, taken), 'VR403', /only its maker withdraws a proposal/);
    assert.equal((await withdraw(mf.makerA2, taken)).decision, 'WITHDRAWN');
    await rejectsWith(mf.checkerB.call('approve_fee_correction', [taken.proposal_id, taken.payload_digest]),
      'VR409', /this approval was already consumed/);
    assert.equal(await feeConsumed(taken.order_id), '40');
    assert.deepEqual(await journals(m.book, 'R08'), []);
    const debited = await proposeDebitCorrection(m, mf.makerA);
    await rejectsWith(withdraw(mf.checkerB, debited), 'VR403', /only its maker withdraws a proposal/);
    assert.equal((await withdraw(mf.makerA2, debited)).decision, 'WITHDRAWN');
    await rejectsWith(mf.checkerB.call('approve_debit_correction', [debited.proposal_id, debited.payload_digest]),
      'VR409', /this approval was already consumed/);
    assert.equal(await orderState(debited.order_id), 'EXECUTED');
    assert.deepEqual(await journals(m.book, 'R06'), []);

    assert.deepEqual(await decisions([lapsed, unfreeze, resumal, reversal, credit, back, lower, matched, taken, debited]), [
      withdrawal('SETTLEMENT_DESTINATION', f.makerA, f.personA), withdrawal('BOOK_UNFREEZE', w.ops, ops),
      withdrawal('TENANT_RESUME', w.ops, ops), withdrawal('INVOICE_REVERSAL', pw.makerA2, pw.personA),
      withdrawal('CREDIT_NOTE', pw.makerA2, pw.personA), withdrawal('PAYMENT_REVERSAL', mf.makerA2, mf.personA),
      withdrawal('COLLECTION_CORRECTION', mf.makerA2, mf.personA), withdrawal('COLLECTION_MATCH', mf.makerA2, mf.personA),
      withdrawal('FEE_CORRECTION', mf.makerA2, mf.personA),
      withdrawal('DEBIT_CORRECTION', mf.makerA2, mf.personA),
    ]);
    assert.deepEqual(await events([lapsed, unfreeze, resumal, reversal, credit, back, lower, matched, taken, debited]), [
      announced(lapsed, 'SETTLEMENT_DESTINATION', w.book), announced(unfreeze, 'BOOK_UNFREEZE', w.book),
      announced(resumal, 'TENANT_RESUME', null), announced(reversal, 'INVOICE_REVERSAL', pw.book),
      announced(credit, 'CREDIT_NOTE', pw.book), announced(back, 'PAYMENT_REVERSAL', m.book),
      announced(lower, 'COLLECTION_CORRECTION', m.book), announced(matched, 'COLLECTION_MATCH', m.book),
      announced(taken, 'FEE_CORRECTION', m.book),
      announced(debited, 'DEBIT_CORRECTION', m.book),
    ]);
    await assertBookIntegrity(w.book);
    await assertBookIntegrity(pw.book);
  });

  test('the table of decisions takes a withdrawal only from the proposal\'s maker, whoever writes it: a superuser\'s '
     + 'withdrawal in another person\'s name, one that names a checker, a result or no reason, and an approval or a '
     + 'rejection that names a withdrawer are refused; the maker\'s own withdrawal is recorded', async () => {
    const w = await limitsWorld();
    const f = await financeFor(w.tenant);
    const correction = await proposeCorrection(w, f.makerA);
    const raise = await proposeRaise(w.ops, w.book);
    const ops = await opsPerson(w);
    // The row a command would write, written past every command: the superuser passes grants and row security.
    const write = (p: Proposed, o: { decision: string; checker?: string; withdrawer?: string; rejection?: string;
                                     withdrawal?: string; result?: boolean }) => admin.query(
      `INSERT INTO vr.approval_consumption (proposal_id, tenant_id, decision, checker_login, checker_person_id,
                                            withdrawn_by_login, withdrawn_by_person_id, rejection_reason,
                                            withdrawal_reason, result_journal_id)
       VALUES ($1, $2, $3, CASE WHEN $4::uuid IS NOT NULL THEN current_user END, $4::uuid,
               CASE WHEN $5::uuid IS NOT NULL THEN current_user END, $5::uuid, $6, $7,
               CASE WHEN $8::boolean THEN gen_random_uuid() END)`,
      [p.proposal_id, w.tenant, o.decision, o.checker ?? null, o.withdrawer ?? null, o.rejection ?? null,
       o.withdrawal ?? null, o.result ?? false]);
    const BY_MAKER = /violates foreign key constraint "approval_consumption_withdrawn_by_maker"/;
    const DECIDED_BY = /violates check constraint "approval_consumption_decided_by"/;
    const RESULT = /violates check constraint "approval_consumption_result"/;

    // A withdrawal in the name of anyone but the maker: the checker, or the finance person for an operations proposal.
    await rejectsWith(write(correction, { decision: 'WITHDRAWN', withdrawer: f.personB, withdrawal: MISTAKEN }),
      '23503', BY_MAKER);
    await rejectsWith(write(raise, { decision: 'WITHDRAWN', withdrawer: f.personA, withdrawal: MISTAKEN }),
      '23503', BY_MAKER);
    // The maker's withdrawal that also names a checker, a result, no reason or a rejection's reason.
    await rejectsWith(write(correction, { decision: 'WITHDRAWN', withdrawer: f.personA, checker: f.personB,
                                          withdrawal: MISTAKEN }), '23514', DECIDED_BY);
    await rejectsWith(write(correction, { decision: 'WITHDRAWN', withdrawer: f.personA, withdrawal: MISTAKEN,
                                          result: true }), '23514', RESULT);
    await rejectsWith(write(correction, { decision: 'WITHDRAWN', withdrawer: f.personA }), '23514', RESULT);
    await rejectsWith(write(correction, { decision: 'WITHDRAWN', withdrawer: f.personA, withdrawal: MISTAKEN,
                                          rejection: NOT_JUSTIFIED }), '23514', RESULT);
    await rejectsWith(write(correction, { decision: 'WITHDRAWN', withdrawer: f.personA, withdrawal: 'no' }), '23514',
      /violates check constraint "approval_consumption_withdrawal_reason_check"/);
    await rejectsWith(write(correction, { decision: 'WITHDRAWN', withdrawal: MISTAKEN }), '23514', DECIDED_BY);
    // A checker's approval or rejection that names a withdrawer too, or a withdrawal's reason.
    await rejectsWith(write(correction, { decision: 'APPROVED', checker: f.personB, withdrawer: f.personA,
                                          result: true }), '23514', DECIDED_BY);
    await rejectsWith(write(raise, { decision: 'REJECTED', checker: f.personB, withdrawer: ops,
                                     rejection: NOT_JUSTIFIED }), '23514', DECIDED_BY);
    await rejectsWith(write(raise, { decision: 'REJECTED', checker: f.personB, rejection: NOT_JUSTIFIED,
                                     withdrawal: MISTAKEN }), '23514', RESULT);
    assert.deepEqual(await decisions([correction, raise]), []);

    // Undecided: the operations maker's withdrawal, written past the commands, is the row the table takes; the
    // finance maker withdraws through the command.
    await write(raise, { decision: 'WITHDRAWN', withdrawer: ops, withdrawal: MISTAKEN });
    await withdraw(f.makerA, correction);
    const rows = await decisions([raise, correction]);
    assert.deepEqual(rows.map((r) => [r.action, r.decision, r.withdrawn_by, r.checker, r.results]), [
      ['PAYOUT_LIMITS', 'WITHDRAWN', ops, 0, 0], ['PREFUND_CORRECTION', 'WITHDRAWN', f.personA, 0, 0],
    ]);
    await assertBookIntegrity(w.book);
  });

  test('a withdrawal and an approval or a rejection of one proposal at the same time leave one decision, and what it '
     + 'proposed takes effect only if it was approved', async () => {
    const w = await limitsWorld();
    const f = await financeFor(w.tenant);
    const checkerC = await bound('finance', w.tenant, await person('finance-c'));
    await prefund(w, '5000');
    const limits = await limitsOf(w.book);
    const pw = await platformWorld();
    for (let i = 0; i < 3; i++) {
      // A correction: its journal exists only for an approval.
      const p = await proposeCorrection(w, f.makerA);
      const both = await settle<unknown>([
        f.checkerB.call('approve_prefund_correction', [p.proposal_id, p.payload_digest]), withdraw(f.makerA, p)]);
      assert.equal(both.ok.length, 1);
      assert.deepEqual(both.errors.map((e) => e.code), ['VR409']);
      const d = await row<{ decision: string; journals: number }>(
        `SELECT a.decision, (SELECT count(*)::int FROM vr.journal j WHERE j.journal_id = a.result_journal_id) AS journals
           FROM vr.approval_consumption a WHERE a.proposal_id = $1`, [p.proposal_id]);
      assert.equal(d.journals, d.decision === 'APPROVED' ? 1 : 0);

      // An invoice reversal: the invoice is reversed only for an approval.
      const r = await proposeReversal(pw);
      const either = await settle<unknown>([
        pw.checkerB.call('approve_invoice_reversal', [r.proposal_id, r.payload_digest]), withdraw(pw.makerA, r)]);
      assert.equal(either.ok.length, 1);
      assert.deepEqual(either.errors.map((e) => e.code), ['VR409']);
      const decision = await scalar<string>('SELECT decision FROM vr.approval_consumption WHERE proposal_id = $1',
                                            [r.proposal_id]);
      assert.equal(await invoiceState(r.invoice_id), decision === 'APPROVED' ? 'REVERSED' : 'ISSUED');

      // A raise of payout limits, rejected and withdrawn at once: one of the two, and the limits never change.
      const raise = await proposeRaise(w.ops, w.book);
      const one = await settle<unknown>([rejectProposal(checkerC, raise), withdrawOps(w.ops, raise)]);
      assert.equal(one.ok.length, 1);
      assert.deepEqual(one.errors.map((e) => [e.code, e.message.replace(/^\w+: /, '')]),
        [['VR409', 'VR409 this proposal was already approved, rejected or withdrawn']]);
    }
    assert.deepEqual(await limitsOf(w.book), limits);
    await assertBookIntegrity(w.book);
    await assertBookIntegrity(pw.book);
  });

  test('a rejection or a withdrawal of a resume and its approval at the same time wait for each other, without a '
     + 'deadlock: the second finds the proposal decided', async () => {
    const w = await merchantWorld();
    const ops = await opsPerson(w);
    const personC = await person('finance-c');
    const checkerC = await bound('finance', w.tenant, personC);
    // The approval is not retried: a deadlock (40P01) would reach the test instead of a replay of the command.
    const approver = await bound('finance', w.tenant, await person('finance-d'), { maxAttempts: 1 });
    await w.ops.call('pause_tenant', ['the merchant reported a stolen session']);
    const cases = [
      { decide: (p: Proposed) => rejectProposal(checkerC, p), k: checkerC, person: personC, decision: 'REJECTED' },
      { decide: (p: Proposed) => withdrawOps(w.ops, p), k: w.ops, person: ops, decision: 'WITHDRAWN' },
    ];
    for (const c of cases) {
      const p = await proposeResume(w);
      // The superuser holds the deciding person's row. The decision stops at its consumption's foreign key to that
      // person: after it locked the proposal, before its event's outbox row needs the tenant. The approval then
      // locks the tenant, or waits for it, and the proposal.
      const x = await admin.connect();
      try {
        await x.query('BEGIN');
        await x.query('SELECT 1 FROM vr.person WHERE person_id = $1 FOR UPDATE', [c.person]);
        const deciding = c.decide(p);
        await waitsForLock(c.k);
        const approving = approveResume(approver, p);
        await waitsForLock(approver);
        await x.query('COMMIT');
        const both = await settle<unknown>([deciding, approving]);
        assert.deepEqual(both.errors.map((e) => [e.code, e.message.replace(/^\w+: /, '')]),
          [['VR409', 'VR409 this approval was already consumed']]);
      } finally {
        x.release();
      }
      assert.equal(await scalar<string>('SELECT decision FROM vr.approval_consumption WHERE proposal_id = $1',
                                        [p.proposal_id]), c.decision);
    }
    assert.equal(await scalar<string>('SELECT execution_state FROM vr.tenant WHERE tenant_id = $1', [w.tenant]),
      'PAUSED');
  });
});
