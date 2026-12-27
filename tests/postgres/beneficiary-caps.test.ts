// Payout caps per beneficiary (0021), after the threat model's "Payout API key compromise; attacker
// submits valid-looking withdrawals", its "velocity caps" and its verification, "stolen narrow key
// cannot cross tenant or raise limit". Payouts that need no checker send one beneficiary at most the
// book's amount and number of payouts per beneficiary within the window of the book's velocity caps;
// past either cap a payout to that beneficiary waits for a checker. A beneficiary is its method and
// destination digest, whichever version names them. The foundation names velocity caps but no cap
// per beneficiary: these caps are the kernel's choice.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, assertBookIntegrity, behindTheTriggers, beneficiary, bound, dispatch, executed, financeFor, merchantWorld, payout,
  person, prefund, provisioner, rejectsWith, reviewOf, row, scalar, sha, sleep, uid, uuid, type Accepted, type MerchantWorld,
} from './harness.ts';

interface BeneficiaryHeadroom {
  beneficiary_version_id: string; method: string;
  used_amount: string; used_count: number; headroom_amount: string; headroom_count: number;
}
interface Headroom {
  book_id: string; window_seconds: number; amount_cap: string; count_cap: number;
  used_amount: string; used_count: number; headroom_amount: string; headroom_count: number;
  beneficiary_amount_cap: string; beneficiary_count_cap: number; beneficiary?: BeneficiaryHeadroom;
}
interface Limits {
  payout_review_from: string; new_beneficiary_review_from: string; payout_velocity_amount: string;
  payout_velocity_count: number; payout_velocity_seconds: number; beneficiary_velocity_amount: string;
  beneficiary_velocity_count: number;
  statement_alert_seconds: number;
  statement_stop_seconds: number;
}
interface Proposal { proposal_id: string; payload_digest: string; raised: string[] }
interface Changed { limits_version: number; limits: Limits; raised: string[] }

/** Review thresholds above every payout here, and book caps no payout here reaches: only the caps per
 *  beneficiary decide. */
const SMALL_UNCHECKED = { from: '1000000', newBeneficiaryFrom: '1000000' };
const BOOK_CAPS = { amount: '1000000', count: 1000, seconds: 3600 };
const OVER_BENEFICIARY = reviewOf('over_beneficiary_velocity');
const NEEDS_CHECKER = /needs a checker's approval of its instruction digest/;

const headroom = (w: MerchantWorld, ben?: string) =>
  w.api.call<Headroom>('payout_headroom', ben === undefined ? [w.book] : [w.book, ben]);
/** What payouts that needed no checker have sent a beneficiary within the window, and what is left. */
async function taken(w: MerchantWorld, ben: string): Promise<[string, number, string, number]> {
  const b = (await headroom(w, ben)).beneficiary!;
  return [b.used_amount, b.used_count, b.headroom_amount, b.headroom_count];
}
/** A beneficiary version of the caller's tenant for a destination digest. */
const beneficiaryFor = async (k: Kernel, digest: string, method = 'MTN_MOMO_GH') =>
  (await k.call<{ beneficiary_version_id: string }>('register_beneficiary', [method, digest])).beneficiary_version_id;
/** A checker of the merchant's: a person with a login of their own. */
const checker = async (w: MerchantWorld) => bound('api', w.tenant, await person('merchant-checker'));
async function approvePayout(k: Kernel, a: Accepted): Promise<void> {
  const digest = await scalar<string>('SELECT payload_digest FROM vr.execution_instruction WHERE instruction_id = $1',
    [a.instruction_id], k.pool);
  await k.call('approve_payout', [a.instruction_id, digest]);
}
const capsOf = (book: string) => row(
  'SELECT beneficiary_velocity_amount::text AS amount, beneficiary_velocity_count AS count FROM vr.book WHERE book_id = $1',
  [book]);
const limitsOf = async (book: string) =>
  (await row<{ limits: Limits }>('SELECT vr.payout_limits(b) AS limits FROM vr.book b WHERE book_id = $1', [book])).limits;
const args = (l: Limits) => [l.payout_review_from, l.new_beneficiary_review_from, l.payout_velocity_amount,
                             l.payout_velocity_count, l.payout_velocity_seconds, l.beneficiary_velocity_amount,
                             l.beneficiary_velocity_count, l.statement_alert_seconds, l.statement_stop_seconds];
