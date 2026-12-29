// The certification of a processor: what its sandbox shows of the eight guarantees of contracts/integration.json,
// one probe for each. A probe speaks to the processor only through its adapter, so it also tries the adapter.
//
// A probe can only refute. HELD says that this trial found nothing against the guarantee, and no more. The answer
// YES also needs the processor's own document (RFI04, RFI05, RFI06 and RFI08 of the foundation); a refuted guarantee
// is NO whatever the document says, and one that nobody could try stays UNKNOWN.

import { createHash, randomUUID } from 'node:crypto';
import type { Adapter, Answer, Instruction, Observation, PlayerRequest, StatementExport, StatementLine } from '../../modules/execution/adapter.ts';
import { FakeProcessorV1 } from '../../adapters/fake-processor/v1.ts';
import { FakeProcessor, type Course, type Guarantee } from './fake-processor.ts';

export type Fate = 'executed' | 'rejected' | 'pending';

/** One account in a processor's sandbox. A real sandbox has reserved recipients or amounts for the fates. */
export interface Sandbox {
  adapter: Adapter;
  fund(amount: bigint): void;
  /** A payment of 10.00 that may cost 0.50 and will have this fate. */
  payment(fate: Fate, fee?: bigint): Instruction;
  /** A request for 10.00 to a player who pays it, refuses or takes some time. Left out if the processor asks nobody. */
  request?(fate: Fate): PlayerRequest;
  /** Asks the processor to cancel a payment that has not ended; whether it confirmed. Left out if it cannot be asked. */
  cancel?(providerExecutionId: string): Promise<boolean>;
  /** The callbacks since the last call, as the adapter reads them. */
  heard(): Observation[];
  /** Until everything that the processor began has ended. */
  later(): void;
}

export interface Finding {
  guarantee: Guarantee;
  result: 'HELD' | 'REFUTED' | 'NOT_TRIED';
  /** What was seen against it. */
  against: string[];
}

const START = '2026-01-01T00:00:00Z';
const now = (): string => new Date(Date.now() + 1).toISOString();
/** The lines that took the money of a payment and did not give it back. What was set aside comes back in the order in which it left. */
const debits = (s: StatementExport, p: Instruction): StatementLine[] => {
  const of = (event: StatementLine['event_type']): StatementLine[] =>
    s.lines.filter((l) => l.event_type === event && l.related_ref === p.provider_execution_id);
  return [...of('EXECUTED'), ...of('SET_ASIDE').slice(of('SET_ASIDE_RETURNED').length)];
};
const fees = (s: StatementExport, p: Instruction): bigint =>
  s.lines.reduce((n, l) => l.event_type === 'FEE' && l.related_ref === p.provider_execution_id ? n + BigInt(l.amount) : n, 0n);

const facts = (a: Answer): Observation[] => a.found ? a.observations : [];

/** The payments of a player that name a request, by their references. */
const paid = (said: Observation[], r: PlayerRequest): number => new Set(said.filter((o) =>
  o.assertion === 'COLLECTION_CREDIT' && o.provider_execution_id === r.provider_execution_id).map((o) => o.movement_ref)).size;

