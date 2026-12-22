// Deliberately unsafe kernel variants: the P0 acceptance item "retained failing unsafe-model
// counterexample" (VolumeRail Master Foundation v1.2.0, P0 acceptance). The variants are listed in
// tests/unsafe/variants.ts.
//
// For each variant this script:
//   1. copies the migrated database (CREATE DATABASE … TEMPLATE) into a disposable database;
//   2. applies the variant's edits there as the superuser;
//   3. runs its probe tests against that copy;
//   4. drops the copy.
// A variant is KILLED when a probe fails; the failure is retained as its counterexample. It is
// HELD when every probe passes. Each variant states which it must be.
// Before any variant, every probe runs against an unmodified copy and must pass. So a probe
// failure is caused by the edit alone.
//
//   node scripts/unsafe-variants.ts               against the server of `npm run db:up`
//   node scripts/unsafe-variants.ts --write-doc   also rewrite docs/UNSAFE-VARIANTS.md
//   npm run verify                                runs it after the acceptance tests
//
// The source database must have no other connections while it is copied.

import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { databaseAccessSql } from '../db/bootstrap.ts';
import { Redactor } from '../modules/redaction/redact.ts';
import { VARIANTS, type Edit, type Probe, type UnsafeVariant } from '../tests/unsafe/variants.ts';
import { readState, type DbState } from './db.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WORK = resolve(ROOT, '.tmp/unsafe');
const EVIDENCE = resolve(ROOT, '.tmp/evidence');
const DOC = resolve(ROOT, 'docs/UNSAFE-VARIANTS.md');

export interface ProbeResult extends Probe {
  passed: boolean;
  /** the failing assertion, with run-specific identifiers replaced */
  counterexample?: string;
}

export interface VariantResult {
  id: string;
  title: string;
  property: string;
  foundation?: string;
  expect: 'killed' | 'held';
  heldBy?: string;
  outcome: 'killed' | 'held';
  asExpected: boolean;
  edits: string[];
  probes: ProbeResult[];
}

export interface UnsafeReport {
  passed: boolean;
  control: ProbeResult[];
  variants: VariantResult[];
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const IDENT = /^[a-z_][a-z0-9_]*$/;

/** Identifiers and digests differ per run; replace them so a retained counterexample is stable. */
export function normalise(text: string): string {
  return text
    // A time cut short where an assertion message truncates its result: what is left of it would show the hour of the run.
    .replace(/"\d{4}-[\dT:.Z-]*$/gm, '"<time>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
    // A uuid cut short where an assertion message truncates its result.
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{1,27}(?![0-9a-f-])/g, '<uuid>')
    // ... also before its first dash, as the value that ends the message.
    .replace(/(":")[0-9a-f]{1,8}-?$/gm, '$1<uuid>')
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::\d{2})?)?/g, '<time>')
    .replace(/\b[0-9a-f]{24,}\b/g, '<hex>')
    .replace(/\b(t_[a-z]+_)[0-9a-f]{12}\b/g, '$1<id>')
    .replace(/\b((?:idem|ref|refund|exec|executed|fee|receipt|record|msg|prefund|collection|bank|al|s|f|k|r|m)-)[0-9a-f]{12}\b/g, '$1<id>');
}

/** The failing assertion of one test from spec-reporter output: message lines up to the stack. */
function failure(output: string, test: string): string {
  const all = output.split('\n');
  const section = all.slice(Math.max(0, all.findLastIndex((l) => l.startsWith('✖ failing tests:'))));
  const head = section.findIndex((l) => l.startsWith('✖ ') && l.includes(test));
  if (head === -1) return normalise(all.slice(-20).join('\n').trim());
  const lines: string[] = [];
  for (const raw of section.slice(head + 1)) {
    const line = raw.trimEnd();
    const t = line.trim();
    if (t.startsWith('at ') || t.startsWith('test at ') || t.startsWith('✖ ') || t.startsWith('generatedMessage:')) break;
    if (t === '' && lines.length === 0) continue;
    lines.push(line.replace(/^ {2}/, ''));
    if (lines.length >= 14) break;
  }
  while (lines.length && lines[lines.length - 1]!.trim() === '') lines.pop();
  return normalise(lines.join('\n'));
}

