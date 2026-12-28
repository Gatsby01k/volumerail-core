// Reconstruction of a settlement batch that the backup lacks (0036). Its receipt names the batch's id, its lines, their
// obligations, its authority epoch and the digest of what finance approved. The rest of the batch's proposal is in
// finance's records: one person in finance proposes it, the kernel takes only facts that give that digest, and a second
// person approves.
//   - The batch comes back as the lost primary recorded it, and the bank's evidence finds what it discharges.
//   - Who approved it on the lost primary is not known: its proposal is decided by the reconstruction.
//   - What it rested on must be in the ledger again. Nothing that would refuse a new settlement is asked.
//   - Nobody decides a batch proposal that the backup holds while its batch may have settled.
//   - Two people unfreeze the perimeter once the ledger holds exactly the batch that each receipt names.
//
// Receipts are controlled test inputs that stand in for the independent store, as in recovery.test.ts.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type pg from 'pg';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  adminFor, approveBatch, approveBatchReconstruction, approveDestination, approveResume, approveUnfreeze,
  assertBookIntegrity, batchFacts, behindTheTriggers, bound, commitBatch, copyDatabase, dropDatabase, financeFor,
  merchantWorld, nonZero, observe, person, prefund, proposeBatch, proposeBatchReconstruction, proposeResume,
  proposeUnfreeze, provisioner, rejectsWith, row, scalar, settle, settlementReceipt, sha, sleep, uid, uuid, waitsForLock,
  worldIn, type BatchFacts, type BatchProposal, type BookOfWork, type Destination, type FinancePair, type MerchantWorld, type Proposed,
  type SettlementReceipt,
} from './harness.ts';

interface Presented { outcome: string; receipt_id: string; batch_id: string; total: string; book_frozen: boolean; replayed: boolean }
interface Recovery { recovery_id: string; recovery_epoch: number }

const present = (w: MerchantWorld, r: SettlementReceipt) => w.recon.call<Presented>('reconstruct_settlement', r);
const beginRecovery = (k: Kernel) => k.call<Recovery>('prov_begin_recovery', ['primary lost; restored from the last backup']);
const completeInventory = (k: Kernel, r: Recovery, listed: number) =>
  k.call<{ outcomes: Record<string, number> }>('prov_complete_recovery_inventory', [r.recovery_id, listed]);
const commit = (w: MerchantWorld, p: Proposed) => commitBatch(w.ops, p.proposal_id, p.payload_digest);
const cancel = (k: Kernel, p: Proposed) =>
  k.call('cancel_settlement_batch', [p.proposal_id, p.payload_digest, 'approved before the recovery']);
const reject = (k: Kernel, p: Proposed) =>
  k.call('reject_settlement_batch', [p.proposal_id, p.payload_digest, 'not in the merchant\'s records']);
const withdraw = (k: Kernel, p: Proposed) =>
  k.call('withdraw_finance_proposal', [p.proposal_id, p.payload_digest, 'proposed by mistake']);
const restriction = (db: pg.Pool, book: string) =>
  row('SELECT restriction_state AS state, restriction_reason AS reason FROM vr.book WHERE book_id = $1', [book], db);
const batchState = (db: pg.Pool, batchId: string) =>
  scalar('SELECT state FROM vr.settlement_batch WHERE batch_id = $1', [batchId], db);
/** The decision on a proposal, and what it names. */
const decisionOf = (db: pg.Pool, proposalId: string) => row(
  `SELECT decision, checker_person_id, reconstruction_proposal_id, result_batch_id FROM vr.approval_consumption
    WHERE proposal_id = $1`, [proposalId], db);
/** A batch's proposal, less what its reconstruction cannot know: the login it was made through, and when. */
const proposalOf = async (db: pg.Pool, batchId: string) => (await row(
  `SELECT to_jsonb(p) - '{maker_login,created_at}'::text[] AS p FROM vr.approval_proposal p WHERE proposal_id = $1`,
  [batchId], db)).p;

