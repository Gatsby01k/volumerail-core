// Deliberately unsafe kernel variants: the P0 acceptance item "retained failing unsafe-model
// counterexample" (VolumeRail Master Foundation v1.2.0, P0 acceptance). The variants are listed in
// tests/unsafe/variants.ts.
//
// For each variant this script:
//   1. copies the migrated database (CREATE DATABASE … TEMPLATE) into a disposable database, unless no probe of the variant
//      reads one, and for a variant of a source file the sources into a directory of their own;
//   2. applies the variant's edits there, to the database as the superuser;
//   3. runs its probe tests against that copy;
//   4. drops the copy.
// A variant is KILLED when a probe fails; the failure is retained as its counterexample. It is
// HELD when every probe passes. Each variant states which it must be.
// Before any variant, every one must find what it changes, exactly once and in the last definition that the
// migrations give it. And every probe runs against an unmodified copy of its own and must pass. So a probe
// failure is caused by the edit alone.
//
// Several copies are tested at the same time: VR_UNSAFE_JOBS, or half of the processors, from two
// to four. Copies share the server, but no data and no login. Those whose probe writes a long history
// need much of the server's disk, so they come first and one after another. Results are reported in
// the order of the list, however the runs finish. CI shares the variants among several servers.
//
//   node scripts/unsafe-variants.ts               against the server of `npm run db:up`
//   node scripts/unsafe-variants.ts --write-doc   also rewrite docs/UNSAFE-VARIANTS.md
//   npm run verify                                runs it after the acceptance tests
//
// Under verify the variants are copied from the database as it was migrated: the acceptance tests use
// copies too (scripts/pg-tests.ts). So its counterexamples are those of `--write-doc` on a fresh
// server, and verify says which of them differ from the committed document.
//
// The source database must have no other connections while it is copied.

import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { databaseAccessSql } from '../db/bootstrap.ts';
import { Redactor } from '../modules/redaction/redact.ts';
import { VARIANTS, type Edit, type Probe, type SourceEdit, type UnsafeVariant } from '../tests/unsafe/variants.ts';
import { readState, type DbState } from './db.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WORK = resolve(ROOT, '.tmp/unsafe');
const EVIDENCE = resolve(ROOT, '.tmp/evidence');
const DOC = resolve(ROOT, 'docs/UNSAFE-VARIANTS.md');
/** Where Node keeps what it has compiled, so that a thousand probes do not compile the same tests and modules again. It compares the sources. */
const COMPILED = resolve(WORK, 'compiled');
/** What a probe needs of the repository. The packages are found above the copy, in the repository itself. */
const SOURCES = ['adapters', 'contracts', 'db', 'modules', 'scripts', 'tests'];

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
  /** how many copies were tested at the same time */
  jobs: number;
  control: ProbeResult[];
  variants: VariantResult[];
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const IDENT = /^[a-z_][a-z0-9_]*$/;
const TRIAL = 'vr_unsafe_trial';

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
    // A name that a test made up for this run, whatever it calls it.
    .replace(/\b([a-z]+-|[A-Z][a-z]+ )[0-9a-f]{12}\b/g, '$1<id>');
}

/** A line of the stack of an error that an assertion message shows among the values that it compares. */
const FRAME = /^[+-]\s+(?:at \S.*(?::\d+:\d+\)?|\(index \d+\))(?: \{)?|\.{3} \d+ lines matching cause stack trace \.{3})$/;

/**
 * The failing assertion of one test from spec-reporter output: its message without any stack, whose line numbers change with
 * every edit of a source. The reporter does not list a test that failed because others within it did. It lists those, in the
 * order in which they ended, so the first one by name speaks for it.
 */
export function failure(output: string, test: string): string {
  const all = output.split('\n');
  const section = all.slice(Math.max(0, all.findLastIndex((l) => l.startsWith('✖ failing tests:'))));
  const listed = [...section.keys()].filter((i) => i > 0 && section[i]!.startsWith('✖ '));
  const head = listed.find((i) => section[i]!.includes(test))
    ?? listed.sort((a, b) => (section[a]! < section[b]! ? -1 : 1))[0];
  if (head === undefined) return normalise(all.slice(-20).join('\n').trim());
  const lines: string[] = [];
  for (const raw of section.slice(head + 1)) {
    const line = raw.trimEnd();
    const t = line.trim();
    if (t.startsWith('at ') || t.startsWith('test at ') || t.startsWith('✖ ') || t.startsWith('generatedMessage:')) break;
    if ((t === '' && lines.length === 0) || FRAME.test(t)) continue;
    lines.push(line.replace(/^ {2}/, ''));
    if (lines.length >= 14) break;
  }
  while (lines.length && lines[lines.length - 1]!.trim() === '') lines.pop();
  return normalise(lines.join('\n'));
}

