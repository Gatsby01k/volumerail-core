// The report about one month of a merchant's payments (modules/month-check/, scripts/month-check.ts). The months are invented, so it
// is known what became of every payment. What matters most: whatever the report calls proved stays true when the files lose lines.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { checkMonth, standing, type Item, type Report } from '../../modules/month-check/check.ts';
import { CsvError, parseCsv, writeCsv } from '../../modules/month-check/csv.ts';
import { parseAmount, parseTime, readFiles, Refused } from '../../modules/month-check/files.ts';
import { renderList, renderPage } from '../../modules/month-check/page.ts';
import { committable, run } from '../../scripts/month-check.ts';
import { inventMonth, type Line, type Month } from '../fixtures/month.ts';

type Files = Record<string, string>;
const check = (settings: object, files: Files): Report => checkMonth(readFiles(JSON.stringify(settings), (f) => files[f]!));
const refusal = (settings: object, files: Files): string => {
  try {
    check(settings, files);
  } catch (err) {
    if (err instanceof Refused) return err.message;
    throw err;
  }
  return 'accepted';
};

/** A small month written by hand: what the merchant says, and what happened on an account that began with 1,000.00. */
function byHand(orders: [order: string, transaction: string, kind: string, amount: string, created: string, status: string][],
                lines: [time: string, transaction: string, type: string, effect: number][], more: object = {}, statement: object = {}): [object, Files] {
  let balance = 1000;
  return [{
    merchant: 'M', provider: 'P', month: '2026-11', currency: 'GHS', orders: { file: 'orders.csv' },
    statement: { file: 'statement.csv', format: 'pawapay', to: '2026-12-02', opening: '1000.00', closing: lines.reduce((b, l) => b + l[3], 1000).toFixed(2), ...statement },
    ...more,
  }, {
    'orders.csv': writeCsv([['order_id', 'transaction_id', 'kind', 'amount', 'created_at', 'status'], ...orders.map((o) => [...o.slice(0, 4), `2026-${o[4]}`, o[5]])]),
    'statement.csv': writeCsv([['Creation date', 'Transaction ID', 'Type', 'Amount', 'Balance'],
      ...lines.map(([time, id, type, effect]) => [`2026-${time}`, id, type, Math.abs(effect).toFixed(2), (balance += effect).toFixed(2)])]),
  }];
}
const shape = (r: Report): string[] => r.items.map((i) => `${i.order.transaction} ${i.code} ${i.doubt ?? 'proved'} ${i.amount}`);

