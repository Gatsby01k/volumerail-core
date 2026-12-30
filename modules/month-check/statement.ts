// The processor's account, followed from balance to balance. Every line has to begin where the one before it ended. Where it does
// not, lines are missing, and the difference is the money that they moved. So a statement with balances can prove that a payment
// is NOT on the account, which a list of movements never can. Missing lines that cancel each other out leave no trace if they stood
// next to each other, or if all that stood between them goes round, back to where it began. Then what is said of their payments is
// wrong, and nothing here can know it. Which way a line went is never read from the balances: a line that is turned round to fit
// them hides a missing one of twice its amount.

import { CLOCKS, HOUR, USUAL, type MovementKind, type Settings, type StatementLine } from './files.ts';

export interface Gap {
  /** the lines of the file on both sides; none at the beginning or the end of the file */
  after?: number;
  before?: number;
  /** the lines are missing between these two moments: the last before it and the first behind it at which the balance is known for sure */
  from: number;
  to: number;
  /** what the missing lines moved, taken together */
  missing: bigint;
}

/** Why the statement cannot prove what became of a payment. */
export type Doubt =
  | 'account' // it shows no payment of this kind at all, so they may be on another account
  | 'balances' // it has no balances, so a missing line would not show
  | 'early' // the payment was ordered before the statement begins, or before a missing line would show
  | 'gap' // lines are missing, and they could be from after it
  | 'late' // the statement ends too soon after it
  | 'half' // money came back, but the statement does not show that it left
  | 'stranger'; // a movement that names no order has the same amount, and could belong to it

