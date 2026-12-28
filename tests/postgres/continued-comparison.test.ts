// A comparison goes on from the last one (0052): it looks at what the last one missed and at what came after it. Each story
// here asks for something that would then be overlooked. What a comparison has to find is defined in the harness, from every
// line, movement and settlement of the account (assertComparisons), and every other test of statements asks the same.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  admin, assertBookIntegrity, assertComparisons, bound, commitSettlement, compareStatement, dbTime,
  executed, exportStatement, financeFor, merchantWorld, observe, rejectsWith, returnSettlement, scalar, sleep, uid, uuid,
  type Compared, type Exported, type ExportInput, type MerchantWorld, type Settlement, type StatementLine,
} from './harness.ts';

const line = (movement_ref: string, event_type: string, direction: StatementLine['direction'], amount: string,
              related_ref?: string): StatementLine => ({ movement_ref, event_type, direction, amount, ...(related_ref ? { related_ref } : {}) });

/** Money that the processor received, as its statement will show it. */
async function funded(w: MerchantWorld, amount: string, movementRef = `prefund-${uid()}`): Promise<StatementLine> {
  await w.recon.call('recognize_prefund', [await observe(w, { assertion: 'PREFUND_RECEIPT', amount, movementRef })]);
  return line(movementRef, 'PREFUND_RECEIPT', 'CREDIT', amount);
}
/** A debit that no payment explains. */
async function disputed(w: MerchantWorld, amount: string): Promise<StatementLine> {
  const [movementRef, execution] = [`exec-${uid()}`, uuid()];
  await executed(w, execution, amount, { movementRef, source: 'STATEMENT' });
  return line(movementRef, 'EXECUTED', 'DEBIT', amount, execution);
}
/** What the bank receives of a settlement, and the line that says that it left the processor. */
async function received(w: MerchantWorld, s: Settlement, amount: string): Promise<void> {
  const credit = await observe(w, { source: 'BANK', assertion: 'BANK_CREDIT', amount, movementRef: `bank-${uid()}` });
  const { receipt_id } = await w.recon.call<{ receipt_id: string }>('register_bank_receipt', [credit]);
  await w.recon.call('allocate_receipt', [receipt_id, s.obligation_id, amount, `alloc-${uid()}`]);
}
const sent = (s: Settlement, amount: string) => line(`out-${uid()}`, 'SETTLEMENT', 'DEBIT', amount, s.obligation_id);

/** The statements of an account, one period after another. */
class Account {
  readonly w: MerchantWorld;
  readonly periods: Exported[] = [];
  constructor(w: MerchantWorld) { this.w = w; }
  static async open(o: Parameters<typeof merchantWorld>[0] = {}): Promise<Account> { return new Account(await merchantWorld(o)); }
  /** The statement of everything since the last one. */
  async next(lines: StatementLine[], o: ExportInput = {}): Promise<Exported> {
    const last = this.periods.at(-1);
    const s = await exportStatement(this.w, lines, { ...(last ? { from: last.to, opening: last.closing } : {}), ...o });
    this.periods.push(s);
    return s;
  }
  /** Another version of a statement. Its balances are those of its own lines. */
  async again(s: Exported, lines: StatementLine[], opening = '0'): Promise<Exported> {
    const version = await exportStatement(this.w, lines, { from: s.from, to: s.to, opening });
    this.periods[this.periods.indexOf(s)] = version;
    return version;
  }
  /** What the comparison finds missing, and whether that is what the whole account says. */
  async missing(s: Exported, k = this.w.recon): Promise<string[]> {
    await assertComparisons(this.w.book);
    const r = await compareStatement(this.w, s, k);
    await assertComparisons(this.w.book);
    return missingIn(r);
  }
}
const missingIn = async (r: Compared): Promise<string[]> => (await admin.query<{ movement_ref: string }>(
  `SELECT movement_ref FROM vr.statement_break WHERE comparison_id = $1 AND kind = 'MISSING' ORDER BY movement_ref`,
  [r.comparison_id])).rows.map((x) => x.movement_ref);
/** Until the session waits for a lock, or has what it asked for without waiting. */
async function waitsOrHas(pid: number, asked: Promise<unknown>): Promise<void> {
  let has = false;
  asked.then(() => { has = true; }, () => { has = true; });
  while (!has && !await scalar<boolean>(
    `SELECT wait_event_type IS NOT DISTINCT FROM 'Lock' FROM pg_stat_activity WHERE pid = $1`, [pid])) await sleep(20);
}
const names = (...lines: (StatementLine | Settlement)[]) =>
  lines.map((l) => ('obligation_id' in l ? l.obligation_id : l.movement_ref)).sort();