describe('a month of payments: the files', () => {
  test('CSV is read strictly, and a file that is not one table is refused with the line', () => {
    assert.deepEqual(parseCsv('\uFEFFa;b\r\n"x;1";"say ""no"""\r\n\r\n"two\nlines";2\n'), {
      header: ['a', 'b'], rows: [{ line: 2, cells: ['x;1', 'say "no"'] }, { line: 4, cells: ['two\nlines', '2'] }],
    });
    assert.deepEqual(parseCsv('a\tb\n1,5\t').rows, [{ line: 2, cells: ['1,5', ''] }]);
    const refused: [string, RegExp][] = [
      ['', /empty/], ['a,b\n1,2,3\n', /line 2: 3 cells, but the header has 2/], ['a,b\n1\n', /line 2: 1 cells/], ['a,a\n1,2\n', /two columns are called "a"/],
      ['a,b\n"1,2\n3,4\n', /line 2: a quotation mark is never closed/], ['a,b\n"1"2,3\n', /line 2: there is text after/],
    ];
    for (const [text, says] of refused) assert.throws(() => parseCsv(text), (err) => err instanceof CsvError && says.test(err.message), JSON.stringify(text));
  });

  test('an amount or a time that can be read in two ways is not read', () => {
    const amounts: [string, number, bigint | undefined][] = [
      ['1250', 2, 125000n], ['1250.5', 2, 125050n], ['1,250.50', 2, 125050n], ['-12.00', 2, -1200n], ['+0.10', 2, 10n], ['1500', 0, 1500n], ['7.5000', 2, 750n],
      ['1,250', 2, undefined], ['1250,50', 2, undefined], ['12.345', 2, undefined], ['1 250.00', 2, undefined], ['1.25E+3', 2, undefined], ['GHS 5', 2, undefined], ['', 2, undefined],
    ];
    for (const [text, decimals, value] of amounts) assert.equal(parseAmount(text, decimals), value, JSON.stringify(text));
    const noon = Date.UTC(2026, 10, 5, 12);
    const times: [string, number | undefined][] = [
      ['2026-11-05 12:00:00', noon], ['2026-11-05T12:00:00.000Z', noon], ['2026-11-05 12:00', noon], ['2026-11-05 14:00:00+02:00', noon], ['2026-11-05', noon - 43_200_000],
      ['05/11/2026 12:00', undefined], ['2026-11-31', undefined], ['2026-11-05 25:00', undefined], ['Nov 5, 2026', undefined], ['', undefined],
    ];
    for (const [text, value] of times) assert.equal(parseTime(text), value, JSON.stringify(text));
  });

  test('what is not known, not needed or not whole is refused: with the file, the column and the line, and without the value', () => {
    const { settings, files } = inventMonth(1, { payouts: 20, deposits: 20, troubles: 1 });
    const cell = (file: string, line: number, column: string, value: string): Files => {
      const { header, rows } = parseCsv(files[file]!);
      rows.find((r) => r.line === line)!.cells[header.indexOf(column)] = value;
      return { ...files, [file]: writeCsv([header, ...rows.map((r) => r.cells)]) };
    };
    const column = (file: string, name: string, value: string): Files => {
      const { header, rows } = parseCsv(files[file]!);
      return { ...files, [file]: writeCsv([[...header, name], ...rows.map((r, i) => [...r.cells, i === 3 ? value : ''])]) };
    };
    const orders = settings.orders as object;
    const cases: [string, object, Files, RegExp, secret?: string][] = [
      ['a phone number in a column of its own', settings, cell('statement.csv', 3, 'MSISDN', '233241234567'), /statement\.csv, column "MSISDN": it holds personal data \(line 3\)/, '233241234567'],
      ['a name', settings, column('orders.csv', 'customerName', 'Ama Mensah'), /orders\.csv, column "customerName": it holds personal data/, 'Ama'],
      ['a phone number where nobody expects it', settings, cell('statement.csv', 4, 'Metadata', '0241234567'), /column "Metadata": something that looks like personal data or a secret \(phone, line 4\)/, '0241234567'],
      ['an address in an ID', settings, cell('orders.csv', 2, 'order_id', 'ama@example.com'), /column "order_id": something that looks like personal data or a secret \(email, line 2\)/, 'ama@'],
      ['a password', settings, column('orders.csv', 'note', 'password=hunter2hunter2'), /assigned-secret/, 'hunter2'],
      ['a type that nobody has explained', settings, cell('statement.csv', 5, 'Type', 'Chargeback'), /column "Type": settings\.statement\.types does not say what "Chargeback" is \(line 5\)/],
      ['a type that holds a number of somebody', settings, cell('statement.csv', 5, 'Type', 'Payout for 712204881'), /does not say what one of the values is \(line 5\)/, '712204881'],
      ['a status that nobody has explained', settings, cell('orders.csv', 5, 'status', 'constructor'), /does not say whether "constructor" is paid, failed or open \(line 5\)/],
      ['an ID that a spreadsheet has shortened', settings, cell('orders.csv', 6, 'transaction_id', '1.23457E+15'), /a spreadsheet has shortened the ID/, '1.23457E'],
      ['one ID with two stories', settings, { ...files, 'orders.csv': files['orders.csv']! + parseCsv(files['orders.csv']!).rows.slice(0, 1).map((r) => ['W-1', ...r.cells.slice(1)].join(',')).join('') }, /the ID stands on an earlier line too/],
      ['a time in another form', settings, cell('statement.csv', 2, 'Creation date', '01/11/2026 08:00'), /not a time such as 2026-11-05 14:03:59 \(line 2\)/],
      ['an amount in another form', settings, cell('bank.csv', 2, 'amount', '7000,00'), /bank\.csv, column "amount": not the amount of a receipt/],
      ['minutes in words', settings, cell('cases.csv', 2, 'minutes', 'half an hour'), /cases\.csv, column "minutes": not a whole number of minutes/],
      ['a column that is not there', { ...settings, orders: { ...orders, columns: { status: 'state' } } }, files, /orders\.csv: no column called "state"\. The file has "order_id"/],
      ['a column that may be left out, but was named', { ...settings, orders: { ...orders, columns: { order_amount: 'debt' } } }, files, /no column called "debt"/],
      ['a word in the settings that nobody reads', { ...settings, settlement_day: 1 }, files, /settings: unknown "settlement_day"/],
      ['a file for a part of the month', { ...settings, orders: { ...orders, from: '2026-11-03' } }, files, /settings\.orders: the file has to cover the whole month/],
      ['a sum without quotation marks', { ...settings, team_hour: 45 }, files, /settings\.team_hour has to be an amount in quotation marks/],
      ['lines that go nowhere', { ...settings, statement: { ...settings.statement, types: { Payout: 'other' } } },
        { ...files, 'statement.csv': inventMonth(1).statement(inventMonth(1).lines, { balances: false }).replace('MNO', 'MNO') }, /no column called "Balance"/],
    ];
    assert.equal(refusal(settings, files), 'accepted');
    for (const [name, s, f, says, secret] of cases) {
      const message = refusal(s, f);
      assert.match(message, says, name);
      if (secret) assert.ok(!message.includes(secret), `${name}: the message repeats the value`);
    }
  });

  test('files that do not belong together are refused, instead of calling every payment lost', () => {
    const { settings, files, lines, statement } = inventMonth(3, { payouts: 60, deposits: 60 });
    const orders = parseCsv(files['orders.csv']!);
    const other = (change: (cells: string[]) => string[]): Files => ({ ...files, 'orders.csv': writeCsv([orders.header, ...orders.rows.map((r) => change([...r.cells]))]) });
    const open = { ...settings, statement: { file: 'statement.csv', format: 'pawapay', to: '2026-12-02' } };
    const cases: [string, object, Files, RegExp][] = [
      ['other IDs', settings, other((c) => c.with(1, `x${c[1]}`)), /only 0 of \d+ paid orders are on the statement under their transaction ID/],
      ['another sum', settings, other((c) => c.with(3, `${c[3]!.slice(0, -1)}9`)), /payments have another amount on the statement than in the orders/],
      ['another clock', settings, other((c) => c.with(4, new Date(parseTime(c[4]!)! + 3 * 3_600_000).toISOString())), /One of the two files is not in UTC/],
      ['an order_id that names a player', settings, other((c) => c.with(0, `player-${c[1]!.charCodeAt(0) % 7}`)), /An order_id has to name one debt/],
      ['balances of another account', open, { ...files, 'statement.csv': statement(lines.map((l, i) => ({ ...l, balance: l.balance + (i % 3) * 700 }))) }, /the balance does not follow from the amount/],
    ];
    for (const [name, s, f, says] of cases) assert.match(refusal(s, f), says, name);
  });
});

