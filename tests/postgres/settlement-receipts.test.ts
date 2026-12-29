// Receipts of settlements in a recovery (0032). A settlement committed after the backup is lost with the primary: the
// restored ledger holds its batch as approved and its money as available. Its receipt rebuilds it under the original
// obligations and recognition keys, so the money is not spent again and the bank's evidence finds what it discharges.
//   - A batch the backup does not hold as approved, or a receipt that contradicts it, fails closed, as for a payment. Two
//     people reconstruct such a batch (0036): batch-reconstruction.test.ts.
//   - A receipt the restored book cannot pay for yet is counted and freezes the book until it is presented again.
//   - While the inventory is open finance does not cancel a restored batch: it may have settled.
//   - If nobody declares the recovery, operations can commit the restored batch once more. That is the same settlement (0076).
//
// Receipts are controlled test inputs that stand in for the independent store, as in recovery.test.ts.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type pg from 'pg';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  adminFor, approveBatch, approveDestination, approveResume, approveUnfreeze, assertBookIntegrity, behindTheTriggers,
  bound, commitBatch, copyDatabase, dispatch, dispatchReceipt, dropDatabase, financeFor, merchantWorld, nonZero,
  observe, payout, person, prefund, proposeBatch, proposeResume, proposeUnfreeze, provisioner, rejectsWith, row, scalar,
  settlementReceipt, sha, sleep, uid, uuid, waitsForLock, worldIn, type BatchProposal, type FinancePair,
  type MerchantWorld, type SettlementReceipt,
} from './harness.ts';

interface Presented {
  outcome: string; receipt_id: string; batch_id: string; total: string; missing_funds: string | null;
  book_frozen: boolean; replayed: boolean;
}
interface Recovery { recovery_id: string; recovery_epoch: number }

const present = (w: MerchantWorld, r: SettlementReceipt) =>
  w.recon.call<Presented>('reconstruct_settlement', r);
const commit = (w: MerchantWorld, p: BatchProposal) => commitBatch(w.ops, p.proposal_id, p.payload_digest);
const cancel = (k: Kernel, p: BatchProposal) =>
  k.call('cancel_settlement_batch', [p.proposal_id, p.payload_digest, 'approved before the recovery']);
const beginRecovery = (k: Kernel) => k.call<Recovery>('prov_begin_recovery', ['primary lost; restored from the last backup']);
const completeInventory = (k: Kernel, r: Recovery, listed: number) =>
  k.call<{ outcomes: Record<string, number> }>('prov_complete_recovery_inventory', [r.recovery_id, listed]);

/** A batch that finance person A proposed and person B approved. */
async function approved(w: MerchantWorld, f: FinancePair, destination: string, amounts: string[],
                        ttlSeconds?: number): Promise<BatchProposal> {
  const p = await proposeBatch(f.makerA, w.book, destination, amounts, { ttlSeconds });
  await approveBatch(f.checkerB, p);
  return p;
}

/** A settlement as the ledger identifies it: its batch, its obligations, and every journal about them. */
async function settlement(db: pg.Pool, batchId: string) {
  return {
    batch: await row(`SELECT state, total::text, discharged_total::text, committed_at IS NOT NULL AS committed
                        FROM vr.settlement_batch WHERE batch_id = $1`, [batchId], db),
    obligations: (await db.query(
      `SELECT to_jsonb(o) - '{source_journal_id,created_at,updated_at}'::text[] AS o FROM vr.obligation o
        WHERE o.settlement_batch_id = $1 ORDER BY o.batch_line`, [batchId])).rows.map((r) => r.o as unknown),
    journals: (await db.query(
      `SELECT j.journal_kind || ' ' || j.recognition_key || ' ' || j.payload_hash AS j
         FROM vr.journal j JOIN vr.obligation o ON o.obligation_id = j.reference_id
        WHERE o.settlement_batch_id = $1 ORDER BY j.recognition_key`, [batchId])).rows.map((r) => r.j as string),
  };
}
const batchState = (db: pg.Pool, p: BatchProposal) =>
  scalar('SELECT state FROM vr.settlement_batch WHERE batch_id = $1', [p.proposal_id], db);
const restriction = (db: pg.Pool, book: string) =>
  row('SELECT restriction_state AS state, restriction_reason AS reason FROM vr.book WHERE book_id = $1', [book], db);
const incidents = async (db: pg.Pool, book: string) => (await db.query(
  'SELECT kind, amount::text FROM vr.financial_incident WHERE book_id = $1 ORDER BY created_at', [book])).rows;