const propose = (w: MerchantWorld, l: Limits) => w.ops.call<Proposal>('propose_payout_limits',
  [w.book, ...args(l), 'onboarding names the caps per beneficiary', `risk-review-${uid()}`, 600]);
const approveLimits = (k: Kernel, p: { proposal_id: string; payload_digest: string }) =>
  k.call<Changed>('approve_payout_limits', [p.proposal_id, p.payload_digest]);
const lower = (w: MerchantWorld, l: Limits) =>
  w.ops.call<Changed>('lower_payout_limits', [w.book, ...args(l), 'a player\'s account was taken over']);
/** A copy of a proposal ($1) as one made before 0021 would be, under a new id ($2): its limits name the
 *  five limits of 0018 only, and its digest is the copy's own. */
const FIVE_LIMITS = `
  WITH src AS (SELECT to_jsonb(p) AS j FROM vr.approval_proposal p WHERE proposal_id = $1),
       five AS (SELECT jsonb_populate_record(NULL::vr.approval_proposal, j || jsonb_build_object(
                         'proposal_id', $2::uuid,
                         'limits_before', (j->'limits_before') - 'beneficiary_velocity_amount' - 'beneficiary_velocity_count',
                         'limits_after', (j->'limits_after') - 'beneficiary_velocity_amount' - 'beneficiary_velocity_count'))
                         AS p
                  FROM src)
  INSERT INTO vr.approval_proposal
  SELECT (jsonb_populate_record(p, jsonb_build_object('payload_digest', vr.limits_approval_digest(p)))).* FROM five
  RETURNING proposal_id::text, payload_digest`;

