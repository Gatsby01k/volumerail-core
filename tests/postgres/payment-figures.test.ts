// How many payments succeed, and of how many (0064), after the foundation's "'payment success' uses a declared denominator: eligible
// submitted orders, financial execution confirmed, and separately reconciled/settled orders".
//   - Whatever the kernel accepted is in the figures of the day on which it did: also what somebody withdrew, and what has no answer.
//   - The figures add up, so nothing can be left out without being seen.
//   - What the processor's statements say of the executed ones is told apart, for each day as a whole.
//   - The same is told of what players were asked for (0073), and beside it what came: a player may pay twice, or another amount.
//
// After every test of this repository the harness holds what the merchant's own key is told against the payments, the debits, the requests,
// the credits and the statements (assertFigures). These tests are about what the words mean.

import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, adminFor, anotherAccount, apiKey, askPlayer, assertBookIntegrity, behindTheTriggers, collect, collectionStatement, compareStatement,
  copyDatabase, debitStatement, dispatch, dropDatabase, executed, executedPayout, exportStatement, FIGURES, financeFor, merchantWorld, notExecuted,
  observe, orderState, payout, person, prefund, proposeReturn, provisioner, readJson, recognize, rejectsWith, REQUEST_FIGURES,
  resume, scalar, sleep, uid, type Accepted, type Asked, type BookFigures, type Exported, type ExportInput, type Figure, type Figures,
  type FinancePair, type MerchantWorld, type Proposed, type RequestFigure, type RequestFigures, type StatementLine,
} from './harness.ts';

type Words = Record<string, string>;
const CONTRACT = readJson<Record<'answer' | 'book' | 'day' | 'figures' | 'figure' | 'request_figures' | 'request_figure', Words>>(
  'contracts/payment-figures.json');
/** What each of them is made of, with nothing left. */
const SUMS: [Figure, Figure[]][] = [['accepted', ['cancelled', 'not_sent', 'sent']], ['sent', ['executed', 'not_executed', 'unclear']],
                                    ['executed', ['matched', 'contradicted', 'not_compared']]];
const REQUEST_SUMS: [RequestFigure, RequestFigure[]][] = [['accepted', ['cancelled', 'not_asked', 'waiting', 'asked']],
  ['asked', ['paid', 'not_paid', 'unclear']], ['paid', ['matched', 'contradicted', 'not_compared']]];

const DAY = 86_400_000;
const daysAgo = (n: number): string => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);
const today = (): string => daysAgo(0);
/** How many days ago that was. What a test shows is the same on whatever day it runs. */
const ago = (day: string): number => (Date.parse(today()) - Date.parse(day)) / DAY;
// These tests speak of days, so none begins in the last half minute of one.
before(async () => { if (DAY - Date.now() % DAY < 30_000) await sleep(DAY - Date.now() % DAY); });

