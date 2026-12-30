// A merchant's files, read. Whatever is not known is refused, with the file, the line and the column, and never guessed: a type of
// movement or a status that the settings do not name, an amount or a time that can be read in two ways, an ID that a spreadsheet
// has shortened. Personal data and secrets are refused as well, because the check does not need them. No message repeats a value.

import { Redactor, type Kind } from '../redaction/redact.ts';
import { CsvError, parseCsv, type Row, type Table } from './csv.ts';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export type OrderKind = 'payout' | 'refund' | 'collection';
export type Said = 'paid' | 'failed' | 'open';
export type MovementKind =
  | OrderKind | `${OrderKind}_return` | 'fee' | 'fee_return' | 'settlement' | 'settlement_return' | 'topup' | 'transfer' | 'other';

/** The way in which each kind of movement changes the balance. A transfer and `other` go either way. */
export const USUAL: Record<MovementKind, 1 | -1 | 0> = {
  payout: -1, payout_return: 1, refund: -1, refund_return: 1, collection: 1, collection_return: -1,
  fee: -1, fee_return: 1, settlement: -1, settlement_return: 1, topup: 1, transfer: 0, other: 0,
};

/** What the settings may call a type. If the amounts have no signs, the name of a transfer or of another movement has to say which way it goes. */
type Meaning = MovementKind | `${'transfer' | 'other'}_${'in' | 'out'}`;
const MEANINGS = {
  ...Object.fromEntries(Object.entries(USUAL).map(([kind, way]) => [kind, [kind, way]])),
  transfer_in: ['transfer', 1], transfer_out: ['transfer', -1], other_in: ['other', 1], other_out: ['other', -1],
} as Record<Meaning, [kind: MovementKind, way: 1 | -1 | 0]>;

/** One attempt to pay or to collect, as the merchant's own system tells it. */
export interface Order {
  line: number;
  order: string;
  transaction: string;
  kind: OrderKind;
  amount: bigint;
  /** what the whole order asks for, when one order is paid in parts */
  debt?: bigint;
  created: number;
  finished?: number;
  said: Said;
}

/** One line of the processor's account. */
export interface StatementLine {
  line: number;
  time: number;
  transaction: string;
  /** the processor's own word for it */
  type: string;
  kind: MovementKind;
  amount: bigint;
  /** 1 into the account, -1 out of it: by the sign of the amount, or by the type if no amount of the file has one */
  sign: 1 | -1;
  /** a fee that was taken in the same movement */
  fee: bigint;
  balance?: bigint;
}

export interface Receipt {
  line: number;
  time: number;
  amount: bigint;
  reference: string;
}

export interface Case {
  line: number;
  transaction: string;
  minutes: number;
}

interface Source {
  file: string;
  /** the days for which the file was made: from the start of the first to the end of the last */
  from: number;
  to: number;
  columns: Record<string, string>;
}

export interface Settings {
  merchant: string;
  provider: string;
  /** the month that is checked: its first moment, and the first moment after it */
  from: number;
  to: number;
  currency: string;
  decimals: number;
  orders: Source & { kinds: Record<string, OrderKind>; statuses: Record<string, Said>; provider?: string };
  statement: Source & { types: Record<string, Meaning>; opening?: bigint; closing?: bigint };
  bank?: Source;
  cases?: Source;
  /** what an hour of the merchant's team costs, in minor units */
  teamHour?: bigint;
  /** within how many days a settlement has to be at the bank */
  settlementDays?: number;
  /** a payment that is not on the statement after this many hours is taken as not there */
  hoursToShow: number;
}

export interface Files {
  settings: Settings;
  orders: Order[];
  /** orders of another provider, account or currency */
  elsewhere: number;
  statement: StatementLine[];
  /** whether the amounts of the statement have signs; if not, the types say which way each line went */
  signed: boolean;
  bank?: Receipt[];
  cases?: Case[];
}

export class Refused extends Error {
  override name = 'Refused';
  readonly problems: string[];
  constructor(problems: string[]) {
    super(problems.length === 1 ? problems[0] : `${problems.length} things have to be put right:\n${problems.map((p) => `- ${p}`).join('\n')}`);
    this.problems = problems;
  }
}

