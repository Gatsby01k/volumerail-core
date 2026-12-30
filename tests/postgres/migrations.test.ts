// Migrations: pinned checksums, idempotent re-runs, drift refusal before any change, serialised
// concurrent runs, the security catalog invariants the last migration enforces, and migrations over
// rows written before them (0030 to 0079).

import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { PURPOSES, purposeGroup } from '../../db/bootstrap.ts';
import { loadMigrations, migrate, MigrationDriftError, MIGRATIONS_DIR } from '../../db/migrate.ts';
import { EvidenceWorker } from '../../modules/execution/evidence.ts';
import { COMMANDS, type Command, type Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, adminFor, approveBatch, approveBatchReconstruction, approveDestination, approveMatch, approveReconstruction, approveResume, approveUnfreeze,
  askAll, askPlayer, assertBookIntegrity, assertGatewayWork, batchFacts, behindTheTriggers, beneficiary, bound, collect, collectedAmount,
  collectionFee, collectionStatement, commitBatch, compareStatement, conn, copyDatabase, creditedTotal, databaseAt, dbTime, debitStatement, dispatch,
  dispatchReceipt, dropDatabase, dropScratch, executed, executedPayout, exportStatement, fee, feeStatement, FIGURES, financeFor, hoursPass,
  IDENTITY_COLUMNS_SQL, integrate, INTEGRATION, integrateHolders, invoiceState, limitsOf, limitsWorld, merchantWorld, nameless, nonZero, notExecuted,
  notificationChannel, observe, openEvidence, orderFacts, orderState, orderStates, payout, PAYOUT_LIMITS, payoutFee, platformWorld, prefund,
  proposeBatch, proposeBatchReconstruction, proposeCollectionCorrection, proposeCorrection, proposeCreditNote, proposeDestination,
  proposeFeeCorrection, proposeLimits, proposeMatch, proposePaymentReversal, proposeReconstruction, proposeResume, proposeReturn, proposeReversal,
  proposeUnfreeze, provisioner, rejectsWith, releaseEvidence, reportReturn, reportSettlementReturn, REQUEST_FIGURES, returnedAmount, returnSettlement,
  reviewOf, row, scalar, SERVICE_SCOPES, settlementReceipt, settleTo, sha, sleep, state, timeOver, uid, uuid, worldIn, type Accepted, type Asked,
  type BookFigures, type BookOfWork, type Collected, type ExportInput, type FeeProposal, type Figures, type GatewayWork, type IntentTold,
  type LateWork, type MerchantWorld, type ObservationInput, type Page, type Proposed, type RecordedFee, type RequestFigures, type StatementLine,
} from './harness.ts';

const migrator = { ...conn, user: 'vr_migrator', password: state.migratorPassword };
const ledger = async () => (await admin.query<{ version: string; name: string; checksum: string }>(
  'SELECT version, name, checksum FROM vr_meta.schema_migrations ORDER BY version')).rows;

/** The payments without the column that 0047 adds: an upgrade past it leaves them as they were. */
const ordersBefore0047 = async (db = admin) => (await db.query<{ o: Record<string, unknown> }>(
  `SELECT to_jsonb(o) - 'reissue_of_order_id' AS o FROM vr.payment_order o ORDER BY created_at`)).rows.map((r) => r.o);

/** The instructions without the columns that 0048, 0066 and 0079 add. */
const instructionsBefore0048 = async (db = admin) => (await db.query<{ i: Record<string, unknown> }>(
  `SELECT to_jsonb(i) - '{integration,integration_version_id,failed_seq,sends_closed_at,may_arrive,handed_out_until}'::text[] AS i
     FROM vr.execution_instruction i ORDER BY instruction_id`)).rows.map((r) => r.i);

/** The rows of a table without the columns that a later migration adds: 0052 to the statements, what they are compared with and the
 *  comparisons, 0062 to the settlements and the cases of what came back, 0066 and 0079 to the payments, 0071 and 0075 to the credits of
 *  payers, 0074 to the requests to players. */
const rowsAsBefore = async (table: string, db = admin) => {
  const later = ['db_seq', 'seen_until', 'open_from', 'failed_seq', ...(({ settlement_batch: ['returned_total'], obligation: ['returned_total'],
    payment_reversal: ['obligation_id'], collection: ['intent_id', 'may_answer'],
    execution_instruction: ['sends_closed_at', 'may_arrive', 'handed_out_until'],
    collection_intent: ['closed_at', 'closed_reason', 'closed_by_login', 'closed_by_person_id'] } as Record<string, string[]>)[table] ?? [])];
  return (await db.query<{ x: Record<string, unknown> }>(
    `SELECT to_jsonb(x) - $1::text[] AS x FROM vr.${table} x ORDER BY 1`, [later])).rows;
};

function copyMigrations(edit?: (dir: string) => void): string {
  const dir = mkdtempSync(join(tmpdir(), 'vr-migrations-'));
  cpSync(MIGRATIONS_DIR, dir, { recursive: true });
  edit?.(dir);
  return dir;
}

