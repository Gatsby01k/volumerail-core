// An external payment reversal (0038): a payment went out, and later the provider or the bank gave the money back. A
// report opens a case, the processor's own statement confirms it, and two people in finance post it. The payment stays
// executed, its journals stay, and one sum of money is never counted twice.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, assertBookIntegrity, behindTheTriggers, bound, collect, dispatch, executed, executedPayout, fee, financeFor,
  journals, lines, merchantWorld, nonZero, notExecuted, observe, outboxTypes, payout, person, prefund, rejectsWith,
  reportReturn, returnedAmount, row, scalar, settle, sleep, uid, uuid, waitsForLock,
  type FinancePair, type MerchantWorld, type Proposed, type ReversalCase, type ReversalProposal,
} from './harness.ts';

type Posted = { reversal_id: string; order_id: string; journal_id: string; state: string; returned_amount: string };

const BACK = 'the beneficiary bank returned the payment';
const propose = (k: Kernel, r: { reversal_id: string }, ttl = 600) =>
  k.call<ReversalProposal>('propose_payment_reversal', [r.reversal_id, BACK, ttl]);
const approve = (k: Kernel, p: Proposed, digest = p.payload_digest) =>
  k.call<Posted>('approve_payment_reversal', [p.proposal_id, digest]);
const reject = (k: Kernel, r: { reversal_id: string }, reason = 'the statement line is a new deposit') =>
  k.call<{ state: string }>('reject_reversal_evidence', [r.reversal_id, reason]);
const post = async (f: FinancePair, r: { reversal_id: string }) => approve(f.checkerB, await propose(f.makerA, r));
const credited = (w: MerchantWorld, command: 'recognize_prefund' | 'recognize_collection', movementRef: string,
                  amount: string) =>
  observe(w, command === 'recognize_prefund' ? { assertion: 'PREFUND_RECEIPT', amount, movementRef, source: 'STATEMENT' }
    : { assertion: 'COLLECTION_CREDIT', amount, movementRef, payerRef: 'a'.repeat(64) })
    .then((obs) => w.recon.call<{ journal_id: string }>(command, [obs]));
const caseOf = (id: string) => row<{ state: string }>(
  'SELECT state, amount::text, journal_id, rejection_reason AS reason FROM vr.payment_reversal WHERE reversal_id = $1', [id]);
const orderOf = (id: string) => row(
  'SELECT state, amount::text, returned_amount::text AS returned FROM vr.payment_order WHERE order_id = $1', [id]);

/** A merchant with `amount` prefunded, and its two people in finance. */
async function world(amount = '5000') {
  const w = await merchantWorld();
  const f = await financeFor(w.tenant);
  await prefund(w, amount);
  return { w, f };
}