/**
 * pawaPay's statement, by its public documentation as read on 2026-12-28 (docs.pawapay.io/dashboard/finances/statements) and by a file
 * of its sandbox of 2026-12-29 (tests/fixtures/pawapay-statement.csv). A column or a type that differs from them is refused, so a mistake
 * here shows at once.
 */
const PAWAPAY: { columns: Record<string, string>; types: Record<string, Meaning> } = {
  columns: { time: 'Creation date', transaction_id: 'Transaction ID', type: 'Type', amount: 'Amount', balance: 'Balance' },
  types: {
    'Deposit': 'collection', 'Payout': 'payout', 'Failed payout refund': 'payout_return', 'Refund': 'refund', 'Failed refund reversal': 'refund_return',
    'Remittance': 'payout', 'Failed remittance refund': 'payout_return',
    'Deposit pass through fees': 'fee', 'Payout pass through fees': 'fee', 'Refund pass-through fees': 'fee', 'Remittance pass-through fees': 'fee',
    'Deposit PawaPay fees': 'fee', 'Payout PawaPay fees': 'fee', 'PawaPay refund fee': 'fee', 'PawaPay remittance fee': 'fee',
    'Manual pass-through fee deduction': 'fee', 'Manual PawaPay fee deduction': 'fee',
    // A tax or a returned fee is a cost. It is no part of the payment that it names.
    'Adjustment - Excise tax': 'fee', 'Adjustment - Withholding tax': 'fee', 'Adjustment - Bank charges': 'fee',
    'Adjustment - Pass-through fees - Rebate': 'fee_return', 'Adjustment - Pass-through fee reimbursement': 'fee_return',
    'Compensation - PawaPay fees reimbursement': 'fee_return',
    'Top up': 'topup', 'Top up - Wallet to Wallet transfer': 'transfer_in',
    'Withdrawal': 'settlement', 'Cancelled withdrawal reversal': 'settlement_return', 'Withdrawal - Wallet to Wallet transfer': 'transfer_out',
    'Adjustment - Collections received': 'other_in', 'Adjustment - Payout reversal by MMO': 'other_in', 'Adjustment - MNO interest disbursement': 'other_in',
    'Adjustment - Other (+)': 'other_in', 'Compensation - Payouts debited in error': 'other_in', 'Compensation - Other': 'other_in',
    'Adjustment - Collections not credited': 'other_out', 'Adjustment - Payouts not debited': 'other_out', 'Adjustment - Payouts debited in error': 'other_out',
    'Adjustment - Other': 'other_out',
  },
};
// The documentation writes PawaPay where the file has pawaPay.
for (const [type, kind] of Object.entries(PAWAPAY.types)) PAWAPAY.types[type.replace('PawaPay', 'pawaPay')] = kind;

const COLUMNS = {
  orders: {
    order_id: 'order_id', transaction_id: 'transaction_id', kind: 'kind', amount: 'amount', created_at: 'created_at', status: 'status',
    finished_at: 'finished_at?', order_amount: 'order_amount?', provider: 'provider?', currency: 'currency?',
  },
  statement: { time: 'time', transaction_id: 'transaction_id', type: 'type', amount: 'amount', balance: 'balance?', fee: 'fee?', currency: 'currency?' },
  bank: { date: 'date', amount: 'amount', reference: 'reference?', currency: 'currency?' },
  cases: { transaction_id: 'transaction_id', minutes: 'minutes' },
} as const;

/** `1250`, `1250.5` or `1,250.50`. A comma without a decimal point after it could be either, so it is refused. */
export function parseAmount(text: string, decimals: number): bigint | undefined {
  const m = /^([+-]?)(\d{1,3}(?:,\d{3})+(?=\.)|\d{1,30})(?:\.(\d{1,12}))?$/.exec(text);
  if (!m) return undefined;
  const fraction = m[3] ?? '';
  if (/[1-9]/.test(fraction.slice(decimals))) return undefined;
  const n = BigInt(m[2]!.replaceAll(',', '') + fraction.slice(0, decimals).padEnd(decimals, '0'));
  return m[1] === '-' ? -n : n;
}

