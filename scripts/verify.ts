// Full local verification:
//   1. typecheck  2. unit tests  3. fresh PostgreSQL 18 (127.0.0.1, data in memory) + bootstrap
//   + migrations  4. PostgreSQL acceptance tests  5. unsafe variants (scripts/unsafe-variants.ts)
//   6. evidence in .tmp/evidence/  7. remove the database
//
//   node scripts/verify.ts            everything, database removed at the end (also on failure)
//   node scripts/verify.ts --reuse    run tests against the database started by `npm run db:up`
//   node scripts/verify.ts --keep     keep the fresh database afterwards (remove with `npm run db:down`)
//
// The engine is Docker unless VR_PG_BIN names local PostgreSQL 18 binaries (see scripts/db.ts).

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMigrations } from '../db/migrate.ts';
import { down, readState, serverRunning, up, type DbState } from './db.ts';
import { runUnsafeVariants } from './unsafe-variants.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EVIDENCE = resolve(ROOT, '.tmp/evidence');
const args = new Set(process.argv.slice(2));
const reuse = args.has('--reuse');
const keep = args.has('--keep') || reuse;

function step(name: string, cmd: string, argv: string[], env: NodeJS.ProcessEnv = process.env): number {
  console.log(`\n=== ${name} ===`);
  const started = Date.now();
  const r = spawnSync(cmd, argv, { cwd: ROOT, stdio: 'inherit', env });
  console.log(`=== ${name}: ${r.status === 0 ? 'ok' : `FAILED (exit ${r.status ?? r.signal})`} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  return r.status ?? 1;
}

function junitCounts(file: string): { tests: number; failures: number; skipped: number } {
  if (!existsSync(file)) return { tests: 0, failures: 0, skipped: 0 };
  const xml = readFileSync(file, 'utf8');
  // Leaf test cases only (suites are <testsuite>); node's junit reporter marks failures and skips inside them.
  const cases = xml.match(/<testcase\b/g)?.length ?? 0;
  const failures = xml.match(/<failure\b/g)?.length ?? 0;
  const skipped = xml.match(/<skipped\b/g)?.length ?? 0;
  return { tests: cases, failures, skipped };
}

mkdirSync(EVIDENCE, { recursive: true });
const results: Record<string, unknown> = {};
let failed = false;

failed ||= step('typecheck', resolve(ROOT, 'node_modules/.bin/tsc'), ['--noEmit', '-p', '.']) !== 0;
const unitJunit = resolve(EVIDENCE, 'unit.junit.xml');
failed ||= step('unit tests', process.execPath, ['--test', '--test-reporter=spec', '--test-reporter-destination=stdout',
  '--test-reporter=junit', `--test-reporter-destination=${unitJunit}`, 'tests/unit/**/*.test.ts']) !== 0;
results.unit = junitCounts(unitJunit);

let state: DbState | undefined;
try {
  if (reuse) {
    if (!serverRunning()) throw new Error('no running database: run `npm run db:up` first or drop --reuse');
    state = readState();
  } else {
    console.log('\n=== database: fresh server ===');
    state = await up();
  }
  const pgJunit = resolve(EVIDENCE, 'postgres.junit.xml');
  const started = Date.now();
  failed ||= step('postgres acceptance tests', process.execPath, ['--test', '--test-concurrency=1', '--test-timeout=180000',
    '--test-reporter=spec', '--test-reporter-destination=stdout', '--test-reporter=junit',
    `--test-reporter-destination=${pgJunit}`, 'tests/postgres/*.test.ts']) !== 0;
  results.postgres = { ...junitCounts(pgJunit), seconds: Math.round((Date.now() - started) / 1000) };

  if (failed) {
    results.unsafe = 'skipped: an earlier step failed';
  } else {
    console.log('\n=== unsafe variants ===');
    const startedUnsafe = Date.now();
    const unsafe = await runUnsafeVariants(state);
    writeFileSync(resolve(EVIDENCE, 'unsafe-variants.json'), JSON.stringify(unsafe, null, 2) + '\n');
    const seconds = Math.round((Date.now() - startedUnsafe) / 1000);
    results.unsafe = {
      variants: unsafe.variants.length,
      killed: unsafe.variants.filter((v) => v.outcome === 'killed').length,
      held: unsafe.variants.filter((v) => v.outcome === 'held').length,
      as_expected: unsafe.passed,
      seconds,
    };
    console.log(`=== unsafe variants: ${unsafe.passed ? 'ok' : 'FAILED'} in ${seconds}s`);
    failed ||= !unsafe.passed;
  }
} catch (err) {
  failed = true;
  console.error(err);
} finally {
  if (!keep) down();
}

const summary = {
  generated_at: new Date().toISOString(),
  result: failed ? 'FAILED' : 'PASSED',
  node: process.version,
  postgres: state
    ? {
        engine: state.engine ?? 'docker',
        source: state.engine === 'native' ? state.binDir : state.image,
        server_version: state.serverVersion,
        bound_to: `${state.host}:${state.port}`,
        data: state.engine === 'native' ? 'RAM disk' : 'tmpfs',
      }
    : null,
  database_removed: !keep,
  migrations: loadMigrations().map((m) => ({ version: m.version, name: m.name, sha256: m.checksum })),
  tests: results,
  note: 'Offline P0 kernel evidence. No provider, network rail or real money is involved.',
};
writeFileSync(resolve(EVIDENCE, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
console.log(`\n${JSON.stringify(summary.tests)}\nverification ${summary.result}; evidence in .tmp/evidence/`);
process.exit(failed ? 1 : 0);
