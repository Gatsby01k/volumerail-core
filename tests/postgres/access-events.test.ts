// A change of a party role or of an api login is announced to the tenants it concerns (0034), after the foundation's
// "Event publication is in the same SQL transaction as its source fact" and the threat model's "change alerts". Covers:
// - who is told of a role change: the merchant's own tenants, or those with a perimeter at the fund holder in that asset;
// - what the events carry, and what they leave out: the contract reference, the reason and the login's name;
// - that a tenant or a perimeter created at the same time as a role change is not missed.
//
// What the announcements are for after a restore: tests/postgres/recovery.test.ts.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import type { Claimed } from '../../modules/notifications/worker.ts';
import {
  admin, apiKey, bound, loginId, merchantWorld, notificationChannel, person, provisioner, rejectsWith, SERVICE_SCOPES,
  stopsAtCommit, uid, waitsForLock, type MerchantWorld,
} from './harness.ts';

interface Role { party_role_id: string; version: number; status: string; valid_from: string; valid_until: string | null; changed: boolean }
interface Event { event_type: string; resource: { type: string; id: string }; payload: Record<string, unknown> }

const revoke = (k: Kernel, party: string, role: string, asset = 'FIAT:GHS', reason = 'the licence was suspended') =>
  k.call<Role>('prov_revoke_party_role', [party, role, asset, reason]);
const grant = (k: Kernel, party: string, role: string, asset = 'FIAT:GHS', from: string | null = null, until: string | null = null) =>
  k.call<Role>('prov_grant_party_role', [party, role, asset, asset.slice(5, 7), 'the agreement as amended', from, until]);
/** A perimeter of the world's tenant at a fund holder, next to the world's own. */
const perimeterAt = (k: Kernel, w: MerchantWorld, holder: string, asset = 'FIAT:GHS') => k.call<string>('prov_create_perimeter',
  [w.tenant, holder, `wallet-${uid()}`, asset, 'ENFORCEABLE_CLAIM', `funds-answer-${uid()}`]);

/** Who was told of a role version: one entry for each event about it in the whole outbox. A tenant without a name here
 *  shows by its ID. */
async function told(version: Role, names: Record<string, string>): Promise<string[]> {
  const events = await admin.query<{ tenant_id: string; event_type: string }>(
    'SELECT tenant_id, event_type FROM vr.outbox WHERE aggregate_id = $1', [version.party_role_id]);
  return events.rows.map((e) => `${names[e.tenant_id] ?? e.tenant_id}: ${e.event_type}`).sort();
}

/** What a tenant's worker claims and would send. */
const received = async (w: MerchantWorld): Promise<Event[]> =>
  (await w.recon.call<Claimed[]>('claim_notifications', [100, 60])).map((c) => JSON.parse(c.body) as Event);

