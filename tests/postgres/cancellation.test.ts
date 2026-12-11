// Cancellation of an approved settlement batch (0029): one person in finance takes the approval's authority back,
// with a reason, before operations commits the batch. The batch is cancelled for good: nothing moved, nothing commits
// from it, and the approval stays in the record. A committed batch is not cancelled. A commit and a cancellation at
// the same time wait for each other, and the second finds what the first did.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel, KernelOptions } from '../../modules/finance/kernel.ts';
import {
  admin, approveBatch, assertBookIntegrity, bound, commitBatch, executed, journals, merchantWorld, nonZero, observe,
  person, prefund, proposeBatch, rejectsWith, row, scalar, settle, settlementDestination, settlementFinance, sha, sleep,
  uid, uuid, waitsForLock, type BatchProposal, type MerchantWorld,
} from './harness.ts';

interface Cancellation {
  batch_id: string; state: string; total: string; cancelled_at: string; cancellation_reason: string;
}

const WRONG = 'the statement behind the batch was wrong; finance will propose again';

const cancel = (k: Kernel, p: BatchProposal, reason: string | null = WRONG, digest = p.payload_digest) =>
  k.call<Cancellation>('cancel_settlement_batch', [p.proposal_id, digest, reason]);
const commit = (k: Kernel, p: BatchProposal) => commitBatch(k, p.proposal_id, p.payload_digest);
/** A batch that finance person A proposed and person B approved: authority to settle that nobody has used. */
async function approved(w: MerchantWorld, amounts: string[], ttlSeconds = 600): Promise<BatchProposal> {
  const f = await settlementFinance(w);
  const d = await settlementDestination(w);
  const p = await proposeBatch(f.makerA, w.book, d.destination_id, amounts, { ttlSeconds });
  await approveBatch(f.checkerB, p);
  return p;
}
/** A batch as the superuser reads it: its state, what committed from it, and its cancellation. */
const recorded = (p: BatchProposal) => row(
  `SELECT b.state, b.committed_at IS NOT NULL AS committed, b.discharged_total::text AS received,
          (SELECT count(*)::int FROM vr.obligation o WHERE o.settlement_batch_id = b.batch_id) AS lines,
          b.cancelled_by_login::text AS login, b.cancelled_by_person_id::text AS person,
          b.cancellation_reason AS reason, b.cancelled_at >= b.approved_at AS after_approval
     FROM vr.settlement_batch b WHERE b.batch_id = $1`, [p.proposal_id]);
const cancelledBy = (k: Kernel, personId: string) => ({
  state: 'CANCELLED', committed: false, received: '0', lines: 0, login: k.login, person: personId, reason: WRONG,
  after_approval: true,
});
const notCancelled = { login: null, person: null, reason: null, after_approval: null };

