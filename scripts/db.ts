// Disposable local PostgreSQL 18 for the kernel tests.
//
//   node scripts/db.ts up     fresh container (replaces any previous one), bootstrap, migrate
//   node scripts/db.ts down   remove the container
//
// The container listens only on 127.0.0.1, keeps its data directory in tmpfs (memory) and is
// removed by `down` / `verify`. Generated passwords live in .tmp/pg.json (git-ignored, mode 600).
// Nothing here can reach a provider or move money: it is a database for tests.

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { bootstrap } from '../db/bootstrap.ts';
import { migrate } from '../db/migrate.ts';

export const CONTAINER = 'volumerail-core-pg';
export const IMAGE = 'postgres:18-alpine';
export const HOST = '127.0.0.1';
export const PORT = 55432;
export const DATABASE = 'volumerail';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const STATE_FILE = resolve(ROOT, '.tmp/pg.json');

export interface DbState {
  host: string;
  port: number;
  database: string;
  superuser: string;
  superPassword: string;
  migratorPassword: string;
  image: string;
  serverVersion?: string;
}

export function readState(file = process.env.VR_PG_STATE ?? STATE_FILE): DbState {
  if (!existsSync(file)) {
    throw new Error(`No database state at ${file}. Run: npm run db:up`);
  }
  return JSON.parse(readFileSync(file, 'utf8')) as DbState;
}

function docker(args: string[], quiet = false): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', quiet ? 'ignore' : 'inherit'] }).trim();
}

export function containerExists(): boolean {
  try {
    return docker(['ps', '-a', '--filter', `name=^/${CONTAINER}$`, '--format', '{{.Names}}'], true) === CONTAINER;
  } catch {
    return false;
  }
}

export function down(): void {
  if (containerExists()) {
    docker(['rm', '-f', '-v', CONTAINER], true);
    console.log(`removed container ${CONTAINER}`);
  }
  rmSync(STATE_FILE, { force: true });
}

async function waitForServer(state: DbState, timeoutMs = 90_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    const client = new pg.Client({
      host: state.host, port: state.port, user: state.superuser, password: state.superPassword,
      database: 'postgres', connectionTimeoutMillis: 2_000,
    });
    try {
      await client.connect();
      const r = await client.query<{ v: string }>('SHOW server_version');
      await client.end();
      return r.rows[0]?.v ?? 'unknown';
    } catch (err) {
      last = err;
      await client.end().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  throw new Error(`PostgreSQL did not become ready: ${String(last)}`);
}

export async function up(): Promise<DbState> {
  down();
  const state: DbState = {
    host: HOST,
    port: PORT,
    database: DATABASE,
    superuser: 'postgres',
    superPassword: randomBytes(24).toString('hex'),
    migratorPassword: randomBytes(24).toString('hex'),
    image: IMAGE,
  };
  docker([
    'run', '-d', '--name', CONTAINER,
    '-p', `${HOST}:${PORT}:5432`,
    '--tmpfs', '/var/lib/postgresql:rw,size=1g',
    '--shm-size', '256m',
    '-e', `POSTGRES_PASSWORD=${state.superPassword}`,
    '-e', 'POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 --auth-local=scram-sha-256',
    IMAGE,
    '-c', 'max_connections=300',
    '-c', 'log_min_messages=warning',
    '-c', 'lock_timeout=0',
  ], true);
  state.serverVersion = await waitForServer(state);
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  chmodSync(STATE_FILE, 0o600);
  await bootstrap(state);
  const applied = await migrate({
    host: state.host, port: state.port, database: state.database, user: 'vr_migrator', password: state.migratorPassword,
  });
  console.log(`PostgreSQL ${state.serverVersion} on ${HOST}:${PORT} (tmpfs); applied ${applied.applied.length} migrations`);
  return state;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cmd = process.argv[2];
  if (cmd === 'up') {
    await up();
  } else if (cmd === 'down') {
    down();
  } else {
    console.error('usage: node scripts/db.ts up|down');
    process.exit(2);
  }
}