/** The merchant's own answer. It says what the contract says that it does, no less and no more, and everything in it adds up. */
async function figures(w: MerchantWorld, o: { from?: string; to?: string; k?: Kernel } = {}): Promise<BookFigures[]> {
  const { from = today(), to = today() } = o;
  const keys = (x: object) => Object.keys(x).sort();
  const answer = await (o.k ?? w.api).call<{ as_of: string; from: string; to: string; books: BookFigures[] }>('payment_figures', [from, to]);
  assert.deepEqual(keys(answer), keys(CONTRACT.answer));
  assert.match(answer.as_of, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.deepEqual([answer.from, answer.to], [from, to]);
  const add = (all: Figures[], figure: Figure) => ({
    orders: all.reduce((n, x) => n + x[figure].orders, 0), amount: String(all.reduce((n, x) => n + BigInt(x[figure].amount), 0n)),
  });
  for (const b of answer.books) {
    assert.deepEqual(keys(b), keys(CONTRACT.book));
    assert.deepEqual(b.days.map((d) => d.day), [...new Set(b.days.map((d) => d.day))].sort(), 'each day once, the first one first');
    for (const d of b.days) assert.deepEqual(keys(d), keys(CONTRACT.day));
    for (const part of ['payouts', 'refunds'] as const) {
      for (const x of [b[part], ...b.days.map((d) => d[part])]) {
        assert.deepEqual(keys(x), keys(CONTRACT.figures));
        for (const f of FIGURES) assert.deepEqual(keys(x[f]), keys(CONTRACT.figure));
        for (const [whole, parts] of SUMS) {
          const all = parts.map((f) => x[f]);
          assert.deepEqual({ orders: all.reduce((n, y) => n + y.orders, 0), amount: String(all.reduce((n, y) => n + BigInt(y.amount), 0n)) }, x[whole],
            `${whole} is not ${parts.join(' and ')}`);
        }
      }
      for (const f of FIGURES) assert.deepEqual(add(b.days.map((d) => d[part]), f), b[part][f], `the days of ${f} are not the period`);
    }
    const sum = (all: RequestFigures[RequestFigure][]) => ({
      requests: all.reduce((n, y) => n + y.requests, 0), amount: String(all.reduce((n, y) => n + BigInt(y.amount), 0n)) });
    for (const x of [b.requests, ...b.days.map((d) => d.requests)]) {
      assert.deepEqual(keys(x), keys(CONTRACT.request_figures));
      for (const f of REQUEST_FIGURES) assert.deepEqual(keys(x[f]), keys(CONTRACT.request_figure));
      for (const [whole, parts] of REQUEST_SUMS) assert.deepEqual(sum(parts.map((f) => x[f])), x[whole], `${whole} is not ${parts.join(' and ')}`);
    }
    for (const f of REQUEST_FIGURES) assert.deepEqual(sum(b.days.map((d) => d.requests[f])), b.requests[f], `the days of ${f} are not the period`);
  }
  return answer.books;
}
/** Of these figures those that are not zero: how many payments, and what they come to. */
const brief = (x: Figures): Partial<Record<Figure, string>> => Object.fromEntries(
  FIGURES.filter((f) => x[f].orders > 0 || x[f].amount !== '0').map((f) => [f, `${x[f].orders}: ${x[f].amount}`]));
/** The same of the only account, for its payouts. */
async function told(w: MerchantWorld, o: Parameters<typeof figures>[1] = {}): Promise<Partial<Record<Figure, string>>> {
  const books = await figures(w, o);
  assert.deepEqual(books.map((b) => b.book_id), [w.book]);
  return brief(books[0]!.payouts);
}
/** And of what its players were asked for. */
const briefly = (x: RequestFigures): Partial<Record<RequestFigure, string>> => Object.fromEntries(
  REQUEST_FIGURES.filter((f) => x[f].requests > 0 || x[f].amount !== '0').map((f) => [f, `${x[f].requests}: ${x[f].amount}`]));
const asked = async (w: MerchantWorld): Promise<Partial<Record<RequestFigure, string>>> => briefly((await figures(w))[0]!.requests);
/** What the statements say of the executed ones. */
const compared = async (w: MerchantWorld): Promise<Partial<Record<Figure, string>>> => {
  const { matched, contradicted, not_compared } = await told(w);
  return { ...(matched && { matched }), ...(contradicted && { contradicted }), ...(not_compared && { not_compared }) };
};

/** A request goes out, and money comes for it. */
const send = (w: MerchantWorld, x: Asked) => w.gateway.call('dispatch_collection', [x.intent_id, `send-${uid()}`]);
async function pays(w: MerchantWorld, x: Asked, amount: string): Promise<{ collection_id: string; movementRef: string; payerRef: string }> {
  const movementRef = `collection-${uid()}`;
  const { collection_id } = await w.recon.call<{ collection_id: string }>('recognize_collection', [await observe(w, {
    assertion: 'COLLECTION_CREDIT', amount, movementRef, payerRef: x.payer, providerExecutionId: x.provider_execution_id })]);
  return { collection_id, movementRef, payerRef: x.payer };
}
const refund = (w: MerchantWorld, c: string, amount: string) =>
  w.api.call<Accepted>('accept_refund', [`idem-${uid()}`, `refund-${uid()}`, c, amount, '0']);
/** Two people take a debit as the processor's statement shows it (0042). */
async function correct(w: MerchantWorld, f: FinancePair, p: { provider_execution_id: string; debit: string }, amount: string): Promise<void> {
  const x = await f.makerA.call<Proposed>('propose_debit_correction', [await debitStatement(w, p, amount), 'the statement shows another debit', 600]);
  await f.checkerB.call('approve_debit_correction', [x.proposal_id, x.payload_digest]);
}
/** What the books have of an account, as the lines of a statement that is right. */
const recorded = async (w: MerchantWorld): Promise<StatementLine[]> => (await admin.query<{ l: StatementLine }>(
  `SELECT jsonb_strip_nulls(jsonb_build_object('movement_ref', movement_ref, 'event_type', event_type, 'direction', direction,
                                               'amount', amount::text, 'related_ref', related_ref)) AS l
     FROM vr.recorded_movement WHERE perimeter_id = $1 ORDER BY received_at`, [w.perimeter])).rows.map((r) => r.l);
/** A statement of the processor, compared with the books. Nothing of it may be missing: only a complete one counts. */
async function show(w: MerchantWorld, lines: StatementLine[], o: ExportInput = {}): Promise<Exported> {
  const s = await exportStatement(w, lines, o);
  assert.notEqual((await compareStatement(w, s)).state, 'INCOMPLETE');
  return s;
}
/** The lines of what came after a statement, for the next one. */
const after = async (w: MerchantWorld, before: StatementLine[]): Promise<StatementLine[]> =>
  (await recorded(w)).filter((l) => !before.some((x) => x.movement_ref === l.movement_ref));

describe('how many payments succeed', { concurrency: 4 }, () => {
  test('of every payout that was accepted the merchant is told what became of it, also if somebody withdrew it or nobody knows', async () => {
    const w = await merchantWorld({ payoutReview: { from: '500', newBeneficiaryFrom: '500' } });
    await prefund(w, '10000');
    assert.deepEqual([await told(w), (await figures(w))[0]!.days], [{}, []]);
    // Each amount is a power of two, so a sum says which payments are in it.
    const p = Object.fromEntries(await Promise.all(['1', '2', '4', '8', '16', '32', '64', '128', '512', '1024'].map(
      async (amount) => [amount, await payout(w, { amount })] as const)));
    const late = await payout(w, { amount: '256', holdSeconds: 1 });
    assert.deepEqual(await told(w), { accepted: '11: 2047', not_sent: '11: 2047' });
    for (const amount of ['1', '2', '4', '8']) await dispatch(w, p[amount]!.instruction_id);
    await dispatch(w, p['16']!.instruction_id, 'UNKNOWN');
    await w.gateway.call('commit_dispatch', [p['32']!.instruction_id]);
    assert.deepEqual(await told(w), { accepted: '11: 2047', not_sent: '5: 1984', sent: '6: 63', unclear: '6: 63' });
    for (const amount of ['1', '2']) await executed(w, p[amount]!.provider_execution_id, amount);
    await notExecuted(w, p['4']!.provider_execution_id);
    // 64 waits for its turn and 512 for a second person. These three will never be sent: withdrawn, too late, and declined.
    await w.api.call('cancel_order', [p['128']!.order_id]);
    await sleep(1_100);
    await w.gateway.call('expire_hold', [late.instruction_id]);
    await (await apiKey(w.tenant, ['checker'], await person('checker'))).call('reject_payout', [p['1024']!.instruction_id, await scalar<string>(
      'SELECT payload_digest FROM vr.execution_instruction WHERE instruction_id = $1', [p['1024']!.instruction_id]), 'nobody ordered this']);
    const all = { accepted: '11: 2047', cancelled: '3: 1408', not_sent: '2: 576', sent: '6: 63', executed: '2: 3', not_executed: '1: 4',
                  unclear: '3: 56', not_compared: '2: 3' };
    assert.deepEqual(await told(w), all);
    // The processor names another amount for one without an answer, and an execution of the one that it had not executed. Neither decides.
    await executed(w, p['8']!.provider_execution_id, '7');
    await executed(w, p['4']!.provider_execution_id, '4');
    assert.deepEqual(await told(w), all);
    await assertBookIntegrity(w.book);
  });

  test('a payment belongs to the day on which it was accepted, whenever it is paid', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const early = await payout(w, { amount: '100' });
    await dispatch(w, early.instruction_id);
    // Three days pass: for the payout, for what counts it, and for what the limits of the account add up.
    for (const moved of ['payment_order SET created_at = created_at - make_interval(days => 3)', 'order_day SET day = day - 3',
                         'payout_total SET starts_at = starts_at - make_interval(days => 3)']) {
      await behindTheTriggers(`UPDATE vr.${moved} WHERE book_id = $1`, [w.book]);
    }
    const p = await payout(w, { amount: '10' });
    await dispatch(w, p.instruction_id);
    const days = async (from: number, to: number) => (await figures(w, { from: daysAgo(from), to: daysAgo(to) }))[0]!.days
      .map((d) => [ago(d.day), brief(d.payouts), brief(d.refunds)]);
    assert.deepEqual(await days(3, 0), [[3, { accepted: '1: 100', sent: '1: 100', unclear: '1: 100' }, {}],
                                        [0, { accepted: '1: 10', sent: '1: 10', unclear: '1: 10' }, {}]]);
    await executed(w, early.provider_execution_id, '100');
    await notExecuted(w, p.provider_execution_id);
    const [first, last] = [[3, { accepted: '1: 100', sent: '1: 100', executed: '1: 100', not_compared: '1: 100' }, {}],
                           [0, { accepted: '1: 10', sent: '1: 10', not_executed: '1: 10' }, {}]];
    assert.deepEqual([await days(3, 0), await days(5, 3), await days(2, 1), await days(2, 0)], [[first, last], [first], [], [last]]);
    await assertBookIntegrity(w.book);
  });

  test('refunds are told apart from payouts, and each account of the merchant for itself', async () => {
    const w = await merchantWorld();
    const second = await anotherAccount(w);
    const other = await merchantWorld();
    for (const x of [w, second, other]) await prefund(x, '1000');
    const c = await collect(w, '1000');
    const [r] = [await refund(w, c.collectionId, '300'), await refund(w, c.collectionId, '50')];
    await dispatch(w, r.instruction_id);
    await executed(w, r.provider_execution_id, '300');
    await executedPayout(w, '7');
    await payout(second, { amount: '20' });
    await payout(other, { amount: '900' });
    const books = await figures(w);
    assert.equal(books.length, 2, 'accounts of somebody else are in the answer');
    assert.deepEqual(books.map((b) => b.book_id).sort(), [w.book, second.book].sort());
    const of = (x: MerchantWorld) => books.filter((b) => b.book_id === x.book).map((b) => [brief(b.payouts), brief(b.refunds)])[0];
    assert.deepEqual([of(w), of(second)], [
      [{ accepted: '1: 7', sent: '1: 7', executed: '1: 7', not_compared: '1: 7' },
       { accepted: '2: 350', not_sent: '1: 50', sent: '1: 300', executed: '1: 300', not_compared: '1: 300' }],
      [{ accepted: '1: 20', not_sent: '1: 20' }, {}]]);
    for (const x of [w, second, other]) await assertBookIntegrity(x.book);
  });

  test('what came back is told beside the executed ones and is not taken off, and a payment that came back in two parts counts once', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '1000');
    const [p] = [await executedPayout(w, '100'), await executedPayout(w, '10')];
    const back = async (amount: string): Promise<void> => {
      const x = await proposeReturn(w, f.makerA, p, { amount });
      await f.checkerB.call('approve_payment_reversal', [x.proposal_id, x.payload_digest]);
    };
    const paid = { accepted: '2: 110', sent: '2: 110', executed: '2: 110', not_compared: '2: 110' };
    await back('30');
    assert.deepEqual(await told(w), { ...paid, returned: '1: 30' });
    await back('70');
    assert.deepEqual(await told(w), { ...paid, returned: '1: 100' });
    await assertBookIntegrity(w.book);
  });

  test('an execution that two people took back is unclear again, and one that they found counts', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '1000');
    const p = await executedPayout(w, '100');
    await correct(w, f, p, '90');
    assert.deepEqual(await told(w), { accepted: '1: 100', sent: '1: 100', unclear: '1: 100' });
    await assertBookIntegrity(w.book);
    await correct(w, f, p, '100');
    assert.equal(await orderState(p.order_id), 'EXECUTED');
    assert.deepEqual(await told(w), { accepted: '1: 100', sent: '1: 100', executed: '1: 100', not_compared: '1: 100' });
    await assertBookIntegrity(w.book);
  });

  test('payments that come in and end at the same time are all there, each once', async () => {
    const w = await merchantWorld();
    await prefund(w, '100000');
    await Promise.all(Array.from({ length: 24 }, async (_, i) => {
      const p = await payout(w, { amount: '100' });
      if (i % 4 === 0) return w.api.call('cancel_order', [p.order_id]);
      await dispatch(w, p.instruction_id);
      return i % 4 === 1 ? notExecuted(w, p.provider_execution_id) : executed(w, p.provider_execution_id, '100');
    }));
    assert.deepEqual(await told(w), { accepted: '24: 2400', cancelled: '6: 600', sent: '18: 1800', executed: '12: 1200', not_executed: '6: 600',
                                      not_compared: '12: 1200' });
    await assertBookIntegrity(w.book);
  });
});