function runProbe(stateFile: string, probe: Probe): ProbeResult {
  const r = spawnSync(process.execPath, [
    '--test', '--test-concurrency=1', '--test-timeout=180000', '--test-reporter=spec',
    `--test-name-pattern=${escapeRegExp(probe.test)}`, probe.file,
  ], { cwd: ROOT, env: { ...process.env, VR_PG_STATE: stateFile }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  const count = (label: string) => Number(new RegExp(`^ℹ ${label} (\\d+)`, 'm').exec(output)?.[1] ?? 0);
  if (count('pass') + count('fail') < 1) {
    throw new Error(`probe ran no test: ${probe.file} › ${probe.test}\n${output.slice(-2000)}`);
  }
  return r.status === 0 ? { ...probe, passed: true } : { ...probe, passed: false, counterexample: failure(output, probe.test) };
}

function describeEdit(e: Edit): string {
  if (e.kind === 'policy') return `policy ${e.policy} on ${e.table}: USING (${e.using})`;
  if (e.kind === 'grant') return `GRANT SELECT ON ${e.table} TO ${e.role}`;
  return `${e.fn.replace(/\(.*$/, '')}: ${e.replace.split('\n').find((l) => l.includes('UNSAFE'))?.trim() ?? 'edited'}`;
}

async function applyEdit(db: pg.Client, e: Edit): Promise<void> {
  if (e.kind === 'policy') {
    await db.query(`ALTER POLICY ${e.policy} ON ${e.table} USING (${e.using})`);
    return;
  }
  if (e.kind === 'grant') {
    if (!/^vr\.[a-z_]+$/.test(e.table) || !/^vr_rt_[a-z]+$/.test(e.role)) {
      throw new Error(`a grant edit names a kernel table and a runtime group, not ${e.table} and ${e.role}`);
    }
    await db.query(`GRANT SELECT ON ${e.table} TO ${e.role}`);
    return;
  }
  const r = await db.query<{ def: string }>('SELECT pg_get_functiondef($1::regprocedure) AS def', [e.fn]);
  const def = r.rows[0]!.def;
  const found = def.split(e.find).length - 1;
  if (found !== 1) {
    throw new Error(`${e.fn}: the guarded text occurs ${found} times, not once; review the variant against the migration`);
  }
  await db.query(def.replace(e.find, () => e.replace));
}

/** A disposable copy of the migrated database with the same connect grants. */
// A disposable copy of the database under test with the variant's edits applied. The probes run
// with no session of the runner open on it: a probe may copy it in turn (the restore exercise).
async function withCopy<T>(state: DbState, name: string, edits: Edit[], run: (stateFile: string) => T): Promise<T> {
  if (!IDENT.test(name) || !IDENT.test(state.database)) throw new Error('database names must be simple identifiers');
  const conn = { host: state.host, port: state.port, user: state.superuser, password: state.superPassword };
  const server = new pg.Client({ ...conn, database: 'postgres' });
  await server.connect();
  const stateFile = resolve(WORK, `${name}.json`);
  try {
    await server.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await server.query(`CREATE DATABASE ${name} TEMPLATE ${state.database} OWNER vr_owner`);
    const db = new pg.Client({ ...conn, database: name });
    await db.connect();
    try {
      await db.query(databaseAccessSql(name));
      await db.query('BEGIN');
      for (const e of edits) await applyEdit(db, e);
      await db.query('COMMIT');
    } finally {
      await db.end();
    }
    writeFileSync(stateFile, JSON.stringify({ ...state, database: name }, null, 2) + '\n', { mode: 0o600 });
    try {
      return run(stateFile);
    } finally {
      rmSync(stateFile, { force: true });
    }
  } finally {
    await server.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined);
    await server.end();
  }
}

function uniqueProbes(variants: UnsafeVariant[]): Probe[] {
  const seen = new Map<string, Probe>();
  for (const v of variants) for (const p of v.probes) seen.set(`${p.file}\0${p.test}`, p);
  return [...seen.values()];
}

export async function runUnsafeVariants(state: DbState, log: (line: string) => void = console.log): Promise<UnsafeReport> {
  mkdirSync(WORK, { recursive: true });
  const probes = uniqueProbes(VARIANTS);
  log(`control: ${probes.length} probe tests against the unmodified kernel`);
  const control = await withCopy(state, 'vr_unsafe_control', [], (file) => probes.map((p) => runProbe(file, p)));
  const broken = control.filter((p) => !p.passed);
  if (broken.length) {
    for (const p of broken) log(`  control FAILED: ${p.file} › ${p.test}\n${p.counterexample ?? ''}`);
    return { passed: false, control, variants: [] };
  }

  const variants: VariantResult[] = [];
  for (const v of VARIANTS) {
    const results = await withCopy(state, `vr_unsafe_${v.id.toLowerCase()}`, v.edits,
      (file) => v.probes.map((p) => runProbe(file, p)));
    const outcome = results.some((p) => !p.passed) ? 'killed' : 'held';
    const r: VariantResult = {
      id: v.id, title: v.title, property: v.property, foundation: v.foundation, expect: v.expect, heldBy: v.heldBy,
      outcome, asExpected: outcome === v.expect, edits: v.edits.map(describeEdit), probes: results,
    };
    variants.push(r);
    log(`${v.id} ${outcome.toUpperCase().padEnd(6)}${r.asExpected ? '' : ` — expected ${v.expect.toUpperCase()}`}  ${v.title}`);
  }
  return { passed: variants.every((v) => v.asExpected), control, variants };
}

export function renderDoc(report: UnsafeReport, generatedAt: string): string {
  const killed = report.variants.filter((v) => v.outcome === 'killed').length;
  const held = report.variants.filter((v) => v.outcome === 'held').length;
  const out: string[] = [
    '# Unsafe variants — retained counterexamples',
    '',
    `Generated by \`node scripts/unsafe-variants.ts --write-doc\` on ${generatedAt}. \`npm run verify\` runs the same check.`,
    '',
    'P0 acceptance requires a retained failing unsafe-model counterexample. Each variant below deliberately breaks one guard of the kernel, or one layered pair of guards. It runs in a disposable copy of the migrated database, and the acceptance tests that must notice are run against it.',
    '',
    '- **KILLED:** a probe test failed. The failure shown is the retained counterexample.',
    '- **HELD:** every probe still passed, because another control kept the property. The variant names that control.',
    '',
    'Every probe first passed against an unmodified copy, so each failure below is caused by the edit alone.',
    '',
    'These variants show that these particular defects are detected. They do not show that every possible defect would be.',
    '',
    `**Result: ${report.passed ? 'every variant behaved as expected' : 'NOT as expected'} — ${killed} killed, ${held} held, ${report.variants.length} in total.**`,
    '',
    '| Variant | Unsafe behaviour | Property | Expected | Result |',
    '|---|---|---|---|---|',
    ...report.variants.map((v) =>
      `| ${v.id} | ${v.title} | ${v.property} | ${v.expect.toUpperCase()} | **${v.outcome.toUpperCase()}**${v.asExpected ? '' : ' (unexpected)'} |`),
    '',
  ];
  for (const v of report.variants) {
    out.push(`## ${v.id} — ${v.title}`, '');
    if (v.foundation) out.push(`Mirrors the foundation's control: ${v.foundation}.`, '');
    out.push('Edits:', '', ...v.edits.map((e) => `- \`${e}\``), '');
    if (v.outcome === 'held' && v.heldBy) out.push(`Held: ${v.heldBy}.`, '');
    for (const p of v.probes) {
      out.push(`Probe \`${p.file}\` › ${p.test}: **${p.passed ? 'passed' : 'failed'}**`, '');
      if (p.counterexample) out.push('```text', p.counterexample, '```', '');
    }
  }
  return out.join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // Run standalone, this script redacts its own output (under verify, verify does).
  const state = readState();
  const redactor = new Redactor({ root: ROOT, secrets: [state.superPassword, state.migratorPassword] });
  const report = await runUnsafeVariants(state, (line) => console.log(redactor.redact(line)));
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(resolve(EVIDENCE, 'unsafe-variants.json'), redactor.redact(JSON.stringify(report, null, 2) + '\n'));
  if (process.argv.includes('--write-doc')) {
    writeFileSync(DOC, redactor.redact(renderDoc(report, new Date().toISOString().slice(0, 10))));
  }
  console.log(report.passed ? 'unsafe variants: all as expected' : 'unsafe variants: NOT as expected');
  process.exit(report.passed ? 0 : 1);
}
