// A late statement (0044). The statements of the processor's account are complete until some time. When the next one is
// overdue the kernel says so, and later nothing new goes out until it is here. The clock decides, not a worker; two people
// may let a book go on for longer. Periods lie in the past here, so no test waits for a deadline that it does not have to.

import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, approveBatch, approveUnfreeze, assertBookIntegrity, bound, collect, commitBatch, compareStatement, dbTime,
  executed, exportStatement, financeFor, limitsOf, merchantWorld, nonZero, observe, outboxTypes, payout, person, prefund,
  proposeBatch, proposeResume, proposeUnfreeze, provisioner, rejectsWith, row, settle, settlementDestination, sha, uid,
  waitsForLock,
  type ApprovedBatch, type ExportInput, type MerchantWorld, type PayoutLimits, type Proposed, type StatementLine,
} from './harness.ts';

const DAY = 86_400;
const ago = (days: number): string => new Date(Date.now() - days * DAY * 1000).toISOString();
const later = (iso: string, days: number): string => new Date(Date.parse(iso) + days * DAY * 1000).toISOString();

interface Coverage {
  book_id: string; level: 'CURRENT' | 'LATE' | 'STOPPED'; complete_until: string | null; alert_at: string | null;
  stops_at: string | null; announced: boolean;
}
/** What the timer's command says of every servicing book of the tenant. */
const check = async (w: MerchantWorld, k: Kernel = w.recon): Promise<Coverage[]> =>
  (await k.call<{ books: Coverage[] }>('check_statement_coverage', [])).books;
const level = async (w: MerchantWorld): Promise<string> => (await check(w)).map((b) => b.level).join();
const announced = async (w: MerchantWorld) => (await admin.query<{ level: string }>(
  'SELECT level FROM vr.statement_coverage_change WHERE book_id = $1 ORDER BY change_no', [w.book])).rows.map((r) => r.level);

async function funded(w: MerchantWorld, amount: string): Promise<StatementLine> {
  const movement_ref = `prefund-${uid()}`;
  await w.recon.call('recognize_prefund', [await observe(w, { assertion: 'PREFUND_RECEIPT', amount, movementRef: movement_ref })]);
  return { movement_ref, event_type: 'PREFUND_RECEIPT', direction: 'CREDIT', amount };
}
/** An export of a period and its comparison. */
async function shown(w: MerchantWorld, lines: StatementLine[], o: ExportInput) {
  const s = await exportStatement(w, lines, { collectedAt: await dbTime(), ...o });
  return { ...s, ...(await compareStatement(w, s)) };
}
/** A world with 5000 whose statements are complete until so many days ago. */
async function shownUntil(days: number, opts: Parameters<typeof merchantWorld>[0] = {}) {
  const w = await merchantWorld(opts);
  const fund = await funded(w, '5000');
  const first = await shown(w, [fund], { to: ago(days) });
  assert.equal(first.state, 'MATCHED');
  return { w, fund, first };
}
/** The next statement of an account in which nothing moved. */
const quiet = (w: MerchantWorld, from: string, days: number, o: ExportInput = {}) =>
  shown(w, [], { from, to: ago(days), opening: '5000', ...o });
const WAITS = /outgoing payments wait for a complete statement of the processor's account: the last one ends 20/;
const limitArgs = (l: PayoutLimits) => [l.payout_review_from, l.new_beneficiary_review_from, l.payout_velocity_amount,
  l.payout_velocity_count, l.payout_velocity_seconds, l.beneficiary_velocity_amount, l.beneficiary_velocity_count,
  l.statement_alert_seconds, l.statement_stop_seconds];
const changed = async (w: MerchantWorld, o: Partial<PayoutLimits>) => ({ ...(await limitsOf(w.book)).limits, ...o });
const propose = async (w: MerchantWorld, o: Partial<PayoutLimits>) => w.ops.call<Proposed & { raised: string[] }>(
  'propose_payout_limits', [w.book, ...limitArgs(await changed(w, o)), 'the processor cannot export this week',
                            `processor-notice-${uid()}`, 600]);
