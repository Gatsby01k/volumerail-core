// An invented month of an invented merchant, with the truth about it. Every payment first gets a fate; the merchant's records, the
// statement, the bank's receipts and the team's cases are then written from it. So a test knows what the check has to find, and
// nobody's data is needed to show a report. The same seed gives the same month.

import { writeCsv } from '../../modules/month-check/csv.ts';
import type { Code } from '../../modules/month-check/check.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 10, 1); // November 2026
const END = Date.UTC(2026, 11, 1);

export interface Shape {
  payouts?: number;
  deposits?: number;
  /** how many of each kind of trouble */
  troubles?: number;
  /** a minus before what goes out; without it only the type says which way a line went */
  signed?: boolean;
}

export interface Line {
  time: number;
  id: string;
  type: string;
  /** what it does to the balance, in minor units */
  effect: number;
  balance: number;
}

export interface Month {
  settings: Record<string, unknown> & { statement: Record<string, unknown> };
  files: Record<string, string>;
  /** the account as it really was; `statement` writes any part of it as the processor's export */
  lines: Line[];
  statement: (lines: readonly Line[], options?: { signed?: boolean; balances?: boolean }) => string;
  truth: {
    codes: Map<string, Code>;
    /** what left or arrived for good, by transaction */
    net: Map<string, number>;
    unexplained: string[];
    corrections: number;
    settlements: Record<string, string>;
    strays: number;
  };
}

