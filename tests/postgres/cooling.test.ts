// Destination cooling (0015), after the threat model's "Merchant account takeover; stolen session
// changes payout recipient" and its "session theft + changed destination test". A settlement
// destination that replaces another takes effect only after the book's cooling period, counted from
// its approval. While it cools nothing settles. The change is announced at once, and one operations
// person can revoke it before any money follows it. A book's first destination replaces nothing and
// takes effect at its approval, as in 0011.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, approveDestination, assertBookIntegrity, cooled, financeFor, merchantWorld, prefund, proposeDestination,
  provisioner, rejectsWith, row, scalar, sha, sleep, uid,
  type Destination, type DestinationProposal, type MerchantWorld, type Settlement,
} from './harness.ts';

const approve = (k: Kernel, p: DestinationProposal) =>
  k.call<Omit<Destination, 'digest' | 'country'>>('approve_settlement_destination', [p.proposal_id, p.payload_digest]);
const settleTo = (w: MerchantWorld, destination: string, amount = '100') =>
  w.ops.call<Settlement>('commit_settlement', [`settle-${uid()}`, w.book, amount, destination]);
/** How many seconds after its approval a version takes effect. */
const waits = (d: { destination_id: string }) => scalar<number>(
  `SELECT extract(epoch FROM vr.destination_usable_from(d) - d.effective_at)::int FROM vr.settlement_destination d
    WHERE destination_id = $1`, [d.destination_id]);
const coolingOf = (book: string) =>
  scalar<number>('SELECT destination_cooling_seconds FROM vr.book WHERE book_id = $1', [book]);

