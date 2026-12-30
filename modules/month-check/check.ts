// One month compared: what the merchant's own system says about every payment, and what the processor's account shows of it.
//
// Two rules hold everywhere (VolumeRail Master Foundation v1.2.0, "Paid merchant experiment"): an unknown payment is never called
// failed, and a source that is missing or not whole counts as unknown, never as a success. So a finding is proved only if a missing
// line about this payment would show (statement.ts), and otherwise it says why it is not. Nothing here is a guess.

import { CLOCKS, DAY, HOUR, Refused, sameId, USUAL, type Case, type Files, type Order, type OrderKind, type Receipt, type Said, type Settings, type StatementLine } from './files.ts';
import { effect, follow, type Account, type Doubt } from './statement.ts';

export type Code =
  | 'AGREED'
  // money that went out
  | 'PAID_TWICE' | 'FAILED_BUT_LEFT' | 'PAID_NOT_THERE' | 'PAID_CAME_BACK' | 'OPEN_LEFT' | 'OPEN_CAME_BACK' | 'OPEN_NEVER_LEFT'
  // money that came in
  | 'CREDITED_NO_MONEY' | 'ARRIVED_UNNOTICED' | 'TAKEN_BACK' | 'RECEIVED_TWICE' | 'OPEN_NOTHING_CAME'
  // either
  | 'OTHER_AMOUNT';

/** What the account shows of a payment: nothing, its amount once, all of it back again, its amount more than once, or something else. */
type Shown = 'nothing' | 'once' | 'back' | 'more' | 'other';

const OUT: Record<Said, Record<Shown, Code>> = {
  paid: { nothing: 'PAID_NOT_THERE', once: 'AGREED', back: 'PAID_CAME_BACK', more: 'PAID_TWICE', other: 'OTHER_AMOUNT' },
  failed: { nothing: 'AGREED', once: 'FAILED_BUT_LEFT', back: 'AGREED', more: 'FAILED_BUT_LEFT', other: 'FAILED_BUT_LEFT' },
  open: { nothing: 'OPEN_NEVER_LEFT', once: 'OPEN_LEFT', back: 'OPEN_CAME_BACK', more: 'PAID_TWICE', other: 'OTHER_AMOUNT' },
};
const IN: Record<Said, Record<Shown, Code>> = {
  paid: { nothing: 'CREDITED_NO_MONEY', once: 'AGREED', back: 'TAKEN_BACK', more: 'RECEIVED_TWICE', other: 'OTHER_AMOUNT' },
  failed: { nothing: 'AGREED', once: 'ARRIVED_UNNOTICED', back: 'AGREED', more: 'ARRIVED_UNNOTICED', other: 'ARRIVED_UNNOTICED' },
  open: { nothing: 'OPEN_NOTHING_CAME', once: 'ARRIVED_UNNOTICED', back: 'OPEN_NOTHING_CAME', more: 'ARRIVED_UNNOTICED', other: 'ARRIVED_UNNOTICED' },
};

export interface Item {
  code: Code;
  /** why the files cannot prove it; nothing if they do */
  doubt?: Doubt;
  order: Order;
  lines: StatementLine[];
  /** what left the account for good, or arrived on it for good */
  net: bigint;
  /** the money that hangs on it */
  amount: bigint;
  /** the other payments for the same order, when more than one of them left the account */
  others: string[];
}

/** Where a payment stands. What is not proved stands apart, whatever it looks like. */
export type Standing = 'agreed' | 'contradicted' | 'open' | 'unproved';
export const standing = (i: Item): Standing =>
  i.doubt ? 'unproved' : i.code === 'AGREED' ? 'agreed' : i.code.startsWith('OPEN_') ? 'open' : 'contradicted';

export interface Settlement {
  line: StatementLine;
  receipts: Receipt[];
  received: bigint;
  /** early: the bank's file ends before it had to arrive. unknown: there is no file of the bank. */
  outcome: 'received' | 'late' | 'differs' | 'missing' | 'returned' | 'early' | 'unknown';
  /** days from the settlement to its last receipt, or to the end of the bank's file */
  days: number;
}

