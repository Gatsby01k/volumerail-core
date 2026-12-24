// Target party and account registry (ADR11, migration 0009). Covers:
// - party roles as explicit, versioned, append-only records;
// - execution authority that needs the merchant's and the fund holder's roles in force;
// - the fence on role changes;
// - the role versions recorded on each instruction;
// - account visibility for merchant-facing logins.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, assertBookIntegrity, beneficiary, bound, commitSettlement, executed, lines, merchantWorld, payout, prefund,
  provisioner, rejectsWith, row, scalar, sleep, uid, waitsForLock, type Accepted,
} from './harness.ts';

interface Role {
  party_role_id: string;
  version: number;
  status: 'GRANTED' | 'REVOKED';
  contract_ref: string | null;
  valid_from: string;
  valid_until: string | null;
  changed: boolean;
}

/** The version in force at a database time (an interval from now), or null. */
const inForce = async (party: string, role: string, asset: string, offset = '0 seconds'): Promise<number | null> =>
  scalar<number | null>(
    `SELECT (vr.role_in_force($1, $2, $3, clock_timestamp() + $4::interval)).version`, [party, role, asset, offset]);

/** A database time, so clocks of client and server never mix. */
const dbTime = async (offset: string): Promise<string> =>
  scalar<string>(`SELECT (clock_timestamp() + $1::interval)::text`, [offset]);

