// Shared fixtures for the PostgreSQL acceptance tests.
//
// Every test builds its own tenants, books and logins: kernel tables are append-only, so tests
// isolate by identity, never by truncation. Commands run only through bound runtime logins.
// The superuser pool is used for two things only: creating test login roles (what an identity
// provider would do) and global read-only invariant checks that must see every tenant.

import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { purposeGroup, type Purpose } from '../../db/bootstrap.ts';
import { Kernel, KernelError, type KernelOptions } from '../../modules/finance/kernel.ts';
import { readState } from '../../scripts/db.ts';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const state = readState();
export const conn = { host: state.host, port: state.port, database: state.database };

export const admin = new pg.Pool({ ...conn, user: state.superuser, password: state.superPassword, max: 6 });
admin.on('error', () => undefined);

const kernels = new Set<Kernel>();
after(async () => {
  await Promise.allSettled([...kernels].map((k) => k.close()));
  await admin.end();
});

export const uid = (bytes = 6): string => randomBytes(bytes).toString('hex');
export const uuid = (): string => randomUUID();
export const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export const readJson = <T>(rel: string): T => JSON.parse(readFileSync(resolve(ROOT, rel), 'utf8')) as T;

export interface Login {
  name: string;
  password: string;
}

/** A fresh LOGIN role in one purpose group (what an identity provider would create). */
export async function createLogin(purpose: Purpose | null, attributes = ''): Promise<Login> {
  const name = `t_${purpose ?? 'none'}_${uid()}`;
  const password = uid(16);
  const inRole = purpose ? ` IN ROLE ${purposeGroup(purpose)}` : '';
  await admin.query(`CREATE ROLE ${name} LOGIN ${attributes} PASSWORD '${password}'${inRole}`);
  return { name, password };
}

export function kernelFor(login: Login, options: KernelOptions = {}, poolMax = 10, port = state.port): Kernel {
  const k = new Kernel({ ...conn, port, user: login.name, password: login.password, max: poolMax }, options);
  kernels.add(k);
  return k;
}

/** The first provisioner is bound by bootstrap (here: the superuser), with the same checks. */
export async function bindProvisioner(): Promise<Kernel> {
  const l = await createLogin('provisioning');
  await admin.query('SELECT vr.bind_login_checked($1, NULL, $2, NULL)', [l.name, 'provisioning']);
  return kernelFor(l);
}

let sharedProvisioner: Promise<Kernel> | undefined;
export const provisioner = (): Promise<Kernel> => (sharedProvisioner ??= bindProvisioner());

export async function bound(purpose: Purpose, tenant: string | null, person: string | null = null,
                            options: KernelOptions = {}, poolMax = 10): Promise<Kernel> {
  const prov = await provisioner();
  const l = await createLogin(purpose);
  await prov.call('prov_bind_login', [l.name, tenant, purpose, person]);
  return kernelFor(l, options, poolMax);
}

export async function person(label = 'person'): Promise<string> {
  return (await provisioner()).call<string>('prov_create_person', [`${label}-${uid()}`]);
}

export interface MerchantWorld {
  tenant: string;
  merchantParty: string;
  processorParty: string;
  recordingEntity: string;
  perimeter: string;
  book: string;
  asset: string;
  api: Kernel;
  gateway: Kernel;
  evidence: Kernel;
  recon: Kernel;
  ops: Kernel;
}

export async function merchantWorld(opts: { asset?: string; poolMax?: number; options?: KernelOptions } = {}): Promise<MerchantWorld> {
  const prov = await provisioner();
  const asset = opts.asset ?? 'FIAT:GHS';
  const s = uid();
  const recordingEntity = await prov.call<string>('prov_create_legal_entity', [`VolumeRail Test ${s}`, 'GH']);
  const merchantParty = await prov.call<string>('prov_create_party', ['MERCHANT', `Merchant ${s}`, null]);
  const processorParty = await prov.call<string>('prov_create_party', ['PROCESSOR', `Licensed Processor ${s}`, null]);
  const tenant = await prov.call<string>('prov_create_tenant', ['MERCHANT', `merchant-${s}`, merchantParty]);
  const perimeter = await prov.call<string>('prov_create_perimeter', [tenant, processorParty, `wallet-${s}`, asset]);
  const book = await prov.call<string>('prov_create_servicing_book', [tenant, recordingEntity, perimeter]);
  const opsPerson = await person('ops');
  const max = opts.poolMax ?? 10;
  const [api, gateway, evidence, recon, ops] = await Promise.all([
    bound('api', tenant, null, opts.options, max),
    bound('gateway', tenant, null, opts.options, max),
    bound('evidence', tenant, null, opts.options, max),
    bound('reconciliation', tenant, null, opts.options, max),
    bound('operations', tenant, opsPerson, opts.options, max),
  ]);
  return { tenant, merchantParty, processorParty, recordingEntity, perimeter, book, asset, api, gateway, evidence, recon, ops };
}

