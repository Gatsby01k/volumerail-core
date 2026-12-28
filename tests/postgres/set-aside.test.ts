// A processor that takes the money of a payment when the request arrives and gives it back if the payment fails (0066). Its statement
// has a debit for a payment that may still fail. That line is no evidence of an execution, and no difference as long as it is about a
// payment that was sent from here. What a comparison has to find is defined in the harness, from every line and every payment of the
// account (assertComparisons), and every other test of statements asks the same.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  admin, anotherAccount, assertBookIntegrity, assertComparisons, behindTheTriggers, compareStatement, dispatch, executed, executedPayout,
  exportStatement, merchantWorld, nonZero, notExecuted, observe, payout, rejectsWith, row, scalar, sleep, uid, uuid,
  type Accepted, type Compared, type Exported, type MerchantWorld, type Position, type StatementLine,
} from './harness.ts';

type Named = Pick<Accepted, 'provider_execution_id'>;
const line = (movement_ref: string, event_type: string, direction: StatementLine['direction'], amount: string, related_ref?: string):
  StatementLine => ({ movement_ref, event_type, direction, amount, ...(related_ref === undefined ? {} : { related_ref }) });
const aside = (p: Named, amount: string, ref = `aside-${uid()}`) => line(ref, 'SET_ASIDE', 'DEBIT', amount, p.provider_execution_id);
const back = (p: Named, amount: string, ref = `back-${uid()}`) => line(ref, 'SET_ASIDE_RETURNED', 'CREDIT', amount, p.provider_execution_id);

type Break = Record<string, string | number | boolean | null>;
/** The breaks of a comparison: only the columns that say something, in the order of the lines. */
const breaksOf = async (c: Pick<Compared, 'comparison_id'>): Promise<Break[]> => (await admin.query<{ b: Break }>(
  `SELECT jsonb_strip_nulls(to_jsonb(b) - ARRAY['comparison_id', 'break_no', 'tenant_id', 'known']) AS b FROM vr.statement_break b
    WHERE comparison_id = $1 ORDER BY line_no, movement_ref`, [c.comparison_id])).rows.map((r) => r.b);
const says = (c: Compared) => [c.state, c.breaks];
const MATCHED = ['MATCHED', 0];

/** A merchant with 1000 in its account, and the statements of that account, one period after another. */
class Account {
  readonly w: MerchantWorld;
  /** The line of the money that the merchant funded. */
  readonly funds: StatementLine;
  readonly periods: Exported[] = [];
  constructor(w: MerchantWorld, funds: StatementLine) {
    this.w = w;
    this.funds = funds;
  }
  static async open(amount = '1000'): Promise<Account> {
    const w = await merchantWorld();
    const funds = line(`prefund-${uid()}`, 'PREFUND_RECEIPT', 'CREDIT', amount);
    await w.recon.call('recognize_prefund', [await observe(w, { assertion: 'PREFUND_RECEIPT', amount, movementRef: funds.movement_ref })]);
    return new Account(w, funds);
  }
  async sent(amount: string, outcome: 'ACKNOWLEDGED' | 'UNKNOWN' = 'ACKNOWLEDGED'): Promise<Accepted> {
    const p = await payout(this.w, { amount });
    await dispatch(this.w, p.instruction_id, outcome);
    return p;
  }
  /** The processor says that a payment failed, so many minutes ago. */
  async fails(p: Accepted, minutes = 0): Promise<void> {
    await notExecuted(this.w, p.provider_execution_id);
    await this.earlier(p, minutes);
  }
  async earlier(p: Accepted, minutes: number): Promise<void> {
    await behindTheTriggers(`UPDATE vr.execution_instruction SET created_at = created_at - x.t, terminal_at = terminal_at - x.t,
        dispatch_committed_at = dispatch_committed_at - x.t FROM (SELECT make_interval(mins => $2) AS t) x WHERE instruction_id = $1`,
      [p.instruction_id, minutes]);
  }
  /** The statement of everything since the last one. */
  async next(...lines: StatementLine[]): Promise<Exported> {
    const last = this.periods.at(-1);
    const s = await exportStatement(this.w, lines, last ? { from: last.to, opening: last.closing } : {});
    this.periods.push(s);
    return s;
  }
  /** Another version of a statement. */
  async again(s: Exported, ...lines: StatementLine[]): Promise<Exported> {
    const version = await exportStatement(this.w, lines, { from: s.from, to: s.to });
    this.periods[this.periods.indexOf(s)] = version;
    return version;
  }
  /** What the comparison finds, which is what the whole account says. */
  async compare(s: Exported): Promise<Compared> {
    await assertComparisons(this.w.book);
    const c = await compareStatement(this.w, s);
    await assertComparisons(this.w.book);
    return c;
  }
  async shows(...lines: StatementLine[]): Promise<Compared> { return this.compare(await this.next(...lines)); }
  /** What the merchant is told of a payment. */
  async status(p: Accepted): Promise<string> {
    const s = await this.w.api.call<{ execution_status: string; reconciliation_status: string; next_action: string; may_pay_again: boolean;
                                      observed: { set_aside: string } }>('payment_status', [p.order_id]);
    assert.equal(s.may_pay_again, s.next_action === 'NEW_PAYMENT');
    return `${s.execution_status}, ${s.reconciliation_status}: ${s.next_action}, ${s.observed.set_aside} set aside`;
  }
  /** The balance that the processor has confirmed, and what it is already without. */
  async confirmed(): Promise<[balance: string, set_aside: string | undefined]> {
    const { books } = await this.w.api.call<{ books: Position[] }>('merchant_position', []);
    const { balance, set_aside } = books.find((b) => b.book_id === this.w.book)!.confirmed!;
    return [balance, set_aside];
  }
  async stopped(): Promise<string | null> {
    return scalar<string | null>('SELECT restriction_reason FROM vr.book WHERE book_id = $1', [this.w.book]);
  }
}

