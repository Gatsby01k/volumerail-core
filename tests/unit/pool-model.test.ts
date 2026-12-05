// A funding pool shared by several merchants, after the foundation's ADR §2 ("Count cash once;
// limit entitlements and shared backing together"). This is an abstract model only. Shared-pool SQL
// is a future profile that stays disabled in P0, and 0014 refuses a virtual allocation as a funding
// perimeter. The model states the rule a pooled implementation must keep. It also shows that
// per-merchant checks against a copied backing break that rule.
//
//   VR_POOL_SEED=<n>  reproduce a run      VR_POOL_RUNS=<n> / VR_POOL_STEPS=<n>  scale it

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const BASE_SEED = Number(process.env.VR_POOL_SEED ?? 20261206);
const RUNS = Number(process.env.VR_POOL_RUNS ?? 200);
const STEPS = Number(process.env.VR_POOL_STEPS ?? 60);
const MERCHANTS = 3;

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

type Step =
  | { op: 'credit'; m: number; amount: bigint }  // confirmed incoming funds: pool cash and the merchant's claim
  | { op: 'restrict'; amount: bigint }           // the holder restricts part of the pool's cash
  | { op: 'unrestrict'; amount: bigint }
  | { op: 'reserve'; m: number; amount: bigint }
  | { op: 'execute' }                            // the oldest hold leaves the pool
  | { op: 'cancel' };                            // the oldest hold is released unused

/** shared: one budget for the pool. copied: each merchant's book checks its own copy of it. */
type Check = 'shared' | 'copied';

class Pool {
  cash = 0n;
  restricted = 0n;
  readonly claims: bigint[] = Array.from({ length: MERCHANTS }, () => 0n);
  readonly holds: { m: number; amount: bigint }[] = [];
  readonly check: Check;

  constructor(check: Check) {
    this.check = check;
  }

  accessible(): bigint { return this.cash - this.restricted; }

  held(m?: number): bigint {
    return this.holds.filter((h) => m === undefined || h.m === m).reduce((sum, h) => sum + h.amount, 0n);
  }

  /** Applies a step. Returns false if it is refused. */
  apply(s: Step): boolean {
    switch (s.op) {
      case 'credit':
        this.cash += s.amount;
        this.claims[s.m]! += s.amount;
        return true;
      case 'restrict': {
        const x = s.amount < this.accessible() ? s.amount : this.accessible();
        this.restricted += x;
        return x > 0n;
      }
      case 'unrestrict': {
        const x = s.amount < this.restricted ? s.amount : this.restricted;
        this.restricted -= x;
        return x > 0n;
      }
      case 'reserve': {
        const entitlement = this.claims[s.m]! - this.held(s.m);
        const budget = this.accessible() - (this.check === 'shared' ? this.held() : this.held(s.m));
        if (s.amount > entitlement || s.amount > budget) return false;
        this.holds.push({ m: s.m, amount: s.amount });
        return true;
      }
      case 'execute': {
        const h = this.holds.shift();
        if (!h) return false;
        this.cash -= h.amount;
        this.claims[h.m]! -= h.amount;
        // A restriction cannot cover more cash than is left in the pool.
        if (this.restricted > this.cash) this.restricted = this.cash;
        return true;
      }
      case 'cancel':
        return this.holds.shift() !== undefined;
    }
  }

  /** The rule after a step, or what broke it. */
  broken(s: Step, applied: boolean): string | null {
    const claims = this.claims.reduce((sum, c) => sum + c, 0n);
    if (claims !== this.cash) return `the claims (${claims}) and the pool's cash (${this.cash}) differ`;
    if (this.cash < 0n) return `the pool's cash is negative (${this.cash})`;
    if (this.restricted < 0n || this.restricted > this.cash) return `the restriction (${this.restricted}) is outside the pool`;
    for (let m = 0; m < MERCHANTS; m++) {
      if (this.held(m) > this.claims[m]!) return `merchant ${m} holds ${this.held(m)} against a claim of ${this.claims[m]}`;
    }
    if (this.held() > this.cash) return `holds of ${this.held()} exceed the pool's cash of ${this.cash}`;
    if (s.op === 'reserve' && applied && this.held() > this.accessible()) {
      return `a reservation brought the holds to ${this.held()}, beyond the ${this.accessible()} accessible`;
    }
    return null;
  }
}

