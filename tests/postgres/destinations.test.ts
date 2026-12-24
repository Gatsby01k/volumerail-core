// Settlement destinations (0011): the bank destination a merchant is settled to is allowlisted by two
// people as an immutable version of the book's allowlist. A settlement names the version in force, an
// approval covers exactly the destination and the version it was proposed for, and one operations
// person can stop settlement at once by revoking the destination.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, approveBatch, approveDestination, bound, commitBatch, cooled, financeFor, merchantWorld, outboxTypes, person,
  platformWorld, prefund, proposeBatch, proposeDestination, rejectsWith, resume, row, scalar, settle, settlementFinance,
  settleTo, sha, sleep, uid, uuid, waitsForLock,
  type CommittedBatch, type Destination, type DestinationProposal, type MerchantWorld,
} from './harness.ts';

type Approved = Omit<Destination, 'digest' | 'country'>;
interface Revoked { destination_id: string; version: number; changed: boolean }

const approve = (k: Kernel, p: DestinationProposal) =>
  k.call<Approved>('approve_settlement_destination', [p.proposal_id, p.payload_digest]);
const revoke = (w: MerchantWorld, reason = 'suspected destination tampering') =>
  w.ops.call<Revoked>('revoke_settlement_destination', [w.book, reason]);
const latestVersion = (book: string) =>
  scalar<string>('SELECT max(version)::text FROM vr.settlement_destination WHERE book_id = $1', [book]);
const versionRow = (id: string) => row<Record<string, unknown>>(
  `SELECT version, status, destination_digest, country, merchant_party_id, asset_id, proposal_id, reason,
          recorded_by_person_id
     FROM vr.settlement_destination WHERE destination_id = $1`, [id]);