const PROBES: Record<Guarantee, (s: Sandbox) => Promise<string[] | null>> = {
  async SAME_REQUEST_ONCE(s) {
    const against: string[] = [];
    for (const fate of s.request ? ['executed', 'pending'] as const : []) {
      const r = s.request!(fate);
      for (let i = 0; i < 3; i++) await s.adapter.askPlayer(r);
      s.later();
      await s.adapter.askPlayer(r);
      s.later();
      const n = paid(s.heard(), r);
      if (n > 1) against.push(`one request to a player, sent 4 times, was paid ${n} times`);
    }
    for (const fate of ['executed', 'pending'] as const) {
      const p = s.payment(fate);
      for (let i = 0; i < 3; i++) await s.adapter.submit(p);
      s.later();
      await s.adapter.submit(p);
      s.later();
      const n = debits(await s.adapter.statement(START, now()), p).length;
      if (n > 1) against.push(`one request, sent 4 times, was executed ${n} times`);
    }
    return against;
  },

  async REJECTION_IS_FINAL(s) {
    const p = s.payment('rejected');
    await s.adapter.submit(p);
    const r = s.request?.('rejected');
    if (r) await s.adapter.askPlayer(r);
    const said = [...s.heard(), ...facts(await s.adapter.query(p.provider_execution_id)),
                  ...(r ? facts(await s.adapter.queryRequest(r.provider_execution_id)) : [])];
    const refused = (id: string): boolean => said.some((o) => o.assertion === 'NO_EXECUTION' && o.provider_execution_id === id);
    if (!refused(p.provider_execution_id) || (r && !refused(r.provider_execution_id))) return null;
    s.later();
    await s.adapter.submit(p);
    if (r) await s.adapter.askPlayer(r);
    s.later();
    const against: string[] = [];
    if (debits(await s.adapter.statement(START, now()), p).length > 0) against.push('a payment that was reported as rejected was executed');
    if (r && paid(s.heard(), r) > 0) against.push('a player who was reported to have refused has paid');
    return against;
  },

  async EXECUTION_IS_FINAL(s) {
    const against: string[] = [];
    const waits = s.payment('pending');
    await s.adapter.submit(waits);
    if ([...s.heard(), ...facts(await s.adapter.query(waits.provider_execution_id))].some((o) => o.assertion === 'EXECUTED')) {
      against.push('a payment that is only being processed was reported as executed');
    }
    const p = s.payment('executed');
    await s.adapter.submit(p);
    const said = [...s.heard(), ...facts(await s.adapter.query(p.provider_execution_id))]
      .filter((o) => o.assertion === 'EXECUTED' && o.provider_execution_id === p.provider_execution_id);
    if (said.length === 0) return null;
    s.later();
    const shown = debits(await s.adapter.statement(START, now()), p);
    if (!said.every((o) => shown.some((l) => l.movement_ref === o.movement_ref && l.amount === o.amount))) {
      against.push('a payment that was reported as executed is not in the statement');
    }
    return against;
  },

  async REFERENCE_IS_UNIQUE(s) {
    const against: string[] = [];
    s.fund(1000n);
    const said = s.heard();
    for (let i = 0; i < 3; i++) await s.adapter.submit(s.payment('executed', 5n));
    s.fund(2000n);
    said.push(...s.heard());
    const { lines } = await s.adapter.statement(START, now());
    if (new Set(lines.map((l) => l.movement_ref)).size < lines.length) against.push('two movements have the same reference');
    // A movement that the statement does not show at all is the statement's fault, not that of its reference. The line that set
    // the money of a payment aside is the one that a callback about its execution names.
    if (said.some((o) => o.provider_execution_id !== null && o.movement_ref !== null && lines.some((l) =>
      (l.event_type === 'SET_ASIDE' ? 'EXECUTED' : l.event_type) === o.assertion && l.related_ref === o.provider_execution_id
      && l.movement_ref !== o.movement_ref))) {
      against.push('a callback names a movement by another reference than the statement');
    }
    return against;
  },

  async FEE_IS_BOUNDED(s) {
    const against: string[] = [];
    for (const fate of ['executed', 'rejected'] as const) {
      const p = s.payment(fate, 50n);
      await s.adapter.submit(p);
      s.later();
      const taken = fees(await s.adapter.statement(START, now()), p);
      if (taken > BigInt(p.fee_cap)) against.push(`${taken} was taken for a payment (${fate}) that may cost ${p.fee_cap}`);
    }
    return against;
  },

  async STATEMENT_IS_COMPLETE(s) {
    const against: string[] = [];
    s.fund(5000n);
    const said = s.heard();
    const paid = Array.from({ length: 4 }, () => s.payment('executed', 5n));
    for (const p of paid) await s.adapter.submit(p);
    s.later();
    // What the processor still says when everything has ended.
    for (const p of paid) said.push(...facts(await s.adapter.query(p.provider_execution_id)));
    const to = now();
    const a = await s.adapter.statement(START, to);
    const b = await s.adapter.statement(START, to);
    const sum = a.lines.reduce((n, l) => l.direction === 'CREDIT' ? n + BigInt(l.amount) : n - BigInt(l.amount), BigInt(a.opening_balance));
    const counted = a.line_count === a.lines.length && sum === BigInt(a.closing_balance);
    const missing = said.filter((o) => o.movement_ref !== null && !a.lines.some((l) => l.movement_ref === o.movement_ref)).length;
    // A line that is missing is no breach as long as the totals tell.
    if (missing > 0 && counted) against.push(`${missing} movement(s) are missing and the totals do not tell`);
    if (JSON.stringify(a.lines) !== JSON.stringify(b.lines)) against.push('the same period was exported with other lines');
    return against;
  },

  async CANCELLATION_IS_FINAL(s) {
    if (!s.cancel) return null;
    const p = s.payment('pending');
    await s.adapter.submit(p);
    if (!await s.cancel(p.provider_execution_id)) return null;
    s.later();
    return debits(await s.adapter.statement(START, now()), p).length > 0 ? ['a payment whose cancellation was confirmed was executed'] : [];
  },

  // At once, and when everything has ended: since 0079 a payment that is not found can end, and its money is free.
  async LOOKUP_IS_CONSISTENT(s) {
    const against = new Set<string>();
    const taken: { id: string; player: boolean }[] = [];
    const look = async (): Promise<void> => {
      for (const { id, player } of taken) {
        if ((await (player ? s.adapter.queryRequest(id) : s.adapter.query(id))).found) continue;
        against.add(`a query did not find a request ${player ? 'to a player ' : ''}that the processor had taken`);
      }
    };
    for (const fate of ['pending', 'executed', 'rejected'] as const) {
      const p = s.payment(fate);
      if (await s.adapter.submit(p) === 'ACKNOWLEDGED') taken.push({ id: p.provider_execution_id, player: false });
      const r = s.request?.(fate);
      if (r && await s.adapter.askPlayer(r) === 'ACKNOWLEDGED') taken.push({ id: r.provider_execution_id, player: true });
      await look();
    }
    s.later();
    await look();
    return [...against];
  },
};