/** How many copies are tested at the same time: `most`, unless the setting says otherwise. */
export function jobs(setting = process.env.VR_UNSAFE_JOBS, processors = availableParallelism(), most = 4): number {
  if (setting === undefined || setting === '') return Math.min(most, Math.max(2, Math.floor(processors / 2)));
  if (!/^[1-9]\d?$/.test(setting)) throw new Error(`VR_UNSAFE_JOBS must be a whole number from 1 to 99, not ${JSON.stringify(setting)}`);
  return Number(setting);
}

/**
 * `work` on every item, at most `limit` at a time; the results are in the order of the items. The `large`
 * ones come first and one after another, with others beside them. After a failure no further item starts,
 * and those under way finish first, so each drops its copy.
 */
export async function pooled<T, R>(items: readonly T[], limit: number, work: (item: T, index: number) => Promise<R>,
                                   large: (item: T) => boolean = () => false): Promise<R[]> {
  const results = new Array<R>(items.length);
  const errors: unknown[] = [];
  const oneByOne = [...items.keys()].filter((i) => large(items[i]!));
  const others = [...items.keys()].filter((i) => !large(items[i]!));
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async (_, worker) => {
    while (errors.length === 0) {
      const index = (worker === 0 ? oneByOne.shift() : undefined) ?? others.shift();
      if (index === undefined) return;
      try {
        results[index] = await work(items[index]!, index);
      } catch (err) {
        errors.push(err);
      }
    }
  }));
  if (errors.length) throw errors[0];
  return results;
}

export function runNode(args: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<{ status: number | null; output: string }> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', fail);
    child.on('close', (status) => done({ status, output: stdout + stderr }));
  });
}

/** One of several runs that have the variants among them. */
export interface Share { nth: number; of: number }

/** The share that "variants-2-of-3" names. */
export function parseShare(name: string): Share {
  const [nth, of] = (/^variants-([1-9])-of-([1-9])$/.exec(name)?.slice(1) ?? []).map(Number);
  if (nth === undefined || of === undefined || nth > of) throw new Error(`no share of the variants: ${JSON.stringify(name)}`);
  return { nth, of };
}

/** The items of one share. Neighbours stay together, because they have their probes in common; the `large` ones are dealt out. */
export function shareOf<T>(items: readonly T[], { nth, of }: Share, large: (item: T) => boolean): T[] {
  const others = items.filter((x) => !large(x)).length;
  let [dealt, passed] = [0, 0];
  return items.filter((x) => (large(x) ? dealt++ % of : Math.floor((passed++ * of) / others)) === nth - 1);
}

export interface Copy { stateFile: string; root: string }

async function runProbe({ stateFile, root }: Copy, probe: Probe, by: string): Promise<ProbeResult> {
  const { status, output } = await runNode([
    '--test', '--test-concurrency=1', '--test-timeout=180000', '--test-reporter=spec',
    `--test-name-pattern=${escapeRegExp(probe.test)}`, probe.file,
  ], { ...process.env, VR_PG_STATE: stateFile, ...(root === ROOT && { NODE_COMPILE_CACHE: COMPILED }) }, root);
  const count = (label: string) => Number(new RegExp(`^ℹ ${label} (\\d+)`, 'm').exec(output)?.[1] ?? 0);
  if (count('pass') + count('fail') < 1) {
    throw new Error(`${by}: probe ran no test: ${probe.file} › ${probe.test}\n${output.slice(-2000)}`);
  }
  return status === 0 ? { ...probe, passed: true } : { ...probe, passed: false, counterexample: failure(output, probe.test) };
}

