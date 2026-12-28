// The processor's account, followed from balance to balance. Every line has to begin where the one before it ended. Where it does
// not, lines are missing, and the difference is the money that they moved. So a statement with balances can prove that a payment
// is NOT on the account, which a list of movements never can. Two missing lines that cancel each other and stood next to each
// other leave no trace, and change no sum either.

import { CLOCKS, HOUR, USUAL, type MovementKind, type Settings, type StatementLine } from './files.ts';

export interface Gap {
  /** the lines of the file on both sides; none at the beginning or the end of the file */
  after?: number;
  before?: number;
  from: number;
  to: number;
  /** what the missing lines moved, taken together */
  missing: bigint;
}

/** Why the statement cannot prove what became of a payment. */
export type Doubt =
  | 'account' // it shows no payment of this kind at all, so they may be on another account
  | 'balances' // it has no balances, so a missing line would not show
  | 'early' // the payment was ordered before the statement begins
  | 'gap' // lines are missing after it
  | 'late' // the statement ends too soon after it
  | 'half' // money came back, but the statement does not show that it left
  | 'stranger'; // a movement that names no order has the same amount, and could belong to it

export interface Account {
  /** the lines in the order of the account, each with its direction, without the repeated ones */
  lines: StatementLine[];
  /** lines of the file that stand in it already, word for word */
  repeated: number[];
  gaps: Gap[];
  /** the first and the last balance; none if the file has no balances */
  opening?: bigint;
  closing?: bigint;
  /** whether somebody has read these two at the processor, so that nothing is missing before the first line or after the last */
  opened: boolean;
  closed: boolean;
  /** the time that the lines, or the balances at both ends, speak for */
  from: number;
  to: number;
  /** Why something about a payment may not be here; nothing if everything about it would be. */
  doubt: (ordered: number, finished?: number) => Doubt | undefined;
}

/** What a movement is when it goes against the usual direction of its type: the money came back, or left again. */
const AGAINST: Record<MovementKind, MovementKind> = {
  payout: 'payout_return', payout_return: 'payout', refund: 'refund_return', refund_return: 'refund',
  collection: 'collection_return', collection_return: 'collection', fee: 'fee_return', fee_return: 'fee',
  settlement: 'settlement_return', settlement_return: 'settlement', topup: 'other', transfer: 'transfer', other: 'other',
};

export const effect = (l: StatementLine, sign: number = l.sign): bigint => BigInt(sign) * l.amount - l.fee;

/** The direction in which a line leads from this balance to its own, if there is one. */
function leads(before: bigint, l: StatementLine): 1 | -1 | undefined {
  const usual = l.sign || USUAL[l.kind] || 1;
  return ([usual, ...(l.sign ? [] : [-usual])] as (1 | -1)[]).find((sign) => before + effect(l, sign) === l.balance);
}

const same = (l: StatementLine): string => JSON.stringify([l.time, l.transaction, l.type, `${l.amount}`, l.sign, `${l.fee}`, `${l.balance}`]);

export function follow(file: StatementLine[], settings: Settings['statement'], hoursToShow: number): Account {
  const balances = file.every((l) => l.balance !== undefined);
  // An export may begin with the newest line.
  const ordered = file[0]!.time > file.at(-1)!.time ? file.toReversed() : file;
  const lines: StatementLine[] = [];
  const repeated: number[] = [];
  const gaps: Gap[] = [];
  const seen = new Set<string>();
  let current = balances ? settings.opening : undefined;
  let latest = -Infinity;

  const place = (l: StatementLine, sign: 1 | -1 | 0): void => {
    const usual = USUAL[l.kind];
    lines.push({ ...l, sign, kind: usual !== 0 && sign === -usual ? AGAINST[l.kind] : l.kind });
    current = l.balance;
    latest = Math.max(latest, l.time);
  };
  const missing = (upTo: number, balance: bigint, before?: number): void => {
    gaps.push({ after: lines.at(-1)?.line, before, from: lines.at(-1)?.time ?? settings.from, to: Math.max(upTo, latest), missing: balance - current! });
  };

  for (let i = 0; i < ordered.length;) {
    // Lines of the same moment may stand in any order.
    const moment: StatementLine[] = [];
    for (const { time } = ordered[i]!; i < ordered.length && ordered[i]!.time === time; i++) {
      const l = ordered[i]!;
      if (seen.has(same(l))) repeated.push(l.line);
      else moment.push(l);
      seen.add(same(l));
    }
    while (moment.length > 0) {
      const next = (n: number): StatementLine => moment.splice(n, 1)[0]!;
      if (!balances) {
        const l = next(0);
        place(l, l.sign || USUAL[l.kind]);
      } else if (current === undefined) {
        // The very first line is the one that none of its moment leads to.
        const start = moment.findIndex((l) => !moment.some((o) => o !== l && leads(o.balance!, l)));
        const l = next(Math.max(0, start));
        place(l, l.sign || USUAL[l.kind]);
      } else {
        const from = current;
        const fits = moment.findIndex((l) => leads(from, l) !== undefined);
        const l = next(Math.max(0, fits));
        const sign = fits < 0 ? l.sign || USUAL[l.kind] : leads(from, l)!;
        if (fits < 0) missing(l.time, l.balance! - effect(l, sign), l.line);
        place(l, sign);
      }
    }
  }
  const opened = balances && settings.opening !== undefined;
  const closed = balances && settings.closing !== undefined;
  if (closed && current !== settings.closing) missing(settings.to, settings.closing!);

  const first = lines[0];
  const from = opened ? settings.from : first?.time ?? settings.from;
  const to = closed ? settings.to : latest;
  return {
    lines, repeated, gaps, opened, closed, from, to,
    opening: balances ? settings.opening ?? first!.balance! - effect(first!) : undefined,
    closing: balances ? settings.closing ?? lines.at(-1)!.balance : undefined,
    doubt: (ordered, finished = ordered) => {
      // The merchant's clock may be ahead of the processor's.
      const earliest = ordered - CLOCKS;
      if (!balances) return 'balances';
      if (earliest < from) return 'early';
      if (gaps.some((g) => g.to >= earliest)) return 'gap';
      // What was sent long after it was ordered is on the statement later too.
      return Math.max(ordered, finished) + hoursToShow * HOUR > to ? 'late' : undefined;
    },
  };
}

/**
 * How the balance came from the first to the last: what each kind of movement did to it, and what the missing lines did. The sum has
 * to be right to the last unit, or this program has made a mistake and its report must not be read.
 */
export function movements(account: Account): { kind: MovementKind | 'missing'; count: number; sum: bigint }[] {
  const sums = new Map<MovementKind | 'missing', { count: number; sum: bigint }>();
  const add = (kind: MovementKind | 'missing', sum: bigint): void => {
    const s = sums.get(kind) ?? { count: 0, sum: 0n };
    sums.set(kind, { count: s.count + 1, sum: s.sum + sum });
  };
  for (const l of account.lines) {
    add(l.kind, effect({ ...l, fee: 0n }));
    if (l.fee > 0n) add('fee', -l.fee);
  }
  for (const g of account.gaps) add('missing', g.missing);
  if (account.opening !== undefined && account.closing !== undefined) {
    const end = [...sums.values()].reduce((sum, s) => sum + s.sum, account.opening);
    if (end !== account.closing) throw new Error('the movements do not lead from the first balance to the last');
  }
  return [...sums].map(([kind, s]) => ({ kind, ...s }));
}
