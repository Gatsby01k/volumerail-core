// Property-based check against an abstract model. Seeded random command sequences (prefund,
// reserve, cancel, dispatch, execute, no-execution, fee, settle, discharge, come back, freeze, replays) run
// against a real book; after every step the database balances must equal the model's, every
// refused command must be refused for the model's reason, and the ledger must stay consistent. A second set of
// sequences also pays payments again and hears of debits after the proof (0047). In a third one players pay: their payments are
// charged, released and refunded beside the payouts, everybody draws on the same money, and what was recorded wrongly is corrected.
//
//   VR_MODEL_SEED=<n>  reproduce a run      VR_MODEL_RUNS=<n> / VR_MODEL_STEPS=<n>  scale it

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Command, Kernel } from '../../modules/finance/kernel.ts';
import {
  assertBookIntegrity, beneficiary, bound, collect, collectionFee, collectionStatement, commitSettlement, executed, feeStatement,
  financeFor, merchantWorld, nonZero, notExecuted, observe, person, releaseEvidence, returnSettlement, reviewOf, row, scalar, uid,
  type Accepted, type Collected, type Corrected, type FinancePair, type MerchantWorld, type Proposed, type RecordedFee,
} from './harness.ts';

const OVERTAKEN = /another attempt at the same debt may have been paid/;
const BASE_SEED = Number(process.env.VR_MODEL_SEED ?? 20261203);
const RUNS = Number(process.env.VR_MODEL_RUNS ?? 12);
const STEPS = Number(process.env.VR_MODEL_STEPS ?? 40);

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

type Side = 'D' | 'C';
type ModelLine = [Side, string, bigint];
const DEBIT_NORMAL = new Set(['P100', 'P110', 'P120', 'P130', 'P140', 'P150', 'X900']);

interface Order {
  id: string;
  instruction: string;
  provider: string;
  amount: bigint;
  cap: bigint;
  request: unknown[];
  state: 'PREPARED' | 'COMMITTED' | 'EXECUTED' | 'NOEXEC' | 'CANCELLED';
  feeResolved: boolean;
  movementRef?: string;
  /** The first attempt at the same debt: itself, unless it pays another one again. */
  first?: string;
  /** Whether a checker has to decide, because an equal payment may have been paid. */
  review?: 'WAITS' | 'APPROVED';
  /** A debit was reported after the payment had ended without one. */
  doubted?: boolean;
  /** What a refund gives back. */
  of?: Incoming;
  /** The debit that the processor took for it, if any. */
  fee?: { movementRef: string; amount: bigint };
}

/** Money that the merchant put into the account. */
interface Deposit {
  movementRef: string;
  /** The journal in force. */
  journal: string;
  amount: bigint;
}

/** What the processor took for a payment of a player. */
interface Charge {
  recorded: RecordedFee;
  amount: bigint;
  /** It was taken from the money of that very payment, which is still pending. */
  pending: boolean;
}

/** A payment of a player. */
interface Incoming {
  paid: Collected;
  amount: bigint;
  /** An amount that was recorded first, and corrected. */
  wrong?: bigint;
  released: boolean;
  charges: Charge[];
  /** What refunds have taken from it, unless they were cancelled or came to nothing. */
  refunded: bigint;
}

/** What payment_status says follows, by the model's state. */
const NEXT: Record<Order['state'], string> = {
  PREPARED: 'AWAIT_DISPATCH', COMMITTED: 'AWAIT_RESULT', EXECUTED: 'NONE', NOEXEC: 'NEW_PAYMENT', CANCELLED: 'NEW_PAYMENT',
};

class Model {
  readonly b = new Map<string, bigint>();
  readonly orders: Order[] = [];
  readonly incoming: Incoming[] = [];
  readonly deposits: Deposit[] = [];
  readonly obligations: { id: string; remaining: bigint }[] = [];

  post(lines: ModelLine[]): void {
    for (const [side, chart, amount] of lines) {
      if (amount === 0n) continue;
      const sign = (side === 'D') === DEBIT_NORMAL.has(chart) ? 1n : -1n;
      this.b.set(chart, (this.b.get(chart) ?? 0n) + sign * amount);
    }
  }

  get(chart: string): bigint {
    return this.b.get(chart) ?? 0n;
  }

