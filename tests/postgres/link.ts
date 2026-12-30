// A merchant's account at a processor with books of its own (tests/contract/fake-processor.ts), with everything in between as it would run:
// the sender with its notes, the adapter and the evidence worker. For tests that hold the kernel's books against the processor's.

import assert from 'node:assert/strict';
import type pg from 'pg';
import { FakeProcessorV1 } from '../../adapters/fake-processor/v1.ts';
import type { Observation, StatementExport } from '../../modules/execution/adapter.ts';
import { EvidenceWorker, type Taken } from '../../modules/execution/evidence.ts';
import {
  closeSends, send, sendRequest, type ClosedKey, type DispatchStore, type LastKey, type Left, type Receipt, type RequestSent, type Sent, type SentAs, type Step,
} from '../../modules/execution/sender.ts';
import { KernelError, type Kernel } from '../../modules/finance/kernel.ts';
import { FakeProcessor, type Guarantee } from '../contract/fake-processor.ts';
import {
  admin, adminFor, askPlayer, assertBookIntegrity, beneficiary, integrate, merchantWorld, nonZero, provisioner, scalar, sha, sleep,
  STATEMENTS_BEGIN, uid, worldIn, type Accepted, type Asked, type MerchantWorld,
} from './harness.ts';

/** The sender's notes, on storage of their own: they outlive the sender. */
export class Notes implements DispatchStore {
  readonly receipts = new Map<string, Receipt>();
  readonly keys = new Map<string, { key: string; used: boolean; refused?: boolean }[]>();
  /** Payments whose keys are closed for good. */
  readonly closed = new Set<string>();
  /** What has left, in the order in which it was written down for the first time. Notes of before 0077 have none. */
  sends: (Left & SentAs)[] = [];
  async keep(r: Receipt): Promise<void> {
    const kept = this.receipts.get(r.instruction_id);
    if (kept) assert.deepEqual(r, kept, 'a receipt never changes');
    this.receipts.set(r.instruction_id, r);
  }
  async lastKey(i: string): Promise<LastKey | null> {
    const keys = this.keys.get(i) ?? [];
    const last = keys.at(-1);
    return last ? { key: last.key, used: last.used, left: keys.some((k) => k.used), closed: this.closed.has(i) } : null;
  }
  async writeKey(i: string, key: string, last: string | null): Promise<boolean> {
    const keys = this.keys.get(i) ?? [];
    if (this.closed.has(i) || (keys.at(-1)?.key ?? null) !== last) return false;
    this.keys.set(i, [...keys, { key, used: false }]);
    return true;
  }
  async useKey(i: string, key: string, as: SentAs): Promise<boolean> {
    const k = this.keys.get(i)!.find((x) => x.key === key)!;
    if (k.used || this.closed.has(i)) return false;
    if (!this.sends.some((x) => x.id === i)) this.sends.push({ ...as, id: i });
    return k.used = true;
  }
  async notTaken(i: string, key: string): Promise<void> {
    this.keys.get(i)!.find((x) => x.key === key)!.refused = true;
  }
  async closeKeys(i: string): Promise<ClosedKey[]> {
    this.closed.add(i);
    return (this.keys.get(i) ?? []).map((k) => ({ key: k.key, arrives: k.used && !k.refused }));
  }
  async lastLeft(perimeter: string, most: number, skip = 0): Promise<Left[]> {
    const all = this.sends.filter((x) => x.perimeter_id === perimeter).map(({ kind, id, epoch }) => ({ kind, id, epoch }));
    const end = Math.max(0, all.length - skip);
    return all.slice(Math.max(0, end - most), end);
  }
}

export interface Link {
  w: MerchantWorld; db: pg.Pool; processor: FakeProcessor; adapter: FakeProcessorV1; worker: EvidenceWorker; notes: Notes;
  /** What was missing from the notes when a request left. */
  early: string[];
  /** The requests to players of this account, by the name under which the processor knows them. */
  asked: Map<string, string>;
  /** Who the players are, by the digest that stands for each. */
  players: Map<string, string>;
  /** What the sender had written down of a payment or a request, and of its sends under this name, is lost. */
  forget(id: string, name: string): void;
}

/** A merchant's account at a processor that breaks these guarantees, with these answers recorded about it. One that `setsAside` takes the
 *  money of a payment when the request arrives (0066). */