/** `2026-11-05 14:03:59`, with a T, a fraction and a zone if there is one. Without a zone it is UTC. `05/11/2026` could be May. */
export function parseTime(text: string): number | undefined {
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:[T ](\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,9}))?)?)? ?(?:Z|UTC|([+-])(\d\d):?(\d\d))?$/.exec(text);
  if (!m) return undefined;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map((v) => Number(v ?? 0)) as [number, number, number, number, number, number];
  const at = new Date(Date.UTC(year, month - 1, day, hour, minute, second, Number((m[7] ?? '').slice(0, 3).padEnd(3, '0'))));
  if (at.getUTCMonth() !== month - 1 || at.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return undefined;
  const zone = m[8] ? (Number(m[9]) * 60 + Number(m[10])) * 60_000 * (m[8] === '-' ? -1 : 1) : 0;
  return at.getTime() - zone;
}

/** Something came before or after something else only by the hour. A day alone would prove too much. */
const parseMoment = (text: string): number | undefined => (text.includes(':') ? parseTime(text) : undefined);

/** By how much the clocks of the merchant and the processor may differ. Some exports do not show the seconds either. */
export const CLOCKS = 5 * 60_000;

/** Two systems may write the same ID in other letters. */
export const sameId = (id: string): string => id.toLowerCase();

const PERSON = 'first|last|full|customer|client|player|user|account|holder|beneficiary|recipient|receiver|sender|payer|payee|cardholder';
const PERSONAL_COLUMN = new RegExp(String.raw`\b(?:msisdn|phone|telephone|e ?mail|surname|username|passport|national id|ghana card|id (?:number|card)|address|date of birth|dob)\b`
  + String.raw`|^(?:names?|tel|mobile)$|\bmobile (?:number|no)\b|\b(?:${PERSON}) names?\b`);
const LOCAL_PHONE = /^(?:0[2-9]\d{8}|233[2-9]\d{8})$/;
const SHORTENED = /^\d(?:[.,]\d+)?E\+\d+$/i;
/** One long number in ten passes for a card number. A column of cards has nothing else. */
const BY_CHANCE: Kind[] = ['card-number', 'iban'];
const redactor = new Redactor();

/** The words of a column's name: `customerName` and `CUSTOMER_NAME` are the same. */
const spelled = (name: string): string => name.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[^A-Za-z]+/g, ' ').trim().toLowerCase();

const list = (lines: number[]): string => `${lines.slice(0, 5).join(', ')}${lines.length > 5 ? ` and ${lines.length - 5} more` : ''}`;
const at = (lines: number[]): string => `line${lines.length === 1 ? '' : 's'} ${list(lines)}`;

/** Personal data and secrets in a file: where they are, never what they are. Columns that are read as amounts or times cannot hold any. */
function personal(file: string, table: Table, ids: string[], strict: string[]): string[] {
  return table.header.flatMap((name, i) => {
    if (strict.includes(name)) return [];
    const filled = table.rows.filter((r) => r.cells[i] !== '');
    const label = `${file}, column ${name === '' ? i + 1 : JSON.stringify(name)}`;
    if (filled.length > 0 && PERSONAL_COLUMN.test(spelled(name))) {
      return [`${label}: it holds personal data (${at(filled.map((r) => r.line))}). The check does not need it: remove the column`];
    }
    const isId = ids.includes(name);
    const kinds = new Map<Kind, number[]>();
    for (const f of redactor.findings(filled.map((r) => r.cells[i]!.replaceAll('\n', ' ')).join('\n'), file)) {
      if (f.kind !== 'local-path') kinds.set(f.kind, [...kinds.get(f.kind) ?? [], filled[f.line - 1]!.line]);
    }
    for (const kind of BY_CHANCE) if (isId || (kinds.get(kind)?.length ?? 0) * 2 < filled.length) kinds.delete(kind);
    if (!isId) {
      const phones = filled.filter((r) => LOCAL_PHONE.test(r.cells[i]!)).map((r) => r.line);
      if (phones.length) kinds.set('phone', [...kinds.get('phone') ?? [], ...phones]);
    }
    return [...kinds].map(([kind, lines]) => `${label}: something that looks like personal data or a secret (${kind}, ${at(lines)}). Remove it`);
  });
}

