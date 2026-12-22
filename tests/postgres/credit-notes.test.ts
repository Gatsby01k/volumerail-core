// The credit note of a paid invoice (0037): two people in finance credit what a merchant should not have been charged.
// The unpaid part of the invoice falls first, the rest is owed back to the merchant, and the repayment is recorded from
// VolumeRail's own bank. The invoice and its first journal stay as they were.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, assertBookIntegrity, behindTheTriggers, bound, journals, merchantWorld, nonZero, outboxTypes, person,
  platformWorld, rejectsWith, row, scalar, settle, sleep, uid, waitsForLock, type PlatformWorld, type Proposed,
} from './harness.ts';

type Credit = Proposed & { amount: string; receivable_part: string; refund_part: string };
type Approved = { journal_id: string; invoice_id: string; state: string; receivable_part: string; refund_part: string };
type Refund = { journal_id: string; still_owed: string; replayed: boolean };

const WRONG = 'the merchant was charged twice for one month';
const pay = (pw: PlatformWorld, invoice: string, amount: string) =>
  pw.makerA.call('record_invoice_payment', [`pay-${uid()}`, invoice, amount, `bank-credit-${uid()}`]);
async function invoice(pw: PlatformWorld, amount: string, paid?: string) {
  const inv = await pw.makerA.call<{ invoice_id: string; journal_id: string }>('issue_service_invoice',
    [`inv-${uid()}`, pw.book, pw.merchantParty, amount]);
  if (paid) await pay(pw, inv.invoice_id, paid);
  return inv;
}
const propose = (pw: PlatformWorld, inv: string, amount: string, ttl = 600, k = pw.makerA) =>
  k.call<Credit>('propose_credit_note', [inv, amount, WRONG, `ticket-${uid()}`, ttl]);
const approve = (k: Kernel, p: Proposed, digest = p.payload_digest) =>
  k.call<Approved>('approve_credit_note', [p.proposal_id, digest]);
const credit = async (pw: PlatformWorld, inv: string, amount: string) =>
  approve(pw.checkerB, await propose(pw, inv, amount));
const refund = (k: Kernel, inv: string, amount: string, proof = `bank-debit-${uid()}`, key = `refund-${uid()}`) =>
  k.call<Refund>('record_credit_refund', [key, inv, amount, proof]);
const totals = (inv: string) => row(
  `SELECT state, paid_total::text AS paid, credited_total::text AS credited, refunded_total::text AS refunded
     FROM vr.service_invoice WHERE invoice_id = $1`, [inv]);
const lines = async (journal: string) => (await admin.query<{ line: string }>(
  `SELECT e.side || ' ' || a.chart_code || ' ' || e.amount AS line FROM vr.entry e JOIN vr.account a USING (account_id)
    WHERE e.journal_id = $1 ORDER BY e.side DESC, a.chart_code`, [journal])).rows.map((r) => r.line);

