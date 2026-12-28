// The return of a disputed debit (0039): the provider took money that no open payment explains, and later gave it back.
// The case, its evidence and its approval are those of 0038. What differs is what it means: the debit never lowered the
// merchant's claim, so its return does not raise it; it lowers what is disputed, and covers a deficit first.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, approveUnfreeze, askAll, assertBookIntegrity, collect, dispatch, executed, executedPayout, fee, financeFor,
  journals, lines,
  merchantWorld, nonZero, notExecuted, observe, outboxTypes, payout, person, prefund, proposeReturn, proposeUnfreeze,
  rejectsWith, reportReturn, returnedAmount, row, scalar, settle, stopsAtCommit, uid, uuid, waitsForLock,
  type Debited, type FinancePair, type MerchantWorld, type Proposed, type ReversalCase, type ReversalProposal,
} from './harness.ts';

type Posted = { journal_id: string; order_id: string | null; state: string; debit_class: string; returned_amount?: string;
                deficit_covered?: string; deficit_left?: string };

const approve = (k: Kernel, p: Proposed) => k.call<Posted>('approve_payment_reversal', [p.proposal_id, p.payload_digest]);
const propose = (k: Kernel, r: ReversalCase) =>
  k.call<ReversalProposal>('propose_payment_reversal', [r.reversal_id, 'the provider gave the debit back', 600]);
const giveBack = async (w: MerchantWorld, f: FinancePair, d: Debited, amount = d.amount) =>
  approve(f.checkerB, await proposeReturn(w, f.makerA, d, { amount }));
const orderOf = (id: string) => row(
  'SELECT state, returned_amount::text AS returned, has_financial_exception AS flagged FROM vr.payment_order WHERE order_id = $1',
  [id]);
const credited = (w: MerchantWorld, command: 'recognize_prefund' | 'recognize_collection', movementRef: string,
                  amount: string) =>
  observe(w, command === 'recognize_prefund' ? { assertion: 'PREFUND_RECEIPT', amount, movementRef, source: 'STATEMENT' }
    : { assertion: 'COLLECTION_CREDIT', amount, movementRef, payerRef: 'a'.repeat(64) })
    .then((obs) => w.recon.call<{ journal_id: string }>(command, [obs]));

/** A debit of an execution, and what the kernel took it for. */
async function debited(w: MerchantWorld, execution: string, amount: string, outcome: string): Promise<Debited & { x01: string }> {
  const debit = `exec-${uid()}`;
  const r = await executed(w, execution, amount, { movementRef: debit });
  assert.equal(r.outcome, outcome);
  return { provider_execution_id: execution, amount, debit, x01: r.journal_id as string };
}
const unknownDebit = (w: MerchantWorld, amount: string) => debited(w, uuid(), amount, 'UNKNOWN_IDENTITY_DEBIT');

async function world(amount: string) {
  const w = await merchantWorld();
  const f = await financeFor(w.tenant);
  await prefund(w, amount);
  return { w, f };
}

