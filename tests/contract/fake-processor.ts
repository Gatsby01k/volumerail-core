// A programmable fake processor: the foundation's "programmable fake provider" for the local environment and
// for tests/contract/ ("fake-provider and real sandbox certification").
//
// It holds one account and keeps books of its own: every request that arrived, what it did with each payment,
// and every movement of the money. It knows nothing of the kernel, so its books can be compared with the
// kernel's. It speaks its own words, over a transport without a network.
//
// It is programmed in two ways:
//   courses   what happens to a request on its way, to the answer, to the payment and to the callbacks;
//   breaks    a guarantee of contracts/integration.json that this processor does not keep. Without one it
//             keeps all eight, whatever its courses are.
//
// A payment is a movement when it is executed. A processor that `setsAside` takes the money when the request arrives,
// and gives it back if the payment fails: what it then says of an execution names the line that took the money.
//
// It also asks players for payments. A player who agrees pays, and that is a credit like any other: the callback about it
// names the request that it answers, and the statement does not.

import { randomBytes } from 'node:crypto';
import { signatureHeader, type SigningKey } from '../../modules/notifications/signature.ts';
import type { Http, HttpAnswer, HttpRequest } from '../../modules/execution/adapter.ts';

export type Guarantee = 'SAME_REQUEST_ONCE' | 'REJECTION_IS_FINAL' | 'EXECUTION_IS_FINAL' | 'REFERENCE_IS_UNIQUE' | 'FEE_IS_BOUNDED'
  | 'STATEMENT_IS_COMPLETE' | 'CANCELLATION_IS_FINAL' | 'LOOKUP_IS_CONSISTENT';

/** What happens to one request and to the payment it asks for, or to one that asks a player and to what the player pays. Without another
 *  word, all goes well and it costs nothing. */
export interface Course {
  /** A late request arrives when time passes; its sender hears nothing. One that is refused arrives, and the processor says that it does not
   *  take it and keeps nothing of it. */
  request?: 'arrives' | 'lost' | 'late' | 'refused';
  answer?: 'arrives' | 'lost';
  /** An answer from something on the way: the request never reached the processor. */
  stopped?: number;
  /** What becomes of a payment that is new to the processor. A pending one is executed when time passes. A player who is asked pays, refuses,
   *  or pays when time passes, unless the time of the request is over by then. */
  payment?: 'executed' | 'rejected' | 'pending';
  /** What it takes for the payment, in minor units, executed or not. */
  fee?: bigint;
  /** What it debits, or what the player pays, if not the amount that was asked for. */
  debits?: bigint;
  /** Who pays, if not the player who was asked. */
  payer?: string;
  /** The money of the player cannot be used until time passes. */
  held?: boolean;
  /** How often the callback about its end is delivered. */
  callbacks?: number;
}

export type MovementType = 'DEPOSIT' | 'COLLECTION' | 'COLLECTION_FEE' | 'PAYOUT' | 'RESERVE' | 'RESERVE_RETURN' | 'PAYOUT_FEE'
  | 'PAYOUT_RETURN' | 'SETTLEMENT' | 'SETTLEMENT_RETURN';
export interface Movement {
  id: string;
  type: MovementType;
  /** In minor units, below zero for a debit. */
  amount: bigint;
  time: string;
  payoutId?: string;
  relatedId?: string;
  payer?: string;
}

interface Payout {
  id: string;
  request: string;
  amount: bigint;
  maxFee: bigint;
  course: Course;
  status: 'ACCEPTED' | 'SENT' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  /** What was set aside for it and is not back. */
  aside?: Movement;
  /** What it says of the payment's end. */
  movementId?: string;
  fee?: bigint;
  feeMovementId?: string;
  /** Something that this processor should never do, and will when time passes. */
  later?: 'execute' | 'fail';
  /** Not found by a query until time passes. */
  hidden?: boolean;
}

