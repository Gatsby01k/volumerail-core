// What a command reads does not grow with what merchants have done before (0051, 0052).
//
// There is no clock here: a time would say how fast this computer is. In the transaction of each command the test asks
// PostgreSQL how many rows every table has given, to scans and through its indexes, and compares that with a limit.
//
// One database holds 300 merchants that have done everything once, a big one with more than a thousand payments, and a small one.
// With a hundred some tables are still so small that PostgreSQL reads them whole for every row that refers to them, and the
// numbers would say how small they are.
// What the big one did in an hour is written again and again, as if it had done it before (history.ts). Then the big and the
// small one do all of it once more.
//
// Two more are about the comparison of a statement: in one an account has fifteen hundred periods behind it, and in the other
// the processor gives the lines of five hundred accounts the same names.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type pg from 'pg';
import { COMMANDS, type Command, type Kernel } from '../../modules/finance/kernel.ts';
import { moment, repeat, type Span } from './history.ts';
import { Reads } from './reads.ts';
import {
  admin, adminFor, approveBatch, approveResume, approveUnfreeze, assertComparisons, beneficiary, bound, collect, collectionFee,
  commitBatch, compareStatement, copyDatabase, dbTime, dispatch, executed, executedPayout, exportStatement, fee, lowerLimits, merchantWorld,
  notExecuted, notificationChannel, observe, payout, PAYOUT_LIMITS, person, prefund, proposeBatch, proposeCollectionCorrection,
  proposeCorrection, proposeDebitCorrection, proposeDestination, proposeFeeCorrection, proposeLimits, proposePaymentReversal,
  proposeResume, proposeReturn, proposeUnfreeze, reportReturn, scalar, sleep, uid, type Accepted, type Compared, type MerchantWorld,
  type Proposed, type StatementLine,
} from './harness.ts';

/** Rows of one table that one command may read. The big merchant has more in every table that payments fill. */
const LIMIT = 1_000;
const FILLED = ['beneficiary_version', 'entry', 'execution_instruction', 'external_movement', 'idempotency', 'journal',
  'notification_delivery', 'observation', 'outbox', 'payment_order', 'reservation', 'send_authorization', 'statement_line'];

/** What still grows with the merchant's own history. A check counts all that is open and all that has not arrived, and whoever
 *  disables a channel is told what it leaves undelivered: next to a big merchant a small one's reads no more than other commands. */
const GROWS_WITH_ITS_OWN: readonly Command[] = ['check_overdue_work', 'disable_notification_channel'];

/** What these two do not do: the work of setting up, the platform's own book, and what follows a recovery. */
const NOT_MEASURED: readonly Command[] = [
  ...COMMANDS.filter((c) => c.startsWith('prov_')),
  'record_founder_funding', 'issue_service_invoice', 'record_invoice_payment', 'propose_invoice_reversal',
  'approve_invoice_reversal', 'propose_credit_note', 'approve_credit_note', 'record_credit_refund',
  'reconstruct_dispatch', 'propose_order_reconstruction', 'approve_order_reconstruction',
  'reconstruct_settlement', 'propose_batch_reconstruction', 'approve_batch_reconstruction',
];

interface Merchant {
  db: pg.Pool; reads: Reads; w: MerchantWorld;
  /** Two people of the merchant's, two in finance. */
  payer: Kernel; approver: Kernel; maker: Kernel; checker: Kernel;
  destination: string; channel: string;
  /** The end of the last statement and its closing balance. */
  shown: string; balance: string;
  raises: number;
}

async function open(database: string): Promise<Merchant> {
  const db = adminFor(database);
  const reads = new Reads();
  // One connection for each login: PostgreSQL keeps a plan after a few calls, and that one is measured as well.
  const w = await merchantWorld({
    database, poolMax: 1, options: reads.options,
    payoutReview: { from: '1000000', newBeneficiaryFrom: '1000000' },
    payoutVelocity: { amount: `1${'0'.repeat(20)}`, count: 1_000_000 },
  });
  const login = async (purpose: 'api' | 'finance', name: string): Promise<Kernel> =>
    bound(purpose, w.tenant, await person(name, database), reads.options, 1, database);
  const [payer, approver, maker, checker] = await Promise.all(
    [login('api', 'payer'), login('api', 'approver'), login('finance', 'maker'), login('finance', 'checker')]);
  const { channel_id } = await notificationChannel(w.tenant, 'payments', ['order.executed', 'order.reserved'], { database });
  const from = new Date(Date.now() - 3_600_000).toISOString();
  const m: Merchant = { db, reads, w, payer, approver, maker, checker, destination: '', channel: channel_id, shown: from,
                        balance: '0', raises: 0 };
  const p = await proposeDestination(maker, w.book);
  m.destination = (await checker.call<{ destination_id: string }>('approve_settlement_destination', [p.proposal_id, p.payload_digest])).destination_id;
  return m;
}