describe('settlement destinations', () => {
  test('a new settlement destination is allowlisted by a finance maker and a different person; settlement names it', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '5000');
    // Before an approval nothing settles, whatever destination the caller names.
    await rejectsWith(settleTo(w, uuid()), 'VR423', /no approved settlement destination in force/);

    const digest = sha(`bank-account-${uid()}`);
    const prop = await proposeDestination(f.makerA, w.book, digest, 'GH');
    assert.deepEqual([prop.destination_version, prop.replaces_version], [1, null]);
    await rejectsWith(approve(f.makerA, prop), 'VR428');
    await rejectsWith(approve(f.makerA2, prop), 'VR428', /different people/);
    await rejectsWith(f.checkerB.call('approve_settlement_destination', [prop.proposal_id, '0'.repeat(64)]), 'VR409', /digest/);
    await rejectsWith(settleTo(w, uuid()), 'VR423', /no approved settlement destination in force/);

    const d = await approve(f.checkerB, prop);
    assert.equal(d.version, 1);
    assert.deepEqual(await versionRow(d.destination_id), {
      version: 1, status: 'APPROVED', destination_digest: digest, country: 'GH', merchant_party_id: w.merchantParty,
      asset_id: w.asset, proposal_id: prop.proposal_id, reason: null, recorded_by_person_id: f.personB,
    });
    assert.deepEqual(await row(
      'SELECT checker_person_id, result_destination_id, result_journal_id FROM vr.approval_consumption WHERE proposal_id = $1',
      [prop.proposal_id]), { checker_person_id: f.personB, result_destination_id: d.destination_id, result_journal_id: null });
    await rejectsWith(approve(f.checkerB, prop), 'VR409', /already consumed/);

    const s = await settleTo(w, d.destination_id, '3000');
    assert.deepEqual([s.state, s.destination_id, s.destination_version], ['OPEN', d.destination_id, 1]);
    assert.deepEqual(await row(
      'SELECT settlement_destination_id, bank_destination_ref FROM vr.obligation WHERE obligation_id = $1', [s.obligation_id]),
      { settlement_destination_id: d.destination_id, bank_destination_ref: digest });
    // The obligation keeps the destination it was committed to.
    await rejectsWith(admin.query('UPDATE vr.obligation SET bank_destination_ref = $2 WHERE obligation_id = $1',
      [s.obligation_id, sha('elsewhere')]), 'VR500', /immutable/);
    const events = (await outboxTypes(w.tenant)).filter((t) => /^(approval|settlement)/.test(t));
    assert.deepEqual(events, ['approval.proposed', 'settlement_destination.approved', 'approval.proposed',
                              'settlement_batch.approved', 'settlement.committed', 'settlement_batch.committed']);
  });

  test('an approval covers the exact destination: a mutated proposal, an expired one and malformed input are refused', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    const propose = (digest: string, country: string, evidence: string, reason: string, ttl: number) =>
      f.makerA.call('propose_settlement_destination', [w.book, digest, country, evidence, reason, ttl]);
    await rejectsWith(propose('GH-0123-456789', 'GH', 'bank-letter', 'new account', 600), 'VR422', /sha256 digest/);
    await rejectsWith(propose(sha('x'), 'gh', 'bank-letter', 'new account', 600), 'VR422', /country/);
    await rejectsWith(propose(sha('x'), 'GH', 'x', 'new account', 600), 'VR422', /ownership evidence/);
    await rejectsWith(propose(sha('x'), 'GH', 'bank-letter', 'n', 600), 'VR422', /reason/);
    await rejectsWith(propose(sha('x'), 'GH', 'bank-letter', 'new account', 0), 'VR422', /lifetime/);

    // RT-D02. A proposal cannot be edited. One edited behind the kernel's back (a superuser bypassing
    // its triggers) no longer matches its digest, so the checker's approval of what they saw fails.
    const prop = await proposeDestination(f.makerA, w.book);
    await rejectsWith(admin.query('UPDATE vr.approval_proposal SET destination_digest = $2 WHERE proposal_id = $1',
      [prop.proposal_id, sha('attacker')]), 'VR500');
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query('UPDATE vr.approval_proposal SET destination_digest = $2 WHERE proposal_id = $1',
        [prop.proposal_id, sha(`attacker-${uid()}`)]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    await rejectsWith(approve(f.checkerB, prop), 'VR409', /digest/);
    assert.equal(await latestVersion(w.book), null);

    const short = await proposeDestination(f.makerA, w.book, undefined, 'GH', 1);
    await sleep(1100);
    await rejectsWith(approve(f.checkerB, short), 'VR410');

    // An approved version is immutable too.
    const d = await approveDestination(w, f);
    await rejectsWith(admin.query('UPDATE vr.settlement_destination SET destination_digest = $2 WHERE destination_id = $1',
      [d.destination_id, sha('attacker')]), 'VR500');
    await rejectsWith(admin.query('DELETE FROM vr.settlement_destination WHERE destination_id = $1', [d.destination_id]), 'VR500');
  });

  test('a change of destination needs its own approval; a stale approval and a superseded destination are refused', async () => {
    const w = await merchantWorld({ destinationCooling: 4 }); // long enough for the checks below on a busy machine
    const f = await financeFor(w.tenant);
    const fs = await settlementFinance(w);
    await prefund(w, '5000');
    const v1 = await approveDestination(w, f);
    // Two proposals made while version 1 is in force, each to replace it.
    const a = await proposeDestination(f.makerA, w.book, sha(`bank-a-${uid()}`));
    const b = await proposeDestination(f.makerA, w.book, sha(`bank-b-${uid()}`), 'NG');
    assert.deepEqual([a.destination_version, a.replaces_version, b.destination_version], [2, 1, 2]);
    const v2 = await approve(f.checkerB, a);
    assert.equal(v2.version, 2);
    // b would replace version 1, which is no longer in force: refused, not applied on top of version 2.
    await rejectsWith(approve(f.checkerB, b), 'VR412', /changed after the proposal/);
    assert.equal(await latestVersion(w.book), '2');

    // Settlement names the version in force, once it has taken effect after the book's cooling (0015).
    await rejectsWith(settleTo(w, v2.destination_id), 'VR423', /version 2 is cooling until/);
    await cooled(v2);
    await rejectsWith(settleTo(w, v1.destination_id), 'VR412', /version 1 was superseded by version 2/);
    // A commit replays by its key; the same key for another batch is refused (0024).
    const batch = async () => {
      const p = await proposeBatch(fs.makerA, w.book, v2.destination_id, ['700']);
      await approveBatch(fs.checkerB, p);
      return p;
    };
    const [b1, b2] = [await batch(), await batch()];
    const key = `settle-${uid()}`;
    const s = await commitBatch(w.ops, b1.proposal_id, b1.payload_digest, key);
    assert.equal(s.destination_version, 2);
    const again = await commitBatch(w.ops, b1.proposal_id, b1.payload_digest, key);
    assert.deepEqual([again.lines[0]!.obligation_id, again.replayed], [s.lines[0]!.obligation_id, true]);
    await rejectsWith(commitBatch(w.ops, b2.proposal_id, b2.payload_digest, key), 'VR409');
  });

  test('one operations person revokes the destination at once, also while paused; only two people restore settlement', async () => {
    const w = await merchantWorld({ destinationCooling: 1 });
    const f = await financeFor(w.tenant);
    await prefund(w, '5000');
    await rejectsWith(revoke(w), 'VR412', /no settlement destination to revoke/);
    const v1 = await approveDestination(w, f);
    const pending = await proposeDestination(f.makerA, w.book); // would replace version 1

    await w.ops.call('pause_tenant', ['suspected account takeover']);
    const r = await revoke(w);
    assert.deepEqual([r.version, r.changed], [2, true]);
    const again = await revoke(w);
    assert.deepEqual([again.version, again.changed], [2, false]);
    const revoked = await versionRow(r.destination_id);
    assert.deepEqual([revoked.status, revoked.destination_digest, revoked.reason],
      ['REVOKED', null, 'suspected destination tampering']);
    await resume(w, f);

    await rejectsWith(settleTo(w, v1.destination_id), 'VR423', /no approved settlement destination in force/);
    await rejectsWith(approve(f.checkerB, pending), 'VR412', /changed after the proposal/);
    const v3 = await approveDestination(w, f);
    assert.equal(v3.version, 3);
    await cooled(v3);
    await rejectsWith(settleTo(w, v1.destination_id), 'VR412', /superseded by version 3/);
    assert.equal((await settleTo(w, v3.destination_id)).destination_version, 3);
    const events = (await outboxTypes(w.tenant)).filter((t) => t.startsWith('settlement'));
    assert.deepEqual(events, ['settlement_destination.approved', 'settlement_destination.revoked',
                              'settlement_destination.approved', 'settlement_batch.approved', 'settlement.committed',
                              'settlement_batch.committed']);
  });

  test('destinations are tenant-scoped: another tenant can neither see, propose, approve, revoke nor settle to them', async () => {
    const a = await merchantWorld();
    const b = await merchantWorld();
    const fa = await financeFor(a.tenant);
    const fb = await financeFor(b.tenant);
    await prefund(a, '1000');
    const da = await approveDestination(a, fa);
    const db = await approveDestination(b, fb);
    const pa = await proposeDestination(fa.makerA, a.book);

    await rejectsWith(proposeDestination(fb.makerA, a.book), 'VR403');
    await rejectsWith(approve(fb.checkerB, pa), 'VR403');
    await rejectsWith(b.ops.call('revoke_settlement_destination', [a.book, 'not our book']), 'VR403');
    // Another tenant's destination, approved and in force there, is no destination of this book.
    await rejectsWith(settleTo(a, db.destination_id), 'VR403', /not an approved settlement destination of this book/);
    // Nor can it approve or commit another tenant's settlement batch (0024).
    const fsa = await settlementFinance(a);
    const ba = await proposeBatch(fsa.makerA, a.book, da.destination_id, ['100']);
    await rejectsWith(approveBatch(fb.checkerB, ba), 'VR403');
    await approveBatch(fsa.checkerB, ba);
    await rejectsWith(commitBatch(b.ops, ba.proposal_id, ba.payload_digest), 'VR403', /settlement batch is not in the caller's scope/);
    // A corporate book has no settlement destinations.
    const pw = await platformWorld();
    await rejectsWith(proposeDestination(pw.makerA, pw.book), 'VR403', /not a servicing book/);

    // Each tenant's logins see only their own allowlist; the merchant API sees it as the merchant's own.
    const visible = async (k: Kernel) => (await k.pool.query<{ destination_id: string }>(
      'SELECT destination_id FROM vr.settlement_destination ORDER BY destination_id')).rows.map((r) => r.destination_id);
    assert.deepEqual(await visible(a.api), [da.destination_id]);
    assert.deepEqual(await visible(b.api), [db.destination_id]);
    assert.deepEqual(await visible(fb.checkerB), [db.destination_id]);
    await rejectsWith(a.api.pool.query('INSERT INTO vr.settlement_destination (tenant_id, book_id, version, status, '
      + 'merchant_party_id, asset_id, reason, recorded_by_login, recorded_by_person_id) VALUES ($1, $2, 9, \'REVOKED\', $3, $4, '
      + '\'forged\', session_user, $5)', [a.tenant, a.book, a.merchantParty, a.asset, fa.personA]), '42501');
  });

  test('a revocation waits for a settlement in flight; concurrent approvals create each version once', async () => {
    const w = await merchantWorld({ destinationCooling: 1 });
    const f = await financeFor(w.tenant);
    await prefund(w, '5000');
    await approveDestination(w, f);
    const checkerC = await bound('finance', w.tenant, await person('finance-c'));

    // One proposal approved by two checkers at once: consumed once.
    const same = await proposeDestination(f.makerA, w.book);
    const once = await settle([approve(f.checkerB, same), approve(checkerC, same)]);
    assert.equal(once.ok.length, 1);
    assert.deepEqual(once.errors.map((e) => e.code), ['VR409']);
    // Two proposals for the same version approved at once: one version.
    const x = await proposeDestination(f.makerA, w.book);
    const y = await proposeDestination(f.makerA, w.book);
    const one = await settle([approve(f.checkerB, x), approve(checkerC, y)]);
    assert.equal(one.ok.length, 1);
    assert.deepEqual(one.errors.map((e) => e.code), ['VR412']);
    assert.equal(await latestVersion(w.book), '3');
    const current = one.ok[0]!;
    await cooled(current);

    // A settlement in flight holds the book lock: the revocation waits for it and takes effect after it.
    let reached!: () => void;
    let release!: () => void;
    const atCommit = new Promise<void>((r) => { reached = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const slow = await bound('operations', w.tenant, await person('ops'),
      { beforeCommit: async () => { reached(); await gate; } });
    const fs = await settlementFinance(w);
    const b = await proposeBatch(fs.makerA, w.book, current.destination_id, ['100']);
    await approveBatch(fs.checkerB, b);
    try {
      const settling = commitBatch(slow, b.proposal_id, b.payload_digest);
      await atCommit; // the settlement has passed every check and has not committed yet
      let done = false;
      const revoking = revoke(w).finally(() => { done = true; });
      await waitsForLock(w.ops);
      assert.equal(done, false, 'the revocation waits for the settlement in flight');
      release();
      const s: CommittedBatch = await settling;
      const r = await revoking;
      assert.equal(await scalar<string>(
        `SELECT (o.created_at < d.effective_at)::text FROM vr.obligation o, vr.settlement_destination d
          WHERE o.obligation_id = $1 AND d.destination_id = $2`, [s.lines[0]!.obligation_id, r.destination_id]), 'true',
        'the settlement happened before the revocation took effect');
      await rejectsWith(settleTo(w, current.destination_id), 'VR423', /no approved settlement destination in force/);
    } finally {
      release();
      await slow.close();
    }
  });
});
