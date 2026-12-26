// Property-based check against an abstract model. Seeded random command sequences (prefund,
// reserve, cancel, dispatch, execute, no-execution, fee, settle, discharge, freeze, replays) run
// against a real book; after every step the database balances must equal the model's, every
// refused command must be refused for the model's reason, and the ledger must stay consistent. A second set of
// sequences also pays payments again and hears of debits after the proof (0047).
//
//   VR_MODEL_SEED=<n>  reproduce a run      VR_MODEL_RUNS=<n> / VR_MODEL_STEPS=<n>  scale it

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  assertBookIntegrity, beneficiary, bound, commitSettlement, executed, fee, merchantWorld, nonZero, notExecuted, observe, person,
  prefund, reviewOf, scalar, uid,
  type Accepted, type MerchantWorld,
} from './harness.ts';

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
}

/** What payment_status says follows, by the model's state. */
const NEXT: Record<Order['state'], string> = {
  PREPARED: 'AWAIT_DISPATCH', COMMITTED: 'AWAIT_RESULT', EXECUTED: 'NONE', NOEXEC: 'NEW_PAYMENT', CANCELLED: 'NEW_PAYMENT',
};

class Model {
  readonly b = new Map<string, bigint>();
  readonly orders: Order[] = [];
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

  /** An equal payout may have been paid already. */
  alike(amount: bigint): boolean {
    return this.orders.some((x) => x.amount === amount && x.state !== 'PREPARED' && x.state !== 'EXECUTED' && !Model.permits(x));
  }

  next(o: Order): string {
    if (Model.permits(o) && this.othersOpen(o)) return this.attempts(o).some((x) => x.doubted) ? 'INVESTIGATE' : 'NONE';
    if (o.doubted) return 'INVESTIGATE';
    if (o.state === 'PREPARED') return this.othersOpen(o) ? 'CANCEL' : o.review === 'WAITS' ? 'APPROVE' : 'AWAIT_DISPATCH';
    return NEXT[o.state];
  }
}

const sorted = (o: Record<string, bigint>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));

