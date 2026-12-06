// Payout review (0016), after the payout workflow's "high-value/new beneficiary per policy requires
// checker and challenge tied to digest" and the threat model's "Merchant account takeover; stolen
// session changes payout recipient" and "Payout API key compromise". A payout of at least the book's
// high-value threshold, or of at least its new-beneficiary threshold to a beneficiary no checker has
// approved, goes out only after a person other than its maker approves its exact instruction digest.
// In these worlds the merchant's service login accepts payouts, and the merchant's people check them,
// each through a login of their own.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, assertBookIntegrity, bound, dispatch, executed, merchantWorld, payout, person, prefund, provisioner,
  rejectsWith, row, scalar, sha, sleep, uid, type Accepted, type MerchantWorld,
} from './harness.ts';

interface Approval { instruction_id: string; order_id: string; approved_digest: string; approved_at: string; replayed: boolean }

/** A person of the merchant with a login of their own: a human session, which can check payouts. */
async function merchantPerson(w: MerchantWorld, label: string): Promise<{ person: string; api: Kernel }> {
  const p = await person(label);
  return { person: p, api: await bound('api', w.tenant, p) };
}
/** What a checker sees through their own login: the exact instruction and its digest. */
const seen = async (k: Kernel, a: Accepted) => (await k.pool.query<{ payload: Record<string, string>; payload_digest: string }>(
  'SELECT payload, payload_digest FROM vr.execution_instruction WHERE instruction_id = $1', [a.instruction_id])).rows[0]!;
const approve = async (k: Kernel, a: Accepted, digest?: string) =>
  k.call<Approval>('approve_payout', [a.instruction_id, digest ?? (await seen(k, a)).payload_digest]);
/** A beneficiary version of the caller's tenant for a destination digest. */
const beneficiaryFor = async (k: Kernel, digest: string, method = 'MTN_MOMO_GH') =>
  (await k.call<{ beneficiary_version_id: string }>('register_beneficiary', [method, digest])).beneficiary_version_id;
const policyOf = (book: string) => row<{ from: string; new_from: string }>(
  'SELECT payout_review_from::text AS from, new_beneficiary_review_from::text AS new_from FROM vr.book WHERE book_id = $1',
  [book]);
const NEEDS_CHECKER = /needs a checker's approval of its instruction digest/;