export interface Report {
  settings: Settings;
  account: Account;
  /** whether the amounts of the statement have signs */
  signed: boolean;
  /** the statement speaks until here, so ages are counted to it */
  asOf: number;
  /** every payment that was ordered in the month */
  items: Item[];
  elsewhere: number;
  /** movements of the month for which the merchant has no order, and those that an order from before the file could explain */
  unexplained: StatementLine[];
  older: StatementLine[];
  /** the processor's own corrections */
  corrections: StatementLine[];
  settlements: Settlement[];
  /** money at the bank that no settlement explains */
  strays: Receipt[];
  fees: { type: string; count: number; sum: bigint }[];
  cases?: { count: number; minutes: number; answered: { count: number; minutes: number } };
  /** how long the merchant's own system waited for the end of a payout, in milliseconds */
  waits?: { count: number; half: number; most: number; longest: number };
}

const BASE: Partial<Record<StatementLine['kind'], OrderKind>> = {
  payout: 'payout', payout_return: 'payout', refund: 'refund', refund_return: 'refund', collection: 'collection', collection_return: 'collection',
};
const total = <T>(all: readonly T[], of: (x: T) => bigint): bigint => all.reduce((sum, x) => sum + of(x), 0n);
const distance = (a: bigint, b: bigint): bigint => (a > b ? a - b : b - a);

function judge(order: Order, lines: StatementLine[], doubt: Doubt | undefined): Item {
  // By the direction and not by the name: a correction by the provider that names this payment is a part of it too.
  const went = lines.filter((l) => l.sign === USUAL[order.kind]);
  const back = lines.filter((l) => l.sign === -USUAL[order.kind]);
  const net = total(went, (l) => l.amount) - total(back, (l) => l.amount);
  const shown: Shown = lines.length === 0 ? 'nothing' : net === 0n || went.length === 0 ? 'back' : net === order.amount ? 'once'
    : net > order.amount && net % order.amount === 0n && went.length > 1 ? 'more' : 'other';
  // If more came back than went, no money of this payment left or arrived, whatever the merchant's system says of it.
  const code = net < 0n && went.length > 0 ? 'OTHER_AMOUNT' : (order.kind === 'collection' ? IN : OUT)[order.said][shown];
  const amount = code === 'AGREED' || code === 'OPEN_NOTHING_CAME' ? 0n
    : code === 'ARRIVED_UNNOTICED' ? net : order.said === 'failed' ? distance(net, 0n)
      : shown === 'more' || shown === 'other' ? distance(net, order.amount) : order.amount;
  return { code, doubt: doubt ?? (back.length > 0 && went.length === 0 ? 'half' : undefined), order, lines, net, amount, others: [] };
}

/**
 * A movement that names no order could belong to a payment of the same amount: a payout to one that seems never to have left, as long as
 * it came soon enough after the order, and a return, whenever it came, to one that seems to have left for good. A correction by the
 * provider could be about any kind of payment. So these payments are not proved.
 */
function suspect(items: Item[], strangers: StatementLine[], soon: number): void {
  const times = new Map<string, number[]>();
  const key = (kind: OrderKind, sign: number, amount: bigint): string => `${kind} ${sign} ${amount}`;
  for (const l of strangers) {
    for (const kind of BASE[l.kind] ? [BASE[l.kind]!] : ['payout', 'refund', 'collection'] as const) {
      const k = key(kind, l.sign, l.amount);
      times.set(k, [...times.get(k) ?? [], l.time]);
    }
  }
  for (const i of items) {
    const { kind, amount, created, finished = created } = i.order;
    const between = (k: string, until: number): boolean => times.get(k)?.some((t) => t >= created - CLOCKS && t <= until) ?? false;
    if (i.lines.length === 0 ? between(key(kind, USUAL[kind], amount), Math.max(created, finished) + soon)
      : i.net > 0n && i.lines.some((l) => between(key(kind, -USUAL[kind], l.amount), Infinity))) i.doubt ??= 'stranger';
  }
}