describe('cancellation of an approved settlement batch', () => {
  test('any one person in finance cancels an approved batch before its commit, with a reason and its exact digest: '
     + 'nothing moves, nothing commits from it, and the lines settle only through a new batch', async () => {
    const w = await merchantWorld();
    const f = await settlementFinance(w);
    const d = await settlementDestination(w);
    await prefund(w, '10000');
    const personC = await person('finance-c');
    const financeC = await bound('finance', w.tenant, personC);
    const one = await approved(w, ['600', '400']);
    const two = await approved(w, ['300']);
    const three = await approved(w, ['200', '100']);
    const undecided = await proposeBatch(f.makerA, w.book, d.destination_id, ['50']);
    const balances = await nonZero(w.book);

    // A cancellation names a reason and the exact digest of the batch.
    for (const reason of ['no', 'x'.repeat(501), null]) {
      await rejectsWith(cancel(f.checkerB, one, reason), 'VR422', /reason of 3-500 characters/);
    }
    for (const digest of [sha(`made-up-${uid()}`), two.payload_digest]) {
      await rejectsWith(cancel(f.checkerB, one, WRONG, digest), 'VR409',
        /the cancelled digest does not match the batch/);
    }
    // It comes from finance, not from operations, which commits, nor from a merchant or a service login; and from the
    // batch's own tenant: the checker, through a login of another tenant, finds no such batch.
    for (const k of [w.ops, w.api, w.recon]) await rejectsWith(cancel(k, one), '42501');
    const checkerElsewhere = await bound('finance', (await merchantWorld()).tenant, f.personB);
    await rejectsWith(cancel(checkerElsewhere, one), 'VR403', /settlement batch is not in the caller's scope/);
    // A proposal no one approved is no batch yet: its maker withdraws it (0028), or a checker rejects it (0025).
    await rejectsWith(cancel(f.makerA, undecided), 'VR403', /settlement batch is not in the caller's scope/);
    for (const p of [one, two, three]) {
      assert.deepEqual(await recorded(p),
        { state: 'APPROVED', committed: false, received: '0', lines: 0, ...notCancelled });
    }

    // One person cancels: the batch's checker, its maker, in another of their logins, or someone else in finance.
    const made = [await cancel(f.checkerB, one), await cancel(f.makerA2, two), await cancel(financeC, three)];
    assert.deepEqual(made.map((c) => [c.batch_id, c.state, c.total, c.cancellation_reason]), [
      [one.proposal_id, 'CANCELLED', '1000', WRONG], [two.proposal_id, 'CANCELLED', '300', WRONG],
      [three.proposal_id, 'CANCELLED', '300', WRONG],
    ]);
    // Each records by whom, through which login and why; nothing was posted and no obligation exists.
    assert.deepEqual(await Promise.all([one, two, three].map(recorded)), [
      cancelledBy(f.checkerB, f.personB), cancelledBy(f.makerA2, f.personA), cancelledBy(financeC, personC),
    ]);
    assert.deepEqual(await nonZero(w.book), balances);
    assert.deepEqual(await journals(w.book, 'J13'), []);

    // It is final: operations commits nothing from it, no one cancels it again, and its approval is not used again.
    for (const p of [one, two, three]) {
      await rejectsWith(commit(w.ops, p), 'VR409', /this settlement batch was cancelled/);
      await rejectsWith(cancel(f.checkerB, p), 'VR409', /this settlement batch was already cancelled/);
      await rejectsWith(approveBatch(f.checkerB, p), 'VR409', /this approval was already consumed/);
    }
    // The approval stays in the record as it was, with the batch as its result.
    assert.deepEqual(await row(
      `SELECT decision, checker_person_id::text AS checker, result_batch_id::text AS batch
         FROM vr.approval_consumption WHERE proposal_id = $1`, [two.proposal_id]),
      { decision: 'APPROVED', checker: f.personB, batch: two.proposal_id });
    // The outbox announces it, about the batch; the batch has the identity of its proposal.
    assert.deepEqual((await admin.query(
      'SELECT event_type, payload FROM vr.outbox WHERE aggregate_id = $1 ORDER BY outbox_id DESC LIMIT 2',
      [one.proposal_id])).rows.map((r) => r.event_type), ['settlement_batch.cancelled', 'settlement_batch.approved']);
    assert.deepEqual(await scalar(
      `SELECT payload FROM vr.outbox WHERE aggregate_id = $1 AND event_type = 'settlement_batch.cancelled'`,
      [one.proposal_id]), { batch_id: one.proposal_id, book_id: w.book, total: '1000' });

    // The merchant reads that its batch was cancelled, when and why, but not by whom.
    const seen = (await w.api.pool.query(
      `SELECT state, cancellation_reason, cancelled_at IS NOT NULL AS dated
         FROM vr.settlement_batch WHERE batch_id = $1`, [one.proposal_id])).rows;
    assert.deepEqual(seen, [{ state: 'CANCELLED', cancellation_reason: WRONG, dated: true }]);
    await rejectsWith(w.api.pool.query('SELECT cancelled_by_login FROM vr.settlement_batch'), '42501');

    // The same lines settle through a new batch, proposed and approved anew.
    const again = await approved(w, ['600', '400']);
    const c = await commit(w.ops, again);
    assert.deepEqual([c.state, c.lines.map((l) => l.amount)], ['COMMITTED', ['600', '400']]);
    assert.deepEqual(await nonZero(w.book), { P100: 9000n, P140: 1000n, M200: 9000n, M240: 1000n });
    await assertBookIntegrity(w.book);
  });

  test('a cancellation gives no authority: past its expiry, without a destination in force, over a frozen book and in '
     + 'a paused tenant a batch is still cancelled; a committed, a partly received and a received batch is not',
  async () => {
    const w = await merchantWorld();
    const f = await settlementFinance(w);
    await prefund(w, '10000');

    // A committed batch settles: it is not cancelled, whatever bank evidence has discharged of it.
    const settled = await approved(w, ['600', '400']);
    const lines = (await commit(w.ops, settled)).lines;
    const moved = await nonZero(w.book);
    assert.deepEqual(moved, { P100: 9000n, P140: 1000n, M200: 9000n, M240: 1000n });
    const credit = await observe(w, { source: 'BANK', assertion: 'BANK_CREDIT', amount: '1000',
                                      movementRef: `bank-${uid()}` });
    const r = await w.recon.call<{ receipt_id: string }>('register_bank_receipt', [credit]);
    const state = { committed: true, lines: 2, ...notCancelled };
    const refused = async (expected: { state: string; received: string }) => {
      await rejectsWith(cancel(f.checkerB, settled), 'VR409', /this settlement batch was already committed/);
      assert.deepEqual(await recorded(settled), { ...state, ...expected });
    };
    await refused({ state: 'COMMITTED', received: '0' });
    assert.deepEqual(await nonZero(w.book), moved);
    await w.recon.call('allocate_receipt', [r.receipt_id, lines[0]!.obligation_id, '600', `alloc-${uid()}`]);
    await refused({ state: 'PARTIAL', received: '600' });
    await w.recon.call('allocate_receipt', [r.receipt_id, lines[1]!.obligation_id, '400', `alloc-${uid()}`]);
    await refused({ state: 'RECEIVED', received: '1000' });

    // What refuses a commit does not refuse a cancellation.
    const lapsed = await approved(w, ['100'], 2);
    const revoked = await approved(w, ['200']);
    const frozen = await approved(w, ['300']);
    const paused = await approved(w, ['400']);
    await sleep(2100);
    await rejectsWith(commit(w.ops, lapsed), 'VR410', /expired/);
    await cancel(f.checkerB, lapsed);
    await w.ops.call('revoke_settlement_destination', [w.book, 'the merchant reported a compromised account']);
    await rejectsWith(commit(w.ops, revoked), 'VR423', /no approved settlement destination in force/);
    await cancel(f.checkerB, revoked);
    assert.equal((await executed(w, uuid(), '50')).outcome, 'UNKNOWN_IDENTITY_DEBIT');
    await rejectsWith(commit(w.ops, frozen), 'VR423', /perimeter is frozen/);
    await cancel(f.checkerB, frozen);
    await w.ops.call('pause_tenant', ['the merchant reported a stolen session']);
    await rejectsWith(commit(w.ops, paused), 'VR423', /paused/);
    await cancel(f.checkerB, paused);
    for (const p of [lapsed, revoked, frozen, paused]) {
      assert.deepEqual(await recorded(p), cancelledBy(f.checkerB, f.personB));
    }
    // Nothing was lifted on the way.
    assert.deepEqual(await row(
      `SELECT t.execution_state, b.restriction_state FROM vr.tenant t JOIN vr.book b ON b.tenant_id = t.tenant_id
        WHERE b.book_id = $1`, [w.book]), { execution_state: 'PAUSED', restriction_state: 'FROZEN' });
    await assertBookIntegrity(w.book);
  });

  test('a commit and a cancellation of one batch at the same time leave one outcome: the second waits for the first, '
     + 'and is refused', async () => {
    const w = await merchantWorld();
    await prefund(w, '10000');
    for (const first of ['commit', 'cancellation'] as const) {
      const p = await approved(w, ['600', '400']);
      const before = await nonZero(w.book);
      // The first stops after its command, before its COMMIT, until the second waits for it. Neither is retried: a
      // deadlock (40P01) would reach the test.
      let reached!: () => void;
      let release!: () => void;
      const atCommit = new Promise<void>((r) => { reached = r; });
      const gate = new Promise<void>((r) => { release = r; });
      const held: KernelOptions = { maxAttempts: 1, beforeCommit: async () => { reached(); await gate; } };
      const ops = await bound('operations', w.tenant, await person('operations-b'),
                              first === 'commit' ? held : { maxAttempts: 1 });
      const fin = await bound('finance', w.tenant, await person('finance-c'),
                              first === 'cancellation' ? held : { maxAttempts: 1 });
      const commands: (() => Promise<unknown>)[] = [() => commit(ops, p), () => cancel(fin, p)];
      const [one, two] = first === 'commit' ? commands : commands.reverse();
      try {
        const leading = one!();
        await Promise.race([atCommit, leading]);
        const following = two!();
        await waitsForLock(first === 'commit' ? fin : ops);
        release();
        const both = await settle([leading, following]);
        // The command refuses (VR409); were it to miss the state, the state machine would (VR412).
        assert.equal(both.ok.length, 1);
        assert.equal(both.errors.length, 1);
        assert.match(both.errors[0]!.code!, /^VR4(09|12)$/);
      } finally {
        release();
      }
      const after = await recorded(p);
      const posted = { P100: before.P100! - 1000n, P140: (before.P140 ?? 0n) + 1000n, M200: before.M200! - 1000n,
                       M240: (before.M240 ?? 0n) + 1000n };
      if (first === 'commit') {
        assert.deepEqual(after, { state: 'COMMITTED', committed: true, received: '0', lines: 2, ...notCancelled });
        assert.deepEqual(await nonZero(w.book), posted);
      } else {
        assert.deepEqual([after.state, after.committed, after.lines], ['CANCELLED', false, 0]);
        assert.deepEqual(await nonZero(w.book), before);
      }
    }
    await assertBookIntegrity(w.book);
  });

  test('the table keeps a cancellation whole and final, whoever writes it: a superuser\'s cancellation without its '
     + 'time, login, person or reason, of a committed batch, one changed or undone afterwards, and an obligation of a '
     + 'cancelled batch are refused', async () => {
    const w = await merchantWorld();
    const f = await settlementFinance(w);
    await prefund(w, '10000');
    const p = await approved(w, ['600', '400']);
    const settled = await approved(w, ['600', '400']);
    await commit(w.ops, settled);
    // What a command would write, written past every command: the superuser passes grants and row security.
    const write = (x: BatchProposal, set: Record<string, string>) => admin.query(
      `UPDATE vr.settlement_batch SET ${Object.entries(set).map(([k, v]) => `${k} = ${v}`).join(', ')}
        WHERE batch_id = $1`, [x.proposal_id]);
    const whole = {
      state: `'CANCELLED'`, cancelled_at: 'now()', cancelled_by_login: 'current_user',
      cancelled_by_person_id: `'${f.personB}'`, cancellation_reason: `'${WRONG}'`,
    };
    const WHOLE = /violates check constraint "settlement_batch_cancellation"/;

    // All four, or none: a cancelled batch that lacks one, or an approved one that has one.
    for (const missing of Object.keys(whole).filter((k) => k !== 'state')) {
      const { [missing as keyof typeof whole]: _, ...rest } = whole;
      await rejectsWith(write(p, rest), '23514', WHOLE);
    }
    await rejectsWith(write(p, { cancellation_reason: `'${WRONG}'` }), '23514', WHOLE);
    await rejectsWith(write(p, { ...whole, cancellation_reason: `'no'` }), '23514',
      /violates check constraint "settlement_batch_cancellation_reason_check"/);
    // A committed batch is not cancelled.
    await rejectsWith(write(settled, whole), 'VR412', /COMMITTED -> CANCELLED is not allowed/);
    assert.equal((await recorded(p)).state, 'APPROVED');

    // A whole cancellation is the row the table takes; after it nothing of it changes.
    await write(p, whole);
    for (const [state, rest] of [['APPROVED', {}], ['COMMITTED', { committed_at: 'now()' }]] as const) {
      await rejectsWith(write(p, { state: `'${state}'`, ...rest }), 'VR412',
        new RegExp(`CANCELLED -> ${state} is not allowed`));
    }
    for (const [column, value] of [
      ['cancelled_at', `now() - interval '1 day'`], ['cancelled_by_login', `'someone-else'`],
      ['cancelled_by_person_id', `'${f.personA}'`], ['cancellation_reason', `'another reason'`],
      ['cancellation_reason', 'NULL'],
    ] as const) {
      await rejectsWith(write(p, { [column]: value }), 'VR500', new RegExp(`${column} can be set only once`));
    }
    await rejectsWith(admin.query('DELETE FROM vr.settlement_batch WHERE batch_id = $1', [p.proposal_id]), 'VR500',
      /cannot be deleted/);
    // No obligation is written into it: the batch is recomputed at the end of the transaction.
    await rejectsWith(admin.query(
      `INSERT INTO vr.obligation (tenant_id, book_id, kind, creditor_party_id, debtor_party_id, asset_id, amount,
                                  bank_destination_ref, settlement_destination_id, source_journal_id,
                                  settlement_batch_id, batch_line)
       SELECT tenant_id, book_id, kind, creditor_party_id, debtor_party_id, asset_id, amount, bank_destination_ref,
              settlement_destination_id, source_journal_id, $2, batch_line
         FROM vr.obligation WHERE settlement_batch_id = $1`, [settled.proposal_id, p.proposal_id]), 'VR500',
      /does not match its approved lines/);
    const { state, lines, person: by, reason } = await recorded(p);
    assert.deepEqual({ state, lines, by, reason }, { state: 'CANCELLED', lines: 0, by: f.personB, reason: WRONG });
    await assertBookIntegrity(w.book);
  });
});
