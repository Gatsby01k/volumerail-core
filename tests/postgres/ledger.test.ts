// Ledger: every journal kind posts exactly its contract lines, journals balance, history is
// append-only, protected balances never go negative, recognition keys replay or conflict.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  admin, assertBookIntegrity, balances, beneficiary, collect, collectionFee, commitSettlement, correctedPrefund, debitStatement, dispatch, executed, executedPayout, fee,
  feeStatement, financeFor, journals, lines, merchantWorld, nonZero, notExecuted, observe, payout, payoutFee, platformWorld, prefund,
  proposeCollectionCorrection, proposeCreditNote, proposePaymentReversal, proposeReturn, readJson, releaseEvidence, rejectsWith,
  returnSettlement, row, sha, uid, uuid,
  type Line, type Proposed, type RecordedFee,
} from './harness.ts';

interface JournalContract {
  kinds: Record<string, { book_class: string; lines: [string, string][] }>;
  examples: { deficit: { available_p100: string; external_debit: string; expected_lines: Line[] } };
}
const contract = readJson<JournalContract>('contracts/journals.json');

describe('ledger', () => {
  test('every journal kind J01-J18, R01-R09, R11-R13, R18 and X01-X04 posts exactly its contract lines', async () => {
    const w = await merchantWorld();
    await prefund(w, '100000');                                                     // J01
    await correctedPrefund(w, '1000', '900');                                       // J01 + R01
    const col = await collect(w, '5000');                                           // J02, J03
    const feeObs = await observe(w, { assertion: 'COLLECTION_FEE', amount: '100', movementRef: `cfee-${uid()}`,
                                      relatedMovementRef: col.movementRef });
    await w.recon.call('recognize_collection_fee', [feeObs]);                       // J04
    const p1 = await payout(w, { amount: '1000', feeCap: '50' });                   // J05
    await dispatch(w, p1.instruction_id);                                           // J06
    await executed(w, p1.provider_execution_id, '1000');                            // J07
    await fee(w, p1.provider_execution_id, '30');                                   // J08 + J09
    const p2 = await payout(w, { amount: '500', feeCap: '10' });
    await dispatch(w, p2.instruction_id);
    await notExecuted(w, p2.provider_execution_id);                                 // J10
    const settlement = await commitSettlement(w, '2000');                         // J13
    const bankObs = await observe(w, { source: 'BANK', assertion: 'BANK_CREDIT', amount: '2000', movementRef: `bank-${uid()}` });
    const receipt = await w.recon.call<{ receipt_id: string }>('register_bank_receipt', [bankObs]);
    await w.recon.call('allocate_receipt', [receipt.receipt_id, settlement.obligation_id, '2000', `alloc-${uid()}`]); // J14
    await w.ops.call('apply_freeze', [`freeze-${uid()}`, w.book, '300', 'court order fixture']); // J15
    const p3 = await payout(w, { amount: '700', feeCap: '5' });
    await w.api.call('cancel_order', [p3.order_id]);                                // R05
    const f = await financeFor(w.tenant);
    await returnSettlement(w, f, (await commitSettlement(w, '150')).obligation_id, '150'); // J13, R13
    const back = await proposePaymentReversal(w, f.makerA);                         // J01, J05-J07
    await f.checkerB.call('approve_payment_reversal', [back.proposal_id, back.payload_digest]); // R07
    const lower = await proposeCollectionCorrection(w, f.makerA);                   // J02, J03
    await f.checkerB.call('approve_collection_correction', [lower.proposal_id, lower.payload_digest]); // J02, J03, R02, R03
    const shows = async (of: RecordedFee, amount: string) => {
      const p = await f.makerA.call<Proposed>('propose_fee_correction',
        [await feeStatement(w, of, amount), 'the statement shows another fee', 600]);
      await f.checkerB.call('approve_fee_correction', [p.proposal_id, p.payload_digest]);
    };
    const outgoing = await payoutFee(w, { amount: '100', feeCap: '50', fee: '40' }); // J05-J09
    await shows(outgoing, '30');                                                    // R08, J08, J09
    await shows(outgoing, '45');                                                    // R09, R08, J08
    const taken = await collectionFee(w, col, '30');                                // J04
    await shows(taken, '20');                                                       // R04, J04
    await assertBookIntegrity(w.book);
    const paid = await executedPayout(w, '100');                                    // J05-J07
    // An unknown debit above what is accessible, and its return.
    const all = String((await nonZero(w.book)).P100! + 25n);
    const unknown = { provider_execution_id: uuid(), amount: all, debit: `exec-${uid()}` };
    await executed(w, unknown.provider_execution_id, all, { movementRef: unknown.debit }); // X01
    const found = await proposeReturn(w, f.makerA, unknown);
    await f.checkerB.call('approve_payment_reversal', [found.proposal_id, found.payload_digest]); // X02
    // A fee above what is accessible, and its correction.
    await shows(taken, String((await nonZero(w.book)).P100! + 45n));                // R04, X01
    await shows(taken, '20');                                                       // X03, J04
    // A payment whose debit was another one, and then the ordered one after all, once more than is accessible.
    const debits = async (amount: string) => {
      const p = await f.makerA.call<Proposed>('propose_debit_correction',
        [await debitStatement(w, paid, amount), 'the statement shows another debit', 600]);
      await f.checkerB.call('approve_debit_correction', [p.proposal_id, p.payload_digest]);
    };
    await debits(String((await nonZero(w.book)).P100! + 150n));                     // R06, X01
    await debits('100');                                                            // X04, J07
    // A merchant whose first money is still pending when the processor takes its fee.
    const fresh = await merchantWorld();
    const first = await collect(fresh, '1000', false);                              // J02
    await collectionFee(fresh, first, '30');                                        // J18
    await fresh.recon.call('release_collection', [await releaseEvidence(fresh, first.movementRef, '1000')]); // R18, J03, J04

    const pw = await platformWorld();
    await pw.makerA.call('record_founder_funding', [`fund-${uid()}`, pw.book, '900000', 'bank-receipt-001']); // J17
    const inv = await pw.makerA.call<{ invoice_id: string }>('issue_service_invoice',
      [`inv-${uid()}`, pw.book, pw.merchantParty, '1200']);                         // J11
    await pw.makerA.call('record_invoice_payment', [`pay-${uid()}`, inv.invoice_id, '1200', 'bank-receipt-002']); // J12
    const inv2 = await pw.makerA.call<{ invoice_id: string }>('issue_service_invoice',
      [`inv-${uid()}`, pw.book, pw.merchantParty, '800']);
    const prop = await pw.makerA.call<{ proposal_id: string; payload_digest: string }>('propose_invoice_reversal',
      [inv2.invoice_id, 'issued in error', 'ticket-123', 600]);
    await pw.checkerB.call('approve_invoice_reversal', [prop.proposal_id, prop.payload_digest]); // J16
    const credit = await proposeCreditNote(pw);                                     // J11, J12
    await pw.checkerB.call('approve_credit_note', [credit.proposal_id, credit.payload_digest]); // R11
    await pw.makerA.call('record_credit_refund', [`refund-${uid()}`, credit.invoice_id, '50', 'bank-debit-001']); // R12

    const posted = [...await journals(w.book), ...await journals(fresh.book), ...await journals(pw.book)];
    const seen = new Set(posted.map((j) => j.journal_kind));
    assert.deepEqual([...seen].sort(), Object.keys(contract.kinds).sort(), 'every journal kind was exercised');

    for (const j of posted) {
      const allowed = contract.kinds[j.journal_kind]!.lines.map(([s, c]) => `${s}:${c}`);
      const got = (await lines(j.journal_id)).map(([s, c]) => `${s}:${c}`);
      for (const l of got) assert.ok(allowed.includes(l), `${j.journal_kind} may not post ${l}`);
      assert.deepEqual([...got].sort(), [...allowed].sort(), `${j.journal_kind} posts exactly its lines`);
    }
    await assertBookIntegrity(w.book);
    await assertBookIntegrity(pw.book);
  });

  test('deficit example: Dr X900 70 / Cr P100 30 / Cr X901 40, merchant claim kept, perimeter frozen', async () => {
    const w = await merchantWorld();
    const ex = contract.examples.deficit;
    await prefund(w, ex.available_p100);
    const r = await executed(w, uuid(), ex.external_debit);
    assert.equal(r.outcome, 'UNKNOWN_IDENTITY_DEBIT');
    assert.deepEqual(await lines(r.journal_id as string), ex.expected_lines);
    const b = await balances(w.book);
    assert.equal(b.P100, 0n);
    assert.equal(b.M200, 30n, 'the merchant entitlement is not reduced by an unexplained debit');
    assert.equal(b.X900, 70n);
    assert.equal(b.X901, 40n);
    const book = await row<{ restriction_state: string }>('SELECT restriction_state FROM vr.book WHERE book_id = $1', [w.book]);
    assert.equal(book.restriction_state, 'FROZEN');
    const incidents = await admin.query('SELECT kind FROM vr.financial_incident WHERE book_id = $1', [w.book]);
    assert.deepEqual(incidents.rows, [{ kind: 'UNKNOWN_IDENTITY_DEBIT' }]);
    await rejectsWith(payout(w, { amount: '1' }), 'VR423', /frozen/);
    await assertBookIntegrity(w.book);
  });

  test('history is append-only and lifecycle rows are guarded, even against a superuser', async () => {
    const w = await merchantWorld();
    const j = await prefund(w, '1000');
    const p = await payout(w, { amount: '100', feeCap: '5' });
    const attempts: [string, string][] = [
      [`UPDATE vr.journal SET evidence_ref = 'edited' WHERE journal_id = '${j}'`, 'VR500'],
      [`DELETE FROM vr.journal WHERE journal_id = '${j}'`, 'VR500'],
      [`UPDATE vr.entry SET amount = amount + 1 WHERE journal_id = '${j}'`, 'VR500'],
      [`DELETE FROM vr.entry WHERE journal_id = '${j}'`, 'VR500'],
      ['TRUNCATE vr.entry CASCADE', 'VR500'],
      // Deliveries reference the outbox (0019), so a plain TRUNCATE stops at the foreign key before the trigger runs.
      ['TRUNCATE vr.outbox', '0A000'],
      ['TRUNCATE vr.outbox CASCADE', 'VR500'],
      [`UPDATE vr.outbox SET payload = '{}' WHERE tenant_id = '${w.tenant}'`, 'VR500'],
      [`UPDATE vr.execution_instruction SET payload = '{}' WHERE instruction_id = '${p.instruction_id}'`, 'VR500'],
      [`UPDATE vr.execution_instruction SET provider_execution_id = gen_random_uuid() WHERE instruction_id = '${p.instruction_id}'`, 'VR500'],
      [`UPDATE vr.payment_order SET amount = 1 WHERE order_id = '${p.order_id}'`, 'VR500'],
      [`UPDATE vr.payment_order SET state = 'EXECUTED' WHERE order_id = '${p.order_id}'`, 'VR412'],
      [`UPDATE vr.reservation SET principal_state = 'CONSUMED' WHERE order_id = '${p.order_id}'`, 'VR412'],
      [`DELETE FROM vr.payment_order WHERE order_id = '${p.order_id}'`, 'VR500'],
      [`UPDATE vr.account_balance b SET balance = balance + 1 FROM vr.account a
         WHERE a.account_id = b.account_id AND a.book_id = '${w.book}' AND a.chart_code = 'P100'`, 'VR500'],
      [`UPDATE vr.account_balance b SET debit_total = debit_total - 1, balance = balance - 1 FROM vr.account a
         WHERE a.account_id = b.account_id AND a.book_id = '${w.book}' AND a.chart_code = 'P100'`, 'VR500'],
      [`UPDATE vr.book SET restriction_state = 'CLOSED' WHERE book_id = '${w.book}'`, 'VR412'],
      [`UPDATE vr.chart SET enabled = true WHERE chart_code = 'C120'`, 'VR500'],
      [`UPDATE vr.journal_kind_line SET chart_code = 'C100' WHERE journal_kind = 'J01' AND side = 'D'`, 'VR500'],
      [`UPDATE vr.authority_epoch SET current_epoch = current_epoch - 1`, 'VR500'],
      [`DELETE FROM vr.login_binding`, 'VR500'],
    ];
    // Freeze first. From FROZEN the only transition is back to OPEN, which approve_unfreeze makes on
    // two people's approval (0013); any other state is refused as a transition.
    await admin.query(`SELECT vr.freeze_book($1, 'fixture')`, [w.book]);
    for (const [sql, code] of attempts) {
      await rejectsWith(admin.query(sql), code);
    }
    await assertBookIntegrity(w.book);
  });

  test('an unbalanced journal cannot commit', async () => {
    const w = await merchantWorld();
    const account = await row<{ account_id: string }>(
      `SELECT account_id FROM vr.account WHERE book_id = $1 AND chart_code = 'P100'`, [w.book]);
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      const j = await client.query<{ journal_id: string }>(
        `INSERT INTO vr.journal (tenant_id, book_id, journal_kind, recognition_key, payload_hash, occurred_at)
         VALUES ($1, $2, 'J01', $3, $4, now()) RETURNING journal_id`, [w.tenant, w.book, `forged-${uid()}`, sha('x')]);
      await client.query(`INSERT INTO vr.entry (journal_id, line_no, tenant_id, book_id, account_id, side, amount)
                          VALUES ($1, 1, $2, $3, $4, 'D', 100)`, [j.rows[0]!.journal_id, w.tenant, w.book, account.account_id]);
      await rejectsWith(client.query('COMMIT'), 'VR500', /does not balance/);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
    assert.deepEqual(await journals(w.book), []);
  });

  test('posting enforces kind policy, book class, floors and recognition keys', async () => {
    const w = await merchantWorld();
    const pw = await platformWorld();
    await prefund(w, '500');
    const post = (book: string, tenant: string, kind: string, key: string, l: [string, string, number][]) =>
      admin.query<{ id: string }>('SELECT vr.post_journal($1, $2, $3, $4, $5, $6, $7::numeric[]) AS id',
        [tenant, book, kind, key, l.map((x) => x[1]), l.map((x) => x[0]), l.map((x) => x[2])]);

    await rejectsWith(post(pw.book, pw.tenant, 'J01', `k-${uid()}`, [['D', 'P100', 1], ['C', 'M200', 1]]), 'VR500', /CORPORATE book/);
    await rejectsWith(post(w.book, w.tenant, 'J01', `k-${uid()}`, [['D', 'P110', 1], ['C', 'M200', 1]]), 'VR500', /may not debit P110/);
    await rejectsWith(post(w.book, w.tenant, 'J01', `k-${uid()}`, [['D', 'P100', 2], ['C', 'M200', 1]]), 'VR500', /does not balance/);
    await rejectsWith(post(w.book, w.tenant, 'J04', `k-${uid()}`, [['D', 'M200', 501], ['C', 'P100', 501]]), 'VR402', /insufficient/);
    await rejectsWith(post(w.book, pw.tenant, 'J01', `k-${uid()}`, [['D', 'P100', 1], ['C', 'M200', 1]]), 'VR403');

    const key = `k-${uid()}`;
    const a = await post(w.book, w.tenant, 'J04', key, [['D', 'M200', 10], ['C', 'P100', 10]]);
    const b = await post(w.book, w.tenant, 'J04', key, [['D', 'M200', 10], ['C', 'P100', 10]]);
    assert.equal(a.rows[0]!.id, b.rows[0]!.id, 'same recognition key and payload returns the original journal');
    await rejectsWith(post(w.book, w.tenant, 'J04', key, [['D', 'M200', 11], ['C', 'P100', 11]]), 'VR409');
    assert.equal((await balances(w.book)).P100, 490n, 'the replay posted nothing');
    await assertBookIntegrity(w.book);
  });

  test('amounts are canonical strings of integer minor units', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const ben = await beneficiary(w);
    for (const bad of ['10.5', '-1', '1e3', '01', ' 1', '', '0', '1_000', '١٢', '123456789012345678901234567890123456789']) {
      await rejectsWith(payout(w, { amount: bad, beneficiary: ben }), 'VR422');
    }
    await rejectsWith(payout(w, { amount: '10', feeCap: '0.5', beneficiary: ben }), 'VR422');
    await rejectsWith(observe(w, { assertion: 'PREFUND_RECEIPT', amount: '12.00', movementRef: `m-${uid()}` }), 'VR422');
    assert.equal((await balances(w.book)).P100, 1000n);
  });
});