/** Tries every guarantee, each on an account of its own if `open` gives one. */
export async function certify(open: () => Sandbox): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const guarantee of Object.keys(PROBES) as Guarantee[]) {
    const against = await PROBES[guarantee](open());
    findings.push({ guarantee, result: against === null ? 'NOT_TRIED' : against.length ? 'REFUTED' : 'HELD', against: against ?? [] });
  }
  return findings;
}

/** What provisioning may record: YES only for what the processor also documents. */
export function answers(findings: readonly Finding[], documented: readonly Guarantee[]): Record<string, string> {
  return Object.fromEntries(findings.map((f) => [f.guarantee, f.result === 'REFUTED' ? 'NO'
    : f.result === 'HELD' && documented.includes(f.guarantee) ? 'YES' : 'UNKNOWN']));
}

/** A sandbox account of the fake processor. */
export function fakeSandbox(breaks: Guarantee[] = [], setsAside = false): Sandbox & { processor: FakeProcessor } {
  const account = `sandbox-${randomUUID()}`;
  const processor = new FakeProcessor(account, { breaks, setsAside });
  const player = 'a player of the sandbox';
  const payer_ref = createHash('sha256').update(player).digest('hex');
  const adapter = new FakeProcessorV1(processor, { account, asset: 'FIAT:GHS', keys: new Map(processor.keys), players: new Map([[payer_ref, player]]) });
  const fates = new Map<string, Course>();
  processor.usual = (id) => fates.get(id) ?? {};
  return {
    processor, adapter,
    fund: (amount) => { processor.deposit(amount); },
    payment: (fate, fee = 0n) => {
      const provider_execution_id = randomUUID();
      fates.set(provider_execution_id, { payment: fate, fee });
      return { instruction_id: randomUUID(), provider_execution_id, perimeter_id: randomUUID(), integration: adapter.integration,
               direction: 'PAYOUT', amount: '1000', fee_cap: '50', asset_id: 'FIAT:GHS', beneficiary_digest: '0'.repeat(64),
               method: 'TEST', authorization_epoch: 1, original_movement_ref: null };
    },
    request: (fate) => {
      const provider_execution_id = randomUUID();
      fates.set(provider_execution_id, { payment: fate });
      return { intent_id: randomUUID(), provider_execution_id, perimeter_id: randomUUID(), integration: adapter.integration,
               direction: 'COLLECTION', amount: '1000', asset_id: 'FIAT:GHS', method: 'TEST', payer_ref,
               open_until: new Date(Date.now() + 900_000).toISOString(), authorization_epoch: 1 };
    },
    cancel: async (id) => (await processor.request({ method: 'POST', path: `/v1/payouts/${id}/cancel` })).status === 200,
    heard: () => processor.callbacks().flatMap((d) => adapter.received(d.headers, d.body)),
    later: () => processor.later(),
  };
}