describe('the return of a disputed debit', () => {
  test('it covers the deficit first, then the money is accessible again; the claim, the payment and the debit stay as they '
     + 'are, and two people may then lift the freeze', async () => {
    const { w, f } = await world('1500');
    const p = await executedPayout(w, '1000');
    // The provider debits the same execution again: 500 of it was there, and 500 is a deficit.
    const twice = await debited(w, p.provider_execution_id, '1000', 'EXTRA_DEBIT');
    const disputed = { M200: 500n, X900: 1000n, X901: 500n };
    assert.deepEqual(await nonZero(w.book), disputed);
    const x01 = await lines(twice.x01);
    await rejectsWith(proposeUnfreeze(w), 'VR423', /deficit of 500; it stays frozen until that money comes back/);

    // A callback moves nothing; the statement brings the case to a decision.
    const line = `return-${uid()}`;
    const r = await reportReturn(w, twice, { amount: '300', movementRef: line });
    assert.deepEqual([r.state, r.debit_class, r.order_id, r.amount], ['REPORTED', 'EXCEPTION', p.order_id, '300']);
    await rejectsWith(propose(f.makerA, r), 'VR412', /statement does not show this return yet/);
    assert.equal((await reportReturn(w, twice, { amount: '300', movementRef: line, source: 'STATEMENT' })).state, 'VALIDATING');
    const proposal = await propose(f.makerA, r);
    await rejectsWith(approve(f.makerA2, proposal), 'VR428', /different people/);
    assert.deepEqual(await nonZero(w.book), disputed);

    // While a deficit is left, nothing is accessible again.
    const part = await approve(f.checkerB, proposal);
    assert.deepEqual([part.state, part.debit_class, part.deficit_covered, part.deficit_left, part.returned_amount],
      ['POSTED', 'EXCEPTION', '300', '200', undefined]);
    assert.deepEqual(await lines(part.journal_id), [['C', 'X900', '300'], ['D', 'X901', '300']]);
    assert.deepEqual(await nonZero(w.book), { M200: 500n, X900: 700n, X901: 200n });
    await rejectsWith(proposeUnfreeze(w), 'VR423', /deficit of 200/);
    const rest = await giveBack(w, f, twice, '700');
    assert.deepEqual([rest.deficit_covered, rest.deficit_left], ['200', '0']);
    assert.deepEqual(await lines(rest.journal_id), [['C', 'X900', '700'], ['D', 'X901', '200'], ['D', 'P100', '500']]);
    assert.deepEqual(await nonZero(w.book), { M200: 500n, P100: 500n });

    // The journal of the return names the debit's and does not reverse it, and the credit line is counted.
    assert.deepEqual(await row(
      `SELECT j.journal_kind AS kind, j.reverses_journal_id AS reverses, j.reference_id AS debit, j.order_id,
              m.direction, m.classification, m.amount::text, a.checker_person_id AS checker
         FROM vr.payment_reversal r JOIN vr.journal j USING (journal_id)
         JOIN vr.external_movement m ON m.perimeter_id = r.perimeter_id AND m.movement_ref = r.movement_ref
         JOIN vr.approval_consumption a ON a.proposal_id = r.proposal_id AND a.result_journal_id = r.journal_id
        WHERE r.reversal_id = $1`, [r.reversal_id]),
      { kind: 'X02', reverses: null, debit: twice.x01, order_id: p.order_id, direction: 'CREDIT',
        classification: 'EXCEPTION_REVERSAL', amount: '300', checker: f.personB });
    assert.deepEqual(await lines(twice.x01), x01);
    assert.deepEqual(await orderOf(p.order_id), { state: 'EXECUTED', returned: '0', flagged: true });
    assert.equal(await scalar('SELECT count(*)::int FROM vr.financial_incident WHERE book_id = $1', [w.book]), 1);
    // The book tells of it, as it told of the debit; the payment's readers hear nothing of a return.
    const events = await outboxTypes(w.tenant);
    assert.deepEqual(events.filter((t) => /^exception\.|reversal/.test(t)),
      ['exception.external_debit', 'exception.return_reported', 'exception.return_posted', 'exception.return_reported',
       'exception.return_posted']);

    // The whole debit came back, which leaves the return of the payment itself as it was.
    await rejectsWith(reportReturn(w, twice, { amount: '1' }), 'VR412',
      /returns of this disputed debit would exceed what it took \(1000 of 1000/);
    assert.equal((await giveBack(w, f, p)).returned_amount, '1000');
    assert.deepEqual(await nonZero(w.book), { M200: 1500n, P100: 1500n });
    // The freeze stays until two people lift it.
    await rejectsWith(payout(w, { amount: '1' }), 'VR423', /frozen/);
    assert.deepEqual(await askAll(w), ['WAITS'], 'the return of more than the debit took');
    const unfreeze = await proposeUnfreeze(w);
    assert.deepEqual([unfreeze.exposure.disputed, unfreeze.exposure.deficit], ['0', '0']);
    assert.equal((await approveUnfreeze(f.checkerB, unfreeze)).restriction_state, 'OPEN');
    assert.equal((await payout(w, { amount: '1500' })).state, 'RESERVED');
    await assertBookIntegrity(w.book);
  });

  test('each debit of an execution that was recorded as an exception can come back, and its payment goes on as before',
  async () => {
    const { w, f } = await world('9000');
    const sent = async (amount: string) => {
      const p = await payout(w, { amount });
      await dispatch(w, p.instruction_id);
      return p;
    };
    const wrong = await sent('1000');
    const failed = await sent('400');
    const paid = await executedPayout(w, '200');
    const held = await payout(w, { amount: '100' });
    await notExecuted(w, failed.provider_execution_id);
    await fee(w, paid.provider_execution_id, '0');
    const before = await nonZero(w.book);
    const extraFee = { provider_execution_id: paid.provider_execution_id, amount: '7', debit: `fee-${uid()}` };
    const feeObs = await observe(w, { assertion: 'FEE', amount: '7', providerExecutionId: paid.provider_execution_id,
                                      movementRef: extraFee.debit });
    const debits: [Debited, string | null][] = [
      [await debited(w, wrong.provider_execution_id, '1200', 'AMOUNT_MISMATCH'), wrong.order_id],
      [await debited(w, failed.provider_execution_id, '400', 'CONTRADICTS_NO_EXECUTION'), failed.order_id],
      [await debited(w, held.provider_execution_id, '100', 'UNDISPATCHED_IDENTITY_DEBIT'), held.order_id],
      [await unknownDebit(w, '50'), null],
      [extraFee, paid.order_id],
    ];
    assert.equal((await w.recon.call<{ outcome: string }>('recognize_fee', [feeObs])).outcome, 'EXTRA_FEE_DEBIT');
    assert.equal((await nonZero(w.book)).X900, 1757n);
    const states = () => Promise.all([wrong, failed, held, paid].map((p) => orderOf(p.order_id)));
    const flagged = await states();
    assert.deepEqual(flagged.map((o) => o.state), ['PROCESSING', 'NOT_EXECUTED', 'RESERVED', 'EXECUTED']);
    const unfreeze = await proposeUnfreeze(w);
    assert.deepEqual([unfreeze.exposure.disputed, unfreeze.exposure.deficit], ['1757', '0']);
    for (const [d, order] of debits) {
      const done = await giveBack(w, f, d);
      assert.deepEqual([done.order_id, done.debit_class, done.deficit_covered], [order, 'EXCEPTION', '0']);
      assert.deepEqual(await lines(done.journal_id), [['C', 'X900', d.amount], ['D', 'P100', d.amount]]);
    }
    assert.deepEqual(await nonZero(w.book), before);
    assert.deepEqual(await states(), flagged);
    // Who proposed to lift the freeze before the returns saw another exposure.
    await rejectsWith(approveUnfreeze(f.checkerB, unfreeze), 'VR412', /exposure changed/);
    // The payment with the wrong debit is still in flight, and its own evidence decides it.
    assert.equal((await executed(w, wrong.provider_execution_id, '1000')).outcome, 'EXECUTED');
    await assertBookIntegrity(w.book);
  });

  test('a return names a disputed debit of its own execution, and gives back at most that debit', async () => {
    const { w, f } = await world('9000');
    const [p, q] = [await executedPayout(w, '1000'), await executedPayout(w, '1000')];
    const a = await debited(w, p.provider_execution_id, '1000', 'EXTRA_DEBIT');
    const b = await debited(w, p.provider_execution_id, '1000', 'EXTRA_DEBIT');
    const c = await unknownDebit(w, '1000');
    const none = /holds no disputed debit of it under that reference/;
    // Another execution's debit, whoever asks for it.
    await rejectsWith(reportReturn(w, { ...a, provider_execution_id: q.provider_execution_id }), 'VR412', none);
    await rejectsWith(reportReturn(w, { ...c, provider_execution_id: q.provider_execution_id }), 'VR412', none);
    await rejectsWith(reportReturn(w, { ...a, provider_execution_id: uuid() }), 'VR412', /this ledger does not hold/);
    await rejectsWith(reportReturn(w, { ...c, debit: a.debit }), 'VR412', /this ledger does not hold/);
    await rejectsWith(reportReturn(w, c, { asset: 'FIAT:PEN' }), 'VR422', /does not match/);
    await rejectsWith(reportReturn(w, c, { authenticity: 'UNVERIFIED' }), 'VR412', /unverified/);
    // A fee that was recognised as one, above its cap or not, and a collection fee above what was available.
    const other = await world('5000');
    const o = await payout(other.w, { amount: '1000', feeCap: '50' });
    await dispatch(other.w, o.instruction_id);
    await executed(other.w, o.provider_execution_id, '1000');
    const line = `fee-${uid()}`;
    const obs = await observe(other.w, { assertion: 'FEE', amount: '80', providerExecutionId: o.provider_execution_id,
                                         movementRef: line });
    assert.equal((await other.w.recon.call<{ outcome: string }>('recognize_fee', [obs])).outcome, 'FEE_ABOVE_CAP');
    await rejectsWith(reportReturn(other.w, { provider_execution_id: o.provider_execution_id, amount: '30', debit: line }),
      'VR412', none);

    // Together at most the debit, open cases included; one debit's returns do not count against another, nor the payment's.
    await rejectsWith(reportReturn(w, a, { amount: '1001' }), 'VR412', /exceed what it took \(0 of 1000/);
    const first = await reportReturn(w, a, { amount: '600' });
    await rejectsWith(reportReturn(w, a, { amount: '401', source: 'STATEMENT' }), 'VR412', /\(600 of 1000/);
    assert.equal((await giveBack(w, f, b)).state, 'POSTED');
    assert.equal((await giveBack(w, f, p)).returned_amount, '1000');
    assert.equal((await giveBack(w, f, a, '400')).state, 'POSTED');
    await f.makerA.call('reject_reversal_evidence', [first.reversal_id, 'the line belongs to another debit']);
    assert.equal((await outboxTypes(w.tenant, w.book)).at(-1), 'exception.return_rejected');
    assert.equal((await giveBack(w, f, a, '600')).state, 'POSTED');
    assert.deepEqual([await returnedAmount(p.order_id), await returnedAmount(q.order_id)], ['1000', '0']);
    assert.equal((await nonZero(w.book)).X900, 1000n);

    // Each tenant sees its own cases, also those without a payment.
    await reportReturn(w, c);
    const seen = async (k: Kernel) => (await k.pool.query(
      "SELECT count(*)::int AS n FROM vr.payment_reversal WHERE debit_class = 'EXCEPTION' AND order_id IS NULL")).rows[0]!.n;
    assert.deepEqual([await seen(w.api), await seen(other.w.api)], [1, 0]);
    await assertBookIntegrity(w.book);
  });

  test('one credit line is counted once, also when the debit names no execution of this ledger', async () => {
    const { w, f } = await world('5000');
    const commands = ['recognize_prefund', 'recognize_collection'] as const;
    const [a, b] = [await unknownDebit(w, '500'), await unknownDebit(w, '500')];
    const line = `return-${uid()}`;
    const r = await reportReturn(w, a, { movementRef: line, source: 'STATEMENT' });
    assert.deepEqual([r.order_id, r.state], [null, 'VALIDATING']);
    await rejectsWith(reportReturn(w, b, { movementRef: line }), 'VR409', /with different facts/);
    for (const c of commands) await rejectsWith(credited(w, c, line, '500'), 'VR412', /return of a debit .* decided first/);
    await approve(f.checkerB, await propose(f.makerA, r));
    // Posted, it has the direction and the amount of a prefund, and no payment to tell it by.
    for (const c of commands) await rejectsWith(credited(w, c, line, '500'), 'VR409', /already recorded with different/);
    assert.deepEqual([(await reportReturn(w, a, { movementRef: line })).state, (await journals(w.book, 'X02')).length], ['POSTED', 1]);
    // A line recognised as new money is not a return.
    const taken = `prefund-${uid()}`;
    await credited(w, 'recognize_prefund', taken, '500');
    await rejectsWith(reportReturn(w, b, { movementRef: taken, source: 'STATEMENT' }), 'VR409', /already recorded with different/);
    const paid = await collect(w, '500');
    await rejectsWith(reportReturn(w, b, { movementRef: paid.movementRef }), 'VR409', /already recorded with different/);
    await assertBookIntegrity(w.book);
  });

  test('two returns at the same time share one deficit, and a prefund waits for the return of the same line', async () => {
    const { w, f } = await world('100');
    // Two unknown debits: the first takes all there is, and both leave a deficit of 500 together.
    const [a, b] = [await unknownDebit(w, '300'), await unknownDebit(w, '300')];
    assert.deepEqual(await nonZero(w.book), { M200: 100n, X900: 600n, X901: 500n });
    const line = `return-${uid()}`;
    const [pa, pb] = [await proposeReturn(w, f.makerA, a, { movementRef: line }), await proposeReturn(w, f.makerA, b)];
    const slow = await stopsAtCommit('finance', w.tenant, await person('finance-c'));
    try {
      const first = settle([approve(slow.k, pa)]);
      await Promise.race([slow.atCommit, first]);
      const second = settle([approve(f.checkerB, pb)]);
      await waitsForLock(f.checkerB);
      const counting = settle([credited(w, 'recognize_prefund', line, '300')]);
      await waitsForLock(w.recon);
      slow.release();
      const [one, two] = [await first, await second];
      assert.deepEqual([one.errors, two.errors], [[], []]);
      assert.deepEqual([one.ok[0]!.deficit_covered, two.ok[0]!.deficit_covered, two.ok[0]!.deficit_left], ['300', '200', '0']);
      assert.deepEqual((await counting).errors.map((e) => e.code), ['VR409']);
    } finally {
      slow.release();
    }
    assert.deepEqual(await nonZero(w.book), { M200: 100n, P100: 100n });
    await assertBookIntegrity(w.book);
  });

  test('the tables refuse a case that does not match its debit, whoever writes it', async () => {
    const { w, f } = await world('5000');
    const p = await executedPayout(w, '1000');
    const a = await debited(w, p.provider_execution_id, '1000', 'EXTRA_DEBIT');
    const r = await reportReturn(w, a, { amount: '600', source: 'STATEMENT' });
    const copy = (change: Record<string, unknown>) => admin.query(
      `INSERT INTO vr.payment_reversal
       SELECT (jsonb_populate_record(x, jsonb_build_object('reversal_id', gen_random_uuid(), 'movement_ref',
                                                           'return-' || gen_random_uuid()) || $2::jsonb)).*
         FROM vr.payment_reversal x WHERE x.reversal_id = $1`, [r.reversal_id, JSON.stringify(change)]);
    const unmatched = /returns of the disputed debit in journal .* do not match it/;
    await rejectsWith(copy({ amount: 401 }), 'VR500', unmatched);
    // A case whose journal is that of the payment, and not of a disputed debit.
    const j07 = (await journals(w.book, 'J07'))[0]!.journal_id;
    await rejectsWith(copy({ amount: 1, debit_journal_id: j07 }), 'VR500', /debited nothing/);
    // A case says what it returns; the return of a payment names the payment.
    await rejectsWith(copy({ debit_class: null }), '23502');
    await rejectsWith(copy({ debit_class: 'FEE' }), '23514');
    const payment = /violates check constraint "payment_reversal_payment"/;
    await rejectsWith(copy({ order_id: null }), '23514', payment);
    await rejectsWith(copy({ debit_class: 'EXECUTION', order_id: null, instruction_id: null }), '23514', payment);
    for (const change of ["debit_class = 'EXECUTION'", `debit_journal_id = '${j07}'`]) {
      await rejectsWith(admin.query(`UPDATE vr.payment_reversal SET ${change} WHERE reversal_id = $1`, [r.reversal_id]),
        'VR500', /immutable columns/);
    }
    // Posted past the command, its credit line is no external movement.
    const proposal = await propose(f.makerA, r);
    await rejectsWith(admin.query(
      `UPDATE vr.payment_reversal SET state = 'POSTED', proposal_id = $2, journal_id = $3, decided_at = now()
        WHERE reversal_id = $1`, [r.reversal_id, proposal.proposal_id, j07]), 'VR500',
      new RegExp(`without their external movement: ${r.reversal_id}`));
    assert.equal((await approve(f.checkerB, proposal)).state, 'POSTED');
    await assertBookIntegrity(w.book);
  });
});
