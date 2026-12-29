// The adapter of the fake processor (tests/contract/fake-processor.ts), version 1 of its interface with the
// test pack. It is the first adapter held to contracts/integration.json, and the pattern for a real one. It
// can pay nobody: no host, no credential and no transport come with it.
//
// Every word of the processor that this file does not know means nothing: an unknown status is no result, an
// unknown event no evidence. Only a statement is different. A line of it that cannot be read is a movement
// that cannot be named, so the whole export is refused.

import { createHash } from 'node:crypto';
import { verifySignature } from '../../modules/notifications/signature.ts';
import {
  CannotLeave, type Adapter, type Answer, type Arrival, type Assertion, type Http, type HttpAnswer, type Instruction, type Observation,
  type PlayerRequest, type StatementExport, type StatementLine,
} from '../../modules/execution/adapter.ts';

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/** The processor writes amounts in whole currency with exactly two decimals; the kernel counts minor units. */
const MAJOR = /^(0|[1-9][0-9]{0,35})\.([0-9]{2})$/;
export function toMinor(major: unknown): string {
  const m = typeof major === 'string' ? MAJOR.exec(major) : null;
  if (!m) throw new Error('an amount of the processor is not in whole currency with two decimals');
  return (BigInt(m[1]!) * 100n + BigInt(m[2]!)).toString();
}
export function toMajor(minor: string): string {
  if (!/^(0|[1-9][0-9]{0,37})$/.test(minor)) throw new Error('an amount is a canonical string of minor units');
  const s = minor.padStart(3, '0');
  return `${s.slice(0, -2)}.${s.slice(-2)}`;
}
/** A balance can be below zero. */
const signedMinor = (major: unknown): string =>
  typeof major === 'string' && major.startsWith('-') && major !== '-0.00' ? `-${toMinor(major.slice(1))}` : toMinor(major);

type Json = Record<string, unknown>;
const parse = (body: string): Json | null => {
  try {
    const v: unknown = JSON.parse(body);
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Json : null;
  } catch {
    return null;
  }
};
const text = (v: unknown): string => {
  if (typeof v !== 'string' || v === '') throw new Error('the processor left out a field that this message needs');
  return v;
};
/** The request that a credit answers. The account may take payments that nobody asked for through the kernel, and such a name means
 *  nothing to it. */
const ours = (v: unknown): string | null =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v) ? v : null;

/** A line of a statement: what the kernel calls it, which way the money went, and what it refers to. */
const LINES = new Map<unknown, { event: StatementLine['event_type']; direction: 'CREDIT' | 'DEBIT'; related?: 'payoutId' | 'relatedId' }>([
  ['DEPOSIT', { event: 'PREFUND_RECEIPT', direction: 'CREDIT' }],
  ['COLLECTION', { event: 'COLLECTION_CREDIT', direction: 'CREDIT' }],
  ['COLLECTION_FEE', { event: 'COLLECTION_FEE', direction: 'DEBIT', related: 'relatedId' }],
  ['PAYOUT', { event: 'EXECUTED', direction: 'DEBIT', related: 'payoutId' }],
  ['RESERVE', { event: 'SET_ASIDE', direction: 'DEBIT', related: 'payoutId' }],
  ['RESERVE_RETURN', { event: 'SET_ASIDE_RETURNED', direction: 'CREDIT', related: 'payoutId' }],
  ['PAYOUT_FEE', { event: 'FEE', direction: 'DEBIT', related: 'payoutId' }],
  ['PAYOUT_RETURN', { event: 'EXECUTION_REVERSAL', direction: 'CREDIT', related: 'relatedId' }],
  ['SETTLEMENT', { event: 'SETTLEMENT', direction: 'DEBIT', related: 'relatedId' }],
  ['SETTLEMENT_RETURN', { event: 'SETTLEMENT_REVERSAL', direction: 'CREDIT', related: 'relatedId' }],
]);

export interface FakeProcessorOptions {
  /** The processor's name for the account, and its currency. */
  account: string;
  asset: 'FIAT:GHS';
  /** The keys that callbacks may be signed with, by their id; two during a rotation. */
  keys: ReadonlyMap<string, string | Buffer>;
  /** Whom the processor has to ask, by the digest that stands for the player in the kernel. */
  players?: { get(digest: string): string | undefined | Promise<string | undefined> };
  /** What the kernel calls whoever has paid: the digest under which `players` finds the same one. Otherwise the SHA-256 of who it is. */
  payer?(who: string): string;
  now?: () => Date;
}