  nonZero(): Record<string, bigint> {
    return Object.fromEntries([...this.b].filter(([, v]) => v !== 0n).sort(([a], [b]) => a.localeCompare(b)));
  }

  /** Every attempt at the debt of a payment, itself among them. */
  attempts(o: Order): Order[] {
    return this.orders.filter((x) => (x.first ?? x.id) === (o.first ?? o.id));
  }

  /** Nothing of the payment left, by all that was heard. */
  static permits(o: Order): boolean {
    return (o.state === 'NOEXEC' || o.state === 'CANCELLED') && !o.doubted;
  }

  othersOpen(o: Order): boolean {
    return this.attempts(o).some((x) => x !== o && !Model.permits(x));
  }

  /** An equal payout may have been paid already, or an equal refund has no result. */
  alike(amount: bigint): boolean {
    return this.orders.some((x) => x.amount === amount && (x.of ? x.state === 'COMMITTED'
      : x.state !== 'PREPARED' && x.state !== 'EXECUTED' && !Model.permits(x)));
  }

  /** What a merchant can pay a fee with. */
  available(): bigint {
    return this.get('P100') < this.get('M200') ? this.get('P100') : this.get('M200');
  }

  /** What the fees of a payment have taken from it while it is pending. */
  static charged(c: Incoming): bigint {
    return c.charges.reduce((n, f) => (f.pending ? n + f.amount : n), 0n);
  }

  static left(c: Incoming): bigint {
    return c.released ? 0n : c.amount - Model.charged(c);
  }

  /** The most that a fee of this payment can be without stopping the book. */
  most(c: Incoming): bigint {
    return this.available() > Model.left(c) ? this.available() : Model.left(c);
  }

  /** Takes a fee, or with a negative sign gives it back. */
  charge(f: Pick<Charge, 'amount' | 'pending'>, sign = 1n): void {
    const x = sign * f.amount;
    this.post(f.pending ? [['D', 'M210', x], ['C', 'P110', x]] : [['D', 'M200', x], ['C', 'P100', x]]);
  }

  /** What stands against a refund: any of these. */
  refusals(c: Incoming, amount: bigint, cap: bigint): Set<string> {
    const why = new Set<string>();
    if (!c.released) why.add('VR412');
    if (this.orders.some((x) => x.of === c && x.amount === amount && x.state === 'COMMITTED')) why.add('VR412'); // may have been paid
    if (amount > c.amount - c.refunded || this.get('P100') < amount + cap) why.add('VR402');
    return why;
  }

  next(o: Order): string {
    if (Model.permits(o) && this.othersOpen(o)) return this.attempts(o).some((x) => x.doubted) ? 'INVESTIGATE' : 'NONE';
    if (o.doubted) return 'INVESTIGATE';
    if (o.state === 'PREPARED') return this.othersOpen(o) ? 'CANCEL' : o.review === 'WAITS' ? 'APPROVE' : 'AWAIT_DISPATCH';
    return NEXT[o.state];
  }
}

const sorted = (o: Record<string, bigint>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));

type Kind = 'payouts' | 'reissues' | 'players';