/**
 * One order may have several payments, because a payout that seemed to have failed was made again. If more left the account than the
 * order asks for, the surplus is named once: on the payments that the merchant thinks have failed or are open, else on the later ones.
 */
function paidMoreThanOnce(items: Item[]): void {
  const orders = new Map<string, Item[]>();
  for (const i of items) if (i.order.kind === 'payout' && i.net > 0n) orders.set(i.order.order, [...orders.get(i.order.order) ?? [], i]);
  const rank: Record<Said, number> = { failed: 0, open: 1, paid: 2 };
  for (const paid of orders.values()) {
    const due = paid.reduce((most, i) => { const d = i.order.debt ?? i.order.amount; return d > most ? d : most; }, 0n);
    let surplus = total(paid, (i) => i.net) - due;
    const doubt = paid.find((i) => i.doubt)?.doubt;
    for (const i of paid.toSorted((a, b) => rank[a.order.said] - rank[b.order.said] || b.order.created - a.order.created).slice(0, -1)) {
      if (surplus <= 0n) break;
      Object.assign(i, { code: 'PAID_TWICE', doubt, amount: i.net < surplus ? i.net : surplus, others: paid.filter((o) => o !== i).map((o) => o.order.transaction) });
      surplus -= i.net;
    }
  }
}

const day = (t: number): number => Math.floor(t / DAY);