function describeEdit(e: Edit): string {
  if (e.kind === 'policy') return `policy ${e.policy} on ${e.table}: USING (${e.using})`;
  if (e.kind === 'grant') return `GRANT SELECT ON ${e.table} TO ${e.role}`;
  if (e.kind === 'index') return [`DROP INDEX ${e.index}`, ...(e.instead ? [e.instead] : [])].join('; ');
  if (e.kind === 'statistics') return `ALTER TABLE ${e.table} ALTER COLUMN ${e.column ?? 'tenant_id'} RESET (n_distinct)`;
  const where = e.kind === 'source' ? e.file : e.fn.replace(/\(.*$/, '');
  return `${where}: ${e.replace.split('\n').find((l) => l.includes('UNSAFE'))?.trim() ?? 'edited'}`;
}

/** The text with the guard replaced. A guard that is not there exactly once has changed, and the variant with it. */
export function edited(where: string, text: string, e: { find: string; replace: string }): string {
  const found = text.split(e.find).length - 1;
  if (found !== 1) {
    throw new Error(`${where}: the guarded text occurs ${found} times, not once; review the variant against ${
      where.includes('(') ? 'the migration' : 'the source'}`);
  }
  return text.replace(e.find, () => e.replace);
}

const MIGRATIONS = 'db/migrations/';
/** The functions that a migration defines, by their names, and where each begins and ends. */
function functionsOf(file: string): { fn: string; from: number; to: number }[] {
  const sql = readFileSync(resolve(ROOT, file), 'utf8');
  return [...sql.matchAll(/^CREATE (?:OR REPLACE )?FUNCTION (vr(?:_api)?\.\w+)[^$]*?(\$\w*\$)/gm)].map((m) => (
    { fn: m[1]!, from: m.index, to: sql.indexOf(m[2]!, m.index + m[0].length) }));
}
/** A later migration defines the function again in which this guard stands: then the database never sees an edit of it here. */
function checkLast({ file, find }: SourceEdit): void {
  if (!file.startsWith(MIGRATIONS)) return;
  const at = readFileSync(resolve(ROOT, file), 'utf8').indexOf(find);
  const own = functionsOf(file).find((f) => f.from <= at && at < f.to);
  const later = own && readdirSync(resolve(ROOT, MIGRATIONS)).sort().map((name) => `${MIGRATIONS}${name}`)
    .findLast((f) => f > file && functionsOf(f).some((x) => x.fn === own.fn));
  if (later) throw new Error(`${file}: ${later} defines ${own.fn} again, so an edit here changes nothing`);
}

/**
 * The variants whose guard is not there exactly once, each with what is wrong: in a file and, if somebody can tell its definition, in a
 * function. Otherwise the run would come to the first of them after minutes, and to the next one only when it runs again. A guard in a
 * definition that is not the last one is not there either: such a variant would be held, whatever the tests notice.
 */
export async function misfits(variants: UnsafeVariant[], definition?: (fn: string) => Promise<string>): Promise<string[]> {
  const wrong: string[] = [];
  const asItIs = new Map<string, string>();
  for (const v of variants) {
    const changed = new Map<string, string>(); // by the edits of this variant before the next one
    for (const e of v.edits) {
      if (e.kind !== 'source' && !(e.kind === 'function' && definition)) continue;
      const where = e.kind === 'source' ? e.file : e.fn;
      try {
        if (!asItIs.has(where)) asItIs.set(where, e.kind === 'source' ? readFileSync(resolve(ROOT, where), 'utf8') : await definition!(where));
        changed.set(where, edited(where, changed.get(where) ?? asItIs.get(where)!, e));
        if (e.kind === 'source') checkLast(e);
      } catch (err) {
        wrong.push(`${v.id}: ${(err as Error).message}`);
      }
    }
  }
  return wrong;
}

/** A copy of the sources with the variant's edits in it, or the repository itself if there are none. */
function sourcesWith(name: string, edits: SourceEdit[]): string {
  if (edits.length === 0) return ROOT;
  const root = resolve(WORK, name);
  rmSync(root, { recursive: true, force: true });
  for (const d of SOURCES) cpSync(resolve(ROOT, d), resolve(root, d), { recursive: true });
  for (const e of edits) {
    if (!/^(?:(?:adapters|modules)\/[a-z0-9/-]+\.ts|scripts\/month-check\.ts|db\/migrations\/\d{4}_[a-z_]+\.sql)$/.test(e.file)) {
      throw new Error(`a source edit names a file of the runtime or a migration, not ${e.file}`);
    }
    const file = resolve(root, e.file);
    writeFileSync(file, edited(e.file, readFileSync(file, 'utf8'), e));
  }
  return root;
}

async function applyEdit(db: pg.Client, e: Exclude<Edit, SourceEdit>): Promise<void> {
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
  if (e.kind === 'index' || e.kind === 'statistics') {
    const name = e.kind === 'index' ? e.index : e.table;
    if (!/^vr\.[a-z_]+$/.test(name)) throw new Error(`an ${e.kind} edit names an index or a table of the kernel, not ${name}`);
    // The same words as in the document. Without the setting that it takes away it would change nothing.
    if (e.kind === 'statistics') {
      const set = await db.query(`SELECT 1 FROM pg_attribute WHERE attrelid = $1::regclass AND attname = $2 AND attoptions::text[] @> ARRAY['n_distinct=1']`,
        [name, e.column ?? 'tenant_id']);
      if (set.rowCount !== 1) throw new Error(`${name} says nothing of its merchants or accounts; review the variant against the migration`);
    }
    await db.query(describeEdit(e));
    return;
  }
  await db.query(edited(e.fn, await definitionIn(db, e.fn), e));
}

const definitionIn = async (db: pg.Client, fn: string): Promise<string> =>
  (await db.query<{ def: string }>('SELECT pg_get_functiondef($1::regprocedure) AS def', [fn])).rows[0]!.def;

/** What is wrong with these variants, asked of one copy: a guard that is not there exactly once, or a change that PostgreSQL refuses. */
const misfitsIn = (state: DbState, variants: UnsafeVariant[]): Promise<string[]> => withCopy(state, TRIAL, [], async () => {
  const db = new pg.Client({ host: state.host, port: state.port, user: state.superuser, password: state.superPassword, database: TRIAL });
  await db.connect();
  try {
    const wrong = await misfits(variants, (fn) => definitionIn(db, fn));
    if (wrong.length) return wrong;
    for (const v of variants) {
      await db.query('BEGIN');
      try {
        for (const e of v.edits) if (e.kind !== 'source') await applyEdit(db, e);
      } catch (err) {
        wrong.push(`${v.id}: ${(err as Error).message}`);
      }
      await db.query('ROLLBACK');
    }
    return wrong;
  } finally {
    await db.end();
  }
});

/** Whether a probe reads a database. The others are spared the copy, and find none if they look for one after all. */
const readsDatabase = (p: Probe): boolean => p.file.startsWith('tests/postgres/');

/** The sources with the variant's edits in them, for probes that read no database. */
async function withSources<T>(name: string, edits: SourceEdit[], run: (copy: Copy) => Promise<T>): Promise<T> {
  mkdirSync(WORK, { recursive: true });
  try {
    return await run({ stateFile: resolve(WORK, `${name}.none`), root: sourcesWith(name, edits) });
  } finally {
    if (edits.length > 0) rmSync(resolve(WORK, name), { recursive: true, force: true });
  }
}

// A disposable copy of the migrated database, with the same connect grants and the variant's edits
// applied. The probes run with no session of the runner open on it: a probe may copy it in turn
// (the restore exercise).
export async function withCopy<T>(state: DbState, name: string, edits: Edit[], run: (copy: Copy) => Promise<T>): Promise<T> {
  if (!IDENT.test(name) || !IDENT.test(state.database)) throw new Error('database names must be simple identifiers');
  const conn = { host: state.host, port: state.port, user: state.superuser, password: state.superPassword };
  const server = new pg.Client({ ...conn, database: 'postgres' });
  await server.connect();
  mkdirSync(WORK, { recursive: true });
  const stateFile = resolve(WORK, `${name}.json`);
  const inSources = edits.filter((e): e is SourceEdit => e.kind === 'source');
  try {
    const root = sourcesWith(name, inSources);
    await server.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await server.query(`CREATE DATABASE ${name} TEMPLATE ${state.database} OWNER vr_owner`);
    const db = new pg.Client({ ...conn, database: name });
    await db.connect();
    try {
      await db.query(databaseAccessSql(name));
      await db.query('BEGIN');
      for (const e of edits) if (e.kind !== 'source') await applyEdit(db, e);
      await db.query('COMMIT');
    } finally {
      await db.end();
    }
    writeFileSync(stateFile, JSON.stringify({ ...state, database: name }, null, 2) + '\n', { mode: 0o600 });
    try {
      return await run({ stateFile, root });
    } finally {
      rmSync(stateFile, { force: true });
    }
  } finally {
    if (inSources.length > 0) rmSync(resolve(WORK, name), { recursive: true, force: true });
    await server.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined);
    await server.end();
  }
}