export async function link(o: { breaks?: Guarantee[]; setsAside?: boolean; answers?: Record<string, string>; database?: string } = {}): Promise<Link> {
  const w = await merchantWorld({ integrated: false, database: o.database });
  await integrate(await provisioner(o.database), w.processorParty, w.asset, { answers: o.answers });
  const db = o.database === undefined ? admin : adminFor(o.database);
  const account = await scalar<string>('SELECT processor_account_ref FROM vr.funding_perimeter WHERE perimeter_id = $1', [w.perimeter], db);
  const processor = new FakeProcessor(account, { breaks: o.breaks, setsAside: o.setsAside });
  const notes = new Notes();
  const early: string[] = [];
  const asked = new Map<string, string>();
  const players = new Map<string, string>();
  const left = new Map<string, number>();
  const adapter = new FakeProcessorV1({
    request: (r) => {
      if (r.method === 'POST') {
        const { payoutId, requestId } = JSON.parse(r.body!) as { payoutId?: string; requestId?: string };
        const name = (payoutId ?? requestId)!;
        // No money is held for a request to a player, and so it has no receipt.
        const noted = asked.get(name) ?? [...notes.receipts.values()].find((x) => x.provider_execution_id === name)?.instruction_id;
        left.set(name, (left.get(name) ?? 0) + 1);
        if (noted === undefined) early.push('its receipt was not kept');
        else if (notes.keys.get(noted)!.filter((k) => k.used).length < left.get(name)!) early.push('no key was marked as used for it');
      }
      return processor.request(r);
    },
  }, { account, asset: 'FIAT:GHS', keys: new Map(processor.keys), players });
  const forget = (id: string, name: string): void => {
    notes.keys.delete(id);
    notes.closed.delete(id);
    notes.receipts.delete(id);
    notes.sends = notes.sends.filter((x) => x.id !== id);
    left.delete(name);
  };
  return { w, db, processor, adapter, notes, early, asked, players, forget, worker: workerOf(w, account) };
}
export const workerOf = (w: MerchantWorld, account: string): EvidenceWorker =>
  new EvidenceWorker(w.evidence, w.recon, { perimeter_id: w.perimeter, account_ref: account });

/** The same account on the books of another database, at which the processor and the notes are what they were. */
export const on = async (c: Link, database: string): Promise<Link> => {
  const w = await worldIn(c.w, database);
  return { ...c, w, db: adminFor(database), worker: workerOf(w, c.processor.account) };
};
/** A recovery whose receipt store has listed these receipts. */
export const recovers = async (prov: Kernel, w: MerchantWorld, ...receipts: Receipt[]): Promise<{ epoch: number; outcomes: string[] }> => {
  const { recovery_id, recovery_epoch } = await prov.call<{ recovery_id: string; recovery_epoch: number }>('prov_begin_recovery', ['the primary was lost']);
  const told: string[] = [];
  for (const x of receipts) {
    told.push((await w.recon.call<{ outcome: string }>('reconstruct_dispatch', Object.fromEntries(Object.entries(x).map(([k, v]) => [`p_${k}`, v])))).outcome);
  }
  await prov.call('prov_complete_recovery_inventory', [recovery_id, receipts.length]);
  return { epoch: Number(recovery_epoch), outcomes: told };
};