const approve = (k: Kernel, p: Proposed) => k.call('approve_payout_limits', [p.proposal_id, p.payload_digest]);
const lower = async (w: MerchantWorld, o: Partial<PayoutLimits>) =>
  w.ops.call('lower_payout_limits', [w.book, ...limitArgs(await changed(w, o)), 'the processor sends a statement every day']);

describe('a late statement', () => {
  test('past the stop nothing new goes out, by any command, while evidence is still recorded; the next complete statement opens '
     + 'the book again without anybody\'s decision', async () => {
    const w = await merchantWorld({ payoutReview: { from: '900', newBeneficiaryFrom: '900' } });
    const f = await financeFor(w.tenant);
    const fund = await funded(w, '5000');
    const c = await collect(w, '1000');
    // Until the first statement the time counts from the first movement, which was just now.
    const held = await payout(w, { amount: '100' });
    const committed = await payout(w, { amount: '200' });
    await w.gateway.call('commit_dispatch', [committed.instruction_id]);
    const reviewed = await payout(w, { amount: '900' });
    const checker = await bound('api', w.tenant, await person('merchant-checker'));
    const digest = (await row<{ d: string }>('SELECT payload_digest AS d FROM vr.execution_instruction WHERE instruction_id = $1',
      [reviewed.instruction_id])).d;
    const batch = await proposeBatch(f.makerA, w.book, (await settlementDestination(w)).destination_id, ['400']);
    const approved: ApprovedBatch = await approveBatch(f.checkerB, batch);
    const before = await nonZero(w.book);

    const lines: StatementLine[] = [fund,
      { movement_ref: c.movementRef, event_type: 'COLLECTION_CREDIT', direction: 'CREDIT', amount: '1000' }];
    const old = await shown(w, lines, { to: ago(4) });
    assert.equal(old.state, 'MATCHED');
    const refund = () => w.api.call('accept_refund', [`idem-${uid()}`, `refund-${uid()}`, c.collectionId, '10', '0']);
    const outgoing: [string, () => Promise<unknown>][] = [
      ['accept_payout', () => payout(w, { amount: '1' })], ['accept_refund', refund],
      ['commit_dispatch', () => w.gateway.call('commit_dispatch', [held.instruction_id])],
      ['authorize_send', () => w.gateway.call('authorize_send', [committed.instruction_id])],
      ['approve_payout', () => checker.call('approve_payout', [reviewed.instruction_id, digest])],
      ['commit_settlement', () => commitBatch(w.ops, approved.batch_id, batch.payload_digest)],
    ];
    for (const [name, go] of outgoing) await rejectsWith(go().then(() => name), 'VR423', WAITS);
    assert.deepEqual(await nonZero(w.book), before);
    // It is not a freeze: nobody has to lift it, and evidence goes on being recorded.
    assert.deepEqual(await row('SELECT restriction_state FROM vr.book WHERE book_id = $1', [w.book]), { restriction_state: 'OPEN' });
    const more = await funded(w, '70');

    // A payout waits for the comparison of the next statement, and goes out when that is complete.
    const next = await exportStatement(w, [more], { from: old.to, to: ago(1), opening: '6000', collectedAt: await dbTime() });
    await rejectsWith(payout(w, { amount: '1' }), 'VR423', WAITS);
    const comparing = await w.recon.pool.connect();
    try {
      await comparing.query('BEGIN');
      await comparing.query('SELECT vr_api.compare_statement($1)', [next.statement_id]);
      const ben = await w.api.call<{ beneficiary_version_id: string }>('register_beneficiary', ['MTN_MOMO_GH', sha(uid())]);
      const waiting = payout(w, { amount: '1', beneficiary: ben.beneficiary_version_id });
      await waitsForLock(w.api);
      await comparing.query('COMMIT');
      assert.equal((await waiting).state, 'RESERVED');
    } finally {
      await comparing.query('ROLLBACK').catch(() => undefined);
      comparing.release();
    }
    for (const [, go] of outgoing) await go();
    await assertBookIntegrity(w.book);
  });

  test('only complete statements count, one after another: not one that nobody compared or that has a hole, but one with '
     + 'breaks that two people have seen', async () => {
    const { w, first } = await shownUntil(5);
    const f = await financeFor(w.tenant);
    assert.equal(await level(w), 'STOPPED');
    // Its pages are missing. Two people lift the freeze, and the money still waits for the whole statement.
    const half = await quiet(w, first.to, 1, { pageCount: 2 });
    assert.deepEqual([half.state, half.gaps, await level(w)], ['INCOMPLETE', ['PAGES'], 'STOPPED']);
    await approveUnfreeze(f.checkerB, await proposeUnfreeze(w));
    await rejectsWith(payout(w, { amount: '1' }), 'VR423', WAITS);
    const whole = await exportStatement(w, [], { from: first.to, to: half.to, opening: '5000', collectedAt: await dbTime() });
    assert.equal(await level(w), 'STOPPED');
    assert.equal((await compareStatement(w, whole)).state, 'MATCHED');
    assert.equal(await level(w), 'CURRENT');

    // A line that the books do not have: the statement is here, and what differs is for two people to decide.
    const b = await shownUntil(5);
    const fb = await financeFor(b.w.tenant);
    const odd: StatementLine = { movement_ref: `fee-${uid()}`, event_type: 'FEE', direction: 'DEBIT', amount: '3' };
    const differs = await shown(b.w, [odd], { from: b.first.to, to: ago(1), opening: '5000' });
    assert.deepEqual([differs.state, differs.froze, await level(b.w)], ['BREAKS', true, 'CURRENT']);
    await rejectsWith(payout(b.w, { amount: '1' }), 'VR423', /funding perimeter is frozen: statement_breaks/);
    const lift = await proposeUnfreeze(b.w);
    assert.deepEqual([lift.exposure.statements!.complete_until, lift.exposure.statements!.stops_at, lift.exposure.statements!.matched_until],
      [differs.to, later(differs.to, 4), b.first.to]);
    await approveUnfreeze(fb.checkerB, lift);
    assert.equal((await payout(b.w, { amount: '1' })).state, 'RESERVED');
  });

  test('a shorter export of an earlier period leaves a hole, which ends what the statements show, although the later one was '
     + 'complete when it was compared', async () => {
    const { w, fund, first } = await shownUntil(3);
    const second = await quiet(w, first.to, 1);
    assert.deepEqual([second.state, await level(w)], ['MATCHED', 'CURRENT']);
    // Exported anew and not compared yet, the first one interrupts them; compared, it does not.
    const until = async () => (await check(w))[0]!.complete_until;
    const again = await exportStatement(w, [fund], { to: first.to, collectedAt: await dbTime() });
    assert.equal(await until(), null);
    assert.equal((await compareStatement(w, again)).state, 'MATCHED');
    assert.equal(await until(), second.to);
    const shorter = await shown(w, [fund], { to: ago(5) });
    assert.deepEqual([shorter.version, shorter.state], [3, 'MATCHED']);
    assert.equal(await level(w), 'STOPPED');
    await w.ops.call('pause_tenant', ['the statements are being looked at']);
    const seen = (await proposeResume(w)).exposure.books[0]!.statements!;
    assert.deepEqual([seen.matched_until, seen.complete_until], [shorter.to, shorter.to]);
    assert.deepEqual(seen.open.map((s) => [s.statement_id, s.state, s.gaps]), [[second.statement_id, 'INCOMPLETE', ['PRIOR_PERIOD']]]);
    // A longer one reaches into the next period.
    await exportStatement(w, [fund], { to: ago(2), collectedAt: await dbTime() });
    const over = (await proposeResume(w)).exposure.books[0]!.statements!;
    assert.deepEqual([over.complete_until, over.open.map((s) => [s.state, s.gaps])],
      [null, [['NOT_COMPARED', []], ['INCOMPLETE', ['OVERLAP']]]]);
  });

  test('without any statement the time counts from the first movement, and an account that never moved owes none', async () => {
    const w = await merchantWorld({ statementLimits: { alert: 1, stop: 2 } });
    assert.deepEqual(await check(w),
      [{ book_id: w.book, level: 'CURRENT', complete_until: null, alert_at: null, stops_at: null, announced: false }]);
    await prefund(w, '100');
    const [start] = await check(w);
    assert.ok(start!.stops_at);
    // A payout that began in time and waits for the book until the stop is over is refused too.
    const ben = await w.api.call<{ beneficiary_version_id: string }>('register_beneficiary', ['MTN_MOMO_GH', sha(uid())]);
    const book = await admin.connect();
    try {
      await book.query('BEGIN');
      await book.query('SELECT 1 FROM vr.book WHERE book_id = $1 FOR UPDATE', [w.book]);
      const waiting = settle([payout(w, { amount: '1', beneficiary: ben.beneficiary_version_id })]);
      await waitsForLock(w.api);
      const stopped = async () => (await book.query<{ level: string }>(
        'SELECT c.level FROM vr.book b, vr.statement_coverage(b, clock_timestamp()) c WHERE b.book_id = $1', [w.book])).rows[0]!.level;
      while (await stopped() !== 'STOPPED') await sleep(50);
      await book.query('COMMIT');
      assert.deepEqual((await waiting).errors.map((e) => (e as { code?: string }).code), ['VR423']);
    } finally {
      await book.query('ROLLBACK').catch(() => undefined);
      book.release();
    }
    await prefund(w, '100');
    assert.ok((await check(w))[0]!.stops_at === start!.stops_at, 'another movement gives the book no more time');
    await rejectsWith(payout(w, { amount: '1' }), 'VR423', /wait for a complete statement of the processor's account: there is none yet/);
  });

  test('two people let a book go on without a statement for longer, also past the stop, and raise nothing else there; one '
     + 'person shortens it', async () => {
    const { w, fund } = await shownUntil(6);
    const f = await financeFor(w.tenant);
    await rejectsWith(lower(w, { statement_stop_seconds: 7 * DAY }), 'VR412', /raises statement_stop_seconds; a raise needs a second person/);
    await rejectsWith(propose(w, { statement_stop_seconds: 7 * DAY, payout_velocity_seconds: 60 }), 'VR423', WAITS);
    const p = await propose(w, { statement_alert_seconds: 3 * DAY, statement_stop_seconds: 7 * DAY });
    assert.deepEqual(p.raised, ['statement_alert_seconds', 'statement_stop_seconds']);
    await rejectsWith(payout(w, { amount: '1' }), 'VR423', WAITS);
    await approve(f.checkerB, p);
    assert.equal(await level(w), 'LATE');
    assert.equal((await payout(w, { amount: '1' })).state, 'RESERVED');
    // Another limit whose raise was proposed in time is not raised past the stop.
    const raise = await propose(w, { payout_velocity_seconds: 60 });
    await shown(w, [fund], { to: ago(8) });
    await rejectsWith(approve(f.checkerB, raise), 'VR423', WAITS);
    // A pause holds these two limits as it holds every raise.
    const longer = await propose(w, { statement_stop_seconds: 9 * DAY });
    await w.ops.call('pause_tenant', ['the processor does not answer']);
    await rejectsWith(approve(f.checkerB, longer), 'VR423', /tenant execution is paused/);

    const s = await shownUntil(3);
    assert.equal((await payout(s.w, { amount: '1' })).state, 'RESERVED');
    await lower(s.w, { statement_alert_seconds: DAY, statement_stop_seconds: 2 * DAY });
    await rejectsWith(payout(s.w, { amount: '1' }), 'VR423', WAITS);
  });

  test('each change is announced once: late, stopped, and current again', async () => {
    const quick = await shownUntil(1);
    assert.deepEqual([await level(quick.w), await level(quick.w), await announced(quick.w)], ['CURRENT', 'CURRENT', []]);

    const { w, first } = await shownUntil(3);
    const late = { book_id: w.book, level: 'LATE', complete_until: first.to, alert_at: later(first.to, 2), stops_at: later(first.to, 4) };
    assert.deepEqual(await check(w), [{ ...late, announced: true }]);
    assert.deepEqual(await check(w), [{ ...late, announced: false }]);
    await lower(w, { statement_stop_seconds: 2 * DAY });
    assert.equal(await level(w), 'STOPPED');
    // Two checks at once announce one thing. Both wait for the book, and the second one sees what the first one wrote.
    const next = await exportStatement(w, [], { from: first.to, to: ago(1), opening: '5000', collectedAt: await dbTime() });
    await compareStatement(w, next);
    const book = await admin.connect();
    try {
      await book.query('BEGIN');
      await book.query('SELECT 1 FROM vr.book WHERE book_id = $1 FOR UPDATE', [w.book]);
      const both = settle([check(w), check(w)]);
      await waitsForLock(w.recon, 2);
      await book.query('COMMIT');
      const r = await both;
      assert.deepEqual(r.errors, []);
      assert.deepEqual(r.ok.map(([b]) => b!.announced).sort(), [false, true]);
    } finally {
      await book.query('ROLLBACK').catch(() => undefined);
      book.release();
    }
    assert.equal(await level(w), 'CURRENT');
    assert.deepEqual(await announced(w), ['LATE', 'STOPPED', 'CURRENT']);
    // Back where it was, it is news again: the later statement was replaced and nobody compared the new one.
    await exportStatement(w, [], { from: first.to, to: ago(0.5), opening: '5000', collectedAt: await dbTime() });
    assert.equal(await level(w), 'STOPPED');
    assert.deepEqual(await announced(w), ['LATE', 'STOPPED', 'CURRENT', 'STOPPED']);
    const events = await admin.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM vr.outbox WHERE aggregate_id = $1 AND event_type = 'book.statement_coverage_changed' ORDER BY outbox_id`, [w.book]);
    assert.deepEqual(events.rows.map((e) => e.payload.level), ['LATE', 'STOPPED', 'CURRENT', 'STOPPED']);
    assert.deepEqual(events.rows[0]!.payload, { ...late, change_no: 1 });
  });

  test('reconciliation checks the books of its own tenant, each tenant reads its own changes, and the table keeps them', async () => {
    const { w } = await shownUntil(3);
    const other = await shownUntil(3);
    const f = await financeFor(w.tenant);
    for (const k of [w.api, w.gateway, w.evidence, w.ops, f.makerA]) await rejectsWith(check(w, k), '42501');
    assert.deepEqual((await check(w)).map((b) => [b.book_id, b.announced]), [[w.book, true]]);
    assert.deepEqual(await announced(other.w), []);
    const read = async (k: Kernel) => (await k.pool.query('SELECT level FROM vr.statement_coverage_change WHERE book_id = $1', [w.book])).rowCount;
    assert.deepEqual([await read(w.api), await read(w.evidence), await read(other.w.api), await read(other.w.recon)], [1, 1, 0, 0]);
    await rejectsWith(admin.query(`UPDATE vr.statement_coverage_change SET level = 'CURRENT' WHERE book_id = $1`, [w.book]), 'VR500');
    await rejectsWith(admin.query('DELETE FROM vr.statement_coverage_change WHERE book_id = $1', [w.book]), 'VR500');
    assert.deepEqual((await outboxTypes(w.tenant, w.book)).filter((t) => t.startsWith('book.')), ['book.statement_coverage_changed']);

    // The limits of a new book, and the kernel's own.
    const prov = await provisioner();
    const { limits } = await limitsOf(w.book);
    assert.deepEqual([limits.statement_alert_seconds, limits.statement_stop_seconds], [2 * DAY, 4 * DAY]);
    for (const [alert, stop] of [[0, 1], [2, 1], [1, 366 * DAY + 1], [null, 1], [1, null]]) {
      await rejectsWith(prov.call('prov_create_servicing_book', {
        p_tenant_id: w.tenant, p_recording_entity_id: w.recordingEntity, p_perimeter_id: w.perimeter,
        p_statement_alert_seconds: alert, p_statement_stop_seconds: stop }), 'VR422', /payments stop without a statement after at most 366 days/);
    }
    assert.equal((await executed(w, crypto.randomUUID(), '5')).outcome, 'UNKNOWN_IDENTITY_DEBIT');
  });
});