describe('receipts of settlements in a recovery', () => {
  test('a settlement committed after the backup is rebuilt from its receipt under its original identities, and the bank '
     + 'evidence discharges it as it had; one approved after the backup fails closed; the inventory counts the receipts '
     + 'of payments and settlements together', async () => {
    // --- The primary: before the backup one merchant's batch is approved, the other's is only proposed -------------
    const primary = await copyDatabase('vr_primary');
    const [m1, m2] = [await merchantWorld({ database: primary }), await merchantWorld({ database: primary })];
    const [f1, f2] = [await financeFor(m1.tenant, primary), await financeFor(m2.tenant, primary)];
    await prefund(m1, '10000');
    await prefund(m2, '5000');
    const [d1, d2] = [await approveDestination(m1, f1), await approveDestination(m2, f2)];
    const a = await approved(m1, f1, d1.destination_id, ['600', '400']);
    const c = await proposeBatch(f2.makerA, m2.book, d2.destination_id, ['500']);
    const sent = await payout(m1, { amount: '1500', feeCap: '20' });
    const backup = await copyDatabase('vr_backup', primary);

    // After the backup the payout and both settlements go out, each with its receipt in the store, and the bank
    // confirms A's first line. Then the primary is lost.
    const receiptOfPayout = await dispatchReceipt(adminFor(primary), sent.instruction_id);
    await dispatch(m1, sent.instruction_id, 'ACKNOWLEDGED');
    await commit(m1, a);
    await approveBatch(f2.checkerB, c);
    await commit(m2, c);
    const [receiptA, receiptC] = [await settlementReceipt(adminFor(primary), a.proposal_id),
                                  await settlementReceipt(adminFor(primary), c.proposal_id)];
    const [bankCredit, allocation] = [`bank-${uid()}`, `alloc-${uid()}`];
    const registerCredit = async (w: MerchantWorld) => {
      const o = await observe(w, { source: 'BANK', assertion: 'BANK_CREDIT', amount: '600', movementRef: bankCredit });
      return (await w.recon.call<{ receipt_id: string }>('register_bank_receipt', [o])).receipt_id;
    };
    const allocate = (w: MerchantWorld, credit: string) =>
      w.recon.call('allocate_receipt', [credit, receiptA.p_obligation_ids[0], '600', allocation]);
    await allocate(m1, await registerCredit(m1));
    const lost = await settlement(adminFor(primary), a.proposal_id);
    assert.deepEqual([lost.batch.state, lost.obligations.length, lost.journals.length], ['PARTIAL', 2, 3]);
    await dropDatabase(primary);

    // --- Restore: the batch is approved again and its money available again ------------------------------------------
    const db = adminFor(backup);
    const [r1, r2] = [await worldIn(m1, backup), await worldIn(m2, backup)];
    const [g1, g2] = [await financeFor(m1.tenant, backup), await financeFor(m2.tenant, backup)];
    const prov = await provisioner(backup);
    const recovery = await beginRecovery(prov);
    assert.equal(await batchState(db, a), 'APPROVED');
    assert.deepEqual(await nonZero(m1.book, db), { P100: 8480n, P120: 1520n, M200: 8480n, M220: 1520n });
    // It may have settled, so no one takes it back now. The bank's credit is registered, but has nothing to discharge.
    await rejectsWith(cancel(g1.checkerB, a), 'VR423', /restored from a backup and may have been committed after it/);
    const credit = await registerCredit(r1);
    await rejectsWith(allocate(r1, credit), 'VR403', /obligation is not in the same book as the receipt/);

    // --- A's receipt: the settlement is rebuilt, once, as the lost primary had recorded it ---------------------------
    const out = await present(r1, receiptA);
    assert.deepEqual([out.outcome, out.batch_id, out.total, out.missing_funds, out.book_frozen, out.replayed],
      ['RECONSTRUCTED', a.proposal_id, '1000', null, false, false]);
    const settledOnce = { P100: 7480n, P120: 1520n, P140: 1000n, M200: 7480n, M220: 1520n, M240: 1000n };
    assert.deepEqual(await nonZero(m1.book, db), settledOnce);
    const again = await present(r1, receiptA);
    assert.deepEqual([again.outcome, again.receipt_id, again.replayed], ['RECONSTRUCTED', out.receipt_id, true]);
    // One reference names one receipt, also across the two kinds.
    await rejectsWith(present(r1, { ...receiptA, p_amounts: ['600', '401'] }), 'VR409', /different content/);
    await r1.recon.call('reconstruct_dispatch', receiptOfPayout);
    await rejectsWith(present(r1, { ...receiptA, p_receipt_ref: receiptOfPayout.p_receipt_ref }), 'VR409', /different content/);
    await rejectsWith(r1.recon.call('reconstruct_dispatch', { ...receiptOfPayout, p_receipt_ref: receiptA.p_receipt_ref }),
      'VR409', /different content/);
    // The bank evidence now finds its obligation, and the settlement equals the lost one: the same obligations and
    // amounts, the same recognition keys, the same payloads.
    await allocate(r1, credit);
    assert.deepEqual(await settlement(db, a.proposal_id), lost);
    assert.deepEqual((await db.query(
      `SELECT event_type, payload ->> 'reconstructed_from' AS receipt, payload ->> 'recovery_id' AS recovery
         FROM vr.outbox WHERE payload ->> 'batch_id' = $1 AND event_type LIKE '%.committed' ORDER BY outbox_id`,
      [a.proposal_id])).rows.map((e) => [e.event_type, e.receipt, e.recovery]),
      ['settlement.committed', 'settlement.committed', 'settlement_batch.committed']
        .map((type) => [type, receiptA.p_receipt_ref, recovery.recovery_id]));

    // --- C's receipt: the backup holds only its proposal, so nothing is rebuilt and the perimeter freezes -------------
    await rejectsWith(completeInventory(prov, recovery, 3), 'VR412', /listed 3 receipts for the gap and 2 were presented/);
    const missing = await present(r2, receiptC);
    assert.deepEqual([missing.outcome, missing.total, missing.book_frozen], ['MISSING_IDENTITY', '500', true]);
    assert.deepEqual(await restriction(db, m2.book), { state: 'FROZEN', reason: 'RECOVERY_MISSING_IDENTITY' });
    assert.deepEqual(await incidents(db, m2.book), [{ kind: 'RECOVERY_MISSING_IDENTITY', amount: '500' }]);
    assert.deepEqual(await nonZero(m2.book, db), { P100: 5000n, M200: 5000n });

    // --- The inventory counts all three, and the tenants resume one by one --------------------------------------------
    await rejectsWith(completeInventory(prov, recovery, 2), 'VR412', /listed 2 receipts for the gap and 3 were presented/);
    assert.deepEqual((await completeInventory(prov, recovery, 3)).outcomes, { RECONSTRUCTED: 2, MISSING_IDENTITY: 1 });
    await approveResume(g1.checkerB, await proposeResume(r1));
    await approveResume(g2.checkerB, await proposeResume(r2));
    // A is settled: operations do not commit it again, and finance does not take it back.
    await rejectsWith(commit(r1, a), 'VR409', /already committed/);
    await rejectsWith(cancel(g1.checkerB, a), 'VR409', /already committed/);
    // The first merchant settles what is left, and not what the primary had settled.
    const over = await approved(r1, g1, d1.destination_id, ['7481']);
    await rejectsWith(commit(r1, over), 'VR402', /insufficient balance/);
    assert.equal((await commit(r1, await approved(r1, g1, d1.destination_id, ['7480']))).state, 'COMMITTED');
    // The other stays frozen until two people in finance reconstruct the batch (0036, batch-reconstruction.test.ts).
    await rejectsWith(commit(r2, await approved(r2, g2, d2.destination_id, ['500'])), 'VR423', /frozen/);
    await rejectsWith(proposeUnfreeze(r2), 'VR423',
      new RegExp(`settlement batch committed after the backup is missing from the ledger \\(batch ${c.proposal_id} .*`
                 + 'two people in finance reconstruct the batch'));
    await assertBookIntegrity(m1.book, db);
    await assertBookIntegrity(m2.book, db);

    // Whoever writes a receipt, the table keeps each kind whole.
    const written = (ref: string, change: Record<string, unknown>) => db.query(
      `INSERT INTO vr.recovery_receipt
       SELECT (jsonb_populate_record(r, $2::jsonb)).* FROM vr.recovery_receipt r WHERE r.receipt_ref = $1`,
      [ref, JSON.stringify({ receipt_id: uuid(), receipt_ref: `receipt-${uid()}`, ...change })]);
    const journal = await scalar('SELECT journal_id FROM vr.recovery_receipt WHERE receipt_ref = $1',
                                 [receiptOfPayout.p_receipt_ref], db);
    for (const [ref, change] of [
      [receiptA.p_receipt_ref, { settlement_lines: null }], [receiptA.p_receipt_ref, { settlement_lines: [600, 401] }],
      [receiptA.p_receipt_ref, { obligation_ids: [uuid()] }], [receiptA.p_receipt_ref, { batch_id: null }],
      [receiptA.p_receipt_ref, { order_id: uuid() }], [receiptA.p_receipt_ref, { journal_id: journal }],
      [receiptOfPayout.p_receipt_ref, { order_id: null }], [receiptOfPayout.p_receipt_ref, { journal_id: null }],
      [receiptOfPayout.p_receipt_ref, { batch_id: a.proposal_id }],
      [receiptOfPayout.p_receipt_ref, { outcome: 'UNFUNDED', journal_id: null }],
      [receiptOfPayout.p_receipt_ref, { kind: 'SETTLEMENT' }],
    ] as const) {
      await rejectsWith(written(ref, change), '23514', /violates check constraint "recovery_receipt_shape"/);
    }
  });

  test('a receipt the restored book cannot pay for yet is counted and freezes the book: no one cancels its batch or '
     + 'unfreezes the book until the money is back and the same receipt is presented again', async () => {
    // --- The primary: the batch is larger than what is left beside a held payout ------------------------------------
    const primary = await copyDatabase('vr_primary');
    const w = await merchantWorld({ database: primary });
    const f = await financeFor(w.tenant, primary);
    await prefund(w, '1000');
    const d = await approveDestination(w, f);
    const held = await payout(w, { amount: '700', feeCap: '10' });
    const a = await approved(w, f, d.destination_id, ['800', '300']);
    const backup = await copyDatabase('vr_backup', primary);
    // After the backup the merchant cancels the payout and adds money, and the batch settles with both.
    await w.api.call('cancel_order', [held.order_id]);
    await prefund(w, '100');
    await commit(w, a);
    const receipt = await settlementReceipt(adminFor(primary), a.proposal_id);
    const lost = await settlement(adminFor(primary), a.proposal_id);
    await dropDatabase(primary);

    // --- Restore: 290 are available, and the settlement took 1100 -----------------------------------------------------
    const db = adminFor(backup);
    const r = await worldIn(w, backup);
    const g = await financeFor(w.tenant, backup);
    const prov = await provisioner(backup);
    const recovery = await beginRecovery(prov);
    const short = await present(r, receipt);
    assert.deepEqual([short.outcome, short.total, short.missing_funds, short.book_frozen, short.replayed],
      ['UNFUNDED', '1100', '810', true, false]);
    assert.deepEqual(await restriction(db, w.book), { state: 'FROZEN', reason: 'RECOVERY_UNFUNDED' });
    assert.equal(await batchState(db, a), 'APPROVED');
    assert.deepEqual(await nonZero(w.book, db), { P100: 290n, P120: 710n, M200: 290n, M220: 710n });
    // The credit is recognised again from the statement. The hold cannot be freed yet: it may have been sent.
    await prefund(r, '100');
    await rejectsWith(r.api.call('cancel_order', [held.order_id]), 'VR423', /restored from a backup/);
    const still = await present(r, receipt);
    assert.deepEqual([still.outcome, still.missing_funds, still.receipt_id, still.replayed],
      ['UNFUNDED', '710', short.receipt_id, true]);
    await rejectsWith(cancel(g.checkerB, a), 'VR423', /restored from a backup/);

    // --- The receipt counts, so the inventory completes and frees the hold, and nothing else moves --------------------
    assert.deepEqual((await completeInventory(prov, recovery, 1)).outcomes, { UNFUNDED: 1 });
    await approveResume(g.checkerB, await proposeResume(r));
    const missing = new RegExp(`a settlement committed after the backup is not in the ledger yet \\(batch ${a.proposal_id}\\)`);
    await rejectsWith(proposeUnfreeze(r), 'VR423', missing);
    await rejectsWith(cancel(g.checkerB, a), 'VR423', /rebuilt from the receipt, not cancelled/);
    await rejectsWith(payout(r, { amount: '50' }), 'VR423', /frozen/);
    await r.api.call('cancel_order', [held.order_id]);
    await rejectsWith(proposeUnfreeze(r), 'VR423', missing);

    // --- Presented again, the same receipt rebuilds the settlement, and two people unfreeze the book --------------------
    await rejectsWith(present(r, { ...receipt, p_obligation_ids: [uuid(), uuid()] }), 'VR409', /different content/);
    await rejectsWith(present(r, { ...receipt, p_receipt_ref: `receipt-${uid()}` }), 'VR412', /no recovery is open/);
    const rebuilt = await present(r, receipt);
    assert.deepEqual([rebuilt.outcome, rebuilt.receipt_id, rebuilt.missing_funds, rebuilt.book_frozen, rebuilt.replayed],
      ['RECONSTRUCTED', short.receipt_id, null, true, false]);
    assert.deepEqual(await settlement(db, a.proposal_id), lost);
    const last = await present(r, receipt);
    assert.deepEqual([last.outcome, last.receipt_id, last.replayed], ['ALREADY_RECORDED', short.receipt_id, true]);
    assert.deepEqual(await nonZero(w.book, db), { P140: 1100n, M240: 1100n });
    await approveUnfreeze(g.checkerB, await proposeUnfreeze(r));
    assert.deepEqual(await restriction(db, w.book), { state: 'OPEN', reason: null });
    // One receipt and one incident, however often it was presented.
    assert.deepEqual(await incidents(db, w.book), [{ kind: 'RECOVERY_UNFUNDED', amount: '1100' }]);
    assert.equal(await scalar('SELECT count(*)::int FROM vr.recovery_receipt WHERE batch_id = $1', [a.proposal_id], db), 1);
    await assertBookIntegrity(w.book, db);
  });

  test('a settlement that operations commits once more, after a restore that nobody declared, is the same one: the bank '
     + 'evidence finds its lines, and a later recovery finds it recorded', async () => {
    const primary = await copyDatabase('vr_primary');
    const w = await merchantWorld({ database: primary });
    const f = await financeFor(w.tenant, primary);
    await prefund(w, '10000');
    const d = await approveDestination(w, f);
    const a = await approved(w, f, d.destination_id, ['600', '400']);
    const backup = await copyDatabase('vr_backup', primary);
    await commit(w, a);
    const receipt = await settlementReceipt(adminFor(primary), a.proposal_id);
    const lost = await settlement(adminFor(primary), a.proposal_id);
    await dropDatabase(primary);

    // Nobody begins a recovery. The batch is approved, as it was before its commit, and operations commits it.
    const db = adminFor(backup);
    const r = await worldIn(w, backup);
    assert.equal(await batchState(db, a), 'APPROVED');
    await commit(r, a);
    assert.deepEqual(await settlement(db, a.proposal_id), lost);
    const credit = await observe(r, { source: 'BANK', assertion: 'BANK_CREDIT', amount: '600', movementRef: `bank-${uid()}` });
    const { receipt_id } = await r.recon.call<{ receipt_id: string }>('register_bank_receipt', [credit]);
    await r.recon.call('allocate_receipt', [receipt_id, receipt.p_obligation_ids[0], '600', `alloc-${uid()}`]);

    // The restore is noticed later. The receipt says what the books hold already, and nothing stops.
    const prov = await provisioner(backup);
    const recovery = await beginRecovery(prov);
    const found = await present(r, receipt);
    assert.deepEqual([found.outcome, found.total, found.book_frozen], ['ALREADY_RECORDED', '1000', false]);
    assert.deepEqual((await completeInventory(prov, recovery, 1)).outcomes, { ALREADY_RECORDED: 1 });
    assert.deepEqual(await nonZero(w.book, db), { P100: 9000n, P140: 400n, M200: 9000n, M240: 400n });
    await assertBookIntegrity(w.book, db);
  });

  test('a receipt is checked against the backup: one that contradicts it settles nothing and freezes the perimeter, one '
     + 'the backup already holds changes nothing, and receipts are taken only during an open recovery, from '
     + 'reconciliation and for older authority', async () => {
    const restored = await copyDatabase('vr_restored');
    const db = adminFor(restored);
    const prov = await provisioner(restored);
    await prov.call('prov_advance_epoch'); // so that there is an epoch older than the batches'
    const epoch = await scalar('SELECT current_epoch::text FROM vr.authority_epoch', [], db);
    const [w, other] = [await merchantWorld({ database: restored }), await merchantWorld({ database: restored })];
    const [f, g] = [await financeFor(w.tenant, restored), await financeFor(other.tenant, restored)];
    await prefund(w, '10000');
    await prefund(other, '1000');
    const d = await approveDestination(w, f);
    const approve = (amounts: string[], ttlSeconds?: number) => approved(w, f, d.destination_id, amounts, ttlSeconds);
    const open = await approve(['600', '400'], 2); // its approval expires before its receipt is presented
    const [settled, small, large] = [await approve(['300']), await approve(['50']), await approve(['9000'])];
    const [cancelled, edited] = [await approve(['200']), await approve(['250'])];
    await commit(w, settled);
    await cancel(f.checkerB, cancelled);
    await behindTheTriggers(`UPDATE vr.approval_proposal SET evidence_ref = 'another statement' WHERE proposal_id = $1`,
                            [edited.proposal_id], db);
    const theirs = await approved(other, g, (await approveDestination(other, g)).destination_id, ['100']);
    // A second perimeter of the same merchant, with its own book.
    const second = await prov.call<string>('prov_create_perimeter',
      [w.tenant, w.processorParty, `wallet-${uid()}`, w.asset, 'ENFORCEABLE_CLAIM', `funds-answer-${uid()}`]);
    const secondBook = await prov.call<string>('prov_create_servicing_book', [w.tenant, w.recordingEntity, second]);

    /** The receipt the primary stored for a batch the backup holds as approved: its obligations came after the backup. */
    const stored = (of: MerchantWorld, p: BatchProposal): SettlementReceipt => ({
      p_receipt_ref: `receipt-${uid()}`, p_perimeter_id: of.perimeter, p_batch_id: p.proposal_id,
      p_payload_digest: p.payload_digest, p_obligation_ids: p.lines.map(() => uuid()), p_amounts: p.lines,
      p_authorization_epoch: epoch,
    });
    const genuine = stored(w, open);
    const [one, two] = genuine.p_obligation_ids as [string, string];
    const recorded = await settlementReceipt(db, settled.proposal_id);
    /** Another receipt: the genuine one, or the one given, with something else in it. */
    const altered = (change: object, of = genuine) =>
      ({ ...of, p_receipt_ref: `receipt-${uid()}`, ...change }) as SettlementReceipt;

    // --- What is refused outright, and leaves no record -----------------------------------------------------------------
    await rejectsWith(present(w, genuine), 'VR412', /no recovery is open/);
    const recovery = await beginRecovery(prov);
    for (const [change, refusal] of [
      [{ p_authorization_epoch: String(recovery.recovery_epoch) }, /names an older authority epoch/],
      [{ p_authorization_epoch: '0' }, /names its reference/], [{ p_receipt_ref: '' }, /names its reference/],
      [{ p_batch_id: null }, /names its reference/], [{ p_payload_digest: 'f'.repeat(63) }, /names its reference/],
      [{ p_amounts: ['600', '-400'] }, /canonical string/], [{ p_amounts: ['600', '0'] }, /must be positive/],
      [{ p_amounts: [], p_obligation_ids: [] }, /1-100 lines/], [{ p_amounts: null }, /1-100 lines/],
      [{ p_amounts: ['9'.repeat(38), '1'] }, /1-100 lines/], [{ p_obligation_ids: null }, /its own obligation id/],
      [{ p_amounts: ['1000'] }, /its own obligation id/], [{ p_obligation_ids: [one, one] }, /its own obligation id/],
      [{ p_obligation_ids: [one, null] }, /its own obligation id/],
      [{ p_obligation_ids: [one, two, two] }, /its own obligation id/],
    ] as const) {
      await rejectsWith(present(w, altered(change)), 'VR422', refusal);
    }
    await rejectsWith(present(w, altered({ p_perimeter_id: other.perimeter })), 'VR403', /perimeter is not in the caller's scope/);
    for (const k of [w.ops, w.api, w.gateway, w.evidence, f.checkerB]) {
      await rejectsWith(k.call('reconstruct_settlement', genuine), '42501');
    }
    // A batch approved since the recovery began waits for the resume and for operations. No receipt settles it.
    const anew = await approve(['150']);
    await rejectsWith(present(w, { ...stored(w, anew), p_authorization_epoch: String(recovery.recovery_epoch) }), 'VR422',
      /names an older authority epoch/);
    // An id that an obligation of another merchant already has: made up, and refused without saying whose it is.
    await rejectsWith(present(other, { ...stored(other, theirs), p_obligation_ids: recorded.p_obligation_ids }), 'VR409',
      /an obligation id of this receipt is already in use/);
    assert.equal(await scalar('SELECT count(*)::int FROM vr.recovery_receipt', [], db), 0);

    // --- A settlement the backup holds -----------------------------------------------------------------------------------
    const before = await nonZero(w.book, db);
    const known = await present(w, recorded);
    assert.deepEqual([known.outcome, known.book_frozen, known.replayed], ['ALREADY_RECORDED', false, false]);

    // --- Contradictions: each is recorded as one, and nothing moves ------------------------------------------------------
    const contradictions: [what: string, receipt: SettlementReceipt][] = [
      ['another digest', altered({ p_payload_digest: sha('another batch') })],
      ['other amounts', altered({ p_amounts: ['601', '399'] })],
      ['the lines in another order', altered({ p_amounts: ['400', '600'] })],
      ['a line fewer', altered({ p_amounts: ['600'], p_obligation_ids: [one] })],
      ['an older epoch', altered({ p_authorization_epoch: String(Number(epoch) - 1) })],
      ['another perimeter of the merchant', altered({ p_perimeter_id: second })],
      ['an obligation of another batch', altered({ p_obligation_ids: [one, recorded.p_obligation_ids[0]] })],
      ['a batch approved since the recovery began', stored(w, anew)],
      ['a cancelled batch', stored(w, cancelled)],
      ['a batch whose stored proposal was edited', stored(w, edited)],
      ['other obligations than the recorded ones', altered({ p_obligation_ids: [uuid()] }, recorded)],
      ['an unknown batch with a recorded obligation', altered({ p_batch_id: uuid() }, recorded)],
    ];
    for (const [what, receipt] of contradictions) {
      const c = await present(w, receipt);
      assert.deepEqual([what, c.outcome, c.book_frozen], [what, 'CONFLICT', true]);
    }
    assert.deepEqual(await nonZero(w.book, db), before);
    assert.deepEqual(await Promise.all([open, settled, cancelled, edited, anew].map((p) => batchState(db, p))),
      ['APPROVED', 'COMMITTED', 'CANCELLED', 'APPROVED', 'APPROVED']);
    assert.deepEqual([await restriction(db, w.book), (await incidents(db, w.book)).length],
      [{ state: 'FROZEN', reason: 'RECOVERY_CONFLICT' }, contradictions.length]);
    // Finance still takes back what it approved since the recovery began: that batch is not a restored one.
    await cancel(f.checkerB, anew);
    assert.equal(await batchState(db, anew), 'CANCELLED');
    // The receipt of a batch nobody knows freezes the perimeter it names, and no other.
    assert.equal((await restriction(db, secondBook)).state, 'OPEN');
    const unknown = altered({ p_perimeter_id: second, p_batch_id: uuid(), p_obligation_ids: [uuid(), uuid()] });
    assert.equal((await present(w, unknown)).outcome, 'MISSING_IDENTITY');
    assert.deepEqual(await restriction(db, secondBook), { state: 'FROZEN', reason: 'RECOVERY_MISSING_IDENTITY' });

    // --- The genuine receipt still rebuilds the settlement: it happened, whatever would refuse a new one now -----------
    // The perimeter is frozen, the tenant paused, the approval expired and the destination revoked.
    await w.ops.call('revoke_settlement_destination', [w.book, 'the merchant reported a compromised account']);
    await sleep(2100);
    const rebuilt = await present(w, genuine);
    assert.deepEqual([rebuilt.outcome, rebuilt.book_frozen], ['RECONSTRUCTED', true]);
    assert.equal(await scalar('SELECT committed_at > expires_at FROM vr.settlement_batch WHERE batch_id = $1',
                              [open.proposal_id], db), true);
    assert.deepEqual((await db.query('SELECT settlement_destination_id AS id FROM vr.obligation WHERE settlement_batch_id = $1',
                                     [open.proposal_id])).rows, [{ id: d.destination_id }, { id: d.destination_id }]);
    assert.deepEqual(await nonZero(w.book, db),
      { P100: before.P100! - 1000n, P140: 1300n, M200: before.M200! - 1000n, M240: 1300n });
    // A second receipt of the same settlement changes nothing, and one with other obligations is a contradiction: also
    // while the first one waits for money the book does not have.
    assert.equal((await present(w, altered({}))).outcome, 'ALREADY_RECORDED');
    assert.equal((await present(w, altered({ p_obligation_ids: [uuid(), uuid()] }))).outcome, 'CONFLICT');
    const waiting = stored(w, large);
    for (const [receipt, outcome, missing] of [
      [waiting, 'UNFUNDED', '300'], [altered({}, waiting), 'UNFUNDED', '300'],
      [altered({ p_obligation_ids: [uuid()] }, waiting), 'CONFLICT', null],
      [{ ...stored(w, small), p_obligation_ids: waiting.p_obligation_ids }, 'CONFLICT', null],
    ] as const) {
      const answer = await present(w, receipt);
      assert.deepEqual([answer.outcome, answer.missing_funds], [outcome, missing]);
    }
    // Each login reads the receipts of its own tenant, with what each settlement names.
    const visible = async (k: Kernel) => Number((await k.pool.query(
      `SELECT count(*) AS n FROM vr.recovery_receipt WHERE kind = 'SETTLEMENT' AND batch_id IS NOT NULL
          AND cardinality(obligation_ids) = cardinality(settlement_lines)`)).rows[0].n);
    const all = await scalar<number>('SELECT count(*)::int FROM vr.recovery_receipt', [], db);
    assert.deepEqual(await Promise.all([w.api, w.gateway, w.evidence, w.recon, w.ops, f.checkerB, other.recon].map(visible)),
      [all, all, all, all, all, all, 0]);

    // --- A second recovery lists the receipts again, checks each against the ledger as it is now, and counts its own ----
    await completeInventory(prov, recovery, all);
    const next = await beginRecovery(prov);
    const [listed, waitingStill] = [await present(w, genuine), await present(w, waiting)];
    assert.deepEqual([listed.outcome, listed.replayed, waitingStill.outcome, waitingStill.replayed],
      ['ALREADY_RECORDED', false, 'UNFUNDED', false]);
    assert.deepEqual((await completeInventory(prov, next, 2)).outcomes, { ALREADY_RECORDED: 1, UNFUNDED: 1 });
    // An unfunded receipt whose batch was edited meanwhile is a contradiction when it is presented again.
    const conflicts = async () => (await incidents(db, w.book)).filter((i) => i.kind === 'RECOVERY_CONFLICT').length;
    const found = await conflicts();
    await behindTheTriggers('UPDATE vr.approval_proposal SET settlement_lines = ARRAY[4000, 5000] WHERE proposal_id = $1',
                            [large.proposal_id], db);
    const tampered = await present(w, waiting);
    assert.deepEqual([tampered.outcome, tampered.receipt_id], ['CONFLICT', waitingStill.receipt_id]);
    assert.equal(await conflicts(), found + 1);
    await assertBookIntegrity(w.book, db);
  });

  test('a cancellation of a batch and a recovery declared at the same time cannot miss each other', async () => {
    const database = await copyDatabase('vr_cancelling');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    const f = await financeFor(w.tenant, database);
    await prefund(w, '1000');
    const d = await approveDestination(w, f);
    const [first, second] = [await approved(w, f, d.destination_id, ['100']), await approved(w, f, d.destination_id, ['200'])];
    /** A login whose commands stop just before COMMIT until released. */
    const stopping = async (purpose: 'finance' | 'provisioning') => {
      let reached!: () => void;
      let release!: () => void;
      const atCommit = new Promise<void>((r) => { reached = r; });
      const gate = new Promise<void>((r) => { release = r; });
      const finance = purpose === 'finance';
      const k = await bound(purpose, finance ? w.tenant : null, finance ? await person('finance-c', database) : null,
                            { maxAttempts: 1, beforeCommit: async () => { reached(); await gate; } }, 10, database);
      return { k, atCommit, release };
    };

    // The cancellation is in flight when the recovery is declared: the declaration waits for it, and it stands.
    const slowCancel = await stopping('finance');
    const declaring = await bound('provisioning', null, null, { maxAttempts: 1 }, 10, database);
    let recovery: Promise<Recovery>;
    try {
      const cancelling = cancel(slowCancel.k, first);
      await Promise.race([slowCancel.atCommit, cancelling]);
      recovery = beginRecovery(declaring);
      recovery.catch(() => undefined);
      await waitsForLock(declaring);
      slowCancel.release();
      await cancelling;
    } finally {
      slowCancel.release();
    }
    await completeInventory(declaring, await recovery, 0);
    assert.equal(await batchState(db, first), 'CANCELLED');

    // The recovery is being declared when the batch is cancelled: the cancellation waits for it, sees it and is refused.
    const slowRecovery = await stopping('provisioning');
    try {
      const declaringAgain = beginRecovery(slowRecovery.k);
      await Promise.race([slowRecovery.atCommit, declaringAgain]);
      const cancelling = cancel(f.checkerB, second);
      cancelling.catch(() => undefined);
      await waitsForLock(f.checkerB);
      slowRecovery.release();
      await completeInventory(declaring, await declaringAgain.then(async (r) => {
        await rejectsWith(cancelling, 'VR423', /restored from a backup/);
        return r;
      }), 0);
    } finally {
      slowRecovery.release();
    }
    assert.equal(await batchState(db, second), 'APPROVED');
    // The inventory named no receipt for it, so it never settled, and finance cancels it.
    await cancel(f.checkerB, second);
    assert.equal(await batchState(db, second), 'CANCELLED');
    await assertBookIntegrity(w.book, db);
  });
});