describe('payout review', () => {
  test('session theft + new beneficiary: a payout to an account no checker has approved waits for one, and neither '
     + 'the stolen session, another login of its person nor a service login can be that checker', async () => {
    const w = await merchantWorld({ payoutReview: { from: '1000000', newBeneficiaryFrom: '1' } });
    await prefund(w, '200000');
    const alice = await merchantPerson(w, 'merchant-alice');
    const bob = await merchantPerson(w, 'merchant-bob');

    // The merchant's supplier. Its first payout, accepted by the merchant's service login, needed a
    // checker, and Alice approved it; from then on its payouts below the high value need none.
    const supplier = await beneficiaryFor(w.api, sha(`supplier-${uid()}`));
    const first = await payout(w, { amount: '5000', beneficiary: supplier });
    assert.deepEqual(first.review, { high_value: false, new_beneficiary: true, over_velocity: false, over_beneficiary_velocity: false });
    await rejectsWith(w.gateway.call('commit_dispatch', [first.instruction_id]), 'VR412', NEEDS_CHECKER);
    assert.equal((await approve(alice.api, first)).replayed, false);
    await dispatch(w, first.instruction_id);
    const second = await payout(w, { amount: '5000', beneficiary: supplier });
    assert.equal(second.review, null);
    await dispatch(w, second.instruction_id);

    // Someone holding Alice's session registers their own account and pays it from her session.
    const theirs = sha(`attacker-account-${uid()}`);
    const theft = await payout(w, { amount: '150000', beneficiary: await beneficiaryFor(alice.api, theirs), kernel: alice.api });
    assert.deepEqual(theft.review, { high_value: false, new_beneficiary: true, over_velocity: false, over_beneficiary_velocity: false });

    // The alert goes out with the order: which payout, how much, and why it waits.
    const alert = await row<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM vr.outbox WHERE tenant_id = $1 AND event_type = 'payout.review_required'
        ORDER BY outbox_id DESC LIMIT 1`, [w.tenant]);
    assert.deepEqual(alert.payload, { order_id: theft.order_id, instruction_id: theft.instruction_id, amount: '150000',
                                      high_value: false, new_beneficiary: true, over_velocity: false, over_beneficiary_velocity: false });
    await rejectsWith(w.gateway.call('commit_dispatch', [theft.instruction_id]), 'VR412', NEEDS_CHECKER);

    // Alice's session cannot approve its own payout; nor can another login of the same person, nor the
    // merchant's service login.
    const exact = (await seen(alice.api, theft)).payload_digest;
    await rejectsWith(approve(alice.api, theft, exact), 'VR428', /different people/);
    const aliceAgain = await bound('api', w.tenant, alice.person);
    await rejectsWith(approve(aliceAgain, theft, exact), 'VR428', /different people/);
    await rejectsWith(approve(w.api, theft, exact), 'VR401', /service login may not approve a payout/);

    // Bob, the merchant's other checker, sees the exact destination and amount, and does not know them.
    const shown = await seen(bob.api, theft);
    assert.deepEqual([shown.payload.beneficiary_digest, shown.payload.amount, shown.payload_digest], [theirs, '150000', exact]);
    // The merchant cancels the payout. It can then be neither approved nor dispatched.
    await w.api.call('cancel_order', [theft.order_id]);
    await rejectsWith(approve(bob.api, theft, exact), 'VR412', /only a prepared payout can be approved/);
    await rejectsWith(w.gateway.call('commit_dispatch', [theft.instruction_id]), 'VR412', /cancelled before dispatch/);

    // Nothing was committed to the attacker's account, and the book balances.
    assert.equal(await scalar<number>(
      `SELECT count(*)::int FROM vr.execution_instruction
        WHERE tenant_id = $1 AND beneficiary_digest = $2 AND dispatch_committed_at IS NOT NULL`, [w.tenant, theirs]), 0);
    await assertBookIntegrity(w.book);
  });

  test('the checker approves the exact instruction digest while its hold runs and the tenant may act, once, and '
     + 'the dispatch consumes that approval', async () => {
    const w = await merchantWorld({ payoutReview: 'default' });
    await prefund(w, '10000');
    const bob = await merchantPerson(w, 'merchant-bob');
    const p = await payout(w, { amount: '100' });
    const q = await payout(w, { amount: '100' });
    assert.deepEqual(p.review, { high_value: true, new_beneficiary: true, over_velocity: false, over_beneficiary_velocity: false });

    // A digest that is not this instruction's, made up or another payout's, approves nothing.
    await rejectsWith(approve(bob.api, p, sha(`made-up-${uid()}`)), 'VR409', /does not match the instruction/);
    await rejectsWith(approve(bob.api, p, (await seen(bob.api, q)).payload_digest), 'VR409', /does not match the instruction/);
    await rejectsWith(w.gateway.call('commit_dispatch', [p.instruction_id]), 'VR412', NEEDS_CHECKER);

    // The exact digest is approved once; a repeat returns that approval and changes nothing.
    const exact = (await seen(bob.api, p)).payload_digest;
    const a = await approve(bob.api, p, exact);
    assert.deepEqual([a.approved_digest, a.replayed], [exact, false]);
    const again = await approve(bob.api, p, exact);
    assert.deepEqual([again.approved_digest, again.approved_at, again.replayed], [exact, a.approved_at, true]);
    assert.deepEqual((await row<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM vr.outbox WHERE tenant_id = $1 AND event_type = 'payout.approved'`, [w.tenant])).payload,
      { order_id: p.order_id, instruction_id: p.instruction_id });
    // The merchant's logins read the review, without the people in it.
    assert.deepEqual((await w.api.pool.query(
      'SELECT high_value, new_beneficiary, approved_digest FROM vr.payout_review WHERE instruction_id = $1',
      [p.instruction_id])).rows, [{ high_value: true, new_beneficiary: true, approved_digest: exact }]);
    await rejectsWith(w.api.pool.query('SELECT checker_person_id FROM vr.payout_review'), '42501');

    // The dispatch consumes it: the payout goes out once. q, which nobody approved, does not go out.
    await dispatch(w, p.instruction_id);
    assert.equal((await w.gateway.call<{ replayed: boolean }>('commit_dispatch', [p.instruction_id])).replayed, true);
    await rejectsWith(w.gateway.call('commit_dispatch', [q.instruction_id]), 'VR412', NEEDS_CHECKER);

    // A payout whose hold has run out can no longer be approved.
    const late = await payout(w, { amount: '100', holdSeconds: 1 });
    await sleep(1100);
    await rejectsWith(approve(bob.api, late), 'VR410', /hold has expired/);

    // The current restrictions hold at the approval too: while the tenant is paused nothing is approved.
    await w.ops.call('pause_tenant', ['the merchant reported a stolen session']);
    await rejectsWith(approve(bob.api, q), 'VR423');
    await assertBookIntegrity(w.book);
  });

  test('a beneficiary stays new until a checker approves a payout to it: payouts that needed none, however many '
     + 'executed, and reviews nobody approved do not make it known', async () => {
    const w = await merchantWorld({ payoutReview: { from: '10000', newBeneficiaryFrom: '1000' } });
    await prefund(w, '100000');
    const bob = await merchantPerson(w, 'merchant-bob');
    const digest = sha(`seeded-${uid()}`);
    const x = await beneficiaryFor(w.api, digest);

    // Below the new-beneficiary threshold a payout needs no checker. Three go out and execute.
    for (let i = 0; i < 3; i++) {
      const small = await payout(w, { amount: '999', beneficiary: x });
      assert.equal(small.review, null);
      await dispatch(w, small.instruction_id);
      await executed(w, small.provider_execution_id, '999');
    }
    // They did not make the account known: from the threshold a payout to it needs a checker, and a
    // review that nobody has approved yet changes nothing.
    const p = await payout(w, { amount: '1000', beneficiary: x });
    assert.deepEqual(p.review, { high_value: false, new_beneficiary: true, over_velocity: false, over_beneficiary_velocity: false });
    const p2 = await payout(w, { amount: '1000', beneficiary: x });
    assert.deepEqual(p2.review, { high_value: false, new_beneficiary: true, over_velocity: false, over_beneficiary_velocity: false });

    // A checker approves one. Now the account is known to this tenant, under any version that names it.
    await approve(bob.api, p);
    const known = await payout(w, { amount: '9999', beneficiary: await beneficiaryFor(w.api, digest) });
    assert.equal(known.review, null);
    await rejectsWith(approve(bob.api, known), 'VR412', /needs no checker/);
    await dispatch(w, known.instruction_id);
    // A high value still needs a checker; the same digest by another method is another beneficiary.
    const high = await payout(w, { amount: '10000', beneficiary: x });
    assert.deepEqual(high.review, { high_value: true, new_beneficiary: false, over_velocity: false, over_beneficiary_velocity: false });
    const other = await payout(w, { amount: '1000', beneficiary: await beneficiaryFor(w.api, digest, 'VODAFONE_GH') });
    assert.deepEqual(other.review, { high_value: false, new_beneficiary: true, over_velocity: false, over_beneficiary_velocity: false });

    // Another merchant paying the same account: it is new to that merchant.
    const w2 = await merchantWorld({ payoutReview: { from: '10000', newBeneficiaryFrom: '1000' } });
    await prefund(w2, '5000');
    const elsewhere = await payout(w2, { amount: '1000', beneficiary: await beneficiaryFor(w2.api, digest) });
    assert.deepEqual(elsewhere.review, { high_value: false, new_beneficiary: true, over_velocity: false, over_beneficiary_velocity: false });
    await assertBookIntegrity(w.book);
  });

  test('the review policy is the book\'s: every payout unless provisioning names thresholds when it creates the '
     + 'book, and nothing changes the policy or an approval later', async () => {
    const w = await merchantWorld({ payoutReview: 'default' });
    assert.deepEqual(await policyOf(w.book), { from: '1', new_from: '1' });
    await prefund(w, '1000');
    const alice = await merchantPerson(w, 'merchant-alice');
    const one = await payout(w, { amount: '1', kernel: alice.api });
    assert.deepEqual(one.review, { high_value: true, new_beneficiary: true, over_velocity: false, over_beneficiary_velocity: false });

    // Provisioning names the thresholds when it creates a book: positive amounts, and the one for a new
    // beneficiary no higher than the one for every payout.
    const prov = await provisioner();
    const s = uid();
    const merchant = await prov.call<string>('prov_create_party', ['MERCHANT', `Merchant ${s}`, null]);
    await prov.call('prov_grant_party_role', [merchant, 'MERCHANT', 'FIAT:GHS', 'GH', `merchant-agreement-${s}`, null, null]);
    const tenant = await prov.call<string>('prov_create_tenant', ['MERCHANT', `merchant-${s}`, merchant]);
    const perimeter = await prov.call<string>('prov_create_perimeter',
      [tenant, w.processorParty, `wallet-${s}`, 'FIAT:GHS', 'ENFORCEABLE_CLAIM', `funds-answer-${s}`]);
    const book = (from: string | null, newFrom: string | null) => prov.call<string>('prov_create_servicing_book', {
      p_tenant_id: tenant, p_recording_entity_id: w.recordingEntity, p_perimeter_id: perimeter,
      p_payout_review_from: from, p_new_beneficiary_review_from: newFrom });
    const malformed: [string | null, string | null][] =
      [[null, '1'], ['1', null], ['0', '1'], ['5', '0'], ['-5', '1'], ['1.5', '1'], ['01', '1']];
    for (const [from, newFrom] of malformed) {
      await rejectsWith(book(from, newFrom), 'VR422', /review thresholds must be positive amounts/);
    }
    await rejectsWith(book('100', '101'), 'VR422', /new beneficiary cannot need a checker only from a higher amount/);
    assert.deepEqual(await policyOf(await book('100', '100')), { from: '100', new_from: '100' });

    // Nothing changes the policy but a recorded change (0018): the book refuses even the superuser's bare update.
    await rejectsWith(admin.query('UPDATE vr.book SET payout_review_from = 1000000 WHERE book_id = $1', [w.book]),
      'VR500', /change only as its next recorded change/);
    // The review refuses a self-approval and an approval by no person, whoever writes them, and an
    // approval once given never changes.
    const forge = (checker: string | null, digest: string) => admin.query(
      `UPDATE vr.payout_review SET approved_digest = $2, checker_login = 'forger', checker_person_id = $3,
              approved_at = clock_timestamp() WHERE instruction_id = $1`, [one.instruction_id, digest, checker]);
    const exact = (await seen(alice.api, one)).payload_digest;
    await rejectsWith(forge(alice.person, exact), '23514', /payout_review_independent/);
    await rejectsWith(forge(null, exact), '23514', /payout_review_approval/);
    const bob = await merchantPerson(w, 'merchant-bob');
    await approve(bob.api, one);
    await rejectsWith(forge(bob.person, sha(`other-${uid()}`)), 'VR500', /can be set only once/);
  });
});
