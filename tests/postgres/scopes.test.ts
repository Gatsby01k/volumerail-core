// API key scopes (0022): an api login holds read, collection and payout scopes as provisioning named them
// when it bound the login, and the payout scope only if named. Each merchant command needs its scope; a
// login without read reads none of its tenant's rows, while its commands read what they need. Scopes are
// only narrowed, at once, on the record, and a narrowing and the login's commands wait for each other.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, apiKey, assertBookIntegrity, beneficiary, collect, createLogin, dispatch, executed, loginId, merchantWorld,
  payout, person, prefund, provisioner, rejectsWith, row, scalar, SERVICE_SCOPES, sha, uid, waitsForLock,
  type MerchantWorld,
} from './harness.ts';

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** The login's scopes as its binding holds them. */
const scopesOf = (k: Kernel) => scalar<string[]>('SELECT scopes FROM vr.login_binding WHERE login_name = $1', [k.login]);
/** The record of the login's scopes, oldest first. */
const recordOf = async (k: Kernel) => (await admin.query<{ change: string; scopes: string[]; changed_by: string }>(
  `SELECT change, scopes, changed_by::text FROM vr.login_scope_change WHERE login_name = $1 ORDER BY change_id`,
  [k.login])).rows;
const refund = (k: Kernel, collectionId: string, amount: string) =>
  k.call<{ order_id: string; instruction_id: string }>('accept_refund',
    [`idem-${uid()}`, `refund-${uid()}`, collectionId, amount, '0']);
const register = (k: Kernel) =>
  k.call<{ beneficiary_version_id: string }>('register_beneficiary', ['MTN_MOMO_GH', sha(`dest-${uid()}`)]);
interface Scopes { login: string; login_id: string; scopes: string[] | null }
const narrow = async (login: string, scopes: unknown) =>
  (await provisioner()).call<Scopes & { previous_scopes?: string[]; replayed: boolean }>(
    'prov_narrow_login_scopes', [login, scopes]);
