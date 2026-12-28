// How far the statements of an account are complete is written down when one of them comes in or is compared (0053), and every
// payment reads it there. What the right answer is, the harness says from all statements and their last comparisons
// (assertProgress). Here they come in any order, with holes, overlaps and missing pages, once more and with another end.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  admin, assertBookIntegrity, assertProgress, compareStatement, exportStatement, merchantWorld, rejectsWith, sleep,
  type Exported, type MerchantWorld,
} from './harness.ts';

const START = Date.UTC(2026, 0, 5);
const day = (n: number): string => new Date(START + n * 86_400_000).toISOString();
const now = (): string => new Date().toISOString();
/** The statement of an account in which nothing moved, from one day to another. */
const quiet = (w: MerchantWorld, from: number, to: number, pageCount = 1) =>
  exportStatement(w, [], { from: day(from), to: day(to), pageCount, collectedAt: now() });
/** What is written down of an account, if anything is: the beginning and the end of the last complete statement. */
const progress = async (w: MerchantWorld): Promise<(string | undefined)[] | undefined> => (await admin.query<{ x: (Date | null)[] }>(
  'SELECT ARRAY[last_from, until] AS x FROM vr.statement_progress WHERE perimeter_id = $1', [w.perimeter]))
  .rows[0]?.x.map((at) => at?.toISOString());

describe('how far the statements are complete', () => {
  test('nobody writes it down but the kernel, once for each account, and it never goes without a statement', async () => {
    const [w, other] = [await merchantWorld(), await merchantWorld()];
    for (const n of [0, 1]) await compareStatement(w, await quiet(w, n, n + 1));
    assert.deepEqual(await progress(w), [day(1), day(2)]);
    assert.equal(await progress(other), undefined);
    const change = (set: string) => admin.query(`UPDATE vr.statement_progress SET ${set} WHERE perimeter_id = $1`, [w.perimeter]);
    for (const set of ['last_from = NULL', 'until = NULL', 'until = last_from']) await rejectsWith(change(set), '23514', /statement_progress/);
    for (const set of [`perimeter_id = '${other.perimeter}'`, `tenant_id = '${other.tenant}'`]) {
      await rejectsWith(change(set), 'VR500', /immutable columns of vr.statement_progress/);
    }
    // What is taken back is taken back to nothing.
    await quiet(w, 0, 1);
    assert.deepEqual(await progress(w), [undefined, undefined]);
    await assertBookIntegrity(w.book);
  });

  test('a statement goes on from the last export of the one before it, wherever the first one ended', async () => {
    const w = await merchantWorld();
    await compareStatement(w, await quiet(w, 0, 2));
    for (const [from, to] of [[0, 1], [1, 2]] as const) await compareStatement(w, await quiet(w, from, to));
    assert.deepEqual(await progress(w), [day(1), day(2)]);
    const again = await quiet(w, 1, 2);
    assert.deepEqual(await progress(w), [day(0), day(1)]);
    await compareStatement(w, again);
    assert.deepEqual(await progress(w), [day(1), day(2)]);
    await assertProgress(w.book);
  });

  test('two that are written at the same time wait for each other: the later one sees the earlier', async () => {
    const w = await merchantWorld();
    const [first, second] = [await quiet(w, 0, 1), await quiet(w, 1, 2)];
    // Comparisons that no command writes: a command holds the book from its beginning.
    const compared = (s: Exported) => `
      INSERT INTO vr.statement_comparison (tenant_id, book_id, statement_id, run_no, gaps, break_count, froze, result_hash, seen_until, open_from)
      SELECT tenant_id, book_id, statement_id, version + ${s === first ? 0 : 1}, '{}', 0, false, repeat('0', 64), 0, 1
        FROM vr.statement WHERE statement_id = '${s.statement_id}'`;
    const [one, two] = [await admin.connect(), await admin.connect()];
    try {
      const { rows: [me] } = await two.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await one.query('BEGIN');
      await one.query(compared(first));
      const later = two.query(compared(second));
      let done = false;
      later.then(() => { done = true; }, () => { done = true; });
      while (!done && !(await admin.query(`SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'`, [me!.pid])).rowCount) {
        await sleep(20);
      }
      await one.query('COMMIT');
      await later;
    } finally {
      await one.query('ROLLBACK').catch(() => undefined);
      one.release();
      two.release();
    }
    assert.deepEqual(await progress(w), [day(1), day(2)]);
    await assertProgress(w.book);
  });
});