describe('a month of payments: what the account shows', () => {
  test('a missing line is noticed by the balances, with its place and its sum', () => {
    const { settings, files, lines, statement } = inventMonth(5, { payouts: 30, deposits: 30, troubles: 1 });
    const account = (some: Line[], s: object = settings.statement, options = {}): Report['account'] =>
      check({ ...settings, statement: s }, { ...files, 'statement.csv': statement(some, options) }).account;
    const open = { file: 'statement.csv', format: 'pawapay', to: '2026-12-02' };
    const of = (a: Report['account']): object => ({ gaps: a.gaps.map((g) => [g.after, g.before, Number(g.missing)]), repeated: a.repeated.length, lines: a.lines.length });
    const n = lines.length;
    const without = (...i: number[]): Line[] => lines.filter((_, at) => !i.includes(at));

    assert.deepEqual(of(account(lines)), { gaps: [], repeated: 0, lines: n });
    assert.deepEqual(of(account(without(40))), { gaps: [[41, 42, lines[40]!.effect]], repeated: 0, lines: n - 1 }, 'one line in the middle');
    assert.deepEqual(of(account(without(0))), { gaps: [[undefined, 2, lines[0]!.effect]], repeated: 0, lines: n - 1 }, 'the first');
    assert.deepEqual(of(account(without(n - 1))), { gaps: [[n, undefined, lines[n - 1]!.effect]], repeated: 0, lines: n - 1 }, 'the last');
    assert.deepEqual(of(account(without(0, n - 1), open)), { gaps: [], repeated: 0, lines: n - 2 }, 'nobody has read the balances at the ends');

    assert.deepEqual(of(account(lines.toReversed())), { gaps: [], repeated: 0, lines: n }, 'the newest line first');
    assert.deepEqual(of(account([...lines.slice(0, 50), ...lines.slice(35)])), { gaps: [], repeated: 15, lines: n }, 'two exports that overlap');
    const moments = Map.groupBy(lines, (l) => l.time);
    assert.ok([...moments.values()].some((m) => m.length > 2), 'no moment has several lines');
    assert.deepEqual(of(account([...moments.values()].flatMap((m) => m.toReversed()))), { gaps: [], repeated: 0, lines: n }, 'lines of one second in another order');

    const signs = (a: Report['account']): string => a.lines.map((l) => l.sign * Number(l.amount)).join();
    assert.equal(signs(account(lines)), lines.map((l) => l.effect).join(), 'the balances say which way each line went');
    assert.equal(signs(account(lines, settings.statement, { signed: true })), lines.map((l) => l.effect).join());
  });

  test('every way in which the two sides can disagree has its name and its sum', () => {
    const said = ['paid', 'failed', 'open'];
    const out = said.flatMap((s) => ['none', 'once', 'back', 'twice', 'less'].map((w): [string, string] => [s, w]));
    const orders = out.flatMap(([s, w], i) => [
      [`P-${i}`, `out-${s}-${w}`, 'payout', '20.00', '11-05 10:00:00', s], [`D-${i}`, `in-${s}-${w}`, 'collection', '20.00', '11-05 10:00:00', s]] as [string, string, string, string, string, string][]);
    const lines = out.flatMap(([s, w]) => [['out', 'Payout', 'Failed payout refund', -1], ['in', 'Deposit', 'Deposit', 1]].flatMap(([side, type, back, sign]) => {
      const line = (at: string, what: unknown, effect: number): [string, string, string, number] => [`11-05 ${at}`, `${side}-${s}-${w}`, String(what), effect * Number(sign)];
      return w === 'none' ? [] : w === 'less' ? [line('11:00:00', type, 15)] : [line('11:00:00', type, 20),
        ...(w === 'back' ? [line('12:00:00', back, -20)] : w === 'twice' ? [line('12:00:00', type, 20)] : [])];
    })).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    assert.deepEqual(shape(check(...byHand(orders, lines))), [
      'out-paid-none PAID_NOT_THERE proved 2000', 'in-paid-none CREDITED_NO_MONEY proved 2000', 'out-paid-once AGREED proved 0', 'in-paid-once AGREED proved 0',
      'out-paid-back PAID_CAME_BACK proved 2000', 'in-paid-back TAKEN_BACK proved 2000', 'out-paid-twice PAID_TWICE proved 2000', 'in-paid-twice RECEIVED_TWICE proved 2000',
      'out-paid-less OTHER_AMOUNT proved 500', 'in-paid-less OTHER_AMOUNT proved 500',
      'out-failed-none AGREED proved 0', 'in-failed-none AGREED proved 0', 'out-failed-once FAILED_BUT_LEFT proved 2000', 'in-failed-once ARRIVED_UNNOTICED proved 2000',
      'out-failed-back AGREED proved 0', 'in-failed-back AGREED proved 0', 'out-failed-twice FAILED_BUT_LEFT proved 4000', 'in-failed-twice ARRIVED_UNNOTICED proved 4000',
      'out-failed-less FAILED_BUT_LEFT proved 1500', 'in-failed-less ARRIVED_UNNOTICED proved 1500',
      'out-open-none OPEN_NEVER_LEFT proved 2000', 'in-open-none OPEN_NOTHING_CAME proved 0', 'out-open-once OPEN_LEFT proved 2000', 'in-open-once ARRIVED_UNNOTICED proved 2000',
      'out-open-back OPEN_CAME_BACK proved 2000', 'in-open-back OPEN_NOTHING_CAME proved 0', 'out-open-twice PAID_TWICE proved 2000', 'in-open-twice ARRIVED_UNNOTICED proved 4000',
      'out-open-less OTHER_AMOUNT proved 500', 'in-open-less ARRIVED_UNNOTICED proved 1500',
    ]);
  });

  test('whatever went and came back, the finding is true of it, and what is at stake is the difference between the two sides', () => {
    const ways: number[][] = [[]];
    for (const way of ways) if (way.length < 3) ways.push(...[10, 20, -10, -20].map((m) => [...way, m]));
    const orders: Parameters<typeof byHand>[0] = [], lines: Parameters<typeof byHand>[1] = [], moved = new Map<string, number[]>();
    const pay = (id: string, said: string, way: number[]): void => {
      for (const [side, kind, sign] of [['out', 'payout', -1], ['in', 'collection', 1]] as const) {
        orders.push([`${side}-${id}`, `${side}-${id}`, kind, '20.00', '11-05 10:00:00', said]);
        moved.set(`${side}-${id}`, way);
        way.forEach((m, k) => lines.push([`11-05 1${k + 1}:00:00`, `${side}-${id}`, side === 'in' ? 'Deposit' : m > 0 ? 'Payout' : 'Failed payout refund', m * sign]));
      }
    };
    ways.forEach((way, n) => ['paid', 'failed', 'open'].forEach((said) => pay(`${said}-${n}`, said, way)));
    for (let n = 0; n < 20; n++) pay(`fine-${n}`, 'paid', [20]); // or the two files would seem not to belong together
    const { items } = check(...byHand(orders, lines.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))));
    assert.equal(items.length, 2 * (3 * 85 + 20));

    const left = (net: number): boolean => net > 0, untouched = (_: number, way: number[]): boolean => way.length === 0, undone = (net: number, way: number[]): boolean => net === 0 && way.length > 0;
    const TRUE: Partial<Record<Item['code'], (net: number, way: number[]) => boolean>> = {
      AGREED: () => true, // by its sum below
      PAID_TWICE: (net) => net >= 40, RECEIVED_TWICE: (net) => net >= 40, FAILED_BUT_LEFT: left, OPEN_LEFT: left, ARRIVED_UNNOTICED: left,
      PAID_NOT_THERE: untouched, CREDITED_NO_MONEY: untouched, OPEN_NEVER_LEFT: untouched, PAID_CAME_BACK: undone, TAKEN_BACK: undone, OPEN_CAME_BACK: undone,
      OPEN_NOTHING_CAME: (net) => net === 0, OTHER_AMOUNT: (net) => net !== 0 && net !== 20,
    };
    for (const i of items) {
      const way = moved.get(i.order.transaction)!, net = way.reduce((sum, m) => sum + m, 0), what = `${i.order.transaction} (${way.join()}): ${i.code} ${i.amount}`;
      if (i.doubt) assert.ok(way.length > 0 && way.every((m) => m < 0), what); // it came back, and nobody has seen it go
      else {
        assert.ok(TRUE[i.code]!(net, way), what);
        if (i.order.said !== 'open') assert.equal(Number(i.amount), 100 * Math.abs(net - (i.order.said === 'paid' ? 20 : 0)), what);
      }
    }
  });

  test('a correction by the provider that names a payment is a part of it, and a tax is not', () => {
    const orders = [['a', 'failed'], ['b', 'paid']].map(([id, said]): [string, string, string, string, string, string] => [`W-${id}`, id!, 'payout', '20.00', '11-05 10:00:00', said!]);
    const r = check(...byHand(orders, [['11-05 10:01:00', 'a', 'Payout', -20], ['11-07 10:00:00', 'A', 'Adjustment - Payouts debited in error', 20], ['11-08 10:00:00', 'b', 'Adjustment - Payouts not debited', -20],
      ['11-08 11:00:00', 'b', 'Adjustment - Excise tax', -0.5], ['11-09 11:00:00', '', 'Compensation - PawaPay fees reimbursement', 0.2]]));
    assert.deepEqual(shape(r), ['a AGREED proved 0', 'b AGREED proved 0']);
    assert.deepEqual([r.corrections.length, r.unexplained.length, r.fees.map((f) => Number(f.sum))], [2, 0, [50, -20]]);
  });

  test('a payout that was made again counts once as paid twice, unless the order is larger than its parts', () => {
    const again = byHand([
      ['W-1', 'a', 'payout', '20.00', '11-05 10:00:00', 'failed'], ['W-1', 'b', 'payout', '20.00', '11-05 10:30:00', 'paid'],
      ['W-2', 'c', 'payout', '20.00', '11-06 10:00:00', 'paid'], ['W-2', 'd', 'payout', '20.00', '11-06 10:30:00', 'paid'],
      ['W-3', 'e', 'payout', '20.00', '11-07 10:00:00', 'failed'], ['W-3', 'f', 'payout', '20.00', '11-07 10:30:00', 'paid'],
    ], [
      ['11-05 10:01:00', 'a', 'Payout', -20], ['11-05 10:31:00', 'b', 'Payout', -20], ['11-06 10:01:00', 'c', 'Payout', -20], ['11-06 10:31:00', 'd', 'Payout', -20],
      ['11-07 10:01:00', 'e', 'Payout', -20], ['11-07 10:02:00', 'e', 'Failed payout refund', 20], ['11-07 10:31:00', 'f', 'Payout', -20],
    ]);
    const r = check(...again);
    assert.deepEqual(shape(r), ['a PAID_TWICE proved 2000', 'b AGREED proved 0', 'c AGREED proved 0', 'd PAID_TWICE proved 2000', 'e AGREED proved 0', 'f AGREED proved 0']);
    assert.deepEqual(r.items.map((i) => i.others.join()), ['b', '', '', 'c', '', '']);

    const [settings, files] = again;
    const orders = parseCsv(files['orders.csv']!);
    const parts = { ...files, 'orders.csv': writeCsv([[...orders.header, 'order_amount'], ...orders.rows.map((row) => [...row.cells, row.cells[0] === 'W-2' ? '40.00' : '20.00'])]) };
    assert.deepEqual(shape(check(settings, parts)).slice(2, 4), ['c AGREED proved 0', 'd AGREED proved 0']);
  });

  test('a payment is not proved, and the report says why, whenever something about it could be missing', () => {
    const order = (id: string, at: string, amount = '20.00', status = 'paid'): [string, string, string, string, string, string] => [`W-${id}`, id, 'payout', amount, at, status];
    const all = [order('a', '11-02 10:00:00'), order('b', '11-20 10:00:00', '30.00', 'failed'), order('c', '11-30 20:00:00', '40.00')];
    const lines: [string, string, string, number][] = [['11-02 10:01:00', 'a', 'Payout', -20], ['11-20 10:01:00', 'b', 'Payout', -30], ['11-25 09:00:00', '', 'Top up', 5],
      ['11-30 20:01:00', 'c', 'Payout', -40]];
    const [settings, files] = byHand(all, lines) as [{ statement: object }, Files];
    const change = (statement: object, text = files['statement.csv']!): string[] =>
      shape(check({ ...settings, statement: { ...settings.statement, ...statement } }, { ...files, 'statement.csv': text })).map((s) => s.split(' ').slice(0, 3).join(' '));
    const proved = ['a AGREED proved', 'b FAILED_BUT_LEFT proved', 'c AGREED proved'];
    assert.deepEqual(change({}), proved);
    assert.deepEqual(change({ to: '2026-11-30' }), [...proved.slice(0, 2), 'c AGREED late'], 'four hours are not enough');
    assert.deepEqual(change({ closing: undefined }), [...proved.slice(0, 2), 'c AGREED late'], 'nobody has read the last balance');
    assert.deepEqual(change({ opening: undefined }), ['a AGREED early', ...proved.slice(1)], 'nobody has read the first balance');
    assert.deepEqual(change({ opening: '1010.00' }), ['a AGREED gap', ...proved.slice(1)], 'what is missing before the first line may have come after this order');
    assert.deepEqual(change({}, files['statement.csv']!.split('\r\n').filter((l) => !l.includes(',b,')).join('\r\n')), ['a AGREED gap', 'b AGREED gap', 'c AGREED proved'],
      'a payout whose line is missing looks as if it had failed');
    const bare = parseCsv(files['statement.csv']!);
    assert.deepEqual(change({ columns: { balance: 'none' } }, writeCsv([[...bare.header.slice(0, 4), 'none'], ...bare.rows.map((r) => [...r.cells.slice(0, 4), r.cells[4]!])])), proved);
    const types = { 'Payout': 'payout', 'Top up': 'topup' };
    const listed = { file: 'statement.csv', to: '2026-12-02', types, columns: { time: 'Creation date', transaction_id: 'Transaction ID', type: 'Type', amount: 'Amount' } };
    assert.deepEqual(shape(check({ ...settings, statement: listed }, { ...files, 'statement.csv': writeCsv([bare.header.slice(0, 4), ...bare.rows.map((r) => r.cells.slice(0, 4))]) })).map((s) => s.split(' ')[2]),
      ['balances', 'balances', 'balances'], 'a statement without balances proves nothing');

    const stranger = (at: string, type: string, effect: number): string[] => shape(check(...byHand(all.with(0, order('a', '11-02 10:00:00', '20.00', 'failed')), [...lines, [at, 'x', type, effect]]))).map((s) => s.split(' ').slice(0, 3).join(' '));
    assert.deepEqual(stranger('12-01 09:00:00', 'Failed payout refund', 20), ['a FAILED_BUT_LEFT stranger', ...proved.slice(1)], 'a return that names no payout could be the one');
    assert.deepEqual(stranger('12-01 09:00:00', 'Failed payout refund', 21), ['a FAILED_BUT_LEFT proved', ...proved.slice(1)], 'one of another amount could not');
    assert.deepEqual(stranger('12-01 09:00:00', 'Adjustment - Other', 20), ['a FAILED_BUT_LEFT stranger', ...proved.slice(1)], 'so could a correction');
    assert.deepEqual(stranger('12-01 09:00:00', 'Deposit', 20), ['a FAILED_BUT_LEFT proved', ...proved.slice(1)], 'a deposit is no return of a payout');
    assert.deepEqual(shape(check(...byHand([order('a', '11-02 10:00:00')], [['11-03 10:00:00', 'x', 'Payout', -20]]))), ['a PAID_NOT_THERE stranger 2000'], 'the payout may be there under another ID');
    assert.deepEqual(shape(check(...byHand([order('a', '11-02 10:00:00')], [['11-03 10:00:01', 'x', 'Payout', -20]]))), ['a PAID_NOT_THERE proved 2000'], 'but not after more than a day');
    assert.deepEqual(shape(check(...byHand([order('a', '11-02 10:00:00')], [['11-03 10:00:00', 'a', 'Failed payout refund', 20]]))), ['a PAID_CAME_BACK half 2000']);
  });

  test('settlements are found at the bank by their reference or their sum, and what is missing is said only when it is due', () => {
    const lines: [string, string, string, number][] = ['w1', 'w2', 'w3', 'w4', 'w5'].map((id, i) => [`11-${String(3 + 5 * i).padStart(2, '0')} 09:00:00`, id === 'w1' ? 'settle-w1' : id, 'Withdrawal', -100 - i]);
    lines.push(['11-24 09:00:00', '', 'Cancelled withdrawal reversal', 103]);
    lines.sort((a, b) => (a[0] < b[0] ? -1 : 1));
    const [settings, files] = byHand([['W', 'a', 'payout', '1.00', '11-01 10:00:00', 'failed']], lines);
    const outcomes = (bank: string[][] | undefined, more: object = {}): string[] => check(
      { ...settings, ...(bank ? { bank: { file: 'bank.csv', to: '2026-11-25' } } : {}), ...more }, { ...files, 'bank.csv': writeCsv([['date', 'amount', 'reference'], ...bank ?? []]) })
      .settlements.map((s) => `${s.line.transaction} ${s.outcome} ${s.received} ${s.days}`);
    const bank = [['2026-11-04', '99.00', 'FROM P SETTLE-W1'], ['2026-11-15', '101.00', ''], ['2026-11-01', '102.00', 'before it was sent']];
    assert.deepEqual(outcomes(bank, { settlement_days: 3 }), ['settle-w1 differs 9900 1', 'w2 late 10100 7', 'w3 missing 0 12', 'w4 returned 0 7', 'w5 early 0 2']);
    assert.deepEqual(outcomes(bank), ['settle-w1 differs 9900 1', 'w2 received 10100 7', 'w3 missing 0 12', 'w4 returned 0 7', 'w5 early 0 2'], 'nobody has said when they are due');
    assert.deepEqual(outcomes(undefined).map((s) => s.split(' ')[1]), ['unknown', 'unknown', 'unknown', 'returned', 'unknown'], 'without a file of the bank nothing is known');
  });
});