export interface Account {
  /** the lines in the order of the account, without the repeated ones */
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

export const effect = (l: StatementLine): bigint => BigInt(l.sign) * l.amount - l.fee;

/** A line leads from the balance before it to its own. */
interface Step { line: StatementLine; from: bigint; to: bigint }
/** Lines are missing between a balance from which nothing leads on and one to which nothing leads. */
interface Hole { line?: undefined; from: bigint; to: bigint }

/** How many more steps begin at a balance than end there, in the order in which the balances occur. The account comes in at the start. */
function surplus(steps: Step[], start?: bigint): Map<bigint, number> {
  const more = new Map<bigint, number>(start === undefined ? [] : [[start, -1]]);
  const add = (at: bigint, n: number): void => { more.set(at, (more.get(at) ?? 0) + n); };
  for (const s of steps) { add(s.from, 1); add(s.to, -1); }
  return more;
}

/** The balances at which the lines of one moment can begin: more of them begin there than end there. If there is none, they go round, and begin where
 *  those of the next moment do, if they come by there. */
function begins(steps: Step[], next?: ReadonlySet<bigint>): ReadonlySet<bigint> {
  const all = [...surplus(steps)];
  const may = [all.filter(([, n]) => n > 0), all.filter(([at]) => next?.has(at)), all].find((some) => some.length > 0)!;
  return new Set(may.map(([at]) => at));
}

/** The lines of one moment, which may stand in the file in any order, in the one that begins at `start` and ends where the next moment can begin. */
function inOrder(steps: Step[], start: bigint | undefined, next: ReadonlySet<bigint> | undefined): Step[] {
  const begin = start ?? [...begins(steps, next)][0]!;
  // The account goes out where the next moment begins. Wherever else more steps end than begin, lines are missing.
  const more = surplus(steps, begin);
  const ends = [...more].filter(([, n]) => n < 0).map(([at]) => at);
  const end = ends.find((at) => next?.has(at)) ?? ends.at(-1)!;
  more.set(end, more.get(end)! + 1);
  const [last, first] = [-1, 1].map((sign) => [...more].flatMap(([at, n]) => Array<bigint>(Math.max(0, sign * n)).fill(at))) as [bigint[], bigint[]];
  const holes = last.map((from, i): Hole => ({ from, to: first[i]! }));
  // What leads on from each balance: the lines as they are listed, and a hole last.
  const leave = Map.groupBy<bigint, Step | Hole>([...steps, ...holes].reverse(), (s) => s.from);
  /** Goes on until nothing leads on, and puts in, wherever it came by, what goes round from there (Hierholzer). */
  const walk = (at: bigint): (Step | Hole)[] => {
    const open: (Step | Hole)[] = [], done: (Step | Hole)[] = [];
    for (;;) {
      const on = leave.get(at)?.pop();
      if (on) {
        open.push(on);
        at = on.to;
        continue;
      }
      const back = open.pop();
      if (!back) return done.reverse();
      done.push(back);
      at = back.from;
    }
  };
  /** What goes round from these balances by itself. If there is a hole in it, it begins behind that. */
  const rounds = (from: Iterable<bigint>): (Step | Hole)[] => [...from].flatMap((at) => {
    const round = walk(at);
    const cut = round.findIndex((s) => !s.line) + 1;
    return [...round.slice(cut), ...round.slice(0, cut)];
  });
  const way = walk(begin);
  // What the way did not come by stands where lines are missing anyway: at the end if the next moment begins there, before the first line that nobody
  // has read a balance for, or in a hole of the way.
  const [behind, beside] = [rounds(next ?? []), rounds(steps.map((s) => s.from))];
  const hole = start === undefined ? 0 : way.findIndex((s) => !s.line);
  const at = hole < 0 ? way.length : hole;
  return [...way.slice(0, at), ...beside, ...way.slice(at), ...behind].filter((s): s is Step => s.line !== undefined);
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
  // Between these two a missing line would be seen. If nobody has read the first or the last balance, the lines have to say when.
  let [since, until] = [settings.opening === undefined ? Infinity : settings.from, settings.closing === undefined ? -Infinity : settings.to];
  let sure = settings.from;

  const place = (l: StatementLine): void => {
    lines.push({ ...l, kind: l.sign === -USUAL[l.kind] ? AGAINST[l.kind] : l.kind });
    current = l.balance;
    latest = Math.max(latest, l.time);
  };
  const missing = (balance: bigint, before?: number): void => {
    gaps.push({ after: lines.at(-1)?.line, before, from: sure, to: settings.to, missing: balance - current! });
  };

  const moments: StatementLine[][] = [];
  for (const l of ordered) {
    if (seen.has(same(l))) repeated.push(l.line);
    else if (moments.at(-1)?.[0]!.time === l.time) moments.at(-1)!.push(l);
    else moments.push([l]);
    seen.add(same(l));
  }
  if (balances) {
    const steps = moments.map((moment) => moment.map((line): Step => ({ line, from: line.balance! - effect(line), to: line.balance! })));
    // Where a moment ends is also said by the one after it.
    const next: (ReadonlySet<bigint> | undefined)[] = [];
    let after: ReadonlySet<bigint> | undefined = settings.closing === undefined ? undefined : new Set([settings.closing]);
    for (let i = steps.length - 1; i >= 0; i--) {
      next[i] = after;
      after = begins(steps[i]!, after);
    }
    let settled = 0;
    for (const [i, moment] of steps.entries()) {
      const way = inOrder(moment, current, next[i]);
      for (const { line, from } of way) {
        if (current !== undefined && from !== current) missing(from, line.line);
        place(line);
      }
      // If its lines lead without a gap from one balance to another, the moment began and ended there, whatever is missing beside it. If they go
      // round, it could have begun at each of its balances, and a line that is missing before it may show only after it.
      if (way[0]!.from === current || way.some(({ from }, k) => k > 0 && from !== way[k - 1]!.to)) continue;
      for (const gap of gaps.slice(settled)) gap.to = latest;
      settled = gaps.length;
      sure = latest;
      // Before the first of its lines, or after the last, another one of the same moment may be missing.
      if (since === Infinity) since = latest + 1;
      if (settings.closing === undefined) until = moment[0]!.line.time - 1;
    }
  } else for (const l of moments.flat()) place(l);

  const opened = balances && settings.opening !== undefined;
  const closed = balances && settings.closing !== undefined;
  if (closed && current !== settings.closing) missing(settings.closing!);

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
      if (earliest < since) return 'early';
      if (gaps.some((g) => g.to >= earliest)) return 'gap';
      // What was sent long after it was ordered is on the statement later too.
      return Math.max(ordered, finished) + hoursToShow * HOUR > until ? 'late' : undefined;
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
