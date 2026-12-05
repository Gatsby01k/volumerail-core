// Migrations: pinned checksums, idempotent re-runs, drift refusal before any change, serialised
// concurrent runs, and the security catalog invariants the last migration enforces.

import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { PURPOSES, purposeGroup } from '../../db/bootstrap.ts';
import { loadMigrations, migrate, MigrationDriftError, MIGRATIONS_DIR } from '../../db/migrate.ts';
import { admin, conn, state } from './harness.ts';

const migrator = { ...conn, user: 'vr_migrator', password: state.migratorPassword };
const ledger = async () => (await admin.query<{ version: string; name: string; checksum: string }>(
  'SELECT version, name, checksum FROM vr_meta.schema_migrations ORDER BY version')).rows;

function copyMigrations(edit?: (dir: string) => void): string {
  const dir = mkdtempSync(join(tmpdir(), 'vr-migrations-'));
  cpSync(MIGRATIONS_DIR, dir, { recursive: true });
  edit?.(dir);
  return dir;
}

describe('migrations', () => {
  test('every applied migration is recorded with the checksum of the file on disk', async () => {
    const files = loadMigrations();
    assert.deepEqual(await ledger(), files.map((f) => ({ version: f.version, name: f.name, checksum: f.checksum })));
  });

  test('re-running is a no-op, also when two migrators race for the advisory lock', async () => {
    const [a, b] = await Promise.all([migrate(migrator), migrate(migrator)]);
    assert.deepEqual([a.applied, b.applied], [[], []]);
    assert.equal(a.skipped.length, loadMigrations().length);
  });

  test('an edited or missing applied migration stops the run before any change', async () => {
    const before = await ledger();
    const edited = copyMigrations((dir) => {
      const f = join(dir, '0003_payments.sql');
      writeFileSync(f, readFileSync(f, 'utf8') + '\n-- harmless looking edit\n');
    });
    const missing = copyMigrations((dir) => rmSync(join(dir, '0007_security.sql')));
    try {
      await assert.rejects(migrate({ ...migrator, dir: edited }), MigrationDriftError);
      await assert.rejects(migrate({ ...migrator, dir: missing }), MigrationDriftError);
    } finally {
      rmSync(edited, { recursive: true, force: true });
      rmSync(missing, { recursive: true, force: true });
    }
    assert.deepEqual(await ledger(), before);
  });

  test('the migrator cannot act as the owner without SET ROLE and is not privileged', async () => {
    const r = await admin.query<{ rolsuper: boolean; rolbypassrls: boolean; rolinherit: boolean; rolcreaterole: boolean }>(
      `SELECT rolsuper, rolbypassrls, rolinherit, rolcreaterole FROM pg_roles WHERE rolname = 'vr_migrator'`);
    assert.deepEqual(r.rows[0], { rolsuper: false, rolbypassrls: false, rolinherit: false, rolcreaterole: false });
    const groups = await admin.query<{ rolname: string; rolcanlogin: boolean }>(
      `SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname = ANY($1) ORDER BY rolname`, [PURPOSES.map(purposeGroup)]);
    assert.equal(groups.rowCount, PURPOSES.length);
    assert.ok(groups.rows.every((g) => !g.rolcanlogin), 'purpose groups cannot log in');
  });

  test('catalog security invariants hold', async () => {
    const q = async (sql: string) => (await admin.query(sql)).rows;
    assert.deepEqual(await q(`
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'vr' AND c.relkind = 'r' AND c.relname <> 'login_binding'
         AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id')
         AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`), [], 'forced RLS on every tenant table');
    assert.deepEqual(await q(`
      SELECT p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname IN ('vr', 'vr_api') AND has_function_privilege('public', p.oid, 'EXECUTE')`), [], 'nothing executable by PUBLIC');
    assert.deepEqual(await q(`
      SELECT p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'vr_api' AND NOT (p.prosecdef AND 'search_path=pg_catalog, pg_temp' = ANY (p.proconfig))`), [],
      'every command is SECURITY DEFINER with a pinned search_path');
    assert.deepEqual(await q(`SELECT nspname FROM pg_namespace WHERE nspname = 'public'`), [], 'no public schema');
    assert.deepEqual(await q(`
      SELECT g.rolname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace CROSS JOIN pg_roles g
       WHERE n.nspname IN ('vr', 'vr_meta') AND c.relkind = 'r' AND g.rolname LIKE 'vr\\_rt\\_%'
         AND (has_table_privilege(g.oid, c.oid, 'INSERT') OR has_table_privilege(g.oid, c.oid, 'UPDATE')
              OR has_table_privilege(g.oid, c.oid, 'DELETE') OR has_table_privilege(g.oid, c.oid, 'TRUNCATE'))`), [],
      'no runtime group can write a table');
    const commands = await q(`
      SELECT p.proname::text AS proname, array_agg(g.rolname::text ORDER BY g.rolname) AS groups
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace CROSS JOIN pg_roles g
       WHERE n.nspname = 'vr_api' AND g.rolname LIKE 'vr\\_rt\\_%' AND has_function_privilege(g.oid, p.oid, 'EXECUTE')
       GROUP BY p.proname`);
    assert.ok(commands.length >= 36);
    const shared = commands.filter((c) => (c.groups as string[]).length !== 1);
    assert.deepEqual(shared, [], 'each command belongs to exactly one purpose');
  });
});