type Get = (row: Row, column: string) => string;

/** One file: the table, and what each row says under the names that the check uses. */
function open(name: keyof typeof COLUMNS, source: Source, text: string, problems: string[]): { rows: Row[]; get: Get; has: (column: string) => boolean } {
  let table: Table;
  try {
    table = parseCsv(text);
  } catch (err) {
    if (!(err instanceof CsvError)) throw err;
    problems.push(`${source.file}, ${err.message}`);
    return { rows: [], get: () => '', has: () => false };
  }
  const index = new Map(Object.entries(source.columns).map(([column, called]) => [column, table.header.indexOf(called)]));
  // An amount in another currency would be taken for one in this, so its column is found under any usual name.
  if (index.get('currency') === -1 && source.columns['currency'] === 'currency') {
    source.columns['currency'] = table.header.find((h) => /^(?:currency|currency code|ccy)$/.test(spelled(h))) ?? 'currency';
    index.set('currency', table.header.indexOf(source.columns['currency']));
  }
  // A column that may be left out is needed as soon as the settings give it another name.
  const missing = Object.entries(COLUMNS[name]).filter(([column, usual]) => !(index.get(column)! >= 0)
    && (!usual.endsWith('?') || source.columns[column] !== usual.slice(0, -1)));
  if (missing.length) {
    problems.push(`${source.file}: no column called ${missing.map(([column]) => JSON.stringify(source.columns[column])).join(', ')}. The file has ${
      table.header.map((h) => JSON.stringify(h)).join(', ')}`);
    return { rows: [], get: () => '', has: () => false };
  }
  const called = (...columns: string[]): string[] => columns.map((c) => source.columns[c]).filter((c) => c !== undefined);
  problems.push(...personal(source.file, table, called('order_id', 'transaction_id', 'reference'),
    called('amount', 'balance', 'fee', 'order_amount', 'minutes', 'time', 'date', 'created_at', 'finished_at')));
  // No receipt at the bank and no case for the team are answers. No order or no movement in a whole month is a wrong file.
  if (table.rows.length === 0 && (name === 'orders' || name === 'statement')) problems.push(`${source.file}: there is no line under the header`);
  return { rows: table.rows, get: (row, column) => row.cells[index.get(column) ?? -1] ?? '', has: (column) => (index.get(column) ?? -1) >= 0 };
}

/** Values that could not be read, gathered by column, so that a month with a thousand of them is still one sentence. */
class Unreadable {
  private readonly lines = new Map<string, number[]>();
  add(column: string, why: string, line: number): void {
    const key = `column ${JSON.stringify(column)}: ${why}`;
    this.lines.set(key, [...this.lines.get(key) ?? [], line]);
  }
  into(problems: string[], file: string): void {
    for (const [what, lines] of this.lines) problems.push(`${file}, ${what} (${at(lines)})`);
  }
}

const NOT_AN_AMOUNT = 'not an amount such as 1250.50';
const NOT_A_TIME = 'not a time such as 2026-11-05 14:03:59';