/** A player who was asked for a payment. */
interface Asked {
  id: string;
  request: string;
  amount: bigint;
  payer: string;
  /** Until when the player may agree. */
  until: string;
  course: Course;
  status: 'WAITING' | 'PAID' | 'DECLINED' | 'EXPIRED';
  /** The payment. */
  credit?: Movement;
  /** A player who has refused and pays all the same when time passes. */
  later?: boolean;
  /** Not found by a query until time passes. */
  hidden?: boolean;
}

export interface Delivery { headers: Record<string, string>; body: string }

const PAGE = 3;
const id = (prefix: string): string => `${prefix}-${randomBytes(6).toString('hex')}`;
export const major = (n: bigint): string => {
  const s = (n < 0n ? -n : n).toString().padStart(3, '0');
  return `${n < 0n ? '-' : ''}${s.slice(0, -2)}.${s.slice(-2)}`;
};
const minor = (s: string): bigint => BigInt(s.replace('.', ''));

export class FakeProcessor implements Http {
  readonly account: string;
  readonly currency = 'GHS';
  readonly breaks: ReadonlySet<Guarantee>;
  readonly setsAside: boolean;
  readonly movements: Movement[] = [];
  readonly payouts = new Map<string, Payout>();
  readonly requests = new Map<string, Asked>();
  /** Every payment request that reached it, by payment, and every request to a player. */
  readonly arrivals: string[] = [];
  /** The courses of the next requests of either kind, one each; `usual` is the course of all others. */
  readonly courses: Course[] = [];
  usual: (id: string) => Course = () => ({});
  /** Payments, credits and requests to players about which a query gets no answer. */
  readonly silent = new Set<string>();
  /** Signs every callback; two keys while they are changed. */
  keys: SigningKey[] = [['k-1', randomBytes(32)]];

  private readonly events: { body: string; times: number }[] = [];
  private late: (() => void)[] = [];
  private numbered = 0;
  private readonly exports = new Map<string, string[]>();
  private readonly hidden = new Set<Movement>();
  /** What was set aside for payments that were executed then, in the order in which they were. */
  private readonly spent = new Set<Movement>();
  /** Credits whose money cannot be used until time passes, and how it says that it can. */
  private readonly pending = new Map<string, () => void>();
  /** Which request each payment of a player answers. */
  private readonly answered = new Map<Movement, string>();

  constructor(account: string, o: { breaks?: Guarantee[]; setsAside?: boolean } = {}) {
    this.account = account;
    this.breaks = new Set(o.breaks ?? []);
    this.setsAside = o.setsAside ?? false;
  }

  // --- its books -------------------------------------------------------------------------------

  get balance(): bigint {
    return this.movements.reduce((sum, m) => sum + m.amount, 0n);
  }

  /** What left the account for a payment that was executed and has not come back. */
  paid(payoutId: string): bigint {
    return [...this.debits(payoutId), ...this.returns(payoutId)].reduce((sum, m) => sum - m.amount, 0n);
  }

  /** The movements that executed a payment. */
  debits(payoutId: string): Movement[] {
    return this.movements.filter((m) => m.payoutId === payoutId && (m.type === 'PAYOUT' || this.spent.has(m)));
  }

  /** What is set aside for payments that have not ended. */
  get aside(): bigint {
    return [...this.payouts.values()].reduce((sum, p) => p.aside && !this.spent.has(p.aside) ? sum - p.aside.amount : sum, 0n);
  }

  returns(payoutId: string): Movement[] {
    return this.movements.filter((m) => m.type === 'PAYOUT_RETURN' && m.payoutId === payoutId);
  }

  /** What a player paid for one request. */
  credits(requestId: string): Movement[] {
    return [...this.answered].filter(([, x]) => x === requestId).map(([m]) => m);
  }