async function run(seed: number, kind: Kind = 'payouts'): Promise<{ steps: string[]; seen: string[] }> {
  const reissues = kind === 'reissues';
  // Where players pay, the merchant puts little in and often takes out all that there is, so that fees, refunds and corrections
  // find too little.
  const most = kind === 'players' ? { deposit: 500, payout: 400 } : { deposit: 3000, payout: 1500 };
  const rnd = mulberry32(seed);
  const int = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1));
  const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const w: MerchantWorld = await merchantWorld();
  const ben = await beneficiary(w);
  const m = new Model();
  const steps: string[] = [];
  const seen: string[] = [];
  let checker: Kernel | undefined;
  let finance: FinancePair | undefined;
  /** Two people correct what was recorded wrongly. */
  const correct = async <T>(propose: Command, args: unknown[], approve: Command): Promise<T> => {
    finance ??= await financeFor(w.tenant);
    const p = await finance.makerA.call<Proposed>(propose, args);
    return finance.checkerB.call<T>(approve, [p.proposal_id, p.payload_digest]);
  };
  const accept = async (amount: bigint, cap: bigint, again?: Order): Promise<void> => {
    const total = amount + cap;
    const request = [`idem-${uid()}`, `ref-${uid()}`, w.book, amount.toString(), cap.toString(), ben, 900,
                     ...(again ? [again.id] : [])];
    const refused = again && m.attempts(again).some((x) => !Model.permits(x)) ? 'VR412'
      : m.get('P100') < total || m.get('M200') < total ? 'VR402' : null;
    if (refused) {
      await assert.rejects(w.api.call('accept_payout', request), (e: { code?: string }) => e.code === refused);
      if (again && refused === 'VR412') seen.push('refused');
      return;
    }
    const r = await w.api.call<Accepted>('accept_payout', request);
    const waits = m.alike(amount);
    assert.deepEqual(r.review, waits ? reviewOf('possible_reissue') : null);
    m.orders.push({ id: r.order_id, instruction: r.instruction_id, provider: r.provider_execution_id, amount, cap, request,
                    state: 'PREPARED', feeResolved: false, first: again && (again.first ?? again.id),
                    review: waits ? 'WAITS' : undefined });
    if (again) seen.push('paid again');
    if (waits) seen.push('alike');
    m.post([['D', 'P120', total], ['D', 'M200', total], ['C', 'P100', total], ['C', 'M220', total]]);
  };

  const goesOut = async (o: Order): Promise<void> => {
    await w.gateway.call('commit_dispatch', [o.instruction]);
    await w.gateway.call('authorize_send', [o.instruction]);
    await w.gateway.call('record_dispatch_outcome', [o.instruction, rnd() < 0.5 ? 'ACKNOWLEDGED' : 'UNKNOWN']);
    m.post([['D', 'P130', o.amount], ['D', 'M220', o.amount], ['C', 'P120', o.amount], ['C', 'M230', o.amount]]);
    o.state = 'COMMITTED';
  };
  const comesToNothing = async (o: Order): Promise<void> => {
    const r = await notExecuted(w, o.provider);
    assert.equal(r.outcome, 'NOT_EXECUTED');
    m.post([['D', 'P100', o.amount], ['D', 'M230', o.amount], ['C', 'P130', o.amount], ['C', 'M200', o.amount]]);
    if (o.of) {
      o.of.refunded -= o.amount;
      seen.push('refund not executed');
    }
    o.state = 'NOEXEC';
  };

  const ops: { name: string; weight: number; ready: () => boolean; run: () => Promise<void> }[] = [
    {
      name: 'prefund', weight: 2, ready: () => true,
      run: async () => {
        const x = BigInt(int(1, most.deposit));
        const movementRef = `prefund-${uid()}`;
        const r = await w.recon.call<{ journal_id: string }>('recognize_prefund',
          [await observe(w, { assertion: 'PREFUND_RECEIPT', amount: x.toString(), movementRef })]);
        m.deposits.push({ movementRef, journal: r.journal_id, amount: x });
        m.post([['D', 'P100', x], ['C', 'M200', x]]);
      },
    },
    {
      name: 'accept', weight: 5, ready: () => true,
      run: async () => {
        const amount = reissues && m.orders.length > 0 && rnd() < 0.4 ? pick(m.orders).amount : BigInt(int(1, most.payout));
        await accept(amount, BigInt(int(0, 30)));
      },
    },
    {
      name: 'replay-accept', weight: 1, ready: () => m.orders.length > 0,
      run: async () => {
        const o = pick(m.orders);
        const r = await w.api.call<{ order_id: string; replayed: boolean }>(o.of ? 'accept_refund' : 'accept_payout', o.request);
        assert.deepEqual([r.order_id, r.replayed], [o.id, true]);
      },
    },
    {
      name: 'cancel', weight: 2, ready: () => m.orders.length > 0,
      run: async () => {
        // Rather a refund, where there is one: what it had taken can then be given back again.
        const refunds = m.orders.filter((x) => x.of);
        const o = pick(refunds.length > 0 && rnd() < 0.7 ? refunds : m.orders);
        if (o.state === 'EXECUTED' || o.state === 'NOEXEC') {
          await assert.rejects(w.api.call('cancel_order', [o.id]), (e: { code?: string }) => e.code === 'VR412');
          return;
        }
        await w.api.call('cancel_order', [o.id]);
        if (o.state === 'PREPARED') {
          const total = o.amount + o.cap;
          m.post([['D', 'P100', total], ['D', 'M220', total], ['C', 'P120', total], ['C', 'M200', total]]);
          if (o.of) {
            o.of.refunded -= o.amount;
            seen.push('refund cancelled');
          }
          o.state = 'CANCELLED';
          o.feeResolved = true;
        }
      },
    },
    {
      name: 'dispatch', weight: 4, ready: () => m.orders.some((o) => o.state === 'PREPARED' || o.state === 'CANCELLED'),
      run: async () => {
        const o = pick(m.orders.filter((x) => x.state === 'PREPARED' || x.state === 'CANCELLED'));
        if (o.state === 'CANCELLED') {
          await assert.rejects(w.gateway.call('commit_dispatch', [o.instruction]), (e: { code?: string }) => e.code === 'VR412');
          return;
        }
        const refused = m.othersOpen(o) ? OVERTAKEN : o.review === 'WAITS' ? /needs a checker's approval/ : null;
        if (refused) {
          await assert.rejects(w.gateway.call('commit_dispatch', [o.instruction]), refused);
          if (m.othersOpen(o)) {
            seen.push('stopped');
            return;
          }
          checker ??= await bound('api', w.tenant, await person('checker'));
          await checker.call('approve_payout', [o.instruction, await scalar(
            'SELECT payload_digest FROM vr.execution_instruction WHERE instruction_id = $1', [o.instruction])]);
          o.review = 'APPROVED';
        }
        await goesOut(o);
      },
    },
    {
      name: 'execute', weight: 3, ready: () => m.orders.some((o) => o.state === 'COMMITTED'),
      run: async () => {
        const o = pick(m.orders.filter((x) => x.state === 'COMMITTED'));
        o.movementRef = `exec-${uid()}`;
        const r = await executed(w, o.provider, o.amount.toString(), { movementRef: o.movementRef });
        assert.equal(r.outcome, 'EXECUTED');
        m.post([['D', 'M230', o.amount], ['C', 'P130', o.amount]]);
        o.state = 'EXECUTED';
      },
    },
    {
      name: 'redeliver-execution', weight: 1, ready: () => m.orders.some((o) => o.state === 'EXECUTED'),
      run: async () => {
        const o = pick(m.orders.filter((x) => x.state === 'EXECUTED'));
        const r = await executed(w, o.provider, o.amount.toString(), { movementRef: o.movementRef!, source: 'STATEMENT' });
        assert.deepEqual([r.outcome, r.replayed], ['ALREADY_RECORDED', true]);
      },
    },
    {
      name: 'no-execution', weight: 2, ready: () => m.orders.some((o) => o.state === 'COMMITTED'),
      run: () => comesToNothing(pick(m.orders.filter((x) => x.state === 'COMMITTED'))),
    },
    {
      name: 'fee', weight: 3, ready: () => m.orders.some((o) => (o.state === 'EXECUTED' || o.state === 'NOEXEC') && !o.feeResolved),
      run: async () => {
        const o = pick(m.orders.filter((x) => (x.state === 'EXECUTED' || x.state === 'NOEXEC') && !x.feeResolved));
        const actual = BigInt(int(0, Number(o.cap)));
        if (actual > 0n) o.fee = { movementRef: `fee-${uid()}`, amount: actual };
        const r = await w.recon.call<{ outcome: string }>('recognize_fee', [await observe(w, {
          assertion: 'FEE', amount: actual.toString(), providerExecutionId: o.provider, movementRef: o.fee?.movementRef })]);
        assert.equal(r.outcome, 'FEE_RESOLVED');
        const released = o.cap - actual;
        m.post([['D', 'M220', actual], ['C', 'P120', actual]]);
        m.post([['D', 'P100', released], ['D', 'M220', released], ['C', 'P120', released], ['C', 'M200', released]]);
        o.feeResolved = true;
      },
    },
    {
      name: 'settle', weight: kind === 'players' ? 4 : 1, ready: () => m.get('P100') > 0n,
      run: async () => {
        const x = kind === 'players' && rnd() < 0.7 ? m.available() : BigInt(int(1, Math.min(2000, Number(m.get('P100')))));
        const r = await commitSettlement(w, x.toString());
        m.obligations.push({ id: r.obligation_id, remaining: x });
        m.post([['D', 'P140', x], ['D', 'M200', x], ['C', 'P100', x], ['C', 'M240', x]]);
      },
    },
    {
      name: 'discharge', weight: 1, ready: () => m.obligations.some((o) => o.remaining > 0n),
      run: async () => {
        const o = pick(m.obligations.filter((x) => x.remaining > 0n));
        const y = BigInt(int(1, Number(o.remaining)));
        const obs = await observe(w, { source: 'BANK', assertion: 'BANK_CREDIT', amount: y.toString(), movementRef: `bank-${uid()}` });
        const rec = await w.recon.call<{ receipt_id: string }>('register_bank_receipt', [obs]);
        const a = await w.recon.call<{ remaining: string }>('allocate_receipt', [rec.receipt_id, o.id, y.toString(), `al-${uid()}`]);
        o.remaining -= y;
        assert.equal(a.remaining, o.remaining.toString());
        m.post([['D', 'M240', y], ['C', 'P140', y]]);
      },
    },
    {
      name: 'come-back', weight: 1, ready: () => m.obligations.some((o) => o.remaining > 0n),
      run: async () => {
        // The merchant's bank did not take a part of it, and two people post that.
        const o = pick(m.obligations.filter((x) => x.remaining > 0n));
        const y = BigInt(int(1, Number(o.remaining)));
        finance ??= await financeFor(w.tenant);
        const r = await returnSettlement(w, finance, o.id, y.toString());
        o.remaining -= y;
        assert.equal(r.outstanding, o.remaining.toString());
        m.post([['D', 'P100', y], ['D', 'M240', y], ['C', 'P140', y], ['C', 'M200', y]]);
      },
    },
    {
      name: 'freeze', weight: 1, ready: () => m.get('P100') > 0n,
      run: async () => {
        const x = BigInt(int(1, Math.min(300, Number(m.get('P100')))));
        await w.ops.call('apply_freeze', [`f-${uid()}`, w.book, x.toString(), 'model freeze']);
        m.post([['D', 'P150', x], ['D', 'M200', x], ['C', 'P100', x], ['C', 'M250', x]]);
      },
    },
  ];
  if (reissues) {
    ops.push({
      name: 'pay-again', weight: 5, ready: () => m.orders.length > 0,
      run: async () => {
        const o = pick(m.orders);
        await accept(rnd() < 0.7 ? o.amount : BigInt(int(1, 1500)), BigInt(int(0, 30)), o);
      },
    }, {
      name: 'late-debit', weight: 2, ready: () => m.orders.some((o) => Model.permits(o)),
      run: async () => {
        // Rather one whose debt is about to be paid again: that is where it matters.
        const ended = m.orders.filter((x) => Model.permits(x));
        const paidAgain = ended.filter((x) => m.attempts(x).some((y) => y.state === 'PREPARED'));
        const o = pick(paidAgain.length > 0 ? paidAgain : ended);
        await observe(w, { assertion: 'EXECUTED', amount: o.amount.toString(), providerExecutionId: o.provider,
                           movementRef: `late-${uid()}`, authenticity: 'UNVERIFIED' });
        o.doubted = true;
      },
    }, {
      // An operation of its own: among all that can be sent, the few whose debt a debit has overtaken come too seldom.
      name: 'overtaken', weight: 5, ready: () => m.orders.some((o) => o.state === 'PREPARED' && m.othersOpen(o)),
      run: async () => {
        const o = pick(m.orders.filter((x) => x.state === 'PREPARED' && m.othersOpen(x)));
        await assert.rejects(w.gateway.call('commit_dispatch', [o.instruction]), OVERTAKEN);
        seen.push('stopped');
      },
    });
  }

  if (kind === 'players') {
    // Rather one that is still pending: that is where a fee can be taken from either money.
    const one = (from: Incoming[]): Incoming => {
      const pending = from.filter((c) => !c.released);
      return pick(pending.length > 0 && rnd() < 0.8 ? pending : from);
    };
    ops.push({
      name: 'collect', weight: 4, ready: () => true,
      run: async () => {
        const x = BigInt(int(1, 2000));
        m.incoming.push({ paid: await collect(w, x.toString(), false), amount: x, released: false, charges: [], refunded: 0n });
        m.post([['D', 'P110', x], ['C', 'M210', x]]);
      },
    }, {
      name: 'release', weight: 2, ready: () => m.incoming.length > 0,
      run: async () => {
        const c = one(m.incoming);
        const r = await w.recon.call<{ replayed: boolean }>('release_collection',
          [await releaseEvidence(w, c.paid.movementRef, c.amount.toString())]);
        assert.equal(r.replayed, c.released);
        if (c.released) return;
        // It is released whole, and then pays the fees that were taken while it was pending.
        const early = c.charges.filter((f) => f.pending);
        for (const f of early) m.charge(f, -1n);
        m.post([['D', 'P100', c.amount], ['D', 'M210', c.amount], ['C', 'P110', c.amount], ['C', 'M200', c.amount]]);
        for (const f of early) {
          f.pending = false;
          m.charge(f);
        }
        c.released = true;
      },
    }, {
      name: 'say-again', weight: 2, ready: () => m.incoming.length > 0,
      run: async () => {
        // The processor's statement shows the payment again. What was corrected is not what the books hold any more.
        const c = pick(m.incoming);
        const x = c.wrong !== undefined && rnd() < 0.5 ? c.wrong : c.amount;
        const again = w.recon.call<{ collection_id: string; replayed: boolean }>('recognize_collection',
          [await collectionStatement(w, c.paid, x.toString())]);
        if (x !== c.amount) {
          await assert.rejects(again, (e: { code?: string }) => e.code === 'VR409');
          seen.push('superseded');
          return;
        }
        const r = await again;
        assert.deepEqual([r.collection_id, r.replayed], [c.paid.collectionId, true]);
      },
    }, {
      name: 'charge', weight: 3, ready: () => m.incoming.some((c) => m.most(c) > 0n),
      run: async () => {
        const c = one(m.incoming.filter((x) => m.most(x) > 0n));
        const amount = BigInt(int(1, Math.min(60, Number(m.most(c)))));
        const recorded = await collectionFee(w, c.paid, amount.toString());
        assert.equal(recorded.result.outcome, 'FEE_RECORDED');
        // From the available money if that covers it, and otherwise from the pending money of its own payment.
        const f = { recorded, amount, pending: m.available() < amount };
        m.charge(f);
        c.charges.push(f);
        if (f.pending) seen.push('charged while pending');
      },
    }, {
      name: 'correct-fee', weight: 5, ready: () => m.incoming.some((c) => c.charges.length > 0),
      run: async () => {
        // The statement shows another fee, and two people correct it: it is taken back, and the right one is taken as if it came now.
        const c = one(m.incoming.filter((x) => x.charges.length > 0));
        const f = pick(c.charges);
        m.charge(f, -1n);
        const others = c.charges.filter((x) => x !== f);
        const amount = BigInt(int(1, Math.min(90, Number(m.most({ ...c, charges: others })))));
        if (amount !== f.amount) {
          await correct('propose_fee_correction',
            [await feeStatement(w, f.recorded, amount.toString()), 'the statement shows another fee', 600], 'approve_fee_correction');
          const pending = m.available() < amount;
          seen.push(pending === f.pending ? 'fee corrected'
            : pending ? 'fee moved to the pending money' : 'fee moved to the available money');
          Object.assign(f, { amount, pending });
        }
        m.charge(f);
      },
    }, {
      name: 'refund', weight: 5, ready: () => m.incoming.length > 0,
      run: async () => {
        // Rather one that can be given back, and no more of it than there is money: most others are refused.
        const spare = Number(m.available()) - 20;
        const able = spare > 0 && rnd() < 0.6 ? m.incoming.filter((x) => x.released && x.refunded < x.amount) : [];
        const c = pick(able.length > 0 ? able : m.incoming);
        const before = m.orders.filter((x) => x.of === c);
        const left = Number(c.amount - c.refunded);
        const amount = able.length > 0 ? BigInt(int(1, Math.min(left, spare)))
          : before.length > 0 && rnd() < 0.3 ? pick(before).amount : BigInt(int(1, rnd() < 0.2 ? left + 50 : Math.max(left, 1)));
        const cap = BigInt(int(0, 20));
        const request = [`idem-${uid()}`, `refund-${uid()}`, c.paid.collectionId, amount.toString(), cap.toString()];
        const why = m.refusals(c, amount, cap);
        if (why.size > 0) {
          await assert.rejects(w.api.call('accept_refund', request), (e: { code?: string }) => why.has(e.code ?? ''));
          seen.push('refund refused');
          return;
        }
        const r = await w.api.call<Accepted>('accept_refund', request);
        m.orders.push({ id: r.order_id, instruction: r.instruction_id, provider: r.provider_execution_id, amount, cap, request,
                        state: 'PREPARED', feeResolved: false, of: c });
        c.refunded += amount;
        const total = amount + cap;
        m.post([['D', 'P120', total], ['D', 'M200', total], ['C', 'P100', total], ['C', 'M220', total]]);
      },
    }, {
      // An operation of its own: a refund that is sent and that the processor then does not execute comes too seldom.
      name: 'refund-fails', weight: 3, ready: () => m.orders.some((o) => o.of && (o.state === 'PREPARED' || o.state === 'COMMITTED')),
      run: async () => {
        const o = pick(m.orders.filter((x) => x.of && (x.state === 'PREPARED' || x.state === 'COMMITTED')));
        if (o.state === 'PREPARED') await goesOut(o);
        await comesToNothing(o);
      },
    }, {
      name: 'correct-deposit', weight: 2, ready: () => m.deposits.length > 0,
      run: async () => {
        const d = pick(m.deposits);
        const x = BigInt(int(1, rnd() < 0.5 ? 60 : 700));
        if (x === d.amount) return;
        const corrected = correct<Corrected>('propose_prefund_correction', [d.journal,
          await observe(w, { source: 'STATEMENT', assertion: 'PREFUND_RECEIPT', amount: x.toString(), movementRef: d.movementRef }),
          'the statement shows another amount', 600], 'approve_prefund_correction');
        const less = d.amount - x;
        if (less > m.available()) {
          await assert.rejects(corrected, (e: { code?: string }) => e.code === 'VR402');
          seen.push('deposit spent');
          return;
        }
        d.journal = (await corrected).corrected_journal_id;
        d.amount = x;
        m.post([['C', 'P100', less], ['D', 'M200', less]]);
        seen.push('deposit corrected');
      },
    }, {
      name: 'correct-payout-fee', weight: 3, ready: () => m.orders.some((o) => o.fee),
      run: async () => {
        // It takes at most what was reserved for it and what the merchant has. More would stop the book.
        const o = pick(m.orders.filter((x) => x.fee));
        const f = o.fee!;
        const covered = f.amount + m.available();
        const amount = BigInt(int(1, Number(o.cap < covered ? o.cap : covered)));
        if (amount === f.amount) return;
        await correct('propose_fee_correction', [
          await observe(w, { source: 'STATEMENT', assertion: 'FEE', amount: amount.toString(), providerExecutionId: o.provider,
                             movementRef: f.movementRef }),
          'the statement shows another fee', 600], 'approve_fee_correction');
        const more = amount - f.amount;
        m.post([['D', 'M200', more], ['C', 'P100', more]]);
        f.amount = amount;
        seen.push('payout fee corrected');
      },
    }, {
      name: 'correct-payment', weight: 3, ready: () => m.incoming.length > 0,
      run: async () => {
        // The processor's statement shows that the player paid another amount, and two people correct it.
        const c = pick(m.incoming);
        const x = BigInt(int(1, rnd() < 0.5 ? 60 : 2500));
        if (x === c.amount) return;
        const corrected = correct('propose_collection_correction', [c.paid.collectionId,
          await collectionStatement(w, c.paid, x.toString()),
          c.released && x > c.amount ? await releaseEvidence(w, c.paid.movementRef, x.toString()) : null,
          'the statement shows another amount', 600], 'approve_collection_correction');
        // Not below what was given back of it or taken from it, and not by more than the merchant still has.
        const less = c.amount - x;
        if (x < c.refunded || (c.released ? less > m.available() : x < Model.charged(c))) {
          await assert.rejects(corrected, (e: { code?: string }) => e.code === 'VR402');
          seen.push('payment spent');
          return;
        }
        await corrected;
        const chart = c.released ? ['P100', 'M200'] as const : ['P110', 'M210'] as const;
        m.post([['C', chart[0], less], ['D', chart[1], less]]);
        c.wrong = c.amount;
        c.amount = x;
        seen.push('payment corrected');
      },
    });
  }

  for (let i = 0; i < STEPS; i++) {
    const ready = ops.filter((o) => o.ready());
    const total = ready.reduce((s, o) => s + o.weight, 0);
    let r = rnd() * total;
    const op = ready.find((o) => (r -= o.weight) < 0) ?? ready[ready.length - 1]!;
    steps.push(op.name);
    try {
      await op.run();
      assert.deepEqual(sorted(await nonZero(w.book)), m.nonZero());
    } catch (err) {
      // A new error, so the seed and steps reach the report: some errors keep their first message
      // in the stack that reporters print.
      throw new Error(`seed ${seed}, step ${i} (${steps.join(' > ')}): ${(err as Error).message}`, { cause: err });
    }
  }
  await assertBookIntegrity(w.book);
  for (const c of m.incoming) {
    const { amount, refunded, state } = await row(
      'SELECT amount::text, refund_allocated::text AS refunded, state FROM vr.collection WHERE collection_id = $1', [c.paid.collectionId]);
    assert.deepEqual([amount, refunded, state],
      [c.amount.toString(), c.refunded.toString(), c.released ? 'AVAILABLE' : 'PROVISIONAL']);
  }
  // What the merchant may know about each payment follows from the same history (0046, 0047), the permission to pay again too.
  for (const o of m.orders) {
    const s = await w.api.call<{ observed: { debited: string }; fee: { charged: string | null }; next_action: string;
                                 may_pay_again: boolean; attempts: string[] }>('payment_status', [o.id]);
    const next = m.next(o);
    assert.deepEqual([s.observed.debited, s.fee.charged !== null, s.next_action, s.may_pay_again, s.attempts],
      [o.state === 'EXECUTED' ? o.amount.toString() : '0', o.feeResolved, next, next === 'NEW_PAYMENT',
       m.attempts(o).map((x) => x.id)],
      `payment_status of a ${o.state} payment, seed ${seed}`);
  }
  return { steps, seen };
}

