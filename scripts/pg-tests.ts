// The PostgreSQL acceptance tests: each file against a copy of the migrated database of its own, several at a time. The
// copies share the server, but no data and no login, so no file meets what another one has left.
//
//   npm run test:pg                       against the server of `npm run db:up`
//   npm run test:pg -- processor inbox    only the files whose names begin like this
//   npm run verify                        runs all of them
//
// VR_UNSAFE_JOBS says how many run at a time, as for the unsafe variants; otherwise two or three do. A file has many more
// sessions than a variant, and four at a time want more than the server has. The database that is copied must have no
// connections meanwhile.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Redactor } from '../modules/redaction/redact.ts';
import { readState, type DbState } from './db.ts';
import { jobs, pooled, runNode, withCopy } from './unsafe-variants.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TESTS = 'tests/postgres';
const WORK = resolve(ROOT, '.tmp/pg-tests');

/** These write a long history, which needs much of the server's disk. So they come first and one after another. */
export const LARGE: readonly string[] = ['bounded-reads.test.ts', 'migrations.test.ts'];

export interface TestRun {
  passed: boolean;
  files: number;
  at_a_time: number;
  /** one report of all files, for the evidence */
  junit: string;
}

/** The test files whose names begin with one of `names`, or all of them. The longest first: they tend to take the most time. */
export function testFiles(names: readonly string[] = []): string[] {
  const all = readdirSync(resolve(ROOT, TESTS)).filter((f) => f.endsWith('.test.ts'));
  const unknown = names.filter((n) => !all.some((f) => f.startsWith(n)));
  if (unknown.length) throw new Error(`no test file begins with ${unknown.join(' or ')}`);
  const size = new Map(all.map((f) => [f, statSync(resolve(ROOT, TESTS, f)).size]));
  return all.filter((f) => names.length === 0 || names.some((n) => f.startsWith(n))).sort((a, b) => size.get(b)! - size.get(a)!);
}

const suites = (report: string): string | undefined => /<testsuites>\n([\s\S]*)<\/testsuites>\s*$/.exec(report)?.[1];

/** Several reports of the test runner as one. */
export const oneReport = (reports: readonly string[]): string =>
  `<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n${reports.map((r) => suites(r) ?? '').join('')}</testsuites>\n`;

const count = (output: string, label: string): number => Number(new RegExp(`^ℹ ${label} (\\d+)`, 'm').exec(output)?.[1] ?? 0);

/**
 * Whether a file has passed: its tests ran, none failed, and its report is whole. A runner that ended early has shown nothing,
 * and neither has a file without tests, which the runner reports as one test with the name of the file.
 */
export const hasPassed = (file: string, status: number | null, output: string, report: string): boolean =>
  status === 0 && count(output, 'fail') === 0 && count(output, 'pass') + count(output, 'skipped') > 0
  && suites(report) !== undefined && !report.includes(`<testcase name="${file}"`);

export async function runPgTests(state: DbState, log: (text: string) => void = console.log, names: readonly string[] = [],
                                 env: NodeJS.ProcessEnv = process.env): Promise<TestRun> {
  const files = testFiles(names);
  const limit = jobs(undefined, undefined, 3);
  mkdirSync(WORK, { recursive: true });
  log(`${files.length} files, each against its own copy of the database; ${limit} at a time`);
  const total = { tests: 0, pass: 0, fail: 0, skipped: 0 };
  const results = await pooled(files, limit, (file, i) => withCopy(state, `vr_test_${i + 1}`, [], async ({ stateFile }) => {
    const xml = resolve(WORK, `${file}.xml`);
    rmSync(xml, { force: true });
    const path = `${TESTS}/${file}`;
    const started = Date.now();
    const { status, output } = await runNode(['--test', '--test-concurrency=1', '--test-timeout=180000',
      '--test-reporter=spec', '--test-reporter-destination=stdout', '--test-reporter=junit', `--test-reporter-destination=${xml}`,
      path], { ...env, VR_PG_STATE: stateFile }, ROOT);
    for (const label of Object.keys(total) as (keyof typeof total)[]) total[label] += count(output, label);
    const junit = existsSync(xml) ? readFileSync(xml, 'utf8') : '';
    rmSync(xml, { force: true });
    const passed = hasPassed(path, status, output, junit);
    const why = status === 0 ? 'no test ran, or no whole report' : `exit ${status}`;
    log([`--- ${file}: ${passed ? 'ok' : `FAILED (${why})`} in ${((Date.now() - started) / 1000).toFixed(1)}s`,
         ...output.trimEnd().split('\n').filter((l) => !passed || !l.startsWith('ℹ '))].join('\n'));
    return { file, passed, junit };
  }), (file) => LARGE.includes(file));
  const failed = results.filter((r) => !r.passed).map((r) => r.file);
  log(`${total.tests} tests: ${total.pass} passed, ${total.fail} failed, ${total.skipped} skipped`
    + (failed.length ? `; not passed: ${failed.join(', ')}` : ''));
  return { passed: failed.length === 0, files: files.length, at_a_time: limit, junit: oneReport(results.map((r) => r.junit)) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // Run standalone, this script redacts its own output (under verify, verify does).
  const state = readState();
  const redactor = new Redactor({ root: ROOT, secrets: [state.superPassword, state.migratorPassword] });
  const run = await runPgTests(state, (text) => console.log(redactor.redact(text)), process.argv.slice(2));
  process.exit(run.passed ? 0 : 1);
}
