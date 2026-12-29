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
//     (frozen perimeter, incident) until two people reconstruct it (0035);
//   - once the inventory is complete, holds without a receipt are released and tenants resume
//     one by one, each on two people's approval (0013). Old instructions stay fenced by the epoch.
//     The perimeter with the gap stays frozen until the missing order and its debit are in the ledger.
// A settlement batch names the epoch it was proposed under (0030), so a restored one settles nothing either: the
// primary may have committed it, or finance cancelled it there, after the backup. Every other proposal names it too
// (0031), so one that was rejected or withdrawn after the backup is not approved now. The backup also brings back a
// destination revoked since and limits lowered since; the resume shows both to the two people who approve it. Since
// 0033 it shows them a party role revoked since, an api login narrowed since and a notification channel disabled since,
// and nothing goes out to the tenant's channels before they have approved it. Since 0034 the stops of a role and of a
// login are announced, as that of a channel is, so a receiver outside the lost database knows what had been stopped.
//
// A settlement that did go out after the backup has a receipt too (0032): tests/postgres/settlement-receipts.test.ts.
// The reconstruction of a missing order in detail: tests/postgres/order-reconstruction.test.ts. Of a missing settlement
// batch (0036): tests/postgres/batch-reconstruction.test.ts.
//
// Receipts are controlled test inputs that stand in for the independent receipt store. Nothing
// here proves real storage, signatures, a provider or an infrastructure restore. The primary is
// a copy of the database under test, so an unsafe variant's edit is present here as well.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type pg from 'pg';
import { migrate } from '../../db/migrate.ts';
import type { Command, Kernel } from '../../modules/finance/kernel.ts';
import type { Claimed } from '../../modules/notifications/worker.ts';
import {
  adminFor, apiKey, approveBatch, approveDestination, approveReconstruction, approveResume, approveUnfreeze,
  assertBookIntegrity, collectedAmount, commitBatch, copyDatabase, creditedTotal, dispatch, dispatchReceipt, dropDatabase, executed, feeConsumed,
  financeFor, invoiceState, journalsOf, limitsOf, limitsWorld, loginId, lowerLimits, merchantWorld, nonZero,
  notificationChannel, observe, orderFacts, orderState, orderStates, payout, PAYOUT_LIMITS, platformWorld, prefund, proposeBatch,
  proposeCollectionCorrection, proposeCollectionMatch, proposeCorrection, proposeCreditNote, proposeDebitCorrection, proposeDestination,
  proposeFeeCorrection, proposeLimits, proposePaymentReversal, proposeReconstruction,
  proposeResume, proposeReversal, proposeUnfreeze, provisioner, rejectsWith, resume, returnedAmount, row, scalar, sleep, state, stopsAtCommit, uid,
  waitsForLock, worldIn, type BatchProposal, type ControlProposal, type DispatchReceipt, type MerchantWorld,
  type Proposed, type TenantExposure,
} from './harness.ts';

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

/** What the worker of a tenant claims and would send, as "channel: event type". */
async function claimed(w: MerchantWorld, db: pg.Pool): Promise<string[]> {
  const got = await w.recon.call<Claimed[]>('claim_notifications', [100, 60]);
  const names = new Map((await db.query<{ channel_id: string; name: string }>(
    'SELECT channel_id, name FROM vr.notification_channel')).rows.map((c) => [c.channel_id, c.name]));
  return got.map((c) => `${names.get(c.channel_id)}: ${(JSON.parse(c.body) as { event_type: string }).event_type}`).sort();
}
const NOT_RESUMED = /has not resumed since a recovery/;

/** An announced stop, as a channel's receiver keeps it outside the database: a role revoked, a login narrowed or a channel
 *  disabled. */
interface Announced {
  event_type: string;
  payload: { party_id?: string; role?: string; asset_id?: string; login_id?: string; scopes?: string[]; channel_id?: string };
}
/** The announced stops that an exposure contradicts, those the restore has undone: the role is shown in force, the login
 *  with a scope it had lost, the channel as active. */