export class FakeProcessorV1 implements Adapter {
  readonly integration = 'fake-processor/v1/test-pack';
  private readonly http: Http;
  private readonly o: FakeProcessorOptions;
  private readonly currency: string;

  constructor(http: Http, options: FakeProcessorOptions) {
    this.http = http;
    this.o = options;
    this.currency = options.asset.slice('FIAT:'.length);
  }

  private now(): Date {
    return this.o.now?.() ?? new Date();
  }

  private payer(who: string): string {
    return this.o.payer?.(who) ?? sha256(who);
  }

  /** It is written down as it would leave. */
  async obstacle(planned: Instruction | PlayerRequest): Promise<string | null> {
    try {
      if ('intent_id' in planned) await this.asking(planned); else this.paying(planned);
      return null;
    } catch (err) {
      if (err instanceof CannotLeave) return err.message;
      throw err;
    }
  }

  async submit(i: Instruction): Promise<Arrival> {
    return this.taken(await this.http.request({ method: 'POST', path: '/v1/payouts', body: this.paying(i) }), 'payoutId', i.provider_execution_id);
  }

  async askPlayer(r: PlayerRequest): Promise<Arrival> {
    const body = await this.asking(r);
    return this.taken(await this.http.request({ method: 'POST', path: '/v1/requests', body }), 'requestId', r.provider_execution_id);
  }

  private paying(i: Instruction): string {
    if (i.integration !== this.integration) throw new CannotLeave('this payment was written for another integration');
    if (i.asset_id !== this.o.asset) throw new CannotLeave('this payment is in another currency');
    return JSON.stringify({
      payoutId: i.provider_execution_id, kind: i.direction, amount: toMajor(i.amount), currency: this.currency,
      maxFee: toMajor(i.fee_cap), recipient: i.beneficiary_digest, method: i.method,
      ...(i.original_movement_ref === null ? {} : { refundOf: i.original_movement_ref }),
    });
  }

  private async asking(r: PlayerRequest): Promise<string> {
    if (r.integration !== this.integration) throw new CannotLeave('this request was written for another integration');
    if (r.asset_id !== this.o.asset) throw new CannotLeave('this request is in another currency');
    const payer = await this.o.players?.get(r.payer_ref);
    if (payer === undefined) throw new CannotLeave('nobody has told this adapter who the player is');
    return JSON.stringify({ requestId: r.provider_execution_id, amount: toMajor(r.amount), currency: this.currency, payer,
                            method: r.method, until: r.open_until });
  }

  /** Only the processor's own word about this request. An error may come from anywhere on the way, and the request may arrive after it. */
  private taken(a: HttpAnswer, name: 'payoutId' | 'requestId', id: string): Arrival {
    const said = a.status === 200 || a.status === 202 ? parse(a.body) : null;
    if (said?.[name] !== id) return 'UNKNOWN';
    if (said.status === 'ACCEPTED' || said.status === 'DUPLICATE_IGNORED') return 'ACKNOWLEDGED';
    return said.status === 'REJECTED' ? 'NOT_TAKEN' : 'UNKNOWN';
  }

  received(headers: Readonly<Record<string, string>>, body: string): Observation[] {
    const verdict = verifySignature(headers['x-signature'] ?? '', body, this.o.keys, Math.floor(this.now().getTime() / 1000));
    const event = parse(body);
    if (!event) return [];
    // What nobody proved is kept under a name made of its content, never under the one it claims.
    const name = verdict.ok ? `event:${text(event.eventId)}` : `unproved:${sha256(body)}`;
    try {
      return this.facts(event, name, 'CALLBACK', body, verdict.ok ? 'VERIFIED' : 'UNVERIFIED');
    } catch (err) {
      if (verdict.ok) throw err;
      return []; // a forgery that does not even hold together
    }
  }

  /** What the processor says about one thing by its name, or that it does not know this name. Nothing else is an answer: a 404 may also come from
   *  something on the way, or from an address that does not exist. */
  private async about(path: string, name: 'payoutId' | 'movementId' | 'requestId', id: string): Promise<{ body: string; said: Json | null }> {
    const { status, body } = await this.http.request({ method: 'GET', path: `${path}/${encodeURIComponent(id)}` });
    const said = parse(body);
    if (said?.[name] === id && status === 200) return { body, said };
    if (said?.[name] === id && status === 404 && said.status === 'NOT_FOUND') return { body, said: null };
    throw new Error('the processor said nothing about what it was asked');
  }

