// Full verification, local or in CI (.github/workflows/verify.yml):
//   1. typecheck  2. unit tests  3. fresh PostgreSQL 18 (127.0.0.1, data in memory) + bootstrap
//   + migrations  4. PostgreSQL acceptance tests (scripts/pg-tests.ts)  5. unsafe variants
//   (scripts/unsafe-variants.ts), both on copies of that database, several at a time
//   6. evidence in .tmp/evidence/, redacted and scanned, with a bill of materials  7. remove the database
//
//   node scripts/verify.ts            everything, database removed at the end (also on failure)
//   node scripts/verify.ts --reuse    run tests against copies of the database started by `npm run db:up`
//   node scripts/verify.ts --keep     keep the fresh database afterwards (remove with `npm run db:down`)
//   node scripts/verify.ts --part=tests             steps 1 to 4 only
//   node scripts/verify.ts --part=variants-1-of-3   a third of step 5 only
//
// CI runs the parts side by side, each on a server of its own; together they are everything.
//
// The engine is Docker unless VR_PG_BIN names local PostgreSQL 18 binaries (see scripts/db.ts).
//
// Logs and evidence are redacted (modules/redaction/redact.ts) before they are shown or kept:
// this run's passwords, secret-shaped strings, personal data and local paths. A random canary
// is planted in the console log, both test reports and the server log. The run fails unless
// each of them shows the canary redacted, and no evidence file holds a secret or anything that
// redaction would still change. A share of the variants has only the console log to plant it in.

import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { format } from 'node:util';
import { loadMigrations } from '../db/migrate.ts';
import { marker, Redactor, type Finding } from '../modules/redaction/redact.ts';
import { billOfMaterials, named, otherThanListed, type Server } from './components.ts';
import { down, readState, serverLog, serverRunning, up, type DbState } from './db.ts';
import { runPgTests } from './pg-tests.ts';
import { changedVariants, parseShare, renderDoc, runUnsafeVariants } from './unsafe-variants.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EVIDENCE = resolve(ROOT, '.tmp/evidence');
const DOC = resolve(ROOT, 'docs/UNSAFE-VARIANTS.md');
const args = new Set(process.argv.slice(2));
const reuse = args.has('--reuse');
const keep = args.has('--keep') || reuse;
const part = [...args].find((a) => a.startsWith('--part='))?.slice('--part='.length);
const share = part === undefined || part === 'tests' ? undefined : parseShare(part);

// Everything shown or kept passes through the redactor first.
const redactor = new Redactor({ root: ROOT });
const canary = `vr-canary-${randomBytes(12).toString('hex')}`;
redactor.addSecret(canary, 'canary');
const CANARY_SINKS = share ? ['verify.log'] : ['verify.log', 'unit.junit.xml', 'postgres.junit.xml', 'postgres-server.log'];
const transcript: string[] = [];

function emit(stream: NodeJS.WriteStream, text: string): void {
  const clean = redactor.redact(text);
  transcript.push(clean);
  stream.write(`${clean}\n`);
}
console.log = (...a: unknown[]) => emit(process.stdout, format(...a));
console.info = console.log;
console.warn = (...a: unknown[]) => emit(process.stderr, format(...a));
console.error = console.warn;