export const said = (c: Link): Observation[] => c.processor.callbacks().flatMap((d) => c.adapter.received(d.headers, d.body));
/** Every callback that is due arrives. */
export const hear = (c: Link): Promise<Taken[]> => c.worker.take(said(c));
/** The worker asks about every payment that has not ended or whose fee is not known, and about money that cannot be used yet. */
export const ask = async (c: Link): Promise<Taken[]> => (await c.worker.ask(c.adapter)).taken;
const now = (): string => new Date().toISOString();
/** Everything until now, or since a time. A movement in the millisecond in which a statement ends is not in it, so the last one has to be over. */
export const exported = async (c: Link, from = STATEMENTS_BEGIN): Promise<StatementExport> => {
  while (now() <= (c.processor.movements.at(-1)?.time ?? '')) await sleep(1);
  return c.adapter.statement(from, now());
};
export const statement = async (c: Link, from?: string) => {
  const { lines, ...head } = await exported(c, from);
  return { lines, ...await c.worker.statement({ ...head, lines }, c.adapter) };
};
export const outcomes = (t: Taken[]): string[] => t.map((x) => `${x.assertion} ${x.outcome}`);
/** What a test does after a step of the sender. */
export type After = (s: Step | 'last key read') => void | Promise<void>;
const notesOf = (c: Link, after?: After): DispatchStore => ({
  keep: (r) => c.notes.keep(r), writeKey: (i, key, last) => c.notes.writeKey(i, key, last), useKey: (i, key, as) => c.notes.useKey(i, key, as),
  lastLeft: (perimeter, most, skip) => c.notes.lastLeft(perimeter, most, skip), notTaken: (i, key) => c.notes.notTaken(i, key),
  closeKeys: (i) => c.notes.closeKeys(i),
  lastKey: async (i) => {
    const last = await c.notes.lastKey(i);
    await after?.('last key read');
    return last;
  },
});
const inTime = async <T>(c: Link, sent: Promise<T>): Promise<T> => {
  try {
    return await sent;
  } finally {
    assert.deepEqual(c.early, [], 'a request left before the notes said that it may have');
  }
};
export const dispatched = (c: Link, p: Accepted, after?: After): Promise<Sent> =>
  inTime(c, send(c.w.gateway, c.adapter, notesOf(c, after), p.instruction_id, { after }));
/** The gateway closes a payment that nobody is to send any more. */
export const closes = (c: Link, instructionId: string, k: Kernel = c.w.gateway): Promise<Sent> => closeSends(k, c.notes, instructionId);
/** Provisioning has revoked the credentials of the account: the processor does not take what is still on its way. */
export const revoke = async (c: Link, prov: Kernel): Promise<void> => {
  c.processor.revoke();
  await prov.call('prov_record_revocation', [c.w.perimeter, 'the token was revoked in the dashboard of the processor']);
};
/** The merchant asks a player, whom the adapter knows. */
export const wants = async (c: Link, amount: string, o: { player?: string; seconds?: number; ref?: string; key?: string } = {}): Promise<Asked> => {
  const player = o.player ?? `player-${uid()}`;
  c.players.set(sha(player), player);
  const x = await askPlayer(c.w, { amount, payer: sha(player), seconds: o.seconds, ref: o.ref, key: o.key });
  c.asked.set(x.provider_execution_id, x.intent_id);
  return x;
};
export const asks = (c: Link, x: Asked, after?: After): Promise<RequestSent> =>
  inTime(c, sendRequest(c.w.gateway, c.adapter, notesOf(c, after), x.intent_id, { after }));
/** From here on the notes do not say what has left last, like those of before 0077. So nobody notices that the books were restored
 *  (restored-books.test.ts), and what is left is that the notes know of each payment and each request whether it may have left. */
export const unordered = (c: Link): void => { c.notes.sends = []; };
/** The sender died where the test let it. Anything else that went wrong is told as it is. */
export const died = (err: Error): boolean => {
  if (err.message !== 'died') throw err;
  return true;
};
export const pay = async (c: Link, amount: string, o: { cap?: string; again?: Accepted; ben?: string } = {}): Promise<Accepted> =>
  c.w.api.call<Accepted>('accept_payout', [`idem-${uid()}`, `ref-${uid()}`, c.w.book, amount, o.cap ?? '0',
    o.ben ?? await beneficiary(c.w), 900, o.again?.order_id ?? null]);
/** What the kernel would not do, or null if it did it. */
export const unless = async <T>(p: Promise<T>): Promise<T | null> => {
  try {
    return await p;
  } catch (err) {
    if (err instanceof KernelError && ['VR402', 'VR412', 'VR423'].includes(err.code)) return null;
    throw err;
  }
};
/** Every hold and every doubt is gone, and what the kernel has at the processor is what the processor has. */
export async function agrees(c: Link): Promise<void> {
  const b = await nonZero(c.w.book, c.db);
  assert.deepEqual(Object.keys(b).sort(), c.processor.balance === 0n ? [] : ['M200', 'P100']);
  assert.equal(b.P100 ?? 0n, c.processor.balance);
  await assertBookIntegrity(c.w.book, c.db);
}

/** Numbers between 0 and 1 that are the same for the same seed. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
