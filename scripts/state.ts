// Where `db:up` records the disposable server it started (git-ignored, mode 600). Kept apart from
// scripts/db.ts so that db/migrate.ts can read it without an import cycle: db.ts imports the
// migrator, and a top-level await inside a cycle never settles.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const STATE_FILE = resolve(ROOT, '.tmp/pg.json');

export type Engine = 'docker' | 'native';

export interface DbState {
  host: string;
  port: number;
  database: string;
  superuser: string;
  superPassword: string;
  migratorPassword: string;
  engine?: Engine; // absent in state written before the native engine existed: docker
  image?: string; // docker
  binDir?: string; // native
  ramDisk?: string; // native: the /dev/diskN that hdiutil created for this run
  ramVolume?: string; // native: the volume name given to it
  dataDir?: string; // native
  serverVersion?: string;
  compiles?: boolean; // the server compiles a query that it expects to cost much (pg_jit_available)
}

export function readState(file = process.env.VR_PG_STATE ?? STATE_FILE): DbState {
  if (!existsSync(file)) {
    throw new Error(`No database state at ${file}. Run: npm run db:up`);
  }
  return JSON.parse(readFileSync(file, 'utf8')) as DbState;
}
