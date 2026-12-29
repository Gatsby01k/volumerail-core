// Everything at once: merchants ask for payouts at a rate, and all that follows from each happens beside it, until its
// result, its fee, its notifications and its line in a statement. declared.test.ts runs the load that the foundation
// declares, and tests/postgres/load.test.ts a few seconds of it that no clock judges.
//
// The clock of a payout starts when it was due, not when it could begin: a queue counts.

import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setTimeout as timer } from 'node:timers/promises';
import type pg from 'pg';
import { FakeProcessorV1 } from '../../adapters/fake-processor/v1.ts';
import { EvidenceWorker } from '../../modules/execution/evidence.ts';
import { LAST_SENDS, send, type ClosedKey, type DispatchStore, type LastKey, type Left, type SentAs } from '../../modules/execution/sender.ts';
import type { Command, Kernel } from '../../modules/finance/kernel.ts';
import { deliverOnce } from '../../modules/notifications/worker.ts';
import { FakeProcessor, type Course, type Delivery } from '../contract/fake-processor.ts';
import {
  adminFor, assertBookIntegrity, beneficiary, bound, compareStatement, copyDatabase, dbTime, dispatch, executed, exportStatement, fee,
  merchantWorld, nonZero, notificationChannel, payout, prefund, scalar, sleep, uid,
  type Accepted, type BookOfWork, type MerchantWorld, type Position, type StatementLine,
} from '../postgres/harness.ts';
import { ADD_UP_BALANCES, moment, repeat } from '../postgres/history.ts';

export interface Environment {
  /** Payouts a second that all merchants together ask for, how many times as many in the burst, and the seconds of both. */
  rate: number; burst: number; seconds: number; burstSeconds: number;
  /** Merchants that ask, each with one book at a processor of its own. */
  books: number;
  /** Hours that each of them has behind it, with 25 payouts and a statement each. */
  hours: number;
  /** Merchants that have worked for an hour and are quiet. */
  neighbours: number;
  /** Seconds between two statements of an account. */
  statementEvery: number;
  /** Sessions that each program opens at most for each of its logins. */
  sessions: number;
  /** What a commit waits for a disk, in milliseconds. The data of the test server is in memory. */
  commit: number;
}

export interface Outcome {
  payouts: number;
  /** The most sessions that all programs had open at one time. */
  sessions: number;
  /** What each book had before, and the size of the database, in megabytes. */
  history: number; size: number;
  /** Milliseconds in rising order, by what was measured: each command under its name, and a few that are not one command. */
  times: Map<string, number[]>;
  commands: number;
  /** How long commands waited for a lock: 0 for one that did not. */
  locks: number[]; waits: number;
  /** From the first payout until nothing was left to do, and from the last acknowledgement on, in milliseconds. */
  took: number; after: number;
  /** The most money, in minor units, of which nobody knew at one time whether it had left. */
  doubt: number;
  statements: number;
}

const HOURLY = 25;
const AT_A_TIME = 4; // payouts that one book sends, and callbacks that it takes, beside each other
const SECRETS = new Map([['key-2026-12', 'a key of the load test']]);

/** What the processor does with every fifty payouts: two are rejected, one is decided later, and of one the answer is lost. */
const course = (n: number): Course => (n % 25 === 7 ? { payment: 'rejected' } : n % 50 === 18 ? { payment: 'pending', fee: 3n }
  : n % 50 === 31 ? { answer: 'lost', fee: 3n } : { fee: 3n });

/** The value below which this share of them lies, of numbers in rising order. */
export const at = (sorted: number[], share: number): number => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * share) - 1)] ?? 0;