export interface PlatformWorld {
  tenant: string;
  recordingEntity: string;
  book: string;
  merchantParty: string;
  personA: string;
  personB: string;
  makerA: Kernel;
  makerA2: Kernel; // a second login of the same person A
  checkerB: Kernel;
}

export async function platformWorld(): Promise<PlatformWorld> {
  const prov = await provisioner();
  const s = uid();
  const recordingEntity = await prov.call<string>('prov_create_legal_entity', [`VolumeRail Corporate ${s}`, 'GH']);
  const merchantParty = await prov.call<string>('prov_create_party', ['MERCHANT', `Invoiced Merchant ${s}`, null]);
  const tenant = await prov.call<string>('prov_create_tenant', ['PLATFORM', `platform-${s}`, null]);
  const book = await prov.call<string>('prov_create_corporate_book', [tenant, recordingEntity, 'FIAT:GHS']);
  const personA = await person('finance-a');
  const personB = await person('finance-b');
  const [makerA, makerA2, checkerB] = await Promise.all([
    bound('finance', tenant, personA), bound('finance', tenant, personA), bound('finance', tenant, personB)]);
  return { tenant, recordingEntity, book, merchantParty, personA, personB, makerA, makerA2, checkerB };
}

// ---------------------------------------------------------------------------------------------
// Evidence and command helpers
// ---------------------------------------------------------------------------------------------

export interface ObservationInput {
  source?: 'CALLBACK' | 'STATUS_QUERY' | 'STATEMENT' | 'BANK';
  messageId?: string;
  assertion: string;
  amount?: string | null;
  movementRef?: string | null;
  providerExecutionId?: string | null;
  relatedMovementRef?: string | null;
  payerRef?: string | null;
  authenticity?: 'VERIFIED' | 'UNVERIFIED';
  asset?: string;
  perimeter?: string;
}

export async function observe(w: MerchantWorld, o: ObservationInput): Promise<string> {
  const messageId = o.messageId ?? `msg-${uid()}`;
  const r = await w.evidence.call<{ observation_id: string }>('record_observation', {
    p_source: o.source ?? 'CALLBACK',
    p_message_id: messageId,
    p_assertion: o.assertion,
    p_perimeter_id: o.perimeter ?? w.perimeter,
    p_asset_id: o.asset ?? w.asset,
    p_amount: o.amount ?? null,
    p_movement_ref: o.movementRef ?? null,
    p_provider_execution_id: o.providerExecutionId ?? null,
    p_related_movement_ref: o.relatedMovementRef ?? null,
    p_payer_ref: o.payerRef ?? null,
    p_raw_hash: sha(`${messageId}:${o.assertion}:${o.amount ?? ''}`),
    p_authenticity: o.authenticity ?? 'VERIFIED',
  });
  return r.observation_id;
}

export async function prefund(w: MerchantWorld, amount: string): Promise<string> {
  const obs = await observe(w, { assertion: 'PREFUND_RECEIPT', amount, movementRef: `prefund-${uid()}` });
  const r = await w.recon.call<{ journal_id: string }>('recognize_prefund', [obs]);
  return r.journal_id;
}

export async function collect(w: MerchantWorld, amount: string, release = true):
  Promise<{ collectionId: string; movementRef: string; payerRef: string }> {
  const movementRef = `collection-${uid()}`;
  const payerRef = sha(`payer-${uid()}`);
  const obs = await observe(w, { assertion: 'COLLECTION_CREDIT', amount, movementRef, payerRef });
  const r = await w.recon.call<{ collection_id: string }>('recognize_collection', [obs]);
  if (release) {
    const rel = await observe(w, { assertion: 'COLLECTION_RELEASE', amount, relatedMovementRef: movementRef });
    await w.recon.call('release_collection', [rel]);
  }
  return { collectionId: r.collection_id, movementRef, payerRef };
}

export async function beneficiary(w: MerchantWorld, method = 'MTN_MOMO_GH'): Promise<string> {
  const r = await w.api.call<{ beneficiary_version_id: string }>('register_beneficiary', [method, sha(`dest-${uid()}`)]);
  return r.beneficiary_version_id;
}