/** mulberry32: small, and the same everywhere. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

const money = (n: number): string => (n / 100).toFixed(2);
const stamp = (t: number): string => new Date(t).toISOString().slice(0, 19).replace('T', ' ');
const date = (t: number): string => new Date(t).toISOString().slice(0, 10);

type Fate = Code | 'FAILED' | 'RETURNED';
const OUT: Fate[] = ['PAID_TWICE', 'FAILED_BUT_LEFT', 'PAID_NOT_THERE', 'PAID_CAME_BACK', 'OPEN_LEFT', 'OPEN_CAME_BACK', 'OPEN_NEVER_LEFT', 'OTHER_AMOUNT'];
const IN: Fate[] = ['CREDITED_NO_MONEY', 'ARRIVED_UNNOTICED', 'TAKEN_BACK', 'RECEIVED_TWICE', 'OPEN_NOTHING_CAME', 'OTHER_AMOUNT'];

export function inventMonth(seed: number, shape: Shape = {}): Month {
  const { payouts = 120, deposits = 160, troubles = 2, signed = false } = shape;
  const next = random(seed);
  const pick = <T>(all: readonly T[]): T => all[Math.floor(next() * all.length)]!;
  const between = (least: number, most: number): number => least + Math.floor(next() * (most - least + 1));
  const ids = new Set<string>();
  const newId = (): string => {
    for (;;) {
      const id = Math.floor(next() * 2 ** 32).toString(16).padStart(8, '0');
      if (!ids.has(id) && !/^\d+$|^\d+e\d+$/.test(id)) return ids.add(id) && id;
    }
  };
  /** more on Saturdays and Sundays, and in the evening */
  const moment = (): number => {
    for (;;) {
      const t = START + Math.floor(next() * ((END - START) / 1000)) * 1000;
      const at = new Date(t);
      const weight = (at.getUTCDay() % 6 === 0 ? 1 : 0.55) * (at.getUTCHours() >= 16 ? 1 : at.getUTCHours() >= 8 ? 0.6 : 0.15);
      if (next() < weight) return t;
    }
  };

  const orders: string[][] = [];
  const cases: string[][] = [];
  const moves: { time: number; id: string; type: string; effect: number }[] = [];
  const codes = new Map<string, Code>();
  const net = new Map<string, number>();
  const unexplained: string[] = [];
  const move = (time: number, id: string, type: string, effect: number): void => void moves.push({ time, id, type, effect });
  const order = (no: string, id: string, kind: string, amount: number, created: number, waited: number | undefined, status: string): void => {
    orders.push([no, id, kind, money(amount), stamp(created), status, waited === undefined ? '' : stamp(created + waited)]);
  };
  const investigate = (id: string, chance: number, least: number, most: number): void => {
    if (next() < chance) cases.push([id, String(between(least, most))]);
  };
  const fee = (time: number, id: string, of: 'Payout' | 'Deposit', amount: number, provider: number, network: number): void => {
    move(time, id, `${of} pass through fees`, -Math.round(amount * network));
    move(time, id, `${of} PawaPay fees`, -Math.round(amount * provider));
  };

  /** Everything about one payment happens within twenty hours of its order. */
  const payout = (no: string, fate: Fate, at = moment(), amount = between(4, 80) * 500, kind: 'payout' | 'refund' = 'payout'): void => {
    const id = newId();
    const [out, back] = kind === 'payout' ? ['Payout', 'Failed payout refund'] : ['Refund', 'Failed refund reversal'];
    const soon = at + between(1, 90) * 1000;
    const later = soon + between(10, 1100) * MINUTE;
    const left = (time: number, sum = amount): void => {
      move(time, id, out!, -sum);
      if (kind === 'payout') fee(time + between(1, 40) * 1000, id, 'Payout', sum, 0.004, 0.006);
      net.set(id, (net.get(id) ?? 0) - sum);
    };
    const wait = between(20, 400) * 1000;
    net.set(id, 0);
    codes.set(id, fate === 'FAILED' || fate === 'RETURNED' ? 'AGREED' : fate as Code);
    switch (fate) {
      case 'AGREED':
        left(soon);
        if (next() < 0.05) move(soon + HOUR, id, 'Adjustment - Excise tax', -between(5, 60)); // a cost, and no part of the payment
        order(no, id, kind, amount, at, wait, 'paid');
        investigate(id, 0.02, 4, 15);
        break;
      case 'FAILED': order(no, id, kind, amount, at, wait, 'failed'); break;
      case 'RETURNED': case 'PAID_CAME_BACK': case 'OPEN_CAME_BACK':
        move(soon, id, out!, -amount);
        move(later, id, back!, amount);
        order(no, id, kind, amount, at, fate === 'OPEN_CAME_BACK' ? undefined : wait, fate === 'RETURNED' ? 'failed' : fate === 'PAID_CAME_BACK' ? 'paid' : 'open');
        if (fate !== 'RETURNED') investigate(id, 0.7, 15, 50);
        break;
      case 'PAID_TWICE': {
        if (next() < 0.35) { // the same request was carried out twice
          left(soon);
          left(later);
          order(no, id, 'payout', amount, at, wait, 'paid');
        } else { // the first attempt was taken for failed, and the payout was made again
          left(soon);
          order(no, id, 'payout', amount, at, wait, 'failed');
          payout(no, 'AGREED', at + wait + between(1, 30) * MINUTE, amount);
        }
        investigate(id, 0.9, 25, 80);
        break;
      }
      case 'FAILED_BUT_LEFT': left(soon); order(no, id, 'payout', amount, at, wait, 'failed'); investigate(id, 0.6, 15, 60); break;
      case 'PAID_NOT_THERE': order(no, id, 'payout', amount, at, wait, 'paid'); investigate(id, 0.7, 20, 60); break;
      case 'OPEN_LEFT': left(soon); order(no, id, 'payout', amount, at, undefined, 'open'); investigate(id, 0.9, 20, 70); break;
      case 'OPEN_NEVER_LEFT': order(no, id, 'payout', amount, at, undefined, 'open'); investigate(id, 0.6, 10, 40); break;
      default: left(soon, amount - 500); order(no, id, 'payout', amount, at, wait, 'paid'); investigate(id, 0.8, 15, 40);
    }
  };

  const deposit = (no: string, fate: Fate): void => {
    const id = newId();
    const at = moment();
    const amount = between(1, 60) * 500;
    const soon = at + between(10, 120) * 1000;
    const came = (time: number, sum = amount): void => {
      move(time, id, 'Deposit', sum);
      fee(time, id, 'Deposit', sum, 0.008, 0.012);
      net.set(id, (net.get(id) ?? 0) + sum);
    };
    net.set(id, 0);
    codes.set(id, fate === 'FAILED' ? 'AGREED' : fate as Code);
    const say = (status: string): void => order(no, id, 'collection', amount, at, status === 'open' ? undefined : between(10, 200) * 1000, status);
    switch (fate) {
      case 'AGREED': came(soon); say('paid'); break;
      case 'FAILED': say('failed'); break;
      case 'CREDITED_NO_MONEY': say('paid'); investigate(id, 0.7, 10, 40); break;
      case 'ARRIVED_UNNOTICED': came(soon + between(5, 600) * MINUTE); say(pick(['failed', 'open'])); investigate(id, 0.9, 10, 45); break;
      case 'TAKEN_BACK':
        came(soon);
        move(soon + between(30, 900) * MINUTE, id, 'Adjustment - Collections not credited', -amount);
        net.set(id, 0);
        say('paid');
        investigate(id, 0.7, 15, 40);
        break;
      case 'RECEIVED_TWICE': came(soon); came(soon + between(1, 30) * MINUTE); say('paid'); investigate(id, 0.5, 10, 30); break;
      case 'OPEN_NOTHING_CAME': say('open'); break;
      default: came(soon, amount + 500); say('paid'); investigate(id, 0.8, 10, 30);
    }
  };

  let no = 10_000;
  const troubled = (fates: Fate[], all: number): Fate[] => fates.flatMap((f) => Array<Fate>(Math.min(troubles, all)).fill(f));
  const out = troubled(OUT, payouts);
  for (let i = 0; i < payouts; i++) payout(`W-${no++}`, out[i] ?? (next() < 0.05 ? 'RETURNED' : next() < 0.03 ? 'FAILED' : 'AGREED'));
  for (let i = 0; i < troubles * 2; i++) payout(`R-${no++}`, i % 2 ? 'PAID_CAME_BACK' : 'AGREED', undefined, between(1, 40) * 500, 'refund');
  const into = troubled(IN, deposits);
  for (let i = 0; i < deposits; i++) deposit(`D-${no++}`, into[i] ?? (next() < 0.12 ? 'FAILED' : 'AGREED'));

  // What nobody ordered. An order from before the file could explain what happens on the first day, so these come later.
  for (let i = 0; i < troubles; i++) {
    const [a, b, t] = [newId(), newId(), START + 2 * DAY + Math.floor(next() * 25 * DAY / 1000) * 1000];
    move(t, a, 'Payout', -between(10, 300) * 500);
    move(t + 3 * HOUR, b, 'Deposit', between(4, 40) * 500);
    unexplained.push(a, b);
  }
  move(START + 11 * DAY + 9 * HOUR, '', 'Adjustment - Other', -between(500, 4000));
  move(START + 19 * DAY + 10 * HOUR, '', 'Adjustment - Payout reversal by MMO', between(20, 200) * 500);

  // The account: money is added when it runs low, and what is left over goes to the bank every Monday.
  const opening = 2_500_000;
  const lines: Line[] = [];
  let balance = opening;
  const book = (time: number, id: string, type: string, effect: number): void => {
    balance += effect;
    lines.push({ time, id, type, effect, balance });
  };
  const sent: { id: string; time: number; amount: number }[] = [];
  let monday = START + DAY + 9 * HOUR; // 2 November 2026 is a Monday
  // At the same moment nothing says which line came first, but an export is written once: as it was made here.
  for (const m of moves.map((m, i) => ({ ...m, i })).sort((a, b) => a.time - b.time || a.i - b.i)) {
    for (; monday <= m.time; monday += 7 * DAY) {
      const amount = Math.floor((balance - 1_500_000) / 100_000) * 100_000;
      if (amount <= 0) continue;
      const id = newId();
      book(monday, id, 'Withdrawal', -amount);
      sent.push({ id, time: monday, amount });
    }
    if (balance + m.effect < 200_000) book(m.time, newId(), 'Top up', 2_000_000);
    book(m.time, m.id, m.type, m.effect);
  }

  // The bank: the first settlement comes in time, the next ones do not all.
  const receipts: string[][] = [];
  const settlements: Record<string, string> = {};
  sent.forEach(({ id, time, amount }, i) => {
    const outcome = ['received', 'late', 'differs', 'missing'][i] ?? 'received';
    settlements[id] = outcome;
    if (outcome !== 'missing') {
      receipts.push([date(time + (outcome === 'late' ? 6 : 1) * DAY), money(outcome === 'differs' ? amount - 12_500 : amount),
        outcome === 'differs' ? `SETTLEMENT ${id.toUpperCase()}` : 'SETTLEMENT']);
    }
  });
  receipts.push([date(START + 17 * DAY), '777.77', 'TRANSFER']);

  const statement: Month['statement'] = (some, { signed: minus = signed, balances = true } = {}) => writeCsv([
    ['Creation date', 'MSISDN', 'Transaction ID', 'Amount', 'MNO', 'Type', ...(balances ? ['Balance'] : []), 'Reason', 'Metadata'],
    ...some.map((l) => [stamp(l.time), '', l.id, money(minus ? l.effect : Math.abs(l.effect)), '', l.type, ...(balances ? [money(l.balance)] : []), '', '']),
  ]);
  const byTime = (a: string[], b: string[]): number => (a[4]! < b[4]! ? -1 : a[4]! > b[4]! ? 1 : 0);
  return {
    settings: {
      merchant: 'Example Bet (invented data)', provider: 'Example Processor', month: '2026-11', currency: 'GHS',
      orders: { file: 'orders.csv' },
      statement: { file: 'statement.csv', format: 'pawapay', to: '2026-12-02', opening: money(opening), closing: money(balance) },
      bank: { file: 'bank.csv', to: '2026-12-05' },
      cases: { file: 'cases.csv' },
      team_hour: '45.00', settlement_days: 2,
    },
    files: {
      'orders.csv': writeCsv([['order_id', 'transaction_id', 'kind', 'amount', 'created_at', 'status', 'finished_at'], ...orders.sort(byTime)]),
      'statement.csv': statement(lines),
      'bank.csv': writeCsv([['date', 'amount', 'reference'], ...receipts.sort((a, b) => (a[0]! < b[0]! ? -1 : 1))]),
      'cases.csv': writeCsv([['transaction_id', 'minutes'], ...cases]),
    },
    lines, statement,
    truth: { codes, net, unexplained, corrections: lines.filter((l) => /^Adjustment - (?!Excise tax)/.test(l.type) && l.time < END).length, settlements, strays: 1 },
  };
}