  private move(type: MovementType, amount: bigint, about: Partial<Movement> = {}): Movement {
    // One that does not keep its references apart numbers them anew after every third.
    const ref = this.breaks.has('REFERENCE_IS_UNIQUE') ? `m-${String(this.numbered++ % 3).padStart(12, '0')}` : id('m');
    const m: Movement = { id: ref, type, amount, time: new Date().toISOString(), ...about };
    this.movements.push(m);
    return m;
  }

  // --- what happens at the processor ------------------------------------------------------------

  /** The merchant's money arrives. */
  deposit(amount: bigint, callbacks = 1): Movement {
    const m = this.move('DEPOSIT', amount);
    this.tell({ type: 'deposit', movementId: m.id, amount: major(amount) }, callbacks);
    return m;
  }

  /** A payer pays and the processor takes its fee. The money can be used at once, or when time passes. */
  collect(amount: bigint, fee = 0n, callbacks = 1, o: { pending?: boolean; payer?: string; requestId?: string } = {}): Movement {
    const m = this.move('COLLECTION', amount, { payer: o.payer ?? id('payer') });
    if (o.requestId !== undefined) this.answered.set(m, o.requestId);
    const f = fee > 0n ? this.move('COLLECTION_FEE', -fee, { relatedId: m.id }) : null;
    this.tell({ type: 'collection', movementId: m.id, amount: major(amount), payer: m.payer,
                ...(o.requestId === undefined ? {} : { requestId: o.requestId }) }, callbacks);
    const release = (): void => this.tell({ type: 'collection.released', ...this.credit(m) }, callbacks);
    if (o.pending) this.pending.set(m.id, release);
    else release();
    if (f) {
      this.tell({ type: 'collection.fee', movementId: f.id, relatedId: m.id, amount: major(fee) }, callbacks);
    }
    return m;
  }

  /** The beneficiary's side gives an executed payment back, or a part of it. */
  giveBack(payoutId: string, callbacks = 1, amount?: bigint): Movement {
    const debit = this.debits(payoutId)[0]!;
    const m = this.move('PAYOUT_RETURN', amount ?? -debit.amount, { payoutId, relatedId: debit.id });
    this.tell({ type: 'payout.returned', payoutId, movementId: m.id, relatedId: debit.id, amount: major(m.amount) }, callbacks);
    return m;
  }

  /** The merchant's money leaves for its bank, under the name that the merchant's books have for it. Nobody is called about it. */
  settle(name: string, amount: bigint): Movement {
    return this.move('SETTLEMENT', -amount, { relatedId: name });
  }

  /** The bank did not take a settlement, or a part of it, and the money is in the account again. */
  settlementReturned(name: string, amount: bigint, callbacks = 1): Movement {
    const m = this.move('SETTLEMENT_RETURN', amount, { relatedId: name });
    this.tell({ type: 'settlement.returned', movementId: m.id, relatedId: name, amount: major(amount) }, callbacks);
    return m;
  }

  /** Time passes: what was late arrives, what was pending is decided, and a broken word shows. */
  later(): void {
    for (const p of this.payouts.values()) {
      p.hidden = false;
      if (p.status === 'SENT') this.end(p, 'executed');
      else if (p.later === 'execute') this.execute(p, true);
      else if (p.later === 'fail') this.fail(p);
    }
    for (const release of this.pending.values()) release();
    this.pending.clear();
    for (const x of this.requests.values()) {
      x.hidden = false;
      if (x.status === 'WAITING' || x.later) this.decide(x, 'executed');
    }
    const late = this.late;
    this.late = [];
    for (const arrives of late) arrives();
  }

  private setAside(p: Payout): void {
    p.aside = this.move('RESERVE', -(p.course.debits ?? p.amount), { payoutId: p.id });
  }

  private putBack(p: Payout): void {
    if (p.aside) this.move('RESERVE_RETURN', -p.aside.amount, { payoutId: p.id });
    delete p.aside;
  }