/** What the settings and the files say. `read` gives the text of a file in the merchant's folder. */
export function readFiles(settingsText: string, read: (file: string) => string): Files {
  const problems: string[] = [];
  const settings = parseSettings(settingsText, problems);
  if (!settings) throw new Refused(problems);
  const { decimals, currency } = settings;
  const foreign = (written: string): boolean => written !== '' && written.toUpperCase() !== currency.toUpperCase();
  const FOREIGN = `another currency than the ${currency} of this report`;

  const orders: Order[] = [];
  let elsewhere = 0;
  {
    const { file, columns, kinds, statuses, provider } = settings.orders;
    const { rows, get, has } = open('orders', settings.orders, read(file), problems);
    const bad = new Unreadable();
    const seen = new Map<string, Row>();
    if (provider !== undefined && !has('provider') && rows.length) problems.push(`${file}: no column called ${JSON.stringify(columns.provider)}, which says through whom an order went`);
    for (const row of rows) {
      if (provider !== undefined && has('provider') && get(row, 'provider') !== provider || foreign(get(row, 'currency'))) {
        elsewhere++;
        continue;
      }
      const cell = (column: string): string => get(row, column);
      const complain = (column: string, why: string): void => bad.add(columns[column]!, why, row.line);
      const kind = kinds[cell('kind')];
      if (!kind) complain('kind', `settings.orders.kinds does not say what ${label(cell('kind'))} is`);
      const said = statuses[cell('status')];
      if (!said) complain('status', `settings.orders.statuses does not say whether ${label(cell('status'))} is paid, failed or open`);
      const amount = parseAmount(cell('amount'), decimals);
      if (amount === undefined) complain('amount', NOT_AN_AMOUNT);
      else if (amount <= 0n) complain('amount', 'an order needs an amount above zero');
      const created = parseMoment(cell('created_at'));
      if (created === undefined) complain('created_at', NOT_A_TIME);
      const finished = cell('finished_at') === '' ? undefined : parseMoment(cell('finished_at'));
      if (cell('finished_at') !== '' && finished === undefined) complain('finished_at', NOT_A_TIME);
      const debt = cell('order_amount') === '' ? undefined : parseAmount(cell('order_amount'), decimals);
      if (cell('order_amount') !== '' && debt === undefined) complain('order_amount', NOT_AN_AMOUNT);
      for (const id of ['order_id', 'transaction_id']) {
        if (cell(id) === '') complain(id, 'an order needs it');
        else if (SHORTENED.test(cell(id))) complain(id, 'a spreadsheet has shortened the ID, so it cannot be compared');
      }
      const before = seen.get(sameId(cell('transaction_id')));
      if (before && cell('transaction_id') !== '') {
        // The same row twice is an export that overlaps. Two different rows under one ID cannot both be right.
        if (before.cells.every((v, i) => v === row.cells[i])) continue;
        complain('transaction_id', 'the ID stands on an earlier line too, and the two lines do not say the same');
      }
      seen.set(sameId(cell('transaction_id')), row);
      if (kind && said && amount && created !== undefined) {
        orders.push({ line: row.line, order: cell('order_id'), transaction: cell('transaction_id'), kind, amount, debt, created, finished, said });
      }
    }
    bad.into(problems, file);
  }

  const statement: StatementLine[] = [];
  let signed: boolean;
  {
    const { file, columns, types } = settings.statement;
    const { rows, get, has } = open('statement', settings.statement, read(file), problems);
    const bad = new Unreadable();
    // An export either writes what goes out with a minus, or never writes a sign.
    signed = rows.some((r) => get(r, 'amount').startsWith('-'));
    for (const row of rows) {
      const cell = (column: string): string => get(row, column);
      const complain = (column: string, why: string): void => bad.add(columns[column]!, why, row.line);
      const means = types[cell('type')];
      if (!means) complain('type', `settings.statement.types does not say what ${label(cell('type'))} is`);
      const amount = parseAmount(cell('amount'), decimals);
      if (amount === undefined) complain('amount', NOT_AN_AMOUNT);
      const time = parseMoment(cell('time'));
      if (time === undefined) complain('time', NOT_A_TIME);
      const fee = cell('fee') === '' ? 0n : parseAmount(cell('fee'), decimals);
      if (fee === undefined) complain('fee', NOT_AN_AMOUNT);
      const balance = has('balance') ? parseAmount(cell('balance'), decimals) : undefined;
      if (has('balance') && balance === undefined) complain('balance', NOT_AN_AMOUNT);
      if (SHORTENED.test(cell('transaction_id'))) complain('transaction_id', 'a spreadsheet has shortened the ID, so it cannot be compared');
      if (foreign(cell('currency'))) complain('currency', FOREIGN);
      if (!means || amount === undefined || time === undefined || fee === undefined) continue;
      const [kind, way] = MEANINGS[means];
      const sign = signed ? (amount < 0n ? -1 : 1) : way;
      if (sign === 0) complain('type', `no sign says whether this went into the account or out of it. If the type always goes one way, call it ${kind}_in or ${kind}_out`);
      else statement.push({
        line: row.line, time, transaction: cell('transaction_id'), type: cell('type'), kind, sign, balance,
        amount: amount < 0n ? -amount : amount, fee: fee < 0n ? -fee : fee,
      });
    }
    bad.into(problems, file);
  }

  let bank: Receipt[] | undefined;
  if (settings.bank) {
    const { file, columns } = settings.bank;
    const { rows, get } = open('bank', settings.bank, read(file), problems);
    const bad = new Unreadable();
    bank = rows.flatMap((row) => {
      const amount = parseAmount(get(row, 'amount'), decimals);
      const time = parseTime(get(row, 'date'));
      if (amount === undefined || amount <= 0n) bad.add(columns.amount!, 'not the amount of a receipt, such as 1250.50', row.line);
      if (time === undefined) bad.add(columns.date!, 'not a day such as 2026-11-05', row.line);
      if (foreign(get(row, 'currency'))) bad.add(columns.currency!, FOREIGN, row.line);
      return amount && time !== undefined ? [{ line: row.line, time, amount, reference: get(row, 'reference') }] : [];
    });
    bad.into(problems, file);
  }

  let cases: Case[] | undefined;
  if (settings.cases) {
    const { file, columns } = settings.cases;
    const { rows, get } = open('cases', settings.cases, read(file), problems);
    const bad = new Unreadable();
    cases = rows.map((row) => {
      const minutes = /^\d{1,5}$/.test(get(row, 'minutes')) ? Number(get(row, 'minutes')) : -1;
      if (minutes < 0) bad.add(columns.minutes!, 'not a whole number of minutes', row.line);
      return { line: row.line, transaction: get(row, 'transaction_id'), minutes };
    });
    bad.into(problems, file);
  }

  if (problems.length) throw new Refused(problems);
  return { settings, orders, elsewhere, statement, signed, bank, cases };
}