const undone = (announced: Announced[], e: TenantExposure): string[] => announced.filter(({ event_type: type, payload: p }) => {
  switch (type) {
    case 'party_role.revoked':
      return e.books.some((b) => {
        const role = p.role === 'MERCHANT' ? b.merchant_role : b.fund_holder_role;
        return b.asset_id === p.asset_id && role?.party_id === p.party_id && role?.in_force !== null;
      });
    case 'api_login.narrowed':
      return e.api_logins.some((l) => l.login_id === p.login_id && !l.scopes.every((x) => p.scopes!.includes(x)));
    case 'notification_channel.disabled':
      return e.notification_channels.some((c) => c.channel_id === p.channel_id);
    default:
      assert.fail(`no stop: ${type}`);
  }
}).map((a) => a.event_type).sort();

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
    const store: DispatchReceipt[] = []; // the independent receipt store: written before every send
    store.push(await dispatchReceipt(adminFor(primary), a.instruction_id));
    await dispatch(m1, a.instruction_id, 'ACKNOWLEDGED');
    const execA = `exec-${uid()}`;
    assert.equal((await executed(m1, a.provider_execution_id, '1500', { movementRef: execA })).outcome, 'EXECUTED');
    const b = await payout(m1, { amount: '900', feeCap: '15' });                   // accepted after the backup
    store.push(await dispatchReceipt(adminFor(primary), b.instruction_id));
    await dispatch(m1, b.instruction_id, 'UNKNOWN');                               // its result comes after the loss
    const [receiptA, receiptB] = store as [DispatchReceipt, DispatchReceipt];
    const factsOfB = await orderFacts(adminFor(primary), b.order_id);              // the merchant's own record of B
    const primaryJournalsOfA = await journalsOf(adminFor(primary), a.order_id);
    assert.equal(primaryJournalsOfA.length, 3, 'reserve, dispatch and execution');
    const primaryJournalsOfB = await journalsOf(adminFor(primary), b.order_id);
    assert.equal(primaryJournalsOfB.length, 2, 'reserve and dispatch');
    await dropDatabase(primary);

    // --- Restore: migrations, journals, and what the backup holds --------------------------------
    assert.deepEqual((await migrate(migrator(backup))).applied, [], 'the restored schema is the migrated one, no drift');
    const db = adminFor(backup);
    await assertBookIntegrity(m1.book, db);
    await assertBookIntegrity(m2.book, db);
    assert.deepEqual(await orderStates(db, a.order_id), { order: 'RESERVED', instruction: 'PREPARED', principal: 'HELD' },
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
    assert.deepEqual(await orderStates(db, a.order_id), { order: 'RESERVED', instruction: 'PREPARED', principal: 'HELD' });

    // --- A's receipt: the dispatch is rebuilt under the original identity ------------------------
    const outA = await r1.recon.call<{ outcome: string; order_id: string; replayed: boolean }>('reconstruct_dispatch', receiptA);
    assert.deepEqual([outA.outcome, outA.order_id, outA.replayed], ['RECONSTRUCTED', a.order_id, false]);
    assert.deepEqual(await orderStates(db, a.order_id), { order: 'UNKNOWN', instruction: 'UNKNOWN', principal: 'IN_FLIGHT' },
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
    const outB = await r1.recon.call<{ outcome: string; receipt_id: string; book_frozen: boolean }>('reconstruct_dispatch',
      receiptB);
    assert.deepEqual([outB.outcome, outB.book_frozen], ['MISSING_IDENTITY', true]);
    assert.deepEqual(await row('SELECT restriction_state, restriction_reason FROM vr.book WHERE book_id = $1', [m1.book], db),
      { restriction_state: 'FROZEN', restriction_reason: 'RECOVERY_MISSING_IDENTITY' });
    assert.equal(await scalar(
      `SELECT amount::text FROM vr.financial_incident WHERE book_id = $1 AND kind = 'RECOVERY_MISSING_IDENTITY'`, [m1.book], db),
      '900');
    const obsB = await observe(r1, {
      assertion: 'EXECUTED', amount: '900', providerExecutionId: b.provider_execution_id, movementRef: `exec-${uid()}`,
      source: 'STATEMENT',
    });
    const debitB = () => r1.recon.call<{ outcome: string }>('recognize_execution', [obsB]);
    assert.equal((await debitB()).outcome, 'PENDING_RECONSTRUCTION', 'it waits for B: no exception, no reinvented order');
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
    // m1 resumes too, but its perimeter stays frozen: two people cannot unfreeze it while B is missing.
    await approveResume(f1.checkerB, await proposeResume(r1));
    await rejectsWith(payout(r1, { amount: '100' }), 'VR423', /frozen/);
    await rejectsWith(proposeUnfreeze(r1), 'VR423', new RegExp(`missing from the ledger \\(order ${b.order_id} of receipt`));

    // --- B comes back by two people in finance, from its receipt and the merchant's record --------
    await approveReconstruction(f1.checkerB, await proposeReconstruction(f1.makerA, outB.receipt_id, factsOfB));
    assert.deepEqual(await orderStates(db, b.order_id), { order: 'UNKNOWN', instruction: 'UNKNOWN', principal: 'IN_FLIGHT' });
    assert.deepEqual(await journalsOf(db, b.order_id), primaryJournalsOfB, 'the journals of the lost primary');
    await rejectsWith(r1.gateway.call('authorize_send', [b.instruction_id]), 'VR412', /not UNKNOWN/);
    // Its debit is still not in the ledger, so the perimeter stays frozen until that evidence is presented again.
    await rejectsWith(proposeUnfreeze(r1), 'VR423', /a debit that waited for its order is not in the ledger yet/);
    assert.equal((await debitB()).outcome, 'EXECUTED');
    await approveUnfreeze(f1.checkerB, await proposeUnfreeze(r1));
    await payout(r1, { amount: '100' });

    // --- The restored books ----------------------------------------------------------------------
    await assertBookIntegrity(m1.book, db);
    await assertBookIntegrity(m2.book, db);
    // m1: A and B executed (1500 and 900), their fee caps still held (20 and 15); C released; the new payout's 100 held.
    assert.deepEqual(await nonZero(m1.book, db), { P100: 7465n, P120: 135n, M200: 7465n, M220: 135n });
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
    const [receiptG, receiptH] = [await dispatchReceipt(db, g.instruction_id), await dispatchReceipt(db, h.instruction_id)];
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
    assert.deepEqual(await orderStates(db, g.order_id), { order: 'RESERVED', instruction: 'PREPARED', principal: 'HELD' },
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

    // After the backup A is committed, B cancelled, and C approved and committed; then the primary is lost before any
    // instruction left for the processor, so the store holds no receipt: what was not sent is still owed.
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

    // While the recovery keeps the tenant paused, finance proposes anew what it still wants to settle, here B's line.
    // Nothing is committed yet, neither the restored batches nor the new one.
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
    const credit = await proposeCreditNote(pw);
    const returned = await proposePaymentReversal(w, f.makerA);
    const collected = await proposeCollectionCorrection(w, f.makerA);
    const matched = await proposeCollectionMatch(w, f.makerA);
    const taken = await proposeFeeCorrection(w, f.makerA);
    const debited = await proposeDebitCorrection(w, f.makerA);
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
    await pw.makerA.call('withdraw_finance_proposal', stopped(credit));
    await f.checkerB.call('reject_reversal_evidence', [returned.reversal_id, 'the statement line is a new deposit']);
    await f.checkerB.call('reject_proposal', stopped(collected));
    await f.checkerB.call('reject_proposal', stopped(matched));
    await f.makerA.call('withdraw_finance_proposal', stopped(taken));
    await f.checkerB.call('reject_proposal', stopped(debited));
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
    await rejectsWith(approve(corporate.checkerB, 'approve_credit_note', credit), 'VR423', older);
    await rejectsWith(approve(g.checkerB, 'approve_payment_reversal', returned), 'VR423', older);
    await rejectsWith(approve(g.checkerB, 'approve_collection_correction', collected), 'VR423', older);
    await rejectsWith(approve(g.checkerB, 'approve_collection_match', matched), 'VR423', older);
    await rejectsWith(approve(g.checkerB, 'approve_fee_correction', taken), 'VR423', older);
    await rejectsWith(approve(g.checkerB, 'approve_debit_correction', debited), 'VR423', older);
    assert.deepEqual([await nonZero(w.book, db), await limitsOf(w.book, db)], unchanged);
    assert.equal(await invoiceState(reversal.invoice_id, db), 'ISSUED');
    assert.equal(await creditedTotal(credit.invoice_id, db), '0');
    assert.equal(await returnedAmount(returned.order_id, db), '0');
    assert.equal(await collectedAmount(collected.collection_id, db), '1000');
    assert.equal(await scalar('SELECT intent_id FROM vr.collection WHERE collection_id = $1', [matched.collection_id], db), null);
    assert.equal(await feeConsumed(taken.order_id, db), '40');
    assert.equal(await orderState(debited.order_id, db), 'EXECUTED');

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

  test('a restored tenant sends no notification before it resumes, and the resume shows the role, the api login and the '
     + 'channel whose stop was lost with the primary', async () => {
    // --- The primary: one tenant with a second key and three channels, another one paused, and a backup ------------
    const primary = await copyDatabase('vr_primary');
    const w = await merchantWorld({ database: primary });
    const idle = await merchantWorld({ database: primary });
    const key = await apiKey(w.tenant, ['payout', 'read'], null, {}, primary);
    const channel = (o: MerchantWorld, name: string, database = primary) =>
      notificationChannel(o.tenant, name, ['order.reserved', 'tenant.paused'], { database });
    const audit = await channel(w, 'audit');
    await channel(w, 'orders');
    const stops = ['api_login.narrowed', 'notification_channel.disabled', 'party_role.revoked'];
    const security = await notificationChannel(w.tenant, 'security', stops, { database: primary });
    await channel(idle, 'orders');
    await prefund(w, '1000');
    await payout(w, { amount: '100' });
    await idle.ops.call('pause_tenant', ['a payout key leaked']);
    const backup = await copyDatabase('vr_backup', primary);

    // After the backup the key is stolen, the service agreement ends and the audit endpoint is taken over. People stop
    // each of them, and the security channel's receiver hears of it; then the primary is lost.
    const stop = async (prov: Kernel, ops: Kernel) => {
      await prov.call('prov_narrow_login_scopes', [key.login, []]);
      await prov.call('prov_revoke_party_role', [w.merchantParty, 'MERCHANT', w.asset, 'the service agreement ended']);
      await ops.call('disable_notification_channel', [audit.channel_id, 'the endpoint was taken over']);
    };
    await stop(await provisioner(primary), w.ops);
    const announced = (await w.recon.call<Claimed[]>('claim_notifications', [100, 60]))
      .filter((c) => c.channel_id === security.channel_id).map((c) => JSON.parse(c.body) as Announced);
    assert.deepEqual(announced.map((a) => a.event_type).sort(), stops);
    await dropDatabase(primary);

    // --- Restore: nothing goes out before the resume, nor for the tenant that the recovery found paused -------------
    const db = adminFor(backup);
    const [r, q] = [await worldIn(w, backup), await worldIn(idle, backup)];
    const f = await financeFor(w.tenant, backup);
    const prov = await provisioner(backup);
    const waits = async () => {
      for (const o of [r, q]) await rejectsWith(claimed(o, db), 'VR423', NOT_RESUMED);
    };
    const recovery = await prov.call<{ recovery_id: string }>('prov_begin_recovery',
      ['primary lost; restored from the last backup']);
    await waits();
    await prov.call('prov_complete_recovery_inventory', [recovery.recovery_id, 0]);
    await waits();

    // --- What the backup brought back: the two people see it, and the announcements say what of it had been stopped. It
    // is stopped again before the resume ----------------------------------------------------------------------------
    const stolen = await loginId(key, db);
    const shown = ({ exposure }: ControlProposal<TenantExposure>) => ({
      role: exposure.books[0]!.merchant_role?.in_force,
      key: exposure.api_logins.find((l) => l.login_id === stolen)?.scopes,
      channels: exposure.notification_channels.map((c) => c.name),
    });
    const asRestored = await proposeResume(r);
    assert.deepEqual(shown(asRestored), { role: 1, key: ['payout', 'read'], channels: ['audit', 'orders', 'security'] });
    assert.deepEqual(undone(announced, asRestored.exposure), stops);
    await stop(prov, r.ops);
    await rejectsWith(approveResume(f.checkerB, asRestored), 'VR412', /exposure changed/);
    const repeated = await proposeResume(r);
    assert.deepEqual(shown(repeated), { role: null, key: undefined, channels: ['orders', 'security'] });
    assert.deepEqual(undone(announced, repeated.exposure), []);
    await waits();
    await approveResume(f.checkerB, repeated);

    // What the backup held and what was recorded since the restore go out, to the channels that are left. The role stays
    // revoked.
    assert.deepEqual(await claimed(r, db),
      ['orders: order.reserved', 'orders: tenant.paused', ...stops.map((type) => `security: ${type}`)]);
    await rejectsWith(payout(r, { amount: '1' }), 'VR423', /no MERCHANT role in force/);
    // A pause after that holds nothing back, and neither does one of a tenant created after the recovery.
    const fresh = await merchantWorld({ database: backup });
    await channel(fresh, 'orders', backup);
    for (const o of [r, fresh]) {
      await o.ops.call('pause_tenant', ['maintenance']);
      assert.deepEqual(await claimed(o, db), ['orders: tenant.paused']);
    }
    // The tenant that was paused before the backup waits for its own two people.
    await rejectsWith(claimed(q, db), 'VR423', NOT_RESUMED);
    await resume(q, await financeFor(q.tenant, backup));
    assert.deepEqual(await claimed(q, db), ['orders: tenant.paused']);
    await assertBookIntegrity(w.book, db);
  });

  test('a claim of notifications or a new tenant and a recovery declared at the same time cannot miss each other', async () => {
    const database = await copyDatabase('vr_claiming');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    const f = await financeFor(w.tenant, database);
    const prov = await provisioner(database);
    await notificationChannel(w.tenant, 'orders', ['order.reserved'], { database });
    await prefund(w, '1000');
    for (const amount of ['100', '200']) await payout(w, { amount });
    const claimOne = (k: Kernel) => k.call<Claimed[]>('claim_notifications', [1, 60]);
    const newTenant = (k: Kernel) => k.call<string>('prov_create_tenant', ['PLATFORM', `platform-${uid()}`, null]);
    const begin = (k: Kernel) => k.call<{ recovery_id: string; recovery_epoch: number }>('prov_begin_recovery', ['restore drill']);
    const complete = (recovery: { recovery_id: string }) =>
      prov.call('prov_complete_recovery_inventory', [recovery.recovery_id, 0]);
    const tenantIs = (tenant: string) =>
      row('SELECT execution_state AS state, created_epoch::int AS epoch FROM vr.tenant WHERE tenant_id = $1', [tenant], db);
    /** Declares a recovery while `k` holds a command back before its commit: the declaration waits for it. */
    const declaredDuring = async <T>(held: { k: Kernel; atCommit: Promise<void>; release: () => void },
                                     command: (k: Kernel) => Promise<T>) => {
      try {
        const running = command(held.k);
        await Promise.race([held.atCommit, running]);
        const declaring = begin(prov);
        declaring.catch(() => undefined);
        await waitsForLock(prov);
        held.release();
        return [await running, await declaring] as const;
      } finally {
        held.release();
      }
    };

    // A claim in flight when the recovery is declared keeps what it took, and its outcome is still recorded. From then on
    // nothing is claimed.
    const [[taken], first] = await declaredDuring(await stopsAtCommit('reconciliation', w.tenant, null, database), claimOne);
    await rejectsWith(claimOne(w.recon), 'VR423', NOT_RESUMED);
    assert.equal((await w.recon.call('report_notification', [taken!.delivery_id, taken!.lease_token, true, 200])).state,
      'DELIVERED');
    await complete(first);
    // A tenant in creation is created first: the recovery finds it, and pauses it as every other.
    const [earlier, second] = await declaredDuring(await stopsAtCommit('provisioning', null, null, database), newTenant);
    assert.deepEqual(await tenantIs(earlier), { state: 'PAUSED', epoch: second.recovery_epoch - 1 });
    await complete(second);

    // A claim and a new tenant that come while the recovery is being declared wait for it: the claim is refused, and the
    // tenant is none of those restored.
    await resume(w, f);
    const declaring = await stopsAtCommit('provisioning', null, null, database);
    try {
      const recovery = begin(declaring.k);
      await Promise.race([declaring.atCommit, recovery]);
      const [claiming, creating] = [claimOne(w.recon), newTenant(prov)];
      for (const p of [claiming, creating]) p.catch(() => undefined);
      await waitsForLock(w.recon);
      await waitsForLock(prov);
      declaring.release();
      const { recovery_epoch: epoch } = await recovery;
      await rejectsWith(claiming, 'VR423', NOT_RESUMED);
      assert.deepEqual(await tenantIs(await creating), { state: 'ACTIVE', epoch });
    } finally {
      declaring.release();
    }
  });
});
