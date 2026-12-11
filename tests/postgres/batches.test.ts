// Settlement batches (0024): a finance maker proposes a batch of lines to the destination in force, a
// different person approves its exact digest, and operations commits exactly the approved batch, once. The
// batch follows its lines: one receipt never completes it, and an overdue remainder stays visible. A batch is
// approved and committed only under the authority epoch it was proposed under (0030).

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  admin, approveBatch, approveDestination, assertBookIntegrity, bound, commitBatch, cooled, merchantWorld, nonZero,
  observe, outboxTypes, person, prefund, proposeBatch, provisioner, rejectsWith, resume, row, scalar, settle,
  settlementDestination, settlementFinance, sleep, uid, uuid, waitsForLock,
  type BatchProposal, type MerchantWorld,
} from './harness.ts';

const receipt = async (w: MerchantWorld, amount: string) => {
  const obs = await observe(w, { source: 'BANK', assertion: 'BANK_CREDIT', amount, movementRef: `bank-${uid()}` });
  return w.recon.call<{ receipt_id: string }>('register_bank_receipt', [obs]);
};
const allocate = (w: MerchantWorld, receiptId: string, obligationId: string, amount: string) =>
  w.recon.call<{ remaining: string }>('allocate_receipt', [receiptId, obligationId, amount, `alloc-${uid()}`]);
const batchState = (batch: string) => scalar<string>('SELECT state FROM vr.settlement_batch WHERE batch_id = $1', [batch]);
const lineCount = (batch: string) =>
  scalar<string>('SELECT count(*)::text FROM vr.obligation WHERE settlement_batch_id = $1', [batch]);
/** A superuser's write that no trigger sees. */
async function behindTheTriggers(sql: string, params: unknown[]): Promise<void> {
  const client = await admin.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL session_replication_role = replica');
    await client.query(sql, params);
    await client.query('COMMIT');
  } finally {
    client.release();
  }
}