describe('payout caps per beneficiary', () => {
  test('payout API key compromise with a known beneficiary: a stolen key sends one beneficiary at most its caps '
     + 'within the window, past them a payout to it waits for a checker, and other beneficiaries keep theirs', async () => {
    // A checker approves every payout to a new beneficiary; the book's caps are far above the beneficiary's.
    const w = await merchantWorld({
      payoutReview: { from: '1000000', newBeneficiaryFrom: '1' },
      payoutVelocity: { amount: '100000', count: 100, seconds: 3600 },
      beneficiaryVelocity: { amount: '5000', count: 3 },
    });
    await prefund(w, '2000000');
    const bob = await checker(w);

    // A player's account and the merchant's supplier. A checker approved the first payout to each, so
    // both are known, and payouts to them below the high value need no checker as new beneficiaries (0016).
    const player = await beneficiaryFor(w.api, sha(`player-account-${uid()}`));
    const supplier = await beneficiaryFor(w.api, sha(`supplier-${uid()}`));
    for (const ben of [player, supplier]) {
      const first = await payout(w, { amount: '900', beneficiary: ben });
      assert.deepEqual(first.review, reviewOf('new_beneficiary'));
      await approvePayout(bob, first);
      await dispatch(w, first.instruction_id);
    }

    // Someone holding the stolen key has taken over the player's account and sends it valid-looking
    // withdrawals, before dispatching any. The payout that would take the player past 5000 waits for a
    // checker, though it is only the third.
    const p1 = await payout(w, { amount: '2000', beneficiary: player });
    const p2 = await payout(w, { amount: '2500', beneficiary: player });
    assert.deepEqual([p1.review, p2.review], [null, null]);
    const p3 = await payout(w, { amount: '1000', beneficiary: player });
    assert.deepEqual(p3.review, OVER_BENEFICIARY);
    // Up to the caps exactly needs no checker: 5000 in three payouts. One minor unit more needs one.
    const p4 = await payout(w, { amount: '500', beneficiary: player });
    assert.equal(p4.review, null);
    const p5 = await payout(w, { amount: '1', beneficiary: player });
    assert.deepEqual(p5.review, OVER_BENEFICIARY);
    // The merchant's login reads why they wait, and each is announced.
    assert.deepEqual((await w.api.pool.query(
      `SELECT high_value, new_beneficiary, over_velocity, over_beneficiary_velocity, possible_reissue FROM vr.payout_review
        WHERE instruction_id = ANY ($1::uuid[])`, [[p3.instruction_id, p5.instruction_id]])).rows,
      [OVER_BENEFICIARY, OVER_BENEFICIARY]);
    const alert = await row<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM vr.outbox WHERE tenant_id = $1 AND event_type = 'payout.review_required'
        ORDER BY outbox_id DESC LIMIT 1`, [w.tenant]);
    assert.deepEqual(alert.payload, { order_id: p5.order_id, instruction_id: p5.instruction_id, amount: '1', ...OVER_BENEFICIARY });

    // The supplier's caps are its own: the player's payouts took nothing from them.
    const s1 = await payout(w, { amount: '3000', beneficiary: supplier });
    assert.equal(s1.review, null);

    // The payout operator sees the caps per beneficiary and, for a beneficiary, what counts and what is
    // left; the book's caps count every payout that needed no checker.
    const h = await headroom(w, player);
    assert.deepEqual([h.beneficiary_amount_cap, h.beneficiary_count_cap, h.window_seconds, h.used_amount, h.used_count],
      ['5000', 3, 3600, '8000', 4]);
    assert.deepEqual(h.beneficiary, { beneficiary_version_id: player, method: 'MTN_MOMO_GH', used_amount: '5000',
                                      used_count: 3, headroom_amount: '0', headroom_count: 0 });
    assert.deepEqual(await taken(w, supplier), ['3000', 1, '2000', 2]);
    assert.equal((await headroom(w)).beneficiary, undefined);

    // The gateway sends what fits; nothing past the caps goes without a checker, and the key is no checker.
    for (const p of [p1, p2, p4, s1]) await dispatch(w, p.instruction_id);
    for (const p of [p3, p5]) {
      await rejectsWith(w.gateway.call('commit_dispatch', [p.instruction_id]), 'VR412', NEEDS_CHECKER);
    }
    const digest = await scalar<string>('SELECT payload_digest FROM vr.execution_instruction WHERE instruction_id = $1',
      [p5.instruction_id]);
    await rejectsWith(w.api.call('approve_payout', [p5.instruction_id, digest]), 'VR403',
      /scopes do not include checker/);
    // A checker approves one and it goes out; a payout a person approved takes nothing from the caps.
    await approvePayout(bob, p3);
    await dispatch(w, p3.instruction_id);
    assert.deepEqual(await taken(w, player), ['5000', 3, '0', 0]);
    // A high-value payout needs a checker anyway; its review also says it would pass the player's caps.
    const big = await payout(w, { amount: '1000000', beneficiary: player });
    assert.deepEqual(big.review, reviewOf('high_value', 'over_velocity', 'over_beneficiary_velocity'));

    // The key cannot read another tenant's beneficiary.
    const other = await merchantWorld();
    await rejectsWith(headroom(w, await beneficiary(other)), 'VR403', /beneficiary version is not in the caller's scope/);
    await assertBookIntegrity(w.book);
  });

  test('what counts against a beneficiary\'s caps: every payout to its method and destination that needed no '
     + 'checker, whichever version names them, executed or not, until it is cancelled or its hold expires; the count '
     + 'cap like the amount cap', async () => {
    const w = await merchantWorld({ payoutReview: SMALL_UNCHECKED, payoutVelocity: BOOK_CAPS,
                                    beneficiaryVelocity: { amount: '1000000', count: 2 } });
    await prefund(w, '100000');
    const digest = sha(`player-account-${uid()}`);
    const v1 = await beneficiaryFor(w.api, digest);

    // An executed payout counts.
    const first = await payout(w, { amount: '100', beneficiary: v1 });
    assert.equal(first.review, null);
    await dispatch(w, first.instruction_id);
    await executed(w, first.provider_execution_id, '100');
    // The merchant registers the same account again: a new version of the same beneficiary, whose
    // payouts count with those of the first.
    const v2 = await beneficiaryFor(w.api, digest);
    assert.notEqual(v2, v1);
    const second = await payout(w, { amount: '100', beneficiary: v2 });
    assert.equal(second.review, null);
    // A third payout passes the count cap, whatever its amount and whichever version it names.
    assert.deepEqual((await payout(w, { amount: '1', beneficiary: v1 })).review, OVER_BENEFICIARY);
    assert.deepEqual((await payout(w, { amount: '1', beneficiary: v2 })).review, OVER_BENEFICIARY);
    assert.deepEqual(await taken(w, v2), ['200', 2, '999800', 0]);

    // The same digest under another method is another beneficiary, as for a known beneficiary (0016).
    const bank = await beneficiaryFor(w.api, digest, 'BANK_TRANSFER_GH');
    assert.equal((await payout(w, { amount: '100', beneficiary: bank })).review, null);
    assert.deepEqual(await taken(w, bank), ['100', 1, '999900', 1]);

    // A payout cancelled before dispatch, or whose hold expired, never went out and leaves the caps.
    await w.api.call('cancel_order', [second.order_id]);
    assert.deepEqual(await taken(w, v1), ['100', 1, '999900', 1]);
    const held = await payout(w, { amount: '100', beneficiary: v1, holdSeconds: 1 });
    assert.equal(held.review, null);
    assert.deepEqual(await taken(w, v1), ['200', 2, '999800', 0]);
    await sleep(1100);
    await w.gateway.call('expire_hold', [held.instruction_id]);
    assert.deepEqual(await taken(w, v1), ['100', 1, '999900', 1]);
    await assertBookIntegrity(w.book);
  });

  test('the window is the book\'s: what payouts sent a beneficiary leaves its caps once the window has passed',
    async () => {
    const w = await merchantWorld({ payoutReview: SMALL_UNCHECKED, payoutVelocity: { ...BOOK_CAPS, seconds: 2 },
                                    beneficiaryVelocity: { amount: '1000000', count: 1 } });
    await prefund(w, '10000');
    const ben = await beneficiary(w);
    assert.equal((await payout(w, { amount: '1', beneficiary: ben })).review, null);
    assert.deepEqual((await payout(w, { amount: '1', beneficiary: ben })).review, OVER_BENEFICIARY);
    // The payout says when it was accepted, also if the clock was set back before its instruction was written.
    await behindTheTriggers(`UPDATE vr.execution_instruction SET created_at = created_at - interval '30 seconds' WHERE book_id = $1`,
      [w.book]);
    assert.deepEqual(await taken(w, ben), ['1', 1, '999999', 0]);
    await sleep(2100);
    assert.deepEqual(await taken(w, ben), ['0', 0, '1000000', 1]);
    assert.equal((await payout(w, { amount: '1', beneficiary: ben })).review, null);
  });

  test('the caps are the book\'s: none until provisioning or a change names them, so every payout waits for a '
     + 'checker; a raise needs two people, one person lowers them, and nothing else changes them', async () => {
    const w = await merchantWorld({ payoutReview: SMALL_UNCHECKED, payoutVelocity: BOOK_CAPS, beneficiaryVelocity: 'default' });
    const f = await financeFor(w.tenant);
    await prefund(w, '10000');
    assert.deepEqual(await capsOf(w.book), { amount: '0', count: 0 });
    const ben = await beneficiary(w);
    const one = await payout(w, { amount: '1', beneficiary: ben });
    assert.deepEqual(one.review, OVER_BENEFICIARY);

    // Provisioning names the caps when it creates a book: an amount of integer minor units and a number
    // of payouts, each 0 or more.
    const prov = await provisioner();
    const s = uid();
    const merchant = await prov.call<string>('prov_create_party', ['MERCHANT', `Merchant ${s}`, null]);
    await prov.call('prov_grant_party_role', [merchant, 'MERCHANT', 'FIAT:GHS', 'GH', `merchant-agreement-${s}`, null, null]);
    const tenant = await prov.call<string>('prov_create_tenant', ['MERCHANT', `merchant-${s}`, merchant]);
    const perimeter = await prov.call<string>('prov_create_perimeter',
      [tenant, w.processorParty, `wallet-${s}`, 'FIAT:GHS', 'ENFORCEABLE_CLAIM', `funds-answer-${s}`]);
    const book = (amount: string | null, count: number | null) => prov.call<string>('prov_create_servicing_book', {
      p_tenant_id: tenant, p_recording_entity_id: w.recordingEntity, p_perimeter_id: perimeter,
      p_beneficiary_velocity_amount: amount, p_beneficiary_velocity_count: count });
    const malformed: [string | null, number | null][] =
      [[null, 1], ['-1', 1], ['1.5', 1], ['01', 1], ['1e3', 1], [' 1', 1], ['1'.repeat(39), 1], ['1', null], ['1', -1]];
    for (const [amount, count] of malformed) {
      await rejectsWith(book(amount, count), 'VR422', /payout caps per beneficiary must be/);
    }
    assert.deepEqual(await capsOf(await book('9'.repeat(38), 2147483647)), { amount: '9'.repeat(38), count: 2147483647 });

    // Onboarding names the caps as a change of the book's payout limits. It raises them, so one
    // operations person cannot make it; a different person in finance approves it.
    const named: Limits = { ...(await limitsOf(w.book)), beneficiary_velocity_amount: '5000', beneficiary_velocity_count: 3 };
    await rejectsWith(lower(w, named), 'VR412',
      /this change raises beneficiary_velocity_amount, beneficiary_velocity_count; a raise needs a second person/);
    const p = await propose(w, named);
    assert.deepEqual(p.raised, ['beneficiary_velocity_amount', 'beneficiary_velocity_count']);
    const changed = await approveLimits(f.checkerB, p);
    assert.deepEqual([changed.limits_version, changed.limits, changed.raised],
      [1, named, ['beneficiary_velocity_amount', 'beneficiary_velocity_count']]);
    assert.equal((await payout(w, { amount: '1', beneficiary: ben })).review, null);
    // One person lowers them at once.
    const lowered = await lower(w, { ...named, beneficiary_velocity_count: 1 });
    assert.deepEqual([lowered.limits_version, lowered.raised], [2, []]);
    assert.deepEqual((await payout(w, { amount: '1', beneficiary: ben })).review, OVER_BENEFICIARY);

    // Nothing else changes them: not the merchant's login, nor the superuser's bare update.
    await rejectsWith(w.api.pool.query('UPDATE vr.book SET beneficiary_velocity_count = 1000 WHERE book_id = $1', [w.book]),
      '42501');
    for (const column of ['beneficiary_velocity_amount', 'beneficiary_velocity_count']) {
      await rejectsWith(admin.query(`UPDATE vr.book SET ${column} = ${column} + 1 WHERE book_id = $1`, [w.book]),
        'VR500', /change only as its next recorded change/);
    }
    // A review keeps its reasons, whoever writes it.
    await rejectsWith(admin.query('UPDATE vr.payout_review SET over_beneficiary_velocity = false WHERE instruction_id = $1',
      [one.instruction_id]), 'VR500', /immutable columns/);

    // A proposal made before 0021 names five limits, not the book's nine: its approval is refused,
    // and the proposal it copies still applies.
    const fresh = await propose(w, { ...(await limitsOf(w.book)), payout_velocity_count: 2000 });
    const old = await row<{ proposal_id: string; payload_digest: string }>(FIVE_LIMITS, [fresh.proposal_id, uuid()]);
    await rejectsWith(approveLimits(f.checkerB, old), 'VR412',
      /the proposal does not name every payout limit the book has; propose again/);
    assert.equal((await approveLimits(f.checkerB, fresh)).limits_version, 3);
    assert.deepEqual(await capsOf(w.book), { amount: '5000', count: 1 });
  });

  test('payouts to one beneficiary accepted at the same time cannot pass its caps together', async () => {
    const w = await merchantWorld({ payoutReview: SMALL_UNCHECKED, payoutVelocity: BOOK_CAPS,
                                    beneficiaryVelocity: { amount: '10000', count: 100 } });
    await prefund(w, '100000');
    const ben = await beneficiary(w);
    const burst = await Promise.all(Array.from({ length: 10 }, () => payout(w, { amount: '2000', beneficiary: ben })));
    assert.equal(burst.filter((p) => p.review === null).length, 5);
    assert.deepEqual(burst.filter((p) => p.review !== null).map((p) => p.review), Array(5).fill(OVER_BENEFICIARY));
    assert.deepEqual(await taken(w, ben), ['10000', 5, '0', 95]);
    await assertBookIntegrity(w.book);
  });
});
