// Forward-only migrator. Connects as vr_migrator, serialises concurrent runs with an advisory lock,
// switches to vr_owner and applies each pending file in its own transaction together with its
// ledger row. Applied files are pinned by SHA-256: an edited, missing or reordered applied
// migration stops the run before anything changes (fix forward with a new file instead).

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

export const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), 'migrations');
const FILE = /^(\d{4})_([a-z0-9_]+)\.sql$/;
const LOCK_KEY = 0x76720001; // advisory lock id for "vr migrate"

export interface MigrationFile {
  version: string;
  name: string;
  checksum: string;
  sql: string;
}

export interface MigrateOptions {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  dir?: string;
}

export class MigrationDriftError extends Error {
  override name = 'MigrationDriftError';
}

export function loadMigrations(dir = MIGRATIONS_DIR): MigrationFile[] {
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  return files.map((f, i) => {
    const m = FILE.exec(f);
    if (!m) throw new MigrationDriftError(`unexpected migration file name ${f}`);
    const version = m[1]!;
    if (Number(version) !== i + 1) throw new MigrationDriftError(`migration ${f} breaks the 0001.. sequence`);
    const sql = readFileSync(join(dir, f), 'utf8');
    return { version, name: m[2]!, checksum: createHash('sha256').update(sql).digest('hex'), sql };
  });
}

export async function migrate(o: MigrateOptions): Promise<{ applied: string[]; skipped: string[] }> {
  const files = loadMigrations(o.dir);
  const client = new pg.Client({ host: o.host, port: o.port, database: o.database, user: o.user, password: o.password });
  await client.connect();
  const applied: string[] = [];
  const skipped: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query('SET ROLE vr_owner');
    await client.query(`
      CREATE SCHEMA IF NOT EXISTS vr_meta;
      CREATE TABLE IF NOT EXISTS vr_meta.schema_migrations (
        version    text PRIMARY KEY CHECK (version ~ '^[0-9]{4}$'),
        name       text NOT NULL,
        checksum   text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
        applied_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        applied_by name NOT NULL DEFAULT session_user
      );`);
    const done = await client.query<{ version: string; name: string; checksum: string }>(
      'SELECT version, name, checksum FROM vr_meta.schema_migrations ORDER BY version');

    // Drift check before any change.
    done.rows.forEach((row, i) => {
      const f = files[i];
      if (!f || f.version !== row.version) {
        throw new MigrationDriftError(`applied migration ${row.version}_${row.name} is missing or out of order on disk`);
      }
      if (f.checksum !== row.checksum || f.name !== row.name) {
        throw new MigrationDriftError(`applied migration ${row.version}_${row.name} was modified after it was applied`);
      }
    });

    for (const f of files) {
      if (done.rows.some((r) => r.version === f.version)) {
        skipped.push(`${f.version}_${f.name}`);
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(f.sql);
        await client.query('INSERT INTO vr_meta.schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
          [f.version, f.name, f.checksum]);
        await client.query('COMMIT');
        applied.push(`${f.version}_${f.name}`);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        const e = err as { message?: string; position?: string; where?: string };
        throw new Error(`migration ${f.version}_${f.name} failed: ${e.message ?? String(err)}`
          + (e.position ? ` (at ${locate(f.sql, Number(e.position))})` : '') + (e.where ? `\n  where: ${e.where}` : ''),
          { cause: err });
      }
    }
    await client.query('RESET ROLE');
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]);
  } finally {
    await client.end();
  }
  return { applied, skipped };
}

function locate(sql: string, position: number): string {
  const before = sql.slice(0, position - 1);
  const line = before.split('\n').length;
  const text = sql.split('\n')[line - 1]?.trim() ?? '';
  return `line ${line}: ${text.slice(0, 120)}`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { readState } = await import('../scripts/state.ts');
  const s = readState();
  const r = await migrate({ host: s.host, port: s.port, database: s.database, user: 'vr_migrator', password: s.migratorPassword });
  console.log(`applied: ${r.applied.join(', ') || 'none'}; already applied: ${r.skipped.length}`);
}