describe('settlement batches', () => {
  test('a finance maker proposes a batch, a different person approves its digest, operations commits it once', async () => {
    const w = await merchantWorld();
    const f = await settlementFinance(w);
    const d = await settlementDestination(w);
    await prefund(w, '10000');
    const propose = (amounts: unknown, o: { due?: string | null; ttl?: number; reason?: string; evidence?: string;
                                            destination?: string } = {}) =>
      f.makerA.call('propose_settlement_batch', [w.book, o.destination ?? d.destination_id, amounts,
        o.due === undefined ? new Date(Date.now() + 86_400_000).toISOString() : o.due,
        o.reason ?? 'weekly settlement', o.evidence ?? 'statement-1', o.ttl ?? 600]);
    await rejectsWith(propose([]), 'VR422', /1-100 lines/);
    await rejectsWith(propose(Array.from({ length: 101 }, () => '1')), 'VR422', /1-100 lines/);
    await rejectsWith(propose(['100', '0']), 'VR422', /positive/);
    await rejectsWith(propose(['100', '-5']), 'VR422', /minor units/);
    await rejectsWith(propose(['9'.repeat(38), '9'.repeat(38)]), 'VR422', /38 digits/);
    await rejectsWith(propose(['100'], { due: null }), 'VR422', /due date/);
    await rejectsWith(propose(['100'], { ttl: 0 }), 'VR422', /lifetime/);
    await rejectsWith(propose(['100'], { reason: 'x' }), 'VR422', /reason/);
    await rejectsWith(propose(['100'], { evidence: 'x' }), 'VR422', /evidence/);
    await rejectsWith(propose(['100'], { destination: uuid() }), 'VR403', /not an approved settlement destination/);

    // The maker names lines; the kernel computes the total.
    const p = await proposeBatch(f.makerA, w.book, d.destination_id, ['3000', '1500', '500']);
    assert.deepEqual([p.total, p.lines, p.destination_id, p.destination_version],
                     ['5000', ['3000', '1500', '500'], d.destination_id, 1]);
    // Nothing commits before an approval: there is no batch to commit.
    await rejectsWith(commitBatch(w.ops, p.proposal_id, p.payload_digest), 'VR403', /not in the caller's scope/);
    await rejectsWith(approveBatch(f.makerA, p), 'VR428');
    await rejectsWith(approveBatch(f.makerA2, p), 'VR428', /different people/);
    await rejectsWith(approveBatch(f.checkerB, { ...p, payload_digest: '0'.repeat(64) }), 'VR409', /digest/);
    const a = await approveBatch(f.checkerB, p);
    assert.deepEqual([a.batch_id, a.state, a.total, a.destination_version], [p.proposal_id, 'APPROVED', '5000', 1]);
    await rejectsWith(approveBatch(f.checkerB, p), 'VR409', /already consumed/);
    assert.deepEqual(await row(
      'SELECT checker_person_id, result_batch_id FROM vr.approval_consumption WHERE proposal_id = $1', [p.proposal_id]),
      { checker_person_id: f.personB, result_batch_id: p.proposal_id });
    // An approval moves nothing.
    assert.deepEqual(await nonZero(w.book), { P100: 10000n, M200: 10000n });

    // Two operations people commit the same batch at once: one commit, one refusal.
    const ops = [w.ops, await bound('operations', w.tenant, await person('ops-2'))];
    const keys = [`settle-${uid()}`, `settle-${uid()}`];
    const commit = () => settle(ops.map((k, i) => commitBatch(k, p.proposal_id, p.payload_digest, keys[i])));
    const both = await commit();
    assert.equal(both.ok.length, 1);
    assert.deepEqual(both.errors.map((e) => e.code), ['VR409']);
    assert.match(both.errors[0]!.message, /this settlement batch was already committed/);
    const c = both.ok[0]!;
    assert.deepEqual([c.batch_id, c.state, c.total, c.destination_id, c.destination_version, c.replayed],
                     [p.proposal_id, 'COMMITTED', '5000', d.destination_id, 1, false]);
    assert.deepEqual(c.lines.map((l) => [l.line, l.amount, l.state]), [[1, '3000', 'OPEN'], [2, '1500', 'OPEN'], [3, '500', 'OPEN']]);
    assert.deepEqual((await admin.query(
      `SELECT batch_line, amount::text, settlement_destination_id, source_journal_id, state
         FROM vr.obligation WHERE settlement_batch_id = $1 ORDER BY batch_line`, [p.proposal_id])).rows,
      c.lines.map((l) => ({ batch_line: l.line, amount: l.amount, settlement_destination_id: d.destination_id,
                            source_journal_id: l.journal_id, state: 'OPEN' })));
    assert.deepEqual(await nonZero(w.book), { P100: 5000n, P140: 5000n, M200: 5000n, M240: 5000n });
    // The winner's key replays the commit; the other key, and any new one, is refused.
    const again = await commit();
    assert.deepEqual(again.ok.map((r) => [r.replayed, r.lines]), [[true, c.lines]]);
    assert.deepEqual(again.errors.map((e) => e.code), ['VR409']);
    await rejectsWith(commitBatch(w.ops, p.proposal_id, p.payload_digest), 'VR409', /already committed/);
    assert.deepEqual((await outboxTypes(w.tenant)).filter((t) => /^(approval|settlement)/.test(t)),
      ['approval.proposed', 'settlement_destination.approved', 'approval.proposed', 'settlement_batch.approved',
       'settlement.committed', 'settlement.committed', 'settlement.committed', 'settlement_batch.committed']);
    await assertBookIntegrity(w.book);
  });

  test('altered batch after approval: a forged or borrowed digest, an edited batch and a changed destination are '
     + 'refused at commit', async () => {
    const w = await merchantWorld({ destinationCooling: 1 });
    const f = await settlementFinance(w);
    await prefund(w, '10000');
    const v1 = await approveDestination(w, f);
    const one = await proposeBatch(f.makerA, w.book, v1.destination_id, ['3000', '2000']);
    const other = await proposeBatch(f.makerA, w.book, v1.destination_id, ['3000', '2000']);
    const late = await proposeBatch(f.makerA, w.book, v1.destination_id, ['500']);
    await approveBatch(f.checkerB, one);
    await approveBatch(f.checkerB, other);

    // The digest names one batch: a forged one, or another approved batch's, commits nothing.
    await rejectsWith(commitBatch(w.ops, one.proposal_id, '0'.repeat(64)), 'VR409', /does not match its approval/);
    await rejectsWith(commitBatch(w.ops, one.proposal_id, other.payload_digest), 'VR409', /does not match its approval/);

    // An approved batch cannot be edited.
    await rejectsWith(admin.query('UPDATE vr.approval_proposal SET settlement_lines = $2 WHERE proposal_id = $1',
      [one.proposal_id, '{4999,1}']), 'VR500');
    for (const set of ['total = total + 1', `due_at = due_at + interval '30 days'`, `payload_digest = repeat('0', 64)`,
                       'settlement_destination_id = gen_random_uuid()']) {
      await rejectsWith(admin.query(`UPDATE vr.settlement_batch SET ${set} WHERE batch_id = $1`, [one.proposal_id]), 'VR500');
    }
    // Marked committed without its lines, it fails the recomputation at the end of the transaction.
    await rejectsWith(admin.query(`UPDATE vr.settlement_batch SET state = 'COMMITTED', committed_at = now()
                                    WHERE batch_id = $1`, [one.proposal_id]), 'VR500', /does not match its approved lines/);
    // One edited behind the triggers' back, the same total split another way, no longer digests.
    await behindTheTriggers('UPDATE vr.approval_proposal SET settlement_lines = $2 WHERE proposal_id = $1',
      [one.proposal_id, '{4999,1}']);
    await rejectsWith(commitBatch(w.ops, one.proposal_id, one.payload_digest), 'VR409', /does not match its approval/);
    assert.equal(await batchState(one.proposal_id), 'APPROVED');

    // The destination changes after the approval: nothing commits while the new version cools, and after
    // it the approved batch names a superseded version.
    const v2 = await approveDestination(w, f);
    await rejectsWith(commitBatch(w.ops, other.proposal_id, other.payload_digest), 'VR423', /version 2 is cooling until/);
    await cooled(v2);
    await rejectsWith(commitBatch(w.ops, other.proposal_id, other.payload_digest), 'VR412',
      /version 1 was superseded by version 2/);
    // A batch proposed before the change is not approved after it.
    await rejectsWith(approveBatch(f.checkerB, late), 'VR412', /changed after the proposal/);
    assert.equal(await scalar('SELECT count(*)::text FROM vr.settlement_batch WHERE batch_id = $1', [late.proposal_id]), '0');

    // A new batch to the version in force commits, once.
    const fresh = await proposeBatch(f.makerA, w.book, v2.destination_id, ['700']);
    await approveBatch(f.checkerB, fresh);
    assert.equal((await commitBatch(w.ops, fresh.proposal_id, fresh.payload_digest)).destination_version, 2);
    await rejectsWith(commitBatch(w.ops, fresh.proposal_id, fresh.payload_digest), 'VR409', /already committed/);

    // An approval that expires before the commit commits nothing.
    const short = await proposeBatch(f.makerA, w.book, v2.destination_id, ['100'], { ttlSeconds: 2 });
    await approveBatch(f.checkerB, short);
    await sleep(2100);
    await rejectsWith(commitBatch(w.ops, short.proposal_id, short.payload_digest), 'VR410');

    for (const b of [one, other, short]) assert.equal(await lineCount(b.proposal_id), '0');
    assert.deepEqual(await nonZero(w.book), { P100: 9300n, P140: 700n, M200: 9300n, M240: 700n });
    await assertBookIntegrity(w.book);
  });

  test('a partial receipt shows the remaining amount; no batch-wide success on one receipt; overdue residual value',
    async () => {
    const w = await merchantWorld();
    const f = await settlementFinance(w);
    const d = await settlementDestination(w);
    await prefund(w, '10000');
    const p = await proposeBatch(f.makerA, w.book, d.destination_id, ['3000', '2000'],
                                 { dueAt: new Date(Date.now() - 3_600_000) });
    await approveBatch(f.checkerB, p);
    const [l1, l2] = (await commitBatch(w.ops, p.proposal_id, p.payload_digest)).lines;
    // What the merchant's API login reads of its batch.
    const view = async () => (await w.api.pool.query(
      `SELECT state, total::text, discharged_total::text AS received, (total - discharged_total)::text AS remaining,
              due_at < now() AND discharged_total < total AS overdue
         FROM vr.settlement_batch WHERE batch_id = $1`, [p.proposal_id])).rows[0];
    assert.deepEqual(await view(), { state: 'COMMITTED', total: '5000', received: '0', remaining: '5000', overdue: true });

    const r1 = await receipt(w, '3000');
    await allocate(w, r1.receipt_id, l1!.obligation_id, '1000');
    assert.deepEqual(await view(), { state: 'PARTIAL', total: '5000', received: '1000', remaining: '4000', overdue: true });
    await allocate(w, r1.receipt_id, l1!.obligation_id, '2000');
    // One line received in full: the batch is still partial, and its overdue remainder shows.
    assert.equal(await scalar('SELECT state FROM vr.obligation WHERE obligation_id = $1', [l1!.obligation_id]), 'DISCHARGED');
    assert.deepEqual(await view(), { state: 'PARTIAL', total: '5000', received: '3000', remaining: '2000', overdue: true });
    assert.ok(!(await outboxTypes(w.tenant)).includes('settlement_batch.received'));
    // Another tenant's API login reads nothing of it.
    const stranger = await merchantWorld();
    assert.deepEqual((await stranger.api.pool.query('SELECT batch_id FROM vr.settlement_batch WHERE batch_id = $1',
      [p.proposal_id])).rows, []);

    // Not received while a line is unpaid, whoever writes it.
    await rejectsWith(admin.query(`UPDATE vr.settlement_batch SET state = 'RECEIVED' WHERE batch_id = $1`,
      [p.proposal_id]), '23514', /settlement_batch_state/);
    await rejectsWith(admin.query(`UPDATE vr.settlement_batch SET state = 'RECEIVED', discharged_total = total
                                    WHERE batch_id = $1`, [p.proposal_id]), 'VR500', /does not match its approved lines/);

    const r2 = await receipt(w, '2000');
    await allocate(w, r2.receipt_id, l2!.obligation_id, '2000');
    assert.deepEqual(await view(), { state: 'RECEIVED', total: '5000', received: '5000', remaining: '0', overdue: false });
    assert.equal((await outboxTypes(w.tenant, p.proposal_id)).filter((t) => t === 'settlement_batch.received').length, 1);
    await rejectsWith(admin.query(`UPDATE vr.settlement_batch SET state = 'PARTIAL' WHERE batch_id = $1`,
      [p.proposal_id]), 'VR412', /RECEIVED -> PARTIAL is not allowed/);
    assert.deepEqual(await nonZero(w.book), { P100: 5000n, M200: 5000n });
    await assertBookIntegrity(w.book);
  });

  test('a batch commits whole or not at all: short funds and a paused tenant leave it approved', async () => {
    const w = await merchantWorld();
    const f = await settlementFinance(w);
    const d = await settlementDestination(w);
    await prefund(w, '1000');
    const p = await proposeBatch(f.makerA, w.book, d.destination_id, ['600', '300', '200']);
    await approveBatch(f.checkerB, p);
    // The third line overdraws the available funds: no line is posted.
    await rejectsWith(commitBatch(w.ops, p.proposal_id, p.payload_digest), 'VR402');
    assert.deepEqual([await batchState(p.proposal_id), await lineCount(p.proposal_id)], ['APPROVED', '0']);
    assert.deepEqual(await nonZero(w.book), { P100: 1000n, M200: 1000n });

    await prefund(w, '100');
    await w.ops.call('pause_tenant', ['regulatory hold']);
    await rejectsWith(commitBatch(w.ops, p.proposal_id, p.payload_digest), 'VR423', /paused/);
    assert.deepEqual([await batchState(p.proposal_id), await lineCount(p.proposal_id)], ['APPROVED', '0']);
    await resume(w, f);
    const c = await commitBatch(w.ops, p.proposal_id, p.payload_digest);
    assert.deepEqual(c.lines.map((l) => l.amount), ['600', '300', '200']);
    assert.deepEqual(await nonZero(w.book), { P140: 1100n, M240: 1100n });
    await assertBookIntegrity(w.book);
  });

  test('the authority epoch fences a batch proposed or approved under an older one, and an advance and a commit at the '
     + 'same time cannot miss each other', async () => {
    const w = await merchantWorld();
    const f = await settlementFinance(w);
    const d = await settlementDestination(w);
    await prefund(w, '10000');
    const prov = await provisioner();
    const epoch = () => scalar<number>('SELECT current_epoch::int FROM vr.authority_epoch');
    const propose = (amounts: string[]) => proposeBatch(f.makerA, w.book, d.destination_id, amounts);
    const approved = async (amounts: string[]) => {
      const p = await propose(amounts);
      await approveBatch(f.checkerB, p);
      return p;
    };
    const commit = (k: typeof w.ops, p: BatchProposal) => commitBatch(k, p.proposal_id, p.payload_digest);

    // A batch names the epoch in force when it was proposed, and no other proposal names one, whoever writes it.
    const before = await epoch();
    const undecided = await propose(['300']);
    const batch = await approved(['600', '400']);
    assert.deepEqual((await w.api.pool.query(
      `SELECT action, authorization_epoch::int AS epoch FROM vr.approval_proposal ORDER BY created_at`)).rows,
      [{ action: 'SETTLEMENT_DESTINATION', epoch: null }, { action: 'SETTLEMENT_BATCH', epoch: before },
       { action: 'SETTLEMENT_BATCH', epoch: before }]);
    for (const [action, value] of [['SETTLEMENT_BATCH', 'NULL'], ['SETTLEMENT_DESTINATION', String(before)]]) {
      await rejectsWith(admin.query(
        `INSERT INTO vr.approval_proposal
         SELECT (jsonb_populate_record(p, jsonb_build_object('proposal_id', gen_random_uuid(),
                                                             'authorization_epoch', ${value}::bigint))).*
           FROM vr.approval_proposal p WHERE p.tenant_id = $1 AND p.action = $2 LIMIT 1`, [w.tenant, action]), '23514',
        /violates check constraint "approval_proposal_epoch"/);
    }

    // After an advance neither the approval nor the commit of an older batch goes through.
    await prov.call('prov_advance_epoch');
    const older = new RegExp('settlement batch was proposed under authority epoch '
      + `${before}; current epoch is ${before + 1}`);
    await rejectsWith(approveBatch(f.checkerB, undecided), 'VR423', older);
    await rejectsWith(commit(w.ops, batch), 'VR423', older);
    // The epoch is part of what was approved: written into the old batch behind the triggers' back, the current one no
    // longer digests.
    await behindTheTriggers('UPDATE vr.approval_proposal SET authorization_epoch = $2 WHERE proposal_id = ANY ($1)',
      [[undecided.proposal_id, batch.proposal_id], before + 1]);
    await rejectsWith(approveBatch(f.checkerB, undecided), 'VR409', /approved digest does not match the proposal/);
    await rejectsWith(commit(w.ops, batch), 'VR409', /does not match its approval/);
    assert.deepEqual([await batchState(batch.proposal_id), await lineCount(batch.proposal_id)], ['APPROVED', '0']);
    assert.deepEqual(await nonZero(w.book), { P100: 10000n, M200: 10000n });

    // A commit holds the epoch until it ends: an advance at the same time waits for it, and the commit stands.
    const first = await approved(['100']);
    let reached!: () => void;
    let release!: () => void;
    const atCommit = new Promise<void>((r) => { reached = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const slow = await bound('operations', w.tenant, await person('operations-b'),
                             { maxAttempts: 1, beforeCommit: async () => { reached(); await gate; } });
    try {
      const key = `settle-${uid()}`;
      const committing = settle([commitBatch(slow, first.proposal_id, first.payload_digest, key)]);
      await Promise.race([atCommit, committing]);
      const advancing = settle([prov.call<number>('prov_advance_epoch')]);
      await waitsForLock(prov);
      release();
      assert.deepEqual((await committing).ok.map((c) => c.state), ['COMMITTED']);
      assert.equal((await advancing).ok.length, 1);
      // Its replay under the new epoch returns what was committed, and commits nothing.
      const replay = await commitBatch(w.ops, first.proposal_id, first.payload_digest, key);
      assert.deepEqual([replay.state, replay.replayed, await lineCount(first.proposal_id)], ['COMMITTED', true, '1']);
    } finally {
      release();
    }
    // An advance not yet committed holds it: the commit waits, and then finds the epoch moved on.
    const second = await approved(['200']);
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await client.query('UPDATE vr.authority_epoch SET current_epoch = current_epoch + 1, changed_at = now()');
      const committing = settle([commit(w.ops, second)]);
      await waitsForLock(w.ops);
      await client.query('COMMIT');
      assert.deepEqual((await committing).errors.map((e) => e.code), ['VR423']);
    } finally {
      client.release(true);
    }
    assert.deepEqual([await batchState(second.proposal_id), await lineCount(second.proposal_id)], ['APPROVED', '0']);
    assert.deepEqual(await nonZero(w.book), { P100: 9900n, P140: 100n, M200: 9900n, M240: 100n });
    await assertBookIntegrity(w.book);
  });
});
