// Notification delivery (0019), after the foundation's webhook contract (system architecture §9): "Event
// publication is in the same SQL transaction as its source fact. Consumer completion is uniquely recorded with
// its effects." "Sign raw body with scoped HMAC key and key ID, include delivery timestamp, support rotation,
// reject stale/replayed signatures, and treat delivery as at least once." The threat model's "Webhook
// destination SSRF / report injection" and its containment, "Disable destination, rotate impacted key".
//
// The worker here sends through a recording receiver: P0 has no transport. The signing keys are generated at
// run time and stand for keys held outside the database.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import { statement, type Kernel } from '../../modules/finance/kernel.ts';
import { verifySignature } from '../../modules/notifications/signature.ts';
import { deliverOnce, type Claimed, type Outgoing, type Transport } from '../../modules/notifications/worker.ts';
import {
  admin, behindTheTriggers, beneficiary, bound, merchantWorld, notificationChannel, payout, prefund, rejectsWith, resume, row,
  scalar, sleep, uid, uuid, type MerchantWorld,
} from './harness.ts';

const KEY_ID = 'key-2026-12';
/** The keys the worker signs with and the receivers verify with, by ID. */
const KEYS = new Map([[KEY_ID, randomBytes(32)]]);

const channel = (w: { tenant: string }, name: string, eventTypes: string[],
                 o: Parameters<typeof notificationChannel>[3] = {}) => notificationChannel(w.tenant, name, eventTypes, o);

/** A receiver that records every request and answers with `answer`, or with no response at all. */
class Receiver implements Transport {
  readonly requests: Outgoing[] = [];
  answer: number | 'none' = 200;
  async send(request: Outgoing): Promise<{ status: number }> {
    this.requests.push(request);
    if (this.answer === 'none') throw new Error('connection reset');
    return { status: this.answer };
  }
}

/** The event types a channel has deliveries for, in the order the outbox recorded them. */
async function deliveredTypes(channelId: string): Promise<string[]> {
  const r = await admin.query<{ event_type: string }>(
    `SELECT o.event_type FROM vr.notification_delivery d JOIN vr.outbox o ON o.event_id = d.event_id
      WHERE d.channel_id = $1 ORDER BY o.outbox_id`, [channelId]);
  return r.rows.map((x) => x.event_type);
}

interface AttemptRow { attempt: number; outcome: string | null; status_code: number | null; error: string | null; login: string }
async function attemptsOf(deliveryId: string): Promise<AttemptRow[]> {
  return (await admin.query<AttemptRow>(
    `SELECT attempt, outcome, status_code, error, claimed_by_login::text AS login FROM vr.notification_attempt
      WHERE delivery_id = $1 ORDER BY attempt`, [deliveryId])).rows;
}

const claim = (k: Kernel, leaseSeconds = 60, limit = 10) => k.call<Claimed[]>('claim_notifications', [limit, leaseSeconds]);
/** What a claim returned, as "channel name, attempt", sorted: an assertion on it prints the same in every run. */
async function claimed(k: Kernel, leaseSeconds = 60, limit = 10): Promise<string[]> {
  const got = await claim(k, leaseSeconds, limit);
  const names = new Map((await admin.query<{ channel_id: string; name: string }>(
    'SELECT channel_id::text, name FROM vr.notification_channel WHERE channel_id = ANY ($1::uuid[])',
    [got.map((c) => c.channel_id)])).rows.map((r) => [r.channel_id, r.name]));
  return got.map((c) => `${names.get(c.channel_id)}, attempt ${c.attempt}`).sort();
}
const opsPerson = (w: MerchantWorld) =>
  scalar<string>('SELECT person_id::text FROM vr.login_binding WHERE login_name = $1', [w.ops.login]);

