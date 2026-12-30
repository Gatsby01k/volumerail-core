// Payout velocity caps (0017), after the threat model's "Payout API key compromise; attacker submits
// valid-looking withdrawals", its "velocity caps" and its verification, "stolen narrow key cannot
// cross tenant or raise limit". Payouts that need no checker take at most the book's amount and
// number of payouts in any window of the book's length; past a cap a payout waits for a checker.
// In these worlds the review thresholds sit above the payouts, so that, as for small withdrawals to
// players' own accounts, the merchant's service login pays new beneficiaries without a checker.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, assertBookIntegrity, assertVelocity, behindTheTriggers, beneficiary, bound, dispatch, executed, merchantWorld,
  notExecuted, payout, person, prefund, provisioner, rejectsWith, reviewOf, row, scalar, sleep, uid, waitsForLock, type Accepted,
  type MerchantWorld,
} from './harness.ts';
import { ADD_UP_ORDERS, ADD_UP_PAYOUTS } from './history.ts';

interface Headroom {
  book_id: string; as_of: string; payout_review_from: string; new_beneficiary_review_from: string;
  window_seconds: number; amount_cap: string; count_cap: number;
  used_amount: string; used_count: number; headroom_amount: string; headroom_count: number;
}

/** Review thresholds above every payout here: only the caps decide. */
const SMALL_UNCHECKED = { from: '1000000', newBeneficiaryFrom: '1000000' };
const OVER = reviewOf('over_velocity');
const NEEDS_CHECKER = /needs a checker's approval of its instruction digest/;

const headroom = (w: MerchantWorld, k: Kernel = w.api) => k.call<Headroom>('payout_headroom', [w.book]);
/** What payouts that needed no checker have taken within the window, and what is left. */
async function taken(w: MerchantWorld): Promise<[string, number, string, number]> {
  const h = await headroom(w);
  return [h.used_amount, h.used_count, h.headroom_amount, h.headroom_count];
}
/** A checker of the merchant's: a person with a login of their own. */
async function checker(w: MerchantWorld): Promise<Kernel> {
  return bound('api', w.tenant, await person('merchant-checker'));
}
async function approve(k: Kernel, a: Accepted): Promise<void> {
  const digest = await scalar<string>('SELECT payload_digest FROM vr.execution_instruction WHERE instruction_id = $1',
    [a.instruction_id], k.pool);
  await k.call('approve_payout', [a.instruction_id, digest]);
}