function randomStep(rnd: () => number): Step {
  const amount = BigInt(1 + Math.floor(rnd() * 100));
  const m = Math.floor(rnd() * MERCHANTS);
  const r = rnd();
  if (r < 0.25) return { op: 'credit', m, amount };
  if (r < 0.35) return { op: 'restrict', amount };
  if (r < 0.42) return { op: 'unrestrict', amount };
  if (r < 0.8) return { op: 'reserve', m, amount };
  if (r < 0.92) return { op: 'execute' };
  return { op: 'cancel' };
}

const show = (s: Step) => s.op + ('m' in s ? ` m${s.m}` : '') + ('amount' in s ? ` ${s.amount}` : '');

/** Runs one seeded sequence. Returns the first broken rule with its trace, or null. */
function run(check: Check, seed: number): string | null {
  const rnd = mulberry32(seed);
  const pool = new Pool(check);
  const trace: string[] = [];
  for (let i = 0; i < STEPS; i++) {
    const s = randomStep(rnd);
    const applied = pool.apply(s);
    trace.push(show(s) + (applied ? '' : ' (refused)'));
    const why = pool.broken(s, applied);
    if (why) return `seed ${seed}, step ${i + 1}: ${why}\n  ${trace.join(' > ')}`;
  }
  return null;
}

describe('shared funding pool (abstract model; the SQL profile stays disabled)', () => {
  test('the foundation\'s example: two claims of 70 on a pool of 140 with 40 restricted', () => {
    const example = (check: Check) => {
      const p = new Pool(check);
      p.apply({ op: 'credit', m: 0, amount: 70n });
      p.apply({ op: 'credit', m: 1, amount: 70n });
      p.apply({ op: 'restrict', amount: 40n });
      assert.equal(p.apply({ op: 'reserve', m: 0, amount: 70n }), true);
      return p;
    };
    // Reserving A's 70 leaves at most 30 of accessible pool capacity for B. B is still owed 70.
    const shared = example('shared');
    assert.equal(shared.apply({ op: 'reserve', m: 1, amount: 31n }), false);
    assert.equal(shared.apply({ op: 'reserve', m: 1, amount: 30n }), true);
    assert.deepEqual([shared.claims[1], shared.held(), shared.accessible()], [70n, 100n, 100n]);
    // A restriction neither erases B's claim nor lets A use B's entitlement.
    assert.equal(shared.apply({ op: 'reserve', m: 0, amount: 1n }), false);

    // Each book checking its own copy of the pool lets B reserve all 70: 140 held against 100.
    const copied = example('copied');
    const reserveB = { op: 'reserve', m: 1, amount: 70n } as const;
    assert.equal(copied.apply(reserveB), true);
    assert.match(copied.broken(reserveB, true) ?? '', /holds to 140, beyond the 100 accessible/);
  });

  test('seeded sequences keep claims, holds and the shared budget together; per-merchant checks of a copied '
     + 'backing break them', () => {
    for (let i = 0; i < RUNS; i++) {
      const broken = run('shared', BASE_SEED + i);
      assert.equal(broken, null, broken ?? undefined);
    }
    // The unsafe model must fail somewhere in the same runs: its counterexample is retained.
    let counterexample: string | null = null;
    for (let i = 0; i < RUNS && counterexample === null; i++) counterexample = run('copied', BASE_SEED + i);
    assert.ok(counterexample, 'per-merchant checks of a copied backing produced no counterexample');
    assert.match(counterexample, /beyond the \d+ accessible|exceed the pool's cash|cash is negative/);
  });
});