describe('notification delivery', () => {
  test('an event reaches each channel subscribed to its type, in the transaction of its fact; a rolled-back or '
     + 'refused command leaves neither an event nor a delivery', async () => {
    const w = await merchantWorld();
    const other = await merchantWorld();
    const payouts = await channel(w, 'payouts', ['order.reserved']);
    const controls = await channel(w, 'controls', ['tenant.paused', 'tenant.resumed']);
    const theirs = await channel(other, 'payouts', ['order.reserved']);
    await prefund(w, '1000');
    const ben = await beneficiary(w);
    const p = await payout(w, { amount: '100', beneficiary: ben });
    assert.deepEqual(await deliveredTypes(payouts.channel_id), ['order.reserved']);
    assert.deepEqual(await deliveredTypes(controls.channel_id), []);
    assert.deepEqual(await deliveredTypes(theirs.channel_id), []);
    assert.deepEqual(await row(
      `SELECT o.aggregate_id::text AS order_id, d.tenant_id::text AS tenant, d.state, d.attempts,
              d.next_attempt_at <= clock_timestamp() AS due
         FROM vr.notification_delivery d JOIN vr.outbox o ON o.event_id = d.event_id WHERE d.channel_id = $1`,
      [payouts.channel_id]), { order_id: p.order_id, tenant: w.tenant, state: 'PENDING', attempts: 0, due: true });

    // Inside the transaction of a payout its event and the delivery exist; after a rollback neither does.
    const counts = async () => [
      await scalar<number>('SELECT count(*)::int FROM vr.outbox WHERE tenant_id = $1', [w.tenant]),
      await scalar<number>('SELECT count(*)::int FROM vr.notification_delivery WHERE tenant_id = $1', [w.tenant])];
    const before = await counts();
    const tx = await w.api.pool.connect();
    try {
      await tx.query('BEGIN');
      const { text, values } = statement('accept_payout', [`idem-${uid()}`, `ref-${uid()}`, w.book, '100', '0', ben, 900]);
      await tx.query(text, values);
      assert.equal((await tx.query('SELECT count(*)::int AS n FROM vr.notification_delivery')).rows[0].n, 2);
      await tx.query('ROLLBACK');
    } finally {
      tx.release();
    }
    assert.deepEqual(await counts(), before);
    // A refused command records nothing either.
    await rejectsWith(payout(w, { amount: '100000', beneficiary: ben }), 'VR402');
    assert.deepEqual(await counts(), before);

    // Control events reach the channel subscribed to them.
    await w.ops.call('pause_tenant', ['a payout key leaked']);
    await resume(w);
    assert.deepEqual(await deliveredTypes(controls.channel_id), ['tenant.paused', 'tenant.resumed']);
    assert.deepEqual(await deliveredTypes(payouts.channel_id), ['order.reserved']);
    // The other tenant's channel gets only its own tenant's events.
    await prefund(other, '1000');
    await payout(other, { amount: '100' });
    assert.deepEqual(await deliveredTypes(theirs.channel_id), ['order.reserved']);
    assert.equal(await scalar<number>(
      `SELECT count(*)::int FROM vr.notification_delivery d JOIN vr.outbox o ON o.event_id = d.event_id
        WHERE d.tenant_id <> o.tenant_id`), 0);
  });

  test('the worker sends each event in a signed envelope that the receiver verifies; each attempt and the '
     + 'completion are recorded once', async () => {
    const w = await merchantWorld();
    const hooks = await channel(w, 'merchant-hooks', ['order.reserved']);
    await prefund(w, '1000');
    const orders = [(await payout(w, { amount: '100' })).order_id, (await payout(w, { amount: '200' })).order_id];
    const receiver = new Receiver();
    const sent = await deliverOnce(w.recon, receiver, KEYS);
    assert.deepEqual(sent.map((s) => [s.attempt, s.outcome, s.state]), [[1, 'DELIVERED', 'DELIVERED'], [1, 'DELIVERED', 'DELIVERED']]);

    // The receiver verifies each request; the body is the event as the outbox recorded it.
    const events = (await admin.query(
      `SELECT event_id::text, outbox_id, payload, payload_hash,
              to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded_at
         FROM vr.outbox WHERE tenant_id = $1 AND event_type = 'order.reserved' ORDER BY outbox_id`, [w.tenant])).rows;
    const now = Math.floor(Date.now() / 1000);
    assert.equal(receiver.requests.length, 2);
    for (const [i, r] of receiver.requests.entries()) {
      const e = events[i]!;
      assert.equal(r.endpoint, hooks.endpoint);
      assert.deepEqual(verifySignature(r.headers['vr-signature']!, r.body, KEYS, now, 60),
        { ok: true, keyId: KEY_ID, signedAt: Number(r.headers['vr-signature']!.slice(2, 12)) });
      assert.deepEqual(JSON.parse(r.body), {
        event_id: e.event_id, event_type: 'order.reserved', schema_version: 1, tenant_id: w.tenant,
        resource: { type: 'payment_order', id: orders[i] }, sequence: Number(e.outbox_id),
        recorded_at: e.recorded_at, payload: e.payload, payload_hash: e.payload_hash,
      });
      assert.deepEqual([r.headers['vr-event-id'], r.headers['vr-delivery-id'], r.headers['vr-attempt'], r.headers['content-type']],
        [e.event_id, sent[i]!.delivery_id, '1', 'application/json']);
    }
    // A changed body, or a receiver with another key under the same ID, does not verify.
    const first = receiver.requests[0]!;
    assert.deepEqual(verifySignature(first.headers['vr-signature']!, first.body.replace('"order.reserved"', '"order.executed"'),
      KEYS, now, 60), { ok: false, reason: 'mismatch' });
    assert.deepEqual(verifySignature(first.headers['vr-signature']!, first.body, new Map([[KEY_ID, randomBytes(32)]]), now, 60),
      { ok: false, reason: 'mismatch' });

    // Nothing is left to claim. Each delivery records one attempt, delivered, by the worker's login.
    assert.deepEqual(await claimed(w.recon), []);
    for (const s of sent) {
      assert.deepEqual(await attemptsOf(s.delivery_id),
        [{ attempt: 1, outcome: 'DELIVERED', status_code: 200, error: null, login: w.recon.login }]);
      assert.deepEqual(await row('SELECT state, attempts, lease_token FROM vr.notification_delivery WHERE delivery_id = $1',
        [s.delivery_id]), { state: 'DELIVERED', attempts: 1, lease_token: null });
    }
    // A repeated report answers the same; another outcome for the attempt, or a made-up lease, is refused.
    const token = await scalar<string>('SELECT lease_token::text FROM vr.notification_attempt WHERE delivery_id = $1',
      [sent[0]!.delivery_id]);
    const again = await w.recon.call<{ replayed: boolean; state: string }>('report_notification',
      [sent[0]!.delivery_id, token, true, 200, null]);
    assert.deepEqual([again.replayed, again.state], [true, 'DELIVERED']);
    await rejectsWith(w.recon.call('report_notification', [sent[0]!.delivery_id, token, false, 500, 'status 500']),
      'VR409', /already recorded/);
    await rejectsWith(w.recon.call('report_notification', [sent[0]!.delivery_id, uuid(), true, 200, null]),
      'VR409', /holds this lease/);

    // A channel whose key the worker does not hold gets no request: its attempt fails at once.
    const unsigned = await channel(w, 'unsigned', ['order.reserved'], { keyIds: ['key-held-elsewhere'], maxAttempts: 1 });
    await payout(w, { amount: '300' });
    const next = await deliverOnce(w.recon, receiver, KEYS);
    assert.equal(receiver.requests.length, 3);
    assert.equal(receiver.requests[2]!.endpoint, hooks.endpoint);
    assert.deepEqual(next.map((s) => s.state).sort(), ['DEAD', 'DELIVERED']);
    const dead = await scalar<string>('SELECT delivery_id::text FROM vr.notification_delivery WHERE channel_id = $1',
      [unsigned.channel_id]);
    assert.deepEqual((await attemptsOf(dead)).map((a) => [a.outcome, a.status_code, a.error]),
      [['FAILED', null, 'no signing key of this channel is held']]);
  });

  test('a failed attempt waits its backoff, which doubles; every attempt carries the same body, and the delivery '
     + 'gives up after the channel\'s attempts', async () => {
    const w = await merchantWorld();
    await channel(w, 'flaky', ['order.reserved'], { maxAttempts: 3, retrySeconds: 1 });
    await prefund(w, '1000');
    await payout(w, { amount: '100' });
    const receiver = new Receiver();
    receiver.answer = 503;
    /** Seconds from the latest attempt's report to the next attempt. */
    const backoff = (id: string) => scalar<number>(
      `SELECT extract(epoch FROM d.next_attempt_at - a.reported_at)::int FROM vr.notification_delivery d
         JOIN vr.notification_attempt a ON a.delivery_id = d.delivery_id AND a.attempt = d.attempts
        WHERE d.delivery_id = $1`, [id]);

    const [first] = await deliverOnce(w.recon, receiver, KEYS);
    assert.deepEqual([first!.attempt, first!.outcome, first!.state], [1, 'FAILED', 'PENDING']);
    assert.equal(await backoff(first!.delivery_id), 1);
    assert.deepEqual(await claimed(w.recon), [], 'not due before its backoff');
    await sleep(1100);
    const [second] = await deliverOnce(w.recon, receiver, KEYS);
    assert.deepEqual([second!.attempt, second!.outcome, second!.state], [2, 'FAILED', 'PENDING']);
    assert.equal(await backoff(first!.delivery_id), 2);
    await sleep(2100);
    receiver.answer = 'none';
    const [third] = await deliverOnce(w.recon, receiver, KEYS);
    assert.deepEqual([third!.attempt, third!.outcome, third!.state], [3, 'FAILED', 'DEAD']);
    assert.deepEqual(await claimed(w.recon), []);

    // Every attempt sent the same body about the same event; the record keeps each outcome.
    assert.equal(new Set(receiver.requests.map((r) => r.body)).size, 1);
    assert.equal(new Set(receiver.requests.map((r) => r.headers['vr-event-id'])).size, 1);
    assert.deepEqual(receiver.requests.map((r) => r.headers['vr-attempt']), ['1', '2', '3']);
    assert.deepEqual((await attemptsOf(first!.delivery_id)).map((a) => [a.attempt, a.outcome, a.status_code, a.error]),
      [[1, 'FAILED', 503, 'status 503'], [2, 'FAILED', 503, 'status 503'], [3, 'FAILED', null, 'no response']]);

    // An outcome that contradicts itself is refused, and so is a claim out of bounds.
    await payout(w, { amount: '100' });
    const [c] = await claim(w.recon);
    for (const args of [[true, 503, null], [true, 200, 'status 200'], [false, 200, null], [false, null, 'x'.repeat(201)]]) {
      await rejectsWith(w.recon.call('report_notification', [c!.delivery_id, c!.lease_token, ...args]), 'VR422', /2xx/);
    }
    await rejectsWith(w.recon.call('report_notification', [c!.delivery_id, c!.lease_token, null, 200, null]), 'VR422',
      /delivered or it failed/);
    await rejectsWith(w.recon.call('claim_notifications', [0, 60]), 'VR422', /1-100 deliveries/);
    await rejectsWith(w.recon.call('claim_notifications', [10, 0]), 'VR422', /1-3600 seconds/);
  });

  test('a worker that dies loses its lease: another worker sends the same event again; a late failure changes '
     + 'nothing, and a late success still completes the delivery', async () => {
    const w = await merchantWorld();
    const second = await bound('reconciliation', w.tenant);
    const hooks = await channel(w, 'hooks', ['order.reserved'], { retrySeconds: 1 });
    await prefund(w, '1000');
    await payout(w, { amount: '100' });

    // The first worker claims for a second and dies before it reports.
    const [a] = await claim(w.recon, 1);
    assert.equal(a!.attempt, 1);
    assert.deepEqual(await claimed(second, 60), [], 'a held delivery is not claimed again');
    await sleep(1100);
    const [b] = await claim(second, 1);
    assert.deepEqual([b!.delivery_id, b!.attempt, b!.event_id, b!.body], [a!.delivery_id, 2, a!.event_id, a!.body]);

    // The first worker comes back: its failure is recorded on its own attempt and changes nothing else.
    const late = await w.recon.call<{ state: string; attempts: number }>('report_notification',
      [a!.delivery_id, a!.lease_token, false, 503, 'status 503']);
    assert.deepEqual([late.state, late.attempts], ['PENDING', 2]);
    assert.equal(await scalar('SELECT lease_token::text FROM vr.notification_delivery WHERE delivery_id = $1',
      [a!.delivery_id]), b!.lease_token);

    // The second worker's lease runs out too; a third attempt goes out. Then the second worker's success
    // arrives: the event did reach the endpoint, so the delivery is complete, and the third attempt's outcome
    // is still recorded.
    await sleep(1100);
    const [c] = await claim(w.recon, 60);
    assert.equal(c!.attempt, 3);
    const done = await second.call<{ state: string }>('report_notification', [b!.delivery_id, b!.lease_token, true, 200, null]);
    assert.equal(done.state, 'DELIVERED');
    const after = await w.recon.call<{ state: string }>('report_notification', [c!.delivery_id, c!.lease_token, true, 204, null]);
    assert.equal(after.state, 'DELIVERED');
    assert.deepEqual((await attemptsOf(a!.delivery_id)).map((x) => [x.attempt, x.outcome, x.status_code, x.login]),
      [[1, 'FAILED', 503, w.recon.login], [2, 'DELIVERED', 200, second.login], [3, 'DELIVERED', 204, w.recon.login]]);
    assert.deepEqual(await claimed(w.recon), []);

    // A delivery whose last allowed attempt lost its lease gives up at the next claim: it does not go out again.
    const once = await channel(w, 'once', ['order.reserved'], { maxAttempts: 1 });
    await payout(w, { amount: '100' });
    assert.deepEqual(await claimed(w.recon, 1), ['hooks, attempt 1', 'once, attempt 1']);
    await sleep(1100);
    assert.deepEqual(await claimed(w.recon, 60), ['hooks, attempt 2']);
    assert.deepEqual(await row(
      'SELECT state, attempts, dead_at IS NOT NULL AS ended FROM vr.notification_delivery WHERE channel_id = $1',
      [once.channel_id]), { state: 'DEAD', attempts: 1, ended: true });
  });

  test('workers that claim at the same time never hold the same delivery', async () => {
    const w = await merchantWorld();
    const workers = [w.recon, await bound('reconciliation', w.tenant), await bound('reconciliation', w.tenant)];
    await channel(w, 'hooks', ['order.reserved']);
    await prefund(w, '100000');
    const ben = await beneficiary(w);
    for (let i = 0; i < 12; i++) await payout(w, { amount: '100', beneficiary: ben });
    const claims = await Promise.all([...workers, ...workers].map((k) => claim(k, 60, 5)));
    const ids = claims.flat().map((c) => c.delivery_id);
    assert.equal(ids.length, 12);
    assert.equal(new Set(ids).size, 12);
    assert.equal(await scalar<number>(
      `SELECT count(*)::int FROM vr.notification_attempt WHERE tenant_id = $1`, [w.tenant]), 12);
  });

  test('a claim takes what has been due the longest, whichever channel it is for: the backlog of one channel holds up no other, '
     + 'and that of a disabled one is passed over', async () => {
    const w = await merchantWorld();
    const channels = [];
    for (const name of ['busy', 'quiet', 'gone']) channels.push(await channel(w, name, ['order.reserved']));
    await prefund(w, '1000');
    const ben = await beneficiary(w);
    for (let i = 0; i < 4; i++) await payout(w, { amount: '1', beneficiary: ben });
    // By how long each has been due: gone 4 times, busy 3 times, quiet twice, busy, quiet twice.
    const due = ['gone', 'gone', 'gone', 'gone', 'busy', 'busy', 'busy', 'quiet', 'quiet', 'busy', 'quiet', 'quiet'];
    await behindTheTriggers(
      `UPDATE vr.notification_delivery d SET next_attempt_at = now() - make_interval(secs => 1000 - x.place)
         FROM (SELECT y.delivery_id, p.place
                 FROM (SELECT z.delivery_id, c.name, row_number() OVER (PARTITION BY z.channel_id ORDER BY z.created_at DESC) AS nth
                         FROM vr.notification_delivery z JOIN vr.notification_channel c USING (channel_id) WHERE z.tenant_id = $1) y
                 JOIN (SELECT n.name, n.place, row_number() OVER (PARTITION BY n.name ORDER BY n.place) AS nth
                         FROM unnest($2::text[]) WITH ORDINALITY AS n (name, place)) p USING (name, nth)) x
        WHERE d.delivery_id = x.delivery_id`, [w.tenant, due]);
    await w.ops.call('disable_notification_channel', [channels[2]!.channel_id, 'the merchant moved to a new endpoint']);
    const taken: string[][] = [];
    for (const limit of [2, 3, 2, 10]) taken.push(await claimed(w.recon, 60, limit));
    const [busy, quiet] = ['busy, attempt 1', 'quiet, attempt 1'];
    assert.deepEqual(taken, [[busy, busy], [busy, quiet, quiet], [busy, quiet], [quiet]]);
    assert.deepEqual(await claimed(w.recon), []);
  });

  test('a stolen payout key can neither add, disable nor read the people behind a channel, nor claim or forge a '
     + 'delivery; operations disables a channel at once, and a disabled channel gets nothing more', async () => {
    const w = await merchantWorld();
    const other = await merchantWorld();
    const staff = await channel(w, 'staff-alerts', ['notification_channel.created', 'notification_channel.disabled',
                                                    'tenant.paused']);
    const hooks = await channel(w, 'merchant-hooks', ['order.reserved']);
    // The alert of a new channel names its host, not its path, which may hold a token.
    assert.deepEqual(await deliveredTypes(staff.channel_id), ['notification_channel.created', 'notification_channel.created']);
    assert.deepEqual(await row(`SELECT payload FROM vr.outbox WHERE aggregate_id = $1`, [hooks.channel_id]), { payload: {
      channel_id: hooks.channel_id, name: 'merchant-hooks', endpoint_host: new URL(hooks.endpoint).host,
      signing_key_ids: [KEY_ID], event_types: ['order.reserved'] } });
    await prefund(w, '1000');
    await payout(w, { amount: '100' });

    // The merchant's API login, a stolen key among them, can change nothing about channels or deliveries.
    await rejectsWith(w.api.pool.query('SELECT vr_api.prov_create_notification_channel($1, $2, $3, $4, $5)',
      [w.tenant, 'attacker', 'https://attacker.example/collect', ['key-attacker'], ['order.reserved']]), '42501');
    await rejectsWith(w.api.pool.query('SELECT vr_api.disable_notification_channel($1, $2)',
      [staff.channel_id, 'silence the alerts']), '42501');
    await rejectsWith(w.api.pool.query('SELECT vr_api.claim_notifications(10, 60)'), '42501');
    await rejectsWith(w.api.pool.query('SELECT vr_api.report_notification($1, $2, true, 200, NULL)', [uuid(), uuid()]), '42501');
    await rejectsWith(w.api.pool.query(`UPDATE vr.notification_channel SET state = 'DISABLED'`), '42501');
    await rejectsWith(w.api.pool.query(`UPDATE vr.notification_delivery SET state = 'DELIVERED'`), '42501');
    // It reads its own channels and deliveries, without the people in them, and no attempt.
    assert.deepEqual((await w.api.pool.query('SELECT name, state FROM vr.notification_channel ORDER BY name')).rows,
      [{ name: 'merchant-hooks', state: 'ACTIVE' }, { name: 'staff-alerts', state: 'ACTIVE' }]);
    assert.equal((await w.api.pool.query('SELECT count(*)::int AS n FROM vr.notification_delivery')).rows[0].n, 3);
    await rejectsWith(w.api.pool.query('SELECT disabled_by_login FROM vr.notification_channel'), '42501');
    await rejectsWith(w.api.pool.query('SELECT * FROM vr.notification_attempt'), '42501');
    // Only the notifications worker claims, and another tenant's logins reach nothing here.
    for (const k of [w.gateway, w.evidence, w.ops]) {
      await rejectsWith(k.pool.query('SELECT vr_api.claim_notifications(10, 60)'), '42501');
    }
    const pending = await scalar<string>('SELECT delivery_id::text FROM vr.notification_delivery WHERE channel_id = $1',
      [hooks.channel_id]);
    assert.deepEqual(await claimed(other.recon), []);
    await rejectsWith(other.recon.call('report_notification', [pending, uuid(), true, 200, null]), 'VR403');
    await rejectsWith(other.ops.call('disable_notification_channel', [hooks.channel_id, 'not their channel']), 'VR403');

    // Operations disables the merchant's channel at once, also while the tenant is paused.
    await w.ops.call('pause_tenant', ['the merchant reported its endpoint compromised']);
    await rejectsWith(w.ops.call('disable_notification_channel', [hooks.channel_id, 'no']), 'VR422', /reason/);
    assert.deepEqual(await w.ops.call('disable_notification_channel', [hooks.channel_id, 'the endpoint was reported compromised']),
      { channel_id: hooks.channel_id, state: 'DISABLED', changed: true, pending: 1 });
    assert.deepEqual(await w.ops.call('disable_notification_channel', [hooks.channel_id, 'disabled again']),
      { channel_id: hooks.channel_id, state: 'DISABLED', changed: false });
    assert.deepEqual(await row(
      `SELECT disabled_reason, disabled_by_login::text AS login, disabled_by_person_id::text AS person
         FROM vr.notification_channel WHERE channel_id = $1`, [hooks.channel_id]),
      { disabled_reason: 'the endpoint was reported compromised', login: w.ops.login, person: await opsPerson(w) });
    assert.deepEqual(await deliveredTypes(staff.channel_id), ['notification_channel.created', 'notification_channel.created',
                                                              'tenant.paused', 'notification_channel.disabled']);

    // A disabled channel gets nothing more: no worker claims its pending delivery, and no new event reaches it.
    await resume(w);
    await payout(w, { amount: '100' });
    assert.deepEqual(await deliveredTypes(hooks.channel_id), ['order.reserved']);
    const receiver = new Receiver();
    const sent = await deliverOnce(w.recon, receiver, KEYS);
    assert.equal(sent.length, 4);
    assert.ok(receiver.requests.every((r) => r.endpoint === staff.endpoint));
    assert.deepEqual(await row('SELECT state, attempts FROM vr.notification_delivery WHERE delivery_id = $1', [pending]),
      { state: 'PENDING', attempts: 0 });
  });

  test('a channel\'s endpoint is a public https address and its subscriptions known event types; nothing but the '
     + 'commands changes a channel, a delivery or an attempt', async () => {
    const w = await merchantWorld();
    const j = (...parts: string[]): string => parts.join('');
    for (const [i, [endpoint, message]] of ([
      ['http://hooks.merchant.example/vr', /https URL/],
      ['https://127.0.0.1/vr', /private, loopback/],
      ['https://10.20.30.40/vr', /private, loopback/],
      ['https://100.64.0.1/vr', /private, loopback/],
      ['https://169.254.169.254/latest/meta-data/', /private, loopback/],
      ['https://192.168.1.10:8443/vr', /private, loopback/],
      ['https://[::1]/vr', /private, loopback/],
      ['https://[fd00::1]/vr', /private, loopback/],
      ['https://[::ffff:127.0.0.1]/vr', /private, loopback/],
      ['https://0177.0.0.1/vr', /address is malformed/],
      ['https://2130706433/vr', /address is malformed/],
      ['https://[1.2.3.4]/vr', /address is malformed/],
      ['https://localhost/vr', /public host name/],
      ['https://metadata.google.internal/computeMetadata/v1/', /public host name/],
      ['https://printer.local/vr', /public host name/],
      ['https://intranet/vr', /public host name/],
      [j('https://merchant', ':hunter2@hooks.merchant.example/vr'), /credentials/],
      ['https://hooks.merchant.example/vr#top', /fragment/],
      ['https://hooks.merchant.example:0/vr', /port/],
      ['https://hooks.merchant.example/v r', /spaces/],
    ] as [string, RegExp][]).entries()) {
      await rejectsWith(channel(w, `refused-${i}`, ['order.reserved'], { endpoint }), 'VR422', message);
    }
    for (const [i, endpoint] of ['https://hooks.merchant.example/vr?topic=payouts', 'https://203.0.114.7:8443/vr',
                                 'https://[2a00:1450:4001::1]/vr', 'https://HOOKS.Merchant.Example./vr'].entries()) {
      assert.equal((await channel(w, `accepted-${i}`, ['order.reserved'], { endpoint })).state, 'ACTIVE', endpoint);
    }

    await rejectsWith(channel(w, 'unknown-types', ['order.reserved', 'order.teleported', 'payout.stolen']), 'VR422',
      /unknown event types: order.teleported, payout.stolen/);
    await rejectsWith(channel(w, 'no-types', []), 'VR422', /1-100 event types/);
    await rejectsWith(channel(w, 'twice', ['order.reserved', 'order.reserved']), 'VR422', /each event type once/);
    for (const [name, o] of [['Bad Name', {}], ['three-keys', { keyIds: ['key-a', 'key-b', 'key-c'] }],
                             ['same-keys', { keyIds: ['key-a', 'key-a'] }], ['short-key', { keyIds: ['k'] }],
                             ['no-attempts', { maxAttempts: 0 }], ['slow', { retrySeconds: 3601 }]] as
                            [string, Parameters<typeof notificationChannel>[3]][]) {
      await rejectsWith(channel(w, name, ['order.reserved'], o), 'VR422', /a channel needs a name/);
    }
    const named = await channel(w, 'named', ['order.reserved'], { keyIds: ['key-2026-06', 'key-2026-12'] });
    await rejectsWith(channel(w, 'named', ['order.reserved']), 'VR409', /already has a channel of this name/);
    await rejectsWith(channel({ tenant: uuid() }, 'nowhere', ['order.reserved']), 'VR422', /unknown tenant/);

    // Nothing changes a channel but its disabling, whoever writes.
    const id = [named.channel_id];
    await rejectsWith(admin.query(`UPDATE vr.notification_channel SET endpoint = 'https://attacker.example/x' WHERE channel_id = $1`, id),
      'VR500', /immutable columns/);
    await rejectsWith(admin.query(`UPDATE vr.notification_channel SET event_types = '{tenant.paused}' WHERE channel_id = $1`, id),
      'VR500', /immutable columns/);
    await rejectsWith(admin.query('DELETE FROM vr.notification_channel WHERE channel_id = $1', id), 'VR500', /cannot be deleted/);
    await w.ops.call('disable_notification_channel', [named.channel_id, 'replaced by a new endpoint']);
    await rejectsWith(admin.query(`UPDATE vr.notification_channel SET state = 'ACTIVE' WHERE channel_id = $1`, id),
      'VR412', /DISABLED -> ACTIVE/);

    // A delivered delivery and a reported attempt stay as they are.
    await prefund(w, '1000');
    await payout(w, { amount: '100' });
    const [s] = await deliverOnce(w.recon, new Receiver(), KEYS, { limit: 1 });
    const d = [s!.delivery_id];
    await rejectsWith(admin.query(`UPDATE vr.notification_delivery SET state = 'PENDING' WHERE delivery_id = $1`, d),
      'VR412', /DELIVERED -> PENDING/);
    await rejectsWith(admin.query('UPDATE vr.notification_delivery SET event_id = gen_random_uuid() WHERE delivery_id = $1', d),
      'VR500', /immutable columns/);
    await rejectsWith(admin.query(`UPDATE vr.notification_attempt SET outcome = 'FAILED' WHERE delivery_id = $1`, d),
      'VR500', /set only once/);
    await rejectsWith(admin.query('DELETE FROM vr.notification_attempt WHERE delivery_id = $1', d), 'VR500', /cannot be deleted/);
    // The outbox takes only catalogued events, each about the type of resource the catalogue names.
    const insert = (type: string, resource: string) => admin.query(
      `INSERT INTO vr.outbox (tenant_id, event_type, aggregate_type, aggregate_id, payload, payload_hash)
       VALUES ($1, $2, $3, gen_random_uuid(), '{}', $4)`, [w.tenant, type, resource, '0'.repeat(64)]);
    await rejectsWith(insert('order.teleported', 'payment_order'), '23503');
    await rejectsWith(insert('order.reserved', 'book'), '23503');
  });
});