describe('a comparison that goes on from the last one', () => {
  test('what no statement shows is missing in each one after it, until one shows it', async () => {
    const a = await Account.open();
    const [shown, never, late] = [await funded(a.w, '1000'), await funded(a.w, '70'), await disputed(a.w, '30')];
    assert.deepEqual(await a.missing(await a.next([shown])), names(never, late));
    assert.deepEqual(await a.missing(await a.next([])), names(never, late));
    const third = await a.next([late]);
    assert.deepEqual(await a.missing(third), names(never));
    assert.deepEqual(await a.missing(await a.next([])), names(never));
    // The statement that shows it is replaced by one that does not.
    assert.deepEqual(await a.missing(await a.again(third, [])), names(never, late));
    assert.deepEqual(await a.missing(a.periods[3]!), names(never, late));
    await assertBookIntegrity(a.w.book);
  });

  test('what the kernel hears of after a period, and before its comparison, is asked of the next one', async () => {
    const a = await Account.open();
    const first = await a.next([await funded(a.w, '1000')]);
    const [between, shown] = [await funded(a.w, '20'), await disputed(a.w, '10')];
    assert.deepEqual(await a.missing(first), []);
    // Compared again, it finds the same and writes nothing, and the next one still begins where it has to.
    assert.equal((await compareStatement(a.w, first)).replayed, true);
    const second = await a.next([shown]);
    const third = await a.next([]);
    assert.deepEqual(await a.missing(second), names(between));
    assert.deepEqual(await a.missing(third), names(between));
  });

  test('periods are compared in any order', async () => {
    const a = await Account.open();
    const lost: StatementLine[] = [];
    for (let i = 0; i < 4; i++) {
      const shown = await funded(a.w, `${100 + i}`);
      lost.push(await funded(a.w, `${10 + i}`));
      await a.next([shown]);
    }
    for (const n of [3, 0, 2, 1, 3, 2]) assert.deepEqual(await a.missing(a.periods[n]!), names(...lost.slice(0, n + 1)), `period ${n}`);
  });

  test('a statement that comes in again counts for every period after it', async () => {
    const a = await Account.open();
    const lines = [await funded(a.w, '1000'), await funded(a.w, '500')];
    const first = await a.next(lines);
    assert.deepEqual(await a.missing(first), []);
    for (let i = 0; i < 3; i++) assert.deepEqual(await a.missing(await a.next([await funded(a.w, '5')])), []);
    // Nobody has compared the new version of the first period yet, and the last one knows what it lacks.
    const without = await a.again(first, [lines[1]!]);
    assert.deepEqual(await a.missing(a.periods[3]!), names(lines[0]!));
    assert.deepEqual(await a.missing(a.periods[1]!), names(lines[0]!));
    assert.deepEqual(await a.missing(without), names(lines[0]!));
    // It comes in a third time, as it was at first.
    await a.again(without, lines);
    for (const n of [2, 3, 0, 1]) assert.deepEqual(await a.missing(a.periods[n]!), [], `period ${n}`);
    // The last one comes in again without its line, and nobody compares it before the next one.
    await a.again(a.periods[3]!, []);
    assert.equal((await a.missing(await a.next([]))).length, 1);
  });

  test('what the bank received and the processor never sent is missing until a statement shows it, also what came after the '
     + 'period', async () => {
    const a = await Account.open();
    const before = [await funded(a.w, '10000')];
    const [early, inParts, afterwards] = [await commitSettlement(a.w, '400'), await commitSettlement(a.w, '300'), await commitSettlement(a.w, '200')];
    await received(a.w, early, '400');
    await received(a.w, inParts, '100');
    const first = await a.next([...before, sent(inParts, '100')]);
    await received(a.w, inParts, '50');
    await received(a.w, afterwards, '200');
    assert.deepEqual(await a.missing(first), names(early));
    const second = await a.next([]);
    assert.deepEqual(await a.missing(second), names(early, inParts, afterwards));
    const third = await a.next([sent(early, '400'), sent(inParts, '200')]);
    assert.deepEqual(await a.missing(third), names(afterwards));
    await received(a.w, inParts, '150');
    assert.deepEqual(await a.missing(await a.next([sent(afterwards, '200')])), []);
    await assertBookIntegrity(a.w.book);
  });

  test('what came back of a settlement had left the account: until a statement shows that, the settlement is missing', async () => {
    const a = await Account.open();
    const f = await financeFor(a.w.tenant);
    const funds = await funded(a.w, '1000');
    const [shown, never] = [await commitSettlement(a.w, '400'), await commitSettlement(a.w, '300')];
    const first = await a.next([funds, sent(shown, '400')]);
    const cameBack = async (s: Settlement, amount: string): Promise<StatementLine> => {
      const movementRef = `back-${uid()}`;
      await returnSettlement(a.w, f, s.obligation_id, amount, { movementRef });
      return line(movementRef, 'SETTLEMENT_REVERSAL', 'CREDIT', amount, s.obligation_id);
    };
    const returned = [await cameBack(shown, '400'), await cameBack(never, '300')];
    // Both came back after the first period, and it was compared after that.
    assert.deepEqual(await a.missing(first), []);
    assert.deepEqual(await a.missing(await a.next(returned)), names(never));
    assert.deepEqual(await a.missing(await a.next([])), names(never));
    assert.deepEqual(await a.missing(await a.next([sent(never, '300')])), []);
    await assertBookIntegrity(a.w.book);
  });

  test('a period that has not ended goes on taking in what the kernel hears of, whenever it was compared', async () => {
    const a = await Account.open();
    const shown = await funded(a.w, '100');
    const to = new Date(Date.now() + 3_600_000).toISOString();
    const open = await a.next([shown], { to, collectedAt: await dbTime() });
    const r = await compareStatement(a.w, open);
    assert.deepEqual([r.state, r.gaps, r.breaks], ['INCOMPLETE', ['PERIOD_OPEN'], 0]);
    const heard = await funded(a.w, '40');
    assert.deepEqual(await a.missing(open), names(heard));
  });

  test('a comparison that could not see a movement yet leaves it to the next one', async () => {
    const a = await Account.open();
    const to = new Date(Date.now() + 3_600_000).toISOString();
    const open = await a.next([await funded(a.w, '100')], { to, collectedAt: await dbTime() });
    let heard: StatementLine | undefined;
    // What the transaction sees is fixed before the movement is recorded, and the command runs after it.
    const old = await bound('reconciliation', a.w.tenant, null, {
      isolation: 'REPEATABLE READ',
      beforeCommand: async (client) => {
        await client.query('SELECT pg_current_snapshot()');
        heard ??= await funded(a.w, '40');
      },
    });
    const r = await compareStatement(a.w, open, old);
    assert.deepEqual([r.gaps, await missingIn(r)], [['PERIOD_OPEN'], []]);
    assert.deepEqual(await a.missing(open), names(heard!));
  });

  test('whoever writes a movement, a statement or an allocation waits for the book before it takes its number', async () => {
    const a = await Account.open();
    const lines = [await funded(a.w, '1000')];
    const settled = await commitSettlement(a.w, '100');
    await received(a.w, settled, '50');
    await a.next(lines);
    // Rows that no command writes, while another transaction has the book. Whatever this one numbers in the meantime comes first.
    const copies = {
      external_movement: `jsonb_build_object('movement_ref', 'by-hand')`,
      discharge: `jsonb_build_object('discharge_id', gen_random_uuid(), 'allocation_key', 'by-hand')`,
      statement: `jsonb_build_object('statement_id', gen_random_uuid(), 'export_ref', 'by-hand', 'version', 2)`,
    };
    for (const [table, other] of Object.entries(copies)) {
      const [holder, writer] = [await admin.connect(), await admin.connect()];
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM vr.book WHERE book_id = $1 FOR UPDATE', [a.w.book]);
        await writer.query('BEGIN');
        const { rows: [me] } = await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        const written = writer.query<{ db_seq: string }>(`
          INSERT INTO vr.${table} SELECT (jsonb_populate_record(x, ${other})).* FROM vr.${table} x WHERE x.tenant_id = $1 LIMIT 1
          RETURNING db_seq`, [a.w.tenant]);
        await waitsOrHas(me!.pid, written);
        const { rows: [drawn] } = await holder.query<{ n: string }>(`SELECT nextval('vr.db_sequence') AS n`);
        await holder.query('COMMIT');
        const theirs = (await written).rows[0]!.db_seq;
        assert.ok(BigInt(theirs) > BigInt(drawn!.n), `a row of vr.${table} that comes later has the smaller number`);
      } finally {
        for (const c of [holder, writer]) {
          await c.query('ROLLBACK').catch(() => undefined);
          c.release();
        }
      }
    }
  });

  test('a comparison that does not say how far it saw, or where the next one begins, is refused', async () => {
    const a = await Account.open();
    const s = await a.next([]);
    const { comparison_id } = await compareStatement(a.w, s);
    const copy = (seenUntil: string, openFrom: string) => admin.query(
      `INSERT INTO vr.statement_comparison (tenant_id, book_id, statement_id, run_no, gaps, break_count, froze, result_hash, seen_until, open_from)
       SELECT tenant_id, book_id, statement_id, 2, gaps, break_count, froze, result_hash, ${seenUntil}, ${openFrom}
         FROM vr.statement_comparison WHERE comparison_id = $1`, [comparison_id]);
    for (const [seen, open] of [['NULL', 'open_from'], ['seen_until', 'NULL'], ['seen_until', 'seen_until + 2']] as const) {
      await rejectsWith(copy(seen, open), '23514', /statement_comparison_goes_on/);
    }
    await copy('seen_until', 'seen_until + 1');
  });
});