  async query(providerExecutionId: string): Promise<Answer> {
    const { body, said } = await this.about('/v1/payouts', 'payoutId', providerExecutionId);
    if (!said) return { found: false, raw_hash: sha256(body) };
    return { found: true, observations: this.facts({ ...said, type: 'payout' }, `query:${sha256(body)}`, 'STATUS_QUERY', body, 'VERIFIED') };
  }

  async queryCollection(movementRef: string): Promise<Answer> {
    const { body, said } = await this.about('/v1/collections', 'movementId', movementRef);
    if (!said) return { found: false, raw_hash: sha256(body) };
    // RELEASED is the only word that says that the money can be used.
    if (said.status !== 'RELEASED') return { found: true, observations: [] };
    return { found: true, observations: this.facts({ ...said, type: 'collection.released' }, `query:${sha256(body)}`, 'STATUS_QUERY',
                                                   body, 'VERIFIED') };
  }

  async queryRequest(providerExecutionId: string): Promise<Answer> {
    const { body, said } = await this.about('/v1/requests', 'requestId', providerExecutionId);
    if (!said) return { found: false, raw_hash: sha256(body) };
    return { found: true, observations: this.facts({ ...said, type: 'request' }, `query:${sha256(body)}`, 'STATUS_QUERY', body, 'VERIFIED') };
  }

  async statement(from: string, to: string): Promise<StatementExport> {
    const pages: { raw: string; page: Json }[] = [];
    let exportId: string | null = null;
    for (let n = 1, of = 1; n <= of; n++) {
      const q = new URLSearchParams({ from, to, page: String(n), ...(exportId === null ? {} : { export: exportId }) });
      const a = await this.http.request({ method: 'GET', path: `/v1/statement?${q}` });
      const page = a.status === 200 ? parse(a.body) : null;
      if (!page || page.format !== 'v1' || page.page !== n) throw new Error(`page ${n} of the statement did not come`);
      const first = pages[0]?.page ?? page;
      // The pages of one export agree on everything but their rows, or they are not of one export.
      for (const f of ['exportId', 'account', 'currency', 'from', 'to', 'opening', 'closing', 'rowCount', 'pageCount']) {
        if (page[f] !== first[f]) throw new Error(`the pages of the statement do not agree on ${f}`);
      }
      exportId = text(page.exportId);
      of = Number(page.pageCount);
      if (!Number.isSafeInteger(of) || of < 1 || of > 1000) throw new Error('the statement does not say how many pages it has');
      pages.push({ raw: a.body, page });
    }
    const head = pages[0]!.page;
    if (head.currency !== this.currency) throw new Error('the statement is in another currency');
    const rows = pages.flatMap(({ page }) => {
      if (!Array.isArray(page.rows)) throw new Error('a page of the statement has no rows');
      return page.rows as Json[];
    });
    const account_ref = text(head.account);
    const lines: StatementLine[] = [];
    const observations: Observation[] = [];
    for (const r of rows) {
      const kind = LINES.get(r.type);
      if (!kind) throw new Error('the statement has a line of a kind that this adapter does not know');
      const raw = JSON.stringify(r);
      const movement_ref = text(r.id);
      const amount = toMinor(r.amount);
      const related = kind.related && text(r[kind.related]);
      lines.push({ movement_ref, event_type: kind.event, direction: kind.direction, amount, occurred_at: text(r.time),
                   ...(related ? { related_ref: related } : {}) });
      // That a settlement left says nothing of its arrival: for that the kernel asks the bank. That the money of a payment was
      // set aside says nothing of its end.
      if (kind.event === 'SETTLEMENT' || kind.event === 'SET_ASIDE') continue;
      // It gives the money back when a payment has failed. For the books that is the end of the payment, and no movement.
      const assertion = kind.event === 'SET_ASIDE_RETURNED' ? 'NO_EXECUTION' : kind.event;
      const moved = assertion === 'NO_EXECUTION' ? { amount: null, movement_ref: null } : { amount, movement_ref };
      observations.push({
        source: 'STATEMENT', message_id: `line:${sha256(raw)}`, assertion, account_ref, asset_id: this.o.asset, ...moved,
        provider_execution_id: typeof r.payoutId === 'string' ? r.payoutId : null,
        related_movement_ref: typeof r.relatedId === 'string' ? r.relatedId : null,
        payer_ref: kind.event === 'COLLECTION_CREDIT' ? this.payer(text(r.payer)) : null, raw_hash: sha256(raw), authenticity: 'VERIFIED',
      });
    }
    return {
      export_ref: text(exportId), account_ref, asset_id: this.o.asset, schema_version: 'v1',
      period_from: text(head.from), period_to: text(head.to), opening_balance: signedMinor(head.opening),
      closing_balance: signedMinor(head.closing), line_count: Number(head.rowCount), page_count: pages.length,
      page_hashes: pages.map((p) => sha256(p.raw)), collected_at: this.now().toISOString(), authenticity: 'VERIFIED',
      lines, observations,
    };
  }