describe('registry', () => {
  test('party roles are explicit versions: never retroactive, append-only, a later version overrides', async () => {
    const prov = await provisioner();
    const s = uid();
    const processor = await prov.call<string>('prov_create_party', ['PROCESSOR', `Processor ${s}`, null]);
    const merchant = await prov.call<string>('prov_create_party', ['MERCHANT', `Merchant ${s}`, null]);
    const grant = (party: string, role: string, contract: string, from: string | null = null, until: string | null = null,
                   asset = 'FIAT:GHS', jurisdiction = 'GH') =>
      prov.call<Role>('prov_grant_party_role', [party, role, asset, jurisdiction, contract, from, until]);

    const v1 = await grant(processor, 'FUND_HOLDER', `agreement-${s}-1`);
    assert.deepEqual([v1.version, v1.status, v1.changed], [1, 'GRANTED', true]);
    const v2 = await grant(processor, 'FUND_HOLDER', `agreement-${s}-2`);
    assert.equal(v2.version, 2);
    assert.equal(await inForce(processor, 'FUND_HOLDER', 'FIAT:GHS'), 2);

    // A version scheduled for later takes effect only then.
    const v3 = await grant(processor, 'FUND_HOLDER', `agreement-${s}-3`, await dbTime('1 hour'));
    assert.equal(v3.version, 3);
    assert.equal(await inForce(processor, 'FUND_HOLDER', 'FIAT:GHS'), 2);
    assert.equal(await inForce(processor, 'FUND_HOLDER', 'FIAT:GHS', '2 hours'), 3);

    // Never retroactive: what was in force in the past cannot change.
    await rejectsWith(grant(processor, 'FUND_HOLDER', `agreement-${s}-x`, await dbTime('-1 minute')), 'VR422', /past/);
    await rejectsWith(grant(processor, 'FUND_HOLDER', `agreement-${s}-x`, null, await dbTime('-1 minute')), 'VR422',
      /valid for some time/);

    // A revocation takes effect now and overrides the scheduled version as well.
    const v4 = await prov.call<Role>('prov_revoke_party_role', [processor, 'FUND_HOLDER', 'FIAT:GHS', 'licence suspended']);
    assert.deepEqual([v4.version, v4.status, v4.changed], [4, 'REVOKED', true]);
    assert.equal(await inForce(processor, 'FUND_HOLDER', 'FIAT:GHS'), null);
    assert.equal(await inForce(processor, 'FUND_HOLDER', 'FIAT:GHS', '2 hours'), null);
    const again = await prov.call<Role>('prov_revoke_party_role', [processor, 'FUND_HOLDER', 'FIAT:GHS', 'again']);
    assert.deepEqual([again.version, again.changed], [4, false]);

    // Roles are per asset and per kind of party.
    assert.equal(await inForce(processor, 'FUND_HOLDER', 'FIAT:PEN'), null);
    await rejectsWith(grant(merchant, 'FUND_HOLDER', `agreement-${s}-m`), 'VR422', /MERCHANT party cannot hold the FUND_HOLDER/);
    await rejectsWith(grant(processor, 'MERCHANT', `agreement-${s}-p`), 'VR422', /PROCESSOR party cannot hold the MERCHANT/);
    await rejectsWith(grant(processor, 'AUDITOR', `agreement-${s}-a`), 'VR422', /MERCHANT or FUND_HOLDER/);
    await rejectsWith(grant(processor, 'FUND_HOLDER', `agreement-${s}-j`, null, null, 'FIAT:GHS', 'Ghana'), 'VR422', /jurisdiction/);
    await rejectsWith(prov.call('prov_revoke_party_role', [merchant, 'MERCHANT', 'FIAT:GHS', 'never held']), 'VR422', /never held/);

    // Append-only, also for a superuser short of disabling triggers.
    for (const sql of [
      `UPDATE vr.party_role SET contract_ref = 'rewritten' WHERE party_id = '${processor}'`,
      `DELETE FROM vr.party_role WHERE party_id = '${processor}'`,
      'TRUNCATE vr.party_role CASCADE',
    ]) {
      await rejectsWith(admin.query(sql), 'VR500');
    }
    const history = await admin.query<{ version: number; status: string; recorded_by: string }>(
      'SELECT version, status, recorded_by FROM vr.party_role WHERE party_id = $1 ORDER BY version', [processor]);
    assert.deepEqual(history.rows.map((r) => `${r.version}:${r.status}`), ['1:GRANTED', '2:GRANTED', '3:GRANTED', '4:REVOKED']);
    // Each names the provisioning login that recorded it (0034).
    assert.ok(history.rows.every((r) => r.recorded_by === prov.login));
  });

  test('provisioning a perimeter or a servicing book needs the parties\' roles in force', async () => {
    const prov = await provisioner();
    const s = uid();
    const merchant = await prov.call<string>('prov_create_party', ['MERCHANT', `Merchant ${s}`, null]);
    const processor = await prov.call<string>('prov_create_party', ['PROCESSOR', `Processor ${s}`, null]);
    const entity = await prov.call<string>('prov_create_legal_entity', [`VolumeRail Test ${s}`, 'GH']);
    const tenant = await prov.call<string>('prov_create_tenant', ['MERCHANT', `merchant-${s}`, merchant]);
    const perimeterArgs = [tenant, processor, `wallet-${s}`, 'FIAT:GHS', 'ENFORCEABLE_CLAIM', `funds-answer-${s}`];

    await rejectsWith(prov.call('prov_create_perimeter', perimeterArgs), 'VR422',
      /no FUND_HOLDER role in force for FIAT:GHS/);
    await prov.call('prov_grant_party_role', [processor, 'FUND_HOLDER', 'FIAT:PEN', 'PE', `pa-${s}`, null, null]);
    await rejectsWith(prov.call('prov_create_perimeter', perimeterArgs), 'VR422',
      /no FUND_HOLDER role in force for FIAT:GHS/);
    await prov.call('prov_grant_party_role', [processor, 'FUND_HOLDER', 'FIAT:GHS', 'GH', `pa-${s}`, null, null]);
    const perimeter = await prov.call<string>('prov_create_perimeter', perimeterArgs);

    await rejectsWith(prov.call('prov_create_servicing_book', [tenant, entity, perimeter]), 'VR422',
      /no MERCHANT role in force for FIAT:GHS/);
    await prov.call('prov_grant_party_role', [merchant, 'MERCHANT', 'FIAT:GHS', 'GH', `msa-${s}`, null, null]);
    assert.ok(await prov.call<string>('prov_create_servicing_book', [tenant, entity, perimeter]));
  });

  test('execution needs the merchant\'s and the fund holder\'s roles in force; evidence and releases do not', async () => {
    const w = await merchantWorld();
    await prefund(w, '5000');
    const committed = await payout(w, { amount: '1000' });
    await w.gateway.call('commit_dispatch', [committed.instruction_id]);
    const held = await payout(w, { amount: '400' });
    const prov = await provisioner();

    const revoked = await prov.call<Role>('prov_revoke_party_role',
      [w.processorParty, 'FUND_HOLDER', w.asset, 'licence suspended by the regulator']);
    assert.deepEqual([revoked.version, revoked.status], [2, 'REVOKED']);
    await rejectsWith(w.gateway.call('commit_dispatch', [held.instruction_id]), 'VR423',
      /fund holder holds no FUND_HOLDER role in force for FIAT:GHS/);
    await rejectsWith(w.gateway.call('authorize_send', [committed.instruction_id]), 'VR423', /FUND_HOLDER/);
    await rejectsWith(commitSettlement(w, '10'), 'VR423', /FUND_HOLDER/);
    await rejectsWith(payout(w, { amount: '1' }), 'VR423', /FUND_HOLDER/);

    // Releases and evidence are not gated: they give funds back and record what happened.
    await w.api.call('cancel_order', [held.order_id]);
    const ex = await executed(w, committed.provider_execution_id, '1000');
    assert.equal(ex.outcome, 'EXECUTED', 'evidence for committed authority is still recognised');

    // A new version restores execution.
    await prov.call('prov_grant_party_role', [w.processorParty, 'FUND_HOLDER', w.asset, 'GH', `reinstated-${uid()}`, null, null]);
    assert.equal((await payout(w, { amount: '10' })).state, 'RESERVED');

    // The merchant's own role, for this asset.
    await prov.call('prov_revoke_party_role', [w.merchantParty, 'MERCHANT', w.asset, 'agreement terminated']);
    await rejectsWith(payout(w, { amount: '1' }), 'VR423', /merchant holds no MERCHANT role in force for FIAT:GHS/);
    await prov.call('prov_grant_party_role', [w.merchantParty, 'MERCHANT', 'FIAT:PEN', 'PE', `msa-pen-${uid()}`, null, null]);
    await rejectsWith(payout(w, { amount: '1' }), 'VR423', /MERCHANT/);
    await assertBookIntegrity(w.book);
  });

  test('a role runs out at the end of its validity', async () => {
    const w = await merchantWorld();
    await prefund(w, '100');
    const prov = await provisioner();
    const until = await dbTime('1.5 seconds');
    const v2 = await prov.call<Role>('prov_grant_party_role',
      [w.merchantParty, 'MERCHANT', w.asset, 'GH', `fixed-term-${uid()}`, null, until]);
    assert.equal(v2.version, 2);
    assert.equal((await payout(w, { amount: '10' })).state, 'RESERVED');
    while (await inForce(w.merchantParty, 'MERCHANT', w.asset) !== null) await sleep(100);
    await rejectsWith(payout(w, { amount: '10' }), 'VR423', /MERCHANT/);
  });

  test('a role change waits for commands in flight, and later commands see it', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const ben = await beneficiary(w);
    let reached!: () => void;
    let release!: () => void;
    const atCommit = new Promise<void>((r) => { reached = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const slow: Kernel = await bound('api', w.tenant, null, { beforeCommit: async () => { reached(); await gate; } });
    try {
      const accepting = slow.call<Accepted>('accept_payout', [`idem-${uid()}`, `ref-${uid()}`, w.book, '100', '0', ben, 900]);
      await atCommit; // the acceptance has passed the gate and has not committed yet

      const prov = await provisioner();
      let done = false;
      const revoking = prov.call<Role>('prov_revoke_party_role', [w.processorParty, 'FUND_HOLDER', w.asset, 'licence suspended'])
        .finally(() => { done = true; });
      await waitsForLock(prov);
      assert.equal(done, false, 'the revocation waits for the acceptance in flight');

      release();
      const accepted = await accepting;
      assert.equal(accepted.state, 'RESERVED');
      const revocation = await revoking;
      const created = await scalar<string>(
        'SELECT (created_at < $2::timestamptz)::text FROM vr.execution_instruction WHERE instruction_id = $1',
        [accepted.instruction_id, revocation.valid_from]);
      assert.equal(created, 'true', 'the acceptance happened before the revocation took effect');

      // From then on nothing can use the revoked role, also not the instruction accepted just before.
      await rejectsWith(w.gateway.call('commit_dispatch', [accepted.instruction_id]), 'VR423', /FUND_HOLDER/);
      await rejectsWith(payout(w, { amount: '1' }), 'VR423', /FUND_HOLDER/);
    } finally {
      release();
      await slow.close();
    }
  });

  test('an instruction records the role versions it was accepted under', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const first = await payout(w, { amount: '100' });
    const prov = await provisioner();
    const amended = await prov.call<Role>('prov_grant_party_role',
      [w.processorParty, 'FUND_HOLDER', w.asset, 'GH', `amended-${uid()}`, null, null]);
    const second = await payout(w, { amount: '100' });
    const versions = (id: string) => row<{ merchant: number; fund_holder: number }>(
      `SELECT m.version AS merchant, f.version AS fund_holder
         FROM vr.execution_instruction i
         JOIN vr.party_role m ON m.party_role_id = i.merchant_role_id
         JOIN vr.party_role f ON f.party_role_id = i.fund_holder_role_id
        WHERE i.instruction_id = $1`, [id]);
    assert.deepEqual(await versions(first.instruction_id), { merchant: 1, fund_holder: 1 });
    assert.deepEqual(await versions(second.instruction_id), { merchant: 1, fund_holder: 2 });
    await rejectsWith(admin.query('UPDATE vr.execution_instruction SET fund_holder_role_id = $2 WHERE instruction_id = $1',
      [first.instruction_id, amended.party_role_id]), 'VR500', /immutable/);
  });

  test('a merchant API login sees only accounts visible to its tenant and attributed to its merchant', async () => {
    const w = await merchantWorld();
    await prefund(w, '5000');
    // An execution for more than the instruction: X01 books the real debit in X900 (platform only).
    const p = await payout(w, { amount: '1000', feeCap: '10' });
    await w.gateway.call('commit_dispatch', [p.instruction_id]);
    const mismatch = await executed(w, p.provider_execution_id, '1200');
    assert.deepEqual(await lines(mismatch.journal_id as string), [['D', 'X900', '1200'], ['C', 'P100', '1200']]);

    const charts = async (k: Kernel) => (await k.pool.query<{ chart_code: string }>(
      'SELECT chart_code FROM vr.account WHERE book_id = $1 ORDER BY chart_code', [w.book])).rows.map((r) => r.chart_code);
    const count = async (k: Kernel, sql: string, params: unknown[]) =>
      Number((await k.pool.query<{ n: string }>(sql, params)).rows[0]!.n);

    const merchantView = await charts(w.api);
    const platformView = await charts(w.ops);
    assert.ok(platformView.includes('X900') && platformView.includes('X901'));
    assert.deepEqual(merchantView, platformView.filter((c) => !c.startsWith('X')), 'the merchant sees no platform-only account');
    const balances = 'SELECT count(*) AS n FROM vr.account_balance WHERE book_id = $1';
    assert.equal(await count(w.api, balances, [w.book]), merchantView.length);
    assert.equal(await count(w.recon, balances, [w.book]), platformView.length);
    // The merchant sees that the journal exists and its own side of it, not the platform's allocation.
    const entries = 'SELECT count(*) AS n FROM vr.entry WHERE journal_id = $1';
    assert.equal(await count(w.api, 'SELECT count(*) AS n FROM vr.journal WHERE journal_id = $1', [mismatch.journal_id]), 1);
    assert.equal(await count(w.api, entries, [mismatch.journal_id]), 1);
    assert.equal(await count(w.recon, entries, [mismatch.journal_id]), 2);

    // An account of the tenant attributed to another party stays hidden from the merchant.
    const prov = await provisioner();
    const other = await prov.call<string>('prov_create_party', ['MERCHANT', `Other ${uid()}`, null]);
    const account = await scalar<string>(
      `INSERT INTO vr.account (tenant_id, book_id, chart_code, account_role, subject_party_id, normal_side, floor_policy, visibility)
       SELECT tenant_id, book_id, chart_code, account_role, $2, normal_side, floor_policy, 'TENANT'
         FROM vr.account WHERE book_id = $1 AND chart_code = 'M200' RETURNING account_id`, [w.book, other]);
    await admin.query(`INSERT INTO vr.account_balance (account_id, tenant_id, book_id)
                       SELECT account_id, tenant_id, book_id FROM vr.account WHERE account_id = $1`, [account]);
    const byId = 'SELECT count(*) AS n FROM vr.account WHERE account_id = $1';
    assert.equal(await count(w.api, byId, [account]), 0);
    assert.equal(await count(w.ops, byId, [account]), 1);
    assert.equal(await count(w.api, 'SELECT count(*) AS n FROM vr.account_balance WHERE account_id = $1', [account]), 0);
  });
});