class Notes implements DispatchStore {
  private readonly keys = new Map<string, LastKey>();
  private readonly sends = new Map<string, Left[]>();
  async keep(): Promise<void> { /* no sender dies here */ }
  async lastKey(i: string): Promise<LastKey | null> { return this.keys.get(i) ?? null; }
  async writeKey(i: string, key: string, last: string | null): Promise<boolean> {
    const before = this.keys.get(i);
    if ((before?.key ?? null) !== last) return false;
    this.keys.set(i, { key, used: false, left: before?.left ?? false, closed: false });
    return true;
  }
  async useKey(i: string, key: string, as: SentAs): Promise<boolean> {
    const k = this.keys.get(i)!;
    if (k.key !== key || k.used) return false;
    if (!k.left) {
      this.sends.set(as.perimeter_id, [...(this.sends.get(as.perimeter_id) ?? []).slice(1 - LAST_SENDS), { kind: as.kind, id: i, epoch: as.epoch }]);
    }
    return k.used = k.left = true;
  }
  /** The processor takes every request, and an hour is not long enough to close one. */
  async notTaken(): Promise<void> { throw new Error('the processor of this run refuses nothing'); }
  async closeKeys(): Promise<ClosedKey[]> { throw new Error('nothing is closed in this run'); }
  /** These books lose nothing, so nobody asks for what left before the last ones. */
  async lastLeft(perimeter: string, most: number, skip: number): Promise<Left[]> {
    const all = this.sends.get(perimeter) ?? [];
    const end = Math.max(0, all.length - skip);
    return all.slice(Math.max(0, end - most), end);
  }
}

/** One hour of a merchant in which everything goes out again that came in, so that the hours before it can be just like it. */
async function anHour(w: MerchantWorld, db: pg.Pool, payouts: number): Promise<string> {
  await prefund(w, String(103 * payouts));
  const beneficiaries = await Promise.all(Array.from({ length: 5 }, () => beneficiary(w)));
  await Promise.all(beneficiaries.map(async (b, k) => {
    for (let i = k; i < payouts; i += beneficiaries.length) {
      const p = await payout(w, { amount: '100', feeCap: '3', beneficiary: b });
      await dispatch(w, p.instruction_id);
      await executed(w, p.provider_execution_id, '100');
      await fee(w, p.provider_execution_id, '3');
    }
  }));
  const to = await dbTime(db);
  const from = await scalar<string>(
    `SELECT to_char($1::timestamptz AT TIME ZONE 'UTC' - interval '1 hour', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`, [to], db);
  const lines = (await db.query<{ movement_ref: string; event_type: StatementLine['event_type']; direction: StatementLine['direction'];
                                  amount: string; related_ref: string | null }>(
    `SELECT movement_ref, event_type, direction, amount::text, related_ref FROM vr.recorded_movement WHERE perimeter_id = $1`,
    [w.perimeter])).rows.map(({ related_ref, ...l }) => (related_ref === null ? l : { ...l, related_ref }));
  assert.equal((await compareStatement(w, await exportStatement(w, lines, { from, to, db }))).state, 'MATCHED');
  return to;
}

interface Book {
  w: MerchantWorld; processor: FakeProcessor; adapter: FakeProcessorV1; worker: EvidenceWorker; notes: Notes; notifier: Kernel;
  beneficiaries: string[]; due: Map<string, number>; asked: number; shown: string; statements: number;
  /** Payouts to send, and callbacks to take. */
  queue: string[]; heard: Delivery[];
}

async function open(w: MerchantWorld, shown: string, database: string, measured: (k: Kernel) => Kernel): Promise<Book> {
  const account = await scalar<string>('SELECT processor_account_ref FROM vr.funding_perimeter WHERE perimeter_id = $1', [w.perimeter],
    adminFor(database));
  const processor = new FakeProcessor(account);
  let n = 0;
  processor.usual = () => course(n++);
  await notificationChannel(w.tenant, 'load', ['order.reserved', 'order.executed', 'order.not_executed'], { database });
  const notifier = await bound('reconciliation', w.tenant, null, {}, 2, database);
  for (const k of [w.api, w.gateway, w.evidence, w.recon, w.ops, notifier]) measured(k);
  const b: Book = {
    w, processor, adapter: new FakeProcessorV1(processor, { account, asset: 'FIAT:GHS', keys: new Map(processor.keys) }),
    worker: new EvidenceWorker(w.evidence, w.recon, { perimeter_id: w.perimeter, account_ref: account }), notes: new Notes(), notifier,
    beneficiaries: [], due: new Map(), asked: 0, shown, statements: 0, queue: [], heard: [],
  };
  processor.deposit(10n ** 12n);
  await b.worker.take(processor.callbacks().flatMap((d) => b.adapter.received(d.headers, d.body)));
  b.beneficiaries = await Promise.all(Array.from({ length: 20 }, () => beneficiary(w)));
  return b;
}