describe('payout velocity caps', () => {
  test('payout API key compromise: a stolen key pays only the headroom left within the book\'s caps, every payout '
     + 'past them waits for a checker, and the key reaches no other tenant and cannot raise its caps', async () => {
    const w = await merchantWorld({ payoutReview: SMALL_UNCHECKED, payoutVelocity: { amount: '10000', count: 10, seconds: 3600 } });
    await prefund(w, '200000');
    const other = await merchantWorld();
    await prefund(other, '1000');
    const theirs = await payout(other, { amount: '100' });
    const theirBeneficiary = await beneficiary(other);

    // The merchant's ordinary withdrawals: two players paid 3000 each through the service key, unchecked.
    for (let i = 0; i < 2; i++) {
      const p = await payout(w, { amount: '3000' });
      assert.equal(p.review, null);
      await dispatch(w, p.instruction_id);
    }
    // The payout operator sees the limit and the headroom.
    const h = await headroom(w);
    assert.deepEqual(
      [h.payout_review_from, h.new_beneficiary_review_from, h.window_seconds, h.amount_cap, h.count_cap],
      ['1000000', '1000000', 3600, '10000', 10]);
    assert.deepEqual(await taken(w), ['6000', 2, '4000', 8]);

    // Someone holding the stolen key submits valid-looking withdrawals to accounts of their own, as
    // fast as the kernel takes them, before dispatching any. The first fits the headroom exactly.
    const fits = await payout(w, { amount: '4000' });
    assert.equal(fits.review, null);
    const queued: Accepted[] = [];
    for (let i = 0; i < 5; i++) queued.push(await payout(w, { amount: '2500' }));
    for (const q of queued) assert.deepEqual(q.review, OVER);
    assert.deepEqual(await taken(w), ['10000', 3, '0', 7]);

    // Each of them is announced: which payout, how much, and why it waits.
    const last = queued.at(-1)!;
    const alert = await row<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM vr.outbox WHERE tenant_id = $1 AND event_type = 'payout.review_required'
        ORDER BY outbox_id DESC LIMIT 1`, [w.tenant]);
    assert.deepEqual(alert.payload, { order_id: last.order_id, instruction_id: last.instruction_id, amount: '2500', ...OVER });
    assert.equal(await scalar<number>(
      `SELECT count(*)::int FROM vr.outbox WHERE tenant_id = $1 AND event_type = 'payout.review_required'`, [w.tenant]), 5);

    // The gateway sends what fits; nothing past the caps goes without a checker, and the key is no checker.
    await dispatch(w, fits.instruction_id);
    for (const q of queued) await rejectsWith(w.gateway.call('commit_dispatch', [q.instruction_id]), 'VR412', NEEDS_CHECKER);
    const digest = await scalar<string>('SELECT payload_digest FROM vr.execution_instruction WHERE instruction_id = $1',
      [last.instruction_id]);
    await rejectsWith(w.api.call('approve_payout', [last.instruction_id, digest]), 'VR403',
      /scopes do not include checker/);

    // The key cannot cross into another tenant: not its book, its beneficiaries, its orders or its headroom.
    await rejectsWith(w.api.call('accept_payout', [`idem-${uid()}`, `ref-${uid()}`, other.book, '100', '0', theirBeneficiary, 900]),
      'VR403', /not a servicing book in the caller's scope/);
    await rejectsWith(w.api.call('accept_payout', [`idem-${uid()}`, `ref-${uid()}`, w.book, '100', '0', theirBeneficiary, 900]),
      'VR403', /beneficiary version is not in the caller's scope/);
    await rejectsWith(w.api.call('cancel_order', [theirs.order_id]), 'VR403', /not in the caller's scope/);
    await rejectsWith(headroom(other, w.api), 'VR403', /not a servicing book in the caller's scope/);
    assert.equal((await w.api.pool.query('SELECT 1 FROM vr.payment_order WHERE book_id = $1', [other.book])).rowCount, 0);

    // Nor can it raise its caps: it cannot create a book or change one, and a book's caps change only as
    // a recorded change (0018), which no merchant login can make.
    await rejectsWith(w.api.pool.query('SELECT vr_api.prov_create_servicing_book($1, $2, $3)',
      [w.tenant, w.recordingEntity, w.perimeter]), '42501');
    await rejectsWith(w.api.pool.query('UPDATE vr.book SET payout_velocity_amount = 1000000 WHERE book_id = $1', [w.book]),
      '42501');
    await rejectsWith(admin.query('UPDATE vr.book SET payout_velocity_amount = 1000000 WHERE book_id = $1', [w.book]),
      'VR500', /change only as its next recorded change/);
    const after = await headroom(w);
    assert.deepEqual([after.amount_cap, after.count_cap, after.window_seconds], ['10000', 10, 3600]);

    // Pause and revoke: operations pauses the tenant, the key pays nothing more, and the merchant
    // cancels what it queued.
    const another = await beneficiary(w);
    await w.ops.call('pause_tenant', ['the merchant reported a leaked payout key']);
    await rejectsWith(payout(w, { amount: '1', beneficiary: another }), 'VR423');
    for (const q of queued) await w.api.call('cancel_order', [q.order_id]);

    // What went out: the merchant's two withdrawals and the one that fitted the headroom, the caps exactly.
    const out = await row<{ n: number; total: string }>(
      `SELECT count(*)::int AS n, sum(amount)::text AS total FROM vr.execution_instruction
        WHERE book_id = $1 AND dispatch_committed_at IS NOT NULL`, [w.book]);
    assert.deepEqual(out, { n: 3, total: '10000' });
    await assertBookIntegrity(w.book);
  });

  test('what counts: every payout accepted in the window that needed no checker, executed or not, until it is '
     + 'cancelled or its hold expires; the payout itself counts, and a payout a checker approved does not', async () => {
    const w = await merchantWorld({ payoutReview: SMALL_UNCHECKED, payoutVelocity: { amount: '10000', count: 5, seconds: 3600 } });
    await prefund(w, '2000000');
    const bob = await checker(w);
    // The payouts fall into one minute of the clock. What U668 shows depends on it.
    const left = 60 - await scalar<number>('SELECT extract(second FROM clock_timestamp())::float8');
    if (left < 10) await sleep(left * 1000);

    // An executed payout counts, and so does one the provider reports not executed.
    const p1 = await payout(w, { amount: '4000' });
    assert.equal(p1.review, null);
    await dispatch(w, p1.instruction_id);
    await executed(w, p1.provider_execution_id, '4000');
    const p2 = await payout(w, { amount: '3000' });
    assert.equal(p2.review, null);
    await dispatch(w, p2.instruction_id);
    await notExecuted(w, p2.provider_execution_id);
    assert.deepEqual(await taken(w), ['7000', 2, '3000', 3]);

    // A payout cancelled before dispatch, or whose hold expired, never went out and leaves the caps.
    const p3 = await payout(w, { amount: '2000' });
    assert.deepEqual(await taken(w), ['9000', 3, '1000', 2]);
    await w.api.call('cancel_order', [p3.order_id]);
    const p4 = await payout(w, { amount: '2000', holdSeconds: 1 });
    assert.deepEqual(await taken(w), ['9000', 3, '1000', 2]);
    await sleep(1100);
    await w.gateway.call('expire_hold', [p4.instruction_id]);
    assert.deepEqual(await taken(w), ['7000', 2, '3000', 3]);

    // The cap counts the payout itself: 7000 taken and 3001 more would pass 10000.
    const supplier = await beneficiary(w);
    const p5 = await payout(w, { amount: '3001', beneficiary: supplier });
    assert.deepEqual(p5.review, OVER);
    // The merchant's login reads why it waits.
    assert.deepEqual((await w.api.pool.query(
      `SELECT high_value, new_beneficiary, over_velocity, over_beneficiary_velocity, possible_reissue FROM vr.payout_review
        WHERE instruction_id = $1`,
      [p5.instruction_id])).rows, [OVER]);
    // A checker approves it and it goes out; a payout a person approved takes nothing from the caps.
    await approve(bob, p5);
    await dispatch(w, p5.instruction_id);
    assert.deepEqual(await taken(w), ['7000', 2, '3000', 3]);
    // A high-value payout needs a checker anyway, even to a beneficiary a checker has approved; its
    // review also says it would pass the caps.
    const p6 = await payout(w, { amount: '1000000', beneficiary: supplier });
    assert.deepEqual(p6.review, reviewOf('high_value', 'over_velocity'));

    // Up to the cap exactly needs no checker; one minor unit more does.
    const p7 = await payout(w, { amount: '3000' });
    assert.equal(p7.review, null);
    assert.deepEqual(await taken(w), ['10000', 3, '0', 2]);
    assert.deepEqual((await payout(w, { amount: '1' })).review, OVER);
    // One that waits for a checker has taken nothing, so it gives nothing back when it is cancelled.
    await w.api.call('cancel_order', [p6.order_id]);
    assert.deepEqual(await taken(w), ['10000', 3, '0', 2]);
    await assertBookIntegrity(w.book);
  });

  test('the window: what payouts took leaves the caps once the window has passed, the count cap like the amount '
     + 'cap, and a replay keeps the review it had', async () => {
    const w = await merchantWorld({ payoutReview: SMALL_UNCHECKED, payoutVelocity: { amount: '1000000', count: 2, seconds: 3 } });
    await prefund(w, '10000');
    assert.equal((await payout(w, { amount: '1' })).review, null);
    assert.equal((await payout(w, { amount: '1' })).review, null);
    // A third payout within the window passes the count cap, whatever its amount.
    const third = { amount: '1', idemKey: `idem-${uid()}`, merchantRef: `ref-${uid()}`, beneficiary: await beneficiary(w) };
    assert.deepEqual((await payout(w, third)).review, OVER);
    assert.deepEqual(await taken(w), ['2', 2, '999998', 0]);

    await sleep(3100);
    assert.deepEqual(await taken(w), ['0', 0, '1000000', 2]);
    assert.equal((await payout(w, { amount: '1' })).review, null);
    assert.deepEqual(await taken(w), ['1', 1, '999999', 1]);
    // A replay returns the review the payout had when it was accepted.
    const replay = await payout(w, third);
    assert.deepEqual([replay.replayed, replay.review], [true, OVER]);
  });

  test('the window counts to the unit wherever it begins: within a minute, on a minute or an hour, or a microsecond beside it; '
     + 'also in a session half an hour off, and once a payout of an earlier hour is cancelled', async () => {
    const w = await merchantWorld({ payoutReview: SMALL_UNCHECKED, payoutVelocity: { amount: '1000000', count: 1000, seconds: 18_000 } });
    await prefund(w, '1000000');
    const ben = await beneficiary(w);
    // Payouts of the last hours, each of another amount: on an hour, on a minute, a microsecond beside both, and anywhere.
    const moments = ['0', '1 microsecond', '-1 microsecond', '-1 hour', '-1 hour 1 microsecond', '-59 minutes 59.999999 seconds',
      '-2 hours', '-2 hours -1 microsecond', '-100 minutes', '-100 minutes 1 microsecond', '-101 minutes 0.000001 seconds',
      '-99 minutes 59.999999 seconds', '-90 minutes', '-90.5 minutes', '-150 minutes 17.25 seconds', '-3 hours -29 minutes', '-7 hours'];
    const earlier: Accepted[] = [];
    for (const [i] of moments.entries()) earlier.push(await payout(w, { amount: String(101 + i), beneficiary: ben }));
    await behindTheTriggers(
      `UPDATE vr.payment_order o SET created_at = date_bin('1 hour', now(), 'epoch') + m.at
         FROM unnest($1::uuid[], $2::interval[]) AS m (order_id, at) WHERE o.order_id = m.order_id`,
      [earlier.map((p) => p.order_id), moments]);
    // In the first hours of a day (UTC) some of them belong to the day before.
    for (const sums of [ADD_UP_PAYOUTS, ADD_UP_ORDERS]) await behindTheTriggers(sums, []);
    await assertVelocity(w.book, admin, moments.length);
    // All but the last one are within the five hours.
    assert.deepEqual((await taken(w)).slice(0, 2), [String(16 * 101 + 15 * 8), 16]);

    const india = await bound('api', w.tenant, null,
      { beforeCommand: async (c) => { await c.query(`SET LOCAL TimeZone = 'Asia/Kolkata'`); } });
    for (const i of [0, 3, 7, 14]) await (i % 2 ? india : w.api).call('cancel_order', [earlier[i]!.order_id]);
    for (const k of [india, w.api, india]) await payout(w, { amount: '7', beneficiary: ben, kernel: k });
    await assertVelocity(w.book, admin, moments.length);
    const left = [16 * 101 + 15 * 8 - (101 + 104 + 108 + 115) + 3 * 7, 16 - 4 + 3];
    assert.deepEqual((await taken(w)).slice(0, 2), [String(left[0]), left[1]]);
    assert.deepEqual(await taken(w), await taken({ ...w, api: india }));
    await assertBookIntegrity(w.book);
  });

  test('payouts accepted at the same time cannot pass the caps together: each waits for the one before it and '
     + 'counts it', async () => {
    const w = await merchantWorld({ payoutReview: SMALL_UNCHECKED, payoutVelocity: { amount: '10000', count: 100, seconds: 3600 } });
    await prefund(w, '100000');
    const ben = await beneficiary(w);

    // One payout's transaction is still open when the next arrives. The next waits for the book,
    // then reads what the first took.
    const held = await w.api.pool.connect();
    try {
      await held.query('BEGIN');
      const first = (await held.query<{ r: Accepted }>('SELECT vr_api.accept_payout($1, $2, $3, $4, $5, $6) AS r',
        [`idem-${uid()}`, `ref-${uid()}`, w.book, '6000', '0', ben])).rows[0]!.r;
      assert.equal(first.review, null);
      const next = payout(w, { amount: '6000', beneficiary: ben });
      await waitsForLock(w.api);
      await held.query('COMMIT');
      assert.deepEqual((await next).review, OVER);
    } finally {
      await held.query('ROLLBACK').catch(() => undefined);
      held.release();
    }
    assert.deepEqual(await taken(w), ['6000', 1, '4000', 99]);

    // Ten at once against a fresh book: exactly as many as fit the cap need no checker.
    const v = await merchantWorld({ payoutReview: SMALL_UNCHECKED, payoutVelocity: { amount: '10000', count: 100, seconds: 3600 } });
    await prefund(v, '100000');
    const vBen = await beneficiary(v);
    const burst = await Promise.all(Array.from({ length: 10 }, () => payout(v, { amount: '2000', beneficiary: vBen })));
    assert.equal(burst.filter((p) => p.review === null).length, 5);
    assert.deepEqual(burst.filter((p) => p.review !== null).map((p) => p.review), Array(5).fill(OVER));
    assert.deepEqual(await taken(v), ['10000', 5, '0', 95]);
    await assertBookIntegrity(v.book);
  });

  test('the caps are the book\'s: none until provisioning names them, so every payout waits for a checker, and '
     + 'nothing changes them later; a review always has a reason', async () => {
    const w = await merchantWorld({ payoutReview: SMALL_UNCHECKED, payoutVelocity: 'default' });
    await prefund(w, '1000');
    assert.deepEqual(await row(
      `SELECT payout_velocity_amount::text AS amount, payout_velocity_count AS count, payout_velocity_seconds AS seconds
         FROM vr.book WHERE book_id = $1`, [w.book]), { amount: '0', count: 0, seconds: 86400 });
    assert.deepEqual(await taken(w), ['0', 0, '0', 0]);
    const one = await payout(w, { amount: '1' });
    assert.deepEqual(one.review, OVER);

    // Provisioning names the caps when it creates a book: an amount of integer minor units and a
    // number of payouts, each 0 or more, within a window of 1 second to 30 days.
    const prov = await provisioner();
    const s = uid();
    const merchant = await prov.call<string>('prov_create_party', ['MERCHANT', `Merchant ${s}`, null]);
    await prov.call('prov_grant_party_role', [merchant, 'MERCHANT', 'FIAT:GHS', 'GH', `merchant-agreement-${s}`, null, null]);
    const tenant = await prov.call<string>('prov_create_tenant', ['MERCHANT', `merchant-${s}`, merchant]);
    const perimeter = await prov.call<string>('prov_create_perimeter',
      [tenant, w.processorParty, `wallet-${s}`, 'FIAT:GHS', 'ENFORCEABLE_CLAIM', `funds-answer-${s}`]);
    const book = (amount: string | null, count: number | null, seconds: number | null) =>
      prov.call<string>('prov_create_servicing_book', {
        p_tenant_id: tenant, p_recording_entity_id: w.recordingEntity, p_perimeter_id: perimeter,
        p_payout_velocity_amount: amount, p_payout_velocity_count: count, p_payout_velocity_seconds: seconds });
    const malformed: [string | null, number | null][] =
      [[null, 1], ['-1', 1], ['1.5', 1], ['01', 1], ['1e3', 1], [' 1', 1], ['1'.repeat(39), 1], ['1', null], ['1', -1]];
    for (const [amount, count] of malformed) {
      await rejectsWith(book(amount, count, 3600), 'VR422', /payout velocity caps must be/);
    }
    for (const seconds of [null, 0, -1, 2592001]) {
      await rejectsWith(book('1', 1, seconds), 'VR422', /window of the payout velocity caps must be 1 second to 30 days/);
    }
    const widest = await book('9'.repeat(38), 2147483647, 2592000);
    assert.deepEqual(await row(
      `SELECT payout_velocity_amount::text AS amount, payout_velocity_count AS count, payout_velocity_seconds AS seconds
         FROM vr.book WHERE book_id = $1`, [widest]), { amount: '9'.repeat(38), count: 2147483647, seconds: 2592000 });

    // Nothing changes them but a recorded change (0018): the book refuses even the superuser's bare update.
    for (const column of ['payout_velocity_amount', 'payout_velocity_count', 'payout_velocity_seconds']) {
      await rejectsWith(admin.query(`UPDATE vr.book SET ${column} = ${column} + 1 WHERE book_id = $1`, [w.book]),
        'VR500', /change only as its next recorded change/);
    }
    // A review keeps its reasons, and the table refuses one without a reason, whoever writes it.
    await rejectsWith(admin.query('UPDATE vr.payout_review SET over_velocity = false WHERE instruction_id = $1',
      [one.instruction_id]), 'VR500', /immutable columns/);
    const free = await merchantWorld();
    await prefund(free, '1000');
    const unchecked = await payout(free, { amount: '1' });
    assert.equal(unchecked.review, null);
    await rejectsWith(admin.query(
      `INSERT INTO vr.payout_review (instruction_id, tenant_id, book_id, order_id, method, beneficiary_digest,
                                     high_value, new_beneficiary, over_velocity, maker_login)
       SELECT instruction_id, tenant_id, book_id, order_id, 'MTN_MOMO_GH', beneficiary_digest, false, false, false, 'forger'
         FROM vr.execution_instruction WHERE instruction_id = $1`, [unchecked.instruction_id]),
      '23514', /payout_review_reason/);
  });
});