  private execute(p: Payout, tell: boolean): void {
    p.amount = p.course.debits ?? p.amount;
    p.status = 'COMPLETED';
    delete p.later;
    if (this.setsAside && !p.aside) this.setAside(p); // the money was back already, and this should never happen
    if (this.breaks.has('EXECUTION_IS_FINAL')) {
      // It says so before the money has left, and then the money does not leave.
      p.movementId = p.aside?.id ?? id('m');
      p.later = 'fail';
    } else {
      const debit = p.aside ?? this.move('PAYOUT', -p.amount, { payoutId: p.id });
      if (p.aside) this.spent.add(debit);
      p.movementId = debit.id;
    }
    if (tell) this.tell(this.about(p), p.course.callbacks ?? 1);
  }

  private fail(p: Payout): void {
    p.status = 'FAILED';
    this.putBack(p);
    delete p.movementId;
    delete p.later;
    this.tell(this.about(p), p.course.callbacks ?? 1);
  }

  private end(p: Payout, how: 'executed' | 'rejected'): void {
    const fee = this.breaks.has('FEE_IS_BOUNDED') ? p.maxFee + 1n : p.course.fee ?? 0n;
    p.fee = fee;
    if (how === 'executed') {
      this.execute(p, false);
    } else {
      p.status = 'FAILED';
      this.putBack(p);
      if (this.breaks.has('REJECTION_IS_FINAL')) p.later = 'execute';
    }
    if (fee > 0n) p.feeMovementId = this.move('PAYOUT_FEE', -fee, { payoutId: p.id }).id;
    this.tell(this.about(p), p.course.callbacks ?? 1);
  }

  /** The merchant takes back the credentials of its gateway. What left with them and is still on its way is not taken when it arrives. */
  revoke(): void {
    this.late = [];
  }

  private arrive(body: string, course: Course): HttpAnswer {
    const r = JSON.parse(body) as { payoutId: string; amount: string; maxFee: string };
    this.arrivals.push(r.payoutId);
    const known = this.payouts.get(r.payoutId);
    if (known && !this.breaks.has('SAME_REQUEST_ONCE')) {
      return known.request === body ? this.says(200, { payoutId: r.payoutId, status: 'DUPLICATE_IGNORED' })
        : this.says(409, { payoutId: r.payoutId, status: 'ID_REUSED' });
    }
    if (course.request === 'refused') return this.says(200, { payoutId: r.payoutId, status: 'REJECTED' });
    const p: Payout = { id: r.payoutId, request: body, amount: minor(r.amount), maxFee: minor(r.maxFee), course, status: 'ACCEPTED',
                        hidden: this.breaks.has('LOOKUP_IS_CONSISTENT') };
    this.payouts.set(p.id, p);
    if (this.setsAside) this.setAside(p);
    if (course.payment === 'pending') p.status = 'SENT';
    else this.end(p, course.payment ?? 'executed');
    return this.says(202, { payoutId: p.id, status: 'ACCEPTED' });
  }

  /** A player is asked. One that does not know a request again asks once more. */
  private ask(body: string, course: Course): HttpAnswer {
    const r = JSON.parse(body) as { requestId: string; amount: string; payer: string; until: string };
    this.arrivals.push(r.requestId);
    const known = this.requests.get(r.requestId);
    if (known && !this.breaks.has('SAME_REQUEST_ONCE')) {
      return known.request === body ? this.says(200, { requestId: r.requestId, status: 'DUPLICATE_IGNORED' })
        : this.says(409, { requestId: r.requestId, status: 'ID_REUSED' });
    }
    if (course.request === 'refused') return this.says(200, { requestId: r.requestId, status: 'REJECTED' });
    const x: Asked = { id: r.requestId, request: body, amount: minor(r.amount), payer: r.payer, until: r.until, course, status: 'WAITING',
                       hidden: this.breaks.has('LOOKUP_IS_CONSISTENT') };
    this.requests.set(x.id, x);
    if (course.payment !== 'pending') this.decide(x, course.payment ?? 'executed');
    return this.says(202, { requestId: x.id, status: 'ACCEPTED' });
  }

