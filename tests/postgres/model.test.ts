// Property-based check against an abstract model. Seeded random command sequences (prefund,
// reserve, cancel, dispatch, execute, no-execution, fee, settle, discharge, freeze, replays) run
// against a real book; after every step the database balances must equal the model's, every
// refused command must be refused for the model's reason, and the ledger must stay consistent.
//
//   VR_MODEL_SEED=<n>  reproduce a run      VR_MODEL_RUNS=<n> / VR_MODEL_STEPS=<n>  scale it

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  assertBookIntegrity, beneficiary, commitSettlement, executed, fee, merchantWorld, nonZero, notExecuted, observe, prefund,
  uid,
  type MerchantWorld,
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
  key: string;
  ref: string;
  state: 'PREPARED' | 'COMMITTED' | 'EXECUTED' | 'NOEXEC' | 'CANCELLED';
  feeResolved: boolean;
  movementRef?: string;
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
}

const sorted = (o: Record<string, bigint>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));

async function run(seed: number): Promise<{ steps: string[] }> {
  const rnd = mulberry32(seed);
  const int = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1));
  const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const w: MerchantWorld = await merchantWorld();
  const ben = await beneficiary(w);
  const m = new Model();
  const steps: string[] = [];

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
        const amount = BigInt(int(1, 1500));
        const cap = BigInt(int(0, 30));
        const key = `idem-${uid()}`;
        const ref = `ref-${uid()}`;
        const total = amount + cap;
        const args = [key, ref, w.book, amount.toString(), cap.toString(), ben, 900];
        if (m.get('P100') < total || m.get('M200') < total) {
          await assert.rejects(w.api.call('accept_payout', args), (e: { code?: string }) => e.code === 'VR402');
          return;
        }
        const r = await w.api.call<{ order_id: string; instruction_id: string; provider_execution_id: string }>('accept_payout', args);
        m.orders.push({ id: r.order_id, instruction: r.instruction_id, provider: r.provider_execution_id, amount, cap, key, ref,
                        state: 'PREPARED', feeResolved: false });
        m.post([['D', 'P120', total], ['D', 'M200', total], ['C', 'P100', total], ['C', 'M220', total]]);
      },
    },
    {
      name: 'replay-accept', weight: 1, ready: () => m.orders.length > 0,
      run: async () => {
        const o = pick(m.orders);
        const r = await w.api.call<{ order_id: string; replayed: boolean }>('accept_payout',
          [o.key, o.ref, w.book, o.amount.toString(), o.cap.toString(), ben, 900]);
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
        const o = pick(m.orders.filter((x) => x.state === 'PREPARED' || x.state === 'CANCELLED'));
        if (o.state === 'CANCELLED') {
          await assert.rejects(w.gateway.call('commit_dispatch', [o.instruction]), (e: { code?: string }) => e.code === 'VR412');
          return;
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
  // What the merchant may know about each payment follows from the same history (0046), the permission to pay again too.
  for (const o of m.orders) {
    const s = await w.api.call<{ observed: { debited: string }; fee: { charged: string | null }; next_action: string;
                                 may_pay_again: boolean }>('payment_status', [o.id]);
    assert.deepEqual([s.observed.debited, s.fee.charged !== null, s.next_action, s.may_pay_again],
      [o.state === 'EXECUTED' ? o.amount.toString() : '0', o.feeResolved, NEXT[o.state], NEXT[o.state] === 'NEW_PAYMENT'],
      `payment_status of a ${o.state} payment, seed ${seed}`);
  }
  return { steps };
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
});