function uniqueProbes(variants: UnsafeVariant[]): Probe[] {
  const seen = new Map<string, Probe>();
  for (const v of variants) for (const p of v.probes) seen.set(`${p.file}\0${p.test}`, p);
  return [...seen.values()];
}

const isLarge = (v: UnsafeVariant): boolean => v.probes.some((p) => p.large === true);

/** The variants of a share, or all of them. */
export function variantsOf(share: Share | undefined): UnsafeVariant[] {
  return share ? shareOf(VARIANTS, share, isLarge) : VARIANTS;
}

export async function runUnsafeVariants(state: DbState, log: (line: string) => void = console.log,
                                        share?: Share): Promise<UnsafeReport> {
  const limit = jobs();
  const chosen = variantsOf(share);
  rmSync(COMPILED, { recursive: true, force: true });
  const wrong = await misfitsIn(state, chosen);
  if (wrong.length) throw new Error(`these variants no longer fit what they change:\n${wrong.join('\n')}`);
  const probes = uniqueProbes(chosen);
  log(`control: ${probes.length} probe tests, each against its own unmodified copy; ${limit} at a time`);
  const control = await pooled(probes, limit, (p, i) => {
    const name = `vr_unsafe_control_${i + 1}`;
    const probe = (copy: Copy): Promise<ProbeResult> => runProbe(copy, p, 'control');
    return readsDatabase(p) ? withCopy(state, name, [], probe) : withSources(name, [], probe);
  }, (p) => p.large === true);
  const broken = control.filter((p) => !p.passed);
  if (broken.length) {
    for (const p of broken) log(`  control FAILED: ${p.file} › ${p.test}\n${p.counterexample ?? ''}`);
    return { passed: false, jobs: limit, control, variants: [] };
  }

  const finished: VariantResult[] = [];
  let logged = 0;
  const variants = await pooled(chosen, limit, async (v, i) => {
    const name = `vr_unsafe_${v.id.toLowerCase()}`;
    const probe = async (copy: Copy): Promise<ProbeResult[]> => {
      const each: ProbeResult[] = [];
      for (const p of v.probes) each.push(await runProbe(copy, p, v.id));
      return each;
    };
    const inSources = v.edits.filter((e): e is SourceEdit => e.kind === 'source');
    const results = inSources.length === v.edits.length && !v.probes.some(readsDatabase)
      ? await withSources(name, inSources, probe) : await withCopy(state, name, v.edits, probe);
    const outcome = results.some((p) => !p.passed) ? 'killed' : 'held';
    const result: VariantResult = {
      id: v.id, title: v.title, property: v.property, foundation: v.foundation, expect: v.expect, heldBy: v.heldBy,
      outcome, asExpected: outcome === v.expect, edits: v.edits.map(describeEdit), probes: results,
    };
    finished[i] = result;
    for (let r = finished[logged]; r; r = finished[++logged]) {
      log(`${r.id} ${r.outcome.toUpperCase().padEnd(6)}${r.asExpected ? '' : ` — expected ${r.expect.toUpperCase()}`}  ${r.title}`);
    }
    return result;
  }, isLarge);
  return { passed: variants.every((v) => v.asExpected), jobs: limit, control, variants };
}

