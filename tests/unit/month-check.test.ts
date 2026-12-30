// The report about one month of a merchant's payments (modules/month-check/, scripts/month-check.ts). The months are invented, so it
// is known what became of every payment. What matters most: whatever the report calls proved stays true when the files lose lines.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { checkMonth, standing, type Item, type Report } from '../../modules/month-check/check.ts';
import { CsvError, parseCsv, writeCsv } from '../../modules/month-check/csv.ts';
import { parseAmount, parseTime, readFiles, Refused, type StatementLine } from '../../modules/month-check/files.ts';
import { renderList, renderPage } from '../../modules/month-check/page.ts';
import { follow, movements } from '../../modules/month-check/statement.ts';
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
    for (const end of ['\n', '\r', '\r\n']) assert.deepEqual(parseCsv(['a,b', '1,2', '', '3,4'].join(end)).rows, [{ line: 2, cells: ['1', '2'] }, { line: 4, cells: ['3', '4'] }], JSON.stringify(end));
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
      ['2026-11-05T17:30:00+05:30', noon], ['2026-11-05 08:30:00 -0330', noon], ['2026-11-05 12:00:00.25', noon + 250],
      ['2026-13-05', undefined], ['2026-00-05', undefined], ['2026-02-29', undefined], ['2026-11-05 24:00', undefined], ['2026-11-05 10:60', undefined], ['2026-11-05 10:00:60', undefined],
      ['05/11/2026 12:00', undefined], ['2026-11-31', undefined], ['2026-11-05 25:00', undefined], ['Nov 5, 2026', undefined], ['', undefined],
    ];
    for (const [text, value] of times) assert.equal(parseTime(text), value, JSON.stringify(text));
  });

  test('what is not known, not needed or not whole is refused: with the file, the column and the line, and without the value', () => {
    const { settings, files, lines, statement } = inventMonth(1, { payouts: 20, deposits: 20, troubles: 1 });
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
    const card = `4${'1'.repeat(15)}`;
    const noted = (note: (i: number) => string): Files => {
      const { header, rows } = parseCsv(files['orders.csv']!);
      return { ...files, 'orders.csv': writeCsv([[...header, 'note'], ...rows.map((r, i) => [...r.cells, note(i)])]) };
    };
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
      ['an order with a day and no hour', settings, cell('orders.csv', 3, 'created_at', '2026-11-05'), /^orders\.csv, column "created_at": not a time such as 2026-11-05 14:03:59 \(line 3\)$/],
      ['an answer with a day and no hour', settings, cell('orders.csv', 3, 'finished_at', '2026-11-30'), /^orders\.csv, column "finished_at": not a time/],
      ['a movement with a day and no hour', settings, cell('statement.csv', 3, 'Creation date', '2026-11-05'), /^statement\.csv, column "Creation date": not a time/],
      ['a statement in two currencies', settings, column('statement.csv', 'Currency', 'KES'), /^statement\.csv, column "Currency": another currency than the GHS of this report \(line 5\)$/],
      ['a receipt in another currency', settings, { ...files, 'bank.csv': 'date,amount,ccy\n2026-11-05,5.00,ghs\n2026-11-06,6.00,USD\n' }, /^bank\.csv, column "ccy": another currency than the GHS of this report \(line 3\)$/],
      ['a time in another form', settings, cell('statement.csv', 2, 'Creation date', '01/11/2026 08:00'), /not a time such as 2026-11-05 14:03:59 \(line 2\)/],
      ['an amount in another form', settings, cell('bank.csv', 2, 'amount', '7000,00'), /bank\.csv, column "amount": not the amount of a receipt/],
      ['minutes in words', settings, cell('cases.csv', 2, 'minutes', 'half an hour'), /cases\.csv, column "minutes": not a whole number of minutes/],
      ['a column that is not there', { ...settings, orders: { ...orders, columns: { status: 'state' } } }, files, /orders\.csv: no column called "state"\. The file has "order_id"/],
      ['a column that may be left out, but was named', { ...settings, orders: { ...orders, columns: { order_amount: 'debt' } } }, files, /no column called "debt"/],
      ['a currency that was named, but is not there', { ...settings, orders: { ...orders, columns: { currency: 'money' } } }, files, /no column called "money"/],
      ['a word in the settings that nobody reads', { ...settings, settlement_day: 1 }, files, /settings: unknown "settlement_day"/],
      ['a file for a part of the month', { ...settings, orders: { ...orders, from: '2026-11-03' } }, files, /settings\.orders: the file has to cover the whole month/],
      ['a sum without quotation marks', { ...settings, team_hour: 45 }, files, /settings\.team_hour has to be an amount in quotation marks/],
      ['a number of a card in every line', settings, noted(() => card), /column "note": something that looks like personal data or a secret \(card-number, lines 2, 3, 4, 5, 6 and \d+ more\)/, card],
      ['a phone number in a column without a name', settings, column('orders.csv', '', '0241234567'), /orders\.csv, column 8: something that looks like personal data or a secret \(phone, line 5\)/, '0241234567'],
      ['a quotation mark that nobody closes', settings, { ...files, 'cases.csv': 'transaction_id,minutes\n"a,5\n' }, /^cases\.csv, line 2: a quotation mark is never closed$/],
      ['no orders', settings, { ...files, 'orders.csv': files['orders.csv']!.split('\r\n')[0]! }, /^orders\.csv: there is no line under the header$/],
      ['no movements', settings, { ...files, 'statement.csv': files['statement.csv']!.split('\r\n')[0]! }, /^statement\.csv: there is no line under the header$/],
      ['an order of nothing', settings, cell('orders.csv', 4, 'amount', '0.00'), /^orders\.csv, column "amount": an order needs an amount above zero \(line 4\)$/],
      ['a receipt of nothing', settings, cell('bank.csv', 2, 'amount', '0.00'), /^bank\.csv, column "amount": not the amount of a receipt, such as 1250\.50 \(line 2\)$/],
      ['money that left the bank', settings, cell('bank.csv', 2, 'amount', '-7000.00'), /not the amount of a receipt/],
      ['another provider, but nobody says which orders are its own', { ...settings, orders: { ...orders, provider: 'P1' } }, files, /^orders\.csv: no column called "provider", which says through whom an order went$/],
      ['no month', { ...settings, month: undefined }, files, /^settings\.month is missing$/],
      ['a thirteenth month', { ...settings, month: '2026-13' }, files, /^settings\.month has to be a month such as 2026-11$/],
      ['a merchant without a name', { ...settings, merchant: ' ' }, files, /^settings\.merchant is missing$/],
      ['a merchant that is a number', { ...settings, merchant: 5 }, files, /^settings\.merchant is missing$/],
      ['a time instead of a day', { ...settings, bank: { file: 'bank.csv', to: '2026-12-05 10:00' } }, files, /^settings\.bank\.to has to be a day such as 2026-11-05$/],
      ...[-1, 61, 1.5, '3', null].map((days): [string, object, Files, RegExp] => [`${days} days`, { ...settings, settlement_days: days }, files, /^settings\.settlement_days has to be a whole number from 0 to 60$/]),
      ...[null, [], 'orders.csv'].map((source): [string, object, Files, RegExp] => [`orders: ${JSON.stringify(source)}`, { ...settings, orders: source }, files, /settings\.orders has to be an object/]),
      ['columns that are a list', { ...settings, orders: { ...orders, columns: ['order_id'] } }, files, /^settings\.orders\.columns has to be an object$/],
      ['kinds that are a word', { ...settings, orders: { ...orders, kinds: 'payout' } }, files, /settings\.orders\.kinds is missing: say for each word of the file which of payout, refund, collection it is/],
      ['a type that goes both ways, and no sign', { ...settings, statement: { ...settings.statement, types: { 'Adjustment - Other': 'other' } } }, files,
        /^statement\.csv, column "Type": no sign says whether this went into the account or out of it\. If the type always goes one way, call it other_in or other_out \(line \d+\)$/],
      ['a transfer, and no sign', { ...settings, statement: { ...settings.statement, types: { Withdrawal: 'transfer' } } }, files, /call it transfer_in or transfer_out \(line/],
      ['lines that go nowhere', { ...settings, statement: { ...settings.statement, types: { Payout: 'other' } } },
        { ...files, 'statement.csv': inventMonth(1).statement(inventMonth(1).lines, { balances: false }).replace('MNO', 'MNO') }, /no column called "Balance"/],
    ];
    const accepted: [string, object, Files][] = [
      ['nothing is wrong', settings, files],
      ['a number that is no card but for the sum of its digits', settings, noted((i) => (i === 3 ? card : `n${i}`))],
      ['an ID that is no card but for the sum of its digits', settings, { ...files, 'cases.csv': `transaction_id,minutes\n${card},5\n` }],
      ['nothing at the bank, and nothing for the team', settings, { ...files, 'bank.csv': 'date,amount,reference\n', 'cases.csv': 'transaction_id,minutes\n' }],
      ['a case that took no time', settings, cell('cases.csv', 2, 'minutes', '0')],
      ['types that go both ways, with signs', { ...settings, statement: { ...settings.statement, types: { 'Adjustment - Other': 'other', Withdrawal: 'transfer' } } },
        { ...files, 'statement.csv': statement(lines, { signed: true }) }],
      ...[0, 60].map((days): [string, object, Files] => [`${days} days`, { ...settings, settlement_days: days }, files]),
    ];
    for (const [name, s, f] of accepted) assert.equal(refusal(s, f), 'accepted', name);
    for (const [name, s, f, says, secret] of cases) {
      const message = refusal(s, f);
      assert.match(message, says, name);
      if (secret) assert.ok(!message.includes(secret), `${name}: the message repeats the value`);
    }

    const gone = (n: number): Files => {
      const { header, rows } = parseCsv(files['orders.csv']!);
      return { ...files, 'orders.csv': writeCsv([header, ...rows.map((r, i) => (i < n ? r.cells.with(header.indexOf('status'), 'gone') : r.cells))]) };
    };
    const why = 'orders.csv, column "status": settings.orders.statuses does not say whether "gone" is paid, failed or open';
    assert.deepEqual([1, 5, 7].map((n) => refusal(settings, gone(n))), [`${why} (line 2)`, `${why} (lines 2, 3, 4, 5, 6)`, `${why} (lines 2, 3, 4, 5, 6 and 2 more)`]);
    assert.equal(refusal({ ...settings, merchant: '', month: 'November' }, files), '2 things have to be put right:\n- settings.month has to be a month such as 2026-11\n- settings.merchant is missing');
  });

  test('the columns may stand in any order, a row may stand there twice, and the orders of another provider are left out', () => {
    const { settings, files } = inventMonth(2, { payouts: 20, deposits: 20, troubles: 1 });
    const same = (r: Report): object => ({ items: r.items.map(({ order: { line: _, ...order }, lines, ...i }) => ({ ...i, order, lines: lines.length })), fees: r.fees, cases: r.cases, waits: r.waits });
    const whole = same(check(settings, files));
    for (let first = 0; first < 12; first++) {
      const turned = Object.fromEntries(Object.entries(files).map(([name, text]) => {
        const { header, rows } = parseCsv(text);
        const at = first % header.length;
        return [name, writeCsv([header, ...rows.map((r) => r.cells)].map((cells) => [...cells.slice(at), ...cells.slice(0, at)]))];
      }));
      assert.deepEqual(same(check(settings, turned)), whole, `each file begins with its column ${first}`);
    }

    const { header, rows } = parseCsv(files['orders.csv']!);
    const orders = (more: string[][], all = rows.map((r) => r.cells)): Files => ({ ...files, 'orders.csv': writeCsv([header, ...all, ...more]) });
    assert.deepEqual(same(check(settings, orders([rows[4]!.cells, rows[9]!.cells]))), whole, 'two exports that overlap');

    const other = Array.from({ length: 3 }, (_, i) => ['W', `other-${i}`, 'payout', '5.00', '2026-11-05 10:00:00', 'paid', '', 'P2']);
    const mixed = writeCsv([[...header, 'provider'], ...rows.map((r) => [...r.cells, 'P1']), ...other]);
    const r = check({ ...settings, orders: { file: 'orders.csv', provider: 'P1' } }, { ...files, 'orders.csv': mixed });
    assert.deepEqual([same(r), r.elsewhere], [whole, 3]);
    const currencies = writeCsv([[...header, 'Currency'], ...rows.map((r, i) => [...r.cells, i % 2 ? 'GHS' : 'ghs']), ...other.map((c) => c.with(-1, 'KES'))]);
    const s = check(settings, { ...files, 'orders.csv': currencies });
    assert.deepEqual([same(s), s.elsewhere], [whole, 3], 'orders in another currency are not on this account');
  });

  test('a file from the sandbox of pawaPay is read as it is, once the telephone numbers are gone', () => {
    const text = readFileSync(new URL('../fixtures/pawapay-statement.csv', import.meta.url), 'utf8');
    const { header, rows } = parseCsv(text);
    const lines = rows.map(({ cells }) => Object.fromEntries(header.map((name, i) => [name, cells[i]!])) as Record<string, string>);
    // What the merchant knows of each payment: one that is paid has fees, and a payout that failed came back.
    const has = (id: string, word: RegExp) => lines.some((l) => l['Transaction ID'] === id && word.test(l.Type!));
    const orders = lines.filter((l) => ['Payout', 'Refund', 'Deposit'].includes(l.Type!)).map((l, i) => {
      const id = l['Transaction ID']!;
      return [`o${i}`, id, l.Type!, l.Amount!, l['Creation date']!, has(id, /fee/) ? 'COMPLETED' : has(id, /^Failed/) ? 'FAILED' : 'IN_RECONCILIATION'];
    });
    const settings = {
      merchant: 'M', provider: 'pawaPay', month: '2026-12', currency: 'GHS',
      orders: { file: 'orders.csv', kinds: { Payout: 'payout', Refund: 'refund', Deposit: 'collection' },
                statuses: { COMPLETED: 'paid', FAILED: 'failed', IN_RECONCILIATION: 'open' } },
      statement: { file: 'statement.csv', format: 'pawapay', opening: '10,000.00', closing: '9,916.03' },
    };
    const files = { 'orders.csv': writeCsv([['order_id', 'transaction_id', 'kind', 'amount', 'created_at', 'status'], ...orders]) };
    assert.match(refusal(settings, { ...files, 'statement.csv': text }), /^statement\.csv, column "MSISDN": it holds personal data .*remove the column$/);
    const numbers = header.indexOf('MSISDN');
    const r = check(settings, { ...files, 'statement.csv': writeCsv([header, ...rows.map((x) => x.cells)].map((cells) => cells.filter((_, i) => i !== numbers))) });
    const count = new Map<string, number>();
    for (const { code, doubt } of r.items) count.set(`${code} ${doubt ?? 'proved'}`, (count.get(`${code} ${doubt ?? 'proved'}`) ?? 0) + 1);
    // Three payouts have no end yet. pawaPay takes the money first, so nobody can say that they arrived.
    assert.deepEqual([Object.fromEntries(count), r.unexplained, r.corrections], [{ 'AGREED proved': 32, 'OPEN_LEFT proved': 3 }, [], []]);
    assert.deepEqual(r.fees.map((f) => [f.type, f.count, f.sum]).sort(), [
      ['Deposit pass through fees', 5, 67n], ['Deposit pawaPay fees', 5, 67n], ['Payout pass through fees', 15, 92n], ['Payout pawaPay fees', 15, 92n],
      ['Refund pass-through fees', 6, 39n], ['pawaPay refund fee', 6, 39n],
    ]);
  });

  test('files that do not belong together are refused, instead of calling every payment lost', () => {
    const { settings, files, lines, statement } = inventMonth(3, { payouts: 60, deposits: 60 });
    const orders = parseCsv(files['orders.csv']!);
    const other = (change: (cells: string[]) => string[]): Files => ({ ...files, 'orders.csv': writeCsv([orders.header, ...orders.rows.map((r) => change([...r.cells]))]) });
    const some = (which: (cells: string[]) => boolean): Files => ({ ...files, 'orders.csv': writeCsv([orders.header, ...orders.rows.map((r) => r.cells).filter(which)]) });
    const open = { ...settings, statement: { file: 'statement.csv', format: 'pawapay', to: '2026-12-02' } };
    // Twelve payouts and twelve deposits, and the statement of only one of the two accounts.
    const oneAccount = (type: 'Payout' | 'Deposit'): [object, Files] => {
      const at = (i: number): string => `11-${String(i + 5).padStart(2, '0')} 10:00:00`;
      const both = ['Payout', 'Deposit'].flatMap((t) => Array.from({ length: 12 }, (_, i) => ({ t, id: `${t}${i}`, at: at(i) })));
      return byHand(both.map((o) => [o.id, o.id, o.t === 'Payout' ? 'payout' : 'collection', '5.00', o.at, 'paid']),
        both.filter((o) => o.t === type).map((o) => [o.at, o.id, type, type === 'Payout' ? -5 : 5]));
    };
    const [plain, sent] = byHand([['W', 'a', 'payout', '1.00', '11-01 10:00:00', 'failed']], ['03', '08', '13', '29'].map((d) => [`11-${d} 09:00:00`, `s${d}`, 'Withdrawal', -100]));
    const account = { ...plain, bank: { file: 'bank.csv' } };
    const bank = (...amounts: string[]): Files => ({ ...sent, 'bank.csv': writeCsv([['date', 'amount'], ...amounts.map((a, i) => [`2026-11-${14 + i}`, a])]) });
    const cases: [string, object, Files, RegExp][] = [
      ['other IDs', settings, other((c) => c.with(1, `x${c[1]}`)), /^only 0 of \d+ paid payouts are on the statement under their transaction ID/],
      ['another sum', settings, other((c) => c.with(3, `${c[3]!.slice(0, -1)}9`)), / payouts have another amount on the statement than in the orders/],
      ['another clock', settings, other((c) => c.with(4, new Date(parseTime(c[4]!)! + 3 * 3_600_000).toISOString())), /One of the two files is not in UTC/],
      ['an order_id that names a player', settings, other((c) => c.with(0, `player-${c[1]!.charCodeAt(0) % 7}`)), /An order_id has to name one debt/],
      ['the account of the deposits', ...oneAccount('Deposit'), /^only 0 of 12 paid payouts are on the statement .* A provider may keep payouts and deposits on two accounts/],
      ['the account of the payouts', ...oneAccount('Payout'), /^only 0 of 12 paid deposits are on the statement /],
      ['another month', { ...settings, month: '2026-10' }, files, /^2 things have to be put right:\n- orders\.csv: it has no order of 2026-10\n- statement\.csv: it has no line of 2026-10$/],
      ['another provider', { ...settings, orders: { file: 'orders.csv', columns: { provider: 'kind' }, provider: 'P9' } }, files,
        new RegExp(`^orders\\.csv: it has no order of 2026-11, but ${orders.rows.length} of another provider, account or currency$`)],
      ['orders of ten days', settings, some((c) => c[4]! < '2026-11-11'), /^orders\.csv: \d+ of \d+ payouts on the statement have no order in it\. A part of the month/],
      ['orders without the deposits', settings, some((c) => c[2] !== 'collection'), /^orders\.csv: 56 of 57 deposits on the statement have no order in it\./],
      ['a bank that takes a fee', account, bank('85.00', '85.00', '85.00'), /bank\.csv: none of the 3 settlements that should have arrived is there, by its ID or by its amount/],
      ['balances of another account', open, { ...files, 'statement.csv': statement(lines.map((l, i) => ({ ...l, balance: l.balance + (i % 3) * 700 }))) }, /the balance does not follow from the amount/],
    ];
    for (const [name, s, f, says] of cases) assert.match(refusal(s, f), says, name);
    const ahead = (seconds: number): Files => other((c) => c.with(4, new Date(parseTime(c[4]!)! + seconds * 1000).toISOString()));
    assert.equal(refusal(settings, ahead(270)), 'accepted', 'a clock that is four and a half minutes ahead is no other zone');
    const byHandAtTheProvider = check(...byHand([['W', 'a', 'payout', '1.00', '11-02 10:00:00', 'failed']], Array.from({ length: 12 }, (_, i) => [`11-${i + 10} 09:00:00`, `r${i}`, 'Refund', -5])));
    assert.equal(byHandAtTheProvider.unexplained.length, 12, 'refunds that somebody made by hand are a finding');
    assert.deepEqual([bank('85.00', '100.00', '85.00'), bank()].map((f) => refusal(account, f)), ['accepted', 'accepted'], 'one settlement is there, or nothing arrived at all');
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
    assert.deepEqual(account(without(40)).gaps.map((g) => [g.from, g.to]), [[lines[39]!.time, lines[41]!.time]]);
    assert.deepEqual([settings.statement, open].map((s) => Number(account(lines, s).opening)), [2_500_000, 2_500_000], 'the first line shows what was there before it');

    assert.deepEqual(of(account(lines.toReversed())), { gaps: [], repeated: 0, lines: n }, 'the newest line first');
    assert.deepEqual(of(account([...lines.slice(0, 50), ...lines.slice(35)])), { gaps: [], repeated: 15, lines: n }, 'two exports that overlap');
    const moments = Map.groupBy(lines, (l) => l.time);
    assert.ok([...moments.values()].some((m) => m.length > 2), 'no moment has several lines');
    const jumbled = [...moments.values()].map((m) => m.toReversed());
    assert.deepEqual(of(account(jumbled.flat())), { gaps: [], repeated: 0, lines: n }, 'lines of one second in another order');
    const later = jumbled.slice(jumbled.findIndex((m) => m.length > 2)).flat();
    assert.deepEqual(of(account(later, open)), { gaps: [], repeated: 0, lines: later.length }, 'also in the first second, when nobody has read the balance before it');

    const signs = (a: Report['account']): string => a.lines.map((l) => l.sign * Number(l.amount)).join();
    assert.equal(signs(account(lines)), lines.map((l) => l.effect).join(), 'the types say which way each line went');
    assert.equal(signs(account(lines, settings.statement, { signed: true })), lines.map((l) => l.effect).join());
  });

  const orders = <T>(all: readonly T[]): T[][] => all.length < 2 ? [[...all]] : all.flatMap((x, i) => orders(all.toSpliced(i, 1)).map((rest) => [x, ...rest]));

  test('the lines of one second may stand in any order: what came back in the second in which it left is no gap', () => {
    const [settings, files] = byHand([['W-1', 'a', 'payout', '10.00', '11-05 10:00:00', 'failed'], ['W-2', 'b', 'payout', '20.00', '11-05 10:00:00', 'failed'],
      ['W-3', 'c', 'payout', '5.00', '11-05 10:00:00', 'paid'], ['W-4', 'd', 'payout', '30.00', '11-05 10:00:00', 'failed']], [
      ['11-05 10:01:00', 'a', 'Payout', -10], ['11-05 10:01:00', 'a', 'Failed payout refund', 10],
      ['11-05 10:01:01', 'b', 'Payout', -20], ['11-05 10:01:01', 'b', 'Failed payout refund', 20],
      ['11-05 10:01:02', 'c', 'Payout', -5], ['11-05 10:01:02', 'd', 'Payout', -30], ['11-05 10:01:02', 'd', 'Failed payout refund', 30]]);
    const [head, ...rows] = files['statement.csv']!.trimEnd().split('\r\n');
    const read = (s: string[], opening?: string): Report =>
      check({ ...settings, statement: { ...(settings as { statement: object }).statement, opening } }, { ...files, 'statement.csv': [head, ...s, ''].join('\r\n') });
    for (const x of orders(rows.slice(0, 2))) for (const y of orders(rows.slice(2, 4))) for (const z of orders(rows.slice(4))) {
      const all = [...x, ...y, ...z], [known, unknown] = [read(all, '1000.00'), read(all)], what = `the lines ${all.map((row) => rows.indexOf(row) + 1).join(' ')}`;
      assert.deepEqual(known.account.gaps, [], what);
      assert.deepEqual(shape(known), ['a AGREED proved 0', 'b AGREED proved 0', 'c AGREED proved 0', 'd AGREED proved 0'], what);
      // Nobody has read the first balance, and the first two seconds go round. The third one says where they began.
      assert.deepEqual([unknown.account.gaps, unknown.account.opening, unknown.account.closing], [[], 100_000n, 99_500n], what);
    }
  });

  test('small accounts are read as they were, in whatever order the lines of a second stand', () => {
    // What each second did to 1000. A line in brackets is missing.
    for (const [what, known, seconds] of [
      ['nobody has read a balance, and the first second goes round', '', '10 -10 / -10 -10'],
      ['the only second goes round, and the last balance says where it began', 'closing', '5 10 -10 -5'],
      ['two seconds go round', 'closing', '-10 10 / -10 10'],
      ['one second goes round twice', 'opening closing', '5 -5 7 -7'],
      ['a line is missing in the first second', 'opening', '(10) / -5'],
      ['the line behind the gap goes the other way', 'opening', '-20 (30) 10'],
      ['the balance before the gap occurs again after it', 'opening closing', '-10 (-40) 40 -20 / -5'],
      ['three ways and two gaps between them', 'opening closing', '-10 (-40) -10 -5 (-35) -20 / -5'],
      ['what went round hangs nowhere', 'opening closing', '-10 (-40) -7 7 (-20) -3 3 / -5'],
      ['a gap, and nobody has read the first balance', 'closing', '-10 (-40) -10 / -5'],
      ['the same, and the balance before the gap occurs again', 'closing', '30 10 (30) -10 / 20'],
      ['a gap, and what goes round behind it', 'closing', '-20 (-20) -5 5'],
      ['one gap in the middle and one at the end', 'opening closing', '-20 / (-10) -20 -30 (10)'],
    ] as const) {
      let balance = 1000n, line = 0;
      const moments = seconds.split(' / ').map((s, second) => s.split(' ').map((text) => {
        const effect = BigInt(text.replace(/[()]/g, '')), before = balance, kind = effect < 0n ? 'payout' : 'collection';
        balance += effect;
        return { gone: text.startsWith('('), before, on: { line: ++line, time: second * 1000, transaction: `${line}`, type: kind, kind,
          amount: effect < 0n ? -effect : effect, sign: effect < 0n ? -1 : 1, balance, fee: 0n } satisfies StatementLine };
      }).filter((l) => !l.gone));
      const settings = { from: 0, to: 60_000, opening: known.includes('opening') ? 1000n : undefined, closing: known.includes('closing') ? balance : undefined };
      const gaps: bigint[] = [];
      let at = settings.opening;
      for (const l of moments.flat()) {
        if (at !== undefined && at !== l.before) gaps.push(l.before - at);
        at = l.on.balance;
      }
      if (settings.closing !== undefined && at !== settings.closing) gaps.push(settings.closing - at!);
      const sum = (all: bigint[]): bigint => all.reduce((a, b) => a + b, 0n);
      for (const file of moments.reduce<(typeof moments)[number][]>((some, m) => some.flatMap((s) => orders(m).map((o) => [...s, ...o])), [[]])) {
        const account = follow(file.map((l) => l.on), settings as Parameters<typeof follow>[1], 24), listed = file.map((l) => l.on.line).join(' ');
        assert.deepEqual([account.gaps.length, sum(account.gaps.map((g) => g.missing))], [gaps.length, sum(gaps)], `${what}: ${listed}`);
        // If the lines lead on as the file lists them, from the first balance to the last, that is their order.
        const whole = file.every((l, i) => l.before === (i > 0 ? file[i - 1]!.on.balance : settings.opening ?? l.before)) && (settings.closing ?? file.at(-1)!.on.balance) === file.at(-1)!.on.balance;
        if (whole) assert.equal(account.lines.map((l) => l.line).join(' '), listed, what);
      }
    }
  });

  test('a line without a sign goes the way of its type, and is never turned round to hide a missing one of twice its amount', () => {
    // Of a payout of 20 and a deposit of 10 only the deposit is in the file. The balance fell by 10, as if the deposit had been taken back.
    const orders = [['m', 'payout', '20.00'], ['l', 'collection', '10.00'], ['n', 'collection', '10.00']]
      .map(([id, kind, amount], i): Parameters<typeof byHand>[0][number] => [`W-${id}`, id!, kind!, amount!, `11-05 1${i}:00:00`, 'paid']);
    const [settings, files] = byHand([...orders, ['W-o', 'o', 'payout', '5.00', '11-06 10:00:00', 'paid']],
      [['11-05 10:01:00', 'm', 'Payout', -20], ['11-05 11:01:00', 'l', 'Deposit', 10], ['11-05 12:01:00', 'n', 'Deposit', 10], ['11-06 10:01:00', 'o', 'Payout', -5]]);
    const cut = check(settings, { ...files, 'statement.csv': files['statement.csv']!.split('\r\n').filter((l) => !l.includes(',m,')).join('\r\n') });
    assert.deepEqual(shape(cut), ['m PAID_NOT_THERE gap 2000', 'l AGREED gap 0', 'n AGREED proved 0', 'o AGREED proved 0']);
    assert.deepEqual(cut.account.gaps.map((g) => [g.before, g.missing]), [[2, -2000n]]);

    // A sign is believed, also against the type.
    const signed = check({ ...settings, bank: undefined, statement: { file: 'statement.csv', format: 'pawapay', opening: '1000.00', closing: '970.00' } }, { ...files, 'statement.csv': writeCsv([
      ['Creation date', 'Transaction ID', 'Type', 'Amount', 'Balance'], ['2026-11-05 10:01:00', 'm', 'Payout', '-20.00', '980.00'], ['2026-11-05 11:01:00', 'l', 'Deposit', '10.00', '990.00'],
      ['2026-11-05 12:01:00', 'l', 'Deposit', '-10.00', '980.00'], ['2026-11-05 13:01:00', 's', 'Withdrawal', '-30.00', '950.00'], ['2026-11-05 14:01:00', 's', 'Withdrawal', '30.00', '980.00'],
      ['2026-11-05 15:01:00', '', 'Top up', '-10.00', '970.00']]) });
    assert.deepEqual([shape(signed).slice(0, 2), signed.settlements.map((x) => x.outcome), signed.account.gaps], [['m AGREED proved 0', 'l TAKEN_BACK proved 1000'], ['returned'], []]);
    assert.deepEqual(movements(signed.account).map((k) => `${k.kind} ${k.sum}`), ['payout -2000', 'collection 1000', 'collection_return -1000', 'settlement -3000', 'settlement_return 3000', 'other -1000']);

    // pawaPay's statement has no signs. This is what its documentation says of each type.
    const adds = ['Deposit', 'Failed payout refund', 'Failed refund reversal', 'Failed remittance refund', 'Top up', 'Top up - Wallet to Wallet transfer', 'Cancelled withdrawal reversal',
      'Adjustment - Collections received', 'Adjustment - Payout reversal by MMO', 'Adjustment - MNO interest disbursement', 'Adjustment - Pass-through fees - Rebate',
      'Adjustment - Pass-through fee reimbursement', 'Adjustment - Other (+)', 'Compensation - Payouts debited in error', 'Compensation - PawaPay fees reimbursement', 'Compensation - Other'];
    const deducts = ['Payout', 'Refund', 'Remittance', 'Deposit pass through fees', 'Payout pass through fees', 'Refund pass-through fees', 'Remittance pass-through fees',
      'Deposit PawaPay fees', 'Payout PawaPay fees', 'PawaPay refund fee', 'PawaPay remittance fee', 'Withdrawal', 'Withdrawal - Wallet to Wallet transfer',
      'Adjustment - Collections not credited', 'Adjustment - Payouts not debited', 'Adjustment - Payouts debited in error', 'Adjustment - Excise tax', 'Adjustment - Withholding tax',
      'Adjustment - Bank charges', 'Adjustment - Other', 'Manual pass-through fee deduction', 'Manual PawaPay fee deduction'];
    const each = [...adds, ...deducts].map((type, i): Parameters<typeof byHand>[1][number] => [`11-05 10:00:${10 + i}`, `t${i}`, type, i < adds.length ? 1 : -1]);
    assert.deepEqual(check(...byHand(orders, each)).account.gaps, []);
  });

  test('a statement that writes down every six hours what has happened is read as it was, with the lines of each payment together', () => {
    for (let seed = 1; seed <= 24; seed++) {
      const { settings, files, lines, statement, truth } = inventMonth(seed, { payouts: 60, deposits: 60 });
      const rough = lines.map((l) => ({ ...l, time: Math.ceil(l.time / 21_600_000) * 21_600_000 }));
      const read = (some: Line[]): Report => check({ ...settings, statement: { ...settings.statement, to: '2026-12-03' } },
        { ...files, 'statement.csv': statement(some, { signed: seed % 2 === 0 }) });
      const jumbled = [...Map.groupBy(rough, (l) => l.time).values()].flatMap((m) => m.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : b.balance - a.balance)));
      const whole = read(jumbled);
      assert.deepEqual(whole.account.gaps, [], `month ${seed}`);
      assert.deepEqual(whole.items.filter((i) => i.code !== truth.codes.get(i.order.transaction)).map((i) => `${i.order.transaction} ${i.code}`), [], `month ${seed}`);
      const gone = jumbled[(seed * 37) % jumbled.length]!;
      assert.deepEqual(read(jumbled.filter((l) => l !== gone)).account.gaps.map((g) => Number(g.missing)), [gone.effect], `month ${seed} without a line`);
    }
  });

  test('every way in which the two sides can disagree has its name and its sum', () => {
    const said = ['paid', 'failed', 'open'];
    const out = said.flatMap((s) => ['none', 'once', 'back', 'twice', 'less'].map((w): [string, string] => [s, w]));
    const orders = out.flatMap(([s, w], i) => [
      [`P-${i}`, `out-${s}-${w}`, 'payout', '20.00', '11-05 10:00:00', s], [`D-${i}`, `in-${s}-${w}`, 'collection', '20.00', '11-05 10:00:00', s]] as [string, string, string, string, string, string][]);
    const lines = out.flatMap(([s, w]) => [['out', 'Payout', 'Failed payout refund', -1], ['in', 'Deposit', 'Adjustment - Collections not credited', 1]].flatMap(([side, type, back, sign]) => {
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
    for (const way of ways) if (way.length < 3) ways.push(...[10, 20, 40, -10, -20].map((m) => [...way, m]));
    const orders: Parameters<typeof byHand>[0] = [], lines: Parameters<typeof byHand>[1] = [], moved = new Map<string, number[]>();
    const pay = (id: string, said: string, way: number[]): void => {
      for (const [side, kind, sign] of [['out', 'payout', -1], ['in', 'collection', 1]] as const) {
        orders.push([`${side}-${id}`, `${side}-${id}`, kind, '20.00', '11-05 10:00:00', said]);
        moved.set(`${side}-${id}`, way);
        way.forEach((m, k) => lines.push([`11-05 1${k + 1}:00:00`, `${side}-${id}`, side === 'in' ? (m > 0 ? 'Deposit' : 'Adjustment - Collections not credited') : m > 0 ? 'Payout' : 'Failed payout refund', m * sign]));
      }
    };
    ways.forEach((way, n) => ['paid', 'failed', 'open'].forEach((said) => pay(`${said}-${n}`, said, way)));
    for (let n = 0; n < 80; n++) pay(`fine-${n}`, 'paid', [20]); // or the two files would seem not to belong together
    const { items } = check(...byHand(orders, lines.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))));
    assert.equal(items.length, 2 * (3 * 156 + 80));

    const again = (net: number, way: number[]): boolean => net >= 40 && way.filter((m) => m > 0).length > 1;
    const left = (net: number): boolean => net > 0, untouched = (_: number, way: number[]): boolean => way.length === 0, undone = (net: number, way: number[]): boolean => net === 0 && way.length > 0;
    const TRUE: Partial<Record<Item['code'], (net: number, way: number[]) => boolean>> = {
      AGREED: () => true, // by its sum below
      PAID_TWICE: again, RECEIVED_TWICE: again, FAILED_BUT_LEFT: left, OPEN_LEFT: left, ARRIVED_UNNOTICED: left,
      PAID_NOT_THERE: untouched, CREDITED_NO_MONEY: untouched, OPEN_NEVER_LEFT: untouched, PAID_CAME_BACK: undone, TAKEN_BACK: undone, OPEN_CAME_BACK: undone,
      OPEN_NOTHING_CAME: (net) => net === 0, OTHER_AMOUNT: (net, way) => net !== 0 && net !== 20 && (net < 40 || net % 20 !== 0 || !again(net, way)),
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
    const r = check(...byHand(orders, [['11-05 10:01:00', 'a', 'Payout', -20], ['11-07 10:00:00', 'A', 'Compensation - Payouts debited in error', 20], ['11-08 10:00:00', 'b', 'Adjustment - Payouts not debited', -20],
      ['11-08 11:00:00', 'b', 'Adjustment - Excise tax', -0.5], ['11-09 11:00:00', '', 'Compensation - PawaPay fees reimbursement', 0.2]]));
    assert.deepEqual(shape(r), ['a AGREED proved 0', 'b AGREED proved 0']);
    assert.deepEqual([r.corrections.length, r.unexplained.length, r.fees.map((f) => Number(f.sum))], [2, 0, [50, -20]]);
  });

  test('a payout that was made again counts once as paid twice, unless the order is larger than its parts', () => {
    const again = byHand([
      ['W-1', 'a', 'payout', '20.00', '11-05 10:00:00', 'failed'], ['W-1', 'b', 'payout', '20.00', '11-05 10:30:00', 'paid'],
      ['W-2', 'c', 'payout', '20.00', '11-06 10:00:00', 'paid'], ['W-2', 'd', 'payout', '20.00', '11-06 10:30:00', 'paid'],
      ['W-3', 'e', 'payout', '20.00', '11-07 10:00:00', 'failed'], ['W-3', 'f', 'payout', '20.00', '11-07 10:30:00', 'paid'],
      ['W-4', 'g', 'payout', '20.00', '11-08 10:00:00', 'failed'], ['W-4', 'h', 'payout', '20.00', '11-08 10:30:00', 'paid'], ['W-4', 'i', 'payout', '20.00', '11-08 11:00:00', 'paid'],
      ['W-5', 'j', 'payout', '0.01', '11-09 10:00:00', 'paid'], ['W-5', 'k', 'payout', '0.01', '11-09 10:30:00', 'paid'],
    ], [
      ['11-05 10:01:00', 'a', 'Payout', -20], ['11-05 10:31:00', 'b', 'Payout', -20], ['11-06 10:01:00', 'c', 'Payout', -20], ['11-06 10:31:00', 'd', 'Payout', -20],
      ['11-07 10:01:00', 'e', 'Payout', -20], ['11-07 10:02:00', 'e', 'Failed payout refund', 20], ['11-07 10:31:00', 'f', 'Payout', -20],
      ['11-08 10:01:00', 'g', 'Payout', -20], ['11-08 10:02:00', 'g', 'Failed payout refund', 20], ['11-08 10:31:00', 'h', 'Payout', -20], ['11-08 11:01:00', 'i', 'Payout', -20],
      ['11-09 10:01:00', 'j', 'Payout', -0.01], ['11-09 10:31:00', 'k', 'Payout', -0.01],
    ]);
    const r = check(...again);
    assert.deepEqual(shape(r), ['a PAID_TWICE proved 2000', 'b AGREED proved 0', 'c AGREED proved 0', 'd PAID_TWICE proved 2000', 'e AGREED proved 0', 'f AGREED proved 0',
      'g AGREED proved 0', 'h AGREED proved 0', 'i PAID_TWICE proved 2000', 'j AGREED proved 0', 'k PAID_TWICE proved 1']);
    assert.deepEqual(r.items.map((i) => i.others.join()), ['b', '', '', 'c', '', '', '', '', 'h', '', 'j'], 'what came back is none of the two');

    const [settings, files] = again;
    const orders = parseCsv(files['orders.csv']!);
    const parts = { ...files, 'orders.csv': writeCsv([[...orders.header, 'order_amount'], ...orders.rows.map((row) => [...row.cells, row.cells[0] === 'W-2' ? '40.00' : '20.00'])]) };
    assert.deepEqual(shape(check(settings, parts)).slice(2, 4), ['c AGREED proved 0', 'd AGREED proved 0']);

    const refunded = check(...byHand([['D-1', 'a', 'collection', '20.00', '11-05 10:00:00', 'paid'], ['D-1', 'b', 'refund', '20.00', '11-06 10:00:00', 'paid']],
      [['11-05 10:01:00', 'a', 'Deposit', 20], ['11-06 10:01:00', 'b', 'Refund', -20]]));
    assert.deepEqual(shape(refunded), ['a AGREED proved 0', 'b AGREED proved 0'], 'a deposit and its refund are not two payouts');
  });

  test('a fee may stand in the line of its payment, and the account is told kind by kind', () => {
    const [settings, files] = byHand([['W-1', 'a', 'payout', '20.00', '11-05 10:00:00', 'paid'], ['D-2', 'b', 'collection', '50.00', '11-06 10:00:00', 'paid']], []);
    const statement = { file: 'statement.csv', to: '2026-12-02', opening: '1000.00', closing: '969.49', types: { Out: 'payout', In: 'collection', Sent: 'settlement' },
      columns: { time: 'When', transaction_id: 'ID', type: 'What', amount: 'Amount', fee: 'Fee', balance: 'Balance' } };
    const { account, items, fees } = check({ ...settings, statement }, { ...files, 'statement.csv': writeCsv([['When', 'ID', 'What', 'Amount', 'Fee', 'Balance'],
      ['2026-11-05 10:01:00', 'a', 'Out', '20.00', '0.50', '979.50'], ['2026-11-06 10:01:00', 'b', 'In', '50.00', '-0.01', '1029.49'], ['2026-11-07 10:01:00', 'c', 'Sent', '60.00', '', '969.49']]) });
    assert.deepEqual([items.map((i) => `${i.code} ${i.doubt ?? 'proved'}`), account.gaps], [['AGREED proved', 'AGREED proved'], []]);
    assert.deepEqual(movements(account), [{ kind: 'payout', count: 1, sum: -2000n }, { kind: 'fee', count: 2, sum: -51n }, { kind: 'collection', count: 1, sum: 5000n }, { kind: 'settlement', count: 1, sum: -6000n }]);
    assert.deepEqual(fees, [{ type: 'Out: fee in the same line', count: 1, sum: 50n }, { type: 'In: fee in the same line', count: 1, sum: 1n }]);
    assert.throws(() => movements({ ...account, closing: account.closing! + 1n }), /do not lead from the first balance to the last/, 'a mistake of this program would show');
  });

  test('a month begins with its first second and ends before the next one, and what an older order could explain is said apart', () => {
    const at = ['10-31 23:59:59', '11-01 00:00:00', '11-30 23:59:59', '12-01 00:00:00'];
    const r = check(...byHand(at.map((t, i) => [`W-${i}`, `p${i}`, 'payout', '20.00', t, 'paid']),
      [...at.map((t, i): [string, string, string, number] => [t, `p${i}`, 'Payout', -20]).slice(1), ['11-01 23:59:59', 'old', 'Payout', -7], ['11-02 00:00:00', 'new', 'Payout', -8], ['12-01 00:00:00', 'next', 'Payout', -9]]
        .toSorted((a, b) => (a[0]! < b[0]! ? -1 : 1)) as [string, string, string, number][]));
    assert.deepEqual(shape(r), ['p1 AGREED early 0', 'p2 AGREED proved 0']);
    assert.deepEqual([r.older, r.unexplained].map((all) => all.map((l) => l.transaction)), [['old'], ['new']]);
  });

  test('how long the merchant\'s system waited is counted for its payouts that have an end', () => {
    const [settings, files] = byHand([], []);
    const row = (kind: string, minutes: number | undefined, i: number): string[] =>
      [`O-${kind}-${i}`, `${kind}-${i}`, kind, '20.00', '2026-11-05 10:00:00', minutes === undefined ? 'open' : 'failed', minutes === undefined ? '' : new Date(Date.UTC(2026, 10, 5, 10, minutes)).toISOString()];
    const rows = [...Array.from({ length: 20 }, (_, i) => row('payout', (i * 7) % 20, i)), row('payout', undefined, 20), row('payout', -5, 21), row('collection', 600, 1), row('refund', 700, 1)];
    const orders = writeCsv([['order_id', 'transaction_id', 'kind', 'amount', 'created_at', 'status', 'finished_at'], ...rows]);
    const top = 'Creation date,Transaction ID,Type,Amount,Balance\r\n2026-11-05 10:00:00,t,Top up,5.00,1005.00\r\n';
    const r = check({ ...settings, statement: { ...(settings as { statement: object }).statement, closing: '1005.00' } }, { ...files, 'orders.csv': orders, 'statement.csv': top });
    assert.deepEqual(Object.values(r.waits!).map((n, i) => (i === 0 ? n : n / 60_000)), [20, 9, 18, 19]);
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
    assert.deepEqual(change({ to: undefined }), [...proved.slice(0, 2), 'c AGREED late'], 'a file whose end nobody names ends with the month');
    assert.deepEqual([52, 53].map((hours_to_show) => shape(check({ ...settings, hours_to_show }, files))[2]), ['c AGREED proved 0', 'c AGREED late 0'], 'the statement speaks for 52 hours after it');
    assert.deepEqual(change({ closing: undefined }), [...proved.slice(0, 2), 'c AGREED late'], 'nobody has read the last balance');
    assert.deepEqual(change({ opening: undefined }), ['a AGREED early', ...proved.slice(1)], 'nobody has read the first balance');
    assert.deepEqual(change({ opening: '1010.00' }), ['a AGREED gap', ...proved.slice(1)], 'what is missing before the first line may have come after this order');
    assert.deepEqual(change({}, files['statement.csv']!.split('\r\n').filter((l) => !l.includes(',b,')).join('\r\n')), ['a AGREED gap', 'b AGREED gap', 'c AGREED proved'],
      'a payout whose line is missing looks as if it had failed');
    const [cutSettings, cut] = byHand([order('d', '11-25 09:05:00', '50.00', 'failed'), order('e', '11-25 09:05:01', '50.00', 'failed')], lines);
    assert.deepEqual(shape(check(cutSettings, { ...cut, 'statement.csv': cut['statement.csv']!.split('\r\n').filter((l) => !l.includes(',b,')).join('\r\n') })), ['d AGREED gap 0', 'e AGREED proved 0'],
      'the missing line may be of the same second as the one after it, and the merchant\'s clock some minutes ahead');
    assert.deepEqual(shape(check(...byHand([order('f', '11-01 00:04:59', '50.00', 'failed'), order('g', '11-01 00:05:00', '50.00', 'failed')], lines))), ['f AGREED early 0', 'g AGREED proved 0'],
      'by the processor\'s clock it may have been ordered on the day before');
    const finished = (at: string): string[] => shape(check(settings, { ...files, 'orders.csv': writeCsv([['order_id', 'transaction_id', 'kind', 'amount', 'created_at', 'status', 'finished_at'],
      ...all.map((o) => [...o.slice(0, 4), `2026-${o[4]}`, o[5], '']), ['W-h', 'h', 'payout', '50.00', '2026-11-26 10:00:00', 'paid', `2026-${at}`]]) }));
    assert.deepEqual([finished('12-01 23:59:59').at(-1), finished('12-02 00:00:01').at(-1)], ['h PAID_NOT_THERE proved 5000', 'h PAID_NOT_THERE late 5000'], 'it may have been sent long after it was ordered');
    const bare = parseCsv(files['statement.csv']!);
    assert.deepEqual(change({ columns: { balance: 'none' } }, writeCsv([[...bare.header.slice(0, 4), 'none'], ...bare.rows.map((r) => [...r.cells.slice(0, 4), r.cells[4]!])])), proved);
    const types = { 'Payout': 'payout', 'Top up': 'topup' };
    const listed = { file: 'statement.csv', to: '2026-12-02', types, columns: { time: 'Creation date', transaction_id: 'Transaction ID', type: 'Type', amount: 'Amount' } };
    assert.deepEqual(shape(check({ ...settings, statement: listed }, { ...files, 'statement.csv': writeCsv([bare.header.slice(0, 4), ...bare.rows.map((r) => r.cells.slice(0, 4))]) })).map((s) => s.split(' ')[2]),
      ['balances', 'balances', 'balances'], 'a statement without balances proves nothing');

    const stranger = (at: string, type: string, effect: number): string[] => shape(check(...byHand(all.with(0, order('a', '11-02 10:00:00', '20.00', 'failed')), [...lines, [at, 'x', type, effect]]))).map((s) => s.split(' ').slice(0, 3).join(' '));
    assert.deepEqual(stranger('12-01 09:00:00', 'Failed payout refund', 20), ['a FAILED_BUT_LEFT stranger', ...proved.slice(1)], 'a return that names no payout could be the one');
    assert.deepEqual(stranger('12-01 09:00:00', 'Failed payout refund', 21), ['a FAILED_BUT_LEFT proved', ...proved.slice(1)], 'one of another amount could not');
    assert.deepEqual(stranger('12-01 09:00:00', 'Adjustment - Other (+)', 20), ['a FAILED_BUT_LEFT stranger', ...proved.slice(1)], 'so could a correction');
    assert.deepEqual(stranger('12-01 09:00:00', 'Deposit', 20), ['a FAILED_BUT_LEFT proved', ...proved.slice(1)], 'a deposit is no return of a payout');
    assert.deepEqual(shape(check(...byHand([order('a', '11-02 10:00:00')], [['11-03 10:00:00', 'x', 'Payout', -20]]))), ['a PAID_NOT_THERE stranger 2000'], 'the payout may be there under another ID');
    assert.deepEqual(shape(check(...byHand([order('a', '11-02 10:00:00')], [['11-03 10:00:01', 'x', 'Payout', -20]]))), ['a PAID_NOT_THERE proved 2000'], 'but not after more than a day');
    assert.deepEqual(shape(check(...byHand([order('a', '11-02 10:00:00')], [['11-02 09:55:00', 'x', 'Payout', -20]]))), ['a PAID_NOT_THERE stranger 2000'], 'the two clocks may differ by five minutes');
    assert.deepEqual(shape(check(...byHand([order('a', '11-02 10:00:00')], [['11-02 09:54:59', 'x', 'Payout', -20]]))), ['a PAID_NOT_THERE proved 2000'], 'but not more');
    assert.deepEqual(shape(check(...byHand([order('a', '11-02 10:00:00')], [['11-02 10:01:00', 'x', 'Failed payout refund', 20]]))), ['a PAID_NOT_THERE proved 2000'], 'and a return is not the payout');
    const [late, lateFiles] = byHand([], [['11-05 10:00:00', 'x', 'Payout', -20]]);
    const sent = (finished: string): string[] => shape(check(late, { ...lateFiles, 'orders.csv': `order_id,transaction_id,kind,amount,created_at,status,finished_at\nW-a,a,payout,20.00,2026-11-02 10:00:00,paid,2026-${finished}\n` }));
    assert.deepEqual([sent('11-04 10:00:00'), sent('11-04 09:59:59')].flat(), ['a PAID_NOT_THERE stranger 2000', 'a PAID_NOT_THERE proved 2000'], 'what was finished two days later may have left then');
    assert.deepEqual(shape(check(...byHand([order('a', '11-02 10:00:00'), order('b', '11-03 10:00:00', '20.00', 'failed')], [['11-02 10:01:00', 'x', 'Deposit', 20]]))),
      ['a PAID_NOT_THERE account 2000', 'b AGREED account 0'], 'an account without any payout is perhaps not the one of the payouts');
    assert.deepEqual(shape(check(...byHand([order('a', '11-02 10:00:00')], [['11-03 10:00:00', 'a', 'Failed payout refund', 20]]))), ['a PAID_CAME_BACK half 2000']);
    assert.deepEqual(shape(check(...byHand([order('a', '11-02 10:00:00')], [['11-02 10:01:00', 'a', 'Payout', -20], ['11-03 10:00:00', 'a', 'Failed payout refund', 20], ['11-04 10:00:00', 'x', 'Failed payout refund', 20]]))),
      ['a PAID_CAME_BACK proved 2000'], 'what is back already does not come back again');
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
    assert.deepEqual(outcomes(bank, { settlement_days: 7 }).slice(1, 3), ['w2 received 10100 7', 'w3 missing 0 12'], 'on the last day it is not late');
    assert.deepEqual(outcomes(bank, { settlement_days: 12 }).slice(2, 3), ['w3 early 0 12'], 'on the last day it is not missing');
    assert.deepEqual(outcomes([['2026-11-08', '101.00', '']]).slice(1, 2), ['w2 received 10100 0'], 'on the day on which it was sent');

    const same: [string, string, string, number][] = ['s1', 's2', 's3', 's4', 'part-s5'].map((id, i) => [`11-${String(3 + 5 * i).padStart(2, '0')} 09:00:00`, id, 'Withdrawal', -100]);
    const [alike, sent] = byHand([['W', 'a', 'payout', '1.00', '11-01 10:00:00', 'failed']], [...same, ['11-24 09:00:00', 's4', 'Cancelled withdrawal reversal', 100]]);
    const r = check({ ...alike, bank: { file: 'bank.csv', to: '2026-12-05' } }, { ...sent, 'bank.csv': writeCsv([['date', 'amount', 'reference'],
      ['2026-12-01', '9.00', 'of the next month'], ['2026-11-26', '60.00', 'PART-S5 2 OF 2'], ['2026-11-24', '40.00', 'PART-S5 1 OF 2'], ['2026-11-10', '100.00', ''], ['2026-11-04', '100.00', ''],
      ['2026-11-01', '8.00', 'of this month'], ['2026-10-31', '7.00', 'of the month before']]) });
    assert.deepEqual(r.settlements.map((s) => `${s.line.transaction} ${s.outcome} ${s.days}`), ['s1 received 1', 's2 received 2', 's3 missing 22', 's4 returned 17', 'part-s5 received 3'],
      'each by the time, the cancelled one by its ID, and one in two parts by its last');
    assert.deepEqual(r.strays.map((s) => s.reference), ['of this month']);
  });

  test('settlements of the same amount are told apart by what names them, and else by the order of time', () => {
    const became = (ids: string[], returned: [string, string][], bank: [string, string][]): string => {
      const lines: [string, string, string, number][] = [...ids.map((id, i): [string, string, string, number] => [`11-${String(3 + 5 * i).padStart(2, '0')} 09:00:00`, id, 'Withdrawal', -100]),
        ...returned.map(([at, id]): [string, string, string, number] => [`11-${at} 09:30:00`, id, 'Cancelled withdrawal reversal', 100])];
      const [settings, files] = byHand([['W', 'a', 'payout', '1.00', '11-01 10:00:00', 'failed']], lines.sort((a, b) => (a[0] < b[0] ? -1 : 1)));
      const r = check({ ...settings, bank: { file: 'bank.csv', to: '2026-12-05' } }, { ...files, 'bank.csv': writeCsv([['date', 'amount', 'reference'], ...bank.map(([at, name]) => [`2026-${at}`, '100.00', name])]) });
      return [...r.settlements.map((s) => s.outcome), ...r.strays.map(() => 'a stray')].join(', ');
    };
    const two = ['s1', 's2'];
    assert.equal(became(two, [['09', 's2']], [['11-10', '']]), 'received, returned', 'what came back does not take the receipt of another');
    assert.equal(became(['set-1', 'set-2'], [], [['11-09', 'SET-2'], ['11-10', '']]), 'received, received', 'nor does what has its own');
    assert.equal(became(two, [['04', 's1']], [['11-09', '']]), 'returned, received');
    assert.equal(became(two, [['04', '']], [['11-09', '']]), 'returned, received', 'nor when the return has no ID');
    assert.equal(became(two, [['04', 'another-id']], [['11-09', '']]), 'returned, received', 'nor when it has one of its own');
    assert.equal(became(two, [['09', '']], []), 'missing, returned', 'a return follows soon');
    assert.equal(became(two, [['09', 's1']], []), 'returned, missing', 'unless its ID says that it is another one');
    assert.equal(became(['', ''], [['09', '']], []), 'missing, returned', 'no ID is not the same ID');
    assert.equal(became(two, [['09', '']], [['11-10', '']]), 'returned, received', 'in the order in which they were sent');
    assert.equal(became(two, [['10', '']], [['11-09', '']]), 'received, returned');
    assert.equal(became(two, [['03', '']], []), 'returned, missing', 'at once');
    assert.equal(became(two, [], [['11-04', ''], ['11-05', '']]), 'received, missing, a stray', 'nothing arrives before it was sent');
    assert.equal(became(['s1', 's2', 's3', 's4'], [], [['11-09', ''], ['11-14', ''], ['11-19', '']]), 'missing, received, received, received', 'the one after which nothing came, not the last');
    assert.equal(became(['s1', 's2', 's3', 's4'], [], [['11-04', ''], ['11-09', ''], ['11-19', '']]), 'received, received, missing, received');
    assert.equal(became(['s1'], [], [['12-04', '']]), 'received');
    assert.equal(became(['s1'], [], [['12-05', '']]), 'missing', 'a month later it is something else');
    assert.equal(became(['1001', '10010'], [], [['11-09', 'TRF 10010']]), 'missing, received', 'a part of a number names nothing');
    assert.equal(became(['1001', '1002'], [], [['11-09', 'TRF 1001']]), 'received, missing');
    assert.equal(became(['1001', '1001-2'], [], [['11-09', 'TRF 1001-2']]), 'missing, received', 'the longer name is the one that is meant');
    assert.equal(became(['set-1001', 'set-1002'], [], [['11-09', 'P/SET 1001/NOV']]), 'received, missing', 'a bank writes other punctuation');
    assert.equal(became(two, [], [['11-09', 'S1']]), 'missing, received', 'an ID as short as this could stand there by chance');
    assert.equal(became(['----', '===='], [], [['11-09', '']]), 'missing, received', 'and one without a letter or a digit names nothing');

    const [settings, files] = byHand([['W', 'a', 'payout', '1.00', '11-01 10:00:00', 'failed']], [['11-24 09:00:00', 's1', 'Withdrawal', -100], ['12-01 09:00:00', 's2', 'Withdrawal', -100]]);
    const r = check({ ...settings, bank: { file: 'bank.csv', to: '2026-12-05' } }, { ...files, 'bank.csv': writeCsv([['date', 'amount'], ['2026-12-02', '100.00']]) });
    assert.deepEqual(r.settlements.map((s) => `${s.line.transaction} ${s.outcome}`), ['s1 missing'], 'what arrived for a settlement of the next month is not for this one');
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

/** A month with everything that a page can say, once or often: missing and doubled lines, each fate, each reason for a doubt and each way of a settlement. */
function troubledMonth(): [object, Files] {
  const two = (n: number): string => String(n).padStart(2, '0');
  const row = (n: number, f: (i: string) => string[]): string[][] => Array.from({ length: n }, (_, i) => f(two(i + 1)));
  const orders = [
    ['W-1', 'early', 'payout', '11.00', '11-01 10:00:00', 'paid', '11-01 10:00:40'], ['W-2', 'before-1', 'payout', '12.00', '11-03 10:00:00', 'paid', '11-03 10:05:00'],
    ['W-3', 'before-2', 'payout', '13.00', '11-06 10:00:00', 'failed', '11-06 12:30:00'], ['W-4', 'late', 'payout', '14.00', '11-30 20:00:00', 'paid', '12-03 21:00:00'],
    ['W-5', 'half', 'payout', '15.00', '11-10 10:00:00', 'paid', ''], ['W-6', 'lost', 'payout', '16.00', '11-11 10:00:00', 'paid', ''], ['W-7', 'gone', 'payout', '17.00', '11-11 11:00:00', 'paid', ''],
    ['W-8', 'twice', 'payout', '1800.00', '11-12 10:00:00', 'paid', ''], ['W-9', 'again-1', 'payout', '19.00', '11-12 11:00:00', 'failed', ''], ['W-9', 'again-2', 'payout', '19.00', '11-12 12:00:00', 'paid', ''],
    ['W-10', 'open-1', 'payout', '20.00', '11-13 10:00:00', 'open', ''], ['W-11', 'open-2', 'payout', '21.00', '11-13 11:00:00', 'open', ''], ['W-12', 'fine', 'payout', '22.00', '11-13 12:00:00', 'paid', ''],
    ['D-1', 'credited', 'collection', '30.00', '11-14 10:00:00', 'paid', ''], ['D-2', 'waits-1', 'collection', '31.00', '11-14 11:00:00', 'open', ''], ['D-3', 'waits-2', 'collection', '32.00', '11-14 12:00:00', 'open', ''],
    ['D-4', 'unnoticed', 'collection', '33.00', '11-14 13:00:00', 'failed', ''], ['D-5', 'taken', 'collection', '34.00', '11-14 14:00:00', 'paid', ''], ['D-6', 'other', 'collection', '35.00', '11-14 15:00:00', 'paid', ''],
    ['D-7', 'came', 'collection', '36.00', '11-14 16:00:00', 'paid', ''], ['R-1', 'refunded', 'refund', '5.00', '11-14 17:00:00', 'paid', ''],
    ...row(14, (i) => [`F-${i}`, `left-${i}`, 'payout', `40.${i}`, `11-20 10:${i}:00`, 'failed', '']),
  ];
  const lines = [
    ['11-01 11:00:00', 'old-1', 'Payout', '-1.00'], ['11-01 12:00:00', 'old-2', 'Deposit', '2.00'], ['11-03 10:01:00', 'before-1', 'Payout', '-12.00'], ['11-04 09:00:00', 'MISSING', 'Payout', '-7.00'],
    ['11-06 10:01:00', 'before-2', 'Payout', '-13.00'], ['11-07 09:00:00', 'MISSING', 'Deposit', '200.00'], ['11-09 09:00:00', 'set-1', 'Withdrawal', '-100.00'], ['11-11 09:00:00', 'half', 'Failed payout refund', '15.00'],
    ['11-11 10:30:00', 'nobody', 'Payout', '-16.00'], ['11-12 09:00:00', 'set-2', 'Withdrawal', '-90.00'], ['11-12 10:01:00', 'twice', 'Payout', '-1800.00'], ['11-12 10:02:00', 'twice', 'Payout', '-1800.00'],
    ['11-12 11:01:00', 'again-1', 'Payout', '-19.00'], ['11-12 12:01:00', 'again-2', 'Payout', '-19.00'], ['11-13 10:01:00', 'open-1', 'Payout', '-20.00'], ['11-13 12:01:00', 'fine', 'Payout', '-22.00'],
    ['11-13 12:01:01', 'fine', 'Payout pass through fees', '-0.25'], ['11-13 12:01:01', 'fine', 'Payout PawaPay fees', '-0.10'], ['11-14 13:30:00', 'unnoticed', 'Deposit', '33.00'], ['11-14 14:01:00', 'taken', 'Deposit', '34.00'],
    ['11-14 15:01:00', 'other', 'Deposit', '30.00'], ['11-14 16:01:00', 'came', 'Deposit', '36.00'], ['11-14 17:01:00', 'refunded', 'Refund', '-5.00'], ['11-15 09:00:00', 'taken', 'Adjustment - Other', '-34.00'],
    ['11-16 09:00:00', 'set-3', 'Withdrawal', '-80.00'], ['11-17 09:00:00', '', 'Adjustment - Other', '-3.00'], ['11-17 10:00:00', '', 'Adjustment - Payout reversal by MMO', '4.00'],
    ['11-18 09:00:00', '', 'Adjustment - Pass-through fees - Rebate', '0.05'], ['11-19 09:00:00', 'set-4', 'Withdrawal', '-70.00'], ...row(14, (i) => [`11-20 11:${i}:00`, `left-${i}`, 'Payout', `-40.${i}`]),
    ...row(13, (i) => [`11-21 11:${i}:00`, `new-${i}`, ...(Number(i) % 2 ? ['Deposit', `50.${i}`] : ['Refund', `-50.${i}`])]), ['11-22 09:00:00', '', 'Top up', '3000.00'], ['11-23 09:00:00', 'set-5', 'Withdrawal', '-60.00'], ['11-24 09:00:00', 'set-5', 'Cancelled withdrawal reversal', '60.00'],
    ['11-29 09:00:00', 'set-6', 'Withdrawal', '-50.00'], ['11-30 20:01:00', 'late', 'Payout', '-14.00'],
  ];
  let balance = 500_000;
  const rows = lines.map(([time, id, type, effect]) => [`2026-${time}`, id!, type!, effect!.replace('-', ''), ((balance += Math.round(Number(effect) * 100)) / 100).toFixed(2)]);
  const bank = [...row(13, (i) => [`2026-11-${i}`, `1.${i}`, 'SHOP']), ['2026-11-10', '100.00', ''], ['2026-11-20', '90.00', ''], ['2026-11-17', '78.50', 'P SET-3']];
  const day = (t: string): string => (t === '' ? '' : `2026-${t}`);
  return [{
    merchant: 'Merchant & Sons', provider: 'P1', month: '2026-11', currency: 'GHS', orders: { file: 'orders.csv', provider: 'P1' },
    statement: { file: 'statement.csv', format: 'pawapay', to: '2026-12-02' }, bank: { file: 'bank.csv' }, settlement_days: 3,
  }, {
    'orders.csv': writeCsv([['order_id', 'transaction_id', 'kind', 'amount', 'created_at', 'status', 'finished_at', 'provider'],
      ...orders.map((o) => [...o.slice(0, 4), day(o[4]!), o[5]!, day(o[6]!), 'P1']), ...row(2, (i) => ['X', `elsewhere-${i}`, 'payout', '9.00', '2026-11-05 10:00:00', 'paid', '', 'P2'])]),
    'statement.csv': writeCsv([['Creation date', 'Transaction ID', 'Type', 'Amount', 'Balance'], ...rows.filter((r) => r[1] !== 'MISSING').flatMap((r) => (r[1] === 'came' || r[1] === 'refunded' ? [r, r] : [r]))]),
    'bank.csv': writeCsv([['date', 'amount', 'reference'], ...bank]),
  }];
}

/** The month of a processor whose statement shows no balances. If it shows no signs either, the settings have to say which way each type goes. */
function withoutBalances(m: Month, signed: boolean): [object, Files] {
  const { opening, closing, format, ...statement } = m.settings.statement;
  const other = (l: Line): string => (signed ? 'other' : l.effect > 0 ? 'other_in' : 'other_out');
  const types = { ...Object.fromEntries(m.lines.map((l) => [l.type, / fees$| tax$/.test(l.type) ? 'fee' : other(l)])), 'Payout': 'payout', 'Failed payout refund': 'payout_return',
    'Refund': 'refund', 'Failed refund reversal': 'refund_return', 'Deposit': 'collection', 'Top up': 'topup', 'Withdrawal': 'settlement' };
  const columns = { time: 'Creation date', transaction_id: 'Transaction ID', type: 'Type', amount: 'Amount' };
  return [{ ...m.settings, statement: { ...statement, columns, types } }, { ...m.files, 'statement.csv': m.statement(m.lines, { signed, balances: false }) }];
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
      const added = (all: Line[], name: (l: Line) => string): string[] => [...Map.groupBy(all, name)].map(([what, some]) => `${what}: ${some.length}, ${some.reduce((sum, l) => sum + l.effect, 0)}`).sort();
      const cost = (l: Line): boolean => / fees$| tax$/.test(l.type);
      assert.deepEqual(r.fees.map((f) => `${f.type}: ${f.count}, ${-f.sum}`).sort(), added(m.lines.filter((l) => cost(l) && l.time < r.settings.to), (l) => l.type), where);
      const KINDS: Record<string, string> = { 'Payout': 'payout', 'Failed payout refund': 'payout_return', 'Refund': 'refund', 'Failed refund reversal': 'refund_return', 'Deposit': 'collection', 'Top up': 'topup', 'Withdrawal': 'settlement' };
      assert.deepEqual(movements(r.account).map((k) => `${k.kind}: ${k.count}, ${k.sum}`).sort(),
        added(m.lines, (l) => cost(l) ? 'fee' : KINDS[l.type] ?? 'other'), where);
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

  test('whichever line is missing from a small account, or whichever two, nothing that they could change is called proved', () => {
    // Few amounts, so that a missing line is often twice the next one, and many lines in one second, so that they often go round.
    let [files, proved, doubted] = [0, 0, 0];
    for (let seed = 1; seed <= 100; seed++) {
      let a = seed * 7_919;
      const pick = <T>(...all: T[]): T => all[Math.floor((a = (a * 48_271) % 2_147_483_647) / 2_147_483_647 * all.length)]!;
      const orders: Parameters<typeof byHand>[0] = [], lines: Parameters<typeof byHand>[1] = [];
      const time = (seconds: number): string => new Date(Date.UTC(2026, 10, 5, 10) + seconds * 1000).toISOString().slice(5, 19).replace('T', ' ');
      for (let i = 0, at = 0; i < 5; i++, at += pick(0, 1, 30 * 3600, 40 * 3600)) {
        const [kind, type, back, sign] = pick(['payout', 'Payout', 'Failed payout refund', -1] as const, ['collection', 'Deposit', 'Adjustment - Collections not credited', 1] as const);
        const amount = pick(10, 20, 40), became = pick('once', 'once', 'back', 'twice', 'nothing');
        orders.push([`W-${i}`, `p${i}`, kind, `${amount}.00`, time(at), pick('paid', 'failed', 'open')]);
        if (became !== 'nothing') lines.push([time(at + pick(0, 1, 2)), `p${i}`, type, sign * amount]);
        if (became === 'back' || became === 'twice') lines.push([time(at + pick(2, 3, 4)), `p${i}`, became === 'back' ? back : type, (became === 'back' ? -sign : sign) * amount]);
      }
      lines.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
      if (lines.length < 3) continue;
      const truth = new Map(check(...byHand(orders, lines)).items.map((i) => [i.order.transaction, `${i.code} ${i.net}`]));
      for (const ends of [{}, { opening: undefined }, { closing: undefined }, { opening: undefined, closing: undefined }]) {
        const [settings, whole] = byHand(orders, lines, {}, ends);
        const [head, ...rows] = whole['statement.csv']!.trimEnd().split('\r\n');
        for (const [i, one] of lines.entries()) for (const other of lines.slice(i)) {
          // Two lines that cancel each other leave no trace.
          if (one !== other && one[3] + other[3] === 0) continue;
          files++;
          const kept = rows.filter((_, k) => lines[k] !== one && lines[k] !== other);
          for (const p of check(settings, { ...whole, 'statement.csv': [head, ...kept, ''].join('\r\n') }).items) {
            if (p.doubt) { doubted++; continue; }
            proved++;
            assert.equal(`${p.code} ${p.net}`, truth.get(p.order.transaction), `account ${seed}, ends ${Object.keys(ends)}, without ${one.join(' ')} and ${other.join(' ')}: ${p.order.transaction}`);
          }
        }
      }
    }
    assert.ok(files > 5_000 && proved > 1_000 && doubted > 1_000, `${files} files, ${proved} proved and ${doubted} not: the test does not see both`);
  });

  test('a payment is not proved while the balance is not known for sure: at an end that nobody has read, and beside lines that go round or a gap among them', () => {
    type Lines = Parameters<typeof byHand>[1];
    const opening = { opening: undefined }, closing = { closing: undefined };
    const round = (at: string): Lines => [[at, 'a', 'Deposit', 10], [at, 'b', 'Payout', -10]];
    const late = ['11-08 10:01:00', 'c', 'Deposit', 40] as Lines[number], early = ['11-05 09:00:00', 'c', 'Deposit', 40] as Lines[number];
    // The lines called x and y are missing. Of the payment x the merchant's system says that it was paid.
    for (const [what, kind, at, lines, ends, doubt] of [
      ['the first second begins at 1000 or at 1010, so it fits also what comes after the missing line', 'collection', '11-07 10:00:00',
        [...round('11-05 10:01:00'), ['11-07 10:01:00', 'x', 'Deposit', 10], late], opening, 'early'],
      ['the same, but somebody has read the first balance', 'collection', '11-07 10:00:00', [...round('11-05 10:01:00'), ['11-07 10:01:00', 'x', 'Deposit', 10], late], {}, 'gap'],
      ['another line of the first second may be missing, and the clocks differ by five minutes', 'collection', '11-08 10:06:00', [['11-08 10:01:00', 'x', 'Deposit', 10], late], opening, 'early'],
      ['the last second begins at 1050 or at 1040, so it fits also what comes before the missing line', 'collection', '11-07 10:00:00',
        [early, ['11-07 10:01:00', 'x', 'Deposit', 10], ...round('11-20 10:01:00').toReversed()], closing, 'late'],
      ['all that there is goes round', 'collection', '11-07 10:00:00', [...round('11-05 10:01:00'), ['11-07 10:01:00', 'x', 'Deposit', 10]], closing, 'late'],
      ['another line of the last second may be missing, a day after the order', 'collection', '11-07 10:01:00', [early, late, ['11-08 10:01:00', 'x', 'Deposit', 10]], closing, 'late'],
      ['two payouts of 10 are missing, one before a second that goes round and one after it, and one gap of 20 would do', 'payout', '11-07 10:00:00',
        [['11-05 09:00:00', 'y', 'Payout', -10], ...round('11-05 10:01:00'), ['11-07 10:01:00', 'x', 'Payout', -10], late], {}, 'gap'],
      ['two lines are missing, one among those of the first second and one after them, and one gap among them would do', 'payout', '11-07 10:00:00',
        [['11-05 10:01:00', 'a', 'Deposit', 10], ['11-05 10:01:00', 'y', 'Deposit', 20], ['11-05 10:01:00', 'b', 'Deposit', 40], ['11-07 10:01:00', 'x', 'Payout', -60], late, ['11-09 10:01:00', 'd', 'Payout', -5]], opening, 'early'],
    ] as [string, string, string, Lines, object, string][]) {
      const [settings, files] = byHand([['W', 'x', kind, `${Math.abs(lines.find((l) => l[1] === 'x')![3])}.00`, at, 'paid']], [...lines, ['11-30 09:00:00', '', 'Top up', 1]].slice(0, ends === closing ? -1 : undefined) as Lines, {}, ends);
      const kept = files['statement.csv']!.split('\r\n').filter((l) => !/,[xy],/.test(l));
      const i = check(settings, { ...files, 'statement.csv': kept.join('\r\n') }).items[0]!;
      assert.deepEqual([i.lines, i.doubt], [[], doubt], what);
    }
    // What is missing lies between the two moments at which the balance is known, and not only beside the place where it shows.
    const [settings, files] = byHand([['W', 'c', 'collection', '40.00', '11-05 08:59:00', 'paid']],
      [early, ['11-06 10:01:00', 'x', 'Deposit', 10], ...round('11-07 10:01:00').toReversed(), late]);
    const cut = check(settings, { ...files, 'statement.csv': files['statement.csv']!.split('\r\n').filter((l) => !l.includes(',x,')).join('\r\n') });
    assert.deepEqual(cut.account.gaps, [{ after: 3, before: 5, from: Date.UTC(2026, 10, 5, 9), to: Date.UTC(2026, 10, 8, 10, 1), missing: 1000n }]);
  });

  test('without balances the report finds the same, and calls none of it proved', () => {
    for (let seed = 1; seed <= 8; seed++) {
      const signed = seed % 2 === 0;
      const m = inventMonth(seed, { payouts: 60, deposits: 60, troubles: 2, signed });
      const r = check(...withoutBalances(m, signed));
      assert.deepEqual(r.items.filter((i) => i.code !== m.truth.codes.get(i.order.transaction) || i.doubt !== 'balances').map((i) => `${i.order.transaction} ${i.code} ${i.doubt}`), [], `month ${seed}`);
    }
  });

  test('missing lines that cancel each other out leave no trace, and the page says that its word on their payments is wrong then', () => {
    const without = ([settings, files]: [object, Files]): Report[] => [files, {
      ...files, 'statement.csv': files['statement.csv']!.split('\r\n').toSpliced(1, 2).join('\r\n'),
    }].map((f) => check(settings, f));
    const said = (all: Report[]): unknown => all.map((r) => [...shape(r), r.account.gaps.length]);
    const later: [string, string, string, number] = ['11-06 10:00:00', 'c', 'Payout', -5];
    // Of one payment: another finding, with the same sum.
    assert.deepEqual(said(without(byHand([['W-1', 'a', 'payout', '20.00', '11-05 10:00:00', 'paid']],
      [['11-05 10:01:00', 'a', 'Payout', -20], ['11-05 10:02:00', 'a', 'Failed payout refund', 20], later]))),
    [['a PAID_CAME_BACK proved 2000', 0], ['a PAID_NOT_THERE proved 2000', 0]]);
    // Of two payments: both are called wrong, and nothing was.
    const two = without(byHand([['W-1', 'a', 'payout', '20.00', '11-05 10:00:00', 'paid'], ['D-1', 'b', 'collection', '20.00', '11-05 10:00:30', 'paid']],
      [['11-05 10:01:00', 'a', 'Payout', -20], ['11-05 10:02:00', 'b', 'Deposit', 20], later, ['11-06 11:00:00', 'd', 'Deposit', 7]]));
    assert.deepEqual(said(two), [['a AGREED proved 0', 'b AGREED proved 0', 0], ['a PAID_NOT_THERE proved 2000', 'b CREDITED_NO_MONEY proved 2000', 0]]);
    for (const r of two) assert.match(renderPage(r), /Missing lines that cancel each other out may not show in the balances.* What this report says of their payments would then be wrong\./);
  });

  test('the team\'s time counts as answered only where the statement had the answer', () => {
    const [settings, files] = byHand([
      ['1', 'a', 'payout', '20.00', '11-05 10:00:00', 'failed'], ['2', 'b', 'payout', '30.00', '11-06 10:00:00', 'open'], ['3', 'c', 'payout', '40.00', '12-01 10:00:00', 'paid']],
      [['11-05 10:01:00', 'a', 'Payout', -20], ['11-06 10:01:00', 'b', 'Payout', -30]], { cases: { file: 'cases.csv' } }, { to: '2026-12-01' });
    const r = check(settings, { ...files, 'cases.csv': 'transaction_id,minutes\nA,10\nb,20\nc,40\nz,80\na,5\n,1\n,2\n' });
    assert.deepEqual(r.cases, { count: 6, minutes: 158, answered: { count: 1, minutes: 15 } }, 'money that left without an answer, a payment that is not proved and one that nobody knows are no answers');
    assert.equal(r.items.length, 2, 'a payment of the next month is not counted');
  });
});

describe('a month of payments: the report', () => {
  const text = (r: Report): string => renderPage(r).replace(/<style>[\s\S]*<\/style>/, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const says = (page: string, what: RegExp): void => assert.ok(what.test(page), `the page does not say ${what}`);
  /** The page as somebody reads it: one line for each paragraph, heading and row. */
  const written = (page: string): string => page.replace(/<style>[\s\S]*<\/style>/, '').replace(/\s+/g, ' ')
    .replace(/<span style="flex:([\d.]+)[^>]*title="([^"]*)"[^>]*>/g, '[$1 $2]').replace(/<br>|<small>/g, ' / ').replace(/<\/t[dh]>(?!<\/tr>)/g, ' | ')
    .replace(/<\/(?:title|p|h\d|tr|li|div|section)>/g, '\n').replace(/<[^>]+>/g, '').replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c)))
    .replace(/ +/g, ' ').replace(/\s*\n\s*/g, '\n').trim();

  test('a page with everything on it, its list, and the page of a single payment read as they did when they were last looked at', (t) => {
    const everything = check(...troubledMonth());
    const single = check({
      merchant: 'One Payment', provider: 'P', month: '2026-02', currency: 'UGX', decimals: 0, orders: { file: 'orders.csv' }, cases: { file: 'cases.csv' }, team_hour: '9000',
      statement: { file: 'statement.csv', format: 'pawapay', to: '2026-03-02', opening: '5000000', closing: '3748000' },
    }, {
      'orders.csv': 'order_id,transaction_id,kind,amount,created_at,status,finished_at\nW-1,one,payout,1250000,2026-02-10 10:00:00,paid,2026-02-10 11:00:00\n',
      'statement.csv': 'Creation date,Transaction ID,Type,Amount,Balance\n2026-02-10 10:01:00,one,Payout,1250000,3750000\n2026-02-10 10:01:00,one,Payout PawaPay fees,2000,3748000\n',
      'cases.csv': 'transaction_id,minutes\none,1\n',
    });
    const parts = [['A month with everything', written(renderPage(everything))], ['Its list', renderList(everything).replaceAll('\r\n', '\n').trim()], ['A single payment', written(renderPage(single))]];
    // After a change that is meant: node --test --test-update-snapshots tests/unit/month-check.test.ts, and read what has changed.
    t.assert.fileSnapshot(`${parts.map(([title, said]) => `=== ${title}\n${said}\n`).join('\n')}`, join(import.meta.dirname, '../fixtures/month-report.txt'), { serializers: [(said) => said] });
  });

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
    assert.match(page, /@media print\{[\s\S]*tfoot\{display:table-row-group/, 'on paper a sum would stand under each part of its table, and not fit the rows above it');
    assert.match(page, /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"/);
    assert.ok(page.includes('&#60;img src=x onerror=alert(1)&#62;'), 'it is shown as it was written');
    const { rows } = parseCsv(renderList(r));
    assert.ok(rows.length >= 3);
    for (const { cells } of rows) for (const c of cells) assert.doesNotMatch(c, /^[=+@\t\r]|^-(?!\d+(?:\.\d+)?$)/, 'a spreadsheet would run it');
  });

  test('the page says first what is proved, and never calls an unknown payment failed or right', () => {
    const m = inventMonth(9);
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
    says(text(whole), /Is the statement complete\? Yes, as far as its balances can show it\./);
    const small = inventMonth(4, { payouts: 30, deposits: 30, troubles: 1 });
    const unsure = [whole, check(small.settings, small.files)].map((r) => [r.items.some((i) => i.doubt && i.code !== 'AGREED'), / Finding Proved GHS at stake Not proved GHS at stake /.test(text(r)), / Finding Payments GHS at stake /.test(text(r))]);
    assert.deepEqual(unsure, [[true, true, false], [false, false, true]], 'the columns for what is not proved stand there only if something is not');

    const [unread, files] = withoutBalances(m, true);
    const bare = check({ ...unread, bank: undefined, cases: undefined }, files);
    assert.ok(bare.items.every((i) => i.doubt === 'balances'));
    const said = text({ ...bare, unexplained: [] });
    says(said, /These files cannot prove what became of your payments/);
    says(said, /It does not show whether it is complete\./);
    says(said, /Unknown\. \d+ settlements?,(?: together)? GHS [\d,.]+, left the account for your bank\. We have no file of the bank/);
    says(said, /Nobody told us how long your team worked on these payments, so the full cost is unknown/);
    const right = bare.items.filter((i) => i.code === 'AGREED' && i.order.said === 'paid').length;
    says(said, new RegExp(` ${right} payments went through as ordered\\. For ${right} of them these files do not prove it\\.`));
    assert.ok(!/your records and the account agree\.|need an answer/.test(said), 'it calls something right or wrong');
  });

  test('what nobody ordered is told as clearly when nothing else is wrong, and a finding when nothing is without an order', () => {
    const paid: [string, string, string, string, string, string] = ['W', 'a', 'payout', '1.00', '11-02 10:00:00', 'paid'];
    const month = (...lines: [string, string, string, number][]): string => text(check(...byHand([paid], lines)));
    const left: [string, string, string, number] = ['11-02 10:00:10', 'a', 'Payout', -1];
    says(month(left, ['11-10 09:00:00', 'b', 'Payout', -7]),
      / 1 payment needs an answer GHS 7\.00 is at stake\. It is on the account, and your file has no order for it\. For 1 of the 1 payment that was ordered in November, /);
    says(month(left, ['11-10 09:00:00', 'b', 'Payout', -7], ['11-11 09:00:00', 'c', 'Deposit', 7]),
      / 2 payments need an answer GHS 14\.00 is at stake\. They are on the account, and your file has no order for them\. /);
    const both = [paid, ['X', 'b', 'payout', '2.00', '11-09 10:00:00', 'paid']] as (typeof paid)[];
    says(text(check(...byHand(both, [['11-09 10:00:10', 'b', 'Payout', -2]]))), / 1 payment needs an answer GHS 1\.00 is at stake\. For 1 of the 2 payments .* The findings one by one Paid in your system, but not on the account /);
    says(month(['11-10 09:00:00', '', 'Top up', 7]), / The statement shows no payment of this kind at all, so they may be on another account 1 1\.00 The statement of that account /);
  });

  test('where a line without a sign could explain a gap by itself, the page does not say for sure that others are missing', () => {
    // The balance fell by 10 on a top up of 10. It went out, or 20 are missing before it. A sign would say which.
    const page = (sign: string): string => text(check({ merchant: 'M', provider: 'P', month: '2026-11', currency: 'GHS', orders: { file: 'orders.csv' }, statement: { file: 'statement.csv', format: 'pawapay' } }, {
      'orders.csv': 'order_id,transaction_id,kind,amount,created_at,status\nW,a,payout,1.00,2026-11-02 10:00:00,paid\n',
      'statement.csv': `Creation date,Transaction ID,Type,Amount,Balance\n2026-11-02 10:00:10,a,Payout,${sign}1.00,1010.00\n2026-11-03 10:00:10,,Top up,10.00,1000.00\n` }));
    const either = / 3 Nov, 10:00 or the line of 10\.00 here went the other way than its type says .20\.00 /, unsigned = / The amounts on the statement have no signs\. Which way each line went was taken from its type\. /;
    assert.deepEqual(['', '-'].map((sign) => [either, unsigned].map((what) => what.test(page(sign)))), [[true, true], [false, false]]);
  });

  test('of the bank the page says only what the bank\'s file shows, and of one thing it does not speak as of many', () => {
    const sent: [string, string, string, number][] = [['11-03 09:00:00', 'set-1', 'Withdrawal', -100], ['11-04 09:00:00', 'set-2', 'Withdrawal', -200]];
    const month = (lines: typeof sent, bank?: string[][]): Report => {
      const [settings, files] = byHand([['W', 'a', 'payout', '1.00', '11-01 10:00:00', 'failed']], lines);
      return check({ ...settings, ...(bank ? { bank: { file: 'bank.csv' } } : {}) }, { ...files, 'bank.csv': writeCsv([['date', 'amount', 'reference'], ...bank ?? []]) });
    };
    const cancelled = [...sent, ['11-05 09:00:00', 'set-1', 'Cancelled withdrawal reversal', 100]] as typeof sent;
    const missing = / A receipt that is missing from it looks like a settlement that never arrived\./;
    says(text(month(sent)), /Unknown\. 2 settlements, together GHS 300\.00, left the account for your bank\. We have no file of the bank, so we cannot say whether they arrived\./);
    says(text(month(cancelled)), /Unknown\. 2 settlements, together GHS 300\.00, left the account for your bank, and 1 of them came back\. We have no file of the bank, so we cannot say whether the other one arrived\./);
    says(text(month(sent.slice(0, 1))), /Unknown\. 1 settlement, GHS 100\.00, left the account for your bank\. We have no file of the bank, so we cannot say whether it arrived\./);
    says(text(month(sent.slice(0, 1), [['2026-11-04', '100.00', '']])), / The settlement arrived as it should, or it is too early to say\./);
    const [settings, files] = byHand([['W', 'a', 'payout', '1.00', '11-02 10:00:00', 'failed']], [['11-02 10:00:10', 'a', 'Payout', -1], ['11-03 09:00:00', '', 'Top up', 9], ['11-04 09:00:00', '', 'Top up', 8]], { cases: { file: 'cases.csv' } });
    const cases = { 'cases.csv': 'transaction_id,minutes\na,15\nz,5\n' };
    says(text(check(settings, { ...files, ...cases })), / For 1 of the 2 payments that your team looked into, the statement already had the answer\. It took 15 of the 20 minutes, /);
    says(text(check(settings, { ...files, ...cases, 'statement.csv': files['statement.csv']!.split('\r\n').toSpliced(2, 1).join('\r\n') })),
      / At 1 place the balance does not follow from the line before, so lines are missing there\. What happened to a payment that was ordered before it cannot be proved\./);
    says(text(month(sent, [['2026-11-04', '100.00', ''], ['2026-11-05', '200.00', '']])), /All 2 settlements arrived as they should, or it is too early to say\./);
    says(text(month(cancelled, [['2026-11-05', '200.00', '']])), /According to your bank's file, 1 of 2 settlements did not arrive as it should\. .* 3 Nov, 09:00 100\.00 came back to the account 4 Nov, 09:00 200\.00 arrived 200\.00 1 /);
    const lost = month(sent, [['2026-11-05', '150.00', 'set-2 is here']]);
    says(text(lost), /According to your bank's file, 2 of 2 settlements did not arrive as they should\. .* 3 Nov, 09:00 100\.00 not in the bank's file .* 4 Nov, 09:00 200\.00 another amount arrived 150\.00 1 /);
    says(text(lost), missing);
    says(text(month(sent, [['2026-11-04', '100.00', ''], ['2026-11-05', '200.00', ''], ['2026-11-02', '7.00', '']])),
      /arrived as they should, .* 1 receipt at the bank belongs to no settlement on this statement: GHS 7\.00 on 2 Nov\. It may have come from somewhere else, or was sent before the statement begins\./);
    assert.doesNotMatch(text(month(sent)), missing);
    const list = (r: Report): string[] => parseCsv(renderList(r)).rows.filter((row) => row.cells[4] === 'settlement').map(({ cells }) => `${cells[3]} ${cells[1]!.split(':')[0]} ${cells[8]}`);
    assert.deepEqual([list(lost), list(month(cancelled, [])), list(month(cancelled))], [['set-1 no 100.00', 'set-2 no 50.00'], ['set-1 yes 0.00', 'set-2 no 200.00'], ['set-1 yes 0.00']],
      'a receipt could be missing from the bank\'s file, and what came back is on the account');
  });

  test('the program writes two files beside the merchant\'s own, and reads no other file than those of the folder', () => {
    const folder = mkdtempSync(join(tmpdir(), 'vr-month-'));
    try {
      const m = inventMonth(2, { payouts: 30, deposits: 30, troubles: 1 });
      const given: Files = { ...m.files, 'month.json': JSON.stringify(m.settings) };
      for (const [name, text] of Object.entries(given)) writeFileSync(join(folder, name), text);
      const said: string[] = [];
      run(folder, (line) => said.push(line));
      const r = check(m.settings, m.files);
      const [agree, contradict, open, unproved] = ['agreed', 'contradicted', 'open', 'unproved'].map((of) => r.items.filter((i) => standing(i) === of).length);
      assert.ok(agree && contradict && open && agree > contradict && contradict > open);
      assert.equal(said[0], `${r.items.length} payments: ${agree} agree, ${contradict} contradict, ${open} without an answer, ${unproved} not provable; 2 movements without an order; 0 gaps in the statement`);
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

  test('the command says what is wrong in one line, and does not hide an error of its own', () => {
    const command = (...args: string[]): [number | null, string] => {
      const { status, stderr } = spawnSync(process.execPath, [join(import.meta.dirname, '../../scripts/month-check.ts'), ...args], { encoding: 'utf8' });
      return [status, stderr];
    };
    const usage = 'No report: usage: npm run month -- FOLDER, or npm run month -- --example\n';
    const folder = mkdtempSync(join(tmpdir(), 'vr-month-'));
    try {
      assert.deepEqual([command(), command(folder, 'more'), command(folder)], [[2, usage], [2, usage], [2, 'No report: month.json is not in the folder\n']]);
      const m = inventMonth(2, { payouts: 5, deposits: 5, troubles: 1 });
      for (const [name, text] of Object.entries({ ...m.files, 'month.json': JSON.stringify(m.settings) })) writeFileSync(join(folder, name), text);
      mkdirSync(join(folder, 'report.html'));
      const [status, said] = command(folder);
      assert.equal(status, 1);
      assert.match(said, /EISDIR/);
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
