// Restore from backup: runbook RB05 and the foundation's bounded snapshot-gap proof.
//
// A primary database is copied at one instant: that copy is the backup. Afterwards the primary
// commits a dispatch and an execution, and accepts and dispatches one more order. Then it is
// lost, and the backup is restored. In the restored database:
//   - the order that survives the snapshot is reconstructed from its dispatch receipt under its
//     original ids and recognition keys, and its execution is recognised as that order's;
//   - nothing restored is released, dispatched or sent while the receipt inventory is open, and
//     no tenant resumes, although a resume may be proposed;
//   - the order accepted after the backup is missing. Its receipt and its debit fail closed
//     (frozen perimeter, incident, exception) pending an approved reconstruction;
//   - once the inventory is complete, holds without a receipt are released and tenants resume
//     one by one, each on two people's approval (0013). Old instructions stay fenced by the epoch.
//     The perimeter with the gap stays frozen: an approval cannot unfreeze it.
// A settlement batch names the epoch it was proposed under (0030), so a restored one settles nothing either: the
// primary may have committed it, or finance cancelled it there, after the backup. Every other proposal names it too
// (0031), so one that was rejected or withdrawn after the backup is not approved now. The backup also brings back a
// destination revoked since and limits lowered since; the resume shows both to the two people who approve it.
//
// Receipts are controlled test inputs that stand in for the independent receipt store. Nothing
// here proves real storage, signatures, a provider or an infrastructure restore. The primary is
// a copy of the database under test, so an unsafe variant's edit is present here as well.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type pg from 'pg';
import { migrate } from '../../db/migrate.ts';
import type { Command, Kernel } from '../../modules/finance/kernel.ts';
import {
  adminFor, approveBatch, approveDestination, approveResume, assertBookIntegrity, commitBatch, copyDatabase, dispatch,
  dropDatabase, executed, financeFor, invoiceState, limitsOf, limitsWorld, lowerLimits, merchantWorld, nonZero, observe,
  payout, PAYOUT_LIMITS, platformWorld, prefund, proposeBatch, proposeCorrection, proposeDestination, proposeLimits,
  proposeResume, proposeReversal, proposeUnfreeze, provisioner, rejectsWith, row, scalar, sleep, state, uid, worldIn,
  type BatchProposal, type ControlProposal, type Proposed, type TenantExposure,
} from './harness.ts';

/** What the gateway writes to the independent receipt store before it sends. */
type Receipt = {
  p_receipt_ref: string;
  p_perimeter_id: string;
  p_order_id: string;
  p_instruction_id: string;
  p_provider_execution_id: string;
  p_amount: string;
  p_payload_digest: string;
  p_authorization_epoch: string;
};

async function receiptFor(db: pg.Pool, instructionId: string): Promise<Receipt> {
  const i = await row<{ order_id: string; perimeter_id: string; provider_execution_id: string; amount: string;
                        payload_digest: string; authorization_epoch: string }>(
    `SELECT order_id, perimeter_id, provider_execution_id, amount::text AS amount, payload_digest,
            authorization_epoch::text AS authorization_epoch
       FROM vr.execution_instruction WHERE instruction_id = $1`, [instructionId], db);
  return {
    p_receipt_ref: `receipt-${uid()}`, p_perimeter_id: i.perimeter_id, p_order_id: i.order_id,
    p_instruction_id: instructionId, p_provider_execution_id: i.provider_execution_id, p_amount: i.amount,
    p_payload_digest: i.payload_digest, p_authorization_epoch: i.authorization_epoch,
  };
}

/** An order's journals as the ledger identifies them: kind, recognition key, payload. */
async function journalsOf(db: pg.Pool, orderId: string): Promise<string[]> {
  const r = await db.query<{ j: string }>(
    `SELECT journal_kind || ' ' || recognition_key || ' ' || payload_hash AS j FROM vr.journal
      WHERE order_id = $1 ORDER BY db_seq`, [orderId]);
  return r.rows.map((x) => x.j);
}

