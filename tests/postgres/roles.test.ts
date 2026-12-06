// Security model: non-owner, non-BYPASSRLS runtime logins; one login = one tenant + one purpose;
// no direct DML; forced row-level security; pooled connections cannot change identity.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  admin, approveBatch, bound, collect, commitBatch, createLogin, kernelFor, merchantWorld, observe, payout,
  person, prefund, proposeBatch, provisioner, rejectsWith, row, settlementDestination, settlementFinance, uid,
  uuid,
} from './harness.ts';

describe('roles and tenant isolation', () => {
  test('runtime logins are ordinary: no superuser, no BYPASSRLS, not the owner; the owner cannot log in', async () => {
    const w = await merchantWorld();
    const roles = await admin.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean; rolcanlogin: boolean }>(
      `SELECT r.rolname, r.rolsuper, r.rolbypassrls, r.rolcanlogin FROM pg_roles r
        WHERE r.rolname IN (SELECT login_name FROM vr.login_binding WHERE tenant_id = $1)`, [w.tenant]);
    assert.equal(roles.rowCount, 5);
    for (const r of roles.rows) {
      assert.equal(r.rolsuper, false);
      assert.equal(r.rolbypassrls, false);
      assert.equal(r.rolcanlogin, true);
      const owner = await row<{ m: boolean }>(`SELECT pg_has_role($1, 'vr_owner', 'MEMBER') AS m`, [r.rolname]);
      assert.equal(owner.m, false);
    }
    const ownerRole = await row<{ rolcanlogin: boolean }>(`SELECT rolcanlogin FROM pg_roles WHERE rolname = 'vr_owner'`);
    assert.equal(ownerRole.rolcanlogin, false);
  });

  test('runtime logins cannot write any table directly', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    for (const k of [w.api, w.gateway, w.evidence, w.recon, w.ops]) {
      for (const sql of [
        `INSERT INTO vr.journal (tenant_id, book_id, journal_kind, recognition_key, payload_hash, occurred_at)
           VALUES ('${w.tenant}', '${w.book}', 'J01', 'forged', '${'0'.repeat(64)}', now())`,
        `UPDATE vr.account_balance SET balance = balance + 1000000`,
        `DELETE FROM vr.payment_order`,
        `UPDATE vr.tenant SET execution_state = 'ACTIVE'`,
        `INSERT INTO vr.login_binding (login_name, tenant_id, purpose) VALUES ('x', '${w.tenant}', 'api')`,
        `TRUNCATE vr.outbox`,
      ]) {
        await rejectsWith(k.pool.query(sql), '42501');
      }
    }
  });

  test('a login can call only its own purpose; kernel internals are not callable at all', async () => {
    const w = await merchantWorld();
    const p = await prefund(w, '1000');
    assert.ok(p);
    await rejectsWith(w.api.pool.query(`SELECT vr_api.commit_dispatch(gen_random_uuid())`), '42501');
    await rejectsWith(w.gateway.pool.query(`SELECT vr_api.accept_payout('k-12345678', 'r', gen_random_uuid(), '1', '0', gen_random_uuid())`), '42501');
    await rejectsWith(w.evidence.pool.query(`SELECT vr_api.recognize_prefund(gen_random_uuid())`), '42501');
    await rejectsWith(w.recon.pool.query(`SELECT vr_api.pause_tenant('reason')`), '42501');
    await rejectsWith(w.ops.pool.query(`SELECT vr_api.prov_advance_epoch()`), '42501');
    await rejectsWith(w.api.pool.query(`SELECT vr.post_journal($1, $2, 'J01', 'k-forged', ARRAY['P100','M200'], ARRAY['D','C'], ARRAY[1,1]::numeric[])`,
      [w.tenant, w.book]), '42501');
    await rejectsWith(w.recon.pool.query(`SELECT vr.freeze_book($1, 'x')`, [w.book]), '42501');
    await rejectsWith(w.api.pool.query(`SELECT vr.bind_login_checked('x', NULL, 'provisioning', NULL)`), '42501');
  });

  test('an unbound login, even inside a purpose group, is refused and sees nothing', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const l = await createLogin('api');
    const k = kernelFor(l);
    await rejectsWith(k.call('register_beneficiary', ['MTN_MOMO_GH', 'a'.repeat(64)]), 'VR401');
    const seen = await k.pool.query('SELECT count(*)::int AS n FROM vr.journal');
    assert.equal(seen.rows[0].n, 0);
    const provNoUsage = await provisioner();
    await rejectsWith(provNoUsage.pool.query('SELECT count(*) FROM vr.journal'), '42501');
  });

  test('forced row-level security: each tenant sees and touches only its own rows', async () => {
    const a = await merchantWorld();
    const b = await merchantWorld();
    await prefund(a, '1000');
    await prefund(b, '2000');
    const pa = await payout(a, { amount: '100' });
    const pb = await payout(b, { amount: '200' });
    const colB = await collect(b, '300');

    for (const [w, own, other] of [[a, pa, pb], [b, pb, pa]] as const) {
      for (const k of [w.api, w.gateway, w.evidence, w.recon, w.ops]) {
        const orders = await k.pool.query<{ order_id: string }>('SELECT order_id FROM vr.payment_order');
        assert.deepEqual(orders.rows.map((r) => r.order_id), [own.order_id]);
        const tenants = await k.pool.query<{ tenant_id: string }>('SELECT tenant_id FROM vr.tenant');
        assert.deepEqual(tenants.rows.map((r) => r.tenant_id), [w.tenant]);
        const foreign = await k.pool.query(
          `SELECT 1 FROM vr.journal WHERE tenant_id <> $1 UNION ALL SELECT 1 FROM vr.entry WHERE tenant_id <> $1
           UNION ALL SELECT 1 FROM vr.account_balance WHERE tenant_id <> $1 UNION ALL SELECT 1 FROM vr.outbox WHERE tenant_id <> $1
           UNION ALL SELECT 1 FROM vr.execution_instruction WHERE order_id = $2`, [w.tenant, other.order_id]);
        assert.equal(foreign.rowCount, 0);
      }
    }
    // Commands refuse objects of another tenant even when the id is known.
    await rejectsWith(a.api.call('cancel_order', [pb.order_id]), 'VR403');
    await rejectsWith(a.api.call('accept_payout', [`k-${uid()}`, `r-${uid()}`, b.book, '1', '0', uuid()]), 'VR403');
    await rejectsWith(a.gateway.call('commit_dispatch', [pb.instruction_id]), 'VR403');
    await rejectsWith(a.api.call('accept_refund', [`k-${uid()}`, `r-${uid()}`, colB.collectionId, '10', '0']), 'VR403');
    await rejectsWith(observe(a, { assertion: 'PREFUND_RECEIPT', amount: '5', movementRef: `m-${uid()}`, perimeter: b.perimeter }), 'VR403');
    const obsB = await observe(b, { assertion: 'PREFUND_RECEIPT', amount: '5', movementRef: `m-${uid()}` });
    await rejectsWith(a.recon.call('recognize_prefund', [obsB]), 'VR403');
    const fb = await settlementFinance(b);
    const batchB = await proposeBatch(fb.makerA, b.book, (await settlementDestination(b)).destination_id, ['1']);
    await approveBatch(fb.checkerB, batchB);
    await rejectsWith(commitBatch(a.ops, batchB.proposal_id, batchB.payload_digest), 'VR403');
  });

  test('pooled connections keep their login identity: settings and role switches cannot change the tenant', async () => {
    const a = await merchantWorld();
    const b = await merchantWorld();
    const pa = await prefund(a, '1000');
    await prefund(b, '1000');
    const client = await a.api.pool.connect(); // a pool serves exactly one login
    try {
      const visible = async () => (await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM vr.journal WHERE tenant_id <> $1', [a.tenant])).rows[0]!.n;
      await client.query(`SELECT set_config('vr.tenant_id', $1, false)`, [b.tenant]);
      await client.query(`SET application_name = 'tenant-${b.tenant}'`);
      assert.equal(await visible(), 0);
      await rejectsWith(client.query(`SET ROLE ${b.api.login}`), '42501');
      await rejectsWith(client.query('SET SESSION AUTHORIZATION postgres'), '42501');
      await rejectsWith(client.query('SET ROLE vr_owner'), '42501');
      await client.query('SET ROLE vr_rt_api'); // its own group: privileges only, identity unchanged
      assert.equal(await visible(), 0);
      const who = await client.query<{ s: string; c: string }>('SELECT session_user AS s, current_user AS c');
      assert.equal(who.rows[0]!.s, a.api.login);
      await client.query('RESET ALL');
      await client.query('DISCARD ALL');
      assert.equal(await visible(), 0);
      const own = await client.query('SELECT 1 FROM vr.journal WHERE journal_id = $1', [pa]);
      assert.equal(own.rowCount, 1);
    } finally {
      client.release();
    }
    // Interleaved use of two pools never crosses tenants.
    const checks = Array.from({ length: 60 }, (_, i) => {
      const w = i % 2 === 0 ? a : b;
      return w.api.pool.query<{ t: string }>('SELECT DISTINCT tenant_id AS t FROM vr.account_balance')
        .then((r) => assert.deepEqual(r.rows.map((x) => x.t), [w.tenant]));
    });
    await Promise.all(checks);
  });

  test('provisioning binds only ordinary logins with one purpose', async () => {
    const prov = await provisioner();
    const w = await merchantWorld();
    const financePerson = await person('finance');
    const bind = (login: string, purpose: string, personId: string | null = null, tenant: string | null = w.tenant) =>
      prov.call('prov_bind_login', [login, tenant, purpose, personId]);

    const bypass = await createLogin('api', 'BYPASSRLS');
    await rejectsWith(bind(bypass.name, 'api'), 'VR403', /BYPASSRLS/);
    const creator = await createLogin('api', 'CREATEDB');
    await rejectsWith(bind(creator.name, 'api'), 'VR403');
    const ownerish = await createLogin('api');
    await admin.query(`GRANT vr_owner TO ${ownerish.name}`);
    await rejectsWith(bind(ownerish.name, 'api'), 'VR403', /owner/);
    const twoHats = await createLogin('api');
    await admin.query(`GRANT vr_rt_gateway TO ${twoHats.name}`);
    await rejectsWith(bind(twoHats.name, 'api'), 'VR403', /exactly one purpose/);
    const wrongGroup = await createLogin('gateway');
    await rejectsWith(bind(wrongGroup.name, 'api'), 'VR403', /member of vr_rt_api/);
    const noLogin = `t_nologin_${uid()}`;
    await admin.query(`CREATE ROLE ${noLogin} NOLOGIN IN ROLE vr_rt_api`);
    await rejectsWith(bind(noLogin, 'api'), 'VR403');
    await rejectsWith(bind(`t_missing_${uid()}`, 'api'), 'VR422');
    const fin = await createLogin('finance');
    await rejectsWith(bind(fin.name, 'finance', null), 'VR422');
    const ok = await createLogin('finance');
    await bind(ok.name, 'finance', financePerson);
    await rejectsWith(bind(ok.name, 'finance', financePerson), 'VR409');
    const apiNoTenant = await createLogin('api');
    await rejectsWith(bind(apiNoTenant.name, 'api', null, null), 'VR422');

    // A non-provisioning login cannot provision.
    const ops = await bound('operations', w.tenant, financePerson);
    await rejectsWith(ops.pool.query(`SELECT vr_api.prov_create_person('x-${uid()}')`), '42501');
  });
});