const BASE_SEED = Number(process.env.VR_MODEL_SEED ?? 20261227);
const RUNS = Number(process.env.VR_MODEL_RUNS ?? 6);
const STEPS = Number(process.env.VR_MODEL_STEPS ?? 60);
const DAYS = 7;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Statements of a week and their comparisons, in any order. Returns what happened to the answer. */
async function week(seed: number, steps: string[]): Promise<Set<string>> {
  const rnd = mulberry32(seed);
  const w = await merchantWorld();
  const seen = new Set<string>();
  const inForce = new Map<number, Exported>();
  const waiting = new Set<number>();
  let before = 0;
  for (let i = 0; i < STEPS; i++) {
    if (inForce.size === 0 || rnd() < 0.45) {
      // Mostly the next one that is not there yet, so that they become a chain at all.
      const next = [...Array(DAYS).keys()].find((n) => !inForce.has(n));
      const from = next !== undefined && rnd() < 0.6 ? next : Math.floor(rnd() * DAYS);
      const to = from + (rnd() < 0.85 ? 1 : 2);
      const pages = rnd() < 0.9 ? 1 : 2;
      steps.push(`${from} to ${to}${pages === 2 ? ' without a page' : ''}`);
      inForce.set(from, await quiet(w, from, to, pages));
      waiting.add(from);
    } else {
      const among = waiting.size > 0 && rnd() < 0.8 ? [...waiting] : [...inForce.keys()];
      const from = among.sort((a, b) => a - b)[Math.floor(rnd() * among.length)]!;
      steps.push(`${from} compared`);
      await compareStatement(w, inForce.get(from)!);
      waiting.delete(from);
    }
    await assertProgress(w.book);
    const until = (await progress(w))?.[1];
    const n = until === undefined ? 0 : Math.round((Date.parse(until) - START) / 86_400_000);
    if (n > before + 2) seen.add('several more are complete at once');
    if (n < before) seen.add(n === 0 ? 'none is complete any more' : 'fewer are complete');
    before = n;
    // What the next statement lacks, as people are shown it.
    const { rows: [stop] } = await admin.query<{ why: string }>(`
      SELECT x.state || ' ' || array_to_string(x.gaps, ' and ') AS why
        FROM vr.statement_chain($1) x WHERE x.state NOT IN ('MATCHED', 'BREAKS') ORDER BY x.period_from LIMIT 1`, [w.perimeter]);
    seen.add(stop ? `stops at ${stop.why.trim()}` : 'every statement is complete');
  }
  await assertBookIntegrity(w.book);
  return seen;
}

test(`${RUNS} seeded weeks of ${STEPS} steps: what is written down is what all statements say, whatever comes in and is compared`, async (t) => {
  const seen = new Set<string>();
  await Promise.all(Array.from({ length: RUNS }, (_, i) => t.test(`seed ${BASE_SEED + i}`, async () => {
    const steps: string[] = [];
    try {
      for (const s of await week(BASE_SEED + i, steps)) seen.add(s);
    } catch (err) {
      (err as Error).message += `\nseed ${BASE_SEED + i}, steps: ${steps.join(', ')}`;
      throw err;
    }
  })));
  t.diagnostic([...seen].sort().join('; '));
  // The weeks of the default seed reach every case; those of another one may miss some.
  if (BASE_SEED === 20261227) {
    for (const s of ['every statement is complete', 'fewer are complete', 'none is complete any more', 'several more are complete at once',
      'stops at INCOMPLETE OVERLAP', 'stops at INCOMPLETE PAGES', 'stops at INCOMPLETE PRIOR_PERIOD', 'stops at NOT_COMPARED']) {
      assert.ok(seen.has(s), `never seen: ${s}`);
    }
  }
});