/** A batch that finance person A proposed and person B approved. */
async function approved(w: MerchantWorld, f: FinancePair, destination: string, amounts: string[]): Promise<BatchProposal> {
  const p = await proposeBatch(f.makerA, w.book, destination, amounts);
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

/** A restored database with an open recovery: one merchant, 10,000 in its book, its destination, its people in finance. */
interface Restored {
  database: string; db: pg.Pool; w: MerchantWorld; f: FinancePair; d: Destination; prov: Kernel; epoch: string;
  recovery: Recovery;
}
async function restored(
  before?: (w: MerchantWorld, f: FinancePair, d: Destination, db: pg.Pool, database: string) => Promise<unknown>,
):
  Promise<Restored> {
  const database = await copyDatabase('vr_restored');
  const db = adminFor(database);
  const w = await merchantWorld({ database });
  const f = await financeFor(w.tenant, database);
  await prefund(w, '10000');
  const d = await approveDestination(w, f);
  await before?.(w, f, d, db, database);
  const prov = await provisioner(database);
  const epoch = await scalar('SELECT current_epoch::text FROM vr.authority_epoch', [], db);
  return { database, db, w, f, d, prov, epoch, recovery: await beginRecovery(prov) };
}

/** A batch that the lost primary approved and committed after the backup: its receipt, and finance's record of it. */
interface Lost { receipt: SettlementReceipt; facts: BatchFacts }
async function lostBatch(r: Restored, o: {
  amounts: string[]; destination?: Destination; maker?: string; expiresAt?: Date; batchId?: string;
  obligationIds?: string[]; facts?: BatchFacts;
}): Promise<Lost> {
  const d = o.destination ?? r.d;
  const facts: BatchFacts = o.facts ?? {
    p_destination_id: d.destination_id, p_due_at: new Date(Date.now() + 86_400_000).toISOString(),
    p_batch_reason: 'weekly settlement of released collections', p_batch_evidence_ref: `settlement-statement-${uid()}`,
    p_batch_maker_person_id: o.maker ?? r.f.personA,
    p_batch_expires_at: (o.expiresAt ?? new Date(Date.now() + 600_000)).toISOString(),
  };
  const batchId = o.batchId ?? uuid();
  const digest = await scalar<string>(
    'SELECT vr.settlement_batch_digest(jsonb_populate_record(NULL::vr.approval_proposal, $1::jsonb))', [JSON.stringify({
      proposal_id: batchId, action: 'SETTLEMENT_BATCH', tenant_id: r.w.tenant, book_id: r.w.book, asset_id: r.w.asset,
      settlement_destination_id: d.destination_id, destination_digest: d.digest, destination_country: d.country,
      destination_version: d.version, settlement_lines: o.amounts,
      amount: o.amounts.reduce((s, a) => s + BigInt(a), 0n).toString(), settlement_due_at: facts.p_due_at,
      reason: facts.p_batch_reason, evidence_ref: facts.p_batch_evidence_ref, maker_person_id: facts.p_batch_maker_person_id,
      authorization_epoch: r.epoch, expires_at: facts.p_batch_expires_at,
    })], r.db);
  return {
    facts,
    receipt: {
      p_receipt_ref: `receipt-${uid()}`, p_perimeter_id: r.w.perimeter, p_batch_id: batchId, p_payload_digest: digest,
      p_obligation_ids: o.obligationIds ?? o.amounts.map(() => uuid()), p_amounts: o.amounts, p_authorization_epoch: r.epoch,
    },
  };
}

/** Presents the receipt of a batch that the ledger lacks; returns the receipt's id. */
async function missing(r: Restored, lost: Lost): Promise<string> {
  const found = await present(r.w, lost.receipt);
  assert.deepEqual([found.outcome, found.book_frozen], ['MISSING_IDENTITY', true]);
  return found.receipt_id;
}

describe('reconstruction of a settlement batch the backup lacks', () => {
  test('a batch approved and committed after the backup comes back from its receipt and finance\'s records as the lost '
     + 'primary recorded it, decided by its reconstruction; the bank evidence discharges it as it had, and two people '
     + 'unfreeze the perimeter', async () => {
    // --- The primary: the destination is approved before the backup, the batch after it -----------------------------------
    const primary = await copyDatabase('vr_primary');
    const w = await merchantWorld({ database: primary });
    const f = await financeFor(w.tenant, primary);
    await prefund(w, '10000');
    const d = await approveDestination(w, f);
    const backup = await copyDatabase('vr_backup', primary);
    const a = await proposeBatch(f.makerA, w.book, d.destination_id, ['600', '400']);
    await approveBatch(f.checkerB, a);
    await commit(w, a);
    // Its receipt is in the store, and finance's records hold its proposal. The bank confirms its first line, and the
    // primary is lost.
    const receipt = await settlementReceipt(adminFor(primary), a.proposal_id);
    const facts = await batchFacts(adminFor(primary), a.proposal_id);
    const [bankCredit, allocation] = [`bank-${uid()}`, `alloc-${uid()}`];
    const allocate = async (k: MerchantWorld) => {
      const o = await observe(k, { source: 'BANK', assertion: 'BANK_CREDIT', amount: '600', movementRef: bankCredit });
      const credit = (await k.recon.call<{ receipt_id: string }>('register_bank_receipt', [o])).receipt_id;
      return k.recon.call('allocate_receipt', [credit, receipt.p_obligation_ids[0], '600', allocation]);
    };
    await allocate(w);
    const lost = { settlement: await settlement(adminFor(primary), a.proposal_id),
                   proposal: await proposalOf(adminFor(primary), a.proposal_id) };
    assert.deepEqual([lost.settlement.batch.state, lost.settlement.obligations.length, lost.settlement.journals.length],
      ['PARTIAL', 2, 3]);
    await dropDatabase(primary);

    // --- Restore: the backup lacks the batch, and its receipt freezes the perimeter ---------------------------------------
    const db = adminFor(backup);
    const r = await worldIn(w, backup);
    const g = await financeFor(w.tenant, backup);
    const prov = await provisioner(backup);
    const recovery = await beginRecovery(prov);
    const found = await present(r, receipt);
    assert.deepEqual([found.outcome, found.total, found.book_frozen], ['MISSING_IDENTITY', '1000', true]);
    assert.deepEqual((await completeInventory(prov, recovery, 1)).outcomes, { MISSING_IDENTITY: 1 });
    await approveResume(g.checkerB, await proposeResume(r));
    // Until the batch is back, the money it took looks available, and nobody unfreezes the book.
    assert.deepEqual(await nonZero(w.book, db), { P100: 10000n, M200: 10000n });
    await rejectsWith(proposeUnfreeze(r), 'VR423', new RegExp(
      `settlement batch committed after the backup is missing from the ledger \\(batch ${a.proposal_id} of receipt `
      + `${receipt.p_receipt_ref}\\); it stays frozen until two people in finance reconstruct the batch`));

    // --- One person in finance proposes it from the receipt and finance's records; another approves -------------------
    const p = await proposeBatchReconstruction(g.makerA, found.receipt_id, facts);
    assert.deepEqual([p.batch_id, p.total, p.destination_version], [a.proposal_id, '1000', d.version]);
    await rejectsWith(approveBatchReconstruction(g.makerA2, p), 'VR428', /maker and checker must be different people/);
    const out = await approveBatchReconstruction(g.checkerB, p);
    assert.deepEqual([out.batch_id, out.state, out.total, out.destination_id, out.lines.map((l) => l.obligation_id)],
      [a.proposal_id, 'COMMITTED', '1000', d.destination_id, receipt.p_obligation_ids]);
    // Once: neither the same approval nor another proposal brings it back twice.
    await rejectsWith(approveBatchReconstruction(g.checkerB, p), 'VR409', /already consumed/);
    await rejectsWith(proposeBatchReconstruction(g.makerA, found.receipt_id, facts), 'VR412',
      /already holds a batch under this receipt's identities/);
    assert.deepEqual(await nonZero(w.book, db), { P100: 9000n, P140: 1000n, M200: 9000n, M240: 1000n });

    // Its proposal is the one that the lost primary held, made by the same person, but through no login: nobody knows
    // which. Nobody is named as its checker either: the reconstruction decided it.
    assert.deepEqual(await proposalOf(db, a.proposal_id), lost.proposal);
    assert.equal(await scalar('SELECT maker_login FROM vr.approval_proposal WHERE proposal_id = $1', [a.proposal_id], db),
      null);
    assert.deepEqual(await decisionOf(db, a.proposal_id), {
      decision: 'RECONSTRUCTED', checker_person_id: null, reconstruction_proposal_id: p.proposal_id, result_batch_id: null,
    });
    assert.deepEqual(await decisionOf(db, p.proposal_id), {
      decision: 'APPROVED', checker_person_id: g.personB, reconstruction_proposal_id: null, result_batch_id: a.proposal_id,
    });
    assert.deepEqual((await db.query(
      `SELECT event_type, payload ->> 'reconstructed_from' AS receipt, payload ->> 'recovery_id' AS recovery,
              payload ->> 'proposal_id' AS proposal
         FROM vr.outbox WHERE payload ->> 'batch_id' = $1 AND event_type LIKE '%.committed' ORDER BY outbox_id`,
      [a.proposal_id])).rows.map((e) => [e.event_type, e.receipt, e.recovery, e.proposal]),
      ['settlement.committed', 'settlement.committed', 'settlement_batch.committed']
        .map((type) => [type, receipt.p_receipt_ref, recovery.recovery_id, p.proposal_id]));

    // The bank evidence finds what it discharges, and the settlement equals the lost one: the same obligations and
    // amounts, the same recognition keys, the same payloads.
    await allocate(r);
    assert.deepEqual(await settlement(db, a.proposal_id), lost.settlement);

    // --- Two people unfreeze the perimeter, and the merchant settles what is left ------------------------------------------
    assert.equal((await approveUnfreeze(g.checkerB, await proposeUnfreeze(r))).restriction_state, 'OPEN');
    // It settled: operations do not commit it again, and finance neither cancels it nor decides its proposal.
    await rejectsWith(commit(r, a), 'VR409', /already committed/);
    await rejectsWith(cancel(g.checkerB, a), 'VR409', /already committed/);
    await rejectsWith(reject(g.checkerB, a), 'VR409', /already approved, rejected or withdrawn/);
    const maker = await bound('finance', w.tenant, f.personA, {}, 10, backup);
    await rejectsWith(withdraw(maker, a), 'VR409', /already approved, rejected or withdrawn/);
    const over = await approved(r, g, d.destination_id, ['9001']);
    await rejectsWith(commit(r, over), 'VR402', /insufficient balance/);
    assert.equal((await commit(r, await approved(r, g, d.destination_id, ['9000']))).state, 'COMMITTED');
    await assertBookIntegrity(w.book, db);
  });

  test('only facts that give the receipt\'s digest are taken, from the receipt of a batch that the ledger lacks, in the '
     + 'caller\'s scope', async () => {
    let held!: SettlementReceipt;
    let replacement!: Destination;
    let other!: MerchantWorld;
    let theirs!: FinancePair;
    let theirDestination!: Destination;
    const r = await restored(async (w, f, d, db, database) => {
      // Before the backup: a batch that settled, another version of the destination, and another merchant.
      const b = await approved(w, f, d.destination_id, ['100']);
      await commit(w, b);
      held = await settlementReceipt(db, b.proposal_id);
      replacement = await approveDestination(w, f);
      other = await merchantWorld({ database });
      theirs = await financeFor(other.tenant, database);
      theirDestination = await approveDestination(other, theirs);
    });
    const { db, w, f } = r;
    const lost = await lostBatch(r, { amounts: ['600', '400'] });
    const receiptId = await missing(r, lost);
    const propose = (change: Partial<BatchFacts>) => proposeBatchReconstruction(f.makerA, receiptId, { ...lost.facts, ...change });

    // Each fact that the receipt does not carry is one of what finance approved: another one gives another digest.
    const later = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();
    for (const wrong of [
      { p_destination_id: replacement.destination_id }, { p_due_at: later(lost.facts.p_due_at, 1) },
      { p_batch_reason: 'another reason' }, { p_batch_evidence_ref: 'another-statement' },
      { p_batch_maker_person_id: f.personB }, { p_batch_expires_at: later(lost.facts.p_batch_expires_at, 1000) },
    ]) {
      await rejectsWith(propose(wrong), 'VR409', /these facts do not give the payload digest that the receipt names/);
    }
    // A destination version that the book's registry does not hold is refused before any digest.
    for (const destination of [uuid(), theirDestination.destination_id]) {
      await rejectsWith(propose({ p_destination_id: destination }), 'VR412',
        /destination version is not in the restored registry of its book/);
    }
    await rejectsWith(propose({ p_due_at: null as unknown as string }), 'VR422',
      /names the batch's destination version, due date, maker and expiry/);
    await rejectsWith(proposeBatchReconstruction(f.makerA, receiptId, lost.facts, 0), 'VR422', /approval lifetime/);
    await rejectsWith(f.makerA.call('propose_batch_reconstruction', {
      p_receipt_id: receiptId, ...lost.facts, p_reason: 'no', p_evidence_ref: 'finance-record', p_ttl_seconds: 600,
    }), 'VR422', /a reconstruction needs the batch's reason/);

    // Only the receipt of a batch that the ledger lacks, and only in the caller's scope.
    const recorded = await present(w, held);
    assert.equal(recorded.outcome, 'ALREADY_RECORDED');
    await rejectsWith(proposeBatchReconstruction(f.makerA, recorded.receipt_id, lost.facts), 'VR412',
      /only the receipt of a settlement batch that the backup lacks is reconstructed by approval; this settlement receipt was ALREADY_RECORDED/);
    for (const [k, id] of [[theirs.makerA, receiptId], [f.makerA, uuid()]] as const) {
      await rejectsWith(proposeBatchReconstruction(k, id, lost.facts), 'VR403', /receipt is not in the caller's scope/);
    }
    for (const k of [w.ops, w.api, w.gateway, w.evidence, w.recon]) {
      await rejectsWith(proposeBatchReconstruction(k, receiptId, lost.facts), '42501');
    }

    // The proposal's own digest covers each fact: edited in the store, it is not what the checker approves.
    const p = await propose({});
    const stored = await row('SELECT * FROM vr.approval_proposal WHERE proposal_id = $1', [p.proposal_id], db);
    for (const [column, value] of Object.entries({
      settlement_due_at: '2100-01-01T00:00:00Z', batch_reason: 'another reason', batch_evidence_ref: 'another-statement',
      batch_maker_person_id: theirs.personA, batch_expires_at: '2100-01-01T00:00:00Z',
      settlement_destination_id: replacement.destination_id, destination_version: replacement.version,
      reason: 'another reason', evidence_ref: 'another-record', expires_at: '2100-01-01T00:00:00Z',
      maker_person_id: theirs.personA,
    })) {
      const edit = (to: unknown) => behindTheTriggers(`UPDATE vr.approval_proposal SET ${column} = $2 WHERE proposal_id = $1`,
                                                      [p.proposal_id, to], db);
      await edit(value);
      await rejectsWith(approveBatchReconstruction(f.checkerB, p), 'VR409', /digest does not match the proposal/);
      await edit(stored[column]);
    }
    // No other approval takes it, and it takes no other proposal.
    await rejectsWith(f.checkerB.call('approve_order_reconstruction', [p.proposal_id, p.payload_digest]), 'VR412',
      /proposal is a BATCH_RECONSTRUCTION, not an order reconstruction/);
    const destination = await f.makerA.call<Proposed>('propose_settlement_destination',
      [w.book, sha('bank account'), 'GH', 'bank-letter', 'the merchant\'s account', 600]);
    await rejectsWith(approveBatchReconstruction(f.checkerB, destination), 'VR412',
      /proposal is a SETTLEMENT_DESTINATION, not a batch reconstruction/);
    assert.equal((await approveBatchReconstruction(f.checkerB, p)).state, 'COMMITTED');
    await assertBookIntegrity(w.book, db);
  });

  test('one person proposes and another approves, once, before it expires, under the authority epoch it names and by '
     + 'its digest; a pause or a freeze does not stop it, and the tables keep a reconstruction, a proposal\'s login and each '
     + 'decision whole',
  async () => {
    const r = await restored();
    const { db, w, f, prov } = r;
    const lost = await lostBatch(r, { amounts: ['500'] });
    const receiptId = await missing(r, lost);
    const propose = (ttl?: number) => proposeBatchReconstruction(f.makerA, receiptId, lost.facts, ttl);
    const [p, short] = [await propose(), await propose(1)];
    await rejectsWith(approveBatchReconstruction(f.makerA2, p), 'VR428', /maker and checker must be different people/);
    for (const digest of [sha('another digest'), null]) {
      await rejectsWith(f.checkerB.call('approve_batch_reconstruction', [p.proposal_id, digest]), 'VR409',
        /digest does not match the proposal/);
    }
    const other = await merchantWorld({ database: r.database });
    const theirs = await financeFor(other.tenant, r.database);
    await rejectsWith(approveBatchReconstruction(theirs.checkerB, p), 'VR403', /proposal is not in the caller's scope/);
    for (const k of [w.ops, w.api, w.gateway, w.evidence, w.recon]) {
      await rejectsWith(approveBatchReconstruction(k, p), '42501');
    }

    // Too late, withdrawn, rejected, or proposed before the authority changed.
    await sleep(1100);
    await rejectsWith(approveBatchReconstruction(f.checkerB, short), 'VR410', /expired/);
    const [withdrawn, rejected, stale] = [await propose(), await propose(), await propose()];
    await withdraw(f.makerA, withdrawn);
    await f.checkerB.call('reject_proposal', [rejected.proposal_id, rejected.payload_digest, 'not in finance\'s records']);
    for (const q of [withdrawn, rejected]) {
      await rejectsWith(approveBatchReconstruction(f.checkerB, q), 'VR409', /already consumed/);
    }
    await prov.call('prov_advance_epoch');
    for (const q of [stale, p]) {
      await rejectsWith(approveBatchReconstruction(f.checkerB, q), 'VR423', /made under authority epoch .*; propose again/);
    }
    // The epoch is part of what the checker approves: written into the old proposal, the current one no longer digests.
    const rewrite = (to: string) => behindTheTriggers(
      'UPDATE vr.approval_proposal SET authorization_epoch = $2 WHERE proposal_id = $1', [p.proposal_id, to], db);
    const epoch = await scalar('SELECT authorization_epoch::text FROM vr.approval_proposal WHERE proposal_id = $1',
                               [p.proposal_id], db);
    await rewrite(await scalar('SELECT current_epoch::text FROM vr.authority_epoch', [], db));
    await rejectsWith(approveBatchReconstruction(f.checkerB, p), 'VR409', /digest does not match the proposal/);
    await rewrite(epoch);
    assert.deepEqual([await batchState(db, lost.receipt.p_batch_id), await nonZero(w.book, db)],
      [undefined, { P100: 10000n, M200: 10000n }], 'a refusal brings nothing back');

    // The recovery paused the tenant and the receipt froze the book: neither stops it, it happened. Two people approve
    // two proposals at once, and it comes back once.
    assert.equal(await scalar('SELECT execution_state FROM vr.tenant WHERE tenant_id = $1', [w.tenant], db), 'PAUSED');
    const [anew, twin] = [await propose(), await propose()];
    const second = await financeFor(w.tenant, r.database);
    const race = await settle([
      approveBatchReconstruction(f.checkerB, anew), approveBatchReconstruction(second.checkerB, anew),
      approveBatchReconstruction(second.makerA, twin),
    ]);
    assert.equal(race.ok.length, 1);
    assert.ok(race.errors.every((e) => ['VR409', 'VR412'].includes(e.code!)), race.errors.map((e) => e.message).join('; '));
    for (const q of [anew, twin]) {
      const e = await approveBatchReconstruction(f.checkerB, q).then(() => undefined, (x: Error & { code?: string }) => x);
      assert.ok(['VR409', 'VR412'].includes(e?.code ?? 'approved'), e?.message);
    }
    assert.deepEqual(await nonZero(w.book, db), { P100: 9500n, P140: 500n, M200: 9500n, M240: 500n });
    assert.deepEqual(await restriction(db, w.book), { state: 'FROZEN', reason: 'RECOVERY_MISSING_IDENTITY' });

    // --- Whoever writes them, the tables keep a reconstruction, a proposal's login and each decision whole -----------------
    const copied = (proposalId: string, change: Record<string, unknown>) => db.query(
      `INSERT INTO vr.approval_proposal SELECT (jsonb_populate_record(p, $2::jsonb)).* FROM vr.approval_proposal p
        WHERE p.proposal_id = $1`, [proposalId, JSON.stringify({ proposal_id: uuid(), ...change })]);
    // A reconstruction names its receipt, each fact of the batch that the receipt does not carry, and the batch's lines,
    // total, due date and destination version. The facts of a batch and of an order stay out of any other proposal.
    for (const [change, constraint] of [
      [{ recovery_receipt_id: null }, 'receipt_named'],
      [{ batch_maker_person_id: null }, 'batch'], [{ batch_reason: null }, 'batch'],
      [{ batch_evidence_ref: null }, 'batch'], [{ batch_expires_at: null }, 'batch'], [{ action: 'SETTLEMENT_BATCH' }, 'batch'],
      [{ order_fee_cap: 1 }, 'order'],
      [{ settlement_lines: ['499'] }, 'settlement_batch'], [{ settlement_due_at: null }, 'settlement_batch'],
      [{ destination_version: null }, 'shape'], [{ corrected_amount: 1 }, 'shape'],
    ] as const) {
      await rejectsWith(copied(p.proposal_id, change), '23514',
        new RegExp(`violates check constraint "approval_proposal_${constraint}"`));
    }
    // Only the batch that a receipt showed missing comes back without its maker's login, and only as the receipt names it.
    const later = await lostBatch(r, { amounts: ['300'] });
    await missing(r, later);
    for (const change of [{}, { proposal_id: later.receipt.p_batch_id }]) {
      await rejectsWith(copied(lost.receipt.p_batch_id, change), '23502', /a proposal names the login of its maker/);
    }
    // A reconstructed decision names no checker, and the reconstruction whose approval brought its batch back.
    const winner = (await decisionOf(db, lost.receipt.p_batch_id)).reconstruction_proposal_id as string;
    const decided = (values: Record<string, unknown>) => db.query(
      `INSERT INTO vr.approval_consumption SELECT (jsonb_populate_record(NULL::vr.approval_consumption, $1::jsonb)).*`,
      [JSON.stringify({ proposal_id: stale.proposal_id, tenant_id: w.tenant, consumed_at: new Date().toISOString(),
                        ...values })]);
    const checker = { checker_login: 'someone', checker_person_id: f.personB };
    for (const [values, code, refusal] of [
      [{ decision: 'RECONSTRUCTED', reconstruction_proposal_id: winner, ...checker }, '23514', /approval_consumption_decided_by/],
      [{ decision: 'RECONSTRUCTED' }, '23514', /approval_consumption_result/],
      [{ decision: 'APPROVED', ...checker, result_journal_id: uuid(), reconstruction_proposal_id: winner }, '23514',
       /approval_consumption_result/],
      [{ decision: 'RECONSTRUCTED', reconstruction_proposal_id: winner }, '23503', /approval_consumption_reconstruction/],
    ] as const) {
      await rejectsWith(decided(values), code, refusal);
    }
    await assertBookIntegrity(w.book, db);
  });

  test('what the batch rested on must be in the ledger again: a book that is short refuses it and the same proposal is '
     + 'approved once the credit is recognised; a destination version or a maker that the restored registry lacks refuses '
     + 'it; a version not in force, one still cooling, or a batch approval that has expired since does not', async () => {
    let cooling!: Destination;
    const r = await restored(async (w, f) => { cooling = await approveDestination(w, f); });
    const { db, w, f } = r;
    const reconstruct = async (lost: Lost) =>
      approveBatchReconstruction(f.checkerB, await proposeBatchReconstruction(f.makerA, await missing(r, lost), lost.facts));

    // --- A batch paid from a credit that came after the backup: 10,000 are available, and it took 11,000 -----------------
    const big = await lostBatch(r, { amounts: ['6000', '5000'] });
    const p = await proposeBatchReconstruction(f.makerA, await missing(r, big), big.facts);
    await rejectsWith(approveBatchReconstruction(f.checkerB, p), 'VR402',
      /the book has 10000 available and the batch took 11000; recognise the credit it was paid from/);
    assert.deepEqual(await nonZero(w.book, db), { P100: 10000n, M200: 10000n });
    await prefund(w, '1000');
    await approveBatchReconstruction(f.checkerB, p);
    assert.deepEqual(await nonZero(w.book, db), { P140: 11000n, M240: 11000n });

    // --- Configuration made after the backup, which P0 does not reconstruct --------------------------------------------------
    const unknown = { ...r.d, destination_id: uuid(), version: r.d.version + 5, digest: sha(`bank-${uid()}`) };
    const toUnknown = await lostBatch(r, { amounts: ['10'], destination: unknown });
    await rejectsWith(proposeBatchReconstruction(f.makerA, await missing(r, toUnknown), toUnknown.facts), 'VR412',
      /destination version is not in the restored registry of its book/);
    const byNewcomer = await lostBatch(r, { amounts: ['10'], maker: uuid() });
    await rejectsWith(proposeBatchReconstruction(f.makerA, await missing(r, byNewcomer), byNewcomer.facts), 'VR412',
      /the batch's maker is not in the restored registry/);

    // --- It happened: nothing that would refuse a new settlement is asked -------------------------------------------------------
    await prefund(w, '300');
    assert.ok(Date.parse(cooling.usable_from) > Date.now(), 'the replacement is still cooling');
    for (const lost of [
      await lostBatch(r, { amounts: ['100'], destination: r.d }),  // the version that the replacement superseded
      await lostBatch(r, { amounts: ['100'], destination: cooling }),
      await lostBatch(r, { amounts: ['100'], expiresAt: new Date(Date.now() - 3_600_000) }),
    ]) {
      assert.equal((await reconstruct(lost)).state, 'COMMITTED');
    }
    assert.deepEqual(await nonZero(w.book, db), { P140: 11300n, M240: 11300n });
    await assertBookIntegrity(w.book, db);
  });

  test('a batch proposal that the backup holds is decided by nobody while its batch may have settled: not during the '
     + 'inventory, and once a receipt shows that it settled, only its reconstruction decides it', async () => {
    const primary = await copyDatabase('vr_primary');
    const w = await merchantWorld({ database: primary });
    const f = await financeFor(w.tenant, primary);
    await prefund(w, '10000');
    const d = await approveDestination(w, f);
    const [c, idle] = [await proposeBatch(f.makerA, w.book, d.destination_id, ['700']),
                       await proposeBatch(f.makerA, w.book, d.destination_id, ['800'])];
    const backup = await copyDatabase('vr_backup', primary);
    // After the backup finance approves C and operations commits it; nobody decides the other. The primary is lost.
    await approveBatch(f.checkerB, c);
    await commit(w, c);
    const receipt = await settlementReceipt(adminFor(primary), c.proposal_id);
    const facts = await batchFacts(adminFor(primary), c.proposal_id);
    await dropDatabase(primary);

    const db = adminFor(backup);
    const r = await worldIn(w, backup);
    // The same two people, through logins of the restored kernel; and two others who reconstruct.
    const [makerA, checkerB] = [await bound('finance', w.tenant, f.personA, {}, 10, backup),
                                await bound('finance', w.tenant, f.personB, {}, 10, backup)];
    const g = await financeFor(w.tenant, backup);
    const prov = await provisioner(backup);
    const recovery = await beginRecovery(prov);
    const restoredOne = /restored from a backup, and its batch may have been approved and committed after it/;
    for (const q of [c, idle]) {
      await rejectsWith(reject(checkerB, q), 'VR423', restoredOne);
      await rejectsWith(withdraw(makerA, q), 'VR423', restoredOne);
      // Nor is it approved again: it was made under the authority before the recovery (0031).
      await rejectsWith(approveBatch(checkerB, q), 'VR423', /proposed under authority epoch \d+; current epoch is/);
    }
    // The receipt shows that C settled. From now on only its reconstruction decides it.
    const found = await present(r, receipt);
    assert.deepEqual([found.outcome, found.book_frozen], ['MISSING_IDENTITY', true]);
    assert.deepEqual((await completeInventory(prov, recovery, 1)).outcomes, { MISSING_IDENTITY: 1 });
    const shown = /a receipt shows that this batch was approved and committed after the backup; two people in finance reconstruct it/;
    await rejectsWith(reject(checkerB, c), 'VR423', shown);
    await rejectsWith(withdraw(makerA, c), 'VR423', shown);
    // The other one never settled: once the inventory is complete, finance rejects it.
    assert.equal((await reject(checkerB, idle) as { decision: string }).decision, 'REJECTED');

    // The reconstruction takes the proposal that the backup holds as it is, its maker's login included.
    const before = await row('SELECT to_jsonb(p) AS p FROM vr.approval_proposal p WHERE proposal_id = $1', [c.proposal_id], db);
    const p = await proposeBatchReconstruction(g.makerA, found.receipt_id, facts);
    assert.equal((await approveBatchReconstruction(g.checkerB, p)).state, 'COMMITTED');
    assert.deepEqual(await row('SELECT to_jsonb(p) AS p FROM vr.approval_proposal p WHERE proposal_id = $1', [c.proposal_id], db),
      before);
    assert.deepEqual(await decisionOf(db, c.proposal_id), {
      decision: 'RECONSTRUCTED', checker_person_id: null, reconstruction_proposal_id: p.proposal_id, result_batch_id: null,
    });
    await rejectsWith(reject(checkerB, c), 'VR409', /already approved, rejected or withdrawn/);
    assert.deepEqual(await nonZero(w.book, db), { P100: 9300n, P140: 700n, M200: 9300n, M240: 700n });
    await approveResume(g.checkerB, await proposeResume(r));
    await approveUnfreeze(g.checkerB, await proposeUnfreeze(r));
    await assertBookIntegrity(w.book, db);
  });

  test('a rejection or a withdrawal of a batch proposal and a recovery declared at the same time cannot miss each other',
  async () => {
    const database = await copyDatabase('vr_rejecting');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    const f = await financeFor(w.tenant, database);
    await prefund(w, '1000');
    const d = await approveDestination(w, f);
    const [first, second, third] = [await proposeBatch(f.makerA, w.book, d.destination_id, ['100']),
                                    await proposeBatch(f.makerA, w.book, d.destination_id, ['200']),
                                    await proposeBatch(f.makerA, w.book, d.destination_id, ['300'])];
    /** A login whose commands stop just before COMMIT until released. */
    const stopping = async (purpose: 'finance' | 'provisioning', who?: string) => {
      let reached!: () => void;
      let release!: () => void;
      const atCommit = new Promise<void>((r) => { reached = r; });
      const gate = new Promise<void>((r) => { release = r; });
      const finance = purpose === 'finance';
      const k = await bound(purpose, finance ? w.tenant : null, finance ? who ?? await person('finance-c', database) : null,
                            { maxAttempts: 1, beforeCommit: async () => { reached(); await gate; } }, 10, database);
      return { k, atCommit, release };
    };
    const declaring = await bound('provisioning', null, null, { maxAttempts: 1 }, 10, database);
    /** The decision is in flight when the recovery is declared: the declaration waits for it, and it stands. */
    const before = async (decide: (k: Kernel) => Promise<unknown>, who?: string) => {
      const slow = await stopping('finance', who);
      let recovery!: Promise<Recovery>;
      try {
        const deciding = decide(slow.k);
        await Promise.race([slow.atCommit, deciding]);
        recovery = beginRecovery(declaring);
        recovery.catch(() => undefined);
        await waitsForLock(declaring);
        slow.release();
        await deciding;
      } finally {
        slow.release();
      }
      await completeInventory(declaring, await recovery, 0);
    };
    await before((k) => reject(k, first));
    await before((k) => withdraw(k, third), f.personA);
    assert.deepEqual([(await decisionOf(db, first.proposal_id)).decision, (await decisionOf(db, third.proposal_id)).decision],
      ['REJECTED', 'WITHDRAWN']);

    // The recovery is being declared when the proposal is rejected: the rejection waits for it, sees it and is refused.
    const slowRecovery = await stopping('provisioning');
    try {
      const declaringAgain = beginRecovery(slowRecovery.k);
      await Promise.race([slowRecovery.atCommit, declaringAgain]);
      const rejecting = reject(f.checkerB, second);
      rejecting.catch(() => undefined);
      await waitsForLock(f.checkerB);
      slowRecovery.release();
      await completeInventory(declaring, await declaringAgain.then(async (r) => {
        await rejectsWith(rejecting, 'VR423', /restored from a backup/);
        return r;
      }), 0);
    } finally {
      slowRecovery.release();
    }
    // The inventory named no receipt for it, so it never settled, and finance rejects it.
    await reject(f.checkerB, second);
    assert.equal((await decisionOf(db, second.proposal_id)).decision, 'REJECTED');
  });

  test('the perimeter is unfrozen only when the ledger holds exactly the batch that each receipt names: a receipt whose '
     + 'obligation another batch answers, or one that contradicts the batch proposal that the backup holds, keeps it '
     + 'frozen', async () => {
    let held!: BatchProposal;
    const r = await restored(async (w, f, d) => { held = await proposeBatch(f.makerA, w.book, d.destination_id, ['700']); });
    const { db, w, f, prov, recovery } = r;
    // Two receipts name the same obligation under two batches, and a third names the proposal that the backup holds
    // with another line than it has.
    const first = await lostBatch(r, { amounts: ['300'] });
    const second = await lostBatch(r, { amounts: ['300'], obligationIds: first.receipt.p_obligation_ids });
    const contradicting = await lostBatch(r, {
      amounts: ['701'], batchId: held.proposal_id, facts: await batchFacts(db, held.proposal_id),
    });
    const ids: string[] = [];
    for (const lost of [first, second, contradicting]) ids.push(await missing(r, lost));
    assert.deepEqual((await completeInventory(prov, recovery, 3)).outcomes, { MISSING_IDENTITY: 3 });
    await approveResume(f.checkerB, await proposeResume(w));
    await rejectsWith(proposeUnfreeze(w), 'VR423',
      /missing from the ledger \(batch .+ of receipt .+, batch .+ of receipt .+, batch .+ of receipt .+\); it stays frozen/);

    // The first comes back. Then the second names an obligation of another batch, and the third contradicts the
    // proposal: neither is reconstructed, and the perimeter stays frozen.
    await approveBatchReconstruction(f.checkerB, await proposeBatchReconstruction(f.makerA, ids[0]!, first.facts));
    await rejectsWith(proposeBatchReconstruction(f.makerA, ids[1]!, second.facts), 'VR412',
      /already holds a batch under this receipt's identities/);
    await rejectsWith(proposeBatchReconstruction(f.makerA, ids[2]!, contradicting.facts), 'VR412',
      /the backup holds the batch's proposal decided or with other facts: the receipt contradicts it/);
    await rejectsWith(proposeUnfreeze(w), 'VR423', /gap in this funding perimeter \(RECOVERY_CONFLICT\): a receipt that contradicts the ledger/);
    assert.deepEqual(await restriction(db, w.book), { state: 'FROZEN', reason: 'RECOVERY_MISSING_IDENTITY' });
    // The queue sends nobody to propose what nobody can put back, and does not forget it either.
    const { books: [b] } = await w.ops.call<{ books: BookOfWork[] }>('work_queue', []);
    assert.deepEqual(ids.map((id) => b!.items.filter((i) => i.subject_id === id).map((i) => [i.queue, i.owner, i.next_action, i.facts.blocked_by])), [
      [],
      [['RECOVERY', 'operations', 'INVESTIGATE', 'the ledger already holds a batch under this receipt\'s identities']],
      [['RECOVERY', 'operations', 'INVESTIGATE', 'the backup holds the batch\'s proposal decided or with other facts: the receipt contradicts it']],
    ]);
    await assertBookIntegrity(w.book, db);
  });
});