/** The words of a text, without its punctuation. The settlement 1001 is not the one that a bank calls 10010. */
const words = (text: string): string => ` ${sameId(text).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
/** Whether a reference names a settlement. An ID with fewer than four letters and digits could stand there by chance. */
const names = (reference: string, id: string): boolean => words(id).replaceAll(' ', '').length >= 4 && words(reference).includes(words(id));

/**
 * What became of each settlement. A receipt that names one in its reference belongs to it, and so does a return with its ID. The others
 * are taken by their amount, from the last one back: each belongs to the latest settlement before it that nothing explains yet. So as
 * many as possible are explained, and if one of several with the same amount is missing, it is the one after which nothing came.
 */
function atTheBank(sent: StatementLine[], returned: StatementLine[], files: Files): { settlements: Settlement[]; strays: Receipt[] } {
  const { bank, settings } = files;
  const open = new Set(sent);
  const back = new Set<StatementLine>();
  const receipts = new Map<StatementLine, Receipt[]>(sent.map((s) => [s, []]));
  const arrives = (s: StatementLine, r: Receipt): void => { open.delete(s); receipts.get(s)!.push(r); };
  const returns = (s: StatementLine): void => { open.delete(s); back.add(s); };

  const unnamed: { time: number; amount: bigint; receipt?: Receipt }[] = [];
  for (const r of bank ?? []) {
    // Of 1001 and 1001-2 a reference with 1001-2 means the second.
    const s = sent.filter((x) => names(r.reference, x.transaction)).toSorted((a, b) => b.transaction.length - a.transaction.length)[0];
    if (s) arrives(s, r);
    else unnamed.push({ time: r.time, amount: r.amount, receipt: r });
  }
  for (const b of returned) {
    const s = sent.find((x) => x.transaction !== '' && sameId(x.transaction) === sameId(b.transaction));
    if (s) returns(s);
    else unnamed.push({ time: b.time, amount: b.amount });
  }
  const strays: Receipt[] = [];
  for (const { time, amount, receipt } of unnamed.sort((a, b) => b.time - a.time)) {
    // The bank tells the day and not the hour.
    const s = [...open].findLast((x) => x.amount === amount && (receipt ? day(x.time) <= day(time) : x.time <= time) && day(time) <= day(x.time) + 31);
    if (s && receipt) arrives(s, receipt);
    else if (s) returns(s);
    else if (receipt) strays.unshift(receipt);
  }

  const due = settings.settlementDays;
  const settlements = sent.map((line): Settlement => {
    const got = receipts.get(line)!;
    const received = total(got, (r) => r.amount);
    // To the last receipt of it, or for as long as the bank's file could have shown one.
    const until = got.length > 0 ? Math.max(...got.map((r) => day(r.time))) : settings.bank ? day(settings.bank.to - 1) : day(line.time);
    const days = until - day(line.time);
    const outcome = back.has(line) ? 'returned' : !bank ? 'unknown' : got.length === 0 ? (days <= (due ?? 3) ? 'early' : 'missing')
      : received !== line.amount ? 'differs' : due !== undefined && days > due ? 'late' : 'received';
    return { line, receipts: got, received, outcome, days };
  });
  return { settlements, strays: strays.filter((r) => r.time >= settings.from && r.time < settings.to) };
}

export function checkMonth(files: Files): Report {
  const { settings, orders, statement, cases } = files;
  const account = follow(statement, settings.statement, settings.hoursToShow);
  if (account.gaps.length > 5 && account.gaps.length * 10 > account.lines.length) {
    throw new Refused([`${settings.statement.file}: in ${account.gaps.length} of ${account.lines.length} lines the balance does not follow from the amount. `
      + 'So many cannot be missing lines: a column or a type must mean something else than the settings say']);
  }

  // Every movement that is about a payment goes to the order that it names, or to the strangers.
  const shown = new Map(orders.map((o): [string, { kind: OrderKind; lines: StatementLine[] }] => [sameId(o.transaction), { kind: o.kind, lines: [] }]));
  const strangers: StatementLine[] = [];
  for (const l of account.lines) {
    if (!BASE[l.kind] && l.kind !== 'other') continue;
    const order = shown.get(sameId(l.transaction));
    if (order && (l.kind === 'other' || BASE[l.kind] === order.kind)) order.lines.push(l);
    else strangers.push(l);
  }
  const kinds = new Set(account.lines.map((l) => BASE[l.kind]));
  const all = orders.map((o) => judge(o, shown.get(sameId(o.transaction))!.lines, kinds.has(o.kind) ? account.doubt(o.created, o.finished) : 'account'));
  suspect(all, strangers, settings.hoursToShow * HOUR);
  paidMoreThanOnce(all);
  const inMonth = (t: number): boolean => t >= settings.from && t < settings.to;
  const items = all.filter((i) => inMonth(i.order.created));

  const month = account.lines.filter((l) => inMonth(l.time));

  // Files that do not belong together would make every payment look lost. That is a mistake in the files, not a finding.
  const asked = new Date(settings.from).toISOString().slice(0, 7);
  const empty = [
    ...(items.length > 0 ? [] : [`${settings.orders.file}: it has no order of ${asked}${files.elsewhere > 0 ? `, but ${files.elsewhere} of another provider, account or currency` : ''}`]),
    ...(month.length > 0 ? [] : [`${settings.statement.file}: it has no line of ${asked}`]),
  ];
  if (empty.length) throw new Refused(empty);
  for (const [kind, name] of [['payout', 'payouts'], ['refund', 'refunds'], ['collection', 'deposits']] as const) {
    const paid = items.filter((i) => i.order.kind === kind && i.order.said === 'paid');
    const there = paid.filter((i) => i.lines.length > 0);
    if (paid.length >= 10 && there.length * 2 < paid.length) {
      throw new Refused([`only ${there.length} of ${paid.length} paid ${name} are on the statement under their transaction ID. The two files use different IDs, `
        + 'or belong to different accounts or months. A provider may keep payouts and deposits on two accounts. Compare one payment by hand']);
    }
    const odd = there.filter((i) => i.code === 'OTHER_AMOUNT');
    if (there.length >= 10 && odd.length * 2 > there.length) {
      throw new Refused([`${odd.length} of ${there.length} ${name} have another amount on the statement than in the orders. `
        + 'One of the two files must count something else, such as the fee']);
    }
  }
  const found = items.filter((i) => i.order.said === 'paid' && i.lines.length > 0);
  const before = found.filter((i) => i.lines.every((l) => l.time < i.order.created - CLOCKS));
  if (found.length >= 10 && before.length * 2 > found.length) {
    throw new Refused([`${before.length} of ${found.length} payments are on the statement before they were ordered. One of the two files is not in UTC`]);
  }
  const again = items.filter((i) => i.others.length > 0);
  if (again.length >= 10 && again.length * 10 > found.length) {
    throw new Refused([`${again.length} of ${found.length} payments share their order with another one that was paid. An order_id has to name one debt, `
      + 'not a player or a day. If orders are paid in parts, give the column order_amount as well']);
  }

  const orphans = strangers.filter((l) => inMonth(l.time) && BASE[l.kind]);
  const early = (l: StatementLine): boolean => l.time < settings.orders.from + settings.hoursToShow * HOUR;
  const unexplained = orphans.filter((l) => !early(l));
  for (const [kind, name] of [['payout', 'payouts'], ['collection', 'deposits']] as const) {
    const [some, nobody] = [month, unexplained].map((lines) => lines.filter((l) => l.kind === kind).length) as [number, number];
    if (nobody >= 10 && nobody * 2 > some) {
      throw new Refused([`${settings.orders.file}: ${nobody} of ${some} ${name} on the statement have no order in it. `
        + 'A part of the month, one of your systems or a whole kind of payments must be missing from the file']);
    }
  }

  // Also those of the days after the month: what arrives for them belongs to none of this month.
  const { settlements, strays } = atTheBank(account.lines.filter((l) => l.kind === 'settlement'), account.lines.filter((l) => l.kind === 'settlement_return'), files);
  const due = settlements.filter((s) => s.receipts.length > 0 || s.outcome === 'missing');
  if (files.bank?.length && due.length >= 3 && due.every((s) => s.outcome === 'missing')) {
    throw new Refused([`${settings.bank!.file}: none of the ${due.length} settlements that should have arrived is there, by its ID or by its amount. `
      + 'It must be from another account, or count something else, such as the amount less a fee']);
  }

  const fees = new Map<string, { type: string; count: number; sum: bigint }>();
  const charge = (type: string, sum: bigint): void => {
    const f = fees.get(type) ?? { type, count: 0, sum: 0n };
    fees.set(type, { type, count: f.count + 1, sum: f.sum + sum });
  };
  for (const l of month) {
    if (l.kind === 'fee' || l.kind === 'fee_return') charge(l.type, -effect({ ...l, fee: 0n }));
    if (l.fee > 0n) charge(`${l.type}: fee in the same line`, l.fee);
  }

  const byId = new Map(all.map((i) => [sameId(i.order.transaction), i]));
  const minutes = (some: Case[]): number => some.reduce((sum, c) => sum + c.minutes, 0);
  // A payment that came up twice took more time, and is still one payment.
  const payments = (some: Case[]): number => new Set(some.map((c) => (c.transaction === '' ? c.line : sameId(c.transaction)))).size;
  // Money that has left without a final answer is not an answer.
  const answered = cases?.filter((c) => { const i = byId.get(sameId(c.transaction)); return i !== undefined && !i.doubt && i.code !== 'OPEN_LEFT'; });

  const waits = items.filter((i) => i.order.kind === 'payout' && i.order.finished !== undefined)
    .map((i) => i.order.finished! - i.order.created).filter((w) => w >= 0).sort((a, b) => a - b);
  const rank = (share: number): number => waits[Math.ceil(share * waits.length) - 1]!;

  return {
    settings, account, signed: files.signed, asOf: account.to, items, elsewhere: files.elsewhere,
    unexplained, older: orphans.filter(early),
    corrections: month.filter((l) => l.kind === 'other'),
    settlements: settlements.filter((s) => inMonth(s.line.time)), strays,
    fees: [...fees.values()].sort((a, b) => (a.sum < b.sum ? 1 : -1)),
    cases: cases && { count: payments(cases), minutes: minutes(cases), answered: { count: payments(answered!), minutes: minutes(answered!) } },
    waits: waits.length ? { count: waits.length, half: rank(0.5), most: rank(0.95), longest: waits.at(-1)! } : undefined,
  };
}