describe('the external reversal of an executed payment', () => {
  test('a report opens the case, the statement confirms it and two people post it: the money is the merchant\'s again, '
     + 'and the payment and its journals stay', async () => {
    const { w, f } = await world('1000');
    const p = await executedPayout(w, '1000');
    await fee(w, p.provider_execution_id, '0');
    assert.deepEqual(await nonZero(w.book), {});
    const j07 = (await journals(w.book, 'J07'))[0]!.journal_id;

    // A callback alone moves nothing and is not proposed.
    const line = `return-${uid()}`;
    const r = await reportReturn(w, p, { amount: '300', movementRef: line });
    assert.deepEqual([r.state, r.amount, r.order_id, r.replayed], ['REPORTED', '300', p.order_id, false]);
    await rejectsWith(propose(f.makerA, r), 'VR412', /statement does not show this return yet/);
    // Nor does a second message from the provider, or the merchant's own bank.
    for (const source of ['STATUS_QUERY', 'BANK'] as const) {
      const same = await reportReturn(w, p, { amount: '300', movementRef: line, source });
      assert.deepEqual([same.reversal_id, same.state], [r.reversal_id, 'REPORTED']);
    }
    const shown = await reportReturn(w, p, { amount: '300', movementRef: line, source: 'STATEMENT' });
    assert.deepEqual([shown.reversal_id, shown.state], [r.reversal_id, 'VALIDATING']);
    const proposal = await propose(f.makerA, r);
    assert.deepEqual([proposal.amount, proposal.order_id], ['300', p.order_id]);
    assert.deepEqual(await nonZero(w.book), {});

    const done = await approve(f.checkerB, proposal);
    assert.deepEqual([done.state, done.returned_amount], ['POSTED', '300']);
    assert.deepEqual(await lines(done.journal_id), [['D', 'P100', '300'], ['C', 'M200', '300']]);
    assert.deepEqual(await orderOf(p.order_id), { state: 'EXECUTED', amount: '1000', returned: '300' });
    // J07 is as it was: the return names it and does not reverse it. The credit line is an external movement now.
    assert.deepEqual(await lines(j07), [['D', 'M230', '1000'], ['C', 'P130', '1000']]);
    assert.deepEqual(await row(
      `SELECT j.journal_kind AS kind, j.reverses_journal_id AS reverses, j.reference_id AS execution, j.order_id,
              m.direction, m.classification, m.amount::text, r.proposal_id,
              a.checker_person_id AS checker, q.maker_person_id AS maker, o.source
         FROM vr.payment_reversal r JOIN vr.journal j USING (journal_id)
         JOIN vr.external_movement m ON m.perimeter_id = r.perimeter_id AND m.movement_ref = r.movement_ref
         JOIN vr.approval_consumption a ON a.proposal_id = r.proposal_id AND a.result_journal_id = r.journal_id
         JOIN vr.approval_proposal q ON q.proposal_id = r.proposal_id
         JOIN vr.observation o ON o.observation_id = q.evidence_observation_id
        WHERE r.reversal_id = $1`, [r.reversal_id]),
      { kind: 'R07', reverses: null, execution: j07, order_id: p.order_id, direction: 'CREDIT',
        classification: 'EXECUTION_REVERSAL', amount: '300', proposal_id: proposal.proposal_id,
        checker: f.personB, maker: f.personA, source: 'STATEMENT' });

    // The rest comes back in a line of its own, opened by the statement itself; nothing is left to return after it.
    const rest = await reportReturn(w, p, { amount: '700', source: 'STATEMENT' });
    assert.deepEqual([rest.state, (await post(f, rest)).returned_amount], ['VALIDATING', '1000']);
    await rejectsWith(reportReturn(w, p, { amount: '1' }), 'VR412', /would exceed what it took \(1000 of 1000/);
    assert.deepEqual(await nonZero(w.book), { M200: 1000n, P100: 1000n });
    assert.deepEqual((await outboxTypes(w.tenant, p.order_id)).slice(-4),
      ['order.reversal_reported', 'order.reversal_posted', 'order.reversal_reported', 'order.reversal_posted']);
    // The money is spendable again.
    assert.equal((await payout(w, { amount: '1000' })).state, 'RESERVED');
    await assertBookIntegrity(w.book);
  });

  test('only what an execution took is returned: not a payment without one, not a debit that the ledger does not hold, not '
     + 'more than it took', async () => {
    const { w, f } = await world();
    // Proven not executed: its money is available again, and a return would count it twice.
    const failed = { ...await payout(w, { amount: '400' }), amount: '400', debit: `exec-${uid()}` };
    await dispatch(w, failed.instruction_id);
    await rejectsWith(reportReturn(w, failed), 'VR412', /state PROCESSING has no recognised execution/);
    await notExecuted(w, failed.provider_execution_id);
    await rejectsWith(reportReturn(w, failed, { source: 'STATEMENT' }), 'VR412', /count that money twice/);
    // The evidence may arrive before the execution's: it stays recorded, and is reported again afterwards.
    const early = { ...await payout(w, { amount: '200' }), amount: '200', debit: `exec-${uid()}` };
    await dispatch(w, early.instruction_id, 'UNKNOWN');
    const obs = await observe(w, { assertion: 'EXECUTION_REVERSAL', amount: '200', source: 'STATEMENT',
      providerExecutionId: early.provider_execution_id, relatedMovementRef: early.debit, movementRef: `return-${uid()}` });
    const report = () => w.recon.call<ReversalCase>('report_payment_reversal', [obs]);
    await rejectsWith(report(), 'VR412', /state UNKNOWN has no recognised execution/);
    await executed(w, early.provider_execution_id, '200', { movementRef: early.debit });
    assert.equal((await report()).state, 'VALIDATING');
    assert.equal((await report()).replayed, true);

    const p = await executedPayout(w, '1000');
    // A debit of the same execution that nobody recognised yet is not the one that executed it.
    const extra = `exec-${uid()}`;
    await rejectsWith(reportReturn(w, { ...p, debit: extra }, { source: 'STATEMENT' }), 'VR412',
      /was executed by the debit exec-\w+, and the ledger holds no disputed debit of it under that reference/);
    // Recognised, it is disputed: the merchant's claim was not lowered by it, and its return is another one (0039).
    assert.equal((await executed(w, p.provider_execution_id, '1000', { movementRef: extra })).outcome, 'EXTRA_DEBIT');
    await rejectsWith(reportReturn(w, p, { amount: '1001' }), 'VR412', /would exceed what it took \(0 of 1000/);
    // Open cases count too, so two lines cannot both be posted past the payment.
    const first = await reportReturn(w, p, { amount: '600' });
    await rejectsWith(reportReturn(w, p, { amount: '401', source: 'STATEMENT' }), 'VR412', /600 of 1000 is already reported/);
    await reject(f.makerA, first);
    assert.equal((await reportReturn(w, p, { amount: '401', source: 'STATEMENT' })).state, 'VALIDATING');

    // Evidence that is not one, or not about this ledger.
    await rejectsWith(reportReturn(w, { ...p, provider_execution_id: uuid() }), 'VR412', /this ledger does not hold/);
    await rejectsWith(reportReturn(w, p, { authenticity: 'UNVERIFIED' }), 'VR412', /unverified/);
    await rejectsWith(reportReturn(w, p, { asset: 'FIAT:PEN' }), 'VR422', /asset does not match/);
    await rejectsWith(reportReturn(w, p, { assertion: 'BANK_CREDIT' }), 'VR422', /asserts BANK_CREDIT/);
    for (const bad of [{ amount: '0' }, { movementRef: null }, { relatedMovementRef: null }, { providerExecutionId: null },
                       { movementRef: p.debit }]) {
      await rejectsWith(reportReturn(w, p, bad), 'VR422');
    }
    // Nothing was posted by any of it, and the disputed debit is untouched.
    assert.deepEqual(await journals(w.book, 'R07'), []);
    assert.deepEqual(await nonZero(w.book), { M200: 3800n, P100: 2800n, X900: 1000n });
    await assertBookIntegrity(w.book);
  });

  test('one credit line is counted once: as a return, a prefund or a collection, whichever is recorded first', async () => {
    const { w, f } = await world();
    const p = await executedPayout(w, '1000');
    const commands = ['recognize_prefund', 'recognize_collection'] as const;
    // While a case is open, reported or confirmed, its line is nothing else.
    const line = `return-${uid()}`;
    const r = await reportReturn(w, p, { movementRef: line });
    for (const c of commands) await rejectsWith(credited(w, c, line, '1000'), 'VR412', /that case is decided first/);
    // The same line with other facts is a contradiction, not a second case.
    await rejectsWith(reportReturn(w, p, { movementRef: line, amount: '999' }), 'VR409', /with different facts/);
    const q = await executedPayout(w, '1000');
    await rejectsWith(reportReturn(w, q, { movementRef: line }), 'VR409', /with different facts/);
    await reportReturn(w, p, { movementRef: line, source: 'STATEMENT' });
    for (const c of commands) await rejectsWith(credited(w, c, line, '1000'), 'VR412', /that case is decided first/);
    // Posted, it is an external movement like any other.
    await post(f, r);
    for (const c of commands) await rejectsWith(credited(w, c, line, '1000'), 'VR409', /already recorded with different/);
    const late = await reportReturn(w, p, { movementRef: line });
    assert.deepEqual([late.reversal_id, late.state], [r.reversal_id, 'POSTED']);

    // The other way round: a line recognised as new money is not a return.
    const taken = `prefund-${uid()}`;
    await credited(w, 'recognize_prefund', taken, '1000');
    await rejectsWith(reportReturn(w, q, { movementRef: taken, source: 'STATEMENT' }), 'VR409', /already recorded with different/);
    const paid = await collect(w, '1000');
    await rejectsWith(reportReturn(w, q, { movementRef: paid.movementRef }), 'VR409', /already recorded with different/);
    assert.equal(await returnedAmount(q.order_id), '0');

    // A debit is never held back by a case: it takes the reference, and the approval then refuses.
    const odd = `line-${uid()}`;
    const waiting = await propose(f.makerA, await reportReturn(w, q, { movementRef: odd, source: 'STATEMENT' }));
    assert.equal((await executed(w, uuid(), '50', { movementRef: odd })).outcome, 'UNKNOWN_IDENTITY_DEBIT');
    await rejectsWith(approve(f.checkerB, waiting), 'VR409', /already recorded with different/);
    assert.equal((await journals(w.book, 'R07')).length, 1);
    await assertBookIntegrity(w.book);
  });

  test('the approval takes another person, the exact digest, once and before expiry; finance alone decides', async () => {
    const { w, f } = await world();
    const p = await executedPayout(w, '1000');
    const r = await reportReturn(w, p, { source: 'STATEMENT' });
    const proposal = await propose(f.makerA, r);
    await rejectsWith(approve(f.makerA, proposal), 'VR428', /different people/);
    await rejectsWith(approve(f.makerA2, proposal), 'VR428', /different people/);
    await rejectsWith(approve(f.checkerB, proposal, 'f'.repeat(64)), 'VR409', /digest does not match/);
    // The case is part of the digest: the proposal rewritten behind the triggers' back no longer digests.
    const other = await reportReturn(w, await executedPayout(w, '1000'), { source: 'STATEMENT' });
    const point = (id: string) => behindTheTriggers('UPDATE vr.approval_proposal SET reversal_id = $2 WHERE proposal_id = $1',
                                                    [proposal.proposal_id, id]);
    await point(other.reversal_id);
    await rejectsWith(approve(f.checkerB, proposal), 'VR409', /digest does not match/);
    await point(r.reversal_id);
    const lapsed = await propose(f.makerA, r, 1);
    await sleep(1100);
    await rejectsWith(approve(f.checkerB, lapsed), 'VR410', /expired/);
    for (const [reason, ttl, message] of [['no', 600, /reason of 3-500/], [null, 600, /reason of 3-500/],
                                          [BACK, 0, /lifetime/], [BACK, 604801, /lifetime/]] as const) {
      await rejectsWith(f.makerA.call('propose_payment_reversal', [r.reversal_id, reason, ttl]), 'VR422', message);
    }
    // Two proposals for one case: the second does not take effect after the first.
    const second = await propose(f.makerA, r);
    await approve(f.checkerB, proposal);
    await rejectsWith(approve(f.checkerB, proposal), 'VR409', /already consumed/);
    await rejectsWith(approve(f.checkerB, second), 'VR412', /already decided \(POSTED\)/);
    await rejectsWith(propose(f.makerA, r), 'VR412', /already decided \(POSTED\)/);
    await rejectsWith(reject(f.makerA, r), 'VR412', /already decided \(POSTED\)/);
    assert.equal((await journals(w.book, 'R07')).length, 1);

    // Another tenant finds neither the evidence, the case nor the proposal; each command has one purpose; an approval
    // takes only a proposal of its own action.
    const theirs = await merchantWorld();
    const tf = await financeFor(theirs.tenant);
    const open = await propose(f.makerA, other);
    await rejectsWith(propose(tf.makerA, other), 'VR403', /reversal case is not in the caller's scope/);
    await rejectsWith(reject(tf.makerA, other), 'VR403', /reversal case is not in the caller's scope/);
    await rejectsWith(approve(tf.checkerB, open), 'VR403', /proposal is not in the caller's scope/);
    const obs = await observe(w, { assertion: 'EXECUTION_REVERSAL', amount: '1', movementRef: `return-${uid()}`,
                                   providerExecutionId: p.provider_execution_id, relatedMovementRef: p.debit });
    await rejectsWith(theirs.recon.call('report_payment_reversal', [obs]), 'VR403', /observation is not in the caller's scope/);
    for (const k of [w.api, w.ops, w.recon]) {
      await rejectsWith(propose(k, other), '42501');
      await rejectsWith(approve(k, open), '42501');
      await rejectsWith(reject(k, other), '42501');
    }
    for (const k of [w.api, w.evidence, f.makerA]) await rejectsWith(k.call('report_payment_reversal', [obs]), '42501');
    await rejectsWith(f.checkerB.call('approve_prefund_correction', [open.proposal_id, open.payload_digest]), 'VR412',
      /proposal is a PAYMENT_REVERSAL, not a prefund correction/);
    // The merchant reads the case of its payment, but not who in finance rejected it.
    const seen = (k: Kernel) => k.pool.query('SELECT count(*)::int AS n FROM vr.payment_reversal');
    assert.deepEqual([(await seen(w.api)).rows, (await seen(theirs.api)).rows], [[{ n: 2 }], [{ n: 0 }]]);
    await rejectsWith(w.api.pool.query('SELECT rejected_by_person_id FROM vr.payment_reversal'), '42501');
    await assertBookIntegrity(w.book);
  });

  test('finance rejects evidence that does not hold: nothing is posted, the same evidence does not open the case again, '
     + 'and the line can be recognised as what it is', async () => {
    const { w, f } = await world();
    const p = await executedPayout(w, '1000');
    const line = `return-${uid()}`;
    const obs = await observe(w, { assertion: 'EXECUTION_REVERSAL', amount: '1000', movementRef: line, source: 'STATEMENT',
                                   providerExecutionId: p.provider_execution_id, relatedMovementRef: p.debit });
    const report = () => w.recon.call<ReversalCase>('report_payment_reversal', [obs]);
    const r = await report();
    const proposal = await propose(f.makerA, r);
    for (const reason of ['no', 'x'.repeat(501)]) await rejectsWith(reject(f.makerA, r, reason), 'VR422', /reason of 3-500/);
    assert.equal((await reject(f.makerA2, r)).state, 'REJECTED_EVIDENCE');
    assert.deepEqual(await caseOf(r.reversal_id),
      { state: 'REJECTED_EVIDENCE', amount: '1000', journal_id: null, reason: 'the statement line is a new deposit' });
    assert.deepEqual(await row('SELECT rejected_by_login AS login, rejected_by_person_id AS who FROM vr.payment_reversal '
      + 'WHERE reversal_id = $1', [r.reversal_id]), { login: f.makerA2.login, who: f.personA });
    await rejectsWith(approve(f.checkerB, proposal), 'VR412', /already decided \(REJECTED_EVIDENCE\)/);
    await rejectsWith(reject(f.makerA, r), 'VR412', /already decided \(REJECTED_EVIDENCE\)/);
    const again = await report();
    assert.deepEqual([again.reversal_id, again.state, again.replayed], [r.reversal_id, 'REJECTED_EVIDENCE', true]);
    assert.equal((await outboxTypes(w.tenant, p.order_id)).at(-1), 'order.reversal_rejected');
    // New evidence about the same line opens a case of its own; that one is posted.
    const anew = await reportReturn(w, p, { movementRef: line, source: 'STATEMENT' });
    assert.notEqual(anew.reversal_id, r.reversal_id);
    assert.equal((await post(f, anew)).returned_amount, '1000');

    // A rejected line is recognised as what it is.
    const q = await executedPayout(w, '1000');
    const deposit = `return-${uid()}`;
    await reject(f.checkerB, await reportReturn(w, q, { movementRef: deposit }));
    await credited(w, 'recognize_prefund', deposit, '1000');
    await rejectsWith(reportReturn(w, q, { movementRef: deposit, source: 'STATEMENT' }), 'VR409', /already recorded with/);
    assert.deepEqual([await returnedAmount(p.order_id), await returnedAmount(q.order_id)], ['1000', '0']);
    assert.deepEqual(await nonZero(w.book), { M200: 5000n, P100: 5000n });
    await assertBookIntegrity(w.book);
  });

  test('a returned refund raises the claim and keeps its budget; a return is recorded while the tenant is paused and the '
     + 'perimeter frozen, and lifts neither', async () => {
    const { w, f } = await world('100');
    const col = await collect(w, '1000');
    const refund = (amount: string) => w.api.call<{ order_id: string; instruction_id: string; provider_execution_id: string }>(
      'accept_refund', [`idem-${uid()}`, `refund-${uid()}`, col.collectionId, amount, '0']);
    const a = await refund('1000');
    await dispatch(w, a.instruction_id);
    const debit = `exec-${uid()}`;
    await executed(w, a.provider_execution_id, '1000', { movementRef: debit });
    // A contradiction freezes the perimeter, and operations pauses the tenant.
    assert.equal((await notExecuted(w, a.provider_execution_id)).outcome, 'CONTRADICTS_EXECUTION');
    await w.ops.call('pause_tenant', ['the provider contradicts itself']);
    assert.deepEqual(await nonZero(w.book), { M200: 100n, P100: 100n });
    const r = await reportReturn(w, { provider_execution_id: a.provider_execution_id, amount: '1000', debit },
                                 { source: 'STATEMENT' });
    assert.equal((await post(f, r)).returned_amount, '1000');
    assert.deepEqual(await nonZero(w.book), { M200: 1100n, P100: 1100n });
    assert.deepEqual(await row(
      `SELECT b.restriction_state AS book, t.execution_state AS tenant FROM vr.book b JOIN vr.tenant t USING (tenant_id)
        WHERE b.book_id = $1`, [w.book]), { book: 'FROZEN', tenant: 'PAUSED' });
    // "An executed refund keeps the budget consumed": the payer is not refunded again without a command for it.
    assert.equal(await scalar('SELECT refund_allocated::text FROM vr.collection WHERE collection_id = $1',
                              [col.collectionId]), '1000');
    await assertBookIntegrity(w.book);
  });

  test('at the same time: two approvals, a rejection and an approval, a prefund and an approval, two reports never count '
     + 'one sum twice', async () => {
    const { w, f } = await world('20000');
    // An approval not yet committed holds the payment: the same line as a prefund waits for it, and is then refused.
    const p = await executedPayout(w, '1000');
    const line = `return-${uid()}`;
    const held = await propose(f.makerA, await reportReturn(w, p, { movementRef: line, source: 'STATEMENT' }));
    let reached!: () => void;
    let release!: () => void;
    const atCommit = new Promise<void>((r) => { reached = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const slow = await bound('finance', w.tenant, await person('finance-c'),
                             { maxAttempts: 1, beforeCommit: async () => { reached(); await gate; } });
    try {
      const approving = settle([approve(slow, held)]);
      await Promise.race([atCommit, approving]);
      const counting = settle([credited(w, 'recognize_prefund', line, '1000')]);
      await waitsForLock(w.recon);
      release();
      assert.deepEqual((await approving).errors, []);
      assert.deepEqual((await counting).errors.map((e) => e.code), ['VR409']);
    } finally {
      release();
    }
    for (let i = 0; i < 3; i++) {
      const q = await executedPayout(w, '1000');
      const reports = await settle([reportReturn(w, q, { amount: '600', source: 'STATEMENT' }),
                                    reportReturn(w, q, { amount: '600', source: 'STATEMENT' })]);
      assert.deepEqual([reports.ok.length, reports.errors.map((e) => e.code)], [1, ['VR412']]);
      const [a, b] = [await propose(f.makerA, reports.ok[0]!), await propose(f.makerA, reports.ok[0]!)];
      const approvals = await settle([approve(f.checkerB, a), approve(f.checkerB, b)]);
      assert.deepEqual([approvals.ok.length, approvals.errors.map((e) => e.code)], [1, ['VR412']]);
      const s = await reportReturn(w, q, { amount: '400', source: 'STATEMENT' });
      const c = await propose(f.makerA, s);
      const race = await settle<{ state: string }>([approve(f.checkerB, c), reject(f.makerA2, s)]);
      assert.deepEqual([race.ok.length, race.errors.map((e) => e.code)], [1, ['VR412']]);
      const expected = race.ok[0]!.state === 'POSTED' ? '1000' : '600';
      assert.equal(await returnedAmount(q.order_id), expected);
    }
    await assertBookIntegrity(w.book);
  });

  test('the tables refuse a return without its case, a case without its statement or decision, and a posted case that is '
     + 'not counted, whoever writes them', async () => {
    const { w, f } = await world();
    const p = await executedPayout(w, '1000');
    const set = (table: 'payment_order' | 'payment_reversal', id: string, change: string) => admin.query(
      `UPDATE vr.${table} SET ${change} WHERE ${table === 'payment_order' ? 'order_id' : 'reversal_id'} = $1`, [id]);
    const returned = /violates check constraint "payment_order_returned"/;
    await rejectsWith(set('payment_order', p.order_id, 'returned_amount = 1001'), '23514', returned);
    await rejectsWith(set('payment_order', p.order_id, 'returned_amount = -1'), '23514', returned);
    const reserved = await payout(w, { amount: '10' });
    await rejectsWith(set('payment_order', reserved.order_id, 'returned_amount = 1'), '23514', returned);
    const unmatched = /does not match its posted returns/;
    await rejectsWith(set('payment_order', p.order_id, 'returned_amount = 1000'), 'VR500', unmatched);

    // The states of a case, and what each of them must say.
    const r = await reportReturn(w, p, { amount: '600' });
    const shape = /violates check constraint "payment_reversal_state"/;
    const j07 = (await journals(w.book, 'J07'))[0]!.journal_id;
    await rejectsWith(set('payment_reversal', r.reversal_id, "state = 'VALIDATING'"), '23514', shape);
    await rejectsWith(set('payment_reversal', r.reversal_id, "state = 'POSTED'"), 'VR412', /REPORTED -> POSTED is not allowed/);
    await rejectsWith(set('payment_reversal', r.reversal_id, "state = 'REJECTED_EVIDENCE', decided_at = now()"), '23514',
      /violates check constraint "payment_reversal_rejection"/);
    await rejectsWith(set('payment_reversal', r.reversal_id, 'amount = 700'), 'VR500', /immutable columns/);
    const statement = `return-${uid()}`;
    const s = await reportReturn(w, p, { amount: '400', movementRef: statement, source: 'STATEMENT' });
    const proposal = await propose(f.makerA, s);
    await rejectsWith(set('payment_reversal', s.reversal_id, `state = 'POSTED', journal_id = '${j07}', decided_at = now()`),
      '23514', shape);
    // Posted past the command: a case that the payment does not count, and one whose line is no external movement.
    const posted = `state = 'POSTED', proposal_id = '${proposal.proposal_id}', journal_id = '${j07}', decided_at = now()`;
    await rejectsWith(set('payment_reversal', s.reversal_id, posted), 'VR500', unmatched);
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await client.query(`UPDATE vr.payment_reversal SET ${posted} WHERE reversal_id = $1`, [s.reversal_id]);
      await client.query('UPDATE vr.payment_order SET returned_amount = 400 WHERE order_id = $1', [p.order_id]);
      await rejectsWith(client.query('COMMIT'), 'VR500',
        new RegExp(`returned 400, posted 400, without their external movement: ${s.reversal_id}`));
    } finally {
      client.release();
    }
    // One line has one case that is open or posted, and evidence belongs to one case and stays.
    await rejectsWith(admin.query(
      `INSERT INTO vr.payment_reversal (tenant_id, book_id, order_id, instruction_id, debit_journal_id, debit_class,
                                        perimeter_id, movement_ref, amount)
       SELECT tenant_id, book_id, order_id, instruction_id, debit_journal_id, debit_class, perimeter_id, movement_ref, amount
         FROM vr.payment_reversal WHERE reversal_id = $1`, [s.reversal_id]), '23505', /payment_reversal_line_once/);
    for (const sql of ['UPDATE vr.payment_reversal_evidence SET attached_at = now()',
                       'DELETE FROM vr.payment_reversal_evidence', 'TRUNCATE vr.payment_reversal_evidence',
                       'TRUNCATE vr.payment_reversal CASCADE']) {
      await rejectsWith(admin.query(sql), 'VR500', /append-only/);
    }
    await rejectsWith(admin.query('DELETE FROM vr.payment_reversal'), 'VR500', /cannot be deleted/);
    // A reversal's proposal names its case, and no other proposal does.
    const copy = (change: string) => admin.query(
      `INSERT INTO vr.approval_proposal
       SELECT (jsonb_populate_record(p, jsonb_build_object('proposal_id', gen_random_uuid()) || $2::jsonb)).*
         FROM vr.approval_proposal p WHERE p.proposal_id = $1`, [proposal.proposal_id, change]);
    await rejectsWith(copy('{"reversal_id": null}'), '23514', /"approval_proposal_payment_reversal"/);
    await rejectsWith(copy('{"evidence_observation_id": null}'), '23514', /"approval_proposal_shape"/);
    assert.equal((await post(f, s)).returned_amount, '400');
    assert.deepEqual(await orderOf(p.order_id), { state: 'EXECUTED', amount: '1000', returned: '400' });
    await assertBookIntegrity(w.book);
  });
});