describe('the credit note of a paid invoice', () => {
  test('two people credit a paid invoice: the revenue falls, the money is owed back and repaid from the bank, and the '
     + 'first journal stays', async () => {
    const pw = await platformWorld();
    const inv = await invoice(pw, '1200', '1200');
    const p = await propose(pw, inv.invoice_id, '400');
    assert.deepEqual([p.amount, p.receivable_part, p.refund_part], ['400', '0', '400']);
    assert.deepEqual(await nonZero(pw.book), { C100: 1200n, C400: 1200n });
    const done = await approve(pw.checkerB, p);
    assert.deepEqual([done.state, done.receivable_part, done.refund_part], ['PAID', '0', '400']);
    assert.deepEqual(await lines(done.journal_id), ['D C400 400', 'C C220 400']);
    assert.deepEqual(await nonZero(pw.book), { C100: 1200n, C220: 400n, C400: 800n });
    // The invoice and J11 are as they were; the credit note names the invoice, and reverses nothing.
    assert.deepEqual(await lines(inv.journal_id), ['D C110 1200', 'C C400 1200']);
    assert.deepEqual(await row(
      `SELECT j.journal_kind AS kind, j.reverses_journal_id AS reverses, n.invoice_id, n.amount::text,
              a.checker_person_id AS checker, p.maker_person_id AS maker, i.amount::text AS invoiced
         FROM vr.credit_note n JOIN vr.journal j USING (journal_id) JOIN vr.approval_consumption a USING (proposal_id)
         JOIN vr.approval_proposal p USING (proposal_id) JOIN vr.service_invoice i ON i.invoice_id = n.invoice_id
        WHERE n.proposal_id = $1 AND a.result_journal_id = n.journal_id`, [p.proposal_id]),
      { kind: 'R11', reverses: null, invoice_id: inv.invoice_id, amount: '400', checker: pw.personB, maker: pw.personA,
        invoiced: '1200' });

    // The repayment, in two transfers; no more than is owed back, and a repeated command records nothing new.
    const [proof, key] = [`bank-debit-${uid()}`, `refund-${uid()}`];
    const first = await refund(pw.makerA, inv.invoice_id, '150', proof, key);
    assert.deepEqual([first.still_owed, first.replayed], ['250', false]);
    assert.deepEqual(await lines(first.journal_id), ['D C220 150', 'C C100 150']);
    const again = await refund(pw.makerA, inv.invoice_id, '150', proof, key);
    assert.deepEqual([again.journal_id, again.replayed], [first.journal_id, true]);
    await rejectsWith(refund(pw.makerA, inv.invoice_id, '151', proof, key), 'VR409');
    await rejectsWith(refund(pw.makerA, inv.invoice_id, '100', proof), 'VR409', /already recorded as a repayment/);
    await rejectsWith(refund(pw.makerA, inv.invoice_id, '251'), 'VR412', /exceeds what is owed back/);
    assert.equal((await refund(pw.checkerB, inv.invoice_id, '250')).still_owed, '0');
    await rejectsWith(refund(pw.makerA, inv.invoice_id, '1'), 'VR412', /exceeds what is owed back/);
    assert.deepEqual(await totals(inv.invoice_id), { state: 'PAID', paid: '1200', credited: '400', refunded: '400' });
    assert.deepEqual(await nonZero(pw.book), { C100: 800n, C400: 800n });
    assert.deepEqual(await outboxTypes(pw.tenant, inv.invoice_id),
      ['invoice.issued', 'invoice.paid', 'invoice.credited', 'invoice.refunded', 'invoice.refunded']);
    await assertBookIntegrity(pw.book);
  });

  test('a credit takes the unpaid part first, never another invoice\'s, and the merchant then pays only what is left',
  async () => {
    const pw = await platformWorld();
    const other = await invoice(pw, '5000');
    const a = await invoice(pw, '1000', '600');
    const small = await credit(pw, a.invoice_id, '100');
    assert.deepEqual([small.state, small.receivable_part, small.refund_part], ['PARTIALLY_PAID', '100', '0']);
    assert.deepEqual(await lines(small.journal_id), ['D C400 100', 'C C110 100']);
    await rejectsWith(refund(pw.makerA, a.invoice_id, '1'), 'VR412', /exceeds what is owed back/);
    await rejectsWith(pay(pw, a.invoice_id, '301'), 'VR412', /exceeds the unpaid invoice amount/);
    // 300 is still unpaid: a credit of 500 clears it, and 200 is owed back.
    const both = await credit(pw, a.invoice_id, '500');
    assert.deepEqual([both.state, both.receivable_part, both.refund_part], ['PAID', '300', '200']);
    assert.deepEqual(await lines(both.journal_id), ['D C400 500', 'C C110 300', 'C C220 200']);
    assert.deepEqual(await nonZero(pw.book), { C100: 600n, C110: 5000n, C220: 200n, C400: 5400n });
    await rejectsWith(pay(pw, a.invoice_id, '1'), 'VR412', /exceeds the unpaid invoice amount/);
    // The rest of the invoice, and nothing beyond it. All that was paid is then owed back.
    await rejectsWith(propose(pw, a.invoice_id, '401'), 'VR412', /exceeds what is not credited yet/);
    await credit(pw, a.invoice_id, '400');
    await rejectsWith(propose(pw, a.invoice_id, '1'), 'VR412', /exceeds what is not credited yet/);
    assert.equal((await refund(pw.makerA, a.invoice_id, '600')).still_owed, '0');
    assert.deepEqual(await nonZero(pw.book), { C110: 5000n, C400: 5000n });
    assert.deepEqual((await totals(other.invoice_id)).state, 'ISSUED');

    // A credit of exactly what is unpaid settles the invoice; what is left after a credit is paid as usual.
    const b = await invoice(pw, '1000', '600');
    assert.deepEqual((await credit(pw, b.invoice_id, '400')).state, 'PAID');
    const c = await invoice(pw, '1000', '600');
    await credit(pw, c.invoice_id, '100');
    await pay(pw, c.invoice_id, '300');
    assert.deepEqual(await totals(c.invoice_id), { state: 'PAID', paid: '900', credited: '100', refunded: '0' });
    assert.deepEqual(await nonZero(pw.book), { C100: 1500n, C110: 5000n, C400: 6500n });
    await assertBookIntegrity(pw.book);
  });

  test('an unpaid or reversed invoice is not credited, and a proposal or a repayment without its facts is refused',
  async () => {
    const pw = await platformWorld();
    const unpaid = await invoice(pw, '500');
    await rejectsWith(propose(pw, unpaid.invoice_id, '100'), 'VR412', /reversed whole with propose_invoice_reversal/);
    const r = await pw.makerA.call<Proposed>('propose_invoice_reversal', [unpaid.invoice_id, WRONG, 'ticket-1', 600]);
    await pw.checkerB.call('approve_invoice_reversal', [r.proposal_id, r.payload_digest]);
    await rejectsWith(propose(pw, unpaid.invoice_id, '100'), 'VR412', /nothing of this invoice is paid/);

    const inv = await invoice(pw, '500', '500');
    const before = await nonZero(pw.book);
    for (const amount of ['0', '-1', '1.5', '', '501']) {
      await rejectsWith(propose(pw, inv.invoice_id, amount), amount === '501' ? 'VR412' : 'VR422');
    }
    const args = (o: { reason?: string; evidence?: string | null; ttl?: number }) =>
      [inv.invoice_id, '100', o.reason ?? WRONG, o.evidence === undefined ? 'ticket-2' : o.evidence, o.ttl ?? 600];
    for (const [bad, message] of [
      [{ reason: 'no' }, /reason of 3-500 characters/], [{ evidence: 'x' }, /evidence of 3-300 characters/],
      [{ evidence: null }, /evidence of 3-300 characters/], [{ ttl: 0 }, /lifetime/], [{ ttl: 604801 }, /lifetime/],
    ] as const) await rejectsWith(pw.makerA.call('propose_credit_note', args(bad)), 'VR422', message);
    await rejectsWith(refund(pw.makerA, inv.invoice_id, '1'), 'VR412', /exceeds what is owed back/);
    await rejectsWith(refund(pw.makerA, inv.invoice_id, '1', 'x'), 'VR422', /bank debit reference/);

    // Another tenant's finance finds neither the invoice nor the proposal, and reads no credit note; no other purpose
    // has the commands.
    const p = await propose(pw, inv.invoice_id, '100');
    const other = await platformWorld();
    await rejectsWith(propose(other, inv.invoice_id, '100'), 'VR403', /invoice is not in the caller's scope/);
    await rejectsWith(approve(other.checkerB, p), 'VR403', /proposal is not in the caller's scope/);
    await rejectsWith(refund(other.makerA, inv.invoice_id, '1'), 'VR403', /invoice is not in the caller's scope/);
    const w = await merchantWorld();
    for (const k of [w.api, w.ops]) {
      await rejectsWith(k.call('propose_credit_note', args({})), '42501');
      await rejectsWith(approve(k, p), '42501');
      await rejectsWith(refund(k, inv.invoice_id, '1'), '42501');
    }
    assert.deepEqual(await nonZero(pw.book), before);
    assert.deepEqual(await journals(pw.book, 'R11'), []);
    await approve(pw.checkerB, p);
    await refund(pw.makerA, inv.invoice_id, '40');
    const seen = (k: Kernel) => k.pool.query(
      `SELECT (SELECT count(*)::int FROM vr.credit_note) AS notes, (SELECT count(*)::int FROM vr.credit_refund) AS refunds`);
    assert.deepEqual((await seen(pw.makerA)).rows, [{ notes: 1, refunds: 1 }]);
    assert.deepEqual((await seen(other.makerA)).rows, [{ notes: 0, refunds: 0 }]);
    await assertBookIntegrity(pw.book);
  });

  test('the approval takes another person, the exact digest, once and before expiry; a payment or another credit note '
     + 'since the proposal refuses it', async () => {
    const pw = await platformWorld();
    const inv = await invoice(pw, '1000', '600');
    const p = await propose(pw, inv.invoice_id, '500');
    await rejectsWith(approve(pw.makerA, p), 'VR428', /different people/);
    await rejectsWith(approve(pw.makerA2, p), 'VR428', /different people/);
    await rejectsWith(approve(pw.checkerB, p, 'f'.repeat(64)), 'VR409', /digest does not match/);
    const lapsed = await propose(pw, inv.invoice_id, '500', 1);
    await sleep(1100);
    await rejectsWith(approve(pw.checkerB, lapsed), 'VR410', /expired/);

    // The checker saw 400 off the receivable and 100 owed back. A payment of 50 would make it 350 and 150.
    await pay(pw, inv.invoice_id, '50');
    await rejectsWith(approve(pw.checkerB, p), 'VR412', /the invoice changed after the proposal; propose again/);
    // What was paid is part of the digest: the proposal rewritten behind the triggers' back no longer digests.
    await behindTheTriggers('UPDATE vr.approval_proposal SET invoice_paid_total = 650 WHERE proposal_id = $1',
                            [p.proposal_id]);
    await rejectsWith(approve(pw.checkerB, p), 'VR409', /digest does not match/);

    // Two proposals for one mistake: the second does not take effect after the first.
    const [one, two] = [await propose(pw, inv.invoice_id, '100'), await propose(pw, inv.invoice_id, '100')];
    await approve(pw.checkerB, one);
    await rejectsWith(approve(pw.checkerB, one), 'VR409', /already consumed/);
    await rejectsWith(approve(pw.checkerB, two), 'VR412', /the invoice changed after the proposal; propose again/);
    assert.deepEqual(await totals(inv.invoice_id), { state: 'PARTIALLY_PAID', paid: '650', credited: '100', refunded: '0' });
    assert.equal((await journals(pw.book, 'R11')).length, 1);

    // Each approval takes only a proposal of its own action.
    const reversible = await invoice(pw, '70');
    const reversal = await pw.makerA.call<Proposed>('propose_invoice_reversal', [reversible.invoice_id, WRONG, 'ticket-3', 600]);
    await rejectsWith(approve(pw.checkerB, reversal), 'VR412', /proposal is a INVOICE_REVERSAL, not a credit note/);
    await rejectsWith(pw.checkerB.call('approve_invoice_reversal', [two.proposal_id, two.payload_digest]), 'VR412',
      /proposal is a CREDIT_NOTE, not an invoice reversal/);
    await assertBookIntegrity(pw.book);
  });

  test('at the same time: a payment and an approval, two approvals, and two repayments never credit, take or repay one '
     + 'sum twice', async () => {
    const pw = await platformWorld();
    // An approval not yet committed holds the invoice: the payment waits for it, and is then more than what is left.
    const held = await invoice(pw, '100', '60');
    const p = await propose(pw, held.invoice_id, '40');
    let reached!: () => void;
    let release!: () => void;
    const atCommit = new Promise<void>((r) => { reached = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const slow = await bound('finance', pw.tenant, await person('finance-c'),
                             { maxAttempts: 1, beforeCommit: async () => { reached(); await gate; } });
    try {
      const approving = settle([approve(slow, p)]);
      await Promise.race([atCommit, approving]);
      const paying = settle([pay(pw, held.invoice_id, '40')]);
      await waitsForLock(pw.makerA);
      release();
      assert.deepEqual((await approving).errors, []);
      assert.deepEqual((await paying).errors.map((e) => e.code), ['VR412']);
    } finally {
      release();
    }
    assert.deepEqual(await totals(held.invoice_id), { state: 'PAID', paid: '60', credited: '40', refunded: '0' });

    for (let i = 0; i < 3; i++) {
      const inv = await invoice(pw, '100', '100');
      const [a, b] = [await propose(pw, inv.invoice_id, '80'), await propose(pw, inv.invoice_id, '80')];
      const approvals = await settle([approve(pw.checkerB, a), approve(pw.checkerB, b)]);
      assert.deepEqual([approvals.ok.length, approvals.errors.map((e) => e.code)], [1, ['VR412']]);
      const refunds = await settle([refund(pw.makerA, inv.invoice_id, '80'), refund(pw.checkerB, inv.invoice_id, '80')]);
      assert.deepEqual([refunds.ok.length, refunds.errors.map((e) => e.code)], [1, ['VR412']]);
      assert.deepEqual(await totals(inv.invoice_id), { state: 'PAID', paid: '100', credited: '80', refunded: '80' });
      // One bank debit repays one invoice.
      const pair = [await invoice(pw, '10', '10'), await invoice(pw, '10', '10')];
      for (const x of pair) await credit(pw, x.invoice_id, '10');
      const debit = `bank-debit-${uid()}`;
      const shared = await settle(pair.map((x) => refund(pw.makerA, x.invoice_id, '10', debit)));
      assert.deepEqual([shared.ok.length, shared.errors.map((e) => e.code)], [1, ['VR409']]);
    }
    await assertBookIntegrity(pw.book);
  });

  test('the tables refuse totals without their credit notes and repayments, a state that is not theirs and more repaid '
     + 'than owed, whoever writes them; credit notes and repayments are never changed', async () => {
    const pw = await platformWorld();
    const paid = await invoice(pw, '100', '100');
    const partly = await invoice(pw, '100', '60');
    const set = (inv: string, change: string) =>
      admin.query(`UPDATE vr.service_invoice SET ${change} WHERE invoice_id = $1`, [inv]);
    const check = (name: string) => new RegExp(`violates check constraint "service_invoice_${name}"`);
    await rejectsWith(set(paid.invoice_id, 'credited_total = 101'), '23514', check('credited'));
    await rejectsWith(set(paid.invoice_id, 'refunded_total = 1'), '23514', check('refunded'));
    await rejectsWith(set(partly.invoice_id, 'credited_total = 40'), '23514', check('state_totals'));
    await rejectsWith(set(partly.invoice_id, "state = 'PAID'"), '23514', check('state_totals'));
    const unpaid = await invoice(pw, '100');
    await rejectsWith(set(unpaid.invoice_id, 'credited_total = 10'), '23514', check('state_totals'));
    // Allowed by each row, and still no credit note or repayment behind it.
    const sums = /does not match its credit notes and repayments/;
    await rejectsWith(set(paid.invoice_id, 'credited_total = 10'), 'VR500', sums);
    await credit(pw, paid.invoice_id, '50');
    await rejectsWith(set(paid.invoice_id, 'refunded_total = 10'), 'VR500', sums);
    const first = await refund(pw.makerA, paid.invoice_id, '20');
    // Paid past what a credit note left to pay: money owed back that no credit note posted.
    await credit(pw, partly.invoice_id, '10');
    await rejectsWith(set(partly.invoice_id, "paid_total = 100, state = 'PAID'"), 'VR500', sums);
    // Written past the commands, a repayment that the invoice does not count.
    await rejectsWith(admin.query(
      `INSERT INTO vr.credit_refund (tenant_id, book_id, invoice_id, journal_id, amount, bank_proof_ref)
       SELECT tenant_id, book_id, invoice_id, issue_journal_id, 5, 'bank-debit-unseen' FROM vr.service_invoice
        WHERE invoice_id = $1`, [paid.invoice_id]), 'VR500', sums);
    // One bank debit repays once, whoever records it.
    await rejectsWith(admin.query(
      `INSERT INTO vr.credit_refund (tenant_id, book_id, invoice_id, journal_id, amount, bank_proof_ref)
       SELECT r.tenant_id, r.book_id, r.invoice_id, i.issue_journal_id, 5, r.bank_proof_ref
         FROM vr.credit_refund r JOIN vr.service_invoice i USING (invoice_id) WHERE r.journal_id = $1`,
      [first.journal_id]), '23505', /credit_refund_bank_debit_once/);
    for (const table of ['credit_note', 'credit_refund']) {
      await rejectsWith(admin.query(`UPDATE vr.${table} SET amount = amount + 1`), 'VR500', /append-only/);
      await rejectsWith(admin.query(`DELETE FROM vr.${table}`), 'VR500', /append-only/);
      await rejectsWith(admin.query(`TRUNCATE vr.${table}`), 'VR500', /append-only/);
    }
    // A credit note's proposal names what was paid and credited, and no other proposal does.
    const p = await propose(pw, partly.invoice_id, '10');
    const copy = (change: string) => admin.query(
      `INSERT INTO vr.approval_proposal
       SELECT (jsonb_populate_record(p, jsonb_build_object('proposal_id', gen_random_uuid()) || $2::jsonb)).*
         FROM vr.approval_proposal p WHERE p.proposal_id = $1`, [p.proposal_id, change]);
    for (const change of ['{"invoice_paid_total": null}', '{"invoice_paid_total": 0}', '{"invoice_credited_total": null}',
                          '{"action": "INVOICE_REVERSAL"}']) {
      await rejectsWith(copy(change), '23514', /violates check constraint "approval_proposal_credit_note"/);
    }
    assert.deepEqual(await totals(paid.invoice_id), { state: 'PAID', paid: '100', credited: '50', refunded: '20' });
    assert.equal(await scalar<number>('SELECT count(*)::int FROM vr.credit_refund WHERE invoice_id = $1',
                                      [paid.invoice_id]), 1);
    await assertBookIntegrity(pw.book);
  });
});