describe('what the statements say of the executed ones', { concurrency: 4 }, () => {
  test('they show them as the books have them, or show another amount, or leave them out', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const [a, b, c, d] = [await executedPayout(w, '1'), await executedPayout(w, '2'), await executedPayout(w, '4'), await executedPayout(w, '8')];
    const lines = (await recorded(w)).filter((l) => l.movement_ref !== c.debit).map((l) => (l.movement_ref === b.debit ? { ...l, amount: '3' } : l));
    const s = await exportStatement(w, lines);
    assert.deepEqual([await compared(w), (await figures(w))[0]!.statements_until], [{ not_compared: '4: 15' }, null], 'nobody has compared it yet');
    assert.equal((await compareStatement(w, s)).state, 'BREAKS');
    assert.deepEqual([await compared(w), (await figures(w))[0]!.statements_until],
                     [{ matched: '2: 9', contradicted: '2: 6' }, `${s.to.slice(0, 23)}Z`]);
    assert.deepEqual([a, d].map((x) => lines.some((l) => l.movement_ref === x.debit)), [true, true]);
    await assertBookIntegrity(w.book);

    // The next one shows what the first one left out.
    await show(w, (await recorded(w)).filter((l) => l.movement_ref === c.debit), { from: s.to, opening: s.closing });
    assert.deepEqual(await compared(w), { matched: '3: 13', contradicted: '1: 2' });
    await assertBookIntegrity(w.book);
  });

  test('a day counts as a whole: while they do not reach its last execution, nothing of it is compared', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    await executedPayout(w, '1');
    const lines = await recorded(w);
    const s = await show(w, lines);
    assert.deepEqual(await compared(w), { matched: '1: 1' });
    const p = await executedPayout(w, '2');
    assert.deepEqual(await compared(w), { not_compared: '2: 3' });
    await assertBookIntegrity(w.book);
    assert.equal(await orderState(p.order_id), 'EXECUTED');
    // The next one ends before a third payout is executed, and is compared after that.
    const next = await exportStatement(w, await after(w, lines), { from: s.to, opening: s.closing });
    const seen = await recorded(w);
    await executedPayout(w, '4');
    assert.notEqual((await compareStatement(w, next)).state, 'INCOMPLETE');
    assert.deepEqual(await compared(w), { not_compared: '3: 7' });
    await assertBookIntegrity(w.book);
    await show(w, await after(w, seen), { from: next.to, opening: next.closing });
    assert.deepEqual(await compared(w), { matched: '3: 7' });
    await assertBookIntegrity(w.book);
  });

  test('an execution that was recorded after the comparison is not compared, although the kernel had heard of it before', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    await executedPayout(w, '1');
    const p = await payout(w, { amount: '2' });
    await dispatch(w, p.instruction_id);
    const debit = `exec-${uid()}`;
    const evidence = await observe(w, { assertion: 'EXECUTED', amount: '2', providerExecutionId: p.provider_execution_id, movementRef: debit });
    // The statement leaves this debit out, and nothing in the books says so yet.
    const s = await show(w, await recorded(w));
    assert.deepEqual(await compared(w), { matched: '1: 1' });
    await recognize(w, evidence);
    assert.deepEqual(await compared(w), { not_compared: '2: 3' });
    await assertBookIntegrity(w.book);
    assert.equal((await compareStatement(w, s)).state, 'BREAKS');
    assert.deepEqual(await compared(w), { matched: '1: 1', contradicted: '1: 2' });
    await assertBookIntegrity(w.book);
  });

  test('a statement that comes in again takes back what was compared with it, until it and those after it have been compared once more', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const lines = await recorded(w);
    const first = await exportStatement(w, lines);
    // Executed after the first one ends, and there when it is compared.
    await executedPayout(w, '1');
    assert.notEqual((await compareStatement(w, first)).state, 'INCOMPLETE');
    const payment = await after(w, lines);
    const second = await show(w, payment, { from: first.to, opening: first.closing });
    const third = await show(w, [], { from: second.to, opening: second.closing });
    assert.deepEqual(await compared(w), { matched: '1: 1' });
    // The second one comes in again and leaves the payout out. Its balance is the same, so that the third one still follows.
    const again = await exportStatement(w, payment.map((l) => ({ ...l, movement_ref: `other-${uid()}` })),
                                        { from: second.from, to: second.to, opening: first.closing });
    assert.deepEqual([again.version, await compared(w)], [2, { not_compared: '1: 1' }]);
    assert.equal((await compareStatement(w, again)).state, 'BREAKS');
    assert.deepEqual(await compared(w), { not_compared: '1: 1' }, 'the comparison of the third one rests on the version before');
    await assertBookIntegrity(w.book);
    assert.equal((await compareStatement(w, third)).state, 'BREAKS');
    assert.deepEqual(await compared(w), { contradicted: '1: 1' });
    await assertBookIntegrity(w.book);
  });

  test('a debit that two people corrected afterwards is asked about as it stands now', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '1000');
    await executedPayout(w, '1');
    // The processor's callback names another amount than the payout has, and so does the statement: nothing differs, and nothing is paid.
    const p = await payout(w, { amount: '100' });
    await dispatch(w, p.instruction_id);
    const debit = `exec-${uid()}`;
    await executed(w, p.provider_execution_id, '90', { movementRef: debit });
    await show(w, await recorded(w));
    assert.deepEqual(await compared(w), { matched: '1: 1' });
    // Then another export shows the amount of the payout, and two people take it. The statement in force still says 90.
    await correct(w, f, { provider_execution_id: p.provider_execution_id, debit }, '100');
    assert.equal(await orderState(p.order_id), 'EXECUTED');
    assert.deepEqual(await compared(w), { matched: '1: 1', contradicted: '1: 100' });
    await assertBookIntegrity(w.book);
  });
});