const approve = (m: Merchant, command: Command, p: Proposed) => m.checker.call(command, [p.proposal_id, p.payload_digest]);

/** Payouts that go through, one that is cancelled, one that the processor did not make, and a refund. */
async function pay(m: Merchant): Promise<void> {
  const { w } = m;
  const asked = (a: Accepted) => w.api.call('payment_status', [a.order_id]);
  await prefund(w, '100000');
  for (let i = 0; i < 5; i++) {
    const p = await payout(w, { amount: '100', feeCap: '10' });
    await dispatch(w, p.instruction_id);
    await executed(w, p.provider_execution_id, '100');
    await fee(w, p.provider_execution_id, '3');
    await asked(p);
  }
  const cancelled = await payout(w, { amount: '70' });
  await w.api.call('cancel_order', [cancelled.order_id]);
  await asked(cancelled);
  const to = await beneficiary(w);
  const failed = await payout(w, { amount: '60', beneficiary: to });
  await dispatch(w, failed.instruction_id);
  await notExecuted(w, failed.provider_execution_id);
  await asked(failed);
  await w.api.call('payout_headroom', [w.book, to]);
  const c = await collect(w, '1000');
  await collectionFee(w, c, '5');
  const refund = await w.api.call<Accepted>('accept_refund', [`idem-${uid()}`, `refund-${uid()}`, c.collectionId, '300', '0']);
  await dispatch(w, refund.instruction_id);
  await executed(w, refund.provider_execution_id, '300');
  await asked(refund);
}

/** A payout that another person approves, and one that this person rejects. */
async function review(m: Merchant): Promise<void> {
  const { w, db } = m;
  await prefund(w, '3000000');
  const decide = async (command: Command, ...reason: string[]): Promise<Accepted> => {
    const p = await payout(w, { amount: '1000000', kernel: m.payer });
    const digest = await scalar<string>('SELECT payload_digest FROM vr.execution_instruction WHERE instruction_id = $1', [p.instruction_id], db);
    await m.approver.call(command, [p.instruction_id, digest, ...reason]);
    return p;
  };
  const approved = await decide('approve_payout');
  await dispatch(w, approved.instruction_id);
  await executed(w, approved.provider_execution_id, '1000000');
  await decide('reject_payout', 'the merchant does not know this player');
}

/** What was recorded wrongly is corrected by two people, and a payment comes back. */
async function correct(m: Merchant): Promise<void> {
  const { w, maker } = m;
  await approve(m, 'approve_prefund_correction', await proposeCorrection(w, maker));
  await approve(m, 'approve_collection_correction', await proposeCollectionCorrection(w, maker));
  await approve(m, 'approve_fee_correction', await proposeFeeCorrection(w, maker));
  await approve(m, 'approve_payment_reversal', await proposePaymentReversal(w, maker));
  await approve(m, 'approve_debit_correction', await proposeDebitCorrection(w, maker));
  await approveUnfreeze(m.checker, await proposeUnfreeze(w));
}

async function settle(m: Merchant): Promise<void> {
  const { w } = m;
  const p = await proposeBatch(m.maker, w.book, m.destination, ['200', '100']);
  await approveBatch(m.checker, p);
  const b = await commitBatch(w.ops, p.proposal_id, p.payload_digest);
  const credit = await observe(w, { source: 'BANK', assertion: 'BANK_CREDIT', amount: '200', movementRef: `bank-${uid()}` });
  const r = await w.recon.call<{ receipt_id: string }>('register_bank_receipt', [credit]);
  await w.recon.call('allocate_receipt', [r.receipt_id, b.lines[0]!.obligation_id, '200', `al-${uid()}`]);
}

/** What the books have and no statement has shown yet, as the processor shows it. */
async function unshown({ w, db }: Merchant): Promise<StatementLine[]> {
  return (await db.query<StatementLine & { related_ref: string | null }>(
    `SELECT r.movement_ref, r.event_type, r.direction, r.amount::text, r.related_ref FROM vr.recorded_movement r
      WHERE r.perimeter_id = $1 AND NOT EXISTS (SELECT 1 FROM vr.statement_line l WHERE l.movement_ref = r.movement_ref)
      UNION ALL
     SELECT 'sent-' || o.obligation_id, 'SETTLEMENT', 'DEBIT', o.amount::text, o.obligation_id::text FROM vr.obligation o
      WHERE o.book_id = $2 AND NOT EXISTS (SELECT 1 FROM vr.statement_line l
                                            WHERE l.event_type = 'SETTLEMENT' AND l.related_ref = o.obligation_id::text)`,
    [w.perimeter, w.book])).rows.map(({ related_ref, ...l }) => (related_ref === null ? l : { ...l, related_ref }));
}

