// Corporate book: founder funding (J17), service invoices (J11), payments (J12), and the reversal
// of an unpaid invoice (J16) through a single-use, expiring maker/checker approval of two people.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  assertBookIntegrity, journals, merchantWorld, nonZero, platformWorld, rejectsWith, row, sleep, uid, type PlatformWorld,
} from './harness.ts';

const invoice = (pw: PlatformWorld, amount: string) =>
  pw.makerA.call<{ invoice_id: string; journal_id: string }>('issue_service_invoice', [`inv-${uid()}`, pw.book, pw.merchantParty, amount]);
const propose = (pw: PlatformWorld, invoiceId: string, ttl = 600) =>
  pw.makerA.call<{ proposal_id: string; payload_digest: string }>('propose_invoice_reversal',
    [invoiceId, 'issued against the wrong contract', 'ticket-77', ttl]);
const state = async (invoiceId: string) =>
  (await row<{ state: string }>('SELECT state FROM vr.service_invoice WHERE invoice_id = $1', [invoiceId])).state;

describe('corporate book', () => {
  test('founder funding, invoicing and payment move only corporate accounts', async () => {
    const pw = await platformWorld();
    await pw.makerA.call('record_founder_funding', [`fund-${uid()}`, pw.book, '500000', 'bank-stmt-2026-12-01']);
    const inv = await invoice(pw, '12000');
    await pw.makerA.call('record_invoice_payment', [`pay-${uid()}`, inv.invoice_id, '5000', 'bank-stmt-2026-12-02']);
    assert.equal(await state(inv.invoice_id), 'PARTIALLY_PAID');
    await rejectsWith(pw.makerA.call('record_invoice_payment', [`pay-${uid()}`, inv.invoice_id, '7001', 'bank-x']), 'VR412');
    await pw.makerA.call('record_invoice_payment', [`pay-${uid()}`, inv.invoice_id, '7000', 'bank-stmt-2026-12-03']);
    assert.equal(await state(inv.invoice_id), 'PAID');
    assert.deepEqual(await nonZero(pw.book), { C100: 512000n, C300: 500000n, C400: 12000n });
    await rejectsWith(pw.makerA.call('record_founder_funding', [`fund-${uid()}`, pw.book, '1', 'x']), 'VR422', /bank receipt/);
    await assertBookIntegrity(pw.book);
  });

  test('a reversal needs a second person, the exact digest, and consumes the approval once', async () => {
    const pw = await platformWorld();
    const inv = await invoice(pw, '800');
    const p = await propose(pw, inv.invoice_id);
    await rejectsWith(pw.makerA.call('approve_invoice_reversal', [p.proposal_id, p.payload_digest]), 'VR428');
    await rejectsWith(pw.makerA2.call('approve_invoice_reversal', [p.proposal_id, p.payload_digest]), 'VR428',
      /different people/);
    await rejectsWith(pw.checkerB.call('approve_invoice_reversal', [p.proposal_id, 'f'.repeat(64)]), 'VR409', /digest/);
    const ok = await pw.checkerB.call<{ journal_id: string; state: string }>('approve_invoice_reversal', [p.proposal_id, p.payload_digest]);
    assert.equal(ok.state, 'REVERSED');
    await rejectsWith(pw.checkerB.call('approve_invoice_reversal', [p.proposal_id, p.payload_digest]), 'VR409', /already consumed/);
    const j = await row<{ reverses_journal_id: string; journal_kind: string }>(
      'SELECT reverses_journal_id, journal_kind FROM vr.journal WHERE journal_id = $1', [ok.journal_id]);
    assert.deepEqual(j, { reverses_journal_id: inv.journal_id, journal_kind: 'J16' });
    const consumption = await row<{ checker_person_id: string }>('SELECT checker_person_id FROM vr.approval_consumption WHERE proposal_id = $1',
      [p.proposal_id]);
    assert.equal(consumption.checker_person_id, pw.personB);
    assert.deepEqual(await nonZero(pw.book), {});
    await assertBookIntegrity(pw.book);
  });

  test('an approval expires; a paid or changed invoice cannot be reversed by it', async () => {
    const pw = await platformWorld();
    const a = await invoice(pw, '100');
    const pa = await propose(pw, a.invoice_id, 1);
    await sleep(1100);
    await rejectsWith(pw.checkerB.call('approve_invoice_reversal', [pa.proposal_id, pa.payload_digest]), 'VR410');

    const b = await invoice(pw, '200');
    await pw.makerA.call('record_invoice_payment', [`pay-${uid()}`, b.invoice_id, '50', 'bank-1']);
    await rejectsWith(propose(pw, b.invoice_id), 'VR412', /unpaid/);

    const c = await invoice(pw, '300');
    const pc = await propose(pw, c.invoice_id);
    await pw.makerA.call('record_invoice_payment', [`pay-${uid()}`, c.invoice_id, '300', 'bank-2']);
    await rejectsWith(pw.checkerB.call('approve_invoice_reversal', [pc.proposal_id, pc.payload_digest]), 'VR412', /changed/);
    assert.equal((await journals(pw.book, 'J16')).length, 0);
    await assertBookIntegrity(pw.book);
  });

  test('finance logins cannot reach servicing books; corporate commands need the corporate book', async () => {
    const pw = await platformWorld();
    const w = await merchantWorld();
    await rejectsWith(pw.makerA.call('record_founder_funding', [`fund-${uid()}`, w.book, '1', 'bank-1']), 'VR403');
    await rejectsWith(pw.makerA.call('issue_service_invoice', [`inv-${uid()}`, pw.book, w.processorParty, '1']), 'VR422', /merchant party/);
  });
});