/** A word of the merchant's or the processor's own vocabulary. It is shown so that it can be put into the settings. */
const label = (value: string): string => /^[\p{L}\p{N} ()+\-_/.:]{1,60}$/u.test(value) && !/\d{6}/.test(value) ? JSON.stringify(value) : 'one of the values';

function parseSettings(text: string, problems: string[]): Settings | undefined {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch (err) {
    problems.push(`the settings are not JSON: ${(err as Error).message}`);
    return undefined;
  }
  const object = (value: unknown, where: string, known: string[]): Record<string, unknown> => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      problems.push(`${where} has to be an object`);
      return {};
    }
    const odd = Object.keys(value).filter((k) => !known.includes(k));
    if (odd.length) problems.push(`${where}: unknown ${odd.map((k) => JSON.stringify(k)).join(', ')}. Known are ${known.join(', ')}`);
    return value as Record<string, unknown>;
  };
  const string = (value: unknown, where: string): string => {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
    problems.push(`${where} is missing`);
    return '';
  };
  const words = <T extends string>(value: unknown, where: string, meanings: readonly T[]): Record<string, T> => {
    if (typeof value !== 'object' || value === null) {
      problems.push(`${where} is missing: say for each word of the file which of ${meanings.join(', ')} it is`);
      return {};
    }
    for (const [word, means] of Object.entries(value)) {
      if (!meanings.includes(means as T)) problems.push(`${where}: ${JSON.stringify(word)} has to be one of ${meanings.join(', ')}`);
    }
    return Object.assign(Object.create(null), value) as Record<string, T>;
  };
  const whole = (value: unknown, where: string, most: number): number => {
    if (Number.isInteger(value) && (value as number) >= 0 && (value as number) <= most) return value as number;
    problems.push(`${where} has to be a whole number from 0 to ${most}`);
    return 0;
  };

  const s = object(root, 'settings', ['merchant', 'provider', 'month', 'currency', 'decimals', 'orders', 'statement', 'bank', 'cases',
    'team_hour', 'settlement_days', 'hours_to_show']);
  const month = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(string(s.month, 'settings.month'));
  if (!month && s.month !== undefined) problems.push('settings.month has to be a month such as 2026-11');
  const from = Date.UTC(Number(month?.[1] ?? 1970), Number(month?.[2] ?? 1) - 1, 1);
  const to = Date.UTC(Number(month?.[1] ?? 1970), Number(month?.[2] ?? 1), 1);
  const decimals = s.decimals === undefined ? 2 : whole(s.decimals, 'settings.decimals', 8);
  const money = (value: unknown, where: string): bigint | undefined => {
    if (value === undefined) return undefined;
    const n = typeof value === 'string' ? parseAmount(value, decimals) : undefined;
    if (n === undefined) problems.push(`${where} has to be an amount in quotation marks, such as "1250.50"`);
    return n;
  };
  const source = (value: unknown, name: keyof typeof COLUMNS, more: string[]): Source & { own: Record<string, unknown> } => {
    const where = `settings.${name}`;
    const own = object(value, where, ['file', 'from', 'to', 'columns', ...more]);
    const day = (v: unknown, w: string, otherwise: number): number => {
      if (v === undefined) return otherwise;
      const t = typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v) ? parseTime(v) : undefined;
      if (t === undefined) problems.push(`${w} has to be a day such as 2026-11-05`);
      return t ?? otherwise;
    };
    const known = Object.fromEntries(Object.entries(COLUMNS[name]).map(([column, usual]) => [column, usual.replace('?', '')]));
    const given = own.columns === undefined ? {} : object(own.columns, `${where}.columns`, Object.keys(known));
    for (const [column, called] of Object.entries(given)) known[column] = string(called, `${where}.columns.${column}`);
    return { file: string(own.file, `${where}.file`), from: day(own.from, `${where}.from`, from), to: day(own.to, `${where}.to`, to - DAY) + DAY, columns: known, own };
  };

  const orders = source(s.orders, 'orders', ['kinds', 'statuses', 'provider']);
  const statement = source(s.statement, 'statement', ['format', 'types', 'opening', 'closing']);
  const bank = s.bank === undefined ? undefined : source(s.bank, 'bank', []);
  const cases = s.cases === undefined ? undefined : source(s.cases, 'cases', []);
  const { format } = statement.own;
  if (format !== undefined && format !== 'pawapay') problems.push('settings.statement.format: only "pawapay" is known. For another file, name its columns and types');
  if (format === 'pawapay') Object.assign(statement.columns, PAWAPAY.columns, statement.own.columns);
  const types = words(format === 'pawapay' ? { ...PAWAPAY.types, ...statement.own.types as object } : statement.own.types,
    'settings.statement.types', Object.keys(MEANINGS) as Meaning[]);
  for (const [name, f] of [['orders', orders], ['statement', statement]] as const) {
    if (month && (f.from > from || f.to < to)) problems.push(`settings.${name}: the file has to cover the whole month`);
  }
  const settings: Settings = {
    merchant: string(s.merchant, 'settings.merchant'), provider: string(s.provider, 'settings.provider'), from, to,
    currency: string(s.currency, 'settings.currency'), decimals,
    orders: {
      ...orders, kinds: words(orders.own.kinds ?? { payout: 'payout', refund: 'refund', collection: 'collection' }, 'settings.orders.kinds', ['payout', 'refund', 'collection']),
      statuses: words(orders.own.statuses ?? { paid: 'paid', failed: 'failed', open: 'open' }, 'settings.orders.statuses', ['paid', 'failed', 'open']),
      ...(orders.own.provider === undefined ? {} : { provider: string(orders.own.provider, 'settings.orders.provider') }),
    },
    statement: {
      ...statement, types, opening: money(statement.own.opening, 'settings.statement.opening'), closing: money(statement.own.closing, 'settings.statement.closing'),
    },
    bank, cases,
    teamHour: money(s.team_hour, 'settings.team_hour'),
    settlementDays: s.settlement_days === undefined ? undefined : whole(s.settlement_days, 'settings.settlement_days', 60),
    hoursToShow: s.hours_to_show === undefined ? 24 : whole(s.hours_to_show, 'settings.hours_to_show', 24 * 31),
  };
  return problems.length ? undefined : settings;
}