describe('migrations', () => {
  // Every upgrade has a database of its own, and all of them together would not find room beside those of other tests.
  afterEach(dropScratch);

  test('every applied migration is recorded with the checksum of the file on disk', async () => {
    const files = loadMigrations();
    assert.deepEqual(await ledger(), files.map((f) => ({ version: f.version, name: f.name, checksum: f.checksum })));
  });

  test('re-running is a no-op, also when two migrators race for the advisory lock', async () => {
    const [a, b] = await Promise.all([migrate(migrator), migrate(migrator)]);
    assert.deepEqual([a.applied, b.applied], [[], []]);
    assert.equal(a.skipped.length, loadMigrations().length);
  });

  test('an edited or missing applied migration stops the run before any change', async () => {
    const before = await ledger();
    const edited = copyMigrations((dir) => {
      const f = join(dir, '0003_payments.sql');
      writeFileSync(f, readFileSync(f, 'utf8') + '\n-- harmless looking edit\n');
    });
    const missing = copyMigrations((dir) => rmSync(join(dir, '0007_security.sql')));
    try {
      await assert.rejects(migrate({ ...migrator, dir: edited }), MigrationDriftError);
      await assert.rejects(migrate({ ...migrator, dir: missing }), MigrationDriftError);
    } finally {
      rmSync(edited, { recursive: true, force: true });
      rmSync(missing, { recursive: true, force: true });
    }
    assert.deepEqual(await ledger(), before);
  });

  test('0030 applies over settlement batches proposed before it: they name no authority epoch and settle nothing, and '
     + 'finance still takes them back', async () => {
    const db = await databaseAt('vr_upgrade', '0029');
    const w = await merchantWorld({ database: db });
    const f = await financeFor(w.tenant, db);
    await prefund(w, '1000');
    const d = await approveDestination(w, f);
    const propose = () => proposeBatch(f.makerA, w.book, d.destination_id, ['600', '400']);
    const [approved, undecided] = [await propose(), await propose()];
    await approveBatch(f.checkerB, approved);

    assert.equal((await migrate({ ...migrator, database: db })).applied[0], '0030_batch_epoch');
    await integrateHolders(db);
    const older = /settlement batch was proposed under authority epoch none; current epoch is 1/;
    await rejectsWith(commitBatch(w.ops, approved.proposal_id, approved.payload_digest), 'VR423', older);
    await rejectsWith(approveBatch(f.checkerB, undecided), 'VR423', older);
    const reason = 'proposed before batches named an epoch';
    await f.checkerB.call('cancel_settlement_batch', [approved.proposal_id, approved.payload_digest, reason]);
    await f.checkerB.call('reject_settlement_batch', [undecided.proposal_id, undecided.payload_digest, reason]);
    assert.deepEqual(await nonZero(w.book, adminFor(db)), { P100: 1000n, M200: 1000n });
    const anew = await propose();
    await approveBatch(f.checkerB, anew);
    assert.equal((await commitBatch(w.ops, anew.proposal_id, anew.payload_digest)).state, 'COMMITTED');
    await assertBookIntegrity(w.book, adminFor(db));
  });

  test('0031 applies over proposals made before it: they name no authority epoch or show less of what a resume opens, '
     + 'so none is approved, and each is proposed anew', async () => {
    const db = await databaseAt('vr_upgrade', '0030');
    const w = await limitsWorld(db);
    const f = await financeFor(w.tenant, db);
    const pw = await platformWorld(db);
    await prefund(w, '1000');
    const propose = async (upgraded: boolean) => [
      [f.checkerB, 'approve_prefund_correction', await proposeCorrection(w, f.makerA)],
      [f.checkerB, 'approve_settlement_destination', await proposeDestination(f.makerA, w.book)],
      [f.checkerB, 'approve_payout_limits',
       await proposeLimits(w.ops, w.book, { ...PAYOUT_LIMITS, payout_velocity_amount: '50000' }, !upgraded)],
      [pw.checkerB, 'approve_invoice_reversal', await proposeReversal(pw)],
    ] as const;
    const before = await propose(false);
    await w.ops.call('pause_tenant', ['maintenance: release cut-over']);
    const resumal = await proposeResume(w);

    assert.equal((await migrate({ ...migrator, database: db })).applied[0], '0031_proposal_epoch');
    await integrateHolders(db);
    for (const [checker, command, p] of before) {
      await rejectsWith(checker.call(command, [p.proposal_id, p.payload_digest]), 'VR423',
        /the proposal was made under authority epoch none; current epoch is 1; propose again/);
      await checker.call('reject_proposal', [p.proposal_id, p.payload_digest, 'proposed before it named an epoch']);
    }
    await rejectsWith(approveResume(f.checkerB, resumal), 'VR412', /exposure changed after the proposal; propose again/);
    await approveResume(f.checkerB, await proposeResume(w));
    for (const [checker, command, p] of await propose(true)) await checker.call(command, [p.proposal_id, p.payload_digest]);
    await assertBookIntegrity(w.book, adminFor(db));
    await assertBookIntegrity(pw.book, adminFor(db));
  });

  test('0032 applies over receipts presented before it: each is a payment\'s, and the same recovery then takes and counts '
     + 'the receipt of a settlement', async () => {
    const db = await databaseAt('vr_upgrade', '0031');
    const w = await merchantWorld({ database: db });
    const f = await financeFor(w.tenant, db);
    await prefund(w, '1000');
    const d = await approveDestination(w, f);
    const sent = await payout(w, { amount: '100', feeCap: '0' });
    const batch = await proposeBatch(f.makerA, w.book, d.destination_id, ['600']);
    await approveBatch(f.checkerB, batch);
    const payment = await dispatchReceipt(adminFor(db), sent.instruction_id);
    const prov = await provisioner(db);
    const recovery = await prov.call<{ recovery_id: string }>('prov_begin_recovery', ['restore drill']);
    assert.equal((await w.recon.call('reconstruct_dispatch', payment)).outcome, 'RECONSTRUCTED');

    assert.equal((await migrate({ ...migrator, database: db })).applied[0], '0032_settlement_receipts');
    await integrateHolders(db);
    assert.deepEqual(await row('SELECT kind, outcome, batch_id FROM vr.recovery_receipt WHERE receipt_ref = $1',
                               [payment.p_receipt_ref], adminFor(db)),
      { kind: 'DISPATCH', outcome: 'RECONSTRUCTED', batch_id: null });
    assert.equal((await w.recon.call('reconstruct_dispatch', payment)).replayed, true);
    const settled = await w.recon.call('reconstruct_settlement', {
      p_receipt_ref: `receipt-${uid()}`, p_perimeter_id: w.perimeter, p_batch_id: batch.proposal_id,
      p_payload_digest: batch.payload_digest, p_obligation_ids: [uuid()], p_amounts: ['600'],
      p_authorization_epoch: payment.p_authorization_epoch,
    });
    assert.equal(settled.outcome, 'RECONSTRUCTED');
    assert.deepEqual((await prov.call('prov_complete_recovery_inventory', [recovery.recovery_id, 2])).outcomes,
      { RECONSTRUCTED: 2 });
    assert.deepEqual(await nonZero(w.book, adminFor(db)),
      { P100: 300n, P130: 100n, P140: 600n, M200: 300n, M230: 100n, M240: 600n });
    await assertBookIntegrity(w.book, adminFor(db));
  });

  test('0033 applies over a recovery declared before it: the notifications of a tenant that has not resumed since wait, '
     + 'and a resume proposed before it shows less, so it is proposed anew', async () => {
    const db = await databaseAt('vr_upgrade', '0032');
    const w = await merchantWorld({ database: db });
    const f = await financeFor(w.tenant, db);
    await notificationChannel(w.tenant, 'orders', ['order.reserved'], { database: db });
    await prefund(w, '1000');
    await payout(w, { amount: '100' });
    const prov = await provisioner(db);
    const recovery = await prov.call<{ recovery_id: string }>('prov_begin_recovery', ['restore drill']);
    await prov.call('prov_complete_recovery_inventory', [recovery.recovery_id, 0]);
    const before = await proposeResume(w);
    const claim = () => w.recon.call<{ delivery_id: string }[]>('claim_notifications', [10, 60]);

    assert.equal((await migrate({ ...migrator, database: db })).applied[0], '0033_resume_shows_access');
    await integrateHolders(db);
    await rejectsWith(claim(), 'VR423', /has not resumed since a recovery/);
    await rejectsWith(approveResume(f.checkerB, before), 'VR412', /exposure changed after the proposal; propose again/);
    // A login bound before it has an id too, which provisioning learns by naming the scopes the login holds.
    const { login_id } = await prov.call<{ login_id: string }>('prov_narrow_login_scopes', [w.api.login, SERVICE_SCOPES]);
    const anew = await proposeResume(w);
    assert.deepEqual(anew.exposure.api_logins.map((l) => [l.login_id, l.scopes]), [[login_id, SERVICE_SCOPES]]);
    await approveResume(f.checkerB, anew);
    assert.equal((await claim()).length, 1);
    await assertBookIntegrity(w.book, adminFor(db));
  });

  test('0034 applies over party roles recorded before it: nobody is named for them, and the next change names its login '
     + 'and is told to the tenant', async () => {
    const db = await databaseAt('vr_upgrade', '0033');
    const w = await merchantWorld({ database: db });
    const prov = await provisioner(db);
    const roles = async () => (await adminFor(db).query<{ version: number; recorded_by: string | null }>(
      'SELECT version, recorded_by FROM vr.party_role WHERE party_id = $1 ORDER BY version', [w.processorParty])).rows;

    assert.equal((await migrate({ ...migrator, database: db })).applied[0], '0034_access_events');
    await integrateHolders(db);
    const channel = await notificationChannel(w.tenant, 'security', ['party_role.revoked'], { database: db });
    await prov.call('prov_revoke_party_role', [w.processorParty, 'FUND_HOLDER', w.asset, 'the licence was suspended']);
    assert.deepEqual(await roles(), [{ version: 1, recorded_by: null }, { version: 2, recorded_by: prov.login }]);
    assert.deepEqual((await w.recon.call<{ channel_id: string }[]>('claim_notifications', [10, 60])).map((c) => c.channel_id),
      [channel.channel_id]);
  });

  test('0035 applies over receipts presented before it: an order that one found missing is reconstructed from it, also one '
     + 'whose debit was booked as an unexplained one before it, since 0078 takes that debit back', async () => {
    const primary = await databaseAt('vr_upgrade', '0034');
    const w = await merchantWorld({ database: primary });
    await prefund(w, '1000');
    const backup = await copyDatabase('vr_backup', primary);
    // After the backup the primary sends two payouts under the kernel of 0034, and is lost.
    const lost = [await payout(w, { amount: '100', feeCap: '2' }), await payout(w, { amount: '200' })];
    const kept = [];
    for (const o of lost) {
      kept.push({ receipt: await dispatchReceipt(adminFor(primary), o.instruction_id),
                  facts: await orderFacts(adminFor(primary), o.order_id) });
      await dispatch(w, o.instruction_id, 'UNKNOWN');
    }
    await dropDatabase(primary);
    // The backup is restored under 0034: both receipts are presented, and the second payout's debit is booked.
    const db = adminFor(backup);
    const r = await worldIn(w, backup);
    const prov = await provisioner(backup);
    await prov.call('prov_begin_recovery', ['restore drill']);
    const found = [];
    for (const { receipt } of kept) found.push(await r.recon.call<{ outcome: string; receipt_id: string }>('reconstruct_dispatch', receipt));
    assert.deepEqual(found.map((x) => x.outcome), ['MISSING_IDENTITY', 'MISSING_IDENTITY']);
    assert.equal((await executed(r, lost[1]!.provider_execution_id, '200')).outcome, 'UNKNOWN_IDENTITY_DEBIT');

    assert.equal((await migrate({ ...migrator, database: backup })).applied[0], '0035_order_reconstruction');
    await integrateHolders(backup); // the debit was reported by a callback, and since 0048 it is asked whether such a report is final
    const f = await financeFor(w.tenant, backup);
    // The payload that the kernel of 0034 sent is the one that 0035 builds from the same facts.
    await approveReconstruction(f.checkerB, await proposeReconstruction(f.makerA, found[0]!.receipt_id, kept[0]!.facts));
    assert.deepEqual(await orderStates(db, lost[0]!.order_id), { order: 'UNKNOWN', instruction: 'UNKNOWN', principal: 'IN_FLIGHT' });
    // The first is in flight, and the second's debit is held as an exception while the merchant's claim survives.
    assert.deepEqual(await nonZero(w.book, db),
      { P100: 698n, P120: 2n, P130: 100n, M200: 898n, M220: 2n, M230: 100n, X900: 200n });
    const second = await approveReconstruction(f.checkerB, await proposeReconstruction(f.makerA, found[1]!.receipt_id, kept[1]!.facts));
    assert.deepEqual(second.taken_back.map((x) => x.amount), ['200']);
    assert.deepEqual(await nonZero(w.book, db), { P100: 698n, P120: 2n, P130: 300n, M200: 698n, M220: 2n, M230: 300n });
    assert.deepEqual([await askAll(r), await openEvidence(r, db)], [['ACTED'], []]);
    assert.deepEqual(await nonZero(w.book, db), { P100: 698n, P120: 2n, P130: 100n, M200: 698n, M220: 2n, M230: 100n });
    await assertBookIntegrity(w.book, db);
  });

  test('0036 applies over receipts presented before it: the batches that they found missing are reconstructed from them, '
     + 'and the batch proposal that the backup holds is decided by nobody else', async () => {
    const primary = await databaseAt('vr_upgrade', '0035');
    const w = await merchantWorld({ database: primary });
    const f = await financeFor(w.tenant, primary);
    await prefund(w, '1000');
    const d = await approveDestination(w, f);
    const held = await proposeBatch(f.makerA, w.book, d.destination_id, ['300']);
    const backup = await copyDatabase('vr_backup', primary);
    // After the backup the primary approves and commits that batch and another under the kernel of 0035, and is lost.
    const lost = await proposeBatch(f.makerA, w.book, d.destination_id, ['200']);
    const kept = [];
    for (const b of [held, lost]) {
      await approveBatch(f.checkerB, b);
      await commitBatch(w.ops, b.proposal_id, b.payload_digest);
      kept.push({ receipt: await settlementReceipt(adminFor(primary), b.proposal_id),
                  facts: await batchFacts(adminFor(primary), b.proposal_id) });
    }
    await dropDatabase(primary);
    // The backup is restored under 0035, and both receipts are presented: it holds neither batch.
    const db = adminFor(backup);
    const r = await worldIn(w, backup);
    const prov = await provisioner(backup);
    await prov.call('prov_begin_recovery', ['restore drill']);
    const found = [];
    for (const { receipt } of kept) {
      found.push(await r.recon.call<{ outcome: string; receipt_id: string }>('reconstruct_settlement', receipt));
    }
    assert.deepEqual(found.map((x) => x.outcome), ['MISSING_IDENTITY', 'MISSING_IDENTITY']);

    assert.equal((await migrate({ ...migrator, database: backup })).applied[0], '0036_batch_reconstruction');
    // The receipt shows that the proposal the backup holds was approved: its checker no longer rejects it.
    const checker = await bound('finance', w.tenant, f.personB, {}, 10, backup);
    await rejectsWith(checker.call('reject_settlement_batch', [held.proposal_id, held.payload_digest, 'not settled']),
      'VR423', /a receipt shows that this batch was approved and committed after the backup/);
    // The digest that the kernel of 0035 approved is the one that 0036 builds from the same facts.
    const g = await financeFor(w.tenant, backup);
    for (const [i, { facts }] of kept.entries()) {
      const p = await proposeBatchReconstruction(g.makerA, found[i]!.receipt_id, facts);
      assert.equal((await approveBatchReconstruction(g.checkerB, p)).state, 'COMMITTED');
    }
    assert.deepEqual(await nonZero(w.book, db), { P100: 500n, P140: 500n, M200: 500n, M240: 500n });
    await assertBookIntegrity(w.book, db);
  });

  test('0037 applies over invoices in every state: each keeps its totals, a reversal proposed before it is approved, and '
     + 'a paid one is credited and repaid', async () => {
    const database = await databaseAt('vr_upgrade', '0036');
    const db = adminFor(database);
    const pw = await platformWorld(database);
    const issue = async (paid?: string) => {
      const inv = await pw.makerA.call<{ invoice_id: string }>('issue_service_invoice',
        [`inv-${uid()}`, pw.book, pw.merchantParty, '500']);
      if (paid) await pw.makerA.call('record_invoice_payment', [`pay-${uid()}`, inv.invoice_id, paid, 'bank-credit-1']);
      return inv.invoice_id;
    };
    const approveReversal = (p: { proposal_id: string; payload_digest: string }) =>
      pw.checkerB.call('approve_invoice_reversal', [p.proposal_id, p.payload_digest]);
    const [issued, partly, paid] = [await issue(), await issue('200'), await issue('500')];
    const reversed = await proposeReversal(pw);
    await approveReversal(reversed);
    const undecided = await proposeReversal(pw);
    const invoices = [issued, partly, paid, reversed.invoice_id];
    const states = async () => Promise.all(invoices.map((id) => invoiceState(id, db)));
    const before = await states();
    assert.deepEqual(before, ['ISSUED', 'PARTIALLY_PAID', 'PAID', 'REVERSED']);

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0037_credit_notes');
    await integrateHolders(database);
    assert.deepEqual(await states(), before);
    assert.deepEqual(await Promise.all(invoices.map((id) => creditedTotal(id, db))), ['0', '0', '0', '0']);
    await approveReversal(undecided);
    for (const [id, state] of [[partly, 'PAID'], [paid, 'PAID']] as const) {
      const p = await pw.makerA.call<{ proposal_id: string; payload_digest: string }>('propose_credit_note',
        [id, '400', 'charged at the wrong rate', 'ticket-1', 600]);
      assert.equal((await pw.checkerB.call('approve_credit_note', [p.proposal_id, p.payload_digest])).state, state);
    }
    await pw.makerA.call('record_credit_refund', [`refund-${uid()}`, paid, '400', 'bank-debit-1']);
    // 200 + 500 was paid; 100 of the first is owed back, and 400 of the second is repaid.
    assert.deepEqual(await nonZero(pw.book, db), { C100: 300n, C110: 500n, C220: 100n, C400: 700n });
    await assertBookIntegrity(pw.book, db);
  });

  test('0038 applies over payments in every state: each stays as it was with nothing returned, a proposal made before it '
     + 'is approved, and the return of a payment executed before it is reported and posted', async () => {
    const database = await databaseAt('vr_upgrade', '0037');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    const f = await financeFor(w.tenant, database);
    const pw = await platformWorld(database);
    await prefund(w, '5000');
    const paid = await executedPayout(w, '1000');
    const next = () => payout(w, { amount: '100' });
    const [held, cancelled, unsent, sent, unknown, failed] = [await next(), await next(), await next(), await next(),
                                                              await next(), await next()];
    await w.api.call('cancel_order', [cancelled.order_id]);
    await dispatch(w, unsent.instruction_id, null);
    for (const p of [sent, failed]) await dispatch(w, p.instruction_id);
    await dispatch(w, unknown.instruction_id, 'UNKNOWN');
    await notExecuted(w, failed.provider_execution_id);
    const correction = await proposeCorrection(w, f.makerA);
    const credit = await proposeCreditNote(pw);
    const orders = [paid, held, cancelled, unsent, sent, unknown, failed].map((p) => p.order_id);
    const states = async () => (await db.query<{ state: string }>(
      'SELECT state FROM vr.payment_order WHERE order_id = ANY ($1) ORDER BY array_position($1, order_id)', [orders]))
      .rows.map((r) => r.state);
    const before = await states();
    assert.deepEqual(before, ['EXECUTED', 'RESERVED', 'CANCELLED', 'DISPATCH_COMMITTED', 'PROCESSING', 'UNKNOWN', 'NOT_EXECUTED']);

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0038_payment_reversals');
    await integrateHolders(database);
    assert.deepEqual(await states(), before);
    assert.deepEqual(await Promise.all(orders.map((id) => returnedAmount(id, db))), orders.map(() => '0'));
    const approve = (k: Kernel, command: Command, p: Proposed) => k.call(command, [p.proposal_id, p.payload_digest]);
    await approve(f.checkerB, 'approve_prefund_correction', correction);
    await approve(pw.checkerB, 'approve_credit_note', credit);
    const whole = await nonZero(w.book, db);
    const r = await reportReturn(w, paid, { source: 'STATEMENT' });
    await approve(f.checkerB, 'approve_payment_reversal', await f.makerA.call<Proposed>('propose_payment_reversal',
      [r.reversal_id, 'the bank returned the payment', 600]));
    assert.equal(await returnedAmount(paid.order_id, db), '1000');
    assert.deepEqual(await nonZero(w.book, db), { ...whole, P100: whole.P100! + 1000n, M200: whole.M200! + 1000n });
    await assertBookIntegrity(w.book, db);
  });

  test('0039 applies over reversal cases in every state: each stays as it was and is the return of a payment, a proposal '
     + 'made before it is approved, and a disputed debit recorded before it comes back', async () => {
    const database = await databaseAt('vr_upgrade', '0038');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    const f = await financeFor(w.tenant, database);
    await prefund(w, '5000');
    // 0038 reports, proposes and posts the return of a payment; the evidence is the same as now.
    const paid = [];
    for (let i = 0; i < 4; i++) paid.push(await executedPayout(w, '100'));
    const [reported, waiting, posted, rejected] = [await reportReturn(w, paid[0]!),
      await reportReturn(w, paid[1]!, { source: 'STATEMENT' }), await reportReturn(w, paid[2]!, { source: 'STATEMENT' }),
      await reportReturn(w, paid[3]!)];
    const propose = (r: { reversal_id: string }) =>
      f.makerA.call<Proposed>('propose_payment_reversal', [r.reversal_id, 'the bank returned the payment', 600]);
    const approve = (p: Proposed) => f.checkerB.call('approve_payment_reversal', [p.proposal_id, p.payload_digest]);
    const open = await propose(waiting);
    await approve(await propose(posted));
    await f.makerA.call('reject_reversal_evidence', [rejected.reversal_id, 'the line is a new deposit']);
    const twice = { ...paid[0]!, debit: `exec-${uid()}` };
    assert.equal((await executed(w, twice.provider_execution_id, '100', { movementRef: twice.debit })).outcome, 'EXTRA_DEBIT');
    await rejectsWith(reportReturn(w, twice, { source: 'STATEMENT' }), 'VR412', /needs a command of its own/);
    const cases = async () => (await db.query<Record<string, unknown>>(
      'SELECT to_jsonb(r) AS c FROM vr.payment_reversal r ORDER BY reported_at')).rows.map((x) => x.c as Record<string, unknown>);
    const before = await cases();
    assert.deepEqual(before.map((c) => c.state), ['REPORTED', 'VALIDATING', 'POSTED', 'REJECTED_EVIDENCE']);

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0039_disputed_returns');
    await integrateHolders(database);
    assert.deepEqual(await cases(), before.map(({ execution_journal_id, ...c }) =>
      ({ ...c, debit_journal_id: execution_journal_id, debit_class: 'EXECUTION', obligation_id: null })));
    await approve(open);
    assert.equal(await returnedAmount(paid[1]!.order_id, db), '100');
    assert.equal((await reportReturn(w, twice, { source: 'STATEMENT' })).debit_class, 'EXCEPTION');
    assert.equal(reported.state, 'REPORTED');
    await assertBookIntegrity(w.book, db);
  });

  test('0040 applies over collections in every state: each stays as it was and is then corrected, and a proposal made '
     + 'before it is approved', async () => {
    const database = await databaseAt('vr_upgrade', '0039');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    const f = await financeFor(w.tenant, database);
    await prefund(w, '5000');
    const [released, waiting, refunded] = [await collect(w, '1000'), await collect(w, '1000', false), await collect(w, '1000')];
    const back = await w.api.call<{ instruction_id: string; provider_execution_id: string }>('accept_refund',
      [`idem-${uid()}`, `refund-${uid()}`, refunded.collectionId, '400', '0']);
    await dispatch(w, back.instruction_id);
    await executed(w, back.provider_execution_id, '400');
    const open = await proposeCorrection(w, f.makerA);
    const returned = await proposePaymentReversal(w, f.makerA);
    const collections = () => rowsAsBefore('collection', db);
    const [before, balancesBefore] = [await collections(), await nonZero(w.book, db)];
    assert.equal(before.length, 3);

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0040_collection_corrections');
    await integrateHolders(database);
    assert.deepEqual([await collections(), await nonZero(w.book, db)], [before, balancesBefore]);
    const approve = (command: Command, p: Proposed) => f.checkerB.call(command, [p.proposal_id, p.payload_digest]);
    await approve('approve_prefund_correction', open);
    await approve('approve_payment_reversal', returned);
    const start = await nonZero(w.book, db);
    for (const c of [released, waiting, refunded]) {
      await approve('approve_collection_correction', await f.makerA.call<Proposed>('propose_collection_correction',
        [c.collectionId, await collectionStatement(w, c, '900'), null, 'the statement shows another amount', 600]));
      assert.equal(await collectedAmount(c.collectionId, db), '900');
    }
    assert.deepEqual(await nonZero(w.book, db), { ...start, P100: start.P100! - 200n, M200: start.M200! - 200n,
                                                  P110: 900n, M210: 900n });
    await assertBookIntegrity(w.book, db);
  });

  test('0041 applies over fees in every state: each stays as it was and is then corrected, and a proposal made before it '
     + 'is approved', async () => {
    const database = await databaseAt('vr_upgrade', '0040');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    const f = await financeFor(w.tenant, database);
    await prefund(w, '5000');
    const within = await payoutFee(w, { amount: '100', feeCap: '50', fee: '40' });
    const above = await payoutFee(w, { amount: '100', feeCap: '50', fee: '80' });
    const c = await collect(w, '1000');
    const taken = await collectionFee(w, c, '30');
    // The perimeter is frozen by the fee above the cap; two people lift it, and a hold and a zero fee end without a debit.
    await approveUnfreeze(f.checkerB, await proposeUnfreeze(w));
    const [cancelled, free] = [await payout(w, { amount: '10', feeCap: '5' }), await payout(w, { amount: '10', feeCap: '5' })];
    await w.api.call('cancel_order', [cancelled.order_id]);
    await dispatch(w, free.instruction_id);
    await executed(w, free.provider_execution_id, '10');
    await fee(w, free.provider_execution_id, '0');
    const small = await collect(w, '10');
    const whole = await collectionFee(w, small, String((await nonZero(w.book, db)).P100! + 7n));
    assert.equal(whole.result.outcome, 'FEE_EXCEPTION');
    const [open, collected] = [await proposeCorrection(w, f.makerA), await proposeCollectionCorrection(w, f.makerA)];
    const fees = async () => (await db.query('SELECT * FROM vr.reservation ORDER BY created_at')).rows;
    const [before, balancesBefore] = [await fees(), await nonZero(w.book, db)];
    assert.equal(before.length, 4);

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0041_fee_corrections');
    await integrateHolders(database);
    assert.deepEqual([await fees(), await nonZero(w.book, db)], [before, balancesBefore]);
    const approve = (command: Command, p: Proposed) => f.checkerB.call(command, [p.proposal_id, p.payload_digest]);
    await approve('approve_prefund_correction', open);
    await approve('approve_collection_correction', collected);
    for (const [recorded, amount] of [[whole, '9'], [taken, '20'], [above, '45'], [within, '35']] as const) {
      await approve('approve_fee_correction', await f.makerA.call<Proposed>('propose_fee_correction',
        [await feeStatement(w, recorded, amount), 'the statement shows another fee', 600]));
    }
    const b = await nonZero(w.book, db);
    assert.deepEqual([b.X900, b.X901, b.P120], [undefined, undefined, undefined], 'nothing is disputed or held any more');
    assert.equal(b.P100, b.M200, 'all that is left is accessible');
    await assertBookIntegrity(w.book, db);
  });

  test('0042 applies over payments and disputed debits in every state: each stays as it was and is then corrected, and a '
     + 'proposal made before it is approved', async () => {
    const database = await databaseAt('vr_upgrade', '0041');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    const f = await financeFor(w.tenant, database);
    await prefund(w, '5000');
    const [paid, twice] = [await executedPayout(w, '100'), await executedPayout(w, '100')];
    const back = await reportReturn(w, twice, { source: 'STATEMENT', amount: '40' });
    const [held, cancelled, wrong] = [await payout(w, { amount: '10' }), await payout(w, { amount: '10' }), await payout(w, { amount: '100' })];
    await w.api.call('cancel_order', [cancelled.order_id]);
    const [open, taken] = [await proposeCorrection(w, f.makerA), await proposeFeeCorrection(w, f.makerA)];
    // A debit of another amount than ordered, a second debit, and one of an execution that the ledger does not hold.
    await dispatch(w, wrong.instruction_id);
    const line = (execution: string) => ({ provider_execution_id: execution, debit: `exec-${uid()}` });
    const [mismatched, second, unknown] = [line(wrong.provider_execution_id), line(paid.provider_execution_id), line(uuid())];
    for (const [d, amount] of [[mismatched, '90'], [second, '30'], [unknown, '70']] as const) {
      await executed(w, d.provider_execution_id, amount, { movementRef: d.debit });
    }
    const facts = async () => ({
      orders: await ordersBefore0047(db),
      instructions: await instructionsBefore0048(db),
      reservations: (await db.query('SELECT * FROM vr.reservation ORDER BY created_at')).rows,
      movements: await rowsAsBefore('external_movement', db),
      balances: await nonZero(w.book, db),
    });
    const before = await facts();

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0042_debit_corrections');
    await integrateHolders(database);
    assert.deepEqual(await facts(), before);
    assert.deepEqual(await rowsAsBefore('movement_in_force', db), before.movements);
    const approve = (command: Command, p: Proposed) => f.checkerB.call(command, [p.proposal_id, p.payload_digest]);
    await approve('approve_prefund_correction', open);
    await approve('approve_fee_correction', taken);
    const propose = async (d: { provider_execution_id: string; debit: string }, amount: string) =>
      f.makerA.call<Proposed>('propose_debit_correction', [await debitStatement(w, d, amount), 'the statement shows another debit', 600]);
    await rejectsWith(propose(twice, '90'), 'VR412', /this debit came back/);
    assert.ok(back.reversal_id);
    for (const [d, amount] of [[mismatched, '100'], [second, '20'], [unknown, '60'], [paid, '95']] as const) {
      await approve('approve_debit_correction', await propose(d, amount));
    }
    assert.deepEqual([await orderState(wrong.order_id, db), await orderState(paid.order_id, db), await orderState(held.order_id, db)],
      ['EXECUTED', 'UNKNOWN', 'RESERVED']);
    assert.equal((await nonZero(w.book, db)).X900, 175n);
    await assertBookIntegrity(w.book, db);
  });

  test('0043 applies over movements recorded before it: a statement is compared with them, and a freeze proposed to be lifted '
     + 'before it is proposed anew', async () => {
    const database = await databaseAt('vr_upgrade', '0042');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    const f = await financeFor(w.tenant, database);
    await prefund(w, '1000');
    const paid = await executedPayout(w, '100');
    const taken = await collect(w, '300');
    const disputed = `exec-${uid()}`;
    await executed(w, uuid(), '50', { movementRef: disputed });
    const lift = await proposeUnfreeze(w);

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0043_statement_reconciliation');
    await integrateHolders(database);
    await rejectsWith(approveUnfreeze(f.checkerB, lift), 'VR412', /exposure changed after the proposal; propose again/);
    const funds = await scalar<string>(
      `SELECT movement_ref FROM vr.external_movement WHERE classification = 'PREFUND' AND tenant_id = $1`, [w.tenant], db);
    const lines: StatementLine[] = [
      { movement_ref: funds, event_type: 'PREFUND_RECEIPT', direction: 'CREDIT', amount: '1000' },
      { movement_ref: paid.debit, event_type: 'EXECUTED', direction: 'DEBIT', amount: '100', related_ref: paid.provider_execution_id },
      { movement_ref: taken.movementRef, event_type: 'COLLECTION_CREDIT', direction: 'CREDIT', amount: '300' },
      { movement_ref: disputed, event_type: 'EXECUTED', direction: 'DEBIT', amount: '50' },
    ];
    const whole = await exportStatement(w, lines, { db });
    assert.equal((await compareStatement(w, whole)).state, 'MATCHED');
    await approveUnfreeze(f.checkerB, await proposeUnfreeze(w));
    const lacking = await compareStatement(w, await exportStatement(w, lines.slice(0, 3), { to: whole.to, db }));
    assert.deepEqual([lacking.state, lacking.breaks, lacking.froze], ['BREAKS', 1, true]);
    await assertBookIntegrity(w.book, db);
  });

  test('0044 applies over books with old statements: they get the default limits, so an account that nobody showed for longer '
     + 'stops until its next statement, and what was proposed before is proposed anew', async () => {
    const database = await databaseAt('vr_upgrade', '0043');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    const f = await financeFor(w.tenant, database);
    const day = 86_400_000;
    const [old, recent] = [new Date(Date.now() - 5 * day).toISOString(), new Date(Date.now() - day).toISOString()];
    await prefund(w, '1000');
    const movement_ref = await scalar<string>('SELECT movement_ref FROM vr.external_movement WHERE tenant_id = $1', [w.tenant], db);
    const show = async (lines: StatementLine[], o: ExportInput) =>
      (await compareStatement(w, await exportStatement(w, lines, { collectedAt: await dbTime(db), db, ...o }))).state;
    assert.equal(await show([{ movement_ref, event_type: 'PREFUND_RECEIPT', direction: 'CREDIT', amount: '1000' }], { to: old }), 'MATCHED');
    const held = await payout(w, { amount: '10' });
    const { limits: seven } = await limitsOf(w.book, db);
    const raise = await proposeLimits(w.ops, w.book, { ...seven, payout_velocity_seconds: 60 }, true);
    await w.ops.call('pause_tenant', ['maintenance: release cut-over']);
    const resumal = await proposeResume(w);

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0044_late_statements');
    await integrateHolders(database);
    const { limits } = await limitsOf(w.book, db);
    assert.deepEqual(limits, { ...seven, statement_alert_seconds: 172_800, statement_stop_seconds: 345_600 });
    await rejectsWith(approveResume(f.checkerB, resumal), 'VR412', /exposure changed after the proposal; propose again/);
    await approveResume(f.checkerB, await proposeResume(w));
    await rejectsWith(f.checkerB.call('approve_payout_limits', [raise.proposal_id, raise.payload_digest]), 'VR412',
      /does not name every payout limit the book has; propose again/);
    await rejectsWith(w.gateway.call('commit_dispatch', [held.instruction_id]), 'VR423', /wait for a complete statement/);
    assert.equal(await show([], { from: old, to: recent, opening: '1000' }), 'MATCHED');
    await w.gateway.call('commit_dispatch', [held.instruction_id]);
    const anew = await proposeLimits(w.ops, w.book, { ...limits, payout_velocity_seconds: 60 });
    await f.checkerB.call('approve_payout_limits', [anew.proposal_id, anew.payload_digest]);
    await assertBookIntegrity(w.book, db);
  });

  test('0045 applies over payments, holds, batches and channels that wait already: each stays as it was, and the next check '
     + 'announces it since it began to wait', async () => {
    const database = await databaseAt('vr_upgrade', '0044');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    const f = await financeFor(w.tenant, database);
    await notificationChannel(w.tenant, 'payouts', ['order.reserved'], { database });
    await prefund(w, '5000');
    const d = await approveDestination(w, f);
    const late = await proposeBatch(f.makerA, w.book, d.destination_id, ['300'], { dueAt: new Date(Date.now() - 60_000) });
    await approveBatch(f.checkerB, late);
    await commitBatch(w.ops, late.proposal_id, late.payload_digest);
    // Payments that were committed, executed, proven not executed and cancelled, and one held for a second.
    const died = await payout(w, { amount: '100' });
    await w.gateway.call('commit_dispatch', [died.instruction_id]);
    await executedPayout(w, '50');
    const failed = await payout(w, { amount: '30' });
    await dispatch(w, failed.instruction_id);
    await notExecuted(w, failed.provider_execution_id);
    await w.api.call('cancel_order', [(await payout(w, { amount: '20' })).order_id]);
    await payout(w, { amount: '10', holdSeconds: 1 });
    const facts = async () => ({
      orders: await ordersBefore0047(db),
      instructions: await instructionsBefore0048(db),
      batches: await rowsAsBefore('settlement_batch', db),
      deliveries: (await db.query('SELECT * FROM vr.notification_delivery ORDER BY created_at')).rows,
      balances: await nonZero(w.book, db),
    });
    const before = await facts();

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0045_overdue_work');
    await integrateHolders(database);
    assert.deepEqual(await facts(), before);
    await sleep(2100);
    const r = await w.recon.call<{ books: { announced: number }[]; channels: { level: string; waiting: number }[] }>(
      'check_overdue_work', [1, 1]);
    assert.deepEqual([r.books.map((b) => b.announced), r.channels.map((c) => [c.level, c.waiting])], [[3], [['BEHIND', 5]]]);
    const { rows } = await db.query(
      `SELECT a.kind, a.amount::int, a.waiting_since = coalesce(b.due_at, CASE a.kind WHEN 'HOLD' THEN h.expires_at
                                                                                      ELSE i.dispatch_committed_at END) AS since
         FROM vr.overdue_alert a LEFT JOIN vr.settlement_batch b USING (batch_id)
         LEFT JOIN vr.reservation h USING (order_id) LEFT JOIN vr.execution_instruction i USING (order_id)
        ORDER BY a.waiting_since`);
    assert.deepEqual(rows, [{ kind: 'SETTLEMENT', amount: 300, since: true }, { kind: 'RESULT', amount: 100, since: true },
                            { kind: 'HOLD', amount: 10, since: true }]);
    assert.deepEqual(await facts(), before);
    await assertBookIntegrity(w.book, db);
  });

  test('0046 applies over payments in every state: each stays as it was, and the merchant hears what follows from it', async () => {
    const database = await databaseAt('vr_upgrade', '0045');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    await prefund(w, '5000');
    const held = await payout(w, { amount: '10' });
    const cancelled = await payout(w, { amount: '20' });
    await w.api.call('cancel_order', [cancelled.order_id]);
    const paid = await executedPayout(w, '50');
    const [waiting, failed, contradicted] = [
      await payout(w, { amount: '30' }), await payout(w, { amount: '40' }), await payout(w, { amount: '60' })];
    for (const p of [waiting, failed, contradicted]) await dispatch(w, p.instruction_id);
    for (const p of [failed, contradicted]) await notExecuted(w, p.provider_execution_id);
    await executed(w, contradicted.provider_execution_id, '60');
    const facts = async () => ({
      orders: await ordersBefore0047(db),
      instructions: await instructionsBefore0048(db),
      incidents: (await db.query('SELECT * FROM vr.financial_incident')).rows,
      events: await scalar<number>('SELECT count(*)::int FROM vr.outbox', [], db),
      balances: await nonZero(w.book, db),
    });
    const before = await facts();

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0046_payment_status');
    const said = [];
    for (const p of [held, cancelled, waiting, paid, failed, contradicted]) {
      const s = await w.api.call<Record<string, unknown>>('payment_status', [p.order_id]);
      said.push([s.execution_status, s.reconciliation_status, s.next_action]);
    }
    assert.deepEqual(said, [
      ['RESERVED', 'NOT_APPLICABLE', 'AWAIT_DISPATCH'], ['CANCELLED', 'NOT_APPLICABLE', 'NEW_PAYMENT'],
      ['PROCESSING', 'PENDING', 'AWAIT_RESULT'], ['EXECUTED', 'PENDING', 'NONE'],
      ['NOT_EXECUTED', 'PENDING', 'NEW_PAYMENT'], ['NOT_EXECUTED', 'CONFLICT', 'INVESTIGATE']]);
    assert.deepEqual(await facts(), before);
    await integrateHolders(database);
    await assertBookIntegrity(w.book, db);
  });

  test('0047 applies over payments in every state: each stays as it was, its request is answered again, the prepared one goes out, '
     + 'and one that failed is paid again by its name', async () => {
    const database = await databaseAt('vr_upgrade', '0046');
    const db = adminFor(database);
    const w = await merchantWorld({ database, payoutReview: { from: '600', newBeneficiaryFrom: '600' } });
    await prefund(w, '5000');
    const ben = await beneficiary(w);
    const requests: unknown[][] = [];
    const accept = async (amount: string) => {
      requests.push([`idem-${uid()}`, `ref-${uid()}`, w.book, amount, '0', ben, 900]);
      return w.api.call<Accepted>('accept_payout', requests.at(-1)!);
    };
    const [held, waiting, failed, paid, cancelled, reviewed] = [
      await accept('10'), await accept('20'), await accept('30'), await accept('40'), await accept('50'), await accept('600')];
    for (const p of [waiting, failed, paid]) await dispatch(w, p.instruction_id);
    await notExecuted(w, failed.provider_execution_id);
    await executed(w, paid.provider_execution_id, '40');
    await w.api.call('cancel_order', [cancelled.order_id]);
    const facts = async () => ({
      orders: await ordersBefore0047(db),
      instructions: await instructionsBefore0048(db),
      reviews: (await db.query(`SELECT to_jsonb(r) - 'possible_reissue' AS r FROM vr.payout_review r`)).rows,
      balances: await nonZero(w.book, db),
    });
    const before = await facts();

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0047_reissues');
    await integrateHolders(database);
    const everyone = [held, waiting, failed, paid, cancelled, reviewed];
    for (const [i, p] of everyone.entries()) {
      const again = await w.api.call<Accepted>('accept_payout', requests[i]!);
      assert.deepEqual([again.order_id, again.replayed], [p.order_id, true]);
      const s = await w.api.call<{ reissue_of_order_id: string | null; attempts: string[] }>('payment_status', [p.order_id]);
      assert.deepEqual([s.reissue_of_order_id, s.attempts], [null, [p.order_id]]);
    }
    assert.deepEqual(await facts(), before);

    await dispatch(w, held.instruction_id);
    const equal = await accept('20');
    assert.deepEqual(equal.review, reviewOf('possible_reissue'), 'a payment that was sent before the upgrade counts');
    await rejectsWith(w.api.call('accept_payout', [`idem-${uid()}`, `ref-${uid()}`, w.book, '20', '0', ben, 900, waiting.order_id]), 'VR412');
    const next = await w.api.call<Accepted>('accept_payout', [`idem-${uid()}`, `ref-${uid()}`, w.book, '30', '0', ben, 900, failed.order_id]);
    assert.equal(next.review, null);
    await dispatch(w, next.instruction_id);
    await assertBookIntegrity(w.book, db);
  });

  test('0047 applies over a reconstruction proposed before it: the second person approves what the first one proposed', async () => {
    const primary = await databaseAt('vr_upgrade', '0046');
    const w = await merchantWorld({ database: primary });
    await prefund(w, '1000');
    const backup = await copyDatabase('vr_backup', primary);
    const lost = await payout(w, { amount: '100', feeCap: '2' });
    const [receipt, facts] = [await dispatchReceipt(adminFor(primary), lost.instruction_id), await orderFacts(adminFor(primary), lost.order_id)];
    await dispatch(w, lost.instruction_id, 'UNKNOWN');
    await dropDatabase(primary);
    const db = adminFor(backup);
    const r = await worldIn(w, backup);
    const f = await financeFor(w.tenant, backup);
    await (await provisioner(backup)).call('prov_begin_recovery', ['restore drill']);
    const found = await r.recon.call<{ outcome: string; receipt_id: string }>('reconstruct_dispatch', receipt);
    assert.equal(found.outcome, 'MISSING_IDENTITY');
    const p = await proposeReconstruction(f.makerA, found.receipt_id, facts);

    assert.equal((await migrate({ ...migrator, database: backup })).applied[0], '0047_reissues');
    await approveReconstruction(f.checkerB, p);
    assert.deepEqual(await orderStates(db, lost.order_id), { order: 'UNKNOWN', instruction: 'UNKNOWN', principal: 'IN_FLIGHT' });
    await assertBookIntegrity(w.book, db);
  });

  test('0048 applies over payments in every state: each stays as it was, nothing goes out until provisioning says what is known of '
     + 'the processor, and those from before go out through whatever is in force', async () => {
    const database = await databaseAt('vr_upgrade', '0047');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    const movement_ref = `prefund-${uid()}`;
    const fund: StatementLine = { movement_ref, event_type: 'PREFUND_RECEIPT', direction: 'CREDIT', amount: '5000' };
    const seen = await observe(w, { assertion: 'PREFUND_RECEIPT', amount: '5000', movementRef: movement_ref });
    await w.recon.call('recognize_prefund', [seen]);
    await compareStatement(w, await exportStatement(w, [fund], { db }));
    const [held, committed, sent, unknown, failed, paid, unsent] = [
      await payout(w, { amount: '10' }), await payout(w, { amount: '20' }), await payout(w, { amount: '30' }),
      await payout(w, { amount: '40' }), await payout(w, { amount: '50' }), await payout(w, { amount: '60' }), await payout(w, { amount: '70' })];
    const send = (p: Accepted, key?: string) => w.gateway.call<{ exchange?: number; payload: Record<string, unknown> }>(
      'authorize_send', [p.instruction_id, ...(key ? [key] : [])]);
    await dispatch(w, committed.instruction_id, null);
    for (const p of [unknown, failed, paid]) await dispatch(w, p.instruction_id, 'UNKNOWN');
    for (const p of [sent, unsent]) await w.gateway.call('commit_dispatch', [p.instruction_id]);
    await send(sent);
    await notExecuted(w, failed.provider_execution_id);
    const debit = await observe(w, {
      assertion: 'EXECUTED', amount: '60', providerExecutionId: paid.provider_execution_id, movementRef: `exec-${uid()}` });
    const facts = async () => ({
      orders: await ordersBefore0047(db),
      instructions: await instructionsBefore0048(db),
      sends: (await db.query('SELECT * FROM vr.send_authorization ORDER BY instruction_id')).rows,
      balances: await nonZero(w.book, db),
    });
    const before = await facts();

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0048_integrations');
    assert.deepEqual(await facts(), before);
    assert.deepEqual(await row('SELECT state, gaps FROM vr.statement_chain($1)', [w.perimeter], db),
                     { state: 'INCOMPLETE', gaps: ['NOT_GUARANTEED'] });
    for (const go of [() => payout(w, { amount: '1' }), () => dispatch(w, held.instruction_id), () => send(sent)]) {
      await rejectsWith(go(), 'VR423', /no integration with the processor is in force/);
    }
    await rejectsWith(w.recon.call('recognize_execution', [debit]), 'VR412', /not known to be final/);
    await rejectsWith(notExecuted(w, unknown.provider_execution_id), 'VR412', /not known to be final/);

    await integrateHolders(database);
    assert.equal((await w.recon.call<{ outcome: string }>('recognize_execution', [debit])).outcome, 'EXECUTED');
    assert.equal((await notExecuted(w, unknown.provider_execution_id)).outcome, 'NOT_EXECUTED');
    // The request that was handed out before the upgrade is handed out a second time, and only under the guarantee.
    assert.deepEqual([(await send(sent, 'after-the-upgrade')).exchange, (await send(sent)).exchange], [2, 3]);
    // A payment from before names no integration, so a new one does not stop it. One that is written now has a name.
    const prov = await provisioner(database);
    const now = await payout(w, { amount: '1' });
    await integrate(prov, w.processorParty, w.asset, { integration: 'fake-processor/v2/test-pack' });
    await w.gateway.call('record_dispatch_outcome', [sent.instruction_id, 'UNKNOWN']);
    await assertGatewayWork(w.book, db); // all but one of them are from before
    await w.gateway.call('commit_dispatch', [held.instruction_id]);
    const first = await send(held);
    assert.deepEqual([first.exchange, 'integration' in first.payload], [1, false]);
    await rejectsWith(w.gateway.call('commit_dispatch', [now.instruction_id]), 'VR412', /was written for the integration/);
    await assertBookIntegrity(w.book, db);
  });

  test('0049 applies over fees of collections in every state: each stays as it was, one that was no real deficit is corrected and '
     + 'its stop lifted, and a proposal made before it is approved', async () => {
    const database = await databaseAt('vr_upgrade', '0048');
    const db = adminFor(database);
    const [w, stopped] = [await merchantWorld({ database }), await merchantWorld({ database })];
    const [f, g] = [await financeFor(w.tenant, database), await financeFor(stopped.tenant, database)];
    const propose = async (k: Kernel, of: MerchantWorld, x: RecordedFee, amount: string) => k.call<Proposed>('propose_fee_correction',
      [await feeStatement(of, x, amount), 'the statement shows another fee', 600]);
    const approve = (k: Kernel, p: Proposed) =>
      k.call<{ corrected_fee_journal_id: string }>('approve_fee_correction', [p.proposal_id, p.payload_digest]);
    const release = async (of: MerchantWorld, c: Collected, amount: string) =>
      of.recon.call('release_collection', [await releaseEvidence(of, c.movementRef, amount)]);
    const kind = async (journal: string) => scalar('SELECT journal_kind FROM vr.journal WHERE journal_id = $1', [journal], db);
    const taken = await collectionFee(w, await collect(w, '1000'), '30');
    const waiting = await collect(w, '2000', false);
    const open = await propose(f.makerA, w, await collectionFee(w, waiting, '70'), '60');
    const early = await collect(stopped, '500', false);
    const refused = await collectionFee(stopped, early, '30');
    assert.equal(refused.result.outcome, 'FEE_EXCEPTION', 'the account covers it, and the kernel did not see that');
    const facts = async () => ({
      collections: await rowsAsBefore('collection', db),
      journals: (await db.query('SELECT * FROM vr.journal ORDER BY db_seq')).rows,
      incidents: (await db.query('SELECT * FROM vr.financial_incident')).rows,
      balances: [await nonZero(w.book, db), await nonZero(stopped.book, db)],
    });
    const before = await facts();
    assert.deepEqual(before.balances, [{ P100: 900n, M200: 900n, P110: 2000n, M210: 2000n },
                                       { P110: 500n, M210: 500n, X900: 30n, X901: 30n }]);

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0049_pending_fees');
    assert.deepEqual(await facts(), before);
    assert.equal(await kind((await approve(f.checkerB, open)).corrected_fee_journal_id), 'J04');
    await release(w, waiting, '2000');
    assert.equal(await kind((await approve(f.checkerB, await propose(f.makerA, w, taken, '20'))).corrected_fee_journal_id), 'J04');
    assert.deepEqual(await nonZero(w.book, db), { P100: 2920n, M200: 2920n });

    await rejectsWith(proposeUnfreeze(stopped), 'VR423', /deficit of 30/);
    assert.equal(await kind((await approve(g.checkerB, await propose(g.makerA, stopped, refused, '25'))).corrected_fee_journal_id), 'J18');
    assert.deepEqual(await askAll(stopped), ['ACTED']);
    await approveUnfreeze(g.checkerB, await proposeUnfreeze(stopped));
    await release(stopped, early, '500');
    assert.deepEqual(await nonZero(stopped.book, db), { P100: 475n, M200: 475n });
    await payout(stopped, { amount: '475', feeCap: '0' });
    for (const x of [w, stopped]) await assertBookIntegrity(x.book, db);
  });

  test('0050 applies over returns that stopped their books: the stop stays until two people lift it and is not repeated, a return '
     + 'proposed before it is posted, and one rejected before it stays what it was', async () => {
    const database = await databaseAt('vr_upgrade', '0049');
    const db = adminFor(database);
    const cameBack = async () => {
      const w = await merchantWorld({ database });
      const f = await financeFor(w.tenant, database);
      const deposit = `prefund-${uid()}`;
      await w.recon.call('recognize_prefund', [await observe(w, { assertion: 'PREFUND_RECEIPT', amount: '5000', movementRef: deposit })]);
      const p = await executedPayout(w, '1000');
      const r = await proposeReturn(w, f.makerA, p, { movementRef: `return-${p.debit}` });
      const s = await exportStatement(w, [
        { movement_ref: deposit, event_type: 'PREFUND_RECEIPT', direction: 'CREDIT', amount: '5000' },
        { movement_ref: p.debit, event_type: 'EXECUTED', direction: 'DEBIT', amount: '1000', related_ref: p.provider_execution_id },
        { movement_ref: `return-${p.debit}`, event_type: 'EXECUTION_REVERSAL', direction: 'CREDIT', amount: '1000', related_ref: p.debit },
      ], { db });
      const c = await compareStatement(w, s);
      assert.deepEqual([c.state, c.new_breaks, c.froze], ['BREAKS', 1, true], 'every return stopped the book');
      return { w, f, p, r, s };
    };
    const [waits, rejected] = [await cameBack(), await cameBack()];
    await rejected.f.checkerB.call('reject_reversal_evidence', [rejected.r.reversal_id, 'the network knows no such return']);
    const facts = async () => Object.fromEntries(await Promise.all(
      ['payment_reversal', 'statement_comparison', 'statement_break', 'financial_incident', 'book'].map(async (t) =>
        [t, await rowsAsBefore(t, db)])));
    const before = await facts();

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0050_waiting_returns');
    assert.deepEqual(await facts(), before);
    const again = await compareStatement(waits.w, waits.s);
    assert.deepEqual([again.state, again.waiting, again.new_breaks, again.froze], ['BREAKS', 1, 0, false]);
    await rejectsWith(payout(waits.w, { amount: '1' }), 'VR423', /frozen: statement_breaks/);
    await approveUnfreeze(waits.f.checkerB, await proposeUnfreeze(waits.w));
    await payout(waits.w, { amount: '1' });
    await waits.f.checkerB.call('approve_payment_reversal', [waits.r.proposal_id, waits.r.payload_digest]);
    assert.equal((await compareStatement(waits.w, waits.s)).state, 'MATCHED');

    const same = await compareStatement(rejected.w, rejected.s);
    assert.deepEqual([same.replayed, same.waiting, same.froze], [true, 0, false]);
    for (const x of [waits, rejected]) await assertBookIntegrity(x.w.book, db);
  });

  test('0051 applies over the payouts of every merchant: each has taken as much of its limits as before, and a payout from before it '
     + 'gives that back when it is cancelled', async () => {
    const database = await databaseAt('vr_upgrade', '0050');
    const db = adminFor(database);
    const worlds = await Promise.all([1, 2].map((n) => merchantWorld({
      database, payoutReview: { from: '1000000', newBeneficiaryFrom: '1000000' },
      payoutVelocity: { amount: '10000', count: 100, seconds: 7200 }, beneficiaryVelocity: { amount: '9000', count: 100 + n },
    })));
    const taken = (w: MerchantWorld, ben: string) => w.api.call<Record<string, unknown>>('payout_headroom', [w.book, ben])
      .then(({ as_of, ...h }) => { assert.ok(as_of); return h; });
    const all = [];
    for (const w of worlds) {
      await prefund(w, '100000');
      const ben = await beneficiary(w);
      const ask = (amount: string) => payout(w, { amount, beneficiary: ben });
      const [out, back, cancelled, old, waits] = [await ask('1000'), await ask('500'), await ask('300'), await ask('2000'), await ask('9000')];
      await dispatch(w, out.instruction_id);
      await executed(w, out.provider_execution_id, '1000');
      await dispatch(w, back.instruction_id);
      await notExecuted(w, back.provider_execution_id);
      await w.api.call('cancel_order', [cancelled.order_id]);
      assert.deepEqual([out, back, old].map((p) => p.review), [null, null, null]);
      assert.deepEqual(waits.review, reviewOf('over_velocity', 'over_beneficiary_velocity'));
      // One of them is from another hour.
      await behindTheTriggers(`UPDATE vr.payment_order SET created_at = created_at - interval '61 minutes' WHERE order_id = $1`, [old.order_id], db);
      await behindTheTriggers(`UPDATE vr.execution_instruction SET created_at = created_at - interval '61 minutes' WHERE order_id = $1`,
        [old.order_id], db);
      all.push({ w, ben, old, waits, before: await taken(w, ben) });
    }
    const facts = async () => Object.fromEntries(await Promise.all(['payment_order', 'execution_instruction', 'payout_review', 'journal',
      'reservation', 'notification_delivery'].map(async (t) =>
      [t, await rowsAsBefore(t, db)])));
    const before = await facts();

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0051_bounded_reads');
    assert.deepEqual(await facts(), before);
    for (const { w, ben, old, waits, before: had } of all) {
      assert.deepEqual([had.used_amount, had.used_count], ['3500', 3]);
      assert.deepEqual(await taken(w, ben), had);
      await assertBookIntegrity(w.book, db);
      await w.api.call('cancel_order', [old.order_id]);
      await w.api.call('cancel_order', [waits.order_id]);
      const now = await taken(w, ben);
      assert.deepEqual([now.used_amount, now.used_count], ['1500', 2]);
      assert.equal((await payout(w, { amount: '7500', beneficiary: ben })).review, null);
      assert.notEqual((await payout(w, { amount: '7501', beneficiary: ben })).review, null);
      await assertBookIntegrity(w.book, db);
    }
  });

  test('0052 applies over statements that were compared: each comparison stays as it was and says nothing of how far it saw, so '
     + 'the next one looks at everything, and the one after it goes on from there', async () => {
    const database = await databaseAt('vr_upgrade', '0051');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    const funded = async (amount: string): Promise<StatementLine> => {
      const movement_ref = `prefund-${uid()}`;
      await w.recon.call('recognize_prefund', [await observe(w, { assertion: 'PREFUND_RECEIPT', amount, movementRef: movement_ref })]);
      return { movement_ref, event_type: 'PREFUND_RECEIPT', direction: 'CREDIT', amount };
    };
    const missing = async (comparison: string) => (await db.query<{ movement_ref: string }>(
      `SELECT movement_ref FROM vr.statement_break WHERE comparison_id = $1 AND kind = 'MISSING' ORDER BY movement_ref`, [comparison]))
      .rows.map((r) => r.movement_ref);
    const written = async (comparison: string) => (await db.query<{ seen_until: string | null; open_from: string | null }>(
      'SELECT seen_until, open_from FROM vr.statement_comparison WHERE comparison_id = $1', [comparison])).rows[0]!;
    const [shown, lost] = [await funded('1000'), await funded('20')];
    const first = await exportStatement(w, [shown], { db });
    const between = await funded('30');
    const before = await compareStatement(w, first);
    assert.deepEqual(await missing(before.comparison_id), [lost.movement_ref]);
    const facts = async () => Object.fromEntries(await Promise.all(['external_movement', 'discharge', 'statement', 'statement_line',
      'statement_comparison', 'statement_break'].map(async (t) => [t, await rowsAsBefore(t, db)])));
    const had = await facts();

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0052_continued_comparison');
    assert.deepEqual(await facts(), had);
    assert.deepEqual(await written(before.comparison_id), { seen_until: null, open_from: null });
    const numbers = (await db.query<{ n: string }>(`SELECT db_seq AS n FROM vr.external_movement UNION ALL SELECT db_seq FROM vr.discharge
                                                     UNION ALL SELECT db_seq FROM vr.statement`)).rows.map((r) => r.n);
    assert.equal(new Set(numbers).size, 4);
    // It finds what it found, so nothing is written.
    const again = await compareStatement(w, first);
    assert.deepEqual([again.comparison_id, again.replayed], [before.comparison_id, true]);
    const names = [lost, between].map((l) => l.movement_ref).sort();
    let last = first;
    for (let i = 0; i < 2; i++) {
      last = await exportStatement(w, [await funded('5')], { from: last.to, opening: last.closing, db });
      const r = await compareStatement(w, last);
      assert.deepEqual(await missing(r.comparison_id), names);
      const { seen_until, open_from } = await written(r.comparison_id);
      assert.equal(BigInt(open_from!), BigInt(seen_until!) + 1n);
      await assertBookIntegrity(w.book, db);
    }
  });

  test('0053 applies over statements in every state: each account is complete as far as before, so what is said of its payments '
     + 'stays the same, and the next statement goes on from there', async () => {
    const database = await databaseAt('vr_upgrade', '0052');
    const db = adminFor(database);
    const days = Array.from({ length: 5 }, (_, n) => new Date(Date.now() - (5 - n) * 86_400_000).toISOString());
    type Shown = [from: number, to: number, o?: { compared?: false; pageCount?: number }];
    const show = async (w: MerchantWorld, [from, to, o = {}]: Shown) => {
      const s = await exportStatement(w, [], {
        from: days[from]!, to: days[to]!, collectedAt: new Date().toISOString(), pageCount: o.pageCount ?? 1, db });
      if (o.compared !== false) await compareStatement(w, s);
    };
    // Until which day the statements of an account are complete, and the statements.
    const accounts: [until: number | null, ...Shown[]][] = [
      [null],
      [4, [0, 1], [1, 3], [3, 4]],
      [1, [0, 1], [2, 3]], // a hole
      [1, [0, 1], [1, 2, { compared: false }], [2, 3]],
      [1, [0, 1], [1, 2, { pageCount: 2 }], [2, 3]],
      [null, [0, 1], [1, 2], [0, 1, { compared: false }]], // the first one again
      [1, [0, 2], [2, 3], [0, 1]], // and shorter
      [null, [0, 1, { pageCount: 2 }], [1, 2]],
    ];
    const worlds: { w: MerchantWorld; until: number | null; orders: string[] }[] = [];
    for (const [until, ...statements] of accounts) {
      const w = await merchantWorld({ database });
      await prefund(w, '100');
      const [p, failed] = [await payout(w, { amount: '10' }), await payout(w, { amount: '20' })];
      for (const x of [p, failed]) await dispatch(w, x.instruction_id, 'UNKNOWN');
      await notExecuted(w, failed.provider_execution_id);
      for (const s of statements) await show(w, s);
      worlds.push({ w, until, orders: [p.order_id, failed.order_id] });
    }
    const said = async () => Promise.all(worlds.map(async ({ w, orders }) => ({
      coverage: await row(`SELECT c.complete_until, c.alert_at, c.stops_at, c.level
                             FROM vr.book b, vr.statement_coverage(b, clock_timestamp()) c WHERE b.book_id = $1`, [w.book], db),
      payments: await Promise.all(orders.map(async (o) => {
        const { as_of, evidence, observed: { set_aside: _, ...observed }, ...rest } = await w.api.call<{ // what is set aside is told since 0066
          as_of: string; evidence: { statements_until: string | null }; observed: Record<string, unknown> }>('payment_status', [o]);
        assert.ok(as_of);
        return { ...rest, observed, statements_until: evidence.statements_until };
      })),
    })));
    const shownUntil = (x: { payments: { statements_until: string | null }[] }) => x.payments[0]!.statements_until?.slice(0, 19);
    const before = await said();

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0053_held_for_less');
    assert.deepEqual(await said(), before);
    for (const [i, { w, until }] of worlds.entries()) {
      assert.equal(shownUntil(before[i]!), until === null ? undefined : days[until]!.slice(0, 19), `account ${i}`);
      await assertBookIntegrity(w.book, db);
    }
    // The one that nobody had compared comes in again and is compared: the one behind it counts as well.
    const { w } = worlds[3]!;
    await show(w, [1, 2]);
    await assertBookIntegrity(w.book, db);
    assert.equal(shownUntil((await said())[3]!), days[3]!.slice(0, 19));
  });

  test('0056 applies over evidence in every state: what the books have is done, whoever said it, and all the rest is open: a program '
     + 'that knows nothing of it finishes it', async () => {
    const database = await databaseAt('vr_upgrade', '0055');
    const db = adminFor(database);
    const prov = await provisioner(database);
    const [w, doubted] = [await merchantWorld({ database }), await merchantWorld({ database })];
    await integrate(prov, doubted.processorParty, doubted.asset, { answers: { REJECTION_IS_FINAL: 'NO' } });
    const [done, open]: [Record<string, string>, Record<string, string>] = [{}, {}];
    const said = (o: ObservationInput, x: MerchantWorld) => observe(x, { ...o, messageId: `msg-${uid()}` });
    /** The command acts on the first message. Another one says the same, and nobody has asked about the third. */
    const acts = async (command: Command, o: ObservationInput, third = done, x = w) => {
      for (const n of [1, 2]) {
        const id = await said(o, x);
        await x.recon.call(command, [id]);
        done[id] = `${o.assertion} ${n}`;
      }
      third[await said(o, x)] = `${o.assertion} 3`;
    };
    const refuses = async (command: Command, o: ObservationInput, code: string, x = w) => {
      const id = await said(o, x);
      await rejectsWith(x.recon.call(command, [id]), code);
      open[id] = `${o.assertion} ${code}`;
    };
    const money: ObservationInput = { assertion: 'PREFUND_RECEIPT', amount: '10000', movementRef: `prefund-${uid()}` };
    await acts('recognize_prefund', money);
    await refuses('recognize_prefund', { ...money, source: 'STATEMENT', amount: '10001' }, 'VR409');
    const [credit, late] = [`credit-${uid()}`, `credit-${uid()}`];
    await refuses('release_collection', { assertion: 'COLLECTION_RELEASE', amount: '90', relatedMovementRef: late }, 'VR412');
    for (const [movementRef, amount] of [[credit, '700'], [late, '90']] as const) {
      await acts('recognize_collection', { assertion: 'COLLECTION_CREDIT', amount, movementRef, payerRef: sha(uid()) });
    }
    await acts('recognize_collection_fee', { assertion: 'COLLECTION_FEE', amount: '5', relatedMovementRef: credit, movementRef: `fee-${uid()}` });
    await refuses('release_collection', { assertion: 'COLLECTION_RELEASE', amount: '699', relatedMovementRef: credit }, 'VR422');
    await acts('release_collection', { assertion: 'COLLECTION_RELEASE', amount: '700', relatedMovementRef: credit });
    await acts('register_bank_receipt', { assertion: 'BANK_CREDIT', source: 'BANK', amount: '50', movementRef: `bank-${uid()}` });
    const sent = async (x = w) => {
      const p = await payout(x, { amount: '100', feeCap: '10' });
      await dispatch(x, p.instruction_id, 'UNKNOWN');
      return { providerExecutionId: p.provider_execution_id };
    };
    const [paid, free, failed] = [await sent(), await sent(), await sent()];
    const debit = `exec-${uid()}`;
    await acts('recognize_execution', { assertion: 'EXECUTED', amount: '100', movementRef: debit, ...paid });
    await acts('recognize_fee', { assertion: 'FEE', amount: '3', movementRef: `fee-${uid()}`, ...paid });
    await acts('recognize_execution', { assertion: 'EXECUTED', amount: '100', movementRef: `exec-${uid()}`, ...free });
    await acts('recognize_fee', { assertion: 'FEE', amount: '0', movementRef: null, ...free });
    await acts('recognize_no_execution', { assertion: 'NO_EXECUTION', source: 'STATUS_QUERY', ...failed });
    // Each report that a payment came back is evidence of its own in the case, so the third is still to be asked about.
    await acts('report_payment_reversal',
      { assertion: 'EXECUTION_REVERSAL', amount: '100', relatedMovementRef: debit, movementRef: `return-${uid()}`, ...paid }, open);
    // A rejection that was not final, before the debit; and one after a debit, which stopped the account.
    await prefund(doubted, '1000');
    const interim = await sent(doubted);
    await refuses('recognize_no_execution', { assertion: 'NO_EXECUTION', source: 'STATUS_QUERY', ...interim }, 'VR412', doubted);
    await acts('recognize_execution', { assertion: 'EXECUTED', source: 'STATEMENT', amount: '100', movementRef: `exec-${uid()}`, ...interim }, done, doubted);
    await acts('recognize_no_execution', { assertion: 'NO_EXECUTION', source: 'STATUS_QUERY', ...paid }, open);
    // A debit whose payment a restored database lacks.
    await prov.call('prov_begin_recovery', ['restore drill']);
    const lost: ObservationInput = { assertion: 'EXECUTED', amount: '40', movementRef: `exec-${uid()}`, providerExecutionId: uuid() };
    const waits = await said(lost, w);
    assert.equal((await w.recon.call<{ outcome: string }>('recognize_execution', [waits])).outcome, 'PENDING_RECONSTRUCTION');
    open[waits] = 'EXECUTED PENDING_RECONSTRUCTION';
    await said({ ...money, authenticity: 'UNVERIFIED' }, w);
    const books = async () => Promise.all([w, doubted].map((x) => nonZero(x.book, db)));
    const before = await books();

    assert.deepEqual((await migrate({ ...migrator, database })).applied.slice(0, 1), ['0056_inbox']);
    const rows = (await db.query<{ observation_id: string; state: string; attempts: number; code: string | null }>(
      `SELECT observation_id, state, attempts, code FROM vr.inbox
        WHERE perimeter_id = ANY($1) AND state <> 'DONE' OR observation_id = ANY($2)`,
      [[w.perimeter, doubted.perimeter], Object.keys(done)])).rows;
    const names = (x: Record<string, string>) => Object.values(x).sort();
    const of = (state: string) => rows.filter((r) => r.state === state).map((r) => done[r.observation_id] ?? open[r.observation_id]!).sort();
    assert.deepEqual([of('DONE'), of('OPEN'), of('CLOSED')], [names(done), names(open), []]);
    assert.ok(rows.every((r) => r.attempts === 0 && r.code === null), 'nobody has asked the new kernel yet');
    assert.deepEqual(await books(), before);
    for (const x of [w, doubted]) await assertBookIntegrity(x.book, db);

    for (const [x, outcomes] of [
      [w, ['COLLECTION_RELEASE ACTED', 'COLLECTION_RELEASE REFUSED VR422', 'EXECUTED WAITS PENDING_RECONSTRUCTION', 'EXECUTION_REVERSAL ACTED',
           'NO_EXECUTION ACTED CONTRADICTS_EXECUTION', 'PREFUND_RECEIPT REFUSED VR409']],
      [doubted, ['NO_EXECUTION ACTED OVERTAKEN']],
    ] as const) {
      const worker = new EvidenceWorker(x.evidence, x.recon, { perimeter_id: x.perimeter, account_ref: 'unused' });
      const taken = await worker.retry({ all: true });
      assert.deepEqual(taken.map((t) => [t.assertion, t.outcome, t.refused?.code ?? t.result?.outcome].filter(Boolean).join(' ')).sort(), outcomes);
      await assertBookIntegrity(x.book, db);
    }
    assert.equal((await nonZero(w.book, db)).M210, undefined, 'the release that came before its credit is not forgotten');
  });

  test('0061 applies over the fees of every merchant: each day has what the processor took on it, less what a correction gave back, and '
     + 'the next fee is added to it', async () => {
    const DAY = 86_400_000;
    if (DAY - Date.now() % DAY < 30_000) await sleep(DAY - Date.now() % DAY); // what follows is one day
    const database = await databaseAt('vr_upgrade', '0060');
    const db = adminFor(database);
    const worlds = await Promise.all([1, 2].map(() => merchantWorld({ database })));
    const daysAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);
    for (const [n, w] of worlds.entries()) {
      const f = await financeFor(w.tenant, database);
      await prefund(w, '1000');
      const early = await payoutFee(w, { amount: '100', feeCap: '50', fee: String(40 + n) });
      const c = await collect(w, '500', false);
      await collectionFee(w, c, '9');
      await behindTheTriggers(`UPDATE vr.journal SET occurred_at = occurred_at - interval '3 days', recorded_at = recorded_at - interval '3 days'
                                WHERE book_id = $1`, [w.book], db);
      await w.recon.call('release_collection', [await releaseEvidence(w, c.movementRef, '500')]);
      const p = await f.makerA.call<FeeProposal>('propose_fee_correction',
        [await feeStatement(w, early, '30'), 'the statement shows another fee', 600]);
      await f.checkerB.call('approve_fee_correction', [p.proposal_id, p.payload_digest]);
    }
    const journals = async () => (await db.query('SELECT to_jsonb(x) AS x FROM vr.journal x ORDER BY x.journal_id')).rows;
    const before = await journals();

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0061_merchant_fees');
    assert.deepEqual(await journals(), before);
    for (const [n, w] of worlds.entries()) {
      const told = async () => (await w.api.call<{ books: { days: Record<string, string>[] }[] }>('merchant_fees', [daysAgo(3), daysAgo(0)]))
        .books[0]!.days.map((d) => [d.day, d.payouts, d.collections]);
      assert.deepEqual(await told(), [[daysAgo(3), String(40 + n), '9'], [daysAgo(0), String(-10 - n), '0']]);
      await payoutFee(w, { amount: '100', feeCap: '50', fee: '4' });
      assert.deepEqual(await told(), [[daysAgo(3), String(40 + n), '9'], [daysAgo(0), String(-6 - n), '0']]);
      await assertBookIntegrity(w.book, db);
    }
  });

  test('0066 applies over payments in every state and over statements that were compared: the next comparison goes on from the last one, '
     + 'and what is on its way may be set aside by the next statement', async () => {
    const database = await databaseAt('vr_upgrade', '0065');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    const [funds, debit] = [`prefund-${uid()}`, `exec-${uid()}`];
    await w.recon.call('recognize_prefund', [await observe(w, { assertion: 'PREFUND_RECEIPT', amount: '1000', movementRef: funds })]);
    const sent = async (amount: string, outcome: 'ACKNOWLEDGED' | 'UNKNOWN' | null = 'ACKNOWLEDGED') => {
      const p = await payout(w, { amount });
      await dispatch(w, p.instruction_id, outcome);
      return { ...p, amount };
    };
    const [waits, withdrawn] = [{ ...await payout(w, { amount: '1' }), amount: '1' }, await payout(w, { amount: '2' })];
    await w.api.call('cancel_order', [withdrawn.order_id]);
    const [leaving, flying, doubtful] = [await sent('4', null), await sent('8'), await sent('16', 'UNKNOWN')];
    const [failed, paid] = [await sent('32'), await sent('64')];
    await notExecuted(w, failed.provider_execution_id);
    await executed(w, paid.provider_execution_id, '64', { movementRef: debit });
    assert.deepEqual((await db.query<{ state: string }>('SELECT state FROM vr.execution_instruction ORDER BY amount')).rows.map((r) => r.state),
      ['PREPARED', 'CANCELLED_BEFORE_DISPATCH', 'DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN', 'NO_EXECUTION_PROVEN', 'EXECUTED']);
    const first = await exportStatement(w, [
      { movement_ref: funds, event_type: 'PREFUND_RECEIPT', direction: 'CREDIT', amount: '1000' },
      { movement_ref: debit, event_type: 'EXECUTED', direction: 'DEBIT', amount: '64', related_ref: paid.provider_execution_id },
    ], { db });
    const compared = await compareStatement(w, first);
    assert.deepEqual([compared.state, compared.breaks], ['MATCHED', 0]);
    const facts = async () => Object.fromEntries(await Promise.all(['execution_instruction', 'external_movement', 'statement', 'statement_line',
      'statement_comparison'].map(async (t) => [t, await rowsAsBefore(t, db)])));
    const had = await facts();

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0066_set_aside');
    assert.deepEqual(await facts(), had);
    const numbered = async () => (await db.query<{ amount: string }>(
      'SELECT amount::text FROM vr.execution_instruction WHERE failed_seq > 0 ORDER BY failed_seq')).rows.map((r) => r.amount);
    assert.deepEqual(await numbered(), []);
    const again = await compareStatement(w, first);
    assert.deepEqual([again.comparison_id, again.replayed], [compared.comparison_id, true]);
    await assertBookIntegrity(w.book, db);

    await dispatch(w, waits.instruction_id);
    const aside = (p: { provider_execution_id: string }) => `aside-${p.provider_execution_id}`;
    const second = await exportStatement(w, [waits, leaving, flying, doubtful].map((p) => (
      { movement_ref: aside(p), event_type: 'SET_ASIDE', direction: 'DEBIT', amount: p.amount, related_ref: p.provider_execution_id })),
    { from: first.to, opening: first.closing, db });
    const next = await compareStatement(w, second);
    assert.deepEqual([next.state, next.breaks], ['MATCHED', 0]);
    const from = async (c: { comparison_id: string }) => BigInt((await row<{ open_from: string }>(
      'SELECT open_from FROM vr.statement_comparison WHERE comparison_id = $1', [c.comparison_id], db)).open_from);
    assert.ok(await from(next) > await from(compared));
    await executed(w, flying.provider_execution_id, flying.amount, { movementRef: aside(flying) });
    const back = [doubtful, waits, leaving];
    for (const p of back) await notExecuted(w, p.provider_execution_id);
    assert.deepEqual(await numbered(), ['16', '1', '4'], 'in the order in which the kernel heard of them');
    const third = await exportStatement(w, back.map((p) => ({
      movement_ref: `back-${p.provider_execution_id}`, event_type: 'SET_ASIDE_RETURNED', direction: 'CREDIT', amount: p.amount,
      related_ref: p.provider_execution_id })), { from: second.to, opening: second.closing, db });
    const last = await compareStatement(w, third);
    assert.deepEqual([last.state, last.breaks, third.closing], ['MATCHED', 0, '928']);
    await assertBookIntegrity(w.book, db);
  });

  test('0065 applies over what waits already, and the first check tells of all of it, once', async () => {
    const database = await databaseAt('vr_upgrade', '0064');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    await prefund(w, '10000');
    await collect(w, '700', false);
    await reportReturn(w, await executedPayout(w, '500'));
    const paid = await payout(w, { amount: '300', feeCap: '7' });
    await dispatch(w, paid.instruction_id);
    await executed(w, paid.provider_execution_id, '300');
    await observe(w, { assertion: 'COLLECTION_RELEASE', amount: '70', relatedMovementRef: `credit-${uid()}` });
    await payout(w, { amount: '1' });
    await w.ops.call('pause_tenant', ['before the change']);
    await sleep(1_100);

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0065_late_work');
    const round = async () => (await w.recon.call<{ books: LateWork[] }>('announce_late_work', [1, 1])).books[0]!;
    const { announced, late } = await round();
    assert.deepEqual([announced, Object.entries(late).map(([queue, x]) => `${queue} ${x.count}: ${x.amount}+${x.fee}`).sort()], [6, ['COLLECTION 1: 700+0',
      'EVIDENCE 1: 70+0', 'FEE 1: 0+7', 'NOT_SENT 1: 1+0', 'RETURN 1: 500+0', 'STOPPED 1: 9200+0']]);
    assert.equal((await round()).announced, 0);
    await assertBookIntegrity(w.book, db);
  });

  test('0064 applies over payments in every state, also one that two people corrected and one that came back, and counts them all', async () => {
    const database = await databaseAt('vr_upgrade', '0063');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    const f = await financeFor(w.tenant, database);
    const decide = (command: Command, p: Proposed) => f.checkerB.call(command, [p.proposal_id, p.payload_digest]);
    await prefund(w, '10000');
    const [waits, withdrawn, sent, failed] = [await payout(w, { amount: '1' }), await payout(w, { amount: '2' }), await payout(w, { amount: '4' }),
                                              await payout(w, { amount: '8' })];
    assert.ok(waits.order_id);
    await w.api.call('cancel_order', [withdrawn.order_id]);
    await dispatch(w, sent.instruction_id, 'UNKNOWN');
    await dispatch(w, failed.instruction_id);
    await notExecuted(w, failed.provider_execution_id);
    const [paid, back, corrected] = [await executedPayout(w, '16'), await executedPayout(w, '32'), await executedPayout(w, '64')];
    assert.ok(paid.debit);
    await decide('approve_payment_reversal', await proposeReturn(w, f.makerA, back, { amount: '30' }));
    await decide('approve_debit_correction', await f.makerA.call<Proposed>('propose_debit_correction',
      [await debitStatement(w, corrected, '60'), 'the statement shows another debit', 600]));
    const lines = (await db.query<{ l: StatementLine }>(
      `SELECT jsonb_strip_nulls(jsonb_build_object('movement_ref', movement_ref, 'event_type', event_type, 'direction', direction,
                                                   'amount', amount::text, 'related_ref', related_ref)) AS l
         FROM vr.recorded_movement WHERE perimeter_id = $1 ORDER BY received_at`, [w.perimeter])).rows.map((r) => r.l);
    // Yesterday as well, so that it does not matter if a day ends while this test runs.
    const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
    const figures = async () => (await w.api.call<{ books: BookFigures[] }>('payment_figures', [day(1), day(0)])).books[0]!.payouts;

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0064_payment_figures');
    const told = (x: Figures) => FIGURES.filter((k) => x[k].orders).map((k) => `${k} ${x[k].orders}: ${x[k].amount}`);
    assert.deepEqual(told(await figures()), ['accepted 7: 127', 'cancelled 1: 2', 'not_sent 1: 1', 'sent 5: 124', 'executed 2: 48',
      'not_executed 1: 8', 'unclear 2: 68', 'returned 1: 30', 'not_compared 2: 48']);
    await assertBookIntegrity(w.book, db);
    await compareStatement(w, await exportStatement(w, lines, { db }));
    assert.deepEqual((await figures()).matched, { orders: 2, amount: '48' }, 'the debits of before are marked as well');
    await assertBookIntegrity(w.book, db);
  });

  test('0071 applies over the payments of players in every state: none of them changes or answers a request, and from then on a merchant '
     + 'asks', async () => {
    const database = await databaseAt('vr_upgrade', '0070');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    const f = await financeFor(w.tenant, database);
    await prefund(w, '5000');
    const [released, waiting, refunded, corrected] = [await collect(w, '1000'), await collect(w, '700', false), await collect(w, '1000'),
      await collect(w, '500')];
    await collectionFee(w, released, '30');
    await w.api.call('accept_refund', [`idem-${uid()}`, `refund-${uid()}`, refunded.collectionId, '400', '0']);
    const change = await f.makerA.call<Proposed>('propose_collection_correction',
      [corrected.collectionId, await collectionStatement(w, corrected, '450'), null, 'the statement shows another amount', 600]);
    await f.checkerB.call('approve_collection_correction', [change.proposal_id, change.payload_digest]);
    const credit = async (name: string, amount: string) => w.recon.call<{ collection_id: string; intent_id?: string | null }>(
      'recognize_collection', [await observe(w, { assertion: 'COLLECTION_CREDIT', amount, movementRef: `collection-${uid()}`,
                                                  payerRef: sha(`payer-${uid()}`), providerExecutionId: name })]);
    await credit(uuid(), '300'); // a processor may name a payment that nobody asked for through the kernel
    const facts = async () => ({ credits: await rowsAsBefore('collection', db), balances: await nonZero(w.book, db) });
    const before = await facts();
    assert.equal(before.credits.length, 5);

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0071_collection_intents');
    assert.deepEqual(await facts(), before);
    assert.equal(await scalar('SELECT count(*)::int FROM vr.collection WHERE intent_id IS NOT NULL', [], db), 0);
    await w.recon.call('release_collection', [await releaseEvidence(w, waiting.movementRef, '700')]);
    const x = await askPlayer(w, { amount: '250' });
    await w.gateway.call('dispatch_collection', [x.intent_id, `send-${uid()}`]);
    assert.equal((await credit(x.provider_execution_id, '250')).intent_id, x.intent_id);
    assert.equal((await w.api.call<IntentTold>('collection_intent_status', [x.intent_id])).status, 'PAID');
    await assertBookIntegrity(w.book, db);
  });

  test('0076 applies over payouts and requests to players: each keeps the names that it had, and whoever repeats the call finds it', async () => {
    const database = await databaseAt('vr_upgrade', '0075');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    const same = { ref: 'order 1', key: `idem-${uid()}`, payer: sha('a player') };
    const x = await askPlayer(w, same);
    await prefund(w, '1000');
    const call = { amount: '10', merchantRef: 'order 1', idemKey: `idem-${uid()}`, beneficiary: await beneficiary(w) };
    const p = await payout(w, call);
    const rows = () => Promise.all(['collection_intent', 'payment_order', 'execution_instruction'].map((t) => rowsAsBefore(t, db)));
    const before = await rows();

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0076_same_name_after_a_restore');
    assert.deepEqual([before.map((t) => t.length), await rows()], [[1, 1, 1], before]);
    assert.deepEqual(await askPlayer(w, same), { ...x, replayed: true });
    assert.deepEqual(await payout(w, call), { ...p, replayed: true });
    await rejectsWith(askPlayer(w, { ...same, key: `idem-${uid()}` }), 'VR409', /already used for another request to a player/);
    await rejectsWith(payout(w, { ...call, idemKey: `idem-${uid()}` }), 'VR409', /already used by another order/);
    await askPlayer(w, { ref: 'order 2' });
    await payout(w, { ...call, merchantRef: 'order 2', idemKey: `idem-${uid()}` });
    await assertBookIntegrity(w.book, db);
  });

  test('0079 applies over payments in every state: each stays as it was and waits for the same step, and one in doubt from before it ends if it '
     + 'never arrived', async () => {
    const database = await databaseAt('vr_upgrade', '0078');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    await prefund(w, '1000');
    const made: Record<string, Accepted> = {};
    for (const name of ['held', 'committed', 'taken', 'arrived', 'doubt', 'lost', 'paid', 'failed', 'cancelled']) {
      made[name] = await payout(w, { amount: '10', feeCap: '1' });
    }
    await w.gateway.call('commit_dispatch', [made.committed!.instruction_id]);
    const send = (name: string) => w.gateway.call('commit_dispatch', [made[name]!.instruction_id, `send-key-${name}`]);
    for (const name of ['taken', 'arrived', 'doubt', 'lost', 'paid', 'failed']) await send(name);
    for (const name of ['doubt', 'lost']) await w.gateway.call('record_dispatch_outcome', [made[name]!.instruction_id, 'UNKNOWN']);
    await w.gateway.call('record_dispatch_outcome', [made.arrived!.instruction_id, 'ACKNOWLEDGED']);
    await executed(w, made.paid!.provider_execution_id, '10');
    await notExecuted(w, made.failed!.provider_execution_id);
    await w.api.call('cancel_order', [made.cancelled!.order_id]);
    for (const [table, columns] of [['execution_instruction', ['created_at', 'dispatch_committed_at']], ['send_authorization', ['authorized_at']]] as const) {
      await behindTheTriggers(`UPDATE vr.${table} SET ${columns.map((c) => `${c} = ${c} - interval '25 hours'`).join(', ')} WHERE instruction_id = $1`,
        [made.lost!.instruction_id], db);
    }
    const facts = async () => ({
      rows: await Promise.all(['payment_order', 'execution_instruction', 'send_authorization', 'send_exchange', 'reservation', 'outbox']
        .map((t) => rowsAsBefore(t, db))),
      balances: await nonZero(w.book, db),
    });
    const steps = async () => {
      const { payments } = await w.gateway.call<GatewayWork>('dispatch_work', { p_perimeter_id: w.perimeter, p_left_after_seconds: 0 });
      return payments.map((p) => `${Object.keys(made).find((name) => made[name]!.instruction_id === p.instruction_id)}: ${p.next_action}`).sort();
    };
    const [before, waits] = [await facts(), await steps()];
    assert.deepEqual(waits, ['committed: SEND', 'doubt: SEND_AGAIN', 'held: SEND', 'taken: REPORT']);

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0079_never_arrived');
    assert.deepEqual([await facts(), await steps()], [before, [waits[0], waits[1], waits[2], 'lost: CLOSE', waits[3]]]);
    const lost = made.lost!;
    await w.gateway.call('close_sends', [lost.instruction_id, ['send-key-lost'], false]);
    await w.evidence.call('record_not_found', [w.perimeter, lost.provider_execution_id, INTEGRATION, await dbTime(db), sha('nothing')]);
    await hoursPass(w, 2, db, lost.instruction_id);
    const { rows: lines } = await db.query<StatementLine>(
      'SELECT movement_ref, event_type, direction, amount::text FROM vr.recorded_movement WHERE perimeter_id = $1', [w.perimeter]);
    const from = new Date(Date.now() - 3 * 86_400_000).toISOString();
    assert.equal((await compareStatement(w, await exportStatement(w, lines, { from, db }))).state, 'MATCHED');
    await w.recon.call('recognize_not_received', [lost.instruction_id]);
    assert.deepEqual([(await orderStates(db, lost.order_id)).order, await steps()], ['NOT_EXECUTED', waits]);
    // The one that is not over yet goes out again under its next key.
    await w.gateway.call('authorize_send', [made.doubt!.instruction_id, 'send-key-next']);
    await assertBookIntegrity(w.book, db);
  });

  test('0077 applies over payments and requests that have left: the gateway shows them from then on, and a loss that it sees stops the merchant',
    async () => {
      const database = await databaseAt('vr_upgrade', '0076');
      const db = adminFor(database);
      const w = await merchantWorld({ database });
      await prefund(w, '1000');
      const [sent, open, asked] = [await payout(w, { amount: '10' }), await payout(w, { amount: '10' }), await askPlayer(w)];
      await dispatch(w, sent.instruction_id);
      await w.gateway.call('dispatch_collection', [asked.intent_id, `send-${uid()}`]);
      await w.ops.call('pause_tenant', ['the bank is closed']);
      const rows = () => Promise.all(['tenant', 'collection_intent', 'payment_order', 'execution_instruction'].map((t) => rowsAsBefore(t, db)));
      const before = await rows();

      assert.equal((await migrate({ ...migrator, database })).applied[0], '0077_restore_noticed');
      assert.deepEqual(await rows(), before);
      const { checkerB } = await financeFor(w.tenant, database);
      await approveResume(checkerB, await proposeResume(w)); // a stop from before it is lifted as before
      const shows = async (...left: object[]) => {
        const x = await w.gateway.call<{ known: boolean; show_earlier: boolean }>('check_sends', [w.perimeter, JSON.stringify(left)]);
        return [x.known, x.show_earlier];
      };
      const payment = (p: { instruction_id: string }) => ({ kind: 'PAYMENT', id: p.instruction_id, epoch: '1' });
      const all = [payment(sent), { kind: 'REQUEST', id: asked.intent_id, epoch: '1' }];
      assert.deepEqual([await shows(...all), await shows(...all, payment(open))], [[true, false], [false, true]]);
      await rejectsWith(proposeResume(w), 'VR423', /before a recovery has made up for it/);
      await assertBookIntegrity(w.book, db);
    });

  test('0075 applies over payments with and without a request: one waits for two people if its payer had been asked before it came', async () => {
    const database = await databaseAt('vr_upgrade', '0074');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    const send = (x: Asked) => w.gateway.call('dispatch_collection', [x.intent_id, `send-${uid()}`]);
    const [answered, open, unsent, back] = [await askPlayer(w), await askPlayer(w), await askPlayer(w), await askPlayer(w)];
    for (const x of [answered, open]) await send(x);
    await w.api.call('cancel_collection', [back.intent_id]);
    await w.recon.call('recognize_collection', [await observe(w, { assertion: 'COLLECTION_CREDIT', amount: '100', movementRef: `credit-${uid()}`,
      payerRef: answered.payer, providerExecutionId: answered.provider_execution_id })]);
    const waits = await nameless(w, open);
    for (const x of [answered, unsent, back]) await nameless(w, x);
    await collect(w, '500'); // from somebody who was asked for nothing
    await send(unsent);
    const facts = async () => [await rowsAsBefore('collection', db), await rowsAsBefore('collection_intent', db), await rowsAsBefore('intent_day', db)];
    const before = await facts();

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0075_matched_by_people');
    assert.deepEqual(await facts(), before);
    const unmatched = async () => (await w.ops.call<{ books: BookOfWork[] }>('work_queue', [])).books[0]!.items
      .filter((i) => i.queue === 'UNMATCHED').map((i) => i.subject_id);
    assert.deepEqual(await unmatched(), [waits]);
    const f = await financeFor(w.tenant, database);
    await approveMatch(f.checkerB, await proposeMatch(f.makerA, waits, open.intent_id));
    assert.deepEqual([await unmatched(), (await w.api.call<IntentTold>('collection_intent_status', [open.intent_id])).status], [[], 'PAID']);
    await assertBookIntegrity(w.book, db);
  });

  test('0074 applies over requests to players in every state: what nobody has answered waits for somebody since its time was over, and is closed',
    async () => {
      const database = await databaseAt('vr_upgrade', '0073');
      const db = adminFor(database);
      const w = await merchantWorld({ database });
      const made: Record<string, Asked> = {};
      for (const name of ['new', 'late', 'asked', 'doubt', 'open', 'back', 'refused', 'paid']) made[name] = await askPlayer(w);
      for (const name of ['asked', 'doubt', 'open', 'refused', 'paid']) {
        await w.gateway.call('dispatch_collection', [made[name]!.intent_id, `send-${uid()}`]);
      }
      await w.gateway.call('record_collection_outcome', [made.doubt!.intent_id, 'UNKNOWN']);
      await w.api.call('cancel_collection', [made.back!.intent_id]);
      await notExecuted(w, made.refused!.provider_execution_id);
      await w.recon.call('recognize_collection', [await observe(w, { assertion: 'COLLECTION_CREDIT', amount: '100', movementRef: `credit-${uid()}`,
        payerRef: made.paid!.payer, providerExecutionId: made.paid!.provider_execution_id })]);
      for (const name of ['late', 'asked', 'doubt']) await timeOver(made[name]!, 60, db);
      const before = await rowsAsBefore('collection_intent', db);

      assert.equal((await migrate({ ...migrator, database })).applied[0], '0074_closed_requests');
      assert.deepEqual([before.length, await rowsAsBefore('collection_intent', db)], [8, before]);
      const waits = async () => (await w.ops.call<{ books: BookOfWork[] }>('work_queue', { p_review_seconds: 30 })).books[0]!.items
        .filter((i) => i.queue === 'REQUEST')
        .map((i) => `${Object.keys(made).find((name) => made[name]!.intent_id === i.subject_id)}: ${i.owner} ${i.next_action}`).sort();
      assert.deepEqual(await waits(), ['asked: operations INVESTIGATE', 'doubt: operations INVESTIGATE', 'late: gateway EXPIRE']);
      await w.ops.call('close_collection', [made.doubt!.intent_id, 'the processor knows nothing of it']);
      assert.deepEqual(await waits(), ['asked: operations INVESTIGATE', 'late: gateway EXPIRE']);
      await assertBookIntegrity(w.book, db);
    });

  test('0073 applies over requests to players in every state, with what came for them: the merchant finds each of them, and every day has '
     + 'them all', async () => {
    const database = await databaseAt('vr_upgrade', '0072');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    const asks = (amount: string) => askPlayer(w, { amount });
    const send = (x: Asked) => w.gateway.call('dispatch_collection', [x.intent_id, `send-${uid()}`]);
    const pays = async (x: Asked, amount: string) => w.recon.call<{ collection_id: string }>('recognize_collection', [await observe(w, {
      assertion: 'COLLECTION_CREDIT', amount, movementRef: `collection-${uid()}`, payerRef: x.payer, providerExecutionId: x.provider_execution_id })]);
    const [waits, back, asked, lost, refused, paid, twice] = [await asks('1'), await asks('2'), await asks('4'), await asks('8'), await asks('16'),
      await asks('32'), await asks('64')];
    await w.api.call('cancel_collection', [back.intent_id]);
    for (const x of [asked, lost, refused, paid, twice]) await send(x);
    await w.gateway.call('record_collection_outcome', [lost.intent_id, 'UNKNOWN']);
    await notExecuted(w, refused.provider_execution_id);
    await pays(paid, '30');
    for (const amount of ['64', '64']) await pays(twice, amount);
    await collect(w, '500'); // a payment that names no request
    const before = await rowsAsBefore('collection_intent', db);
    assert.equal(before.length, 7);

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0073_requests_listed');
    assert.deepEqual(await rowsAsBefore('collection_intent', db), before);
    const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
    const figures = async () => (await w.api.call<{ books: BookFigures[] }>('payment_figures', [day(1), day(0)])).books[0]!.requests;
    const told = (x: RequestFigures) => REQUEST_FIGURES.filter((k) => x[k].requests).map((k) => `${k} ${x[k].requests}: ${x[k].amount}`);
    assert.deepEqual(told(await figures()), ['accepted 7: 127', 'cancelled 1: 2', 'waiting 1: 1', 'asked 5: 124', 'paid 2: 96', 'not_paid 1: 16',
      'unclear 2: 12', 'received 3: 158', 'not_compared 2: 96']);
    assert.equal((await w.api.call<Page>('merchant_payments', [w.book, 'REQUEST'])).payments.length, 7);
    await assertBookIntegrity(w.book, db);
    const lines = (await db.query<{ l: StatementLine }>(
      `SELECT jsonb_strip_nulls(jsonb_build_object('movement_ref', movement_ref, 'event_type', event_type, 'direction', direction,
                                                   'amount', amount::text, 'related_ref', related_ref)) AS l
         FROM vr.recorded_movement WHERE perimeter_id = $1 ORDER BY received_at`, [w.perimeter])).rows.map((r) => r.l);
    await compareStatement(w, await exportStatement(w, lines, { db }));
    assert.deepEqual((await figures()).matched, { requests: 2, amount: '96' }, 'what came before says until when the statements have to reach');
    await pays(waits, '1');
    assert.deepEqual((await figures()).paid, { requests: 3, amount: '97' });
    await assertBookIntegrity(w.book, db);
  });

  test('0063 applies over payments of every kind, and the merchant finds each of them in its list', async () => {
    const database = await databaseAt('vr_upgrade', '0062');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    await prefund(w, '10000');
    const c = await collect(w, '500');
    for (let i = 0; i < 9; i++) await payoutFee(w, { amount: '100', feeCap: '50', fee: '40' });
    await w.api.call('accept_refund', [`idem-${uid()}`, `refund-${uid()}`, c.collectionId, '200', '0']);
    const d = await approveDestination(w, await financeFor(w.tenant, database));
    await settleTo(w, d.destination_id, '300', { f: await financeFor(w.tenant, database) });

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0063_merchant_lists');
    const listed = async (kind: string) => (await w.api.call<Page>('merchant_payments', [w.book, kind])).payments.length;
    assert.deepEqual([await listed('PAYOUT'), await listed('REFUND'), await listed('COLLECTION'), await listed('SETTLEMENT')], [9, 1, 1, 1]);
    await payout(w, { amount: '100' });
    await assertBookIntegrity(w.book, db);
  });

  test('0062 applies over settlements and returned payments in every state: none of them changes, and what is on its way to the bank can '
     + 'come back', async () => {
    const database = await databaseAt('vr_upgrade', '0061');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    const f = await financeFor(w.tenant, database);
    await prefund(w, '10000');
    const d = await approveDestination(w, f);
    const batch = async (...amounts: string[]) => {
      const p = await proposeBatch(f.makerA, w.book, d.destination_id, amounts);
      await approveBatch(f.checkerB, p);
      return p;
    };
    const sent = async (...amounts: string[]) => {
      const p = await batch(...amounts);
      return commitBatch(w.ops, p.proposal_id, p.payload_digest);
    };
    const arrives = async (obligation: string, amount: string) => {
      const { receipt_id } = await w.recon.call<{ receipt_id: string }>('register_bank_receipt',
        [await observe(w, { source: 'BANK', assertion: 'BANK_CREDIT', amount, movementRef: `bank-${uid()}` })]);
      await w.recon.call('allocate_receipt', [receipt_id, obligation, amount, `alloc-${uid()}`]);
    };
    // One that is only approved, one that nothing has come of, one of which a part arrived, and one that arrived whole.
    const [approved, open, partly, whole] = [await batch('10'), await sent('300', '200'), await sent('100', '50'), await sent('70')];
    await arrives(partly.lines[0]!.obligation_id, '100');
    await arrives(partly.lines[1]!.obligation_id, '20');
    await arrives(whole.lines[0]!.obligation_id, '70');
    const states = ['VALIDATING', 'POSTED', 'REJECTED_EVIDENCE'];
    for (const s of states) {
      const back = await reportReturn(w, await executedPayout(w, '80'), { source: 'STATEMENT' });
      if (s === 'POSTED') {
        const p = await f.makerA.call<Proposed>('propose_payment_reversal', [back.reversal_id, 'the network gave it back', 600]);
        await f.checkerB.call('approve_payment_reversal', [p.proposal_id, p.payload_digest]);
      } else if (s === 'REJECTED_EVIDENCE') await f.checkerB.call('reject_reversal_evidence', [back.reversal_id, 'another payment']);
    }
    const kept = async () => Promise.all([...['settlement_batch', 'obligation', 'payment_reversal', 'journal'].map((t) => rowsAsBefore(t, db)),
                                          nonZero(w.book, db)]);
    const before = await kept();
    const statesOf = async (table: string) => (await rowsAsBefore(table, db)).map((r) => r.x.state).sort();
    assert.deepEqual([await statesOf('settlement_batch'), await statesOf('payment_reversal')],
      [['APPROVED', 'COMMITTED', 'PARTIAL', 'RECEIVED'], [...states].sort()]);

    assert.equal((await migrate({ ...migrator, database })).applied[0], '0062_returned_settlement');
    assert.deepEqual(await kept(), before);
    await assertBookIntegrity(w.book, db);
    const batchOf = async (id: string) => Object.values(await row(
      'SELECT state, discharged_total::text, returned_total::text FROM vr.settlement_batch WHERE batch_id = $1', [id], db));
    await rejectsWith(reportSettlementReturn(w, whole.lines[0]!.obligation_id, '1'), 'VR412', /of 70, 70 arrived/);
    for (const [line, amount] of [[open.lines[0]!, '300'], [partly.lines[1]!, '30']] as const) {
      await returnSettlement(w, f, line.obligation_id, amount);
    }
    assert.deepEqual([await batchOf(open.batch_id), await batchOf(partly.batch_id), await batchOf(whole.batch_id)],
      [['COMMITTED', '0', '300'], ['FAILED_PROVEN', '120', '30'], ['RECEIVED', '70', '0']]);
    // What was approved before the migration settles after it.
    assert.equal((await commitBatch(w.ops, approved.proposal_id, approved.payload_digest)).state, 'COMMITTED');
    await assertBookIntegrity(w.book, db);
  });

  test('the migrator cannot act as the owner without SET ROLE and is not privileged', async () => {
    const r = await admin.query<{ rolsuper: boolean; rolbypassrls: boolean; rolinherit: boolean; rolcreaterole: boolean }>(
      `SELECT rolsuper, rolbypassrls, rolinherit, rolcreaterole FROM pg_roles WHERE rolname = 'vr_migrator'`);
    assert.deepEqual(r.rows[0], { rolsuper: false, rolbypassrls: false, rolinherit: false, rolcreaterole: false });
    const groups = await admin.query<{ rolname: string; rolcanlogin: boolean }>(
      `SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname = ANY($1) ORDER BY rolname`, [PURPOSES.map(purposeGroup)]);
    assert.equal(groups.rowCount, PURPOSES.length);
    assert.ok(groups.rows.every((g) => !g.rolcanlogin), 'purpose groups cannot log in');
  });

  // 0007 checks these when it is applied; this repeats them over the whole catalog after the last
  // migration, so objects added later are covered too.
  test('catalog security invariants hold', async () => {
    const q = async (sql: string) => (await admin.query(sql)).rows;
    assert.deepEqual(await q(`
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'vr' AND c.relkind = 'r' AND c.relname <> 'login_binding'
         AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
         AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`), [], 'forced RLS on every tenant table');
    assert.deepEqual(await q(`
      SELECT p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname IN ('vr', 'vr_api') AND has_function_privilege('public', p.oid, 'EXECUTE')`), [], 'nothing executable by PUBLIC');
    assert.deepEqual(await q(`
      SELECT p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE (n.nspname = 'vr_api' AND NOT p.prosecdef)
          OR (n.nspname IN ('vr', 'vr_api') AND NOT coalesce('search_path=pg_catalog, pg_temp' = ANY (p.proconfig), false))`), [],
      'every command is SECURITY DEFINER and every kernel function pins its search_path');
    assert.deepEqual(await q(`
      SELECT c.relname::text AS object FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('vr', 'vr_api') AND c.relowner <> 'vr_owner'::regrole
      UNION ALL
      SELECT p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname IN ('vr', 'vr_api') AND p.proowner <> 'vr_owner'::regrole`), [], 'vr_owner owns every kernel object');
    assert.deepEqual(await q(`SELECT nspname FROM pg_namespace WHERE nspname = 'public'`), [], 'no public schema');
    assert.deepEqual(await q(`
      SELECT g.rolname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace CROSS JOIN pg_roles g
       WHERE n.nspname IN ('vr', 'vr_meta') AND c.relkind IN ('r', 'p', 'v') AND g.rolname LIKE 'vr\\_rt\\_%'
         AND (has_table_privilege(g.oid, c.oid, 'INSERT') OR has_table_privilege(g.oid, c.oid, 'UPDATE')
              OR has_table_privilege(g.oid, c.oid, 'DELETE') OR has_table_privilege(g.oid, c.oid, 'TRUNCATE'))`), [],
      'no runtime group can write a table');
    assert.deepEqual(await q(`
      SELECT c.relname FROM pg_class c
       WHERE c.relnamespace = 'vr'::regnamespace AND c.relkind = 'r' AND c.relrowsecurity
         AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'api_read_scope'
                            AND NOT p.polpermissive AND p.polcmd = 'r')`), [],
      'an api login reads a table with row-level security only with the read scope (0022)');
    assert.deepEqual(await q(`SELECT g.rolname AS group, i.table, i.column FROM (${IDENTITY_COLUMNS_SQL}) i
                                CROSS JOIN (VALUES ('vr_rt_api'), ('vr_rt_gateway'), ('vr_rt_evidence'),
                                                   ('vr_rt_reconciliation')) AS g (rolname)
                               WHERE has_column_privilege(g.rolname, i.relid, i.attnum, 'SELECT')`),
      [], 'no merchant-facing or service login reads a login or a person');
    // Staff read whole rows: there is something to hide, and the check above sees it.
    assert.ok((await q(`SELECT 1 FROM (${IDENTITY_COLUMNS_SQL}) i
                         WHERE has_column_privilege('vr_rt_finance', i.relid, i.attnum, 'SELECT')`)).length > 0,
      'finance reads the identity columns');
    const commands = await q(`
      SELECT p.proname::text AS proname, array_agg(g.rolname::text ORDER BY g.rolname) AS groups
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace CROSS JOIN pg_roles g
       WHERE n.nspname = 'vr_api' AND g.rolname LIKE 'vr\\_rt\\_%' AND has_function_privilege(g.oid, p.oid, 'EXECUTE')
       GROUP BY p.proname`);
    const shared = commands.filter((c) => (c.groups as string[]).length !== 1);
    assert.deepEqual(shared, [], 'each command belongs to exactly one purpose');
    // A new command without a grant would be missing above; one the client does not know is unusable.
    const declared = (await q(`SELECT p.proname::text AS proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                                WHERE n.nspname = 'vr_api' ORDER BY 1`)).map((c) => c.proname as string);
    assert.deepEqual(commands.map((c) => c.proname as string).sort(), declared, 'every command is callable by a purpose');
    assert.deepEqual([...COMMANDS].sort(), declared, 'the kernel client knows exactly the database commands');
  });
});