export interface Accepted {
  order_id: string;
  instruction_id: string;
  reservation_id: string;
  provider_execution_id: string;
  state: string;
  replayed: boolean;
  reserve_journal_id: string;
}

export interface PayoutInput {
  amount: string;
  feeCap?: string;
  beneficiary?: string;
  idemKey?: string;
  merchantRef?: string;
  holdSeconds?: number;
  kernel?: Kernel;
}

export async function payout(w: MerchantWorld, p: PayoutInput): Promise<Accepted> {
  const ben = p.beneficiary ?? (await beneficiary(w));
  return (p.kernel ?? w.api).call<Accepted>('accept_payout', [
    p.idemKey ?? `idem-${uid()}`, p.merchantRef ?? `ref-${uid()}`, w.book, p.amount, p.feeCap ?? '0', ben,
    p.holdSeconds ?? 900]);
}

/** T2 + send + transport acknowledgement. */
export async function dispatch(w: MerchantWorld, instructionId: string, outcome: 'ACKNOWLEDGED' | 'UNKNOWN' | null = 'ACKNOWLEDGED'):
  Promise<void> {
  await w.gateway.call('commit_dispatch', [instructionId]);
  await w.gateway.call('authorize_send', [instructionId]);
  if (outcome) await w.gateway.call('record_dispatch_outcome', [instructionId, outcome]);
}

export async function executed(w: MerchantWorld, providerExecutionId: string, amount: string,
                               opts: { movementRef?: string; source?: ObservationInput['source'] } = {}):
  Promise<Record<string, unknown>> {
  const obs = await observe(w, {
    assertion: 'EXECUTED', amount, providerExecutionId, movementRef: opts.movementRef ?? `exec-${uid()}`, source: opts.source,
  });
  return w.recon.call('recognize_execution', [obs]);
}

export async function notExecuted(w: MerchantWorld, providerExecutionId: string): Promise<Record<string, unknown>> {
  const obs = await observe(w, { assertion: 'NO_EXECUTION', providerExecutionId, source: 'STATUS_QUERY' });
  return w.recon.call('recognize_no_execution', [obs]);
}

export async function fee(w: MerchantWorld, providerExecutionId: string, amount: string): Promise<Record<string, unknown>> {
  const obs = await observe(w, {
    assertion: 'FEE', amount, providerExecutionId, movementRef: amount === '0' ? null : `fee-${uid()}`,
  });
  return w.recon.call('recognize_fee', [obs]);
}

// ---------------------------------------------------------------------------------------------
// Assertions and global reads (superuser, read-only)
// ---------------------------------------------------------------------------------------------

export async function rejectsWith(p: Promise<unknown>, code: string, message?: RegExp): Promise<Error & { code?: string }> {
  try {
    await p;
  } catch (err) {
    const e = err as Error & { code?: string };
    if (e.code === code && (!message || message.test(e.message))) return e;
    throw new assert.AssertionError({ message: `expected ${code}${message ? ` ${message}` : ''}, got ${e.code}: ${e.message}`,
                                      actual: e.code, expected: code });
  }
  assert.fail(`expected ${code}, but the command succeeded`);
}

export const isKernelError = (e: unknown, code?: string): boolean => e instanceof KernelError && (!code || e.code === code);

export async function balances(book: string): Promise<Record<string, bigint>> {
  const r = await admin.query<{ chart_code: string; balance: string }>(
    `SELECT a.chart_code, b.balance::text FROM vr.account a JOIN vr.account_balance b USING (account_id)
      WHERE a.book_id = $1`, [book]);
  return Object.fromEntries(r.rows.map((x) => [x.chart_code, BigInt(x.balance)]));
}

/** Non-zero balances only, for compact equality checks. */
export async function nonZero(book: string): Promise<Record<string, bigint>> {
  return Object.fromEntries(Object.entries(await balances(book)).filter(([, v]) => v !== 0n));
}

export type Line = [side: string, chart: string, amount: string];

export async function lines(journalId: string): Promise<Line[]> {
  const r = await admin.query<{ side: string; chart_code: string; amount: string }>(
    `SELECT e.side, a.chart_code, e.amount::text FROM vr.entry e JOIN vr.account a USING (account_id)
      WHERE e.journal_id = $1 ORDER BY e.line_no`, [journalId]);
  return r.rows.map((x) => [x.side, x.chart_code, x.amount]);
}