describe('how many requests to players are paid', { concurrency: 4 }, () => {
  test('of every request that was accepted the merchant is told what became of it, also if nobody was asked, and what came for all of them', async () => {
    const w = await merchantWorld();
    assert.deepEqual([await asked(w), (await figures(w))[0]!.days], [{}, []]);
    // Each amount is a power of two, as above.
    const x = Object.fromEntries(await Promise.all(['1', '2', '4', '8', '16', '32', '128'].map(
      async (amount) => [amount, await askPlayer(w, { amount })] as const)));
    const late = await askPlayer(w, { amount: '64', seconds: 1 });
    assert.deepEqual(await asked(w), { accepted: '8: 255', waiting: '8: 255' });
    for (const amount of ['1', '2', '4', '8', '16']) await send(w, x[amount]!);
    await w.gateway.call('record_collection_outcome', [x['8']!.intent_id, 'ACKNOWLEDGED']);
    await w.gateway.call('record_collection_outcome', [x['16']!.intent_id, 'UNKNOWN']);
    assert.deepEqual(await asked(w), { accepted: '8: 255', waiting: '3: 224', asked: '5: 31', unclear: '5: 31' });
    // One player pays twice, one pays more than it was asked for, and one refuses.
    for (const [amount, came] of [['1', '1'], ['1', '1'], ['2', '3']] as const) await pays(w, x[amount]!, came);
    await notExecuted(w, x['4']!.provider_execution_id);
    await w.api.call('cancel_collection', [x['32']!.intent_id]);
    await sleep(1_100);
    const waits = { accepted: '8: 255', cancelled: '1: 32', waiting: '2: 192', asked: '5: 31', paid: '2: 3', not_paid: '1: 4', unclear: '2: 24',
                    received: '3: 5', not_compared: '2: 3' };
    assert.deepEqual(await asked(w), waits, 'the time of one is over, and the gateway has not come to it');
    await w.gateway.call('expire_collection', [late.intent_id]);
    assert.deepEqual(await asked(w), { ...waits, not_asked: '1: 64', waiting: '1: 128' });
    // Money for the one that the merchant had taken back: its player was asked after all, or paid without that.
    await pays(w, x['32']!, '32');
    const { cancelled: _, ...rest } = waits;
    assert.deepEqual(await asked(w), { ...rest, not_asked: '1: 64', waiting: '1: 128', asked: '6: 63', paid: '3: 35', received: '4: 37',
                                       not_compared: '3: 35' });
    assert.deepEqual(await told(w), {}, 'a request is no payment of the merchant');
    await assertBookIntegrity(w.book);
  });

  test('a request belongs to the day on which it was accepted, whenever the player pays; a day may have requests alone, or payouts alone', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const early = await askPlayer(w, { amount: '100' });
    await send(w, early);
    await dispatch(w, (await payout(w, { amount: '7' })).instruction_id);
    // Three days pass for the request, and two for the payout.
    for (const [moved, id] of [
      [`collection_intent SET (created_at, open_until) = (created_at - make_interval(days => 3), open_until - make_interval(days => 3))
         WHERE perimeter_id`, w.perimeter],
      ['intent_day SET day = day - 3 WHERE perimeter_id', w.perimeter],
      ['payment_order SET created_at = created_at - make_interval(days => 2) WHERE book_id', w.book],
      ['order_day SET day = day - 2 WHERE book_id', w.book],
      ['payout_total SET starts_at = starts_at - make_interval(days => 2) WHERE book_id', w.book]] as const) {
      await behindTheTriggers(`UPDATE vr.${moved} = $1`, [id]);
    }
    const late = await askPlayer(w, { amount: '10' });
    const days = async (from: number, to: number) => (await figures(w, { from: daysAgo(from), to: daysAgo(to) }))[0]!.days
      .map((d) => [ago(d.day), brief(d.payouts), briefly(d.requests)]);
    const paidOut = [2, { accepted: '1: 7', sent: '1: 7', unclear: '1: 7' }, {}];
    assert.deepEqual(await days(3, 0), [[3, {}, { accepted: '1: 100', asked: '1: 100', unclear: '1: 100' }], paidOut,
                                        [0, {}, { accepted: '1: 10', waiting: '1: 10' }]]);
    await pays(w, early, '100');
    await send(w, late);
    await notExecuted(w, late.provider_execution_id);
    const [first, last] = [[3, {}, { accepted: '1: 100', asked: '1: 100', paid: '1: 100', received: '1: 100', not_compared: '1: 100' }],
                           [0, {}, { accepted: '1: 10', asked: '1: 10', not_paid: '1: 10' }]];
    assert.deepEqual([await days(3, 0), await days(5, 3), await days(1, 1), await days(2, 0)],
                     [[first, paidOut, last], [first], [], [paidOut, last]]);
    await assertBookIntegrity(w.book);
  });

  test('requests that come in and end at the same time are all there, each once, and each account of the merchant for itself', async () => {
    const w = await merchantWorld();
    const second = await anotherAccount(w);
    await Promise.all(Array.from({ length: 24 }, async (_, i) => {
      const x = await askPlayer(w, { amount: '100' });
      if (i % 4 === 0) return w.api.call('cancel_collection', [x.intent_id]);
      await send(w, x);
      return i % 4 === 1 ? notExecuted(w, x.provider_execution_id) : pays(w, x, '90');
    }));
    await askPlayer(second, { amount: '5' });
    const books = await figures(w);
    assert.deepEqual(books.map((b) => [b.book_id, briefly(b.requests)]).sort(([a]) => (a === w.book ? -1 : 1)), [
      [w.book, { accepted: '24: 2400', cancelled: '6: 600', asked: '18: 1800', paid: '12: 1200', not_paid: '6: 600', received: '12: 1080',
                 not_compared: '12: 1200' }],
      [second.book, { accepted: '1: 5', waiting: '1: 5' }]]);
    for (const book of [w.book, second.book]) await assertBookIntegrity(book);
  });

  test('the statements show what came for a request as the books have it, or show another amount, or leave it out', async () => {
    const w = await merchantWorld();
    const [a, b, c, more] = [await askPlayer(w, { amount: '1' }), await askPlayer(w, { amount: '2' }), await askPlayer(w, { amount: '4' }),
                             await askPlayer(w, { amount: '8' })];
    for (const x of [a, b, c, more]) await send(w, x);
    // The statement has another amount for the second one, and neither of the two payments for the third one.
    const [, other, ...gone] = [await pays(w, a, '1'), await pays(w, b, '2'), await pays(w, c, '4'), await pays(w, c, '4')];
    const lines = (await recorded(w)).filter((l) => !gone.some((x) => x.movementRef === l.movement_ref))
      .map((l) => (l.movement_ref === other!.movementRef ? { ...l, amount: '3' } : l));
    const s = await exportStatement(w, lines);
    const said = async () => {
      const { matched, contradicted, not_compared } = await asked(w);
      return { ...(matched && { matched }), ...(contradicted && { contradicted }), ...(not_compared && { not_compared }) };
    };
    assert.deepEqual(await said(), { not_compared: '3: 7' }, 'nobody has compared it yet');
    assert.equal((await compareStatement(w, s)).state, 'BREAKS');
    assert.deepEqual(await said(), { matched: '1: 1', contradicted: '2: 6' });
    await assertBookIntegrity(w.book);
    // The last player pays too: nothing that came for the requests of this day counts as compared until the statements reach it.
    const last = await pays(w, more, '8');
    assert.deepEqual(await said(), { not_compared: '4: 15' });
    await show(w, (await recorded(w)).filter((l) => l.movement_ref === last.movementRef || l.movement_ref === gone[0]!.movementRef),
               { from: s.to, opening: s.closing });
    assert.deepEqual(await said(), { matched: '2: 9', contradicted: '2: 6' }, 'one of the two payments for the third request is still missing');
    await assertBookIntegrity(w.book);
  });

  test('what came is told as last corrected and is asked about as it stands now, and the request keeps what was asked for', async () => {
    const [w, x] = await merchantWorld().then(async (m) => [m, await askPlayer(m, { amount: '100' })] as const);
    const f = await financeFor(w.tenant);
    await send(w, x);
    const c = await pays(w, x, '90');
    const before = { accepted: '1: 100', asked: '1: 100', paid: '1: 100', received: '1: 90' };
    assert.deepEqual(await asked(w), { ...before, not_compared: '1: 100' });
    await show(w, await recorded(w));
    assert.deepEqual(await asked(w), { ...before, matched: '1: 100' }, 'the statement shows the amount that came');
    const p = await f.makerA.call<Proposed>('propose_collection_correction',
      [c.collection_id, await collectionStatement(w, c, '100'), null, 'the statement shows another amount', 600]);
    await f.checkerB.call('approve_collection_correction', [p.proposal_id, p.payload_digest]);
    assert.deepEqual(await asked(w), { ...before, received: '1: 100', contradicted: '1: 100' }, 'the statement in force still says 90');
    await assertBookIntegrity(w.book);
  });
});