/** The month with some lines taken out of the statement, and with or without somebody who has read the balances at its ends. */
function damaged(m: Month, seed: number): { report: Report; removed: Line[]; closed: boolean } {
  let a = seed;
  const next = (): number => (a = (a * 48_271) % 2_147_483_647) / 2_147_483_647;
  const lost = new Set<number>();
  for (let i = Math.ceil(next() * 6); i > 0; i--) lost.add(Math.floor(next() * m.lines.length));
  if (next() < 0.3) for (let i = Math.floor(m.lines.length * (0.6 + 0.4 * next())); i < m.lines.length; i++) lost.add(i); // the export was cut off
  const closed = next() < 0.5;
  const kept = m.lines.filter((_, i) => !lost.has(i));
  const { opening, closing, ...open } = m.settings.statement;
  const settings = { ...m.settings, statement: closed ? m.settings.statement : open };
  return { report: check(settings, { ...m.files, 'statement.csv': m.statement(kept) }), removed: [...lost].map((i) => m.lines[i]!), closed };
}

describe('a month of payments: the truth', () => {
  const truth = (m: Month, i: Item): number => Math.abs(m.truth.net.get(i.order.transaction)!);

  test('in an invented month the report finds what was put into it: all of it, and nothing else', () => {
    for (let seed = 1; seed <= 24; seed++) {
      const m = inventMonth(seed, { signed: seed % 2 === 0 });
      const r = check(m.settings, m.files);
      const where = `month ${seed}`;
      assert.deepEqual(r.items.filter((i) => i.code !== m.truth.codes.get(i.order.transaction)).map((i) => i.order.transaction), [], where);
      assert.deepEqual(r.items.filter((i) => Math.abs(Number(i.net)) !== truth(m, i)).map((i) => i.order.transaction), [], where);
      assert.deepEqual(r.items.filter((i) => i.doubt && i.doubt !== 'stranger'), [], `${where}: the statement is whole`);
      assert.deepEqual(r.unexplained.map((l) => l.transaction).sort(), m.truth.unexplained.toSorted(), where);
      assert.deepEqual(Object.fromEntries(r.settlements.map((s) => [s.line.transaction, s.outcome])), m.truth.settlements, where);
      assert.deepEqual([r.corrections.length, r.strays.length, r.older.length, r.account.gaps.length], [m.truth.corrections, m.truth.strays, 0, 0], where);
      const fees = m.lines.filter((l) => / fees$| tax$/.test(l.type) && l.time < r.settings.to).reduce((sum, l) => sum - l.effect, 0);
      assert.equal(Number(r.fees.reduce((sum, f) => sum + f.sum, 0n)), fees, where);
      assert.ok(renderPage(r).includes('need an answer'), where); // it adds the account up, and throws if the sums do not meet
    }
  });

  test('what the report calls proved stays true when lines are missing from the statement', () => {
    let proved = 0;
    let doubted = 0;
    for (let seed = 1; seed <= 90; seed++) {
      const m = inventMonth(1 + (seed % 15), { payouts: 60, deposits: 60, troubles: 2 });
      const { report, removed, closed } = damaged(m, seed);
      const whole = check(m.settings, m.files);
      const before = new Map(whole.items.map((i) => [i.order.transaction, standing({ ...i, doubt: undefined })]));
      for (const i of report.items) {
        if (i.doubt) { doubted++; continue; }
        proved++;
        const what = `seed ${seed}, ${i.order.transaction}: ${i.code}, but it was ${m.truth.codes.get(i.order.transaction)}`;
        assert.equal(Math.abs(Number(i.net)), truth(m, i), what);
        assert.equal(standing(i), before.get(i.order.transaction), what);
      }
      if (closed) assert.equal(Number(report.account.gaps.reduce((sum, g) => sum + g.missing, 0n)), removed.reduce((sum, l) => sum + l.effect, 0), `seed ${seed}: the gaps add up to what was taken out`);
      assert.ok(renderPage(report).includes('What these files cannot prove'), `seed ${seed}`);
    }
    assert.ok(proved > 1_000 && doubted > 1_000, `${proved} proved and ${doubted} not: the test does not see both`);
  });

  test('two missing lines that stood together and cancel each other leave no trace, and change no sum', () => {
    const [settings, files] = byHand([['W-1', 'a', 'payout', '20.00', '11-05 10:00:00', 'paid']],
      [['11-05 10:01:00', 'a', 'Payout', -20], ['11-05 10:02:00', 'a', 'Failed payout refund', 20], ['11-06 10:00:00', 'b', 'Top up', 5]]);
    const cut = { ...files, 'statement.csv': files['statement.csv']!.split('\r\n').toSpliced(1, 2).join('\r\n') };
    assert.deepEqual([check(settings, files), check(settings, cut)].map((r) => [shape(r)[0], r.account.gaps.length]),
      [['a PAID_CAME_BACK proved 2000', 0], ['a PAID_NOT_THERE proved 2000', 0]]);
  });

  test('the team\'s time counts as answered only where the statement had the answer', () => {
    const [settings, files] = byHand([
      ['1', 'a', 'payout', '20.00', '11-05 10:00:00', 'failed'], ['2', 'b', 'payout', '30.00', '11-06 10:00:00', 'open'], ['3', 'c', 'payout', '40.00', '12-01 10:00:00', 'paid']],
      [['11-05 10:01:00', 'a', 'Payout', -20], ['11-06 10:01:00', 'b', 'Payout', -30]], { cases: { file: 'cases.csv' } }, { to: '2026-12-01' });
    const r = check(settings, { ...files, 'cases.csv': 'transaction_id,minutes\nA,10\nb,20\nc,40\nz,80\n' });
    assert.deepEqual(r.cases, { count: 4, minutes: 150, answered: { count: 1, minutes: 10 } }, 'money that left without an answer, a payment that is not proved and one that nobody knows are no answers');
    assert.equal(r.items.length, 2, 'a payment of the next month is not counted');
  });
});