/** The processor's statement of everything since the last one. */
async function statement(b: Book): Promise<void> {
  const to = new Date().toISOString();
  const { compared } = await b.worker.statement(await b.adapter.statement(b.shown, to));
  assert.deepEqual([compared.state, compared.gaps], ['MATCHED', []]);
  b.shown = to;
  b.statements++;
}

export async function load(e: Environment): Promise<Outcome> {
  const database = await copyDatabase('vr_load');
  const db = adminFor(database);
  await db.query(`ALTER DATABASE ${database} SET commit_delay = ${e.commit * 1000}`);
  await db.query(`ALTER DATABASE ${database} SET commit_siblings = 0`);
  const worlds = (n: number): Promise<MerchantWorld[]> => Promise.all(Array.from({ length: n }, () => merchantWorld({ database, poolMax: e.sessions })));

  // The merchants around, and the hours before.
  const begun = await moment(db);
  if (e.neighbours > 0) await anHour((await worlds(1))[0]!, db, 5);
  if (e.neighbours > 1) await repeat(db, [[begun, await moment(db)]], e.neighbours - 1);
  const own = await worlds(e.books);
  const since = await moment(db);
  const shown = await Promise.all(own.map((w) => anHour(w, db, HOURLY)));
  if (e.hours > 1) await repeat(db, [[since, await moment(db)]], e.hours - 1, { hours: 1 });
  await db.query(ADD_UP_BALANCES);
  await db.query('VACUUM ANALYZE');
  const { size, history } = (await db.query<{ size: number; history: number }>(`SELECT (pg_database_size(current_database()) / 1048576)::int
    AS size, (SELECT count(*)::int FROM vr.payment_order o WHERE o.book_id = $1) AS history`, [own[0]!.book])).rows[0]!;

  const times = new Map<string, number[]>();
  let measuring = false;
  const took = (what: string, ms: number): void => {
    if (measuring) times.get(what)?.push(ms) ?? times.set(what, [ms]);
  };
  /** Every call of this login is measured, with its wait for a connection. */
  const measured = (k: Kernel): Kernel => {
    const call = k.call.bind(k);
    k.call = async <T>(command: Command, args?: Parameters<Kernel['call']>[1]): Promise<T> => {
      const from = performance.now();
      try {
        const answer = await call<T>(command, args);
        if (command === 'recognize_observation') took(`${command} of ${(answer as { assertion: string }).assertion}`, performance.now() - from);
        return answer;
      } finally {
        took(command, performance.now() - from);
      }
    };
    return k;
  };
  const books = await Promise.all(own.map((w, i) => open(w, shown[i]!, database, measured)));

  /** What one merchant asks for. Each amount is another one, or the kernel holds a payment that looks like a repetition. */
  const ask = async (b: Book, due: number, phase: string): Promise<void> => {
    const n = b.asked++;
    const p = await b.w.api.call<Accepted>('accept_payout', [`idem-${uid()}`, `ref-${uid()}`, b.w.book, String(1_000 + n), '10',
      b.beneficiaries[n % b.beneficiaries.length]!, 900]);
    took(`a payout is accepted, ${phase}`, performance.now() - due);
    assert.equal(p.state, 'RESERVED');
    b.due.set(p.provider_execution_id, due);
    b.queue.push(p.instruction_id);
  };

  // The programs of each book. They run until they are told to stop.
  const end = new AbortController();
  const rest = (ms: number): Promise<void> => timer(ms, undefined, { signal: end.signal }).catch(() => undefined);
  const loop = async (pause: number, step: () => Promise<unknown>): Promise<void> => {
    while (!end.signal.aborted) if (await step() !== true) await rest(pause);
  };
  const programs = (b: Book): Promise<void>[] => [
    ...Array.from({ length: AT_A_TIME }, () => loop(5, async () => {
      const i = b.queue.shift();
      if (i !== undefined) assert.equal((await send(b.w.gateway, b.adapter, b.notes, i)).sent, true);
      return i !== undefined;
    })),
    ...Array.from({ length: AT_A_TIME }, () => loop(5, async () => {
      b.heard.push(...b.processor.callbacks());
      const d = b.heard.shift();
      for (const o of d ? b.adapter.received(d.headers, d.body) : []) {
        for (const t of await b.worker.take([o])) assert.ok((t.outcome === 'ACTED' || t.outcome === 'WAITS') && !t.failed, JSON.stringify(t));
        const due = b.due.get(o.provider_execution_id ?? '');
        if ((o.assertion === 'EXECUTED' || o.assertion === 'NO_EXECUTION') && due !== undefined) {
          took('a payout has its result', performance.now() - due);
        }
      }
      return d !== undefined;
    })),
    loop(1_000, async () => { await b.worker.retry(); }),
    loop(1_000, async () => b.processor.later()),
    loop(5_000, async () => { await b.worker.ask(b.adapter); }),
    loop(20, async () => (await deliverOnce(b.notifier, { send: async () => ({ status: 200 }) }, SECRETS, { limit: 100 })).length > 0),
    loop(e.statementEvery * 500, async () => { await rest(e.statementEvery * 500); if (!end.signal.aborted) await statement(b); }),
    loop(1_000, async () => { // the timers of operations, far more often than they would run
      await b.w.recon.call('check_statement_coverage', []);
      await b.w.recon.call('check_overdue_work', []);
      await b.w.recon.call('announce_late_work', [1, 2]); // and with a patience of two seconds, so that there is something to tell
      // Whoever looks after the books sees them as they are at one moment, while everything moves.
      const { books: [x] } = await b.w.ops.call<{ books: BookOfWork[] }>('work_queue', []);
      assert.deepEqual([x!.explained, x!.adds_up], [x!.not_available, true], 'the queue does not add up to the books');
    }),
    loop(100, async () => { // the merchant looks at a payment, at what it may still pay, at its money, and at what waits for it
      const o = await b.w.api.pool.query<{ order_id: string }>('SELECT order_id FROM vr.payment_order ORDER BY created_at DESC LIMIT 1');
      if (o.rows[0]) await b.w.api.call('payment_status', [o.rows[0].order_id]);
      await b.w.api.call('payout_headroom', [b.w.book, b.beneficiaries[0]!]);
      const { books: [x] } = await b.w.api.call<{ books: Position[] }>('merchant_position', []);
      const there = BigInt(x!.available) - BigInt(x!.missing);
      assert.equal(x!.spendable, String(x!.closed_by.length > 0 ? 0n : there), 'what can go out does not follow from what is available');
      await b.w.api.call('merchant_work', []);
      const today = new Date().toISOString().slice(0, 10);
      await b.w.api.call('merchant_fees', [`${today.slice(0, 8)}01`, today]);
      await b.w.api.call('payment_figures', [`${today.slice(0, 8)}01`, today]);
      await b.w.api.call('merchant_payments', [b.w.book, 'PAYOUT']);
    }),
  ];
  /** Nothing waits any more: every payout has its result and its fee, and every notification has arrived. */
  const done = async (): Promise<void> => {
    while (books.some((b) => b.queue.length > 0 || b.processor.payouts.size < b.asked) || await scalar<boolean>(`
      SELECT EXISTS (SELECT 1 FROM vr.execution_instruction i JOIN vr.reservation r USING (reservation_id)
                      WHERE i.book_id = ANY ($1) AND (i.terminal_at IS NULL OR r.fee_state = 'HELD'))
          OR EXISTS (SELECT 1 FROM vr.notification_delivery d WHERE d.tenant_id = ANY ($2) AND d.state = 'PENDING')`,
      [books.map((b) => b.w.book), books.map((b) => b.w.tenant)], db)) await sleep(20);
  };
  /** Looked at every few milliseconds: how long commands wait for a lock, and now and then the oldest work and the doubt. */
  const waits = new Map<string, number>();
  let doubt = 0;
  let sessions = 0;
  const watch = async (): Promise<void> => {
    for (let n = 0; measuring; n++) {
      const { rows } = await db.query<{ wait: string; ms: number }>(
        `SELECT pid || ' ' || waitstart AS wait, (extract(epoch FROM clock_timestamp() - waitstart) * 1000)::float8 AS ms
           FROM pg_locks WHERE NOT granted AND waitstart IS NOT NULL`);
      for (const r of rows) waits.set(r.wait, r.ms);
      if (n % 100 === 0) {
        const { rows: [r] } = await db.query<{ oldest: number; doubt: string; sessions: number }>(`
          SELECT greatest((extract(epoch FROM clock_timestamp() - (SELECT min(d.next_attempt_at) FROM vr.notification_delivery d
                                                                    WHERE d.state = 'PENDING')) * 1000)::float8, 0) AS oldest,
                 (SELECT coalesce(sum(i.amount), 0) FROM vr.execution_instruction i WHERE i.state = 'UNKNOWN')::text AS doubt,
                 (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database()) AS sessions`);
        took('the oldest notification that is due', r!.oldest ?? 0);
        doubt = Math.max(doubt, Number(r!.doubt));
        sessions = Math.max(sessions, r!.sessions);
      }
      await sleep(2);
    }
  };

  const started = books.flatMap(programs);
  const failed = Promise.race(started.map((p) => p.then(() => new Promise<never>(() => undefined))));
  measuring = true;
  const watched = watch();

  // Open loop: a payout is asked for when it is due, whether or not the ones before have been answered.
  const from = performance.now() + 100;
  const plan: { due: number; phase: string }[] = [];
  const before = (e.seconds - e.burstSeconds) / 2;
  let begins = from;
  for (const [phase, rate, seconds] of [['at the usual rate', e.rate, before], ['in the burst', e.rate * e.burst, e.burstSeconds],
    ['at the usual rate', e.rate, before]] as const) {
    for (let i = 0; i < Math.round(rate * seconds); i++) plan.push({ due: begins + (i / rate) * 1000, phase });
    begins += seconds * 1000;
  }
  const asked: Promise<void>[] = [];
  for (const [i, { due, phase }] of plan.entries()) {
    const wait = due - performance.now();
    if (wait > 0) await Promise.race([failed, sleep(wait)]);
    asked.push(ask(books[i % books.length]!, due, phase));
  }
  await Promise.race([failed, Promise.all(asked)]);
  const last = performance.now();
  await Promise.race([failed, done()]);
  const finished = performance.now();
  measuring = false;
  end.abort();
  await Promise.all([watched, ...started]);

  // Nothing was lost, doubled or left open, and the processor's books agree.
  await Promise.all(books.map(async (b) => {
    await statement(b);
    assert.equal(b.processor.arrivals.length, b.asked, 'a request left more than once, or not at all');
    assert.equal(b.processor.payouts.size, b.asked);
    const left = await nonZero(b.w.book, db);
    assert.deepEqual([left.P100, Object.keys(left).sort()], [b.processor.balance, ['M200', 'P100']]);
    const { books: [x] } = await b.w.ops.call<{ books: BookOfWork[] }>('work_queue', []);
    assert.deepEqual(x!.items, [], 'something still waits');
    await assertBookIntegrity(b.w.book, db, 3);
  }));

  for (const t of times.values()) t.sort((a, b) => a - b);
  const commands = [...times].filter(([k]) => !k.includes(' ')).reduce((n, [, t]) => n + t.length, 0);
  return {
    payouts: plan.length, sessions, history, size, times, commands, waits: waits.size, doubt, took: finished - from, after: finished - last,
    locks: [...waits.values(), ...new Array<number>(Math.max(0, commands - waits.size)).fill(0)].sort((a, b) => a - b),
    statements: books.reduce((n, b) => n + b.statements, 0),
  };
}