export function renderDoc(report: UnsafeReport, generatedAt: string): string {
  const killed = report.variants.filter((v) => v.outcome === 'killed').length;
  const held = report.variants.filter((v) => v.outcome === 'held').length;
  const out: string[] = [
    '# Unsafe variants — retained counterexamples',
    '',
    `Generated by \`node scripts/unsafe-variants.ts --write-doc\` on ${generatedAt}. \`npm run verify\` runs the same check.`,
    '',
    'P0 acceptance requires a retained failing unsafe-model counterexample. Each variant below deliberately breaks one guard of the kernel, or one layered pair of guards; some of the last ones break the sender, the evidence worker, the adapter or the report about a merchant\'s month instead, and those that `bounded-reads.test.ts` has to notice leave every result right and make a command read more than it needs. It runs in a disposable copy of the migrated database, or of the sources, and the acceptance tests that must notice are run against it.',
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

/**
 * The parts of two documents that differ, by variant id ('summary' for the text before the first). The date does not count, nor
 * does the empty line before the next variant: the last one of a share has none after it.
 */
export function changedVariants(committed: string, generated: string): string[] {
  const parts = (doc: string): Map<string, string> => new Map(
    doc.replace(/^(Generated by .*) on \d{4}-\d{2}-\d{2}\./m, '$1.').split(/^(?=## U\d+ )/m)
      .map((part) => [/^## (U\d+) /.exec(part)?.[1] ?? 'summary', part.trimEnd()]));
  const [a, b] = [parts(committed), parts(generated)];
  return [...new Set([...a.keys(), ...b.keys()])].filter((id) => a.get(id) !== b.get(id));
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