const orders = (w: MerchantWorld) => scalar<number>('SELECT count(*)::int FROM vr.payment_order WHERE tenant_id = $1', [w.tenant]);
/** How many rows of `table` the login reads directly, through one column it may read. */
async function rowsSeen(k: Kernel, table: string, column: string): Promise<number> {
  const r = await k.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM (SELECT ${ident(column)} FROM vr.${ident(table)}) AS x`);
  return r.rows[0]!.n;
}

describe('api key scopes', () => {
  test('payout scope disabled by default: a login bound without naming scopes may only read, and every write of a '
     + 'merchant needs its own scope', async () => {
    const w = await merchantWorld({ payoutReview: 'default' });
    await prefund(w, '10000');
    const ben = await beneficiary(w);
    const p = await payout(w, { amount: '100', beneficiary: ben });
    const c = await collect(w, '500');
    const digest = await scalar<string>('SELECT payload_digest FROM vr.execution_instruction WHERE instruction_id = $1',
                                        [p.instruction_id]);

    // A person's login, bound without naming scopes, reads: it may read alone.
    const reader = await apiKey(w.tenant, null, await person('merchant-reader'));
    assert.deepEqual(await scopesOf(reader), ['read']);
    assert.deepEqual((await reader.pool.query('SELECT order_id FROM vr.payment_order')).rows, [{ order_id: p.order_id }]);
    assert.equal((await reader.call<{ book_id: string }>('payout_headroom', [w.book])).book_id, w.book);

    // Every write of a merchant is refused for want of its scope, before it does anything.
    const versions = await scalar<number>('SELECT count(*)::int FROM vr.beneficiary_version WHERE tenant_id = $1', [w.tenant]);
    await rejectsWith(register(reader), 'VR403', /scopes do not include payout/);
    await rejectsWith(payout(w, { amount: '100', beneficiary: ben, kernel: reader }), 'VR403', /scopes do not include payout/);
    await rejectsWith(reader.call('approve_payout', [p.instruction_id, digest]), 'VR403', /scopes do not include checker/);
    await rejectsWith(reader.call('cancel_order', [p.order_id]), 'VR403', /scopes do not include payout/);
    await rejectsWith(refund(reader, c.collectionId, '100'), 'VR403', /scopes do not include collection/);
    assert.equal(await scalar<number>('SELECT count(*)::int FROM vr.beneficiary_version WHERE tenant_id = $1', [w.tenant]),
                 versions);
    assert.equal(await orders(w), 1);
    assert.deepEqual(await row('SELECT approved_at FROM vr.payout_review WHERE instruction_id = $1', [p.instruction_id]),
                     { approved_at: null });
    assert.equal(await scalar<string>('SELECT refund_allocated::text FROM vr.collection WHERE collection_id = $1',
                                      [c.collectionId]), '0');

    // The record says it was bound to read, and by whom.
    const prov = await provisioner();
    assert.deepEqual(await recordOf(reader), [{ change: 'bound', scopes: ['read'], changed_by: prov.login }]);
  });

  test('payout API key compromise with a narrow key: a stolen collection key refunds only to the original payers, '
     + 'cannot pay out, reach another tenant or raise a limit, and is revoked at once', async () => {
    const w = await merchantWorld();
    const other = await merchantWorld();
    await prefund(w, '10000');
    const c = await collect(w, '500');
    const theirs = await collect(other, '500');
    const ben = await beneficiary(w);
    const queued = await payout(w, { amount: '100', beneficiary: ben });
    const key = await apiKey(w.tenant, ['collection']);

    // It refunds a collection to its original payer, and cancels its own refund before dispatch.
    const r = await refund(key, c.collectionId, '100');
    assert.equal(await scalar<string>('SELECT beneficiary_digest FROM vr.execution_instruction WHERE instruction_id = $1',
                                      [r.instruction_id]), c.payerRef);
    assert.equal((await key.call<{ state: string }>('cancel_order', [r.order_id])).state, 'CANCELLED');

    // It cannot pay out: no beneficiary, no payout, no approval, no cancelling the merchant's payouts.
    await rejectsWith(register(key), 'VR403', /scopes do not include payout/);
    await rejectsWith(payout(w, { amount: '100', beneficiary: ben, kernel: key }), 'VR403', /scopes do not include payout/);
    await rejectsWith(key.call('cancel_order', [queued.order_id]), 'VR403', /scopes do not include payout/);
    assert.equal(await scalar<string>('SELECT state FROM vr.payment_order WHERE order_id = $1', [queued.order_id]), 'RESERVED');

    // Nor reach another tenant, nor raise a limit: no book of its own to change, and no command for it.
    await rejectsWith(refund(key, theirs.collectionId, '100'), 'VR403', /original payment is not in the caller's scope/);
    await rejectsWith(key.pool.query('SELECT vr_api.propose_payout_limits($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)',
      [w.book, '1', '1', '1', 1, 3600, '1', 1, 1, 1, 'more', `risk-${uid()}`, 600]), '42501');

    // Without read, it reads none of its tenant's rows: what it did, it learned from the results.
    assert.equal((await key.pool.query('SELECT order_id FROM vr.payment_order')).rowCount, 0);

    // Pause and revoke: provisioning narrows it to no scopes, and it can do nothing more.
    assert.deepEqual(await narrow(key.login, []), { login: key.login, login_id: await loginId(key), scopes: [],
                                                    previous_scopes: ['collection'], replayed: false });
    await rejectsWith(refund(key, c.collectionId, '100'), 'VR403', /scopes do not include collection/);
    assert.equal(await scalar<string>('SELECT refund_allocated::text FROM vr.collection WHERE collection_id = $1',
                                      [c.collectionId]), '0');
    await assertBookIntegrity(w.book);
  });

  test('without the read scope a login reads none of its tenant\'s rows, yet its commands read what they need',
       async () => {
    const w = await merchantWorld();
    await prefund(w, '10000');
    const payer = await apiKey(w.tenant, ['payout']);

    // A payout login without read registers a beneficiary and pays out: its commands read the book, the
    // beneficiary and the balances as the kernel's owner, and its journals balance at COMMIT.
    const ben = await register(payer);
    const p = await payout(w, { amount: '100', beneficiary: ben.beneficiary_version_id, kernel: payer });
    await dispatch(w, p.instruction_id);
    await executed(w, p.provider_execution_id, '100');
    await assertBookIntegrity(w.book);
    await rejectsWith(payer.call('payout_headroom', [w.book]), 'VR403', /scopes do not include read/);

    // Every table with row-level security that an api login may read: the payout login sees no row of
    // any, while the merchant's full key sees the same tenant's rows.
    const tables = (await admin.query<{ t: string; col: string }>(`
      SELECT c.relname::text AS t,
             (SELECT a.attname::text FROM pg_attribute a
               WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                 AND has_column_privilege('vr_rt_api', c.oid, a.attnum, 'SELECT') ORDER BY a.attnum LIMIT 1) AS col
        FROM pg_class c
       WHERE c.relnamespace = 'vr'::regnamespace AND c.relkind = 'r' AND c.relrowsecurity
         AND has_any_column_privilege('vr_rt_api', c.oid, 'SELECT')
       ORDER BY 1`)).rows;
    assert.ok(tables.length >= 30, 'the tables a merchant reads');
    const full: string[] = [];
    for (const { t, col } of tables) {
      assert.equal(await rowsSeen(payer, t, col), 0, `a login without read sees no row of ${t}`);
      if (await rowsSeen(w.api, t, col) > 0) full.push(t);
    }
    for (const t of ['account', 'account_balance', 'beneficiary_version', 'book', 'entry', 'execution_instruction',
                     'outbox', 'payment_order', 'reservation', 'tenant']) {
      assert.ok(full.includes(t), `the full key reads ${t}`);
    }

    // Reference data is the same for every tenant: it stays readable.
    assert.ok((await payer.pool.query('SELECT asset_id FROM vr.asset')).rowCount! > 0);
  });

  test('scopes are named at binding and only narrowed afterwards, by provisioning, on the record; the binding '
     + 'refuses any other change', async () => {
    const w = await merchantWorld();
    const other = await merchantWorld();
    const prov = await provisioner();
    const bind = async (scopes: unknown, purpose: 'api' | 'gateway' = 'api') => {
      const l = await createLogin(purpose);
      return prov.call<Scopes>('prov_bind_login', [l.name, w.tenant, purpose, null, scopes]);
    };

    // Binding names known scopes, at least one, and only for an api login.
    await rejectsWith(bind(['read', 'admin']), 'VR422', /read, collection, payout and checker/);
    await rejectsWith(bind(['read', null]), 'VR422', /read, collection, payout and checker/);
    await rejectsWith(bind([]), 'VR422', /at least one scope/);
    await rejectsWith(bind(['read'], 'gateway'), 'VR422', /only an api login has scopes/);
    const k = await apiKey(w.tenant, ['read', 'payout', 'read', 'collection']);
    assert.deepEqual(await scopesOf(k), SERVICE_SCOPES);

    // Provisioning learns the id that stands for the login elsewhere (0033), each login's its own.
    const [one, two] = [await bind(['read', 'payout']), await bind(null, 'gateway')];
    assert.deepEqual([one.scopes, two.scopes], [['payout', 'read'], null]);
    assert.notEqual(one.login_id, two.login_id);
    assert.deepEqual(await narrow(one.login, ['payout', 'read']), { ...one, replayed: true });

    // Narrowing takes effect at once; a repeat returns it; widening or swapping is refused.
    const id = await loginId(k);
    assert.deepEqual(await narrow(k.login, ['read', 'collection']),
                     { login: k.login, login_id: id, scopes: ['collection', 'read'], previous_scopes: SERVICE_SCOPES,
                       replayed: false });
    await rejectsWith(register(k), 'VR403', /scopes do not include payout/);
    assert.deepEqual(await narrow(k.login, ['collection', 'read']),
                     { login: k.login, login_id: id, scopes: ['collection', 'read'], replayed: true });
    await rejectsWith(narrow(k.login, SERVICE_SCOPES), 'VR412', /only be narrowed; a wider key is a new login/);
    await rejectsWith(narrow(k.login, ['payout']), 'VR412', /only be narrowed/);
    await rejectsWith(narrow(k.login, ['read', 'admin']), 'VR422', /read, collection, payout and checker/);
    await rejectsWith(narrow(`t_missing_${uid()}`, ['read']), 'VR422', /is not bound/);
    await rejectsWith(narrow(w.gateway.login, []), 'VR422', /only an api login has scopes/);
    await rejectsWith(w.api.pool.query('SELECT vr_api.prov_narrow_login_scopes($1, $2)', [k.login, []]), '42501');
    assert.deepEqual(await scopesOf(k), ['collection', 'read']);

    // Narrowed to none, it can do nothing: no command, no row.
    await narrow(k.login, []);
    await rejectsWith(k.call('payout_headroom', [w.book]), 'VR403', /scopes do not include read/);
    assert.equal((await k.pool.query('SELECT book_id FROM vr.book')).rowCount, 0);

    // The binding refuses any other change, whoever writes it: here the superuser.
    await rejectsWith(admin.query('UPDATE vr.login_binding SET scopes = $2 WHERE login_name = $1', [k.login, ['read']]),
      'VR412', /only be narrowed/);
    await rejectsWith(admin.query('UPDATE vr.login_binding SET scopes = $2 WHERE login_name = $1', [w.gateway.login, ['read']]),
      'VR412', /only be narrowed/);
    await rejectsWith(admin.query('UPDATE vr.login_binding SET tenant_id = $2 WHERE login_name = $1', [k.login, other.tenant]),
      'VR500', /immutable columns/);
    await rejectsWith(admin.query('UPDATE vr.login_binding SET login_id = gen_random_uuid() WHERE login_name = $1', [k.login]),
      'VR500', /immutable columns/);
    await rejectsWith(admin.query('DELETE FROM vr.login_binding WHERE login_name = $1', [k.login]), 'VR500');

    // The record: as bound, then each narrowing, by the provisioning login. It cannot change, and no
    // runtime login reads it.
    assert.deepEqual(await recordOf(k), [
      { change: 'bound', scopes: SERVICE_SCOPES, changed_by: prov.login },
      { change: 'narrowed', scopes: ['collection', 'read'], changed_by: prov.login },
      { change: 'narrowed', scopes: [], changed_by: prov.login },
    ]);
    await rejectsWith(admin.query(`UPDATE vr.login_scope_change SET scopes = '{read}' WHERE login_name = $1`, [k.login]),
      'VR500');
    await rejectsWith(admin.query('DELETE FROM vr.login_scope_change WHERE login_name = $1', [k.login]), 'VR500');
    for (const reader of [w.api, w.gateway, w.evidence, w.recon, w.ops]) {
      await rejectsWith(reader.pool.query('SELECT scopes FROM vr.login_scope_change'), '42501');
      await rejectsWith(reader.pool.query('SELECT scopes FROM vr.login_binding'), '42501');
    }
  });

  test('a narrowing waits for the login\'s commands in flight, and a command arriving during a narrowing reads the '
     + 'scopes it left', async () => {
    const w = await merchantWorld();
    await prefund(w, '10000');
    const prov = await provisioner();
    const ben = await beneficiary(w);

    // A payout of the login is still open when provisioning narrows it: the narrowing waits for the payout.
    const k = await apiKey(w.tenant, SERVICE_SCOPES);
    const held = await k.pool.connect();
    let narrowing: ReturnType<typeof narrow> | undefined;
    try {
      await held.query('BEGIN');
      await held.query('SELECT vr_api.accept_payout($1, $2, $3, $4, $5, $6, $7)',
        [`idem-${uid()}`, `ref-${uid()}`, w.book, '100', '0', ben, 900]);
      narrowing = narrow(k.login, ['read']);
      await waitsForLock(prov);
      await held.query('COMMIT');
    } finally {
      await held.query('ROLLBACK').catch(() => undefined);
      held.release();
    }
    assert.equal((await narrowing!).replayed, false);
    assert.equal(await orders(w), 1);
    await rejectsWith(payout(w, { amount: '100', beneficiary: ben, kernel: k }), 'VR403', /scopes do not include payout/);

    // A narrowing is still open when a payout arrives: the payout waits for it, then reads the scopes left.
    // Under REPEATABLE READ its first attempt fails with a serialization failure, and the retry reads them.
    for (const [isolation, tries] of [['READ COMMITTED', 1], ['REPEATABLE READ', 2]] as const) {
      let attempts = 0;
      const k2 = await apiKey(w.tenant, SERVICE_SCOPES, null, {
        isolation, beforeCommand: async (_client, _command, attempt) => { attempts = attempt; },
      });
      const open = await prov.pool.connect();
      try {
        await open.query('BEGIN');
        await open.query('SELECT vr_api.prov_narrow_login_scopes($1, $2)', [k2.login, ['read']]);
        const next = payout(w, { amount: '100', beneficiary: ben, kernel: k2 });
        next.catch(() => undefined);
        await waitsForLock(k2);
        await open.query('COMMIT');
        await rejectsWith(next, 'VR403', /scopes do not include payout/);
        assert.equal(attempts, tries, `${isolation}: attempts`);
      } finally {
        await open.query('ROLLBACK').catch(() => undefined);
        open.release();
      }
    }
    assert.equal(await orders(w), 1);
    await assertBookIntegrity(w.book);
  });
});