describe('model', () => {
  test(`${RUNS} seeded sequences of ${STEPS} commands match the abstract model step by step`, async () => {
    const coverage = new Map<string, number>();
    for (let i = 0; i < RUNS; i++) {
      const { steps } = await run(BASE_SEED + i);
      for (const s of steps) coverage.set(s, (coverage.get(s) ?? 0) + 1);
    }
    for (const name of ['prefund', 'accept', 'dispatch', 'execute', 'no-execution', 'fee', 'cancel', 'settle', 'discharge', 'come-back',
                        'freeze']) {
      assert.ok((coverage.get(name) ?? 0) > 0, `operation ${name} was exercised`);
    }
  });

  test(`${RUNS} seeded sequences of ${STEPS} commands that also pay again: the kernel permits another attempt at a debt exactly `
     + 'when the model does, stops one that was overtaken by a debit, and has a person look at an equal payment', async () => {
    const seen = new Set<string>();
    for (let i = 0; i < RUNS; i++) for (const s of (await run(BASE_SEED + i, 'reissues')).seen) seen.add(s);
    // The sequences of the default seed reach every case; those of another one may miss some.
    if (process.env.VR_MODEL_SEED === undefined) assert.deepEqual([...seen].sort(), ['alike', 'paid again', 'refused', 'stopped']);
  });

  test(`${RUNS} seeded sequences of ${STEPS} commands in which players pay: their payments are charged, released, corrected and refunded `
     + 'beside the payouts, and every balance is the one of the model', async () => {
    const seen = new Set<string>();
    for (let i = 0; i < RUNS; i++) for (const s of (await run(BASE_SEED + i, 'players')).seen) seen.add(s);
    if (process.env.VR_MODEL_SEED === undefined) {
      assert.deepEqual([...seen].sort(), ['charged while pending', 'deposit corrected', 'deposit spent', 'fee corrected',
        'fee moved to the available money', 'fee moved to the pending money', 'payment corrected', 'payment spent',
        'payout fee corrected', 'refund cancelled', 'refund not executed', 'refund refused', 'superseded']);
    }
  });
});