describe('a month of payments: the report', () => {
  test('nothing from a file can act in the page or in a spreadsheet, and the page loads nothing', () => {
    const evil = '<img src=x onerror=alert(1)>';
    const formula = '=HYPERLINK("https://example.com";"open")';
    const [settings, files] = byHand([[evil, formula, 'payout', '20.00', '11-05 10:00:00', 'paid'], ['@SUM(1)', '"&amp;"', 'payout', '30.00', '11-05 10:00:00', 'failed']],
      [['11-05 10:01:00', '"&amp;"', 'Payout', -30], ['11-06 10:01:00', evil, 'Payout', -7]], { merchant: evil, provider: evil, currency: '<b>' });
    const r = check(settings, files);
    const page = renderPage(r);
    const tags = [...page.matchAll(/<[^>]*>/g)].map((m) => m[0]);
    assert.deepEqual(tags.filter((t) => /^<\/?(?:img|script|iframe|object|embed|link|svg|form|input|base|b>.*<)/i.test(t) || /\s(?:src|on\w+)=|href="(?!#)|url\(/i.test(t)), []);
    assert.doesNotMatch(/<style>([\s\S]*)<\/style>/.exec(page)![1]!, /url\(|@import/);
    assert.match(page, /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"/);
    assert.ok(page.includes('&#60;img src=x onerror=alert(1)&#62;'), 'it is shown as it was written');
    const { rows } = parseCsv(renderList(r));
    assert.ok(rows.length >= 3);
    for (const { cells } of rows) for (const c of cells) assert.doesNotMatch(c, /^[=+@\t\r]|^-(?!\d+(?:\.\d+)?$)/, 'a spreadsheet would run it');
  });

  test('the page says first what is proved, and never calls an unknown payment failed or right', () => {
    const m = inventMonth(9);
    const text = (r: Report): string => renderPage(r).replace(/<style>[\s\S]*<\/style>/, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    const says = (page: string, what: RegExp): void => assert.ok(what.test(page), `the page does not say ${what}`);
    const whole = check(m.settings, m.files);
    const asked = [...whole.items.filter((i) => !i.doubt && i.amount > 0n), ...whole.unexplained].length;
    says(text(whole), new RegExp(`${asked} payments need an answer GHS [\\d,.]+ is at stake\\. .* For \\d+ of the ${whole.items.length} payments that were ordered in November, your records and the account agree`));
    const box = [/^.*? (\d+) payments need an answer/, /(\d+) of them were ordered in November/, /The other (\d+) are on the account/, /of the (\d+) payments that were ordered/, /For (\d+) of the/, /For (\d+), worth/, /(\d+) deposits have no final answer, but no money/];
    const boxes = [1, 2, 4, 9].map((seed) => {
      const { settings, files } = inventMonth(seed);
      const page = text(check(settings, files));
      return box.map((what) => Number(what.exec(page)?.[1] ?? 0));
    });
    assert.deepEqual(boxes.at(-1)!.filter((n) => n === 0), [], 'a number is not in the first box');
    for (const [asked, ordered, others, all, agreed, unproved, idle] of boxes as [number, number, number, number, number, number, number][]) {
      assert.deepEqual([ordered + others, ordered + agreed + unproved + idle], [asked, all], 'the numbers of the first box do not add up');
    }
    says(text(whole), /Is the statement complete\? Yes\./);

    const { format, opening, closing, ...plain } = m.settings.statement;
    const bare = check({ ...m.settings, bank: undefined, cases: undefined, statement: { ...plain,
      columns: { time: 'Creation date', transaction_id: 'Transaction ID', type: 'Type', amount: 'Amount' },
      types: { ...Object.fromEntries(m.lines.map((l) => [l.type, / fees$| tax$/.test(l.type) ? 'fee' : 'other'])), 'Payout': 'payout', 'Failed payout refund': 'payout_return', 'Refund': 'refund', 'Failed refund reversal': 'refund_return',
        'Deposit': 'collection', 'Top up': 'topup', 'Withdrawal': 'settlement' } } }, { ...m.files, 'statement.csv': m.statement(m.lines, { signed: true, balances: false }) });
    assert.ok(bare.items.every((i) => i.doubt === 'balances'));
    const said = text({ ...bare, unexplained: [] });
    says(said, /These files cannot prove what became of your payments/);
    says(said, /It does not show whether it is complete\./);
    says(said, /Unknown\. \d+ settlements?, together GHS [\d,.]+, left the account for your bank\. We have no file of the bank/);
    says(said, /Nobody told us how long your team worked on these payments, so the full cost is unknown/);
    assert.ok(!/your records and the account agree\.|need an answer/.test(said), 'it calls something right or wrong');
  });

  test('the program writes two files beside the merchant\'s own, and reads no other file than those of the folder', () => {
    const folder = mkdtempSync(join(tmpdir(), 'vr-month-'));
    try {
      const m = inventMonth(2, { payouts: 30, deposits: 30, troubles: 1 });
      const given: Files = { ...m.files, 'month.json': JSON.stringify(m.settings) };
      for (const [name, text] of Object.entries(given)) writeFileSync(join(folder, name), text);
      const said: string[] = [];
      run(folder, (line) => said.push(line));
      assert.match(said[0]!, /^\d+ payments: \d+ agree, \d+ contradict, \d+ without an answer, \d+ not provable; 2 movements without an order; 0 gaps in the statement$/);
      assert.deepEqual(readdirSync(folder).sort(), [...Object.keys(given), 'findings.csv', 'report.html'].sort());
      for (const [name, text] of Object.entries(given)) assert.equal(readFileSync(join(folder, name), 'utf8'), text, `${name} was changed`);
      assert.ok(readFileSync(join(folder, 'report.html'), 'utf8').startsWith('<!doctype html>'));

      writeFileSync(join(folder, 'orders.csv'), Buffer.from('order_id,transaction_id\nW\xE9,1\n', 'latin1'));
      assert.throws(() => run(folder, () => {}), /orders\.csv is not a text in UTF-8/);
      writeFileSync(join(folder, 'orders.csv'), given['orders.csv']!);
      writeFileSync(join(folder, 'month.json'), JSON.stringify({ ...m.settings, orders: { file: '../orders.csv' } }));
      assert.throws(() => run(folder, () => {}), /a file has to lie in the folder itself/);
      writeFileSync(join(folder, 'month.json'), JSON.stringify({ ...m.settings, statement: { ...m.settings.statement, file: 'findings.csv' } }));
      assert.throws(() => run(folder, () => {}), /findings\.csv: the program writes a file of this name/);
      assert.throws(() => run(join(folder, 'none'), () => {}), /there is no folder/);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test('a new run never erases what the team has written into the list', () => {
    const folder = mkdtempSync(join(tmpdir(), 'vr-month-'));
    try {
      const m = inventMonth(2, { payouts: 30, deposits: 30, troubles: 1 });
      for (const [name, text] of Object.entries({ ...m.files, 'month.json': JSON.stringify(m.settings) })) writeFileSync(join(folder, name), text);
      const list = join(folder, 'findings.csv');
      run(folder, () => {});
      const first = readFileSync(list, 'utf8');
      run(folder, () => {});
      assert.equal(readFileSync(list, 'utf8'), first, 'a list without notes is written anew');
      const { header, rows } = parseCsv(first);
      rows[2]!.cells[header.indexOf('what_you_found_out')] = 'the player has the money';
      const saved = [header, ...rows.map((r) => r.cells)].map((cells) => cells.join(';')).join('\r\n'); // as a spreadsheet saves it
      for (const text of [saved, 'our own list\nof something else\n', 'a,b\n1\n']) {
        writeFileSync(list, text);
        assert.throws(() => run(folder, () => {}), /findings\.csv has notes in it/);
        assert.equal(readFileSync(list, 'utf8'), text);
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test('a folder that git could commit is refused, in this repository and in any other', () => {
    const root = join(import.meta.dirname, '../..');
    const other = mkdtempSync(join(tmpdir(), 'vr-month-'));
    try {
      assert.deepEqual([root, join(root, 'months/acme'), join(root, '.tmpx'), join(root, '..x'), join(root, '.tmp/acme'), other].map(committable), [true, true, true, true, false, false]);
      assert.throws(() => run(join(import.meta.dirname, '../fixtures'), () => {}), /lies in a git repository/);
      const shouted = join(root, 'TESTS/FIXTURES');
      if (existsSync(shouted)) assert.throws(() => run(shouted.toUpperCase(), () => {}), /lies in a git repository/, 'the same folder in other letters');
      mkdirSync(join(other, '.git'));
      mkdirSync(join(other, 'merchants/acme'), { recursive: true });
      assert.equal(committable(join(other, 'merchants/acme')), true, 'another repository');
      assert.throws(() => run(join(other, 'merchants/acme'), () => {}), /lies in a git repository/);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});