  /** The facts in a message about one payment, one credit or one request to a player. COMPLETED and FAILED are the only ends of a payment;
   *  PAID, DECLINED and EXPIRED those of a request. */
  private facts(m: Json, name: string, source: 'CALLBACK' | 'STATUS_QUERY', raw: string, authenticity: Observation['authenticity']):
    Observation[] {
    const facts: Observation[] = [];
    const add = (assertion: Assertion, f: Partial<Observation>): void => {
      if (m.currency !== this.currency) throw new Error('the message is in another currency');
      facts.push({
        source, message_id: facts.length === 0 ? name : `${name}:${assertion}`, assertion, account_ref: text(m.account),
        asset_id: this.o.asset, amount: null, movement_ref: null, provider_execution_id: null, related_movement_ref: null,
        payer_ref: null, raw_hash: sha256(raw), authenticity, ...f,
      });
    };
    switch (m.type) {
      case 'payout': {
        const about = { provider_execution_id: text(m.payoutId) };
        if (m.status === 'COMPLETED') add('EXECUTED', { ...about, amount: toMinor(m.amount), movement_ref: text(m.movementId) });
        else if (m.status === 'FAILED') add('NO_EXECUTION', about);
        else break;
        if (m.fee === undefined) break;
        const fee = toMinor(m.fee);
        add('FEE', { ...about, amount: fee, movement_ref: fee === '0' ? null : text(m.feeMovementId) });
        break;
      }
      case 'payout.returned':
        add('EXECUTION_REVERSAL', { provider_execution_id: text(m.payoutId), amount: toMinor(m.amount),
                                    movement_ref: text(m.movementId), related_movement_ref: text(m.relatedId) });
        break;
      case 'settlement.returned':
        add('SETTLEMENT_REVERSAL', { amount: toMinor(m.amount), movement_ref: text(m.movementId), related_movement_ref: text(m.relatedId) });
        break;
      case 'deposit':
        add('PREFUND_RECEIPT', { amount: toMinor(m.amount), movement_ref: text(m.movementId) });
        break;
      case 'collection':
        add('COLLECTION_CREDIT', { amount: toMinor(m.amount), movement_ref: text(m.movementId), payer_ref: this.payer(text(m.payer)),
                                   provider_execution_id: ours(m.requestId) });
        break;
      case 'request': {
        const provider_execution_id = ours(m.requestId);
        if (m.status === 'PAID') {
          add('COLLECTION_CREDIT', { amount: toMinor(m.amount), movement_ref: text(m.movementId), payer_ref: this.payer(text(m.payer)),
                                     provider_execution_id });
        } else if ((m.status === 'DECLINED' || m.status === 'EXPIRED') && provider_execution_id !== null) {
          add('NO_EXECUTION', { provider_execution_id });
        }
        break;
      }
      case 'collection.released': {
        // The fee first: once the money can be spent, a fee that nobody knew of may find it gone.
        const about = { related_movement_ref: text(m.movementId) };
        const fee = toMinor(m.fee);
        if (fee !== '0') add('COLLECTION_FEE', { ...about, amount: fee, movement_ref: text(m.feeMovementId) });
        add('COLLECTION_RELEASE', { ...about, amount: toMinor(m.amount) });
        break;
      }
      case 'collection.fee':
        add('COLLECTION_FEE', { amount: toMinor(m.amount), movement_ref: text(m.movementId), related_movement_ref: text(m.relatedId) });
        break;
      default:
    }
    return facts;
  }
}