describe('money that the processor sets aside', { concurrency: 4 }, () => {
  test('for a payment on its way it is explained and nothing is posted: the payment waits for its result and does not go out again', async () => {
    const a = await Account.open();
    const p = await a.sent('300', 'UNKNOWN');
    const books = await nonZero(a.w.book);
    await a.w.gateway.call('authorize_send', [p.instruction_id]); // nothing says yet that the first request arrived
    assert.deepEqual(says(await a.shows(a.funds, aside(p, '300'))), MATCHED);
    assert.deepEqual([await nonZero(a.w.book), await a.stopped()], [books, null]);
    assert.equal(await a.status(p), 'UNKNOWN, PENDING: AWAIT_RESULT, 300 set aside');
    await rejectsWith(a.w.gateway.call('authorize_send', [p.instruction_id]), 'VR412', /reported for this payment already: it is not sent/);
    assert.deepEqual(await a.confirmed(), ['700', '300']);
    await assertBookIntegrity(a.w.book);
  });

  test('the execution names the line that took the money: they are one debit, whichever came first', async () => {
    for (const first of ['the statement', 'the callback']) {
      const a = await Account.open();
      const p = await a.sent('300');
      const taken = aside(p, '300');
      const heard = () => executed(a.w, p.provider_execution_id, '300', { movementRef: taken.movement_ref });
      if (first === 'the callback') await heard();
      const s = await a.next(a.funds, taken);
      assert.deepEqual(says(await a.compare(s)), MATCHED, first);
      if (first === 'the statement') {
        await heard();
        assert.deepEqual(says(await a.compare(s)), MATCHED, first);
      }
      assert.equal(await a.status(p), 'EXECUTED, MATCHED: NONE, 0 set aside', first);
      assert.deepEqual([await nonZero(a.w.book), await a.confirmed()], [{ P100: 700n, M200: 700n }, ['700', '0']], first);
      assert.deepEqual(says(await a.shows()), MATCHED, first);
      await assertBookIntegrity(a.w.book);
    }
  });

  test('money that comes back ends the payment: the statement is not compared before that is recognised, and then the debt may be '
     + 'paid again', async () => {
    const a = await Account.open();
    const p = await a.sent('300');
    const s = await a.next(a.funds, aside(p, '300'), back(p, '300'));
    const failed = await observe(a.w, { source: 'STATEMENT', assertion: 'NO_EXECUTION', providerExecutionId: p.provider_execution_id });
    await rejectsWith(compareStatement(a.w, s), 'VR412', new RegExp(`evidence of ${p.provider_execution_id}, which this statement shows, is open`));
    await a.w.recon.call('recognize_no_execution', [failed]);
    assert.deepEqual(says(await a.compare(s)), MATCHED);
    assert.equal(await a.status(p), 'NOT_EXECUTED, PENDING: NEW_PAYMENT, 0 set aside');
    assert.deepEqual([await nonZero(a.w.book), await a.confirmed()], [{ P100: 1000n, M200: 1000n }, ['1000', '0']]);
    // The first statement that begins after the failure settles it.
    for (let i = 0; i < 2; i++) assert.deepEqual(says(await a.shows()), MATCHED);
    assert.equal(await a.status(p), 'NOT_EXECUTED, MATCHED: NEW_PAYMENT, 0 set aside');
    // Another message about a payment that has failed already keeps nobody waiting.
    await observe(a.w, { source: 'CALLBACK', assertion: 'NO_EXECUTION', providerExecutionId: p.provider_execution_id });
    assert.deepEqual(says(await compareStatement(a.w, s)), MATCHED);
    await assertBookIntegrity(a.w.book);
  });

  test('evidence that a payment failed keeps only the statement waiting that shows its money back', async () => {
    const a = await Account.open();
    const [p, q] = [await a.sent('300'), await a.sent('200')];
    const s = await a.next(a.funds, aside(p, '300'), aside(q, '200'));
    await observe(a.w, { source: 'CALLBACK', assertion: 'NO_EXECUTION', providerExecutionId: p.provider_execution_id });
    assert.deepEqual(says(await compareStatement(a.w, s)), MATCHED);
    const t = await a.next(back(p, '300'));
    await rejectsWith(compareStatement(a.w, t), 'VR412', /which this statement shows, is open/);
    assert.deepEqual(says(await compareStatement(a.w, s)), MATCHED);
  });

  test('if the payment failed and the money does not come back, it is missing from the end of the period on, until a statement shows it', async () => {
    const a = await Account.open();
    const p = await a.sent('300');
    const taken = aside(p, '300');
    await a.fails(p, 30);
    // The two clocks may differ by an hour, and a callback can be faster than the line.
    assert.deepEqual(says(await a.shows(a.funds, taken)), MATCHED);
    assert.equal(await a.status(p), 'NOT_EXECUTED, PENDING: NEW_PAYMENT, 300 set aside');
    assert.deepEqual(await a.confirmed(), ['700', '300']);

    await a.earlier(p, 60);
    const missing = { kind: 'MISSING', movement_ref: taken.movement_ref, recorded_event_type: 'SET_ASIDE_RETURNED', recorded_direction: 'CREDIT',
                      recorded_amount: 300, recorded_related_ref: p.provider_execution_id };
    const c = await a.shows();
    assert.deepEqual([says(c), c.new_breaks, c.froze, await breaksOf(c)], [['BREAKS', 1], 1, true, [missing]]);
    assert.equal(await a.stopped(), 'statement_breaks');
    assert.equal(await a.status(p), 'NOT_EXECUTED, CONFLICT: INVESTIGATE, 300 set aside');
    assert.deepEqual(await a.confirmed(), ['700', '300'], 'the claim is whole again, and the balance is still without it');
    const known = await a.shows();
    assert.deepEqual([says(known), known.new_breaks, await breaksOf(known)], [['BREAKS', 1], 0, [missing]]);

    assert.deepEqual(says(await a.shows(back(p, '300'))), MATCHED);
    assert.deepEqual([await a.status(p), await a.confirmed()], ['NOT_EXECUTED, MATCHED: NEW_PAYMENT, 0 set aside', ['1000', '0']]);
    await assertBookIntegrity(a.w.book);
  });

  test('a line that no payment explains is a difference, and says what the books have instead', async () => {
    const a = await Account.open('10000');
    const other = await Account.open();
    const foreign = await other.sent('100');
    const held = await payout(a.w, { amount: '100' });
    const [more, twice, flying, never, less, returned] = [await a.sent('100'), await a.sent('100'), await a.sent('100'), await a.sent('100'),
                                                          await a.sent('100'), await a.sent('100')];
    for (const p of [never, less, returned]) await a.fails(p);
    const [paid, renamed, dearer] = [await executedPayout(a.w, '100'), await executedPayout(a.w, '100'), await executedPayout(a.w, '100')];
    const name = (provider_execution_id: string): Named => ({ provider_execution_id });
    const debit = (p: Named & { debit: string }) => ({ recorded_event_type: 'EXECUTED', recorded_direction: 'DEBIT', recorded_amount: 100,
                                                       recorded_related_ref: p.provider_execution_id });
    const ordered = (event: string, direction: string, p: Named) => ({ recorded_event_type: event, recorded_direction: direction, recorded_amount: 100,
                                                                       recorded_related_ref: p.provider_execution_id });
    type Wrong = Record<string, string | number>;
    const [UNRECORDED, MISSING] = [{ kind: 'UNRECORDED' }, { kind: 'MISSING' }];
    const different = (what: Wrong): Wrong => ({ kind: 'DIFFERENT', ...what });
    const cases: [StatementLine, Wrong | null][] = [
      [a.funds, null],
      [aside(name('a name of its own'), '100'), UNRECORDED],
      [aside(name(uuid()), '100'), UNRECORDED],
      [aside(held, '100'), UNRECORDED],      // nobody has sent it
      [aside(foreign, '100'), UNRECORDED],   // another merchant has
      [aside(more, '101'), different(ordered('SET_ASIDE', 'DEBIT', more))],
      [aside(twice, '100'), null],
      [aside(twice, '100'), UNRECORDED],
      [aside(flying, '100'), null],
      [back(flying, '100'), UNRECORDED],     // it has not failed
      [back(never, '100'), UNRECORDED],      // nothing was set aside for it
      [aside(less, '100'), null],
      [back(less, '99'), different(ordered('SET_ASIDE_RETURNED', 'CREDIT', less))],
      [aside(returned, '100'), null],
      [back(returned, '100'), null],
      [back(returned, '100'), UNRECORDED],
      [aside(paid, '100', paid.debit), null],
      [back(paid, '100'), different(debit(paid))],
      [aside(renamed, '100'), different(debit(renamed))], // the callback had another name for it
      [aside(dearer, '101', dearer.debit), different(debit(dearer))],
      [aside(flying, '100', `prefund-${uid()}`), UNRECORDED],
    ];
    const c = await a.shows(...cases.map(([l]) => l));
    const expected = cases.flatMap(([l, wrong], i) => wrong === null ? [] : [{ line_no: i + 1, ...l, amount: Number(l.amount), ...wrong }]);
    const lost = { ...MISSING, movement_ref: renamed.debit, ...debit(renamed) };
    assert.deepEqual(await breaksOf(c), [...expected, lost]);
    assert.equal(await a.stopped(), 'statement_breaks');
    for (const p of [more, twice, flying]) assert.match(await a.status(p), /^PROCESSING, CONFLICT: INVESTIGATE, /);
    for (const p of [never, less, returned]) assert.match(await a.status(p), /^NOT_EXECUTED, CONFLICT: INVESTIGATE, /);
    for (const p of [paid, renamed, dearer]) assert.equal(await a.status(p), 'EXECUTED, CONFLICT: INVESTIGATE, 0 set aside');
    assert.equal(await other.status(foreign), 'PROCESSING, PENDING: AWAIT_RESULT, 0 set aside');
    await assertBookIntegrity(a.w.book);
  });

  test('money that another account of the merchant is without for a payment is a difference there, and the payment is told of it', async () => {
    const a = await Account.open();
    const elsewhere = await anotherAccount(a.w);
    const p = await a.sent('300');
    assert.deepEqual(says(await a.shows(a.funds)), MATCHED);
    const c = await compareStatement(elsewhere, await exportStatement(elsewhere, [aside(p, '300')]));
    assert.deepEqual((await breaksOf(c)).map((b) => [b.kind, b.event_type, b.related_ref]), [['UNRECORDED', 'SET_ASIDE', p.provider_execution_id]]);
    assert.deepEqual([await a.stopped(), await a.status(p)], [null, 'PROCESSING, CONFLICT: INVESTIGATE, 0 set aside']);
    for (const book of [a.w.book, elsewhere.book]) await assertBookIntegrity(book);
  });

  test('money comes back after it was taken: a statement that gives it back first is wrong, also when a later one has the other line', async () => {
    const a = await Account.open();
    const p = await a.sent('300');
    await a.fails(p);
    const returned = back(p, '300');
    const first = await a.next(a.funds, returned);
    const found = async () => (await breaksOf(await a.compare(first))).map((b) => [b.kind, b.movement_ref]);
    assert.deepEqual(await found(), [['UNRECORDED', returned.movement_ref]]);
    await a.next(aside(p, '300'));
    assert.deepEqual(await found(), [['UNRECORDED', returned.movement_ref]]);
  });

  test('what the balance is without is told as of the statement that the balance is from', async () => {
    const a = await Account.open();
    const [p, q] = [await a.sent('300'), await a.sent('200')];
    await a.shows(a.funds, aside(p, '300'));
    await a.next(aside(q, '200')); // nobody has compared this one yet
    assert.deepEqual(await a.confirmed(), ['700', '300']);
    assert.equal(await a.status(q), 'PROCESSING, PENDING: AWAIT_RESULT, 200 set aside');
    await assertBookIntegrity(a.w.book);
  });

  test('a line that has the reference of another movement is a difference, whatever it is about', async () => {
    const a = await Account.open();
    const p = await a.sent('300');
    const c = await a.shows(aside(p, '300', a.funds.movement_ref));
    assert.deepEqual((await breaksOf(c)).map((b) => [b.kind, b.event_type, b.recorded_event_type, b.recorded_amount]),
      [['DIFFERENT', 'SET_ASIDE', 'PREFUND_RECEIPT', 1000]]);
  });

  test('money is set aside by a debit and comes back by a credit, and both name the payment, or the statement is refused', async () => {
    const a = await Account.open();
    const p = await a.sent('300');
    const { related_ref: _, ...nameless } = aside(p, '300');
    for (const wrong of [{ ...aside(p, '300'), direction: 'CREDIT' as const }, { ...back(p, '300'), direction: 'DEBIT' as const }, nameless,
                         { ...nameless, event_type: 'SET_ASIDE_RETURNED', direction: 'CREDIT' as const }]) {
      await rejectsWith(a.next(a.funds, wrong), 'VR422', /malformed: .*statement_line_set_aside/);
    }
  });

  // The processor broke its word that a rejection is final. The books have the debit as a disputed one.
  test('a payment that is executed after it failed: its line is that debit and nothing is missing; if the money comes back all the '
     + 'same, that is a difference', async () => {
    const a = await Account.open();
    const p = await a.sent('300');
    const taken = aside(p, '300');
    await a.fails(p, 120);
    await executed(a.w, p.provider_execution_id, '300', { movementRef: taken.movement_ref });
    assert.equal(await a.stopped(), 'CONTRADICTS_NO_EXECUTION');
    assert.deepEqual(says(await a.shows(a.funds, taken)), MATCHED);
    assert.deepEqual(await a.confirmed(), ['700', '0'], 'the books are without that money too');
    const returned = back(p, '300');
    const c = await a.shows(returned);
    assert.deepEqual((await breaksOf(c)).map((b) => [b.kind, b.movement_ref, b.recorded_event_type, b.recorded_amount]),
      [['DIFFERENT', returned.movement_ref, 'EXECUTED', 300]]);
    await assertBookIntegrity(a.w.book);
  });

  test('a payment that was executed, and whose money came back, does not count as one that the statements confirm', async () => {
    const a = await Account.open();
    const p = await a.sent('300');
    const taken = aside(p, '300');
    await executed(a.w, p.provider_execution_id, '300', { movementRef: taken.movement_ref });
    const figures = async () => {
      const day = await scalar<string>(`SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD')`);
      const { books } = await a.w.api.call<{ books: { payouts: Record<string, unknown> }[] }>('payment_figures', [day, day]);
      return books[0]!.payouts;
    };
    await a.shows(a.funds, taken);
    const before = await figures();
    await a.shows(back(p, '300'));
    assert.notDeepEqual(await figures(), before);
    await assertBookIntegrity(a.w.book); // by how much, the harness counts from the statements
  });

  test('a failure is numbered when it is recognised, under the lock of the book, and no statement writes the number', async () => {
    const a = await Account.open();
    const [p, q] = [await a.sent('100'), await a.sent('100')];
    const number = (x: Accepted) =>
      scalar<string | null>('SELECT failed_seq::text FROM vr.execution_instruction WHERE instruction_id = $1', [x.instruction_id]);
    await a.fails(p);
    const first = await number(p);
    assert.deepEqual([first === null, await number(q)], [false, null], 'the payment that failed has a number, and the other one has none');
    await rejectsWith(admin.query('UPDATE vr.execution_instruction SET failed_seq = 1 WHERE instruction_id = $1', [q.instruction_id]), 'VR500', /immutable/);
    const [holder, writer] = [await admin.connect(), await admin.connect()];
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM vr.book WHERE book_id = $1 FOR UPDATE', [a.w.book]);
      await writer.query('BEGIN');
      const { rows: [me] } = await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      // By hand, as no command does it: the trigger waits for the book by itself.
      const written = writer.query<{ failed_seq: string }>(
        `UPDATE vr.execution_instruction SET state = 'NO_EXECUTION_PROVEN', terminal_at = now() WHERE instruction_id = $1 RETURNING failed_seq`,
        [q.instruction_id]);
      let done = false;
      written.catch(() => undefined).finally(() => { done = true; });
      const waits = () => scalar<boolean>(`SELECT wait_event_type IS NOT DISTINCT FROM 'Lock' FROM pg_stat_activity WHERE pid = $1`, [me!.pid]);
      while (!done && !await waits()) await sleep(20);
      const { rows: [drawn] } = await holder.query<{ n: string }>(`SELECT nextval('vr.db_sequence') AS n`);
      await holder.query('COMMIT');
      const theirs = (await written).rows[0]!.failed_seq;
      assert.ok(BigInt(theirs) > BigInt(drawn!.n), 'a failure that comes later has the smaller number');
    } finally {
      for (const c of [holder, writer]) {
        await c.query('ROLLBACK').catch(() => undefined);
        c.release();
      }
    }
  });

  test('a comparison that goes on from an earlier one also asks for payments that failed before it and that a statement in between names', async () => {
    const a = await Account.open();
    const p = await a.sent('300');
    await a.fails(p, 180);
    assert.deepEqual(says(await a.shows(a.funds)), MATCHED); // it has seen the failure, and nothing was set aside so far
    const taken = aside(p, '300');
    await a.next(taken); // nobody compares this one
    const c = await a.shows();
    assert.deepEqual((await breaksOf(c)).map((b) => [b.kind, b.movement_ref]), [['MISSING', taken.movement_ref]]);
  });

  test('a statement that comes in again without the line that gave the money back lets it be missing in every period after it', async () => {
    const a = await Account.open();
    const p = await a.sent('300');
    await a.fails(p, 180);
    await a.shows(a.funds, aside(p, '300'));
    const second = await a.next(back(p, '300'));
    assert.deepEqual(says(await a.compare(second)), MATCHED);
    assert.deepEqual(says(await a.shows()), MATCHED);
    await a.again(second);
    assert.deepEqual((await breaksOf(await a.compare(a.periods[2]!))).map((b) => [b.kind, b.recorded_event_type]), [['MISSING', 'SET_ASIDE_RETURNED']]);
    await a.again(a.periods[1]!, back(p, '300'));
    assert.deepEqual(await breaksOf(await a.compare(a.periods[2]!)), []);
  });
});