const BASE_SEED = Number(process.env.VR_MODEL_SEED ?? 20261227);
const RUNS = Number(process.env.VR_MODEL_RUNS ?? 6);
const STEPS = Number(process.env.VR_MODEL_STEPS ?? 45);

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

/** What can happen between a processor, a bank and the kernel, in any order. Returns what happened. */
async function story(seed: number, steps: string[]): Promise<Set<string>> {
  const rnd = mulberry32(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const a = await Account.open();
  const seen = new Set<string>();
  const waiting: StatementLine[] = [await funded(a.w, '100000')];
  const settlements = [];
  for (const amount of [600, 500, 400]) settlements.push({ s: await commitSettlement(a.w, `${amount}`), toSend: amount, toArrive: amount });
  const shownBy = new Map<Exported, StatementLine[]>();
  const some = (chance: number) => {
    const taken = waiting.filter(() => rnd() < chance);
    for (const l of taken) waiting.splice(waiting.indexOf(l), 1);
    return taken;
  };
  for (let i = 0; i < STEPS; i++) {
    const roll = a.periods.length === 0 ? 0.6 : rnd();
    if (roll < 0.3) {
      steps.push('a movement');
      waiting.push(rnd() < 0.7 ? await funded(a.w, `${10 + i}`) : await disputed(a.w, `${10 + i}`));
    } else if (roll < 0.4) {
      const x = pick(settlements);
      const amount = Math.min(100 * (1 + Math.floor(rnd() * 3)), x.toArrive);
      if (amount === 0) continue;
      steps.push('the bank receives');
      x.toArrive -= amount;
      await received(a.w, x.s, `${amount}`);
    } else if (roll < 0.5) {
      const x = pick(settlements);
      if (x.toSend === 0) continue;
      steps.push('the processor sends');
      const amount = rnd() < 0.5 ? x.toSend : 100;
      x.toSend -= amount;
      waiting.push(sent(x.s, `${amount}`));
    } else if (roll < 0.68) {
      steps.push('a statement');
      const lines = some(0.7);
      if (rnd() < 0.1) lines.push(line(`stray-${uid()}`, 'FEE', 'DEBIT', '1'));
      shownBy.set(await a.next(lines), lines);
    } else if (roll < 0.76) {
      const s = pick(a.periods);
      const lines = shownBy.get(s)!;
      const lost = lines.filter(() => rnd() < 0.4);
      const now = [...lines.filter((l) => !lost.includes(l)), ...some(0.2)];
      steps.push(`statement ${a.periods.indexOf(s)} again`);
      waiting.push(...lost);
      shownBy.set(await a.again(s, now), now);
    } else {
      const n = rnd() < 0.6 ? a.periods.length - 1 : Math.floor(rnd() * a.periods.length);
      steps.push(`comparison ${n}`);
      const found = await a.missing(a.periods[n]!);
      for (const name of found) seen.add(settlements.some((x) => x.s.obligation_id === name) ? 'a settlement is missing' : 'a movement is missing');
      if (n < a.periods.length - 1) seen.add('an earlier period is compared');
      if (found.length === 0) seen.add('nothing is missing');
    }
    const { rows: [goes] } = await admin.query<{ on: number; anew: number }>(`
      SELECT count(*) FILTER (WHERE (vr.comparison_that_holds(x)).comparison_id IS NOT NULL)::int AS on,
             count(*) FILTER (WHERE (vr.comparison_that_holds(x)).comparison_id IS NULL
                                AND EXISTS (SELECT 1 FROM vr.statement_comparison k WHERE k.book_id = x.book_id))::int AS anew
        FROM vr.statement x WHERE x.statement_id = ANY ($1)`, [a.periods.map((s) => s.statement_id)]);
    if (goes!.on > 0) seen.add('a comparison goes on');
    if (goes!.anew > 0) seen.add('a comparison begins anew');
  }
  await assertBookIntegrity(a.w.book);
  return seen;
}

test(`${RUNS} seeded stories of ${STEPS} steps: a comparison finds what the whole account shows, whatever came in between`, async (t) => {
  const seen = new Set<string>();
  await Promise.all(Array.from({ length: RUNS }, (_, i) => t.test(`seed ${BASE_SEED + i}`, async () => {
    const steps: string[] = [];
    try {
      for (const s of await story(BASE_SEED + i, steps)) seen.add(s);
    } catch (err) {
      (err as Error).message += `\nseed ${BASE_SEED + i}, steps: ${steps.join(', ')}`;
      throw err;
    }
  })));
  // The stories of the default seed reach every case; those of another one may miss some.
  if (BASE_SEED === 20261227) {
    assert.deepEqual([...seen].sort(), ['a comparison begins anew', 'a comparison goes on', 'a movement is missing', 'a settlement is missing',
                                        'an earlier period is compared', 'nothing is missing']);
  }
});