async function states(db: pg.Pool, orderId: string): Promise<Record<string, string>> {
  return row<Record<string, string>>(`SELECT o.state AS "order", i.state AS instruction, r.principal_state AS principal
                FROM vr.payment_order o JOIN vr.execution_instruction i USING (order_id) JOIN vr.reservation r USING (order_id)
               WHERE o.order_id = $1`, [orderId], db);
}

async function untilExpired(db: pg.Pool, reservationId: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (await scalar<boolean>('SELECT now() >= expires_at FROM vr.reservation WHERE reservation_id = $1', [reservationId], db)) {
      return;
    }
    await sleep(50);
  }
  assert.fail('the hold did not expire');
}

const migrator = (database: string) => ({
  host: state.host, port: state.port, database, user: 'vr_migrator', password: state.migratorPassword,
});

describe('restore from backup', () => {
  test('receipts rebuild surviving orders under their original identities; a missing order fails closed; '
     + 'nothing restored is released or sent before the inventory completes', async () => {
    // --- The primary: two funded merchants and three orders accepted before the backup ---------
    const primary = await copyDatabase('vr_primary');
    const m1 = await merchantWorld({ database: primary });
    const m2 = await merchantWorld({ database: primary });
    await prefund(m1, '10000');
    await prefund(m2, '5000');
    const a = await payout(m1, { amount: '1500', feeCap: '20' });                  // dispatched after the backup
    const c = await payout(m1, { amount: '700', feeCap: '10', holdSeconds: 1 });   // never dispatched
    const e = await payout(m2, { amount: '400', feeCap: '5' });                    // never dispatched

    // --- The backup ------------------------------------------------------------------------------
    const backup = await copyDatabase('vr_backup', primary);

    // --- After the backup the primary moves on, and is then lost --------------------------------
    const store: Receipt[] = []; // the independent receipt store: written before every send
    store.push(await receiptFor(adminFor(primary), a.instruction_id));
    await dispatch(m1, a.instruction_id, 'ACKNOWLEDGED');
    const execA = `exec-${uid()}`;
    assert.equal((await executed(m1, a.provider_execution_id, '1500', { movementRef: execA })).outcome, 'EXECUTED');
    const b = await payout(m1, { amount: '900', feeCap: '15' });                   // accepted after the backup
    store.push(await receiptFor(adminFor(primary), b.instruction_id));
    await dispatch(m1, b.instruction_id, 'UNKNOWN');                               // its result comes after the loss
    const [receiptA, receiptB] = store as [Receipt, Receipt];
    const primaryJournalsOfA = await journalsOf(adminFor(primary), a.order_id);
    assert.equal(primaryJournalsOfA.length, 3, 'reserve, dispatch and execution');
    await dropDatabase(primary);

    // --- Restore: migrations, journals, and what the backup holds --------------------------------
    assert.deepEqual((await migrate(migrator(backup))).applied, [], 'the restored schema is the migrated one, no drift');
    const db = adminFor(backup);
    await assertBookIntegrity(m1.book, db);
    await assertBookIntegrity(m2.book, db);
    assert.deepEqual(await states(db, a.order_id), { order: 'RESERVED', instruction: 'PREPARED', principal: 'HELD' },
      'A survives the snapshot; its dispatch and result do not');
    assert.equal(await scalar<number>('SELECT count(*)::int FROM vr.payment_order WHERE order_id = $1', [b.order_id], db), 0,
      'B was accepted after the backup');

    // New credentials for the restored deployment, then the recovery: new epoch, every tenant paused.
    const [r1, r2] = [await worldIn(m1, backup), await worldIn(m2, backup)];
    const prov = await provisioner(backup);
    const epochBefore = Number(await scalar('SELECT current_epoch FROM vr.authority_epoch', [], db));
    const recovery = await prov.call<{ recovery_id: string; recovery_epoch: number; paused_tenants: number }>(
      'prov_begin_recovery', ['primary lost; restored from the last backup']);
    assert.equal(recovery.recovery_epoch, epochBefore + 1);
    assert.ok(recovery.paused_tenants >= 2);
    await rejectsWith(prov.call('prov_begin_recovery', ['again']), 'VR409');

    // --- While the receipt inventory is open, nothing restored moves -----------------------------
    await rejectsWith(r1.gateway.call('commit_dispatch', [a.instruction_id]), 'VR423', /paused/);
    await rejectsWith(r1.gateway.call('authorize_send', [a.instruction_id]), 'VR412', /not PREPARED/);
    await rejectsWith(r1.api.call('cancel_order', [a.order_id]), 'VR423', /restored from a backup/);
    await untilExpired(db, c.reservation_id);
    await rejectsWith(r1.gateway.call('expire_hold', [c.instruction_id]), 'VR423', /restored from a backup/);
    await rejectsWith(r2.api.call('cancel_order', [e.order_id]), 'VR423', /restored from a backup/);
    await rejectsWith(payout(r2, { amount: '100' }), 'VR423', /paused/);
    // A resume may be proposed, but no second person can approve it while the inventory is open.
    const [f1, f2] = [await financeFor(m1.tenant, backup), await financeFor(m2.tenant, backup)];
    const resumeM2 = await proposeResume(r2);
    await rejectsWith(approveResume(f2.checkerB, resumeM2), 'VR423', /recovery is open/);
    // The provider's status for A arrives before A's receipt: recorded, not yet recognised.
    const obsA = await observe(r1, {
      assertion: 'EXECUTED', amount: '1500', providerExecutionId: a.provider_execution_id, movementRef: execA,
      source: 'STATUS_QUERY',
    });
    await rejectsWith(r1.recon.call('recognize_execution', [obsA]), 'VR412', /receipt is reconstructed first/);
    assert.deepEqual(await states(db, a.order_id), { order: 'RESERVED', instruction: 'PREPARED', principal: 'HELD' });

    // --- A's receipt: the dispatch is rebuilt under the original identity ------------------------
    const outA = await r1.recon.call<{ outcome: string; order_id: string; replayed: boolean }>('reconstruct_dispatch', receiptA);
    assert.deepEqual([outA.outcome, outA.order_id, outA.replayed], ['RECONSTRUCTED', a.order_id, false]);
    assert.deepEqual(await states(db, a.order_id), { order: 'UNKNOWN', instruction: 'UNKNOWN', principal: 'IN_FLIGHT' },
      'possibly sent: held in flight until external evidence');
    assert.equal((await r1.recon.call<{ replayed: boolean }>('reconstruct_dispatch', receiptA)).replayed, true);
    await rejectsWith(r1.recon.call('reconstruct_dispatch', { ...receiptA, p_amount: '1499' }), 'VR409');
    await rejectsWith(r1.gateway.call('authorize_send', [a.instruction_id]), 'VR412', /not UNKNOWN/);

    // The evidence recorded earlier is now A's execution, and A's ledger equals the lost primary's:
    // same journals, same recognition keys, same payloads.
    const recA = await r1.recon.call<{ outcome: string; order_id: string }>('recognize_execution', [obsA]);
    assert.deepEqual([recA.outcome, recA.order_id], ['EXECUTED', a.order_id]);
    assert.deepEqual(await journalsOf(db, a.order_id), primaryJournalsOfA);

    // --- B's receipt and debit: the backup does not hold B, so both fail closed ------------------
    const outB = await r1.recon.call<{ outcome: string; book_frozen: boolean }>('reconstruct_dispatch', receiptB);
    assert.deepEqual([outB.outcome, outB.book_frozen], ['MISSING_IDENTITY', true]);
    assert.deepEqual(await row('SELECT restriction_state, restriction_reason FROM vr.book WHERE book_id = $1', [m1.book], db),
      { restriction_state: 'FROZEN', restriction_reason: 'RECOVERY_MISSING_IDENTITY' });
    assert.equal(await scalar(
      `SELECT amount::text FROM vr.financial_incident WHERE book_id = $1 AND kind = 'RECOVERY_MISSING_IDENTITY'`, [m1.book], db),
      '900');
    const debitB = await executed(r1, b.provider_execution_id, '900', { source: 'STATEMENT' });
    assert.equal(debitB.outcome, 'UNKNOWN_IDENTITY_DEBIT', 'recorded as an exception, never as a reinvented order');
    assert.equal(await scalar<number>('SELECT count(*)::int FROM vr.payment_order WHERE order_id = $1', [b.order_id], db), 0);

    // Each tenant sees its own receipts; the recovery authority sees them all.
    const receipts = async (pool: pg.Pool) =>
      Number((await pool.query<{ n: string }>('SELECT count(*) AS n FROM vr.recovery_receipt')).rows[0]!.n);
    assert.deepEqual([await receipts(r1.recon.pool), await receipts(r2.recon.pool)], [2, 0]);

    // --- The inventory completes only with every listed receipt presented ------------------------
    await rejectsWith(prov.call('prov_complete_recovery_inventory', [recovery.recovery_id, 3]), 'VR412',
      /listed 3 receipts for the gap and 2 were presented/);
    await rejectsWith(approveResume(f2.checkerB, resumeM2), 'VR423', /recovery is open/);
    const done = await prov.call<{ outcomes: Record<string, number> }>('prov_complete_recovery_inventory',
      [recovery.recovery_id, 2]);
    assert.deepEqual(done.outcomes, { RECONSTRUCTED: 1, MISSING_IDENTITY: 1 });

    // A hold without a receipt was never sent: now it may be released.
    assert.equal((await r1.gateway.call<{ state: string }>('expire_hold', [c.instruction_id])).state,
      'CANCELLED_BEFORE_DISPATCH');
    // Per-account resume, by two people. The proposal made during the inventory still describes m2,
    // so it applies now. m2 works again, but its restored instruction stays fenced by the epoch.
    await approveResume(f2.checkerB, resumeM2);
    await rejectsWith(r2.gateway.call('commit_dispatch', [e.instruction_id]), 'VR423', /older|current epoch is/);
    assert.equal((await r2.api.call<{ state: string }>('cancel_order', [e.order_id])).state, 'CANCELLED');
    const f = await payout(r2, { amount: '250', feeCap: '5' });
    await dispatch(r2, f.instruction_id, 'ACKNOWLEDGED');
    // m1 resumes too, but its perimeter stays frozen until B gets an approved reconstruction, which
    // P0 does not implement: two people cannot unfreeze it.
    await approveResume(f1.checkerB, await proposeResume(r1));
    await rejectsWith(payout(r1, { amount: '100' }), 'VR423', /frozen/);
    await rejectsWith(proposeUnfreeze(r1), 'VR423', /RECOVERY_MISSING_IDENTITY.*approved reconstruction/);

    // --- The restored books ----------------------------------------------------------------------
    await assertBookIntegrity(m1.book, db);
    await assertBookIntegrity(m2.book, db);
    // m1: A executed (1500); A's fee cap still held (20); C released; B's 900 debit held as an
    // exception (X900) against cash, while the merchant's claim (M200) survives as disputed.
    assert.deepEqual(await nonZero(m1.book, db), { P100: 7580n, P120: 20n, M200: 8480n, M220: 20n, X900: 900n });
    // m2: E released; F (250 + 5) reserved and in flight under the new epoch.
    assert.deepEqual(await nonZero(m2.book, db), { P100: 4745n, P120: 5n, P130: 250n, M200: 4745n, M220: 5n, M230: 250n });
  });

  test('a receipt is checked against the backup: a contradiction freezes, a reused reference conflicts, '
     + 'and receipts are taken only during an open recovery and only for older authority', async () => {
    const restored = await copyDatabase('vr_restored');
    const w = await merchantWorld({ database: restored });
    await prefund(w, '3000');
    const g = await payout(w, { amount: '300', feeCap: '3' });
    const h = await payout(w, { amount: '200', feeCap: '2' });
    const db = adminFor(restored);
    const [receiptG, receiptH] = [await receiptFor(db, g.instruction_id), await receiptFor(db, h.instruction_id)];
    const prov = await provisioner(restored);

    await rejectsWith(w.recon.call('reconstruct_dispatch', receiptG), 'VR412', /no recovery is open/);
    const recovery = await prov.call<{ recovery_id: string; recovery_epoch: number }>('prov_begin_recovery', ['drill']);
    await rejectsWith(w.recon.call('reconstruct_dispatch', { ...receiptG, p_authorization_epoch: String(recovery.recovery_epoch) }),
      'VR422', /older authority epoch/);
    await rejectsWith(w.recon.call('reconstruct_dispatch', { ...receiptG, p_payload_digest: 'f'.repeat(63) }), 'VR422');
    await rejectsWith(w.recon.call('reconstruct_dispatch', { ...receiptG, p_amount: '-1' }), 'VR422');

    // G's instruction under H's provider identity contradicts the backup.
    const forged = { ...receiptG, p_receipt_ref: `receipt-${uid()}`, p_provider_execution_id: receiptH.p_provider_execution_id };
    const conflict = await w.recon.call<{ outcome: string; book_frozen: boolean }>('reconstruct_dispatch', forged);
    assert.deepEqual([conflict.outcome, conflict.book_frozen], ['CONFLICT', true]);
    assert.equal(await scalar(
      `SELECT order_id::text FROM vr.financial_incident WHERE book_id = $1 AND kind = 'RECOVERY_CONFLICT'`, [w.book], db),
      g.order_id);
    assert.deepEqual(await states(db, g.order_id), { order: 'RESERVED', instruction: 'PREPARED', principal: 'HELD' },
      'a contradicting receipt changes nothing but the freeze');

    // The genuine receipt still reconstructs G (recording continues in a frozen perimeter).
    assert.equal((await w.recon.call<{ outcome: string }>('reconstruct_dispatch', receiptG)).outcome, 'RECONSTRUCTED');
    await rejectsWith(w.api.call('cancel_order', [h.order_id]), 'VR423', /restored from a backup/);

    await prov.call('prov_complete_recovery_inventory', [recovery.recovery_id, 2]);
    assert.equal((await prov.call<{ replayed: boolean }>('prov_complete_recovery_inventory', [recovery.recovery_id, 2])).replayed,
      true);
    await rejectsWith(prov.call('prov_complete_recovery_inventory', [recovery.recovery_id, 3]), 'VR409');
    await rejectsWith(w.recon.call('reconstruct_dispatch', receiptH), 'VR412', /no recovery is open/);
    // H had no receipt: it was never sent, and is released now.
    assert.equal((await w.api.call<{ state: string }>('cancel_order', [h.order_id])).state, 'CANCELLED');
    await assertBookIntegrity(w.book, db);
  });

  test('a settlement batch proposed before the recovery settles nothing after it, whatever became of it on the lost '
     + 'primary: finance takes it back, and what is still owed settles through a batch proposed anew', async () => {
    // --- The primary: three batches of one merchant, and a backup before any of them ended ----------------------
    const primary = await copyDatabase('vr_primary');
    const w = await merchantWorld({ database: primary });
    const f = await financeFor(w.tenant, primary);
    await prefund(w, '10000');
    const d = await approveDestination(w, f);
    const propose = (k: Kernel, amounts: string[]) => proposeBatch(k, w.book, d.destination_id, amounts);
    const commit = (k: Kernel, p: BatchProposal) => commitBatch(k, p.proposal_id, p.payload_digest);
    const cancel = (k: Kernel, p: BatchProposal, reason: string) =>
      k.call<{ state: string }>('cancel_settlement_batch', [p.proposal_id, p.payload_digest, reason]);
    const [a, b, c] = [await propose(f.makerA, ['600', '400']), await propose(f.makerA, ['300']),
                       await propose(f.makerA, ['200'])];
    await approveBatch(f.checkerB, a);
    await approveBatch(f.checkerB, b);
    const backup = await copyDatabase('vr_backup', primary);

    // After the backup A is committed, B cancelled, and C approved and committed; then the primary is lost.
    await commit(w.ops, a);
    await cancel(f.checkerB, b, 'the statement behind the batch was wrong');
    await approveBatch(f.checkerB, c);
    await commit(w.ops, c);
    assert.deepEqual(await nonZero(w.book, adminFor(primary)), { P100: 8800n, P140: 1200n, M200: 8800n, M240: 1200n });
    await dropDatabase(primary);

    // --- Restore: the backup holds A and B as approved and C as undecided, and no settlement ---------------------
    assert.deepEqual((await migrate(migrator(backup))).applied, []);
    const db = adminFor(backup);
    const states = () => Promise.all([a, b, c].map((p) => scalar(
      `SELECT coalesce((SELECT b.state FROM vr.settlement_batch b WHERE b.batch_id = $1),
                       (SELECT x.decision FROM vr.approval_consumption x WHERE x.proposal_id = $1), 'undecided')`,
      [p.proposal_id], db)));
    assert.deepEqual(await states(), ['APPROVED', 'APPROVED', 'undecided']);
    const whole = { P100: 10000n, M200: 10000n };
    assert.deepEqual(await nonZero(w.book, db), whole);
    const r = await worldIn(w, backup);
    const g = await financeFor(w.tenant, backup);
    const prov = await provisioner(backup);
    const recovery = await prov.call<{ recovery_id: string; recovery_epoch: number }>('prov_begin_recovery',
      ['primary lost; restored from the last backup']);

    // While the recovery keeps the tenant paused, finance proposes anew what the processor's statement shows was never
    // settled, here B's line. Nothing is committed yet, neither the restored batches nor the new one.
    const anew = await propose(g.makerA, ['300']);
    await approveBatch(g.checkerB, anew);
    for (const p of [a, b, anew]) await rejectsWith(commit(r.ops, p), 'VR423', /paused/);
    await prov.call('prov_complete_recovery_inventory', [recovery.recovery_id, 0]);
    await approveResume(g.checkerB, await proposeResume(r));

    // --- Resumed: the restored batches stay fenced, the new one settles ------------------------------------------
    const older = new RegExp('settlement batch was proposed under authority epoch '
      + `${recovery.recovery_epoch - 1}; current epoch is ${recovery.recovery_epoch}`);
    for (const p of [a, b]) await rejectsWith(commit(r.ops, p), 'VR423', older);
    await rejectsWith(approveBatch(g.checkerB, c), 'VR423', older);
    assert.deepEqual(await states(), ['APPROVED', 'APPROVED', 'undecided']);
    assert.deepEqual(await nonZero(w.book, db), whole);
    // Taking authority away needs no epoch: finance closes them.
    for (const p of [a, b]) await cancel(g.checkerB, p, 'approved before the recovery');
    await g.checkerB.call('reject_settlement_batch', [c.proposal_id, c.payload_digest, 'proposed before the recovery']);
    assert.deepEqual(await states(), ['CANCELLED', 'CANCELLED', 'REJECTED']);
    assert.equal((await commit(r.ops, anew)).state, 'COMMITTED');
    assert.deepEqual(await nonZero(w.book, db), { P100: 9700n, P140: 300n, M200: 9700n, M240: 300n });
    await assertBookIntegrity(w.book, db);
  });

  test('a stop recorded after the backup is lost with the primary: no proposal from before the recovery is approved, and '
     + 'the resume shows the destination, the limits and the batches that came back', async () => {
    // --- The primary: one proposal of each kind, an approved batch, and a backup ----------------------------------
    const primary = await copyDatabase('vr_primary');
    const w = await limitsWorld(primary);
    const f = await financeFor(w.tenant, primary);
    const pw = await platformWorld(primary);
    await prefund(w, '10000');
    const d = await approveDestination(w, f);
    const batch = await proposeBatch(f.makerA, w.book, d.destination_id, ['600']);
    await approveBatch(f.checkerB, batch);
    const correction = await proposeCorrection(w, f.makerA);
    const destination = await proposeDestination(f.makerA, w.book);
    const raise = await proposeLimits(w.ops, w.book, { ...PAYOUT_LIMITS, payout_velocity_amount: '50000' });
    const reversal = await proposeReversal(pw);
    const backup = await copyDatabase('vr_backup', primary);

    // After the backup a person stops each of them, the destination and the limits too; then the primary is lost.
    const stopped = (p: Proposed, reason = 'not justified') => [p.proposal_id, p.payload_digest, reason];
    const revoke = (k: Kernel) => k.call('revoke_settlement_destination', [w.book, 'the account was reported as stolen']);
    const lower = (k: Kernel) => lowerLimits(k, w.book, { ...PAYOUT_LIMITS, payout_velocity_amount: '5000' });
    const cancel = (k: Kernel) => k.call('cancel_settlement_batch', stopped(batch, 'it pays the stolen account'));
    await f.checkerB.call('reject_proposal', stopped(correction));
    await f.makerA.call('withdraw_finance_proposal', stopped(destination));
    await f.checkerB.call('reject_proposal', stopped(raise));
    await pw.checkerB.call('reject_proposal', stopped(reversal));
    await revoke(w.ops);
    await lower(w.ops);
    await cancel(f.checkerB);
    await dropDatabase(primary);

    // --- Restore: each is undecided again, and the recovery's epoch fences it --------------------------------------
    const db = adminFor(backup);
    const r = await worldIn(w, backup);
    const g = await financeFor(w.tenant, backup);
    const corporate = await financeFor(pw.tenant, backup);
    const prov = await provisioner(backup);
    const recovery = await prov.call<{ recovery_id: string; recovery_epoch: number }>('prov_begin_recovery',
      ['primary lost; restored from the last backup']);
    await prov.call('prov_complete_recovery_inventory', [recovery.recovery_id, 0]);
    const unchanged = [await nonZero(w.book, db), await limitsOf(w.book, db)];
    const older = new RegExp(`the proposal was made under authority epoch ${recovery.recovery_epoch - 1}; current epoch is `
      + recovery.recovery_epoch);
    const approve = (k: Kernel, command: Command, p: Proposed) => k.call(command, [p.proposal_id, p.payload_digest]);
    await rejectsWith(approve(g.checkerB, 'approve_prefund_correction', correction), 'VR423', older);
    await rejectsWith(approve(g.checkerB, 'approve_settlement_destination', destination), 'VR423', older);
    await rejectsWith(approve(g.checkerB, 'approve_payout_limits', raise), 'VR423', older);
    await rejectsWith(approve(corporate.checkerB, 'approve_invoice_reversal', reversal), 'VR423', older);
    assert.deepEqual([await nonZero(w.book, db), await limitsOf(w.book, db)], unchanged);
    assert.equal(await invoiceState(reversal.invoice_id, db), 'ISSUED');

    // --- What the backup brought back: the two people see it, and a person stops it again before the resume --------
    const shown = (p: ControlProposal<TenantExposure>) => {
      const [b] = p.exposure.books;
      return [b!.settlement_destination?.version, b!.settlement_destination?.status, b!.payout_limits.payout_velocity_amount,
              b!.approved_batches.map((x) => [x.batch_id, x.authorization_epoch])];
    };
    const asRestored = await proposeResume(r);
    assert.deepEqual(shown(asRestored),
      [1, 'APPROVED', PAYOUT_LIMITS.payout_velocity_amount, [[batch.proposal_id, String(recovery.recovery_epoch - 1)]]]);
    await revoke(r.ops);
    await lower(r.ops);
    await cancel(g.checkerB);
    await rejectsWith(approveResume(g.checkerB, asRestored), 'VR412', /exposure changed/);
    const repeated = await proposeResume(r);
    assert.deepEqual(shown(repeated), [2, 'REVOKED', '5000', []]);
    await approveResume(g.checkerB, repeated);
    // The tenant is open again, and nothing settles to the stolen account.
    await rejectsWith(proposeBatch(g.makerA, w.book, d.destination_id, ['600']), 'VR423',
      /no approved settlement destination in force/);
    await assertBookIntegrity(w.book, db);
    await assertBookIntegrity(pw.book, db);
  });
});
