// What waits too long (0045), after the foundation's "Queue backlog, unknown-value ageing, source coverage and overdue
// settlement matter as much as HTTP uptime". A payment without a result, a hold that nobody released, a settlement past its
// due time and a channel that does not deliver are announced once, and nothing else happens to them. The seconds are the
// caller's, so the tests wait for one second where the monitoring would wait for minutes, and they wait at the same time:
// each has a tenant of its own.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import type { Claimed } from '../../modules/notifications/worker.ts';
import {
  admin, approveBatch, assertBookIntegrity, balances, behindTheTriggers, bound, collect, commitBatch, debitStatement,
  dispatch, executed, executedPayout, financeFor, merchantWorld, notExecuted, notificationChannel, observe, orderState,
  outboxTypes, payout, person, prefund, proposeBatch, rejectsWith, scalar, settle, settlementDestination, settlementFinance, sleep,
  stopsAtCommit, uid, waitsForLock,
  type Accepted, type DebitProposal, type MerchantWorld,
} from './harness.ts';

interface Totals { count: number; amount: string; since: string | null; not_announced: number }
interface Checked {
  books: { book_id: string; announced: number; overdue: Record<'RESULT' | 'HOLD' | 'SETTLEMENT', Totals> }[];
  channels: { channel_id: string; name: string; level: string; waiting: number; waiting_since: string | null;
              given_up: number; announced: boolean }[];
}
/** One round of the monitoring; the seconds and the limit are the kernel's unless a test names them. */
const check = (w: MerchantWorld, o: { result?: number; delivery?: number; limit?: number } = {}, k: Kernel = w.recon) =>
  k.call<Checked>('check_overdue_work', {
    ...(o.result === undefined ? {} : { p_result_seconds: o.result }),
    ...(o.delivery === undefined ? {} : { p_delivery_seconds: o.delivery }),
    ...(o.limit === undefined ? {} : { p_limit: o.limit }),
  });
const book = async (w: MerchantWorld, o: Parameters<typeof check>[1] = {}) => (await check(w, o)).books[0]!;
const passed = (seconds: number) => sleep(seconds * 1000);
const ms = (iso: unknown): number => new Date(iso as string).getTime();
const NOTHING: Totals = { count: 0, amount: '0', since: null, not_announced: 0 };

/** The payloads of the events of one type, in the order of the outbox. */
const events = async (w: MerchantWorld, type: string) => (await admin.query<{ payload: Record<string, unknown> }>(
  'SELECT payload FROM vr.outbox WHERE tenant_id = $1 AND event_type = $2 ORDER BY outbox_id', [w.tenant, type]))
  .rows.map((r) => r.payload);
const committedAt = (p: Pick<Accepted, 'instruction_id'>) => scalar<string>(
  'SELECT vr.utc_text(dispatch_committed_at) FROM vr.execution_instruction WHERE instruction_id = $1', [p.instruction_id]);
const inFlight = async (w: MerchantWorld, amount: string) => {
  const p = await payout(w, { amount });
  await dispatch(w, p.instruction_id);
  return p;
};