/** Run a child process; its output is redacted line by line before it is shown and kept. */
function step(name: string, cmd: string, argv: string[]): Promise<number> {
  console.log(`\n=== ${name} ===`);
  const started = Date.now();
  return new Promise((done) => {
    const child = spawn(cmd, argv, {
      cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, VR_REDACTION_CANARY: canary },
    });
    const pump = (from: NodeJS.ReadableStream, to: NodeJS.WriteStream): void => {
      let rest = '';
      from.setEncoding('utf8');
      from.on('data', (chunk: string) => {
        rest += chunk;
        const lines = rest.split('\n');
        rest = lines.pop()!;
        for (const line of lines) emit(to, line);
      });
      from.on('end', () => {
        if (rest) emit(to, rest);
      });
    };
    pump(child.stdout, process.stdout);
    pump(child.stderr, process.stderr);
    let settled = false;
    const finish = (code: number | null, why: string): void => {
      if (settled) return;
      settled = true;
      console.log(`=== ${name}: ${code === 0 ? 'ok' : `FAILED (${why})`} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
      done(code ?? 1);
    };
    child.on('error', (err) => finish(1, err.message));
    child.on('close', (code, signal) => finish(code, `exit ${code ?? signal}`));
  });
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

/** Reports are written by the test runner; they are redacted as soon as the step ends. */
function redactFile(file: string): void {
  if (existsSync(file)) writeFileSync(file, redactor.redact(readFileSync(file, 'utf8')));
}

function writeEvidence(name: string, text: string): void {
  writeFileSync(resolve(EVIDENCE, name), redactor.redact(text));
}

function sha256(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

interface Scan {
  files: string[];
  findings: Finding[];
  canaryMissing: string[];
}

/**
 * Secrets, and anything redaction would still change, in the given files; and the redacted canary
 * in each of the given sinks, which must exist.
 */
function scan(files: string[], sinks: string[]): Scan {
  const result: Scan = { files: [], findings: [], canaryMissing: [] };
  for (const file of files) {
    if (!existsSync(file)) continue;
    const name = relative(ROOT, file);
    const text = readFileSync(file, 'utf8');
    result.files.push(name);
    result.findings.push(...redactor.findings(text, name));
  }
  for (const sink of sinks) {
    const file = resolve(EVIDENCE, sink);
    if (!existsSync(file) || !readFileSync(file, 'utf8').includes(marker('canary'))) result.canaryMissing.push(sink);
  }
  return result;
}

function report(s: Scan): string[] {
  return [
    ...s.findings.map((f) => `unredacted ${f.kind} in ${f.file}:${f.line}`),
    ...s.canaryMissing.map((f) => `the redaction canary never reached ${f}`),
  ];
}

const parts = named(); // docs/components.json and what the repository names: a list that cannot be read ends the run here
rmSync(EVIDENCE, { recursive: true, force: true }); // evidence of this run only
mkdirSync(EVIDENCE, { recursive: true });
console.log(`redaction canary for this run: ${canary}`);
const results: Record<string, unknown> = {};
let failed = false;

if (!share) {
  failed ||= (await step('typecheck', resolve(ROOT, 'node_modules/.bin/tsc'), ['--noEmit', '-p', '.'])) !== 0;
  const unitJunit = resolve(EVIDENCE, 'unit.junit.xml');
  failed ||= (await step('unit tests', process.execPath, ['--test', '--test-reporter=spec', '--test-reporter-destination=stdout',
    '--test-reporter=junit', `--test-reporter-destination=${unitJunit}`, 'tests/unit/**/*.test.ts',
    'tests/contract/**/*.test.ts'])) !== 0;
  redactFile(unitJunit);
  results.unit = junitCounts(unitJunit);
}

let state: DbState | undefined;
try {
  if (reuse) {
    if (!serverRunning()) throw new Error('no running database: run `npm run db:up` first or drop --reuse');
    state = readState();
  } else {
    console.log('\n=== database: fresh server ===');
    state = await up();
  }
  redactor.addSecret(state.superPassword);
  redactor.addSecret(state.migratorPassword);
  if (!share && failed) {
    results.postgres = 'skipped: an earlier step failed';
  } else if (!share) {
    console.log('\n=== postgres acceptance tests ===');
    const started = Date.now();
    const run = await runPgTests(state, console.log, [], { ...process.env, VR_REDACTION_CANARY: canary });
    const seconds = Math.round((Date.now() - started) / 1000);
    writeEvidence('postgres.junit.xml', run.junit);
    results.postgres = { ...junitCounts(resolve(EVIDENCE, 'postgres.junit.xml')), files: run.files, at_a_time: run.at_a_time, seconds };
    console.log(`=== postgres acceptance tests: ${run.passed ? 'ok' : 'FAILED'} in ${seconds}s`);
    failed = !run.passed;
  }

  if (part === 'tests') {
    results.unsafe = 'not in this part';
  } else if (failed) {
    results.unsafe = 'skipped: an earlier step failed';
  } else {
    console.log('\n=== unsafe variants ===');
    const startedUnsafe = Date.now();
    const unsafe = await runUnsafeVariants(state, console.log, share);
    writeEvidence('unsafe-variants.json', JSON.stringify(unsafe, null, 2) + '\n');
    const seconds = Math.round((Date.now() - startedUnsafe) / 1000);
    // Only copies of a fresh database show the counterexamples of the committed document. A difference
    // does not fail the run, but it says that the document is stale or cannot be reproduced. A share knows its own only.
    const own = new Set(unsafe.variants.map((v) => v.id));
    const differs = reuse ? undefined : changedVariants(readFileSync(DOC, 'utf8'), redactor.redact(renderDoc(unsafe, '0000-00-00')))
      .filter((id) => !share || own.has(id));
    results.unsafe = {
      variants: unsafe.variants.length,
      killed: unsafe.variants.filter((v) => v.outcome === 'killed').length,
      held: unsafe.variants.filter((v) => v.outcome === 'held').length,
      as_expected: unsafe.passed,
      differs_from_committed: differs,
      at_a_time: unsafe.jobs,
      seconds,
    };
    if (differs) {
      console.log(differs.length ? `counterexamples differ from docs/UNSAFE-VARIANTS.md: ${differs.join(', ')}`
        : 'counterexamples: the same as in docs/UNSAFE-VARIANTS.md');
      // What they are here. A log can be read without the evidence of its run, which CI keeps as an artifact.
      for (const v of unsafe.variants.filter((x) => differs.includes(x.id))) {
        for (const p of v.probes) if (p.counterexample) console.log(`${v.id}, ${p.file} › ${p.test}:\n${p.counterexample}`);
      }
    }
    console.log(`=== unsafe variants: ${unsafe.passed ? 'ok' : 'FAILED'} in ${seconds}s`);
    failed ||= !unsafe.passed;
  }
} catch (err) {
  failed = true;
  console.error(err);
} finally {
  const log = state ? serverLog(state) : undefined;
  if (log !== undefined) writeEvidence('postgres-server.log', log);
  if (!keep) down();
}

// What this run was made of, with the server that it really had.
const server: Server | undefined = state?.serverVersion ? {
  version: state.serverVersion,
  ...(state.engine === 'native' && state.binDir ? { sha256: sha256(join(state.binDir, 'postgres')) } : { image: state.image }),
} : undefined;
const other = otherThanListed(parts, server);
if (other.length) console.log(`not the versions of docs/components.json: ${other.join(', ')}`);
writeEvidence('sbom.cdx.json', JSON.stringify(billOfMaterials(parts, new Date().toISOString(), server), null, 2) + '\n');

// The scan covers every evidence file and the committed counterexamples. The console log is
// written last, so it is checked after it is complete.
const kept = readdirSync(EVIDENCE).map((f) => resolve(EVIDENCE, f));
const first = scan([...kept, DOC], CANARY_SINKS.filter((s) => s !== 'verify.log'));
const problems = report(first);
if (problems.length) {
  failed = true;
  for (const p of problems) console.error(p);
}
/** What the evidence was produced from: the commit, whether the tree had changes, platform, CI run. */
function provenance() {
  const git = (...argv: string[]): string | undefined => {
    try {
      return execFileSync('git', argv, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      return undefined;
    }
  };
  const status = git('status', '--porcelain');
  const env = process.env;
  return {
    commit: git('rev-parse', 'HEAD') ?? null,
    worktree_clean: status === undefined ? null : status === '',
    platform: `${process.platform}-${process.arch}`,
    ci: env.GITHUB_ACTIONS === 'true'
      ? {
          run: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT}`,
          event: env.GITHUB_EVENT_NAME,
          runner_image: `${env.ImageOS ?? '?'} ${env.ImageVersion ?? '?'}`,
        }
      : null,
  };
}

const summary = {
  generated_at: new Date().toISOString(),
  result: failed ? 'FAILED' : 'PASSED',
  part: part ?? 'everything',
  provenance: provenance(),
  node: process.version,
  postgres: state
    ? {
        engine: state.engine ?? 'docker',
        source: state.engine === 'native' ? 'local binaries (VR_PG_BIN)' : state.image,
        binary_sha256: server?.sha256,
        server_version: state.serverVersion,
        compiles_costly_queries: state.compiles,
        bound_to: `${state.host}:${state.port}`,
        data: state.engine === 'native' ? 'RAM disk' : 'tmpfs',
      }
    : null,
  database_removed: !keep,
  migrations: loadMigrations().map((m) => ({ version: m.version, name: m.name, sha256: m.checksum })),
  tests: results,
  components: { listed_in: 'docs/components.json', other_than_listed: other },
  redaction: {
    files_scanned: [...first.files, 'verify.log', 'summary.json'].length,
    findings: first.findings.length,
    canary_redacted_in: CANARY_SINKS,
  },
  note: 'Offline P0 kernel evidence. No provider, network rail or real money is involved.',
};
writeEvidence('summary.json', JSON.stringify(summary, null, 2) + '\n');
console.log(`\n${JSON.stringify(summary.tests)}\nredaction: ${summary.redaction.files_scanned} files scanned, `
  + `${summary.redaction.findings} findings\nverification${part ? ` of ${part}` : ''} ${summary.result}; evidence in .tmp/evidence/`);
writeFileSync(resolve(EVIDENCE, 'verify.log'), transcript.join('\n') + '\n');

const last = report(scan([resolve(EVIDENCE, 'verify.log'), resolve(EVIDENCE, 'summary.json')], ['verify.log']));
if (last.length) {
  failed = true;
  writeEvidence('summary.json', JSON.stringify({ ...summary, result: 'FAILED', late_findings: last }, null, 2) + '\n');
  for (const p of last) process.stderr.write(`${p}\nverification FAILED\n`);
}
// Exit once everything written to stdout has been flushed.
process.stdout.write('', () => process.exit(failed ? 1 : 0));