describe('destination cooling', () => {
  test('session theft + changed destination: the change is announced, nothing settles while it cools, and a '
     + 'revocation within that window leaves the attacker nothing', async () => {
    const w = await merchantWorld({ destinationCooling: 2 });
    const f = await financeFor(w.tenant);
    await prefund(w, '5000');
    // The merchant's own account: the book's first destination, which replaces nothing.
    const genuine = await approveDestination(w, f);
    assert.equal(genuine.cooling_seconds, 0);
    assert.equal((await settleTo(w, genuine.destination_id, '1000')).destination_version, 1);

    // Someone holding stolen finance sessions (two people's, or one person's and a deceived checker)
    // allowlists their own account in its place.
    const theirs = sha(`attacker-account-${uid()}`);
    const attack = await approveDestination(w, f, theirs);
    assert.deepEqual([attack.version, attack.cooling_seconds], [2, 2]);
    assert.equal(await waits(attack), 2);

    // The change alert goes out with the approval: what changed, what it replaces, when it takes effect.
    const alert = await row<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM vr.outbox WHERE tenant_id = $1 AND event_type = 'settlement_destination.approved'
        ORDER BY outbox_id DESC LIMIT 1`, [w.tenant]);
    assert.deepEqual(
      [alert.payload.destination_id, alert.payload.version, alert.payload.replaces_version,
       alert.payload.cooling_seconds, alert.payload.usable_from],
      [attack.destination_id, 2, 1, 2, attack.usable_from]);
    // The merchant's own API login sees the new version and its cooling period.
    assert.deepEqual((await w.api.pool.query(
      'SELECT version, status, cooling_seconds FROM vr.settlement_destination WHERE book_id = $1 ORDER BY version',
      [w.book])).rows,
      [{ version: 1, status: 'APPROVED', cooling_seconds: 0 }, { version: 2, status: 'APPROVED', cooling_seconds: 2 }]);

    // While it cools nothing settles: not to the new account, and not to the one it replaced.
    await rejectsWith(settleTo(w, attack.destination_id), 'VR423', /version 2 is cooling until/);
    await rejectsWith(settleTo(w, genuine.destination_id), 'VR423', /version 2 is cooling until/);

    // The merchant did not ask for the change. One operations person revokes it within the window.
    await w.ops.call('revoke_settlement_destination', [w.book, 'the merchant did not request this change']);
    await cooled(attack);
    // The window has passed. The attacker's account never took effect and receives nothing.
    await rejectsWith(settleTo(w, attack.destination_id), 'VR423', /no approved settlement destination in force/);

    // Two people allowlist the merchant's account again. That is a change too, and it cools.
    const restored = await approveDestination(w, f, genuine.digest);
    assert.deepEqual([restored.version, restored.cooling_seconds], [4, 2]);
    await rejectsWith(settleTo(w, restored.destination_id), 'VR423', /version 4 is cooling until/);
    await cooled(restored);
    assert.equal((await settleTo(w, restored.destination_id, '1000')).destination_version, 4);
    await rejectsWith(settleTo(w, attack.destination_id), 'VR412', /version 2 was superseded by version 4/);

    // No obligation was ever committed to the attacker's account.
    const refs = await admin.query<{ ref: string }>(
      'SELECT bank_destination_ref AS ref FROM vr.obligation WHERE book_id = $1 ORDER BY created_at', [w.book]);
    assert.deepEqual(refs.rows.map((r) => r.ref), [genuine.digest, genuine.digest]);
    await assertBookIntegrity(w.book);
  });

  test('a replacement waits the book\'s cooling period from its approval, however long its proposal waited', async () => {
    const w = await merchantWorld({ destinationCooling: 2 });
    const f = await financeFor(w.tenant);
    await prefund(w, '5000');
    const v1 = await approveDestination(w, f);
    assert.equal(await waits(v1), 0);
    assert.equal((await settleTo(w, v1.destination_id)).destination_version, 1);

    // The proposal waits longer than the cooling period before it is approved. That gains nothing: the
    // approval gives the authority, so the period starts there.
    const prop = await proposeDestination(f.makerA, w.book);
    await sleep(2200);
    const v2 = await approve(f.checkerB, prop);
    assert.equal(await waits(v2), 2);
    await rejectsWith(settleTo(w, v2.destination_id), 'VR423', /version 2 is cooling until/);
    await cooled(v2);
    assert.equal((await settleTo(w, v2.destination_id)).destination_version, 2);
  });

  test('the cooling period is the book\'s: 24 hours unless provisioning names another when it creates the book, '
     + 'and nothing changes it later', async () => {
    const w = await merchantWorld();
    assert.equal(await coolingOf(w.book), 86400);
    const f = await financeFor(w.tenant);
    await prefund(w, '1000');
    await approveDestination(w, f);
    const v2 = await approveDestination(w, f);
    assert.deepEqual([v2.version, v2.cooling_seconds], [2, 86400]);
    assert.equal(await waits(v2), 86400);
    await rejectsWith(settleTo(w, v2.destination_id), 'VR423', /version 2 is cooling until/);

    // Provisioning names the period when it creates a book: 1 second to 30 days.
    const prov = await provisioner();
    const s = uid();
    const merchant = await prov.call<string>('prov_create_party', ['MERCHANT', `Merchant ${s}`, null]);
    await prov.call('prov_grant_party_role', [merchant, 'MERCHANT', 'FIAT:GHS', 'GH', `merchant-agreement-${s}`, null, null]);
    const tenant = await prov.call<string>('prov_create_tenant', ['MERCHANT', `merchant-${s}`, merchant]);
    const perimeter = await prov.call<string>('prov_create_perimeter',
      [tenant, w.processorParty, `wallet-${s}`, 'FIAT:GHS', 'ENFORCEABLE_CLAIM', `funds-answer-${s}`]);
    const book = (seconds: number | null) =>
      prov.call<string>('prov_create_servicing_book', [tenant, w.recordingEntity, perimeter, seconds]);
    for (const seconds of [null, 0, -1, 2592001]) {
      await rejectsWith(book(seconds), 'VR422', /cooling period of a settlement destination change must be 1 second to 30 days/);
    }
    assert.equal(await coolingOf(await book(2592000)), 2592000);

    // Nothing changes it later: the book's guard refuses even the superuser.
    await rejectsWith(admin.query('UPDATE vr.book SET destination_cooling_seconds = 1 WHERE book_id = $1', [w.book]),
      'VR500', /immutable columns/);
    // The table refuses an approved replacement that waits no cooling, whoever writes it.
    const p3 = await proposeDestination(f.makerA, w.book);
    await rejectsWith(admin.query(
      `INSERT INTO vr.settlement_destination (tenant_id, book_id, version, status, merchant_party_id, asset_id,
                                             destination_digest, country, ownership_evidence_ref, proposal_id,
                                             recorded_by_login, recorded_by_person_id, cooling_seconds)
       VALUES ($1, $2, 3, 'APPROVED', $3, $4, $5, 'GH', 'a forged approval', $6, 'forger', $7, 0)`,
      [w.tenant, w.book, w.merchantParty, w.asset, sha(`forged-${uid()}`), p3.proposal_id, f.personB]),
      '23514', /settlement_destination_cools/);
  });
});