  /** The player pays or refuses, or the time of the request was over before that. */
  private decide(x: Asked, how: 'executed' | 'rejected'): void {
    delete x.later;
    if (how === 'executed' && Date.now() < Date.parse(x.until)) {
      x.status = 'PAID';
      x.credit = this.collect(x.course.debits ?? x.amount, x.course.fee ?? 0n, x.course.callbacks ?? 1,
                              { payer: x.course.payer ?? x.payer, requestId: x.id, pending: x.course.held });
      return;
    }
    x.status = how === 'executed' ? 'EXPIRED' : 'DECLINED';
    if (this.breaks.has('REJECTION_IS_FINAL') && how === 'rejected') x.later = true;
    this.tell(this.asked(x), x.course.callbacks ?? 1);
  }

  // --- what it tells ----------------------------------------------------------------------------

  private about(p: Payout): Record<string, unknown> {
    return {
      type: 'payout', payoutId: p.id, status: p.status, amount: major(p.amount),
      ...(p.movementId === undefined ? {} : { movementId: p.movementId }), ...(p.fee === undefined ? {} : { fee: major(p.fee) }),
      ...(p.feeMovementId === undefined ? {} : { feeMovementId: p.feeMovementId }),
    };
  }

  private asked(x: Asked): Record<string, unknown> {
    return { type: 'request', requestId: x.id, status: x.status, amount: major(x.credit?.amount ?? x.amount), payer: x.credit?.payer ?? x.payer,
             ...(x.credit ? { movementId: x.credit.id } : {}) };
  }

  /** A credit, with what was taken for it. */
  private credit(m: Movement): Record<string, unknown> {
    const f = this.movements.find((x) => x.type === 'COLLECTION_FEE' && x.relatedId === m.id);
    return { movementId: m.id, amount: major(m.amount), fee: major(f ? -f.amount : 0n), ...(f ? { feeMovementId: f.id } : {}) };
  }

  private tell(event: Record<string, unknown>, times: number): void {
    this.events.push({ body: JSON.stringify({ eventId: id('ev'), account: this.account, currency: this.currency, ...event }), times });
  }

  sign(body: string, keys = this.keys, at = Math.floor(Date.now() / 1000)): Delivery {
    return { headers: { 'x-signature': signatureHeader(body, at, keys) }, body };
  }

  /** The callbacks that are due, each as often as its course says. Whoever asks delivers them. */
  callbacks(): Delivery[] {
    return this.events.splice(0).flatMap(({ body, times }) => Array.from({ length: times }, () => this.sign(body)));
  }

  private says(status: number, body: Record<string, unknown>): HttpAnswer {
    return { status, body: JSON.stringify(body) };
  }