export async function journals(book: string, kind?: string): Promise<{ journal_id: string; journal_kind: string }[]> {
  const r = await admin.query<{ journal_id: string; journal_kind: string }>(
    `SELECT journal_id, journal_kind FROM vr.journal WHERE book_id = $1 AND ($2::text IS NULL OR journal_kind = $2)
      ORDER BY db_seq`, [book, kind ?? null]);
  return r.rows;
}

export async function row<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T> {
  const r = await admin.query<T>(sql, params);
  assert.equal(r.rowCount, 1, `expected one row for: ${sql}`);
  return r.rows[0]!;
}

export async function scalar<T = string>(sql: string, params: unknown[] = []): Promise<T> {
  const r = await admin.query(sql, params);
  return Object.values(r.rows[0] ?? {})[0] as T;
}

export async function outboxTypes(tenant: string, aggregateId?: string): Promise<string[]> {
  const r = await admin.query<{ event_type: string }>(
    `SELECT event_type FROM vr.outbox WHERE tenant_id = $1 AND ($2::uuid IS NULL OR aggregate_id = $2) ORDER BY outbox_id`,
    [tenant, aggregateId ?? null]);
  return r.rows.map((x) => x.event_type);
}

/**
 * Global ledger invariants for one book, recomputed from entries:
 *  - every journal has >= 2 lines and balances;
 *  - every balance projection equals the recomputation from its entries;
 *  - no protected (NONNEGATIVE) balance is negative;
 *  - debit-normal balances equal credit-normal balances in total (the book balances).
 */
export async function assertBookIntegrity(book: string): Promise<void> {
  const unbalanced = await admin.query(
    `SELECT j.journal_id FROM vr.journal j LEFT JOIN vr.entry e USING (journal_id) WHERE j.book_id = $1
      GROUP BY j.journal_id
     HAVING count(e.*) < 2 OR coalesce(sum(e.amount) FILTER (WHERE e.side = 'D'), 0)
                            <> coalesce(sum(e.amount) FILTER (WHERE e.side = 'C'), 0)`, [book]);
  assert.equal(unbalanced.rowCount, 0, `unbalanced journals: ${JSON.stringify(unbalanced.rows)}`);

  const drift = await admin.query(
    `SELECT a.chart_code, b.debit_total, b.credit_total, b.balance, x.d, x.c
       FROM vr.account a JOIN vr.account_balance b USING (account_id)
       LEFT JOIN (SELECT account_id, sum(amount) FILTER (WHERE side = 'D') AS d, sum(amount) FILTER (WHERE side = 'C') AS c
                    FROM vr.entry GROUP BY account_id) x USING (account_id)
      WHERE a.book_id = $1
        AND (b.debit_total <> coalesce(x.d, 0) OR b.credit_total <> coalesce(x.c, 0)
             OR b.balance <> CASE a.normal_side WHEN 'D' THEN coalesce(x.d, 0) - coalesce(x.c, 0)
                                                ELSE coalesce(x.c, 0) - coalesce(x.d, 0) END)`, [book]);
  assert.equal(drift.rowCount, 0, `balance projections differ from entries: ${JSON.stringify(drift.rows)}`);

  const negative = await admin.query(
    `SELECT a.chart_code, b.balance FROM vr.account a JOIN vr.account_balance b USING (account_id)
      WHERE a.book_id = $1 AND a.floor_policy = 'NONNEGATIVE' AND b.balance < 0`, [book]);
  assert.equal(negative.rowCount, 0, `negative protected balances: ${JSON.stringify(negative.rows)}`);

  const sides = await row<{ d: string; c: string }>(
    `SELECT coalesce(sum(b.balance) FILTER (WHERE a.normal_side = 'D'), 0)::text AS d,
            coalesce(sum(b.balance) FILTER (WHERE a.normal_side = 'C'), 0)::text AS c
       FROM vr.account a JOIN vr.account_balance b USING (account_id) WHERE a.book_id = $1`, [book]);
  assert.equal(sides.d, sides.c, 'debit-normal and credit-normal balances must be equal');
}

/** Run promises concurrently and split outcomes. */
export async function settle<T>(tasks: Promise<T>[]): Promise<{ ok: T[]; errors: (Error & { code?: string })[] }> {
  const r = await Promise.allSettled(tasks);
  return {
    ok: r.flatMap((x) => (x.status === 'fulfilled' ? [x.value] : [])),
    errors: r.flatMap((x) => (x.status === 'rejected' ? [x.reason as Error & { code?: string }] : [])),
  };
}