describe('who may ask', () => {
  test('a key of the merchant that may read, and nobody else; a period has a first and a last day and at most 366 days', async () => {
    const w = await merchantWorld();
    await figures(w, { k: await apiKey(w.tenant, ['read']) });
    await rejectsWith(figures(w, { k: await apiKey(w.tenant, ['payout']) }), 'VR403', /scopes do not include read/);
    for (const k of [w.ops, w.recon, w.gateway]) await rejectsWith(figures(w, { k }), '42501');
    await figures(w, { from: '2028-01-01', to: '2028-12-31' });
    for (const [from, to] of [['2027-01-01', '2028-01-02'], ['2027-01-02', '2027-01-01'], [null, '2027-01-01'], ['2027-01-01', null],
                              ['-infinity', '2027-01-01'], ['2027-01-01', 'infinity']]) {
      await rejectsWith(w.api.call('payment_figures', [from, to]), 'VR422', /at most 366 days/);
    }
  });

  test('after a restore nobody knows how many were sent and executed before the merchant has resumed', async () => {
    const database = await copyDatabase('vr_figures');
    try {
      const w = await merchantWorld({ database });
      await prefund(w, '1000');
      await executedPayout(w, '100');
      const longAgo = { from: '2026-01-01', to: '2026-01-31' };
      const prov = await provisioner(database);
      const { recovery_id } = await prov.call<{ recovery_id: string }>('prov_begin_recovery', ['primary lost; restored from the last backup']);
      await rejectsWith(figures(w, longAgo), 'VR423', /has not resumed since a recovery/);
      await prov.call('prov_complete_recovery_inventory', [recovery_id, 0]);
      await rejectsWith(figures(w, longAgo), 'VR423', /has not resumed since a recovery/);
      await resume(w, await financeFor(w.tenant, database));
      assert.deepEqual(await told(w), { accepted: '1: 100', sent: '1: 100', executed: '1: 100', not_compared: '1: 100' });
      await assertBookIntegrity(w.book, adminFor(database));
    } finally {
      await dropDatabase(database);
    }
  });
});