/** The processor shows everything since the last statement: first with a line that is not in the books, then without it. */
async function show(m: Merchant): Promise<void> {
  const { w, db } = m;
  const lines = await unshown(m);
  const period = { from: m.shown, opening: m.balance, db };
  const stray: StatementLine = { movement_ref: `stray-${uid()}`, event_type: 'EXECUTED', direction: 'DEBIT', amount: '1' };
  const wrong = await exportStatement(w, [...lines, stray], period);
  assert.deepEqual(await compareStatement(w, wrong).then(({ state, breaks }) => [state, breaks]), ['BREAKS', 1]);
  const right = await exportStatement(w, lines, { ...period, to: wrong.to });
  assert.deepEqual(await compareStatement(w, right).then(({ state, breaks }) => [state, breaks]), ['MATCHED', 0]);
  await approveUnfreeze(m.checker, await proposeUnfreeze(w));
  m.shown = right.to;
  m.balance = right.closing;
}

/** An hour of a merchant. One payout is not sent in time. */
async function work(m: Merchant, payments: number): Promise<void> {
  await prefund(m.w, '50');
  const late = await payout(m.w, { amount: '50', holdSeconds: 1 });
  const expired = sleep(1_100);
  for (let i = 0; i < payments; i++) await pay(m);
  await review(m);
  await correct(m);
  await settle(m);
  await show(m);
  await expired;
  await m.w.gateway.call('expire_hold', [late.instruction_id]);
}

/** What operations, finance and the workers do besides: checks, notifications, limits, stops, and proposals that come to nothing. */
async function attend(m: Merchant): Promise<void> {
  const { w, maker, checker } = m;
  const because = 'not this time';
  await w.recon.call('check_statement_coverage', []);
  await w.recon.call('check_overdue_work', []);
  const due = await w.recon.call<{ delivery_id: string; lease_token: string }[]>('claim_notifications', [10, 60]);
  assert.equal(due.length, 10);
  for (const d of due) await w.recon.call('report_notification', [d.delivery_id, d.lease_token, true, 200, null]);

  const limits = () => ({ ...PAYOUT_LIMITS, payout_velocity_amount: `${++m.raises}${'0'.repeat(30)}`, payout_velocity_count: 9_000_000 });
  await approve(m, 'approve_payout_limits', await proposeLimits(w.ops, w.book, limits()));
  const raise = await proposeLimits(w.ops, w.book, limits());
  await w.ops.call('withdraw_operations_proposal', [raise.proposal_id, raise.payload_digest, because]);
  await lowerLimits(w.ops, w.book, { ...PAYOUT_LIMITS, payout_velocity_amount: '1000000', payout_velocity_count: 1_000 });
  await w.ops.call('pause_tenant', ['maintenance']);
  await approveResume(checker, await proposeResume(w));
  await w.ops.call('apply_freeze', [`freeze-${uid()}`, w.book, '1', 'court order']);

  const batch = () => proposeBatch(maker, w.book, m.destination, ['100']);
  const rejected = await batch();
  await checker.call('reject_settlement_batch', [rejected.proposal_id, rejected.payload_digest, because]);
  const cancelled = await batch();
  await approveBatch(checker, cancelled);
  await checker.call('cancel_settlement_batch', [cancelled.proposal_id, cancelled.payload_digest, because]);
  await prefund(w, '80');
  const back = await reportReturn(w, await executedPayout(w, '80'), { source: 'STATEMENT' });
  await maker.call('reject_reversal_evidence', [back.reversal_id, because]);
  const withdrawn = await proposeFeeCorrection(w, maker);
  await maker.call('withdraw_finance_proposal', [withdrawn.proposal_id, withdrawn.payload_digest, because]);
  const refused = await proposeFeeCorrection(w, maker);
  await checker.call('reject_proposal', [refused.proposal_id, refused.payload_digest, because]);
  await w.ops.call('revoke_settlement_destination', [w.book, because]);
  await approve(m, 'approve_settlement_destination', await proposeDestination(maker, w.book));
  // Nobody listens any more: what the channel was to get stays where it is, and the next claim finds nothing.
  await w.ops.call('disable_notification_channel', [m.channel, because]);
  assert.deepEqual(await w.recon.call('claim_notifications', [10, 60]), []);
}