const BASE_SEED = Number(process.env.VR_MODEL_SEED ?? 20261228);
const RUNS = Number(process.env.VR_MODEL_RUNS ?? 8);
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

/** What can happen between a processor that sets money aside and the kernel, in any order: also what should not. Returns what was found. */
async function story(seed: number, steps: string[]): Promise<Set<string>> {
  const rnd = mulberry32(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const a = await Account.open('100000');
  const seen = new Set<string>();
  // Every payment is sent before the first comparison: a difference stops the book.
  const flying: { p: Accepted; amount: string; taken?: StatementLine }[] = [];
  for (let i = 0; i < 9; i++) {
    const amount = `${100 + i}`;
    flying.push({ p: await a.sent(amount), amount });
  }
  const failed: typeof flying = [];
  const wrong = (amount: string) => rnd() < 0.15 ? `${Number(amount) + 1}` : amount;
  const waiting: StatementLine[] = [a.funds];
  for (const x of flying.slice(0, 6)) waiting.push(x.taken = aside(x.p, wrong(x.amount)));
  const shownBy = new Map<Exported, StatementLine[]>();
  const some = (chance: number) => {
    const taken = waiting.filter(() => rnd() < chance);
    for (const l of taken) waiting.splice(waiting.indexOf(l), 1);
    return taken;
  };
  for (let i = 0; i < STEPS; i++) {
    const roll = a.periods.length === 0 ? 0.6 : rnd();
    if (roll < 0.14) {
      const x = pick([...flying, ...failed]);
      if (x.taken && rnd() < 0.7) continue;
      steps.push('set aside');
      x.taken = aside(x.p, wrong(x.amount));
      waiting.push(x.taken);
    } else if (roll < 0.24) {
      if (flying.length < 3) continue;
      const [x] = flying.splice(Math.floor(rnd() * flying.length), 1);
      steps.push('executed');
      await executed(a.w, x!.p.provider_execution_id, x!.amount, { movementRef: x!.taken && rnd() < 0.85 ? x!.taken.movement_ref : `exec-${uid()}` });
      if (rnd() < 0.2) waiting.push(back(x!.p, x!.amount));
    } else if (roll < 0.38) {
      if (flying.length < 3) continue;
      const [x] = flying.splice(Math.floor(rnd() * flying.length), 1);
      steps.push('failed');
      await a.fails(x!.p, pick([0, 120, 120]));
      failed.push(x!);
      if (rnd() < 0.6) waiting.push(back(x!.p, wrong(x!.amount)));
    } else if (roll < 0.46) {
      const x = pick([...flying, ...failed]);
      if (!failed.includes(x) && rnd() < 0.7) continue;
      steps.push('given back');
      waiting.push(back(x.p, x.amount));
    } else if (roll < 0.66) {
      steps.push('a statement');
      const lines = some(0.7);
      shownBy.set(await a.next(...lines), lines);
    } else if (roll < 0.76) {
      const s = pick(a.periods);
      const lines = shownBy.get(s)!;
      const lost = lines.filter(() => rnd() < 0.4);
      const now = [...lines.filter((l) => !lost.includes(l)), ...some(0.2)];
      steps.push(`statement ${a.periods.indexOf(s)} again`);
      waiting.push(...lost);
      shownBy.set(await a.again(s, ...now), now);
    } else {
      const n = rnd() < 0.6 ? a.periods.length - 1 : Math.floor(rnd() * a.periods.length);
      steps.push(`comparison ${n}`);
      for (const b of await breaksOf(await a.compare(a.periods[n]!))) seen.add(`${b.kind} ${b.event_type ?? b.recorded_event_type}`);
      if (await scalar<boolean>(`SELECT EXISTS (SELECT 1 FROM vr.statement x, LATERAL vr.comparison_that_holds(x) k
                                                 JOIN vr.statement y ON y.statement_id = k.statement_id
                                   WHERE x.statement_id = $1 AND y.period_from < x.period_from)`, [a.periods.at(-1)!.statement_id])) {
        seen.add('a comparison goes on from an earlier period');
      }
    }
  }
  for (const s of [...a.periods]) await a.compare(s);
  await assertBookIntegrity(a.w.book);
  return seen;
}

describe(`${RUNS} seeded stories of ${STEPS} steps: a comparison finds what the whole account shows of money that was set aside`, { concurrency: 4 }, () => {
  const seen = new Set<string>();
  for (let i = 0; i < RUNS; i++) {
    test(`seed ${BASE_SEED + i}`, async () => {
      const steps: string[] = [];
      try {
        for (const x of await story(BASE_SEED + i, steps)) seen.add(x);
      } catch (err) {
        (err as Error).message += `\nseed ${BASE_SEED + i}, steps: ${steps.join(', ')}`;
        throw err;
      }
    });
  }
  test('they cover every kind of difference', () => {
    if (RUNS < 8 || STEPS < 45) return;
    assert.deepEqual([...seen].sort(), ['DIFFERENT SET_ASIDE', 'DIFFERENT SET_ASIDE_RETURNED', 'MISSING EXECUTED', 'MISSING PREFUND_RECEIPT',
      'MISSING SET_ASIDE_RETURNED', 'UNRECORDED SET_ASIDE', 'UNRECORDED SET_ASIDE_RETURNED', 'a comparison goes on from an earlier period']);
  });
});