describe('announced access changes', () => {
  test('a change of a party role is told once to each tenant it concerns and to no other, without its contract reference '
     + 'or reason', async () => {
    const [a, b, c] = [await merchantWorld(), await merchantWorld(), await merchantWorld()];
    const prov = await provisioner();
    // The merchant of a has a second tenant, without a book. Its processor also holds money of b, in two more accounts.
    const second = await prov.call<string>('prov_create_tenant', ['MERCHANT', `merchant-${uid()}`, a.merchantParty]);
    const names = { [a.tenant]: 'a', [second]: "a's second", [b.tenant]: 'b', [c.tenant]: 'c' };
    await perimeterAt(prov, b, a.processorParty);
    await perimeterAt(prov, b, a.processorParty);
    await notificationChannel(b.tenant, 'security', ['party_role.granted', 'party_role.revoked']);

    // Nobody has money there in soles yet, so the first version concerns nobody. Then c has.
    assert.deepEqual(await told(await grant(prov, a.processorParty, 'FUND_HOLDER', 'FIAT:PEN'), names), []);
    await perimeterAt(prov, c, a.processorParty, 'FIAT:PEN');
    const revoked = await revoke(prov, a.processorParty, 'FUND_HOLDER');
    assert.deepEqual(await told(revoked, names), ['a: party_role.revoked', 'b: party_role.revoked']);
    assert.deepEqual(await told(await grant(prov, a.processorParty, 'FUND_HOLDER', 'FIAT:PEN'), names),
      ['c: party_role.granted']);

    // A merchant's role concerns its own tenants, also the one without a book.
    assert.deepEqual(await told(await revoke(prov, a.merchantParty, 'MERCHANT'), names),
      ["a's second: party_role.revoked", 'a: party_role.revoked']);

    // Revoking a revoked role changes nothing, and a refused change is none.
    const again = await revoke(prov, a.processorParty, 'FUND_HOLDER', 'FIAT:GHS', 'still suspended');
    assert.deepEqual([again.party_role_id, again.changed], [revoked.party_role_id, false]);
    assert.equal((await told(again, names)).length, 2);
    await rejectsWith(grant(prov, a.processorParty, 'FUND_HOLDER', 'FIAT:GHS', null, '2020-01-01T00:00:00Z'), 'VR422',
      /valid for some time/);

    // A version for later names its start and its end.
    const [from, until] = [new Date(Date.now() + 3_600_000), new Date(Date.now() + 7_200_000)].map((d) => d.toISOString());
    const later = await grant(prov, a.processorParty, 'FUND_HOLDER', 'FIAT:GHS', from, until);
    assert.deepEqual(await told(later, names), ['a: party_role.granted', 'b: party_role.granted']);

    // What the receiver of b gets: neither the contract reference nor the reason, which are not the merchant's.
    const holder = { party_id: a.processorParty, role: 'FUND_HOLDER', asset_id: 'FIAT:GHS' };
    assert.deepEqual((await received(b)).map((e) => [e.event_type, e.resource, e.payload]), [
      ['party_role.revoked', { type: 'party_role', id: revoked.party_role_id },
        { ...holder, version: 2, status: 'REVOKED', jurisdiction: null,
          valid_from: new Date(revoked.valid_from).toISOString(), valid_until: null }],
      ['party_role.granted', { type: 'party_role', id: later.party_role_id },
        { ...holder, version: 3, status: 'GRANTED', jurisdiction: 'GH', valid_from: from, valid_until: until }],
    ]);
  });

  test('an api login bound to a tenant and each narrowing of its scopes is told to that tenant, by the login\'s id', async () => {
    const [w, other] = [await merchantWorld(), await merchantWorld()];
    const prov = await provisioner();
    await notificationChannel(w.tenant, 'security', ['api_login.bound', 'api_login.narrowed']);
    const narrow = (k: Kernel, scopes: string[]) => prov.call('prov_narrow_login_scopes', [k.login, scopes]);

    const key = await apiKey(w.tenant, ['payout', 'read']);
    await narrow(key, ['read']);
    // The same scopes again change nothing, and more of them are refused.
    await narrow(key, ['read']);
    await rejectsWith(narrow(key, ['payout', 'read']), 'VR412', /only be narrowed/);
    await narrow(key, []);
    // Staff and service logins have no scopes, and nothing narrows them: they are not announced.
    await bound('finance', w.tenant, await person());
    await bound('gateway', w.tenant);

    const id = await loginId(key);
    const resource = { type: 'api_login', id };
    const expected = [
      ['api_login.bound', resource, { login_id: id, scopes: ['payout', 'read'] }],
      ['api_login.narrowed', resource, { login_id: id, scopes: ['read'], previous_scopes: ['payout', 'read'] }],
      ['api_login.narrowed', resource, { login_id: id, scopes: [], previous_scopes: ['read'] }],
    ];
    assert.deepEqual((await received(w)).map((e) => [e.event_type, e.resource, e.payload]), expected);

    // A merchant's own login reads these events of its tenant, after the one of the login it was set up with, and none
    // of another tenant. None of them has a name in it.
    const read = async (k: Kernel) => (await k.pool.query<Event & { id: string }>(
      `SELECT event_type, aggregate_id AS id, payload FROM vr.outbox WHERE aggregate_type = 'api_login' ORDER BY outbox_id`)).rows
      .map((e) => [e.event_type, { type: 'api_login', id: e.id }, e.payload]);
    const setUp = async (o: MerchantWorld) => ['api_login.bound', { type: 'api_login', id: await loginId(o.api) },
      { login_id: await loginId(o.api), scopes: SERVICE_SCOPES }];
    assert.deepEqual(await read(w.api), [await setUp(w), ...expected]);
    assert.deepEqual(await read(other.api), [await setUp(other)]);
  });

  test('a tenant or a perimeter in creation and a role change at the same time cannot miss each other', async () => {
    const [w, x] = [await merchantWorld(), await merchantWorld()];
    const prov = await provisioner();
    const newTenant = (k: Kernel) => k.call<string>('prov_create_tenant', ['MERCHANT', `merchant-${uid()}`, w.merchantParty]);
    const newPerimeter = (k: Kernel) => perimeterAt(k, x, w.processorParty);
    /** Runs `second` while `first` is held back just before its commit, and says whether the second waited for it. */
    const during = async <A, B>(first: (k: Kernel) => Promise<A>, second: (k: Kernel) => Promise<B>) => {
      const held = await stopsAtCommit('provisioning', null);
      try {
        const running = first(held.k);
        await Promise.race([held.atCommit, running]);
        const other = second(prov);
        const waited = await Promise.race([waitsForLock(prov).then(() => true, () => false), other.then(() => false, () => false)]);
        held.release();
        return { first: await running, second: other, waited };
      } finally {
        held.release();
      }
    };

    const names: Record<string, string> = { [w.tenant]: 'w', [x.tenant]: 'x' };

    // The creation comes first: the change waits for it and tells the new tenant too.
    const ended = await during(newTenant, (k) => revoke(k, w.merchantParty, 'MERCHANT'));
    names[ended.first] = 'created before';
    assert.deepEqual([await told(await ended.second, names), ended.waited],
      [['created before: party_role.revoked', 'w: party_role.revoked'], true]);
    const suspended = await during(newPerimeter, (k) => revoke(k, w.processorParty, 'FUND_HOLDER'));
    assert.deepEqual([await told(await suspended.second, names), suspended.waited],
      [['w: party_role.revoked', 'x: party_role.revoked'], true]);

    // The change comes first: the creation waits for it. A tenant created then is not told of it, and a perimeter needs the
    // role in force, so it is refused.
    const renewed = await during((k) => grant(k, w.merchantParty, 'MERCHANT'), newTenant);
    names[await renewed.second] = 'created after';
    assert.deepEqual([await told(renewed.first, names), renewed.waited],
      [['created before: party_role.granted', 'w: party_role.granted'], true]);
    await grant(prov, w.processorParty, 'FUND_HOLDER');
    const refused = await during((k) => revoke(k, w.processorParty, 'FUND_HOLDER'), newPerimeter);
    await rejectsWith(refused.second, 'VR422', /no FUND_HOLDER role in force for FIAT:GHS/);
    assert.ok(refused.waited);
  });
});