  /** The network and the processor's interface in one. It rejects when no answer comes back. */
  async request(r: HttpRequest): Promise<HttpAnswer> {
    const url = new URL(r.path, 'http://fake-processor.invalid');
    if (r.method === 'POST' && ['/v1/payouts', '/v1/requests'].includes(url.pathname)) {
      const { payoutId, requestId } = JSON.parse(r.body!) as { payoutId?: string; requestId?: string };
      const course = this.courses.shift() ?? this.usual((payoutId ?? requestId)!);
      const arrives = (): HttpAnswer => (payoutId === undefined ? this.ask(r.body!, course) : this.arrive(r.body!, course));
      if (course.stopped !== undefined) return this.says(course.stopped, { error: 'NOT_PROCESSED' });
      if (course.request === 'late') this.late.push(arrives);
      if (course.request === 'late' || course.request === 'lost') throw new Error('no answer');
      const a = arrives();
      if (course.answer === 'lost') throw new Error('no answer');
      return a;
    }
    const about = /^\/v1\/requests\/([^/]+)$/.exec(url.pathname);
    if (about && r.method === 'GET') {
      const x = this.requests.get(decodeURIComponent(about[1]!));
      if (this.silent.has(decodeURIComponent(about[1]!))) throw new Error('no answer');
      if (!x || x.hidden) return this.says(404, { requestId: decodeURIComponent(about[1]!), status: 'NOT_FOUND' });
      return this.says(200, { account: this.account, currency: this.currency, ...this.asked(x) });
    }
    const of = /^\/v1\/payouts\/([^/]+)(\/cancel)?$/.exec(url.pathname);
    if (of) {
      const p = this.payouts.get(decodeURIComponent(of[1]!));
      if (r.method === 'GET' && this.silent.has(decodeURIComponent(of[1]!))) throw new Error('no answer');
      if (!p || (p.hidden && r.method === 'GET')) return this.says(404, { payoutId: decodeURIComponent(of[1]!), status: 'NOT_FOUND' });
      if (r.method === 'POST' && of[2]) {
        if (p.status !== 'SENT') return this.says(409, { payoutId: p.id, status: p.status });
        p.status = 'CANCELLED';
        this.putBack(p);
        if (this.breaks.has('CANCELLATION_IS_FINAL')) p.later = 'execute';
      }
      return this.says(200, { account: this.account, currency: this.currency, ...this.about(p) });
    }
    const credit = /^\/v1\/collections\/([^/]+)$/.exec(url.pathname);
    if (credit && r.method === 'GET') {
      const ref = decodeURIComponent(credit[1]!);
      if (this.silent.has(ref)) throw new Error('no answer');
      const m = this.movements.find((x) => x.type === 'COLLECTION' && x.id === ref);
      if (!m) return this.says(404, { movementId: ref, status: 'NOT_FOUND' });
      return this.says(200, { account: this.account, currency: this.currency, status: this.pending.has(ref) ? 'PENDING' : 'RELEASED',
                              ...this.credit(m) });
    }
    if (r.method === 'GET' && url.pathname === '/v1/statement') return this.statement(url.searchParams);
    return this.says(404, { error: 'NOT_FOUND' });
  }

  private statement(q: URLSearchParams): HttpAnswer {
    let exportId = q.get('export');
    if (exportId === null) {
      exportId = id('ex');
      this.exports.set(exportId, this.export(exportId, q.get('from')!, q.get('to')!));
    }
    const page = this.exports.get(exportId)?.[Number(q.get('page')) - 1];
    return page === undefined ? this.says(404, { error: 'NOT_FOUND' }) : { status: 200, body: page };
  }

  private export(exportId: string, from: string, to: string): string[] {
    // One whose statements are not complete leaves out the payment that it executed last, and its balances agree with what is left.
    if (this.breaks.has('STATEMENT_IS_COMPLETE')) {
      const last = [...this.movements.filter((m) => m.type === 'PAYOUT'), ...this.spent].findLast((m) => m.time < to);
      if (last) this.hidden.add(last);
    }
    const shown = this.movements.filter((m) => !this.hidden.has(m));
    const sum = (ms: Movement[]): bigint => ms.reduce((n, m) => n + m.amount, 0n);
    const at = (t: string): number => Date.parse(t);
    const rows = shown.filter((m) => at(m.time) >= at(from) && at(m.time) < at(to));
    const opening = sum(shown.filter((m) => at(m.time) < at(from)));
    const pageCount = Math.max(1, Math.ceil(rows.length / PAGE));
    return Array.from({ length: pageCount }, (_, i) => JSON.stringify({
      format: 'v1', exportId, account: this.account, currency: this.currency, from, to, opening: major(opening),
      closing: major(opening + sum(rows)), rowCount: rows.length, pageCount, page: i + 1,
      rows: rows.slice(i * PAGE, (i + 1) * PAGE).map(({ amount, ...m }) => ({ ...m, amount: major(amount < 0n ? -amount : amount) })),
    }));
  }
}