/** The tables of which the command read more than two hundred rows, if many periods or merchants have filled them.
 *  PostgreSQL reads a small one whole, whatever else there is. */
async function readTooMuch(m: Merchant, command: Command, t: { diagnostic: (message: string) => void }): Promise<string[]> {
  const filled = new Set((await m.db.query<{ name: string }>(
    `SELECT relname AS name FROM pg_class WHERE relnamespace = 'vr'::regnamespace AND relkind = 'r' AND reltuples >= 1000`)).rows.map((r) => r.name));
  const read = [...m.reads.most].filter(([what]) => what.startsWith(`${command} `)).map(([what, n]) => [what.split(' ')[1]!, n] as const)
    .filter(([table]) => filled.has(table)).sort((a, b) => b[1] - a[1]);
  t.diagnostic(`${command}: ${read.slice(0, 5).map(([table, n]) => `${table} ${n}`).join(', ')}`);
  return read.filter(([, n]) => n > 200).map(([table]) => table).sort();
}

describe('what a command reads', () => {
  test('does not grow with what the merchant has done before, nor with what others have: at most a thousand rows of a table, '
     + 'next to one merchant with many thousands', { timeout: 120_000 }, async (t) => {
    const name = await copyDatabase('vr_reads');
    const db = adminFor(name);

    // Three hundred merchants that have done everything once.
    const begun = await moment(db);
    const other = await open(name);
    await work(other, 1);
    const theirs: Span = [begun, await moment(db)];
    const [big, small] = await Promise.all([open(name), open(name), repeat(db, [theirs], 300)]);

    // One of the big one's hours, five times as busy, and five such hours before it. Meanwhile the small one has its first.
    const since = await moment(db);
    await work(big, 5);
    const span: Span = [since, await moment(db)];
    await Promise.all([work(small, 5), (async () => {
      const busier = await repeat(db, [span], 4, { keep: ['statement', 'statement_comparison'] });
      await repeat(db, [span, busier], 5, { hours: 1 });
    })()]);
    await db.query('VACUUM ANALYZE'); // as autovacuum would
    for (const table of FILLED) {
      const n = await scalar<number>(`SELECT count(*)::int FROM vr.${table} WHERE tenant_id = $1`, [big.w.tenant], db);
      assert.ok(n > LIMIT, `the big merchant has ${n} rows in ${table}`);
    }

    // Each command several times, so that the plans that PostgreSQL keeps are measured too.
    await Promise.all([big, small].map(async (m) => {
      m.reads.counting = true;
      await work(m, 2);
      await attend(m);
      m.reads.counting = false;
    }));
    for (const m of [big, small]) {
      const measured = new Set([...m.reads.commands, ...NOT_MEASURED]);
      assert.deepEqual(COMMANDS.filter((c) => !measured.has(c)), [], 'commands that nobody measures');
      const grows = m === big ? GROWS_WITH_ITS_OWN : [];
      const most = [...m.reads.most].filter(([what]) => !grows.some((c) => what.startsWith(`${c} `))).sort((a, b) => b[1] - a[1]);
      const over = most.filter(([, n]) => n > LIMIT);
      t.diagnostic(`${m === big ? 'big' : 'small'} merchant: ${
        most.slice(0, Math.max(4, over.length)).map(([what, n]) => `${what} ${n}`).join(', ')}`);
      // Which commands these are follows from the plans that PostgreSQL happens to choose. The tables are the same in every run.
      assert.deepEqual([...new Set(over.map(([what]) => what.split(' ')[1]))].sort(), [],
        `the ${m === big ? 'big' : 'small'} merchant's commands read more than ${LIMIT} rows of these tables`);
    }
  });

  test('a comparison reads its own period, after fifteen hundred others', { timeout: 60_000 }, async (t) => {
    const name = await copyDatabase('vr_reads');
    const db = adminFor(name);
    const m = await open(name);
    const { w } = m;
    // An hour in which everything goes out again that came in, so that the hours before it can be just like it.
    const since = await moment(db);
    await prefund(w, '103');
    const p = await payout(w, { amount: '100', feeCap: '3' });
    await dispatch(w, p.instruction_id);
    await executed(w, p.provider_execution_id, '100');
    await fee(w, p.provider_execution_id, '3');
    const to = await dbTime(db);
    const from = await scalar<string>(
      `SELECT to_char($1::timestamptz AT TIME ZONE 'UTC' - interval '1 hour', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`, [to], db);
    const hour = await exportStatement(w, await unshown(m), { from, to, db });
    const outcome = (r: Compared) => [r.state, r.gaps, r.breaks];
    assert.deepEqual(outcome(await compareStatement(w, hour)), ['MATCHED', [], 0]);
    await repeat(db, [[since, await moment(db)]], 1_500, { hours: 1 });
    await db.query('VACUUM ANALYZE');

    m.reads.counting = true;
    await prefund(w, '7');
    const next = { from: hour.to, opening: hour.closing, to: await dbTime(db), db };
    const lines = await unshown(m);
    const without = await exportStatement(w, [], next);
    assert.deepEqual(outcome(await compareStatement(w, without)), ['BREAKS', [], 1]);
    const s = await exportStatement(w, lines, next);
    for (const replayed of [false, true]) {
      const r = await compareStatement(w, s);
      assert.deepEqual([...outcome(r), r.replayed], ['MATCHED', [], 0, replayed]);
    }
    m.reads.counting = false;
    assert.deepEqual(await readTooMuch(m, 'compare_statement', t), [], 'the comparison reads more than 200 rows of these tables');
    await assertComparisons(w.book, db, 3);
  });

  test('a line is looked up among those of its merchant, also if five hundred others have one of the same name', { timeout: 60_000 }, async (t) => {
    const name = await copyDatabase('vr_reads');
    const db = adminFor(name);
    const begun = await moment(db);
    const m = await open(name);
    const { w } = m;
    // A payment with a fee, of which a part comes back. The line that brings it back names the debit.
    await prefund(w, '1000');
    const p = await payout(w, { amount: '100', feeCap: '10' });
    await dispatch(w, p.instruction_id);
    const debit = `exec-${uid()}`;
    await executed(w, p.provider_execution_id, '100', { movementRef: debit });
    await fee(w, p.provider_execution_id, '3');
    await approve(m, 'approve_payment_reversal', await proposeReturn(w, m.maker, { ...p, debit, amount: '40' }));
    // The processor shows the debit wrongly first, so that a break names it as well.
    const right = await unshown(m);
    const wrong = right.map((l) => (l.movement_ref === debit ? { ...l, amount: '101' } : l));
    const outcome = async (lines: StatementLine[], to?: string) => {
      const s = await exportStatement(w, lines, { from: m.shown, to, db });
      const r = await compareStatement(w, s);
      return { to: s.to, found: [r.state, r.breaks, r.new_breaks] };
    };
    const { to, found } = await outcome(wrong);
    assert.deepEqual(found, ['BREAKS', 1, 1]);
    assert.deepEqual((await outcome(right, to)).found, ['MATCHED', 0, 0]);
    // Five hundred others have the same names. Another five hundred have names of their own, so that a name seems to be rare.
    const world: Span = [begun, await moment(db)];
    await repeat(db, [world], 500, { sameNames: true });
    await repeat(db, [world], 500);
    await db.query('VACUUM ANALYZE');
    const shared = await scalar<number>(`
      SELECT min(n)::int FROM (SELECT count(DISTINCT l.tenant_id) AS n FROM vr.statement_line l GROUP BY l.movement_ref
                               HAVING bool_or(l.tenant_id = $1)) x`, [w.tenant], db);
    assert.ok(shared > 500, `${shared} merchants have a line of the same name`);

    m.reads.counting = true;
    assert.deepEqual((await outcome(wrong, to)).found, ['BREAKS', 1, 1]);
    await w.api.call('payment_status', [p.order_id]);
    m.reads.counting = false;
    for (const command of ['compare_statement', 'payment_status'] as const) {
      assert.deepEqual(await readTooMuch(m, command, t), [], `${command} reads more than 200 rows of these tables`);
    }
  });

  test('is planned as if the merchant alone excluded nothing, in every table that holds what merchants do; the tables that say '
     + 'who a merchant is and what it may do are read by merchant', async () => {
    const tables = (await admin.query<{ name: string; expected: boolean }>(
      `SELECT c.relname AS name, coalesce(a.attoptions::text[] @> ARRAY['n_distinct=1'], false) AS expected
         FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
        WHERE c.relnamespace = 'vr'::regnamespace AND c.relkind = 'r' ORDER BY c.relname`)).rows;
    assert.deepEqual(tables.filter((x) => !x.expected).map((x) => x.name), [
      'account', 'account_balance', 'book', 'channel_backlog_change', 'control_change', 'funding_perimeter', 'login_binding',
      'notification_channel', 'payout_limit_change', 'payout_total', 'settlement_destination', 'statement_coverage_change',
      'tenant',
    ]);
  });
});