describe('what waits too long', { concurrency: 9 }, () => {
  test('a payment without a result is announced once, since its commitment and whatever the gateway heard later; nothing '
     + 'happens to it', async () => {
    const w = await merchantWorld();
    await prefund(w, '10000');
    const c = await collect(w, '1000');
    // The gateway of this one died before it was allowed to send.
    const died = await payout(w, { amount: '100' });
    await w.gateway.call('commit_dispatch', [died.instruction_id]);
    const polled = await inFlight(w, '200');
    const refund = await w.api.call<Accepted>('accept_refund', [`idem-${uid()}`, `refund-${uid()}`, c.collectionId, '300', '0']);
    await dispatch(w, refund.instruction_id, 'UNKNOWN');
    // A result either way is no longer waited for, and neither is a hold in time.
    await executedPayout(w, '400');
    const failed = await inFlight(w, '500');
    await notExecuted(w, failed.provider_execution_id);
    await payout(w, { amount: '600' });

    // By default a result is late after five minutes.
    assert.deepEqual(await book(w), {
      book_id: w.book, announced: 0, overdue: { RESULT: NOTHING, HOLD: NOTHING, SETTLEMENT: NOTHING } });
    await passed(1.1);
    // Another poll does not start the time again.
    await w.gateway.call('record_dispatch_outcome', [polled.instruction_id, 'UNKNOWN']);
    await w.ops.call('pause_tenant', ['the provider does not answer']);
    const before = await balances(w.book);
    const first = await book(w, { result: 1 });
    const RESULT = { count: 3, amount: '600', since: await committedAt(died), not_announced: 0 };
    assert.deepEqual(first, { book_id: w.book, announced: 3, overdue: { RESULT, HOLD: NOTHING, SETTLEMENT: NOTHING } });
    const said = (p: Accepted, amount: string, state: string, sendAuthorized: boolean, since: string) =>
      ({ order_id: p.order_id, book_id: w.book, amount, state, send_authorized: sendAuthorized, waiting_since: since });
    assert.deepEqual(await events(w, 'order.result_overdue'), [
      said(died, '100', 'DISPATCH_COMMITTED', false, await committedAt(died)),
      said(polled, '200', 'UNKNOWN', true, await committedAt(polled)),
      said(refund, '300', 'UNKNOWN', true, await committedAt(refund)),
    ]);

    assert.deepEqual(await book(w, { result: 1 }), { ...first, announced: 0 }, 'once each');
    assert.equal((await events(w, 'order.result_overdue')).length, 3);
    assert.deepEqual(await balances(w.book), before);
    assert.deepEqual(await Promise.all([died, polled, refund].map((p) => orderState(p.order_id))),
                     ['DISPATCH_COMMITTED', 'UNKNOWN', 'UNKNOWN']);
    await assertBookIntegrity(w.book);
  });

  test('a payment whose execution was taken back waits again, and is announced again', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '1000');
    const p = await inFlight(w, '100');
    await passed(1.1);
    assert.equal((await book(w, { result: 1 })).announced, 1);
    const debit = `exec-${uid()}`;
    await executed(w, p.provider_execution_id, '100', { movementRef: debit });
    assert.deepEqual((await book(w, { result: 1 })).overdue.RESULT, NOTHING);

    const statement = await debitStatement(w, { provider_execution_id: p.provider_execution_id, debit }, '90');
    const c = await f.makerA.call<DebitProposal>('propose_debit_correction',
      [statement, 'the statement shows another debit', 600]);
    await f.checkerB.call('approve_debit_correction', [c.proposal_id, c.payload_digest]);
    assert.equal(await orderState(p.order_id), 'UNKNOWN');
    await passed(1.1);
    assert.equal((await book(w, { result: 1 })).announced, 1);
    const takenBack = await scalar<string>('SELECT vr.utc_text(corrected_at) FROM vr.debit_correction WHERE proposal_id = $1',
      [c.proposal_id]);
    assert.deepEqual((await events(w, 'order.result_overdue')).map((e) => e.waiting_since), [await committedAt(p), takenBack]);
    assert.equal((await book(w, { result: 1 })).announced, 0);
  });

  test('a result that comes while the check runs is not followed by an alert, and two checks at once announce one', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const p = await inFlight(w, '100');
    await passed(1.1);
    const debit = await observe(w, { assertion: 'EXECUTED', amount: '100', providerExecutionId: p.provider_execution_id,
                                     movementRef: `exec-${uid()}` });
    const slow = await stopsAtCommit('reconciliation', w.tenant);
    const recognised = slow.k.call('recognize_execution', [debit]);
    await slow.atCommit;
    const late = await bound('reconciliation', w.tenant);
    const checked = check(w, { result: 1 }, late);
    await waitsForLock(late);
    slow.release();
    await recognised;
    assert.deepEqual((await checked).books[0], {
      book_id: w.book, announced: 0, overdue: { RESULT: NOTHING, HOLD: NOTHING, SETTLEMENT: NOTHING } });
    assert.equal((await outboxTypes(w.tenant, p.order_id)).at(-1), 'order.executed');

    const q = await inFlight(w, '200');
    await passed(1.1);
    const one = await stopsAtCommit('reconciliation', w.tenant);
    const other = await bound('reconciliation', w.tenant);
    const both = [check(w, { result: 1 }, one.k)];
    await one.atCommit;
    both.push(check(w, { result: 1 }, other));
    await waitsForLock(other);
    one.release();
    const { ok, errors } = await settle(both);
    assert.deepEqual([errors.map((e) => e.code), ok.map((r) => r.books[0]!.announced)], [[], [1, 0]]);
    assert.deepEqual((await events(w, 'order.result_overdue')).map((e) => e.order_id), [q.order_id]);
  });

  test('a hold that expired and was not released is announced with the money it holds, and one in time is not', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const p = await payout(w, { amount: '100', feeCap: '10', holdSeconds: 1 });
    await payout(w, { amount: '200' });
    const expired = await scalar<string>('SELECT vr.utc_text(expires_at) FROM vr.reservation WHERE order_id = $1', [p.order_id]);
    await passed(2.1);
    // It is late when it was not released for as long as a result may take.
    assert.deepEqual((await book(w)).overdue.HOLD, NOTHING);
    const r = await book(w, { result: 1 });
    assert.deepEqual([r.announced, r.overdue.HOLD], [1, { count: 1, amount: '110', since: expired, not_announced: 0 }]);
    assert.deepEqual(await events(w, 'order.hold_overdue'),
                     [{ order_id: p.order_id, book_id: w.book, amount: '110', expired_at: expired }]);
    assert.equal((await book(w, { result: 1 })).announced, 0);
    await w.gateway.call('expire_hold', [p.instruction_id]);
    assert.deepEqual((await book(w, { result: 1 })).overdue.HOLD, NOTHING);
    assert.equal((await events(w, 'order.hold_overdue')).length, 1);
  });

  test('a settlement past its due time is announced with what remains, committed or not, and no longer once it arrived', async () => {
    const w = await merchantWorld();
    const f = await settlementFinance(w);
    const d = await settlementDestination(w);
    await collect(w, '5000');
    const due = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    const approved = async (amounts: string[], dueAt: Date) => {
      const p = await proposeBatch(f.makerA, w.book, d.destination_id, amounts, { dueAt });
      await approveBatch(f.checkerB, p);
      return p;
    };
    const committed = async (amounts: string[], dueAt: Date) => {
      const p = await approved(amounts, dueAt);
      return { ...p, lines: (await commitBatch(w.ops, p.proposal_id, p.payload_digest)).lines };
    };
    const arrives = async (obligation: string, amount: string) => {
      const receipt = await w.recon.call<{ receipt_id: string }>('register_bank_receipt',
        [await observe(w, { source: 'BANK', assertion: 'BANK_CREDIT', amount, movementRef: `bank-${uid()}` })]);
      await w.recon.call('allocate_receipt', [receipt.receipt_id, obligation, amount, `alloc-${uid()}`]);
    };
    const waiting = await approved(['100'], due(9));
    const partial = await committed(['200', '300'], due(8));
    await arrives(partial.lines[0]!.obligation_id, '150');
    const unpaid = await committed(['400'], due(7));
    const received = await committed(['50'], due(6));
    await arrives(received.lines[0]!.obligation_id, '50');
    const dropped = await approved(['60'], due(5));
    await f.makerA.call('cancel_settlement_batch', [dropped.proposal_id, dropped.payload_digest, 'the merchant asked to wait']);
    await approved(['70'], due(-60));

    // Its due time is the batch's own: the seconds for a result, here a week, do not add to it.
    const first = await book(w, { result: 604_800 });
    const { since, ...overdue } = first.overdue.SETTLEMENT;
    assert.deepEqual([first.announced, overdue], [3, { count: 3, amount: '850', not_announced: 0 }]);
    assert.ok(ms(since) === ms(waiting.due_at), 'the oldest due time');
    const said = (p: { proposal_id: string }, state: string, total: string, remaining: string) =>
      ({ batch_id: p.proposal_id, book_id: w.book, state, total, remaining });
    const told = await events(w, 'settlement_batch.overdue');
    assert.deepEqual(told.map(({ due_at: _, ...e }) => e), [
      said(waiting, 'APPROVED', '100', '100'), said(partial, 'PARTIAL', '500', '350'), said(unpaid, 'COMMITTED', '400', '400')]);
    assert.ok([waiting, partial, unpaid].every((p, i) => ms(told[i]!.due_at) === ms(p.due_at)), 'each with its due time');

    // Once per batch, also when it goes on afterwards.
    await commitBatch(w.ops, waiting.proposal_id, waiting.payload_digest);
    await arrives(partial.lines[0]!.obligation_id, '50');
    const later = await book(w);
    assert.deepEqual([later.announced, later.overdue.SETTLEMENT.count, later.overdue.SETTLEMENT.amount], [0, 3, '800']);
    await arrives(partial.lines[1]!.obligation_id, '300');
    await arrives(unpaid.lines[0]!.obligation_id, '400');
    assert.equal((await book(w)).overdue.SETTLEMENT.amount, '100');
  });

  test('one check announces at most so many, the oldest first, and the next check the rest', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const [a, b, c] = [await inFlight(w, '1'), await inFlight(w, '2'), await inFlight(w, '3')];
    await passed(1.1);
    const first = await book(w, { result: 1, limit: 2 });
    assert.deepEqual([first.announced, first.overdue.RESULT.count, first.overdue.RESULT.not_announced], [2, 3, 1]);
    assert.deepEqual((await events(w, 'order.result_overdue')).map((e) => e.order_id), [a!.order_id, b!.order_id]);
    const second = await book(w, { result: 1, limit: 2 });
    assert.deepEqual([second.announced, second.overdue.RESULT.not_announced], [1, 0]);
    assert.deepEqual((await events(w, 'order.result_overdue')).map((e) => e.order_id), [a!.order_id, b!.order_id, c!.order_id]);
  });

  test('a channel that falls behind is announced once, stays behind when it gives up, and is announced again when it delivers', async () => {
    const w = await merchantWorld();
    const BACKLOG = 'notification_channel.backlog_changed';
    const alerts = await notificationChannel(w.tenant, 'alerts', [BACKLOG]);
    const hook = await notificationChannel(w.tenant, 'payouts', ['order.reserved', BACKLOG], { maxAttempts: 2, retrySeconds: 1 });
    const gone = await notificationChannel(w.tenant, 'gone', ['order.reserved']);
    await w.ops.call('disable_notification_channel', [gone.channel_id, 'the receiver was shut down']);
    await prefund(w, '1000');
    await payout(w, { amount: '1' });
    /** The channels by name, as [level, waiting, given up, announced now]. */
    const levels = async (o: Parameters<typeof check>[1] = { delivery: 1 }) => Object.fromEntries(
      (await check(w, o)).channels.map((c) => [c.name, [c.level, c.waiting, c.given_up, c.announced]]));
    /** Every delivery that is due is attempted once; those of the merchant's hook get this answer. */
    const worker = async (hookAnswers: number) => {
      for (const d of await w.recon.call<Claimed[]>('claim_notifications', [100, 60])) {
        const status = d.channel_id === hook.channel_id ? hookAnswers : 200;
        await w.recon.call('report_notification', [d.delivery_id, d.lease_token, status === 200, status, status === 200 ? null : 'refused']);
      }
    };

    // By default an event may wait for fifteen minutes.
    assert.deepEqual(await levels({}), { alerts: ['CURRENT', 0, 0, false], payouts: ['CURRENT', 1, 0, false] });
    await passed(1.1);
    assert.deepEqual(await levels(), { alerts: ['CURRENT', 0, 0, false], payouts: ['BEHIND', 1, 0, true] });
    // The announcement now waits in both channels, for as long, and counts in neither.
    await passed(1.1);
    assert.deepEqual(await levels(), { alerts: ['CURRENT', 0, 0, false], payouts: ['BEHIND', 1, 0, false] });

    // The hook refuses twice, which is all its attempts. Nothing waits any more, and still it delivered nothing.
    await worker(503);
    await passed(1.1);
    await worker(503);
    assert.deepEqual(await levels(), { alerts: ['CURRENT', 0, 0, false], payouts: ['BEHIND', 0, 1, false] });

    await payout(w, { amount: '2' });
    await worker(200);
    assert.deepEqual(await levels(), { alerts: ['CURRENT', 0, 0, false], payouts: ['CURRENT', 0, 1, true] });
    assert.deepEqual(await levels(), { alerts: ['CURRENT', 0, 0, false], payouts: ['CURRENT', 0, 1, false] });

    // One more event is lost and the next arrives before anybody checks: the loss is still announced.
    await payout(w, { amount: '3' });
    await worker(500);
    await passed(1.1);
    await worker(500);
    await payout(w, { amount: '4' });
    await worker(200);
    assert.deepEqual(await levels(), { alerts: ['CURRENT', 0, 0, false], payouts: ['CURRENT', 0, 2, true] });

    const said = await events(w, BACKLOG);
    assert.deepEqual(said.map((e) => [e.channel_id, e.name, e.change_no, e.level, e.waiting, e.given_up]), [
      [hook.channel_id, 'payouts', 1, 'BEHIND', 1, 0], [hook.channel_id, 'payouts', 2, 'CURRENT', 0, 1],
      [hook.channel_id, 'payouts', 3, 'CURRENT', 0, 2]]);
    const oldest = await scalar<string>(
      `SELECT vr.utc_text(min(d.created_at)) FROM vr.notification_delivery d WHERE d.channel_id = $1`, [hook.channel_id]);
    assert.deepEqual(said.map((e) => e.waiting_since), [oldest, null, null]);
    // Whoever watches the other channel heard all three.
    await worker(200);
    assert.equal(await scalar('SELECT count(*)::int FROM vr.notification_delivery WHERE channel_id = $1 AND state = $2',
                              [alerts.channel_id, 'DELIVERED']), 3);
  });

  test('two checks at once announce one change of a channel, and one that is disabled meanwhile has none', async () => {
    const w = await merchantWorld();
    await notificationChannel(w.tenant, 'payouts', ['order.reserved']);
    await prefund(w, '1000');
    await payout(w, { amount: '1' });
    await passed(1.1);
    const one = await stopsAtCommit('reconciliation', w.tenant);
    const other = await bound('reconciliation', w.tenant);
    const both = [check(w, { delivery: 1 }, one.k)];
    await one.atCommit;
    both.push(check(w, { delivery: 1 }, other));
    await waitsForLock(other);
    one.release();
    const { ok, errors } = await settle(both);
    assert.deepEqual([errors.map((e) => e.code), ok.map((r) => r.channels.map((c) => [c.level, c.announced]))],
                     [[], [[['BEHIND', true]], [['BEHIND', false]]]]);

    const old = await notificationChannel(w.tenant, 'old', ['order.reserved']);
    await payout(w, { amount: '2' });
    await passed(1.1);
    const off = await stopsAtCommit('operations', w.tenant, await person('ops'));
    const disabled = off.k.call('disable_notification_channel', [old.channel_id, 'the receiver was shut down']);
    await off.atCommit;
    const checked = check(w, { delivery: 1 }, other);
    await waitsForLock(other);
    off.release();
    await disabled;
    assert.deepEqual((await checked).channels.map((c) => [c.name, c.level, c.announced]), [['payouts', 'BEHIND', false]]);
    assert.deepEqual((await events(w, 'notification_channel.backlog_changed')).map((e) => [e.name, e.change_no]), [['payouts', 1]]);
  });

  test('only the reconciliation login of a tenant checks, and only its own; what was announced is not rewritten', async () => {
    const w = await merchantWorld();
    const other = await merchantWorld();
    await notificationChannel(other.tenant, 'theirs', ['order.reserved']);
    await prefund(w, '1000');
    const p = await inFlight(w, '100');
    await notificationChannel(w.tenant, 'ours', ['order.reserved']);
    await payout(w, { amount: '1' });
    await passed(1.1);
    for (const k of [w.api, w.gateway, w.evidence, w.ops]) await rejectsWith(check(w, { result: 1 }, k), '42501');
    for (const o of [{ result: 0 }, { result: 604801 }, { delivery: 0 }, { delivery: 604801 }]) {
      await rejectsWith(check(w, o), 'VR422', /1-604800 seconds/);
    }
    for (const limit of [0, 1001]) await rejectsWith(check(w, { limit }), 'VR422', /1-1000/);
    for (const field of ['p_result_seconds', 'p_delivery_seconds', 'p_limit']) {
      await rejectsWith(w.recon.call('check_overdue_work', { [field]: null }), 'VR422');
    }

    const theirs = await check(other, { result: 1, delivery: 1 });
    assert.deepEqual(theirs.books.map((b) => [b.book_id, b.announced]), [[other.book, 0]]);
    assert.deepEqual(theirs.channels.map((c) => [c.name, c.level]), [['theirs', 'CURRENT']]);
    const ours = await check(w, { result: 1, delivery: 1 });
    assert.deepEqual([ours.books.map((b) => b.announced), ours.channels.map((c) => [c.name, c.level])], [[1], [['ours', 'BEHIND']]]);

    const read = async (k: Kernel) => [
      (await k.pool.query('SELECT kind FROM vr.overdue_alert')).rowCount,
      (await k.pool.query('SELECT level FROM vr.channel_backlog_change')).rowCount];
    assert.deepEqual([await read(w.recon), await read(w.api), await read(other.recon)], [[1, 1], [1, 1], [0, 0]]);
    for (const [table, column] of [['overdue_alert', 'amount'], ['channel_backlog_change', 'given_up']]) {
      await rejectsWith(admin.query(`UPDATE vr.${table} SET ${column} = ${column} + 1 WHERE tenant_id = $1`, [w.tenant]), 'VR500');
      await rejectsWith(admin.query(`DELETE FROM vr.${table} WHERE tenant_id = $1`, [w.tenant]), 'VR500');
    }
    // An alert is about one thing, of its own tenant, and an instruction in flight always has the time of its commitment.
    const alert = (kind: string, order: string | null, tenant = w.tenant) => admin.query(
      `INSERT INTO vr.overdue_alert (tenant_id, book_id, kind, order_id, amount, waiting_since) VALUES ($1, $2, $3, $4, 1, now())`,
      [tenant, w.book, kind, order]);
    await rejectsWith(alert('SETTLEMENT', p.order_id), '23514', /overdue_alert_subject/);
    await rejectsWith(alert('HOLD', null), '23514', /overdue_alert_subject/);
    await rejectsWith(alert('HOLD', p.order_id, other.tenant), '23503');
    await rejectsWith(behindTheTriggers(
      'UPDATE vr.execution_instruction SET dispatch_committed_at = NULL WHERE instruction_id = $1', [p.instruction_id]),
      '23514', /execution_instruction_committed/);
    assert.equal(await scalar('SELECT count(*)::int FROM vr.overdue_alert WHERE tenant_id = $1', [w.tenant]), 1);
  });
});