async function run(seed: number, reissues = false): Promise<{ steps: string[]; seen: string[] }> {
  const rnd = mulberry32(seed);
  const int = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1));
  const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const w: MerchantWorld = await merchantWorld();
  const ben = await beneficiary(w);
  const m = new Model();
  const steps: string[] = [];
  const seen: string[] = [];
  let checker: Kernel | undefined;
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

  const ops: { name: string; weight: number; ready: () => boolean; run: () => Promise<void> }[] = [
    {
      name: 'prefund', weight: 2, ready: () => true,
      run: async () => {
        const x = BigInt(int(1, 3000));
        await prefund(w, x.toString());
        m.post([['D', 'P100', x], ['C', 'M200', x]]);
      },
    },
    {
      name: 'accept', weight: 5, ready: () => true,
      run: async () => {
        const amount = reissues && m.orders.length > 0 && rnd() < 0.4 ? pick(m.orders).amount : BigInt(int(1, 1500));
        await accept(amount, BigInt(int(0, 30)));
      },
    },
    {
      name: 'replay-accept', weight: 1, ready: () => m.orders.length > 0,
      run: async () => {
        const o = pick(m.orders);
        const r = await w.api.call<{ order_id: string; replayed: boolean }>('accept_payout', o.request);
        assert.deepEqual([r.order_id, r.replayed], [o.id, true]);
      },
    },
    {
      name: 'cancel', weight: 2, ready: () => m.orders.length > 0,
      run: async () => {
        const o = pick(m.orders);
        if (o.state === 'EXECUTED' || o.state === 'NOEXEC') {
          await assert.rejects(w.api.call('cancel_order', [o.id]), (e: { code?: string }) => e.code === 'VR412');
          return;
        }
        await w.api.call('cancel_order', [o.id]);
        if (o.state === 'PREPARED') {
          const total = o.amount + o.cap;
          m.post([['D', 'P100', total], ['D', 'M220', total], ['C', 'P120', total], ['C', 'M200', total]]);
          o.state = 'CANCELLED';
          o.feeResolved = true;
        }
      },
    },
    {
      name: 'dispatch', weight: 4, ready: () => m.orders.some((o) => o.state === 'PREPARED' || o.state === 'CANCELLED'),
      run: async () => {
        const overtaken = m.orders.filter((x) => x.state === 'PREPARED' && m.othersOpen(x));
        const o = pick(overtaken.length > 0 && rnd() < 0.5 ? overtaken
          : m.orders.filter((x) => x.state === 'PREPARED' || x.state === 'CANCELLED'));
        if (o.state === 'CANCELLED') {
          await assert.rejects(w.gateway.call('commit_dispatch', [o.instruction]), (e: { code?: string }) => e.code === 'VR412');
          return;
        }
        const refused = m.othersOpen(o) ? /another attempt at the same debt may have been paid/
          : o.review === 'WAITS' ? /needs a checker's approval/ : null;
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
        await w.gateway.call('commit_dispatch', [o.instruction]);
        await w.gateway.call('authorize_send', [o.instruction]);
        await w.gateway.call('record_dispatch_outcome', [o.instruction, rnd() < 0.5 ? 'ACKNOWLEDGED' : 'UNKNOWN']);
        m.post([['D', 'P130', o.amount], ['D', 'M220', o.amount], ['C', 'P120', o.amount], ['C', 'M230', o.amount]]);
        o.state = 'COMMITTED';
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
      run: async () => {
        const o = pick(m.orders.filter((x) => x.state === 'COMMITTED'));
        const r = await notExecuted(w, o.provider);
        assert.equal(r.outcome, 'NOT_EXECUTED');
        m.post([['D', 'P100', o.amount], ['D', 'M230', o.amount], ['C', 'P130', o.amount], ['C', 'M200', o.amount]]);
        o.state = 'NOEXEC';
      },
    },
    {
      name: 'fee', weight: 3, ready: () => m.orders.some((o) => (o.state === 'EXECUTED' || o.state === 'NOEXEC') && !o.feeResolved),
      run: async () => {
        const o = pick(m.orders.filter((x) => (x.state === 'EXECUTED' || x.state === 'NOEXEC') && !x.feeResolved));
        const actual = BigInt(int(0, Number(o.cap)));
        const r = await fee(w, o.provider, actual.toString());
        assert.equal(r.outcome, 'FEE_RESOLVED');
        const released = o.cap - actual;
        m.post([['D', 'M220', actual], ['C', 'P120', actual]]);
        m.post([['D', 'P100', released], ['D', 'M220', released], ['C', 'P120', released], ['C', 'M200', released]]);
        o.feeResolved = true;
      },
    },
    {
      name: 'settle', weight: 1, ready: () => m.get('P100') > 0n,
      run: async () => {
        const x = BigInt(int(1, Math.min(2000, Number(m.get('P100')))));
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
    for (const name of ['prefund', 'accept', 'dispatch', 'execute', 'no-execution', 'fee', 'cancel', 'settle', 'discharge', 'freeze']) {
      assert.ok((coverage.get(name) ?? 0) > 0, `operation ${name} was exercised`);
    }
  });

  test(`${RUNS} seeded sequences of ${STEPS} commands that also pay again: the kernel permits another attempt at a debt exactly `
     + 'when the model does, stops one that was overtaken by a debit, and has a person look at an equal payment', async () => {
    const seen = new Set<string>();
    for (let i = 0; i < RUNS; i++) for (const s of (await run(BASE_SEED + i, true)).seen) seen.add(s);
    // The sequences of the default seed reach every case; those of another one may miss some.
    if (process.env.VR_MODEL_SEED === undefined) assert.deepEqual([...seen].sort(), ['alike', 'paid again', 'refused', 'stopped']);
  });
});
