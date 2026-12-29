// Shared fixtures for the PostgreSQL acceptance tests.
//
// Every test builds its own tenants, books and logins: kernel tables are append-only, so tests
// isolate by identity, never by truncation. Commands run only through bound runtime logins.
// The superuser pool is used for two things only: creating test login roles (what an identity
// provider would do) and global read-only invariant checks that must see every tenant.
// Fixtures default to the database in the state file. The restore exercise works on scratch
// copies of it (a primary, its backup) and passes their names explicitly.

import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createKernelDatabase, databaseAccessSql, purposeGroup, type Purpose } from '../../db/bootstrap.ts';
import { loadMigrations, migrate } from '../../db/migrate.ts';
import { scramVerifier } from '../../db/scram.ts';
import type { Question } from '../../modules/execution/evidence.ts';
import { type Command, Kernel, KernelError, type KernelOptions } from '../../modules/finance/kernel.ts';
import { readState } from '../../scripts/db.ts';
import { COMPLETE_STATEMENTS, EXECUTION_DAYS, FEE_DAYS, intentDays, ORDER_DAYS } from './history.ts';
import { cutShort } from './shown.ts';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const state = readState();
// Every session this process opens carries its name, so it can end its own sessions (and only
// those) on a database it is about to copy.
const APP = `vr-test-${process.pid}`;
export const conn = { host: state.host, port: state.port, database: state.database, application_name: APP };

// The administrator's sessions make the checks. A server that compiles costly queries does not do it for them: they would take longer
// and say nothing more. What the commands do about it is their own affair (0067).
// Somebody who gets no session within two minutes will get none: whoever holds them all waits for one more (D96). That is an error, or the
// run would never end.
const administrator = { ...conn, user: state.superuser, password: state.superPassword, options: '-c jit=off', connectionTimeoutMillis: 120_000 };
export const admin = new pg.Pool({ ...administrator, max: 6 });
admin.on('error', () => undefined);

// Cluster statements (roles, databases) run from the maintenance database, so creating a login
// opens no session on a database that a test may need to copy.
const server = new pg.Pool({ ...administrator, database: 'postgres', max: 2 });
server.on('error', () => undefined);

const kernels = new Map<string, Set<Kernel>>(); // by database
const admins = new Map<string, pg.Pool>([[state.database, admin]]);
const scratch = new Set<string>();
const held = new Set<() => void>(); // the commits that stopsAtCommit holds
after(async () => {
  // A test that failed may still hold one: its session would never end, and neither would the run.
  for (const release of held) release();
  for (const name of scratch) await dropDatabase(name).catch(() => undefined);
  await Promise.allSettled([...kernels.values()].flatMap((set) => [...set]).map((k) => k.close()));
  await Promise.allSettled([...admins.values(), server].map((p) => p.end()));
});

export const uid = (bytes = 6): string => randomBytes(bytes).toString('hex');
export const uuid = (): string => randomUUID();
export const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export const readJson = <T>(rel: string): T => JSON.parse(readFileSync(resolve(ROOT, rel), 'utf8')) as T;

export interface Login {
  name: string;
  password: string;
  /** What the server received instead of the password (db/scram.ts). */
  verifier: string;
}

/** A fresh LOGIN role in one purpose group (what an identity provider would create). */
export async function createLogin(purpose: Purpose | null, attributes = ''): Promise<Login> {
  const name = `t_${purpose ?? 'none'}_${uid()}`;
  const password = uid(16);
  const verifier = scramVerifier(password);
  const inRole = purpose ? ` IN ROLE ${purposeGroup(purpose)}` : '';
  await server.query(`CREATE ROLE ${name} LOGIN ${attributes} PASSWORD '${verifier}'${inRole}`);
  return { name, password, verifier };
}

export function kernelFor(login: Login, options: KernelOptions = {}, poolMax = 10, port = state.port,
                          database = state.database): Kernel {
  // The logins of a test that is over keep no sessions: a file has dozens of them, and several files run at a time.
  const k = new Kernel({ ...conn, port, database, user: login.name, password: login.password, max: poolMax, idleTimeoutMillis: 1_000 }, options);
  let set = kernels.get(database);
  if (!set) kernels.set(database, (set = new Set()));
  set.add(k);
  return k;
}

/** Superuser pool of another database (global read-only checks there). */
export function adminFor(database: string): pg.Pool {
  let pool = admins.get(database);
  if (!pool) {
    pool = new pg.Pool({ ...administrator, database, max: 4 });
    pool.on('error', () => undefined);
    admins.set(database, pool);
  }
  return pool;
}

/** The first provisioner is bound by bootstrap (here: the superuser), with the same checks. */
export async function bindProvisioner(database = state.database): Promise<Kernel> {
  const l = await createLogin('provisioning');
  await adminFor(database).query('SELECT vr.bind_login_checked($1, NULL, $2, NULL)', [l.name, 'provisioning']);
  return kernelFor(l, {}, 10, state.port, database);
}

const provisioners = new Map<string, Promise<Kernel>>();
export const provisioner = (database = state.database): Promise<Kernel> => {
  let p = provisioners.get(database);
  if (!p) provisioners.set(database, (p = bindProvisioner(database)));
  return p;
};

/** Every scope of an api login (0022, 0023). Only a person's login holds checker. */
export const ALL_SCOPES = ['checker', 'collection', 'payout', 'read'];
/** Every scope of an api login without a person, a service login: all but checker. */
export const SERVICE_SCOPES = ['collection', 'payout', 'read'];

/** A fresh login bound to one purpose. An api login gets every scope it may hold, as every api login could
 *  do everything before 0022: a person's login all four, a service login all but checker. The tests that
 *  are not about scopes pay out, refund, approve and read with it. */
export async function bound(purpose: Purpose, tenant: string | null, person: string | null = null,
                            options: KernelOptions = {}, poolMax = 10, database = state.database): Promise<Kernel> {
  const prov = await provisioner(database);
  const l = await createLogin(purpose);
  const scopes = purpose === 'api' ? [person === null ? SERVICE_SCOPES : ALL_SCOPES] : [];
  await prov.call('prov_bind_login', [l.name, tenant, purpose, person, ...scopes]);
  return kernelFor(l, options, poolMax, state.port, database);
}

/** A fresh api login bound with exactly these scopes, or, given null, bound without naming any. */
export async function apiKey(tenant: string, scopes: string[] | null, person: string | null = null,
                             options: KernelOptions = {}, database = state.database): Promise<Kernel> {
  const prov = await provisioner(database);
  const l = await createLogin('api');
  await prov.call('prov_bind_login', [l.name, tenant, 'api', person, ...(scopes === null ? [] : [scopes])]);
  return kernelFor(l, options, 10, state.port, database);
}

/** The id that stands for a login where its name may not be shown (0033). */
export const loginId = (k: Kernel, db: pg.Pool = admin): Promise<string> =>
  scalar<string>('SELECT login_id::text FROM vr.login_binding WHERE login_name = $1', [k.login], db);

/** A fresh login whose commands stop just before COMMIT until released: each holds its locks, and nobody sees what it did. */
export async function stopsAtCommit(purpose: Purpose, tenant: string | null, person: string | null = null,
                                    database = state.database):
  Promise<{ k: Kernel; atCommit: Promise<void>; release: () => void }> {
  let reached!: () => void;
  let release!: () => void;
  const atCommit = new Promise<void>((r) => { reached = r; });
  const gate = new Promise<void>((r) => { release = r; });
  held.add(release);
  const k = await bound(purpose, tenant, person, { beforeCommit: async () => { reached(); await gate; } }, 10, database);
  return { k, atCommit, release };
}

export async function person(label = 'person', database = state.database): Promise<string> {
  return (await provisioner(database)).call<string>('prov_create_person', [`${label}-${uid()}`]);
}

// ---------------------------------------------------------------------------------------------
// Scratch databases (restore exercise)
// ---------------------------------------------------------------------------------------------

const SCRATCH_PREFIX = /^vr_[a-z]{2,20}$/;

/** End this process's sessions on a database and wait until its pools have dropped them. */
export async function disconnect(database: string): Promise<void> {
  await server.query(
    'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND application_name = $2 AND pid <> pg_backend_pid()',
    [database, APP]);
  const pools = [...(kernels.get(database) ?? [])].map((k) => k.pool);
  const own = admins.get(database);
  if (own) pools.push(own);
  for (let i = 0; i < 250 && pools.some((p) => p.totalCount > 0); i++) await sleep(20);
  assert.ok(pools.every((p) => p.totalCount === 0), `sessions of ${database} did not end`);
}

/**
 * A copy of a database at this instant (CREATE DATABASE … TEMPLATE), dropped when the test file
 * ends. Copying a scratch database is what restoring a backup of it yields. Copying the database
 * under test (the default) gives a scratch kernel that runs exactly its functions and policies,
 * including an unsafe variant's edit. A template must be idle: this process's sessions on it end
 * first (its pools reconnect on next use); another process's session makes the copy fail.
 */
export async function copyDatabase(prefix: string, source = state.database): Promise<string> {
  if (!SCRATCH_PREFIX.test(prefix)) throw new Error(`invalid scratch database prefix ${prefix}`);
  const name = `${prefix}_${uid(4)}`;
  await disconnect(source);
  try {
    await server.query(`CREATE DATABASE ${name} TEMPLATE ${source} OWNER vr_owner`);
  } catch (err) {
    if ((err as { code?: string }).code === '55006') {
      throw new Error(`${source} is in use by another session, so it cannot be copied; run the PostgreSQL tests one file `
        + 'at a time (npm run test:pg does)', { cause: err });
    }
    throw err;
  }
  scratch.add(name);
  await adminFor(name).query(databaseAccessSql(name));
  return name;
}

/** A new scratch database as it was after one migration ('0029'): a test fills it and applies the later ones. Without a version it
 *  has all of them, and nothing else has ever happened in it. */
export async function databaseAt(prefix: string, version = loadMigrations().at(-1)!.version): Promise<string> {
  if (!SCRATCH_PREFIX.test(prefix)) throw new Error(`invalid scratch database prefix ${prefix}`);
  const files = loadMigrations().filter((f) => f.version <= version);
  if (files.at(-1)?.version !== version) throw new Error(`no migration ${version}`);
  const name = `${prefix}_${uid(4)}`;
  const dir = mkdtempSync(join(tmpdir(), 'vr-migrations-'));
  try {
    for (const f of files) writeFileSync(join(dir, `${f.version}_${f.name}.sql`), f.sql);
    await createKernelDatabase(state, name);
    scratch.add(name);
    await migrate({ ...conn, database: name, user: 'vr_migrator', password: state.migratorPassword, dir });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return name;
}

export async function dropDatabase(name: string): Promise<void> {
  if (!scratch.has(name)) throw new Error(`${name} is not a scratch database of this test file`);
  await Promise.allSettled([...(kernels.get(name) ?? [])].map((k) => k.close()));
  kernels.delete(name);
  provisioners.delete(name);
  await admins.get(name)?.end().catch(() => undefined);
  admins.delete(name);
  await server.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  scratch.delete(name);
}

/** Drops every scratch database that this test file has made so far. */
export async function dropScratch(): Promise<void> {
  for (const name of scratch) await dropDatabase(name);
}

/** A review threshold above every amount the tests pay: 10^37 minor units. */
const NO_REVIEW = `1${'0'.repeat(37)}`;
/** Velocity caps, of the book or per beneficiary, that no test reaches: 10^37 minor units and 10^9 payouts. */
const NO_CAPS: { amount: string; count: number; seconds?: number } = { amount: NO_REVIEW, count: 1_000_000_000 };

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

/** What a processor may guarantee (0048), as in contracts/integration.json. */
export const GUARANTEES = ['SAME_REQUEST_ONCE', 'REJECTION_IS_FINAL', 'EXECUTION_IS_FINAL', 'REFERENCE_IS_UNIQUE', 'FEE_IS_BOUNDED',
                           'STATEMENT_IS_COMPLETE', 'CANCELLATION_IS_FINAL', 'LOOKUP_IS_CONSISTENT'];
export const INTEGRATION = 'fake-processor/v1/test-pack';
export interface IntegrationVersion {
  integration_version_id: string; fund_holder_party_id: string; asset_id: string; version: number; integration: string;
  status: string; guarantees: Record<string, string>; resend_seconds: number | null; changed: boolean;
}
/** Records what is known of a processor. Unless the test says otherwise, it guarantees everything and is in force. */
export const integrate = (prov: Kernel, holder: string, asset: string, o: {
  integration?: string; inForce?: boolean; answers?: Record<string, string>; resendSeconds?: number | null; evidence?: string;
} = {}) => {
  const answers = { ...Object.fromEntries(GUARANTEES.map((g) => [g, 'YES'])), ...o.answers };
  return prov.call<IntegrationVersion>('prov_record_integration', [holder, asset, o.integration ?? INTEGRATION,
    o.inForce ?? true, answers,
    o.resendSeconds === undefined ? (answers.SAME_REQUEST_ONCE === 'YES' ? 86400 : null) : o.resendSeconds,
    o.evidence ?? `certification-${uid()}`]);
};

/** After an upgrade past 0048 nothing goes out before provisioning has recorded what is known of every processor. */
export async function integrateHolders(database: string): Promise<void> {
  const prov = await provisioner(database);
  const holders = await adminFor(database).query<{ holder: string; asset: string }>(
    'SELECT DISTINCT fund_holder_party_id AS holder, asset_id AS asset FROM vr.funding_perimeter ORDER BY 1, 2');
  for (const h of holders.rows) await integrate(prov, h.holder, h.asset);
}

export async function merchantWorld(opts: {
  asset?: string; poolMax?: number; options?: KernelOptions; database?: string;
  /** Whether provisioning has recorded the processor's integration (0048). */
  integrated?: boolean;
  /** The book's cooling period for a settlement destination change (0015); the kernel's default is 24 hours. */
  destinationCooling?: number;
  /** The book's payout review policy (0016): a payout of at least `from` needs a checker, and one of at least
   *  `newBeneficiaryFrom` to a beneficiary no checker has approved. 'default' keeps the kernel's, which reviews
   *  every payout. Unless a test names one, its world's payouts stay below both thresholds, as before 0016. */
  payoutReview?: { from: string; newBeneficiaryFrom: string } | 'default';
  /** The book's payout velocity caps (0017): payouts that need no checker take at most `amount` and `count`
   *  payouts within `seconds` (the kernel's default window is 24 hours). 'default' keeps the kernel's, 0 and 0,
   *  which reviews every payout. Unless a test names them, its world's payouts stay within caps no test
   *  reaches, as before 0017. */
  payoutVelocity?: { amount: string; count: number; seconds?: number } | 'default';
  /** The book's payout caps per beneficiary (0021): payouts that need no checker send at most `amount` and
   *  `count` payouts to one beneficiary within the window of the velocity caps. 'default' keeps the kernel's,
   *  0 and 0, which reviews every payout. Unless a test names them, its world's payouts stay within caps no
   *  test reaches, as before 0021. */
  beneficiaryVelocity?: { amount: string; count: number } | 'default';
  /** How long the book goes on without a complete statement, in seconds (0044): until the alert, and until nothing
   *  goes out. The kernel's default is two days and four. */
  statementLimits?: { alert: number; stop: number };
} = {}): Promise<MerchantWorld> {
  const database = opts.database ?? state.database;
  const prov = await provisioner(database);
  const asset = opts.asset ?? 'FIAT:GHS';
  const s = uid();
  const recordingEntity = await prov.call<string>('prov_create_legal_entity', [`VolumeRail Test ${s}`, 'GH']);
  const merchantParty = await prov.call<string>('prov_create_party', ['MERCHANT', `Merchant ${s}`, null]);
  const processorParty = await prov.call<string>('prov_create_party', ['PROCESSOR', `Licensed Processor ${s}`, null]);
  // Roles from the registry (0009): the merchant's service agreement and the processor's role as
  // fund holder, for the world's asset. ISO 4217 codes start with the country: FIAT:GHS -> GH.
  const jurisdiction = asset.slice(5, 7);
  await prov.call('prov_grant_party_role', [merchantParty, 'MERCHANT', asset, jurisdiction, `merchant-agreement-${s}`, null, null]);
  await prov.call('prov_grant_party_role', [processorParty, 'FUND_HOLDER', asset, jurisdiction, `processor-agreement-${s}`, null, null]);
  // What is known of the processor (0048): in a test's world every guarantee, unless the test says otherwise.
  // A database that a test has not migrated so far has no such record.
  if (opts.integrated !== false
      && await scalar<boolean>(`SELECT to_regclass('vr.integration_version') IS NOT NULL`, [], adminFor(database))) {
    await integrate(prov, processorParty, asset);
  }
  const tenant = await prov.call<string>('prov_create_tenant', ['MERCHANT', `merchant-${s}`, merchantParty]);
  // The perimeter is the merchant's direct enforceable claim at the processor (0014), the only
  // backing P0 accepts; the evidence stands for the processor's answer on funds (RFI02).
  const perimeter = await prov.call<string>('prov_create_perimeter',
    [tenant, processorParty, `wallet-${s}`, asset, 'ENFORCEABLE_CLAIM', `funds-answer-${s}`]);
  const review = opts.payoutReview ?? { from: NO_REVIEW, newBeneficiaryFrom: NO_REVIEW };
  const velocity = opts.payoutVelocity ?? NO_CAPS;
  const perBeneficiary = opts.beneficiaryVelocity ?? NO_CAPS;
  const book = await prov.call<string>('prov_create_servicing_book', {
    p_tenant_id: tenant, p_recording_entity_id: recordingEntity, p_perimeter_id: perimeter,
    ...(opts.destinationCooling === undefined ? {} : { p_destination_cooling_seconds: opts.destinationCooling }),
    ...(review === 'default' ? {} : { p_payout_review_from: review.from, p_new_beneficiary_review_from: review.newBeneficiaryFrom }),
    ...(velocity === 'default' ? {} : {
      p_payout_velocity_amount: velocity.amount, p_payout_velocity_count: velocity.count,
      ...(velocity.seconds === undefined ? {} : { p_payout_velocity_seconds: velocity.seconds }),
    }),
    ...(perBeneficiary === 'default' ? {} : {
      p_beneficiary_velocity_amount: perBeneficiary.amount, p_beneficiary_velocity_count: perBeneficiary.count,
    }),
    ...(opts.statementLimits === undefined ? {} : {
      p_statement_alert_seconds: opts.statementLimits.alert, p_statement_stop_seconds: opts.statementLimits.stop,
    }),
  });
  return { tenant, merchantParty, processorParty, recordingEntity, perimeter, book, asset,
           ...(await worldLogins(tenant, database, opts.options, opts.poolMax)) };
}

/** Another account of the merchant at the processor, with its own book: what happens there happens in this world. */
export async function anotherAccount(w: MerchantWorld, o: { asset?: string; prov?: Kernel } = {}): Promise<MerchantWorld> {
  const prov = o.prov ?? await provisioner();
  const asset = o.asset ?? w.asset;
  if (asset !== w.asset) {
    for (const [party, role] of [[w.merchantParty, 'MERCHANT'], [w.processorParty, 'FUND_HOLDER']]) {
      await prov.call('prov_grant_party_role', [party, role, asset, asset.slice(5, 7), `agreement-${uid()}`, null, null]);
    }
    await integrate(prov, w.processorParty, asset);
  }
  const perimeter = await prov.call<string>('prov_create_perimeter',
    [w.tenant, w.processorParty, `wallet-${uid()}`, asset, 'ENFORCEABLE_CLAIM', `funds-answer-${uid()}`]);
  const book = await prov.call<string>('prov_create_servicing_book', [w.tenant, w.recordingEntity, perimeter]);
  return { ...w, asset, perimeter, book };
}

/** Fresh runtime logins for one tenant. In a restored copy, these stand for the new credentials
 *  that replace the old gateway's and workers'. */
async function worldLogins(tenant: string, database: string, options: KernelOptions = {}, poolMax = 10):
  Promise<Pick<MerchantWorld, 'api' | 'gateway' | 'evidence' | 'recon' | 'ops'>> {
  const opsPerson = await person('ops', database);
  const [api, gateway, evidence, recon, ops] = await Promise.all([
    bound('api', tenant, null, options, poolMax, database),
    bound('gateway', tenant, null, options, poolMax, database),
    bound('evidence', tenant, null, options, poolMax, database),
    bound('reconciliation', tenant, null, options, poolMax, database),
    bound('operations', tenant, opsPerson, options, poolMax, database),
  ]);
  return { api, gateway, evidence, recon, ops };
}

/** The same tenant, book and perimeter, served from another database (a restored copy). */
export async function worldIn(w: MerchantWorld, database: string): Promise<MerchantWorld> {
  return { ...w, ...(await worldLogins(w.tenant, database)) };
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

export async function platformWorld(database = state.database): Promise<PlatformWorld> {
  const prov = await provisioner(database);
  const s = uid();
  const recordingEntity = await prov.call<string>('prov_create_legal_entity', [`VolumeRail Corporate ${s}`, 'GH']);
  const merchantParty = await prov.call<string>('prov_create_party', ['MERCHANT', `Invoiced Merchant ${s}`, null]);
  const tenant = await prov.call<string>('prov_create_tenant', ['PLATFORM', `platform-${s}`, null]);
  const book = await prov.call<string>('prov_create_corporate_book', [tenant, recordingEntity, 'FIAT:GHS']);
  return { tenant, recordingEntity, book, merchantParty, ...(await financeFor(tenant, database)) };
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

/** Finance logins of one tenant: person A twice (two logins, one approver) and person B. */
export interface FinancePair { personA: string; personB: string; makerA: Kernel; makerA2: Kernel; checkerB: Kernel }

export async function financeFor(tenant: string, database = state.database): Promise<FinancePair> {
  const personA = await person('finance-a', database);
  const personB = await person('finance-b', database);
  const login = (p: string) => bound('finance', tenant, p, {}, 10, database);
  const [makerA, makerA2, checkerB] = await Promise.all([login(personA), login(personA), login(personB)]);
  return { personA, personB, makerA, makerA2, checkerB };
}

/** A prefund recognised from a callback, then contradicted by the processor's statement line for the
 *  same movement (0010). */
export interface ContradictedPrefund { journalId: string; movementRef: string; callback: string; statement: string }

export async function contradictedPrefund(w: MerchantWorld, amount: string, statementAmount: string):
  Promise<ContradictedPrefund> {
  const movementRef = `prefund-${uid()}`;
  const callback = await observe(w, { assertion: 'PREFUND_RECEIPT', amount, movementRef });
  const r = await w.recon.call<{ journal_id: string }>('recognize_prefund', [callback]);
  const statement = await observe(w, { source: 'STATEMENT', assertion: 'PREFUND_RECEIPT', amount: statementAmount, movementRef });
  return { journalId: r.journal_id, movementRef, callback, statement };
}

export interface Correction { proposal_id: string; payload_digest: string; amount: string; corrected_amount: string }
export interface Corrected { corrected_journal_id: string; reversal_journal_id: string; amount: string; corrected_amount: string }

/** The same, corrected to the statement's amount by two people. */
export async function correctedPrefund(w: MerchantWorld, amount: string, statementAmount: string, f?: FinancePair):
  Promise<ContradictedPrefund & Corrected & { proposalId: string }> {
  const fin = f ?? await financeFor(w.tenant);
  const c = await contradictedPrefund(w, amount, statementAmount);
  const prop = await fin.makerA.call<Correction>('propose_prefund_correction',
    [c.journalId, c.statement, 'the statement shows another amount', 600]);
  const r = await fin.checkerB.call<Corrected>('approve_prefund_correction', [prop.proposal_id, prop.payload_digest]);
  return { ...c, ...r, proposalId: prop.proposal_id };
}

/** A settlement destination proposal and its approval (0011). */
export interface DestinationProposal {
  proposal_id: string; payload_digest: string; expires_at: string; destination_version: number; replaces_version: number | null;
}
export interface Destination {
  destination_id: string; version: number; book_id: string; digest: string; country: string;
  /** The cooling the version waits after its approval (0015), and when it takes effect. */
  cooling_seconds: number; usable_from: string;
}

export const proposeDestination = (k: Kernel, book: string, digest = sha(`bank-account-${uid()}`), country = 'GH',
                                   ttlSeconds = 600): Promise<DestinationProposal> =>
  k.call<DestinationProposal>('propose_settlement_destination',
    [book, digest, country, `bank-ownership-letter-${uid()}`, 'the merchant\'s settlement account', ttlSeconds]);

/** A bank destination for the book's settlements, proposed by finance person A and approved by person B. */
export async function approveDestination(w: MerchantWorld, f?: FinancePair, digest = sha(`bank-account-${uid()}`),
                                         country = 'GH'): Promise<Destination> {
  const fin = f ?? await financeFor(w.tenant);
  const prop = await proposeDestination(fin.makerA, w.book, digest, country);
  const r = await fin.checkerB.call<Omit<Destination, 'digest' | 'country'>>('approve_settlement_destination',
    [prop.proposal_id, prop.payload_digest]);
  return { ...r, digest, country };
}

/** Waits, by the database's clock, until a settlement destination version has cooled (0015). */
export async function cooled(d: { destination_id: string }): Promise<void> {
  const ms = await scalar<number>(
    `SELECT ceil(greatest(0, extract(epoch FROM vr.destination_usable_from(d) - clock_timestamp())) * 1000)::int
       FROM vr.settlement_destination d WHERE destination_id = $1`, [d.destination_id]);
  if (ms > 0) await sleep(ms + 50);
}

const destinations = new WeakMap<MerchantWorld, Promise<Destination>>();

/** The world's settlement destination, approved once per world. */
export function settlementDestination(w: MerchantWorld): Promise<Destination> {
  let d = destinations.get(w);
  if (!d) destinations.set(w, (d = approveDestination(w)));
  return d;
}

/** What every proposal command returns, and every decision on it names. */
export interface Proposed { proposal_id: string; payload_digest: string }

/** A correction of a fresh prefund that the processor's statement contradicts (0010). */
export async function proposeCorrection(w: MerchantWorld, k: Kernel): Promise<Proposed> {
  const c = await contradictedPrefund(w, '1000', '900');
  return k.call<Proposed>('propose_prefund_correction', [c.journalId, c.statement, 'the statement shows another amount', 600]);
}

/** A reversal of a fresh, unpaid invoice (0005). */
export async function proposeReversal(pw: PlatformWorld): Promise<Proposed & { invoice_id: string }> {
  const inv = await pw.makerA.call<{ invoice_id: string }>('issue_service_invoice',
    [`inv-${uid()}`, pw.book, pw.merchantParty, '500']);
  const p = await pw.makerA.call<Proposed>('propose_invoice_reversal',
    [inv.invoice_id, 'issued against the wrong contract', `ticket-${uid()}`, 600]);
  return { ...p, invoice_id: inv.invoice_id };
}
/** A credit note for a fresh invoice of 500 with 300 paid (0037): 250, of which 200 is still unpaid and 50 is owed back. */
export async function proposeCreditNote(pw: PlatformWorld): Promise<Proposed & { invoice_id: string }> {
  const inv = await pw.makerA.call<{ invoice_id: string }>('issue_service_invoice',
    [`inv-${uid()}`, pw.book, pw.merchantParty, '500']);
  await pw.makerA.call('record_invoice_payment', [`pay-${uid()}`, inv.invoice_id, '300', `bank-credit-${uid()}`]);
  const p = await pw.makerA.call<Proposed>('propose_credit_note',
    [inv.invoice_id, '250', 'charged at the wrong rate', `ticket-${uid()}`, 600]);
  return { ...p, invoice_id: inv.invoice_id };
}
export const creditedTotal = (invoiceId: string, db: pg.Pool = admin): Promise<string> =>
  scalar<string>('SELECT credited_total::text FROM vr.service_invoice WHERE invoice_id = $1', [invoiceId], db);
export const invoiceState = (invoiceId: string, db: pg.Pool = admin): Promise<string> =>
  scalar<string>('SELECT state FROM vr.service_invoice WHERE invoice_id = $1', [invoiceId], db);

/** Payout limits a book can raise (0018, 0021), a world whose book has them, and a proposal of others. */
export interface PayoutLimits {
  payout_review_from: string; new_beneficiary_review_from: string; payout_velocity_amount: string;
  payout_velocity_count: number; payout_velocity_seconds: number; beneficiary_velocity_amount: string;
  beneficiary_velocity_count: number;
  /** Since 0044: how long the book goes on without a complete statement before the alert, and before nothing goes out. */
  statement_alert_seconds: number; statement_stop_seconds: number;
}
export const PAYOUT_LIMITS: PayoutLimits = {
  payout_review_from: '1000000', new_beneficiary_review_from: '500000', payout_velocity_amount: '10000',
  payout_velocity_count: 10, payout_velocity_seconds: 3600, beneficiary_velocity_amount: '1000000000',
  beneficiary_velocity_count: 1000, statement_alert_seconds: 172_800, statement_stop_seconds: 345_600,
};
export const limitsWorld = (database = state.database): Promise<MerchantWorld> => merchantWorld({
  database,
  payoutReview: { from: PAYOUT_LIMITS.payout_review_from, newBeneficiaryFrom: PAYOUT_LIMITS.new_beneficiary_review_from },
  payoutVelocity: { amount: PAYOUT_LIMITS.payout_velocity_amount, count: PAYOUT_LIMITS.payout_velocity_count,
                    seconds: PAYOUT_LIMITS.payout_velocity_seconds },
  beneficiaryVelocity: { amount: PAYOUT_LIMITS.beneficiary_velocity_amount, count: PAYOUT_LIMITS.beneficiary_velocity_count },
});
const limitArgs = (book: string, l: PayoutLimits) => [book, l.payout_review_from, l.new_beneficiary_review_from,
  l.payout_velocity_amount, l.payout_velocity_count, l.payout_velocity_seconds, l.beneficiary_velocity_amount,
  l.beneficiary_velocity_count, l.statement_alert_seconds, l.statement_stop_seconds];
/** A database older than 0044 knows seven limits, without the two of the statements. */
export const proposeLimits = (k: Kernel, book: string, l: PayoutLimits, before0044 = false): Promise<Proposed> =>
  k.call<Proposed>('propose_payout_limits', [...limitArgs(book, l).slice(0, before0044 ? 8 : undefined),
    'the merchant\'s volume grew; risk review asks for larger caps', `risk-review-${uid()}`, 600]);
export const lowerLimits = (k: Kernel, book: string, l: PayoutLimits): Promise<unknown> =>
  k.call('lower_payout_limits', [...limitArgs(book, l), 'risk review asks for smaller caps']);
export const limitsOf = (book: string, db: pg.Pool = admin) => row<{ limits: PayoutLimits; version: number }>(
  'SELECT vr.payout_limits(b) AS limits, b.payout_limits_version AS version FROM vr.book b WHERE book_id = $1', [book], db);

/** A party's role as an exposure shows it (0033): the version in force, the one in effect and those scheduled for later. */
export interface RoleExposure {
  party_id: string;
  in_force: number | null;
  versions: {
    version: number; status: string; jurisdiction: string | null; valid_from: string; valid_until: string | null;
  }[];
}
/** Control proposals (0013): resume a paused tenant, or unfreeze a frozen book, by two people. */
export interface BookExposure {
  authority_epoch?: string;
  book_id: string;
  asset_id: string;
  restriction_state: string;
  restriction_reason: string | null;
  incidents: { incident_id: string; kind: string; order_id: string | null; amount: string | null }[];
  disputed: string;
  deficit: string;
  /** Since 0043: how far the processor's statements match without a hole, and each one in force that does not match.
   *  Since 0044: until when they are complete, and when payments stop without another one. */
  statements: {
    complete_until: string | null;
    stops_at: string | null;
    matched_until: string | null;
    open: { statement_id: string; version: number; period_from: string; period_to: string; state: string; gaps: string[];
            breaks: number }[];
  } | null;
  /** Since 0057: what was said about the account and the books do not hold, and what one person has closed since the book was
   *  last opened. */
  evidence: { observation_id: string; assertion: string; movement_ref: string | null; amount: string | null; code: string | null;
              closed_reason: string | null }[] | null;
  committed_unresolved: { instruction_id: string; order_id: string; state: string; amount: string }[];
  held_principal: string;
  unfrozen_before: number;
  /** Since 0033: the roles that the execution of a servicing book needs (0009), the merchant's and the fund holder's. */
  merchant_role: RoleExposure | null;
  fund_holder_role: RoleExposure | null;
  /** Since 0048: what is known of the integration that was put in force last. */
  integration: Omit<IntegrationVersion, 'integration_version_id' | 'changed'> | null;
  /** Since 0031: the latest version of the destination, the payout limits and the batches approved and not committed. */
  settlement_destination: {
    destination_id: string; version: number; status: string; destination_digest: string | null; country: string | null;
    usable_from: string | null;
  } | null;
  payout_limits: PayoutLimits & { version: number };
  approved_batches: {
    batch_id: string; total: string; destination_version: number; authorization_epoch: string | null; expires_at: string;
  }[];
}
export interface TenantExposure {
  authority_epoch: string;
  tenant_id: string;
  execution_state: string;
  paused_reason: string | null;
  control_version: string;
  books: BookExposure[];
  /** Since 0033: the api logins that hold a scope, none by its name, and the channels that receive the tenant's events. */
  api_logins: { login_id: string; scopes: string[]; bound_at: string }[];
  notification_channels: {
    channel_id: string; name: string; endpoint_host: string; signing_key_ids: string[]; event_types: string[];
  }[];
}
export interface ControlProposal<E = TenantExposure | BookExposure> {
  proposal_id: string; payload_digest: string; expires_at: string; control_version?: number; exposure: E;
}
export interface Resumed { tenant_id: string; execution_state: string; control_version: number; change_id: string }
export interface Unfrozen { book_id: string; restriction_state: string; change_id: string }

export const proposeResume = (w: MerchantWorld, ttlSeconds = 600, reason = 'the incident is resolved; exposure reviewed') =>
  w.ops.call<ControlProposal<TenantExposure>>('propose_resume', [reason, `incident-report-${uid()}`, ttlSeconds]);
export const approveResume = (k: Kernel, p: ControlProposal) =>
  k.call<Resumed>('approve_resume', [p.proposal_id, p.payload_digest]);
export const proposeUnfreeze = (w: MerchantWorld, ttlSeconds = 600, reason = 'the incident is understood; exposure reviewed') =>
  w.ops.call<ControlProposal<BookExposure>>('propose_unfreeze', [w.book, reason, `incident-report-${uid()}`, ttlSeconds]);
export const approveUnfreeze = (k: Kernel, p: ControlProposal) =>
  k.call<Unfrozen>('approve_unfreeze', [p.proposal_id, p.payload_digest]);

/** Resume the world's paused tenant: its operations person proposes, finance person B approves. */
export async function resume(w: MerchantWorld, f?: FinancePair): Promise<Resumed> {
  const fin = f ?? await financeFor(w.tenant);
  return approveResume(fin.checkerB, await proposeResume(w));
}

/** A settlement batch (0024): proposed by a finance maker, approved by a different person, committed by
 *  operations exactly as approved. */
export interface BatchProposal {
  proposal_id: string; payload_digest: string; expires_at: string; total: string; lines: string[];
  destination_id: string; destination_version: number; due_at: string;
}
export interface ApprovedBatch {
  batch_id: string; state: string; total: string; due_at: string; expires_at: string; destination_version: number;
}
export interface BatchLine { line: number; obligation_id: string; journal_id: string; amount: string; state: string }
export interface CommittedBatch {
  batch_id: string; state: string; total: string; destination_id: string; destination_version: number;
  lines: BatchLine[]; replayed: boolean;
}
/** One line of a batch, as a settlement used to be before 0024. */
export interface Settlement {
  obligation_id: string; journal_id: string; state: string; destination_id: string; destination_version: number;
  replayed: boolean; batch_id: string;
}

export const proposeBatch = (k: Kernel, book: string, destination: string, amounts: string[],
                             o: { dueAt?: Date; ttlSeconds?: number; reason?: string; evidence?: string } = {}) =>
  k.call<BatchProposal>('propose_settlement_batch', [book, destination, amounts,
    (o.dueAt ?? new Date(Date.now() + 86_400_000)).toISOString(), o.reason ?? 'weekly settlement of released collections',
    o.evidence ?? `settlement-statement-${uid()}`, o.ttlSeconds ?? 600]);
export const approveBatch = (k: Kernel, p: BatchProposal) =>
  k.call<ApprovedBatch>('approve_settlement_batch', [p.proposal_id, p.payload_digest]);
export const commitBatch = (k: Kernel, batch: string, digest: string, key = `settle-${uid()}`) =>
  k.call<CommittedBatch>('commit_settlement', [key, batch, digest]);

/** What the independent store holds of a payment: the gateway writes it before it sends. */
export type DispatchReceipt = {
  p_receipt_ref: string; p_perimeter_id: string; p_order_id: string; p_instruction_id: string;
  p_provider_execution_id: string; p_amount: string; p_payload_digest: string; p_authorization_epoch: string;
  /** The integration it was sent through (0048); a receipt of an instruction from before names none. */
  p_integration?: string;
};
export async function dispatchReceipt(db: pg.Pool, instructionId: string): Promise<DispatchReceipt> {
  const i = await row<{ order_id: string; perimeter_id: string; provider_execution_id: string; amount: string;
                        payload_digest: string; authorization_epoch: string; integration: string | null }>(
    `SELECT order_id, perimeter_id, provider_execution_id, amount::text AS amount, payload_digest,
            authorization_epoch::text AS authorization_epoch, payload->>'integration' AS integration
       FROM vr.execution_instruction WHERE instruction_id = $1`, [instructionId], db);
  return {
    p_receipt_ref: `receipt-${uid()}`, p_perimeter_id: i.perimeter_id, p_order_id: i.order_id,
    p_instruction_id: instructionId, p_provider_execution_id: i.provider_execution_id, p_amount: i.amount,
    p_payload_digest: i.payload_digest, p_authorization_epoch: i.authorization_epoch,
    ...(i.integration === null ? {} : { p_integration: i.integration }),
  };
}
/** What the merchant's own records hold of an order and its receipt does not, named as the parameters of its
 *  reconstruction (0035). */
export type OrderFacts = {
  p_direction: string; p_merchant_ref: string; p_fee_cap: string; p_method: string | null;
  p_beneficiary_digest: string | null; p_original_movement_ref: string | null;
};
export const orderFacts = (db: pg.Pool, orderId: string): Promise<OrderFacts> => row<OrderFacts>(
  `SELECT o.direction AS p_direction, o.merchant_ref AS p_merchant_ref, o.fee_cap::text AS p_fee_cap, b.method AS p_method,
          b.destination_digest AS p_beneficiary_digest, c.movement_ref AS p_original_movement_ref
     FROM vr.payment_order o LEFT JOIN vr.beneficiary_version b USING (beneficiary_version_id)
     LEFT JOIN vr.collection c ON c.collection_id = o.refund_of_collection_id
    WHERE o.order_id = $1`, [orderId], db);
export interface ReconstructionProposal extends Proposed { order_id: string; amount: string; fee_cap: string }
export interface Reconstructed {
  order_id: string; instruction_id: string; state: string; reserve_journal_id: string; dispatch_journal_id: string;
  /** Debits that were heard before their payment came back, and were booked as unexplained ones (0078). */
  taken_back: { movement_ref: string; amount: string; reversal_journal_id: string }[];
}
export const proposeReconstruction = (k: Kernel, receiptId: string, facts: OrderFacts, ttlSeconds = 600) =>
  k.call<ReconstructionProposal>('propose_order_reconstruction', {
    p_receipt_id: receiptId, ...facts, p_reason: 'the backup lacks this order', p_evidence_ref: `merchant-record-${uid()}`,
    p_ttl_seconds: ttlSeconds,
  });
export const approveReconstruction = (k: Kernel, p: Proposed) =>
  k.call<Reconstructed>('approve_order_reconstruction', [p.proposal_id, p.payload_digest]);

/** An order's journals as the ledger identifies them: kind, recognition key, payload. */
export async function journalsOf(db: pg.Pool, orderId: string): Promise<string[]> {
  const r = await db.query<{ j: string }>(
    `SELECT journal_kind || ' ' || recognition_key || ' ' || payload_hash AS j FROM vr.journal
      WHERE order_id = $1 ORDER BY db_seq`, [orderId]);
  return r.rows.map((x) => x.j);
}
/** The states of an order, its instruction and its principal. */
export const orderStates = (db: pg.Pool, orderId: string) => row<Record<string, string>>(
  `SELECT o.state AS "order", i.state AS instruction, r.principal_state AS principal
     FROM vr.payment_order o JOIN vr.execution_instruction i USING (order_id) JOIN vr.reservation r USING (order_id)
    WHERE o.order_id = $1`, [orderId], db);

/** What it holds of a settlement: written before the committed batch leaves for the processor. */
export type SettlementReceipt = {
  p_receipt_ref: string; p_perimeter_id: string; p_batch_id: string; p_payload_digest: string;
  p_obligation_ids: string[]; p_amounts: string[]; p_authorization_epoch: string;
};
export async function settlementReceipt(db: pg.Pool, batchId: string): Promise<SettlementReceipt> {
  const s = await row<{ perimeter_id: string; payload_digest: string; epoch: string; ids: string[]; amounts: string[] }>(
    `SELECT k.perimeter_id, s.payload_digest, p.authorization_epoch::text AS epoch,
            array_agg(o.obligation_id::text ORDER BY o.batch_line) AS ids,
            array_agg(o.amount::text ORDER BY o.batch_line) AS amounts
       FROM vr.settlement_batch s JOIN vr.book k USING (book_id) JOIN vr.approval_proposal p ON p.proposal_id = s.batch_id
       JOIN vr.obligation o ON o.settlement_batch_id = s.batch_id
      WHERE s.batch_id = $1 GROUP BY k.perimeter_id, s.payload_digest, p.authorization_epoch`, [batchId], db);
  return {
    p_receipt_ref: `receipt-${uid()}`, p_perimeter_id: s.perimeter_id, p_batch_id: batchId,
    p_payload_digest: s.payload_digest, p_obligation_ids: s.ids, p_amounts: s.amounts, p_authorization_epoch: s.epoch,
  };
}

/** What finance's records hold of a batch's proposal and its receipt does not, named as the parameters of its
 *  reconstruction (0036). */
export type BatchFacts = {
  p_destination_id: string; p_due_at: string; p_batch_reason: string; p_batch_evidence_ref: string;
  p_batch_maker_person_id: string; p_batch_expires_at: string;
};
export const batchFacts = (db: pg.Pool, batchId: string): Promise<BatchFacts> => row<BatchFacts>(
  `SELECT settlement_destination_id AS p_destination_id, to_json(settlement_due_at) #>> '{}' AS p_due_at,
          reason AS p_batch_reason, evidence_ref AS p_batch_evidence_ref, maker_person_id AS p_batch_maker_person_id,
          to_json(expires_at) #>> '{}' AS p_batch_expires_at
     FROM vr.approval_proposal WHERE proposal_id = $1`, [batchId], db);
export interface BatchReconstructionProposal extends Proposed {
  expires_at: string; batch_id: string; total: string; destination_version: number;
}
export interface ReconstructedBatch {
  batch_id: string; state: string; total: string; destination_id: string; destination_version: number; lines: BatchLine[];
}
export const proposeBatchReconstruction = (k: Kernel, receiptId: string, facts: BatchFacts, ttlSeconds = 600) =>
  k.call<BatchReconstructionProposal>('propose_batch_reconstruction', {
    p_receipt_id: receiptId, ...facts, p_reason: 'the backup lacks this batch', p_evidence_ref: `finance-record-${uid()}`,
    p_ttl_seconds: ttlSeconds,
  });
export const approveBatchReconstruction = (k: Kernel, p: Proposed) =>
  k.call<ReconstructedBatch>('approve_batch_reconstruction', [p.proposal_id, p.payload_digest]);

const settlers = new WeakMap<MerchantWorld, Promise<FinancePair>>();
/** The finance people who propose and approve the world's settlement batches, made once per world. */
export function settlementFinance(w: MerchantWorld): Promise<FinancePair> {
  let f = settlers.get(w);
  if (!f) settlers.set(w, (f = financeFor(w.tenant)));
  return f;
}

/** A batch to a destination: finance person A proposes, person B approves, operations commits. */
export async function settleBatch(w: MerchantWorld, destination: string, amounts: string[],
                                  o: { f?: FinancePair; ops?: Kernel; key?: string } = {}): Promise<CommittedBatch> {
  const fin = o.f ?? await settlementFinance(w);
  const p = await proposeBatch(fin.makerA, w.book, destination, amounts);
  await approveBatch(fin.checkerB, p);
  return commitBatch(o.ops ?? w.ops, p.proposal_id, p.payload_digest, o.key);
}

/** A one-line batch, as one settlement. */
export async function settleTo(w: MerchantWorld, destination: string, amount = '100',
                               o: { f?: FinancePair; ops?: Kernel } = {}): Promise<Settlement> {
  const b = await settleBatch(w, destination, [amount], o);
  const line = b.lines[0]!;
  return { obligation_id: line.obligation_id, journal_id: line.journal_id, state: line.state,
           destination_id: b.destination_id, destination_version: b.destination_version, replayed: b.replayed,
           batch_id: b.batch_id };
}

/** J13 to the world's settlement destination, as a one-line batch. */
export async function commitSettlement(w: MerchantWorld, amount: string): Promise<Settlement> {
  return settleTo(w, (await settlementDestination(w)).destination_id, amount);
}

/** `credit` and `released` are the observations that the kernel recognised the collection and its release from. */
export interface Collected {
  collectionId: string; movementRef: string; payerRef: string; credit: string; released: string | null;
}
export async function collect(w: MerchantWorld, amount: string, release = true): Promise<Collected> {
  const movementRef = `collection-${uid()}`;
  const payerRef = sha(`payer-${uid()}`);
  const obs = await observe(w, { assertion: 'COLLECTION_CREDIT', amount, movementRef, payerRef });
  const r = await w.recon.call<{ collection_id: string }>('recognize_collection', [obs]);
  const released = release ? await releaseEvidence(w, movementRef, amount) : null;
  if (released) await w.recon.call('release_collection', [released]);
  return { collectionId: r.collection_id, movementRef, payerRef, credit: obs, released };
}
export const releaseEvidence = (w: MerchantWorld, movementRef: string, amount: string, o: Partial<ObservationInput> = {}) =>
  observe(w, { assertion: 'COLLECTION_RELEASE', amount, relatedMovementRef: movementRef, ...o });
/** A line of the processor's statement about a collection (0040). */
export const collectionStatement = (w: MerchantWorld, c: Pick<Collected, 'movementRef' | 'payerRef'>, amount: string,
                                    o: Partial<ObservationInput> = {}) =>
  observe(w, { source: 'STATEMENT', assertion: 'COLLECTION_CREDIT', amount, movementRef: c.movementRef, payerRef: c.payerRef, ...o });
export type CollectionProposal = Correction & { collection_id: string; state: string };
export interface CorrectedCollection {
  collection_id: string; state: string; amount: string; corrected_amount: string;
  corrected_credit_journal_id: string; credit_reversal_journal_id: string;
  corrected_release_journal_id: string | null; release_reversal_journal_id: string | null;
}
/** The correction of a fresh released collection of 1000 that the processor's statement shows as 900 (0040). */
/** Two people say which request a payment answers (0075), or that it answers none. */
export interface MatchProposal {
  proposal_id: string; payload_digest: string; expires_at: string; collection_id: string; amount: string;
  from_intent_id: string | null; intent_id: string | null; differs: string[];
}
export interface Matched { collection_id: string; from_intent_id: string | null; from_state: string | null; intent_id: string | null; differs: string[] }
export const proposeMatch = (k: Kernel, collection: string, intent: string | null, o: { differs?: string[]; reason?: string; ttl?: number } = {}) =>
  k.call<MatchProposal>('propose_collection_match',
    [collection, intent, o.differs ?? [], o.reason ?? 'the processor found the payment of this player', o.ttl ?? 600]);
export const approveMatch = (k: Kernel, p: Pick<MatchProposal, 'proposal_id' | 'payload_digest'>) =>
  k.call<Matched>('approve_collection_match', [p.proposal_id, p.payload_digest]);
/** A payment of a player who was asked for it, and for which the processor names no request. */
export async function nameless(w: MerchantWorld, x: Pick<Asked, 'payer'>, amount = '100', movementRef = `credit-${uid()}`): Promise<string> {
  const { collection_id } = await w.recon.call<{ collection_id: string; intent_id: string | null }>('recognize_collection',
    [await observe(w, { assertion: 'COLLECTION_CREDIT', amount, movementRef, payerRef: x.payer })]);
  return collection_id;
}
/** Proposes that such a payment answers the request, as finance does that has asked the processor. */
export async function proposeCollectionMatch(w: MerchantWorld, k: Kernel): Promise<MatchProposal> {
  const x = await askPlayer(w);
  await w.gateway.call('dispatch_collection', [x.intent_id, `send-${uid()}`]);
  return proposeMatch(k, await nameless(w, x), x.intent_id);
}

export async function proposeCollectionCorrection(w: MerchantWorld, k: Kernel): Promise<CollectionProposal> {
  const c = await collect(w, '1000');
  return k.call<CollectionProposal>('propose_collection_correction',
    [c.collectionId, await collectionStatement(w, c, '900'), null, 'the statement shows another amount', 600]);
}
export const collectedAmount = (collectionId: string, db: pg.Pool = admin): Promise<string> =>
  scalar<string>('SELECT amount::text FROM vr.collection WHERE collection_id = $1', [collectionId], db);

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
  /** Why the payout needs a checker before dispatch (0016, 0017, 0021, 0047), or null if it needs none. */
  review: Review | null;
}
const REVIEW_REASONS = ['high_value', 'new_beneficiary', 'over_velocity', 'over_beneficiary_velocity', 'possible_reissue'] as const;
export type Review = Record<typeof REVIEW_REASONS[number], boolean>;
/** A review for these reasons and no other. */
export const reviewOf = (...reasons: (keyof Review)[]): Review =>
  Object.fromEntries(REVIEW_REASONS.map((r) => [r, reasons.includes(r)])) as Review;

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

/** A payout that was executed, and the debit line that executed it: a return names that line (0038). */
export type ExecutedPayout = Accepted & { amount: string; debit: string };
export async function executedPayout(w: MerchantWorld, amount: string): Promise<ExecutedPayout> {
  const p = await payout(w, { amount });
  await dispatch(w, p.instruction_id);
  const debit = `exec-${uid()}`;
  await executed(w, p.provider_execution_id, amount, { movementRef: debit });
  return { ...p, amount, debit };
}
/** A debit as evidence names it: the execution, the line that took the money, and how much. */
export type Debited = Pick<ExecutedPayout, 'provider_execution_id' | 'amount' | 'debit'>;
export interface ReversalCase {
  reversal_id: string; order_id: string | null; state: string; debit_class: 'EXECUTION' | 'EXCEPTION'; amount: string;
  replayed: boolean;
}
/** Evidence that a debit came back (0038, 0039), and its report. Without other words: a callback about the whole debit. */
export async function reportReturn(w: MerchantWorld, p: Debited,
                                   o: Partial<ObservationInput> = {}): Promise<ReversalCase> {
  const obs = await observe(w, {
    assertion: 'EXECUTION_REVERSAL', amount: p.amount, providerExecutionId: p.provider_execution_id,
    relatedMovementRef: p.debit, movementRef: `return-${uid()}`, ...o,
  });
  return w.recon.call<ReversalCase>('report_payment_reversal', [obs]);
}
export type ReversalProposal = Proposed & { reversal_id: string; order_id: string | null; amount: string };
/** The return of a debit, shown by the processor's statement and proposed. */
export async function proposeReturn(w: MerchantWorld, k: Kernel, p: Debited, o: Partial<ObservationInput> = {}):
  Promise<ReversalProposal> {
  const r = await reportReturn(w, p, { source: 'STATEMENT', ...o });
  return k.call<ReversalProposal>('propose_payment_reversal', [r.reversal_id, 'the bank returned the payment', 600]);
}
/** The return of a fresh executed payout of 700, shown by the processor's statement and proposed (0038). */
export async function proposePaymentReversal(w: MerchantWorld, k: Kernel): Promise<ReversalProposal & { order_id: string }> {
  await prefund(w, '700');
  const p = await executedPayout(w, '700');
  return { ...await proposeReturn(w, k, p), order_id: p.order_id };
}
export const returnedAmount = (orderId: string, db: pg.Pool = admin): Promise<string> =>
  scalar<string>('SELECT returned_amount::text FROM vr.payment_order WHERE order_id = $1', [orderId], db);

/** Money of a settlement that came back (0062): the case. */
export interface SettlementReturn {
  reversal_id: string; obligation_id: string; state: string; debit_class: string; amount: string; replayed: boolean;
}
/** Evidence of it, and its report. Without other words: a line of the processor's statement. */
export async function reportSettlementReturn(w: MerchantWorld, obligation: string, amount: string,
                                             o: Partial<ObservationInput> = {}): Promise<SettlementReturn> {
  const obs = await observe(w, { source: 'STATEMENT', assertion: 'SETTLEMENT_REVERSAL', amount, relatedMovementRef: obligation,
                                 movementRef: `back-${uid()}`, ...o });
  return w.recon.call<SettlementReturn>('report_settlement_reversal', [obs]);
}
/** The same, decided by two people in finance. */
export async function returnSettlement(w: MerchantWorld, f: FinancePair, obligation: string, amount: string, o: Partial<ObservationInput> = {}):
  Promise<{ state: string; returned_total: string; outstanding: string }> {
  const { reversal_id } = await reportSettlementReturn(w, obligation, amount, o);
  const p = await f.makerA.call<Proposed>('propose_payment_reversal', [reversal_id, 'the bank did not take the settlement', 600]);
  return f.checkerB.call('approve_payment_reversal', [p.proposal_id, p.payload_digest]);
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

/** A fee as the kernel recorded it: its line, what a statement about it must repeat, and what the recognition answered. */
export interface RecordedFee {
  movementRef: string; observation: string; orderId: string | null; result: Record<string, unknown>;
  about: Pick<ObservationInput, 'assertion' | 'providerExecutionId' | 'relatedMovementRef'>;
}
async function recordFee(w: MerchantWorld, command: Command, about: RecordedFee['about'], amount: string, orderId: string | null):
  Promise<RecordedFee> {
  const movementRef = `fee-${uid()}`;
  const observation = await observe(w, { ...about, amount, movementRef });
  return { movementRef, observation, orderId, about, result: await w.recon.call(command, [observation]) };
}
/** An executed payout and the fee that the processor took for it (0041). */
export async function payoutFee(w: MerchantWorld, p: { amount: string; feeCap: string; fee: string }): Promise<RecordedFee> {
  const a = await payout(w, p);
  await dispatch(w, a.instruction_id);
  await executed(w, a.provider_execution_id, p.amount);
  return recordFee(w, 'recognize_fee', { assertion: 'FEE', providerExecutionId: a.provider_execution_id }, p.fee, a.order_id);
}
export const collectionFee = (w: MerchantWorld, c: Pick<Collected, 'movementRef'>, amount: string): Promise<RecordedFee> =>
  recordFee(w, 'recognize_collection_fee', { assertion: 'COLLECTION_FEE', relatedMovementRef: c.movementRef }, amount, null);
/** A line of the processor's statement about a recorded fee (0041). */
export const feeStatement = (w: MerchantWorld, f: RecordedFee, amount: string, o: Partial<ObservationInput> = {}): Promise<string> =>
  observe(w, { source: 'STATEMENT', ...f.about, amount, movementRef: f.movementRef, ...o });
export type FeeProposal = Correction & {
  movement_ref: string; order_id: string | null; collection_id: string | null; exception_amount: string;
};
export interface CorrectedFee {
  movement_ref: string; order_id: string | null; collection_id: string | null;
  amount: string; corrected_amount: string; exception_amount: string;
  corrected_fee_journal_id: string | null; fee_reversal_journal_id: string | null; release_journal_id: string | null;
  corrected_exception_journal_id: string | null; exception_reversal_journal_id: string | null;
}
/** The correction of the fresh fee of a payout, recorded as 40 and shown by the processor's statement as 30 (0041). */
export async function proposeFeeCorrection(w: MerchantWorld, k: Kernel): Promise<FeeProposal & { order_id: string }> {
  await prefund(w, '150');
  const f = await payoutFee(w, { amount: '100', feeCap: '50', fee: '40' });
  return k.call<FeeProposal & { order_id: string }>('propose_fee_correction',
    [await feeStatement(w, f, '30'), 'the statement shows another fee', 600]);
}
/** A line of the processor's statement about a debit that was recorded (0042). */
export const debitStatement = (w: MerchantWorld, p: Pick<Debited, 'provider_execution_id' | 'debit'>, amount: string,
                               o: Partial<ObservationInput> = {}): Promise<string> =>
  observe(w, { source: 'STATEMENT', assertion: 'EXECUTED', amount, providerExecutionId: p.provider_execution_id,
               movementRef: p.debit, ...o });
export type DebitProposal = Correction & {
  movement_ref: string; order_id: string | null; outcome: string; exception_amount: string;
};
export interface CorrectedDebit {
  movement_ref: string; order_id: string | null; order_state: string | null; outcome: string; amount: string;
  corrected_amount: string; exception_amount: string; corrected_journal_id: string; reversal_journal_id: string;
}
/** The correction of the debit of a fresh payout of 100, which the processor's statement shows as 90 (0042). */
export async function proposeDebitCorrection(w: MerchantWorld, k: Kernel): Promise<DebitProposal & { order_id: string }> {
  await prefund(w, '100');
  const p = await executedPayout(w, '100');
  return k.call<DebitProposal & { order_id: string }>('propose_debit_correction',
    [await debitStatement(w, p, '90'), 'the statement shows another debit', 600]);
}
export const orderState = (orderId: string, db: pg.Pool = admin): Promise<string> =>
  scalar<string>('SELECT state FROM vr.payment_order WHERE order_id = $1', [orderId], db);
export const feeConsumed = (orderId: string, db: pg.Pool = admin): Promise<string> =>
  scalar<string>('SELECT fee_consumed::text FROM vr.reservation WHERE order_id = $1', [orderId], db);

// ---------------------------------------------------------------------------------------------
// Assertions and global reads (superuser, read-only)
// ---------------------------------------------------------------------------------------------

/** Two lists name the same things, in whatever order. What is missing and what is too much is told by itself: a place in a list that goes by
 *  random ids would be another one in each run. */
export function sameThings(told: readonly string[], held: readonly string[], message: string): void {
  const missing = [...held];
  const extra = told.filter((x) => {
    const at = missing.indexOf(x);
    if (at >= 0) missing.splice(at, 1);
    return at < 0;
  });
  assert.deepEqual({ missing: missing.sort(), extra: extra.sort() }, { missing: [], extra: [] }, message);
}

export async function rejectsWith(p: Promise<unknown>, code: string, message?: RegExp): Promise<Error & { code?: string }> {
  let result: unknown;
  try {
    result = await p;
  } catch (err) {
    const e = err as Error & { code?: string };
    if (e.code === code && (!message || message.test(e.message))) return e;
    throw new assert.AssertionError({ message: `expected ${code}${message ? ` ${message}` : ''}, got ${e.code}: ${e.message}`,
                                      actual: e.code, expected: code });
  }
  let shown: string;
  try {
    // A query's result: what ran and what it returned, not the driver's internals.
    const q = result as { command?: unknown; rowCount?: unknown; rows?: unknown } | null;
    const brief = q !== null && typeof q === 'object' && 'command' in q && 'rowCount' in q
      ? { command: q.command, rowCount: q.rowCount, rows: q.rows } : result;
    shown = JSON.stringify(brief) ?? String(result);
  } catch {
    shown = String(result);
  }
  assert.fail(`expected ${code}${message ? ` ${message}` : ''}, but the command succeeded: ${cutShort(shown)}`);
}

export const isKernelError = (e: unknown, code?: string): boolean => e instanceof KernelError && (!code || e.code === code);

/** Identity columns, as 0012 defines them: logins (type name) and references to persons. Merchant and
 *  service logins may read none of them (0012, 0020); operations and finance read them. */
export const IDENTITY_COLUMNS_SQL = `
  SELECT c.relname::text AS table, a.attname::text AS column, c.oid AS relid, a.attnum
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid
   WHERE n.nspname = 'vr' AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND a.attnum > 0 AND NOT a.attisdropped
     AND (a.atttypid = 'name'::regtype
          OR c.oid IN ('vr.person'::regclass, 'vr.login_binding'::regclass)
          OR EXISTS (SELECT 1 FROM pg_constraint f
                      WHERE f.contype = 'f' AND f.conrelid = c.oid AND f.confrelid = 'vr.person'::regclass
                        AND a.attnum = ANY (f.conkey)))
   ORDER BY 1, 2`;

export async function balances(book: string, db: pg.Pool = admin): Promise<Record<string, bigint>> {
  const r = await db.query<{ chart_code: string; balance: string }>(
    `SELECT a.chart_code, b.balance::text FROM vr.account a JOIN vr.account_balance b USING (account_id)
      WHERE a.book_id = $1`, [book]);
  return Object.fromEntries(r.rows.map((x) => [x.chart_code, BigInt(x.balance)]));
}

/** Non-zero balances only, for compact equality checks. */
export async function nonZero(book: string, db: pg.Pool = admin): Promise<Record<string, bigint>> {
  return Object.fromEntries(Object.entries(await balances(book, db)).filter(([, v]) => v !== 0n));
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

export async function row<T extends Record<string, unknown>>(sql: string, params: unknown[] = [], db: pg.Pool | pg.PoolClient = admin):
  Promise<T> {
  const r = await db.query<T>(sql, params);
  assert.equal(r.rowCount, 1, `expected one row for: ${sql}`);
  return r.rows[0]!;
}

/** Whoever holds a session asks that one and no other: six checks that hold one each and want another wait for each other for ever (D96). */
export async function scalar<T = string>(sql: string, params: unknown[] = [], db: pg.Pool | pg.PoolClient = admin): Promise<T> {
  const r = await db.query(sql, params);
  return Object.values(r.rows[0] ?? {})[0] as T;
}

/** A tenant's notification channel (0019), as provisioning creates it. */
export interface NotificationChannel {
  channel_id: string; tenant_id: string; name: string; endpoint: string; signing_key_ids: string[];
  event_types: string[]; max_attempts: number; retry_seconds: number; state: string;
}

export async function notificationChannel(tenant: string, name: string, eventTypes: string[], o: {
  endpoint?: string; keyIds?: string[]; maxAttempts?: number; retrySeconds?: number; database?: string;
} = {}): Promise<NotificationChannel> {
  const endpoint = o.endpoint ?? `https://hooks.merchant-${uid()}.example/volumerail`;
  const prov = await provisioner(o.database);
  const created = await prov.call<Omit<NotificationChannel, 'endpoint'>>('prov_create_notification_channel', {
    p_tenant_id: tenant, p_name: name, p_endpoint: endpoint, p_signing_key_ids: o.keyIds ?? ['key-2026-12'],
    p_event_types: eventTypes,
    ...(o.maxAttempts === undefined ? {} : { p_max_attempts: o.maxAttempts }),
    ...(o.retrySeconds === undefined ? {} : { p_retry_seconds: o.retrySeconds }),
  });
  return { ...created, endpoint };
}

export async function outboxTypes(tenant: string, aggregateId?: string): Promise<string[]> {
  const r = await admin.query<{ event_type: string }>(
    `SELECT event_type FROM vr.outbox WHERE tenant_id = $1 AND ($2::uuid IS NULL OR aggregate_id = $2) ORDER BY outbox_id`,
    [tenant, aggregateId ?? null]);
  return r.rows.map((x) => x.event_type);
}

/** The totals of a line of a settlement, and of its batch, are what the receipts and the returns of the line come to, and the states follow
 *  from them. What has neither arrived nor come back is what M240 and P140 hold (0062). */
async function assertSettlements(book: string, db: pg.Pool): Promise<void> {
  if (!await scalar<boolean>(`SELECT to_regproc('vr_api.report_settlement_reversal') IS NOT NULL`, [], db)) return; // a database before 0062
  const { rows } = await db.query(`
    WITH o AS MATERIALIZED (
      SELECT x.*, d.arrived, r.back FROM vr.obligation x,
             LATERAL (SELECT coalesce(sum(y.amount), 0) AS arrived FROM vr.discharge y WHERE y.obligation_id = x.obligation_id) d,
             LATERAL (SELECT coalesce(sum(y.amount), 0) AS back FROM vr.payment_reversal y
                       WHERE y.obligation_id = x.obligation_id AND y.state = 'POSTED') r
       WHERE x.book_id = $1)
    SELECT 'line' AS what, obligation_id::text AS which, state, discharged_total, returned_total, arrived, back FROM o
     WHERE (discharged_total, returned_total) <> (arrived, back) OR state <> CASE
             WHEN arrived + back < amount THEN CASE WHEN arrived > 0 THEN 'PARTIAL' ELSE 'OPEN' END
             WHEN back > 0 THEN 'RETURNED' ELSE 'DISCHARGED' END
    UNION ALL
    SELECT 'batch', s.batch_id::text, s.state, s.discharged_total, s.returned_total, x.arrived, x.back FROM vr.settlement_batch s,
           LATERAL (SELECT coalesce(sum(o.arrived), 0) AS arrived, coalesce(sum(o.back), 0) AS back FROM o WHERE o.settlement_batch_id = s.batch_id) x
     WHERE s.book_id = $1 AND ((s.discharged_total, s.returned_total) <> (x.arrived, x.back) OR s.state <> CASE
             WHEN s.committed_at IS NULL THEN CASE s.state WHEN 'CANCELLED' THEN s.state ELSE 'APPROVED' END
             WHEN x.arrived = s.total THEN 'RECEIVED' WHEN x.arrived + x.back = s.total THEN 'FAILED_PROVEN'
             WHEN x.arrived > 0 THEN 'PARTIAL' ELSE 'COMMITTED' END)
    UNION ALL
    SELECT 'account', a.chart_code, NULL, b.balance, NULL, x.outstanding, NULL FROM vr.account a JOIN vr.account_balance b USING (account_id),
           LATERAL (SELECT coalesce(sum(o.amount - o.arrived - o.back), 0) AS outstanding FROM o) x
     WHERE a.book_id = $1 AND a.chart_code IN ('M240', 'P140') AND b.balance <> x.outstanding`, [book]);
  assert.deepEqual(rows, [], 'settlements that are not what arrived of them and what came back');
}

/**
 * Global ledger invariants for one book, recomputed from entries:
 *  - every journal has >= 2 lines and balances;
 *  - every balance projection equals the recomputation from its entries;
 *  - no protected (NONNEGATIVE) balance is negative;
 *  - debit-normal balances equal credit-normal balances in total (the book balances);
 *  - each instruction is as far as its payment;
 *  - what payouts have taken of the velocity limits is their sum, wherever the window begins (0051);
 *  - the last `statements` find in a comparison what the whole account shows (0052);
 *  - its statements are complete as far as each of them says (0053);
 *  - evidence of what is recorded already is answered without the book as it is by whoever holds it (0053);
 *  - what is said to have become of the evidence is what the books show (0056);
 *  - whatever waits too long is told, once for each step, with what it all comes to (0065);
 *  - the merchant is told what the books hold, and that the book is closed exactly when nothing goes out (0059);
 *  - a gateway is told of exactly those payments that its commands take, and the queue leaves the same ones to it (0068);
 *  - what the merchant is told of its fees, its payments and its settlements, and of how many payments succeeded, is what the books,
 *    the evidence and the statements come to (0061 to 0064);
 *  - a payment answers the request that the processor names for it, or else the one that two people named last (0075);
 *  - a payment that never arrived ended with four proofs, and what the gateway has closed was not handed out since (0079).
 */
export async function assertBookIntegrity(book: string, db: pg.Pool = admin, statements = 1_000): Promise<void> {
  const unbalanced = await db.query(
    `SELECT j.journal_id FROM vr.journal j LEFT JOIN vr.entry e USING (journal_id) WHERE j.book_id = $1
      GROUP BY j.journal_id
     HAVING count(e.*) < 2 OR coalesce(sum(e.amount) FILTER (WHERE e.side = 'D'), 0)
                            <> coalesce(sum(e.amount) FILTER (WHERE e.side = 'C'), 0)`, [book]);
  assert.equal(unbalanced.rowCount, 0, `unbalanced journals: ${JSON.stringify(unbalanced.rows)}`);

  const drift = await db.query(
    `SELECT a.chart_code, b.debit_total, b.credit_total, b.balance, x.d, x.c
       FROM vr.account a JOIN vr.account_balance b USING (account_id)
       LEFT JOIN (SELECT account_id, sum(amount) FILTER (WHERE side = 'D') AS d, sum(amount) FILTER (WHERE side = 'C') AS c
                    FROM vr.entry GROUP BY account_id) x USING (account_id)
      WHERE a.book_id = $1
        AND (b.debit_total <> coalesce(x.d, 0) OR b.credit_total <> coalesce(x.c, 0)
             OR b.balance <> CASE a.normal_side WHEN 'D' THEN coalesce(x.d, 0) - coalesce(x.c, 0)
                                                ELSE coalesce(x.c, 0) - coalesce(x.d, 0) END)`, [book]);
  assert.equal(drift.rowCount, 0, `balance projections differ from entries: ${JSON.stringify(drift.rows)}`);

  const negative = await db.query(
    `SELECT a.chart_code, b.balance FROM vr.account a JOIN vr.account_balance b USING (account_id)
      WHERE a.book_id = $1 AND a.floor_policy = 'NONNEGATIVE' AND b.balance < 0`, [book]);
  assert.equal(negative.rowCount, 0, `negative protected balances: ${JSON.stringify(negative.rows)}`);

  const sides = await row<{ d: string; c: string }>(
    `SELECT coalesce(sum(b.balance) FILTER (WHERE a.normal_side = 'D'), 0)::text AS d,
            coalesce(sum(b.balance) FILTER (WHERE a.normal_side = 'C'), 0)::text AS c
       FROM vr.account a JOIN vr.account_balance b USING (account_id) WHERE a.book_id = $1`, [book], db);
  assert.equal(sides.d, sides.c, 'debit-normal and credit-normal balances must be equal');

  const apart = await db.query(
    `SELECT o.order_id, o.state, i.state AS instruction
       FROM vr.payment_order o LEFT JOIN vr.execution_instruction i ON i.order_id = o.order_id
      WHERE o.book_id = $1 AND i.state IS DISTINCT FROM CASE o.state
              WHEN 'RESERVED' THEN 'PREPARED' WHEN 'CANCELLED' THEN 'CANCELLED_BEFORE_DISPATCH' WHEN 'PROCESSING' THEN 'ACKNOWLEDGED'
              WHEN 'NOT_EXECUTED' THEN 'NO_EXECUTION_PROVEN' ELSE o.state END`, [book]);
  assert.equal(apart.rowCount, 0, `instructions that are not as far as their payments: ${JSON.stringify(apart.rows)}`);
  await assertSettlements(book, db);
  await assertVelocity(book, db);
  await assertComparisons(book, db, statements);
  await assertProgress(book, db);
  await assertAnswers(book, db);
  await assertEvidence(book, db);
  await assertQueue(book, db);
  await assertLate(book, db);
  await assertPosition(book, db);
  await assertMerchantWork(book, db);
  await assertGatewayWork(book, db);
  await assertOpenQuestions(book, db);
  await assertFees(book, db);
  await assertLists(book, db);
  await assertIntents(book, db);
  await assertFigures(book, db);
  await assertRequestWork(book, db);
  await assertMatches(book, db);
  await assertNeverArrived(book, db);
}

/** One account of a merchant at a processor, as merchant_position shows it (0059). */
export interface Position {
  book_id: string; asset_id: string; fund_holder: string; account_ref: string; claim: string; available: string; pending: string;
  held: string; in_flight: string; settling: string; frozen: string; missing: string; spendable: string;
  closed_by: string[];
  confirmed: { until: string; age_seconds: number; balance: string; set_aside?: string; comparison: string; breaks: number } | null;
  statement_needed_by: string | null;
}
/** What the gate of every outgoing command says, by the reason that the merchant is told. */
export const GATE: Record<string, RegExp> = {
  PAUSED: /^tenant execution is paused$/, STOPPED: /^funding perimeter is frozen: /, MERCHANT_ROLE: /^the merchant holds no MERCHANT role /,
  FUND_HOLDER_ROLE: /^the fund holder holds no FUND_HOLDER role /,
  INTEGRATION: /^(no integration with the processor is in force|the processor is not known to guarantee) /,
  STATEMENTS: /^outgoing payments wait for a complete statement of the processor's account: /,
};

/** A key by which the merchant of this tenant may read, and null if it has none or gets no answer after a restore. */
const READER = `(SELECT min(l.login_name::text) FROM vr.login_binding l JOIN pg_roles ON rolname = l.login_name
                  WHERE l.tenant_id = t.tenant_id AND 'read' = ANY (l.scopes) AND NOT vr.awaits_recovery_resume(t))`;
/** What that key is told, in the transaction of the connection. Row-level security hides some accounts from it (0009). */
async function toldTo<T>(c: pg.PoolClient, key: string, call: string): Promise<T> {
  await c.query(`SET LOCAL SESSION AUTHORIZATION ${pg.escapeIdentifier(key)}`);
  const { rows: [r] } = await c.query<{ a: T }>(`SELECT vr_api.${call} AS a`);
  await c.query('SET LOCAL SESSION AUTHORIZATION DEFAULT');
  return r!.a;
}

/** What a merchant is told about its money (0059), against the books: by its own key, from which row-level security hides some accounts,
 *  or by the function if it has no such key. The parts are the accounts, and add up to the claim. What can go out is what the gate and
 *  the two accounts that every payment takes from would let through. What is confirmed is the last statement that follows the first one
 *  without a hole. */
export async function assertPosition(book: string, db: pg.Pool = admin): Promise<void> {
  if (!await scalar<boolean>(`SELECT to_regproc('vr_api.merchant_position') IS NOT NULL`, [], db)) return; // a database before 0059
  // Since 0066: what the lines until then set aside and did not give back, for every payment that was sent and of which the books have no debit.
  const aside = await scalar<boolean>(`SELECT to_regproc('vr.set_aside_in') IS NOT NULL`, [], db) ? `, 'set_aside', (
      SELECT coalesce(sum(greatest(y.held, 0)), 0)::text FROM (
        SELECT sum(CASE l.event_type WHEN 'SET_ASIDE' THEN l.amount ELSE -l.amount END) AS held
          FROM vr.statement_in_force z JOIN vr.statement_line l USING (statement_id)
          JOIN vr.execution_instruction i ON i.perimeter_id = z.perimeter_id AND i.provider_execution_id::text = l.related_ref
         WHERE z.perimeter_id = b.perimeter_id AND z.period_from <= s.last_from AND l.event_type IN ('SET_ASIDE', 'SET_ASIDE_RETURNED')
           AND i.dispatch_committed_at IS NOT NULL AND i.state <> 'EXECUTED'
           AND NOT EXISTS (SELECT 1 FROM vr.external_movement m JOIN vr.recorded_movement r USING (perimeter_id, movement_ref)
                            WHERE m.instruction_id = i.instruction_id AND r.event_type = 'EXECUTED')
         GROUP BY i.instruction_id) y)` : '';
  const c = await db.connect();
  try {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const { rows: [r] } = await c.query<{ p: Position; key: string | null; money: Record<string, string>; shown: Position['confirmed'] }>(`
      SELECT vr.position_of_book(t, b, statement_timestamp()) AS p,
             ${READER} AS key,
             (SELECT jsonb_object_agg(a.chart_code, x.balance::text) FROM vr.account a JOIN vr.account_balance x USING (account_id)
               WHERE a.book_id = b.book_id) AS money,
             (SELECT jsonb_build_object('until', vr.utc_text(s.until), 'balance', x.closing_balance::text, 'comparison', k.state,
                                        'breaks', k.break_count${aside})
                FROM vr.statement_in_force x JOIN vr.statement_comparison k USING (statement_id)
               WHERE x.perimeter_id = b.perimeter_id AND x.period_from = s.last_from ORDER BY k.run_no DESC LIMIT 1) AS shown
        FROM vr.book b JOIN vr.tenant t USING (tenant_id) LEFT JOIN (${COMPLETE_STATEMENTS}) s
                       ON s.perimeter_id = b.perimeter_id
                          AND (vr.integration_known(b.perimeter_id, NULL)).guarantees->>'STATEMENT_IS_COMPLETE' = 'YES'
       WHERE b.book_id = $1 AND b.book_class = 'SERVICING'`, [book]);
    if (!r) return; // a book of VolumeRail itself
    let { p } = r;
    if (r.key) p = (await toldTo<{ books: Position[] }>(c, r.key, 'merchant_position()')).books.find((b) => b.book_id === book)!;
    const held = (chart: string) => BigInt(r.money?.[chart] ?? 0);
    const parts = { available: 'M200', pending: 'M210', held: 'M220', in_flight: 'M230', settling: 'M240', frozen: 'M250' } as const;
    for (const [part, chart] of Object.entries(parts)) assert.equal(p[part as keyof typeof parts], String(held(chart)), `${part} is not ${chart}`);
    assert.equal(p.claim, String(Object.values(parts).reduce((sum, chart) => sum + held(chart), 0n)), 'the parts do not add up to the claim');
    assert.equal(p.missing, String(held('X900') - held('X901')), 'what is missing is not what the processor took and nobody explained');
    assert.equal(held('P100'), held('M200') - held('X900') + held('X901'), 'what is accessible is not what is available less what is missing');
    const gate = await c.query('SELECT vr.require_execution_open(t, b) FROM vr.book b JOIN vr.tenant t USING (tenant_id) WHERE b.book_id = $1', [book])
      .then(() => null, (e: Error) => e.message);
    assert.equal(gate === null, p.closed_by.length === 0, `closed by ${p.closed_by.join(' and ') || 'nothing'}, and the gate says: ${gate}`);
    if (gate !== null) assert.match(gate, GATE[p.closed_by[0]!]!);
    assert.equal(p.spendable, String(gate === null ? held('P100') : 0n), 'what can go out is another amount');
    const { age_seconds, ...said } = p.confirmed ?? { age_seconds: null };
    assert.deepEqual(p.confirmed && said, r.shown, 'something else is confirmed');
    if (p.confirmed) assert.ok(age_seconds! >= 0);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

/** What waits for a merchant in one of its accounts, and what is on its way to its bank, as merchant_work shows it (0060). */
export interface MerchantWork {
  book_id: string; asset_id: string; more_payments: number; more_settlements: number;
  payments: { order_id: string; merchant_ref: string; direction: string; amount: string; fee_cap: string; method: string | null;
              destination_digest: string | null; next_action: string; waits_since: string; until: string; instruction_id: string;
              payload_digest: string; review: Review | null }[];
  settlements: { batch_id: string; total: string; arrived: string; returned: string; outstanding: string; sent_at: string; due_at: string;
                 overdue: boolean }[];
}

/** What the merchant's own key is told to do (0060), against the queue of operations and the books: the same payments that the queue
 *  gives to the merchant, each with the instruction and the digest that its command takes, and what has not arrived is what is settling. */
export async function assertMerchantWork(book: string, db: pg.Pool = admin): Promise<void> {
  if (!await scalar<boolean>(`SELECT to_regproc('vr_api.merchant_work') IS NOT NULL`, [], db)) return; // a database before 0060
  const c = await db.connect();
  try {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const { rows: [r] } = await c.query<{ key: string | null }>(
      `SELECT ${READER} AS key FROM vr.book b JOIN vr.tenant t USING (tenant_id) WHERE b.book_id = $1 AND b.book_class = 'SERVICING'`, [book]);
    if (!r?.key) return;
    const { as_of, books } = await toldTo<{ as_of: string; books: MerchantWork[] }>(c, r.key, 'merchant_work(1000)');
    const mine = books.find((b) => b.book_id === book)!;
    const { rows } = await c.query(`
      SELECT i.order_id, q->>'next_action' AS next_action, i.instruction_id, i.payload_digest
        FROM vr.book b JOIN vr.tenant t USING (tenant_id),
             jsonb_array_elements(vr.work_of_book(t, b, $2, '7 days', '7 days', 100000)->'items') q
             JOIN vr.execution_instruction i ON i.order_id = (q->>'subject_id')::uuid
       WHERE b.book_id = $1 AND q->>'owner' = 'merchant'`, [book, as_of]);
    const inOrder = (x: { order_id: string }[]) => [...x].sort((a, b) => (a.order_id < b.order_id ? -1 : 1));
    assert.deepEqual(inOrder(mine.payments.map(({ order_id, next_action, instruction_id, payload_digest }) =>
      ({ order_id, next_action, instruction_id, payload_digest }))), inOrder(rows), 'the merchant and operations are told different things');
    const settling = (await c.query<{ m: string }>(`SELECT coalesce(vr.balance_of($1, 'M240'), 0)::text AS m`, [book])).rows[0]!.m;
    for (const s of mine.settlements) {
      assert.equal(BigInt(s.outstanding), BigInt(s.total) - BigInt(s.arrived) - BigInt(s.returned), 'what is outstanding has arrived or come back');
    }
    assert.equal(String(mine.settlements.reduce((sum, s) => sum + BigInt(s.outstanding), 0n)), settling, 'what has not arrived is not what is settling');
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

/** What a gateway is told to do in one account, as dispatch_work shows it (0068). */
export type GatewayStep = 'SEND' | 'SEND_AGAIN' | 'REPORT' | 'RELEASE_HOLD' | 'CLOSE';
export interface GatewayWork {
  as_of: string; book_id: string; closed_by: string[]; more: GatewayStep[];
  payments: { instruction_id: string; provider_execution_id: string; next_action: GatewayStep; until: string | null }[];
}
/** What a command of the gateway says to a payment, in a part of the transaction that is undone: null if it takes it. */
const tried = (commands: Record<string, string>) => `
  CREATE FUNCTION pg_temp.tried(p_step text, p_id uuid) RETURNS text LANGUAGE plpgsql AS $f$
  BEGIN
    CASE p_step ${Object.entries(commands).map(([step, command]) => `WHEN '${step}' THEN PERFORM vr_api.${command};`).join('\n')} END CASE;
    RAISE EXCEPTION USING ERRCODE = 'UNDO1';
  EXCEPTION WHEN SQLSTATE 'UNDO1' THEN RETURN NULL; WHEN OTHERS THEN RETURN SQLSTATE || ' ' || SQLERRM;
  END $f$`;
const NEW_KEY = `'tried-' || gen_random_uuid()`;
const TRIED = tried({ SEND: `commit_dispatch(p_id, ${NEW_KEY})`, SEND_AGAIN: `authorize_send(p_id, ${NEW_KEY})`,
                      REPORT: `record_dispatch_outcome(p_id, 'UNKNOWN')`, RELEASE_HOLD: 'expire_hold(p_id)',
                      CLOSE: `close_sends(p_id, '{}', true)` });
/** The account at the processor, and a key of the merchant's gateway. */
const GATEWAY = `
  SELECT b.perimeter_id AS perimeter, (SELECT min(l.login_name::text) FROM vr.login_binding l JOIN pg_roles ON rolname = l.login_name
                                        WHERE l.tenant_id = b.tenant_id AND l.purpose = 'gateway') AS gateway
    FROM vr.book b WHERE b.book_id = $1 AND b.book_class = 'SERVICING'`;
/** Tries each step of each of these, as the gateway. */
async function triedAs<T extends string>(c: pg.PoolClient, open: { id: string; steps: T[] }[]): Promise<Map<string, string | null>> {
  const said = new Map<string, string | null>();
  for (const { id, steps } of open) {
    for (const step of steps) {
      said.set(`${step} ${id}`, (await c.query<{ said: string | null }>('SELECT pg_temp.tried($1, $2) AS said', [step, id])).rows[0]!.said);
    }
  }
  return said;
}

/** What a gateway is told to do (0068), against its own commands: each of the payments that it is told of is taken by the command of its
 *  step, and each other one that has not ended is refused. The queue of operations leaves the same ones to the gateway, but for those that
 *  wait until the account is open again. Of the payments that wait it tries the first `n` in each state. One that is closed (0079) is not
 *  closed again: the command only repeats its answer. */
export async function assertGatewayWork(book: string, db: pg.Pool = admin, n = 40): Promise<void> {
  if (!await scalar<boolean>(`SELECT to_regproc('vr_api.dispatch_work') IS NOT NULL`, [], db)) return; // a database before 0068
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const { rows: [r] } = await c.query<{ perimeter: string; gateway: string | null }>(GATEWAY, [book]);
    if (!r?.gateway) return;
    await c.query(TRIED);
    const { rows: open } = await c.query<{ id: string; steps: GatewayStep[] }>(`
      SELECT id, steps FROM (
        SELECT i.instruction_id AS id, row_number() OVER (PARTITION BY i.state ORDER BY i.created_at, i.instruction_id) AS place,
               CASE WHEN i.state = 'PREPARED' THEN ARRAY['SEND', 'RELEASE_HOLD', 'CLOSE']
                    WHEN to_jsonb(i)->>'sends_closed_at' IS NOT NULL THEN ARRAY['SEND_AGAIN'] WHEN i.state = 'UNKNOWN' THEN ARRAY['SEND_AGAIN', 'CLOSE']
                    WHEN a.instruction_id IS NULL THEN ARRAY['SEND', 'REPORT', 'CLOSE'] ELSE ARRAY['REPORT', 'CLOSE'] END AS steps
          FROM vr.execution_instruction i LEFT JOIN vr.send_authorization a USING (instruction_id)
         WHERE i.book_id = $1 AND i.state IN ('PREPARED', 'DISPATCH_COMMITTED', 'UNKNOWN')) x WHERE place <= $2`, [book, n]);
    const { rows: queue } = await c.query<{ id: string; step: string }>(`
      SELECT i.instruction_id AS id, q->>'next_action' AS step
        FROM vr.book b JOIN vr.tenant t USING (tenant_id),
             jsonb_array_elements(vr.work_of_book(t, b, clock_timestamp(), '7 days', '7 days', 100000)->'items') q
             JOIN vr.execution_instruction i ON i.order_id = (q->>'subject_id')::uuid
       WHERE b.book_id = $1 AND q->>'owner' = 'gateway'`, [book]);
    await c.query(`SET LOCAL SESSION AUTHORIZATION ${pg.escapeIdentifier(r.gateway)}`);
    const told = (await c.query<{ a: GatewayWork }>(`SELECT vr_api.dispatch_work($1, '{}', 0, 1000) AS a`, [r.perimeter])).rows[0]!.a;
    const said = await triedAs(c, open);
    await c.query('SET LOCAL SESSION AUTHORIZATION DEFAULT');
    // The clock went on: a command knows the time at which its transaction began, and what ends in between is one thing now and another then.
    const { rows: ending } = await c.query<{ id: string }>(`
      SELECT i.instruction_id AS id FROM vr.execution_instruction i JOIN vr.reservation r USING (reservation_id)
        LEFT JOIN vr.send_authorization a USING (instruction_id), vr.integration_in_force(i.perimeter_id) v
       WHERE i.book_id = $1 AND (r.expires_at BETWEEN now() AND clock_timestamp()
                                 OR a.authorized_at + make_interval(secs => v.resend_seconds) BETWEEN now() AND clock_timestamp())`, [book]);
    const still = (x: string) => !ending.some(({ id }) => x.endsWith(id));
    const named = told.payments.map((p) => `${p.next_action} ${p.instruction_id}`).filter(still);
    // One that can be closed is not reported first, though the command would take that too.
    const taken = [...said].filter(([x, why]) => why === null && still(x)).map(([x]) => x)
      .filter((x) => !x.startsWith('REPORT ') || said.get(x.replace('REPORT', 'CLOSE')) !== null);
    for (const x of named) assert.ok(!said.get(x), `a gateway is told to ${x}, and the command says: ${said.get(x)}`);
    const all = open.length < n && told.more.length === 0;
    if (all) sameThings(named, taken, 'a gateway is not told of everything that its commands take');
    const inQueue = queue.map((q) => `${q.step === 'AWAIT_DISPATCH' ? 'SEND' : q.step} ${q.id}`).filter(still)
      .filter((x) => told.closed_by.length === 0 || !x.startsWith('SEND '));
    const waiting = new Set(open.filter((x) => x.steps.includes('RELEASE_HOLD')).map((x) => x.id));
    if (all) sameThings(named.filter((x) => waiting.has(x.split(' ')[1]!)), inQueue, 'the queue leaves other payments to the gateway');
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

/** What a gateway is told to do about the requests to players of one account, as collection_work shows it (0072). */
export type RequestStep = 'SEND' | 'SEND_AGAIN' | 'REPORT' | 'EXPIRE';
export interface RequestWork {
  as_of: string; book_id: string; closed_by: string[]; more: RequestStep[];
  requests: { intent_id: string; provider_execution_id: string; next_action: RequestStep; until: string | null }[];
}
const TRIED_REQUEST = tried({ SEND: `dispatch_collection(p_id, ${NEW_KEY})`, SEND_AGAIN: `dispatch_collection(p_id, ${NEW_KEY})`,
                              REPORT: `record_collection_outcome(p_id, 'UNKNOWN')`, EXPIRE: 'expire_collection(p_id)' });
/** The same of the requests to players (0072): each one that a gateway is told of is taken by the command of its step, and each other one that
 *  has not ended is refused. No queue shows them. */
export async function assertRequestWork(book: string, db: pg.Pool = admin, n = 40): Promise<void> {
  if (!await scalar<boolean>(`SELECT to_regproc('vr_api.collection_work') IS NOT NULL`, [], db)) return; // a database before 0072
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const { rows: [r] } = await c.query<{ perimeter: string; gateway: string | null }>(GATEWAY, [book]);
    if (!r?.gateway) return;
    await c.query(TRIED_REQUEST);
    const { rows: open } = await c.query<{ id: string; steps: RequestStep[] }>(`
      SELECT id, steps FROM (
        SELECT i.intent_id AS id, row_number() OVER (PARTITION BY i.state ORDER BY i.created_at, i.intent_id) AS place,
               CASE i.state WHEN 'ACCEPTED' THEN ARRAY['SEND', 'EXPIRE'] WHEN 'UNKNOWN' THEN ARRAY['SEND_AGAIN'] ELSE ARRAY['REPORT'] END AS steps
          FROM vr.collection_intent i
         WHERE i.perimeter_id = $1 AND i.state IN ('ACCEPTED', 'DISPATCH_COMMITTED', 'UNKNOWN')) x WHERE place <= $2`, [r.perimeter, n]);
    await c.query(`SET LOCAL SESSION AUTHORIZATION ${pg.escapeIdentifier(r.gateway)}`);
    const told = (await c.query<{ a: RequestWork }>(`SELECT vr_api.collection_work($1, '{}', 0, 1000) AS a`, [r.perimeter])).rows[0]!.a;
    const said = await triedAs(c, open);
    await c.query('SET LOCAL SESSION AUTHORIZATION DEFAULT');
    // The clock went on: what ends in between is one thing now and another then.
    const { rows: ending } = await c.query<{ id: string }>(`
      SELECT i.intent_id AS id FROM vr.collection_intent i, vr.integration_in_force(i.perimeter_id) v
       WHERE i.perimeter_id = $1 AND (i.open_until BETWEEN now() AND clock_timestamp()
                                      OR i.sent_at + make_interval(secs => v.resend_seconds) BETWEEN now() AND clock_timestamp())`, [r.perimeter]);
    const still = (x: string) => !ending.some(({ id }) => x.endsWith(id));
    const named = told.requests.map((x) => `${x.next_action} ${x.intent_id}`).filter(still);
    for (const x of named) assert.ok(!said.get(x), `a gateway is told to ${x}, and the command says: ${said.get(x)}`);
    if (open.length < n && told.more.length === 0) {
      sameThings(named, [...said].filter(([x, why]) => why === null && still(x)).map(([x]) => x),
                 'a gateway is not told of every request that its commands take');
    }
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

/** What the worker that asks a processor is told (contracts/open-questions.json). */
export interface OpenQuestions { as_of: string; book_id: string; questions: Question[]; more: Question['about'][] }
export type { Question };

/** What a processor has to be asked about (0069): what waits in these queues of operations, and since 0072 the requests to players that were
 *  handed out, or of which the books cannot know it after a restore, and that have no end. */
const QUEUES = { UNKNOWN_RESULT: 'RESULT', FEE: 'FEE', COLLECTION: 'RELEASE' };
export async function assertOpenQuestions(book: string, db: pg.Pool = admin): Promise<void> {
  if (!await scalar<boolean>(`SELECT to_regproc('vr_api.open_questions') IS NOT NULL`, [], db)) return; // a database before 0069
  const c = await db.connect();
  try {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const { rows: [r] } = await c.query<{ perimeter: string; recon: string | null; queue: string[] }>(`
      SELECT b.perimeter_id AS perimeter,
             (SELECT min(l.login_name::text) FROM vr.login_binding l JOIN pg_roles ON rolname = l.login_name
               WHERE l.tenant_id = b.tenant_id AND l.purpose = 'reconciliation') AS recon,
             ARRAY(SELECT ($2::jsonb->>(q->>'queue')) || ' ' || coalesce(i.instruction_id::text, q->>'subject_id')
                     FROM jsonb_array_elements(vr.work_of_book(t, b, clock_timestamp(), '7 days', '7 days', 100000)->'items') q
                          LEFT JOIN vr.execution_instruction i ON i.order_id = (q->>'subject_id')::uuid
                    WHERE $2::jsonb ? (q->>'queue')) AS queue
        FROM vr.book b JOIN vr.tenant t USING (tenant_id) WHERE b.book_id = $1 AND b.book_class = 'SERVICING'`, [book, JSON.stringify(QUEUES)]);
    if (!r?.recon) return;
    const { rows: requests } = await scalar<boolean>(`SELECT to_regproc('vr_api.collection_work') IS NOT NULL`, [], c)
      ? await c.query<{ x: string }>(`SELECT 'REQUEST ' || i.intent_id AS x FROM vr.collection_intent i, vr.authority_epoch e
          WHERE i.perimeter_id = $1 AND i.ended_at IS NULL AND (i.sent_at IS NOT NULL OR i.authorization_epoch <> e.current_epoch)`, [r.perimeter])
      : { rows: [] }; // a database before 0072
    await c.query(`SET LOCAL SESSION AUTHORIZATION ${pg.escapeIdentifier(r.recon)}`);
    const { rows: [told] } = await c.query<{ a: OpenQuestions }>('SELECT vr_api.open_questions($1, p_limit => 1000) AS a', [r.perimeter]);
    const { questions, more, as_of } = told!.a;
    if (more.length > 0) return;
    sameThings(questions.map((q) => `${q.about} ${q.subject_id}`), [...r.queue, ...requests.map(({ x }) => x)],
               'the queue waits for other answers of the processor');
    await c.query('SET LOCAL SESSION AUTHORIZATION DEFAULT');
    if (!await scalar<boolean>(`SELECT to_regclass('vr.not_found') IS NOT NULL`, [], c)) return; // a database before 0079
    await assertNotFoundCounts(book, as_of, r.recon, questions, c);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

/** For which payments the answer "not found" counts (0079): tried with each payment that the gateway has closed. What is named is taken, and nothing
 *  ends that is not named. */
async function assertNotFoundCounts(book: string, asOf: string, recon: string, questions: Question[], c: pg.PoolClient): Promise<void> {
  const named = new Map(questions.filter((q) => q.not_found_through !== null).map((q) => [q.subject_id, q.not_found_through]));
  const { rows: closed } = await c.query<{ id: string; name: string; perimeter: string; integration: string | null; evidence: string | null }>(`
    SELECT i.instruction_id AS id, i.provider_execution_id AS name, i.perimeter_id AS perimeter, i.integration,
           (SELECT min(l.login_name::text) FROM vr.login_binding l JOIN pg_roles ON rolname = l.login_name
             WHERE l.tenant_id = i.tenant_id AND l.purpose = 'evidence') AS evidence
      FROM vr.execution_instruction i WHERE i.book_id = $1 AND i.state = 'UNKNOWN' AND i.sends_closed_at IS NOT NULL LIMIT 20`, [book]);
  const as = async (login: string, call: string, args: unknown[]): Promise<Error | null> => {
    await c.query(`SET LOCAL SESSION AUTHORIZATION ${pg.escapeIdentifier(login)}`);
    return c.query(`SELECT vr_api.${call}`, args).then(() => null, (e: Error) => e);
  };
  for (const x of closed.filter((y) => y.evidence !== null)) {
    await c.query('SAVEPOINT one');
    const notTaken = await as(x.evidence!, 'record_not_found($1, $2, $3, $4, $5)', [x.perimeter, x.name, x.integration, asOf, sha(x.id)]);
    if (named.has(x.id)) assert.equal(notTaken, null, 'the answer that this payment is not found is asked for, and not taken');
    if (notTaken === null && !named.has(x.id)) {
      assert.ok(await as(recon, 'recognize_not_received($1)', [x.id]), 'a payment ends if it is not found, and nobody is told to ask for that');
    }
    await c.query('ROLLBACK TO SAVEPOINT one');
  }
  const { rows: open } = await c.query(`
    SELECT instruction_id, state FROM vr.execution_instruction
     WHERE instruction_id = ANY ($1) AND (state <> 'UNKNOWN' OR sends_closed_at IS NULL)`, [[...named.keys()]]);
  assert.deepEqual(open, [], 'the answer "not found" is said to count for payments that may still be sent, or have ended');
}

/** What was held for a payment that never arrived is only given back with four proofs (0079), each of them read from the tables: nobody was handed
 *  the payment since it was closed; nothing of it could arrive any more; the processor was asked after that; and the complete statements reach
 *  an hour beyond it. */
async function assertNeverArrived(book: string, db: pg.Pool): Promise<void> {
  if (!await scalar<boolean>(`SELECT to_regclass('vr.not_found') IS NOT NULL`, [], db)) return; // a database before 0079
  const { rows } = await db.query(`
    SELECT i.instruction_id, i.state, x.* FROM (
      SELECT i.*, (SELECT j.evidence_ref FROM vr.reservation r JOIN vr.journal j ON j.journal_id = r.principal_journal_id
                    WHERE r.reservation_id = i.reservation_id AND j.journal_kind = 'J10') AS ended_by
        FROM vr.execution_instruction i WHERE i.book_id = $1) i
      LEFT JOIN vr.not_found n ON n.answer_id::text = i.ended_by, LATERAL (
        SELECT EXISTS (SELECT 1 FROM vr.send_exchange x WHERE x.instruction_id = i.instruction_id AND x.authorized_at > i.sends_closed_at) AS handed_out_since,
               n.answer_id IS NULL AND i.ended_by IS NOT NULL AND NOT EXISTS (
                 SELECT 1 FROM vr.observation o WHERE o.observation_id::text = i.ended_by AND o.assertion = 'NO_EXECUTION') AS nothing_says_so,
               n.answer_id IS NOT NULL AND NOT coalesce(n.instruction_id = i.instruction_id AND NOT n.may_arrive AND n.asked_after >= i.sends_closed_at, false)
                 AS not_asked,
               n.answer_id IS NOT NULL AND i.may_arrive AND NOT coalesce(r.recorded_at <= n.asked_after, false) AS may_arrive,
               n.answer_id IS NOT NULL AND NOT EXISTS (
                 SELECT 1 FROM (${COMPLETE_STATEMENTS}) s WHERE s.perimeter_id = i.perimeter_id
                    AND s.until >= greatest(i.sends_closed_at, CASE WHEN i.may_arrive THEN r.recorded_at END) + interval '1 hour') AS not_shown
          FROM (SELECT min(v.recorded_at) AS recorded_at FROM vr.revocation v
                 WHERE v.perimeter_id = i.perimeter_id AND v.handed_out_before >= i.handed_out_until) r) x
     WHERE x.handed_out_since OR x.nothing_says_so OR x.not_asked OR x.may_arrive OR x.not_shown`, [book]);
  assert.deepEqual(rows, [], 'payments that ended without a proof, or were handed out after the gateway had closed them');
}

/** What the processor took as fees (0061): as the kernel adds it up for each day, against the journals of that day, against what each payment
 *  has consumed of its cap, and against what the merchant's own key is told of the last year. */
export async function assertFees(book: string, db: pg.Pool = admin): Promise<void> {
  if (!await scalar<boolean>(`SELECT to_regproc('vr_api.merchant_fees') IS NOT NULL`, [], db)) return; // a database before 0061
  const c = await db.connect();
  try {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const { rows: [r] } = await c.query<{ apart: string[] | null; capped: string; consumed: string; year: string; first: string; last: string;
                                          key: string | null }>(`
      WITH d AS (SELECT day, fee_of, f.amount AS told, x.amount AS taken
                   FROM (SELECT day, fee_of, amount FROM vr.fee_day WHERE book_id = $1) f
                   FULL JOIN (SELECT day, fee_of, amount FROM (${FEE_DAYS}) y WHERE y.book_id = $1) x USING (day, fee_of)),
           p AS (SELECT (statement_timestamp() AT TIME ZONE 'UTC')::date AS today)
      SELECT (SELECT array_agg(format('%s days ago, %s: %s and not %s', today - day, fee_of, told, taken) ORDER BY day, fee_of)
                FROM d, p WHERE told IS DISTINCT FROM taken) AS apart,
             (SELECT coalesce(sum(taken), 0)::text FROM d WHERE fee_of <> 'COLLECTION') AS capped,
             (SELECT coalesce(sum(fee_consumed), 0)::text FROM vr.reservation WHERE book_id = $1) AS consumed,
             (SELECT coalesce(sum(taken), 0)::text FROM d, p WHERE day BETWEEN today - 365 AND today) AS year,
             (SELECT to_char(today - 365, 'YYYY-MM-DD') FROM p) AS first, (SELECT to_char(today, 'YYYY-MM-DD') FROM p) AS last,
             (SELECT ${READER} FROM vr.book b JOIN vr.tenant t USING (tenant_id) WHERE b.book_id = $1 AND b.book_class = 'SERVICING') AS key`, [book]);
    assert.equal(r!.apart, null, 'the fees of a day are not what the books took on it');
    assert.equal(r!.capped, r!.consumed, 'the fees of payments are not what they have consumed of their caps');
    if (!r!.key) return;
    const { books } = await toldTo<{ books: { book_id: string; total: string }[] }>(c, r!.key, `merchant_fees('${r!.first}', '${r!.last}')`);
    assert.equal(books.find((b) => b.book_id === book)!.total, r!.year, 'the merchant is told other fees than the books took');
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

/** What a merchant is told about a player's payment and about a settlement (0063). */
export interface ToldOfCollection {
  collection_id: string; movement_ref: string; amount: string; state: string; refundable: string; has_contradiction: boolean; corrected: boolean;
  payer_ref: string; fees: { taken: string; from_pending: string }; refunds: { given_back: string; came_back: string; open: string };
  reconciliation_status: string; statements_until: string | null;
}
export interface ToldOfSettlement {
  as_of: string; batch_id: string; state: string; total: string; arrived: string; returned: string; outstanding: string; sent_at: string | null;
  due_at: string; overdue: boolean;
  destination_id: string; destination_digest: string; statements_until: string | null;
  lines: { obligation_id: string; amount: string; shown: string; arrived: string; returned: string; return_waits: string; outstanding: string;
           state: string; last_arrival_at: string | null }[];
}
export interface Page { kind: string; payments: Record<string, unknown>[]; more: boolean }
const LISTS = { PAYOUT: 'order_id', REFUND: 'order_id', COLLECTION: 'collection_id', SETTLEMENT: 'batch_id', REQUEST: 'intent_id' } as const;
type Listed = keyof typeof LISTS;

/** The lines of the complete statements of a book's account, and until when they reach. */
const SHOWN_TO = `
  s AS MATERIALIZED (
    SELECT s.* FROM vr.book b JOIN (${COMPLETE_STATEMENTS}) s USING (perimeter_id)
     WHERE b.book_id = $1 AND (vr.integration_known(b.perimeter_id, NULL)).guarantees->>'STATEMENT_IS_COMPLETE' = 'YES'),
  l AS MATERIALIZED (
    SELECT y.* FROM s, LATERAL (SELECT DISTINCT ON (x.period_from) x.statement_id FROM vr.statement x
                                 WHERE x.perimeter_id = s.perimeter_id AND x.period_from <= s.last_from
                                 ORDER BY x.period_from, x.version DESC) x JOIN vr.statement_line y USING (statement_id))`;
/** The last payments of players: the fees that the journals took and gave back, the refunds, and what the statements say of each movement. */
const PLAYERS_PAID = `
  WITH ${SHOWN_TO}
  SELECT c.collection_id::text AS id, c.amount::text AS amount, c.state = 'AVAILABLE' AND NOT c.contradiction_flag AS free,
         f.taken::text AS taken, f.from_pending::text AS from_pending, vr.utc_text((SELECT until FROM s)) AS until,
         (SELECT coalesce(jsonb_agg(jsonb_build_object('state', o.state, 'amount', o.amount::text, 'back', o.returned_amount::text)), '[]')
            FROM vr.payment_order o WHERE o.refund_of_collection_id = c.collection_id) AS refunds,
         ARRAY(SELECT CASE WHEN x.lines > 0 AND x.same THEN 'MATCHED' WHEN x.lines > 0 OR o.received_at < (SELECT until FROM s) THEN 'CONFLICT'
                           ELSE 'PENDING' END
                 FROM vr.journal j JOIN vr.external_movement m USING (journal_id) JOIN vr.observation o ON o.observation_id = m.first_observation_id,
                      LATERAL (SELECT count(*) AS lines, bool_and(l.direction = m.direction AND l.event_type = o.assertion AND l.amount = CASE
                                        WHEN m.classification = 'COLLECTION' THEN c.amount
                                        ELSE coalesce((SELECT k.corrected_amount FROM vr.fee_correction k WHERE k.movement_ref = m.movement_ref
                                                          AND k.perimeter_id = m.perimeter_id ORDER BY k.version DESC LIMIT 1), m.amount) END) AS same
                                 FROM l WHERE l.movement_ref = m.movement_ref) x
                WHERE j.reference_id = c.collection_id) AS said
    FROM (SELECT * FROM vr.collection WHERE book_id = $1 ORDER BY created_at DESC, collection_id DESC LIMIT 5) c, LATERAL (
      SELECT coalesce(sum(x.amount), 0) AS taken, coalesce(sum(x.amount) FILTER (WHERE x.pending), 0) AS from_pending
        FROM (SELECT CASE WHEN j.reverses_journal_id IS NULL THEN e.amount ELSE -e.amount END AS amount, j.journal_kind IN ('J18', 'R18') AS pending
                FROM vr.journal j LEFT JOIN vr.journal r ON r.journal_id = j.reverses_journal_id
                     JOIN vr.entry e ON e.journal_id = j.journal_id AND e.side = 'D'
               WHERE coalesce(r.reference_id, j.reference_id) = c.collection_id AND j.journal_kind IN ('J04', 'J18', 'R04', 'R18')) x) f
   ORDER BY c.created_at DESC, c.collection_id DESC`;
/** The last settlements: what the statements, the receipts and the returns of each line come to. */
const SETTLEMENTS_WENT = `
  WITH ${SHOWN_TO}
  SELECT b.batch_id::text AS id, b.total::text AS total, b.committed_at IS NOT NULL AS sent, vr.utc_text((SELECT until FROM s)) AS until, (
           SELECT coalesce(jsonb_agg(jsonb_build_object('obligation_id', o.obligation_id, 'amount', o.amount::text,
                    'shown', (SELECT coalesce(sum(l.amount), 0)::text FROM l WHERE l.event_type = 'SETTLEMENT' AND l.related_ref = o.obligation_id::text),
                    'arrived', (SELECT coalesce(sum(d.amount), 0)::text FROM vr.discharge d WHERE d.obligation_id = o.obligation_id),
                    'returned', (SELECT coalesce(sum(r.amount), 0)::text FROM vr.payment_reversal r
                                  WHERE r.obligation_id = o.obligation_id AND r.state = 'POSTED'),
                    'return_waits', (SELECT coalesce(sum(r.amount), 0)::text FROM vr.payment_reversal r
                                      WHERE r.obligation_id = o.obligation_id AND r.state NOT IN ('POSTED', 'REJECTED_EVIDENCE'))) ORDER BY o.batch_line), '[]')
             FROM vr.obligation o WHERE o.settlement_batch_id = b.batch_id) AS lines
    FROM vr.settlement_batch b WHERE b.book_id = $1 ORDER BY b.approved_at DESC, b.batch_id DESC LIMIT 5`;

/** What a merchant asks a player for (0071); `payer` stands for the player. */
export interface Asked { intent_id: string; state: string; provider_execution_id: string; open_until: string; replayed: boolean; payer: string }
export async function askPlayer(w: MerchantWorld, o: {
  amount?: string; ref?: string; key?: string; method?: string; payer?: string; seconds?: number; book?: string; k?: Kernel;
} = {}): Promise<Asked> {
  const payer = o.payer ?? sha(`payer-${uid()}`);
  const x = await (o.k ?? w.api).call<Omit<Asked, 'payer'>>('accept_collection', [o.key ?? `idem-${uid()}`, o.ref ?? `request-${uid()}`,
    o.book ?? w.book, o.amount ?? '100', o.method ?? 'MTN_MOMO_GH', payer, o.seconds ?? 900]);
  return { ...x, payer };
}
/** Whether people can say in this database which request a payment answers (0075). */
const canMatch = (db: pg.Pool): Promise<boolean> => scalar<boolean>(`SELECT to_regclass('vr.collection_match') IS NOT NULL`, [], db);

/** After requests were moved to another time in the tables: their account counts the days of its requests again (0073). */
export async function countDaysAgain(perimeter: string, db: pg.Pool = admin): Promise<void> {
  await behindTheTriggers('DELETE FROM vr.intent_day WHERE perimeter_id = $1', [perimeter], db);
  await behindTheTriggers(`INSERT INTO vr.intent_day (tenant_id, perimeter_id, day, counted_as, requests, amount, last_seq, heard_until)
                           SELECT * FROM (${intentDays(await canMatch(db))}) d WHERE d.perimeter_id = $1`, [perimeter], db);
}
/** The time of a request has been over for so many seconds. It was made an hour earlier, maybe on the day before. */
export async function timeOver(x: Pick<Asked, 'intent_id'>, seconds = 0, db: pg.Pool = admin): Promise<void> {
  await behindTheTriggers(`UPDATE vr.collection_intent SET created_at = created_at - interval '1 hour',
                             open_until = clock_timestamp() - make_interval(secs => $2) WHERE intent_id = $1`, [x.intent_id, seconds], db);
  if (!await scalar<boolean>(`SELECT to_regclass('vr.intent_day') IS NOT NULL`, [], db)) return;
  await countDaysAgain(await scalar<string>('SELECT perimeter_id FROM vr.collection_intent WHERE intent_id = $1', [x.intent_id], db), db);
}
/** What is told of it (contracts/collection-intent.json). */
export interface IntentTold {
  intent_id: string; merchant_ref: string; as_of: string; book_id: string; asset_id: string; amount: string; method: string; payer_ref: string;
  recorded_at: string; open_until: string; asked_at: string | null; status: string; received: string;
  payments: { collection_id: string; state: string; amount: string; refundable: string; intent_id: string }[];
  differs: string[]; may_still_arrive: boolean; next_action: string; next_action_by: string | null;
}
/** Which request every payment of an account answers (0075): the one that the processor names for it, or else the one that two people named last.
 *  Their word also stands if the books did not know the request yet when the processor named it (0076). A payment waits for them only if nobody has said
 *  it yet, and each one waits whose payer was asked before it came and is not known to have paid. */
export async function assertMatches(book: string, db: pg.Pool = admin): Promise<void> {
  if (!await canMatch(db)) return;
  const { rows } = await db.query<{ wrong: string }>(`
    WITH named AS (SELECT o.perimeter_id, o.movement_ref, i.intent_id, bool_or(coalesce(x.tried_at, o.received_at) >= i.created_at) AS known
                     FROM vr.book b JOIN vr.observation o USING (perimeter_id) JOIN vr.inbox x USING (observation_id)
                     JOIN vr.collection_intent i ON i.perimeter_id = o.perimeter_id AND i.provider_execution_id = o.provider_execution_id
                    WHERE b.book_id = $1 AND o.assertion = 'COLLECTION_CREDIT' AND x.state = 'DONE' GROUP BY 1, 2, 3),
         said AS (SELECT DISTINCT ON (k.collection_id) k.collection_id, k.intent_id
                    FROM vr.collection_match k JOIN vr.collection c USING (collection_id) WHERE c.book_id = $1
                   ORDER BY k.collection_id, k.db_seq DESC),
         asked AS (SELECT i.perimeter_id, i.payer_ref, i.open_until, min(e.authorized_at) AS at
                     FROM vr.book b JOIN vr.collection_intent i USING (perimeter_id) JOIN vr.collection_send e USING (intent_id)
                    WHERE b.book_id = $1 AND i.state IN ('DISPATCH_COMMITTED', 'ACKNOWLEDGED', 'UNKNOWN', 'CLOSED')
                      AND NOT EXISTS (SELECT 1 FROM vr.collection_match k WHERE k.from_intent_id = i.intent_id)
                    GROUP BY i.intent_id)
    SELECT DISTINCT w.wrong
      FROM vr.collection c JOIN vr.external_movement m USING (perimeter_id, movement_ref) JOIN vr.observation f ON f.observation_id = m.first_observation_id
      LEFT JOIN named n ON n.perimeter_id = c.perimeter_id AND n.movement_ref = c.movement_ref LEFT JOIN said s ON s.collection_id = c.collection_id,
           LATERAL (SELECT CASE
             WHEN c.intent_id IS DISTINCT FROM coalesce(CASE WHEN n.known OR s.collection_id IS NULL THEN n.intent_id END, s.intent_id)
               THEN 'a payment does not answer the request that was said last'
             WHEN c.may_answer AND s.collection_id IS NOT NULL THEN 'a payment still waits for two people who have decided on it'
             WHEN NOT c.may_answer AND c.intent_id IS NULL AND s.collection_id IS NULL AND EXISTS (
                    SELECT 1 FROM asked a WHERE a.perimeter_id = c.perimeter_id AND a.payer_ref = c.payer_ref AND a.at <= f.received_at
                                            AND a.open_until > f.received_at - interval '6 days')
               THEN 'a payment may answer a request, and nobody is asked which' END AS wrong) w
     WHERE c.book_id = $1 AND w.wrong IS NOT NULL ORDER BY 1`, [book]);
  assert.deepEqual(rows.map((x) => x.wrong), [], 'which request a payment answers');
}
/** What a merchant's own key is told of its last requests, against the evidence that names them and what two people have said (0075). No journal
 *  knows a request. */
export async function assertIntents(book: string, db: pg.Pool = admin): Promise<void> {
  if (!await scalar<boolean>(`SELECT to_regproc('vr_api.collection_intent_status') IS NOT NULL`, [], db)) return; // a database before 0071
  const c = await db.connect();
  try {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const { rows } = await c.query<{ key: string | null; id: string; sent: boolean; refused: boolean; closed: boolean; journals: number;
                                     paid: [string, string][] }>(`
      SELECT (SELECT ${READER} FROM vr.tenant t WHERE t.tenant_id = b.tenant_id) AS key, i.intent_id AS id,
             EXISTS (SELECT 1 FROM vr.collection_send s WHERE s.intent_id = i.intent_id) AS sent,
             'NO_EXECUTION' = ANY (e.assertions) AS refused, (SELECT count(*)::int FROM vr.journal j WHERE j.reference_id = i.intent_id) AS journals,
             to_jsonb(i) ->> 'closed_at' IS NOT NULL AS closed, -- since 0074
             (SELECT coalesce(jsonb_agg(jsonb_build_array(p.collection_id, p.amount::text) ORDER BY p.created_at, p.collection_id), '[]')
                FROM vr.collection p WHERE p.perimeter_id = i.perimeter_id AND (p.movement_ref = ANY (e.credits) ${await canMatch(db) ? `
                 OR p.movement_ref = ANY (e.early) AND NOT EXISTS (SELECT 1 FROM vr.collection_match k WHERE k.collection_id = p.collection_id)
                 OR i.intent_id = (SELECT k.intent_id FROM vr.collection_match k WHERE k.collection_id = p.collection_id
                                    ORDER BY k.db_seq DESC LIMIT 1)` : ''})) AS paid
        FROM vr.book b JOIN vr.collection_intent i USING (perimeter_id), LATERAL (
             SELECT coalesce(array_agg(o.assertion), '{}') AS assertions, array_agg(o.movement_ref) FILTER (WHERE d.at >= i.created_at) AS credits,
                    array_agg(o.movement_ref) FILTER (WHERE d.at < i.created_at) AS early -- before the merchant asked for it here (0076)
               FROM vr.observation o JOIN vr.inbox x USING (observation_id), LATERAL (SELECT coalesce(x.tried_at, o.received_at) AS at) d
              WHERE o.perimeter_id = i.perimeter_id AND o.provider_execution_id = i.provider_execution_id AND x.state = 'DONE') e
       WHERE b.book_id = $1 ORDER BY i.created_at DESC, i.intent_id LIMIT 5`, [book]);
    for (const x of rows) {
      assert.equal(x.journals, 0, 'a request to a player is in the ledger');
      if (!x.key) continue;
      const a = await toldTo<IntentTold>(c, x.key, `collection_intent_status('${x.id}')`);
      assert.deepEqual(a.payments.map((p) => [p.collection_id, p.amount]), x.paid, 'a request is not told of the payments that name it');
      assert.equal(a.received, String(x.paid.reduce((n, [, amount]) => n + BigInt(amount), 0n)), 'what came for a request');
      const possible = x.paid.length > 0 ? ['PAID'] : x.refused ? ['NOT_PAID', 'CANCELLED', 'NOT_ASKED'] : x.closed ? ['CLOSED']
        : x.sent ? ['ASKED', 'UNKNOWN'] : ['ACCEPTED', 'CANCELLED', 'NOT_ASKED', 'UNKNOWN'];
      assert.ok(possible.includes(a.status), `a request is said to be ${a.status}, and the evidence says ${possible.join(' or ')}`);
      assert.ok(a.next_action !== 'ASK_AGAIN' || !a.may_still_arrive, 'a player is to be asked again while money may still come');
    }
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

/** What find_payments (0070) says of a payment that has a name: its account, which of its names it is, and the line of its list. */
export interface Found { kind: Listed; found_by: string[]; book_id: string; asset_id: string; payment: Record<string, unknown> }
/** Every name of everything that the merchant of a book has. A movement belongs to the payment that the processor named with it; since 0073 a
 *  request to a player is there too, and what came for it has the processor's name for it. */
const namesOf = (requests: boolean): string => `
  WITH t AS (SELECT tenant_id FROM vr.book WHERE book_id = $1), m AS (
    SELECT x.perimeter_id, x.movement_ref, o.assertion, o.provider_execution_id, o.related_movement_ref
      FROM vr.external_movement x JOIN t USING (tenant_id) JOIN vr.observation o ON o.observation_id = x.first_observation_id)
  SELECT x.name, x.id::text AS id, array_agg(DISTINCT x.word ORDER BY x.word) AS found_by FROM (
    SELECT o.merchant_ref AS name, o.order_id AS id, 'REFERENCE' AS word FROM vr.payment_order o JOIN t USING (tenant_id)
    UNION ALL SELECT i.provider_execution_id::text, i.order_id, 'EXECUTION' FROM vr.execution_instruction i JOIN t USING (tenant_id)
    UNION ALL SELECT m.movement_ref, i.order_id, 'MOVEMENT' FROM m JOIN vr.execution_instruction i USING (perimeter_id, provider_execution_id)
    UNION ALL SELECT m.movement_ref, c.collection_id, 'MOVEMENT' FROM m JOIN vr.collection c ON c.perimeter_id = m.perimeter_id
                 AND c.movement_ref = CASE m.assertion WHEN 'COLLECTION_CREDIT' THEN m.movement_ref WHEN 'COLLECTION_FEE' THEN m.related_movement_ref END
    UNION ALL SELECT r.movement_ref, coalesce(r.order_id, o.settlement_batch_id), 'MOVEMENT' FROM vr.payment_reversal r JOIN t USING (tenant_id)
                LEFT JOIN vr.obligation o USING (obligation_id) WHERE r.state <> 'REJECTED_EVIDENCE'
    UNION ALL SELECT b.movement_ref, o.settlement_batch_id, 'BANK' FROM vr.bank_receipt b JOIN t USING (tenant_id)
                JOIN vr.discharge d USING (receipt_id) JOIN vr.obligation o USING (obligation_id)
    UNION ALL SELECT i.order_id::text, i.order_id, 'ID' FROM vr.execution_instruction i JOIN t USING (tenant_id)
    UNION ALL SELECT i.instruction_id::text, i.order_id, 'ID' FROM vr.execution_instruction i JOIN t USING (tenant_id)
    UNION ALL SELECT c.collection_id::text, c.collection_id, 'ID' FROM vr.collection c JOIN t USING (tenant_id)
    UNION ALL SELECT s.batch_id::text, s.batch_id, 'ID' FROM vr.settlement_batch s JOIN t USING (tenant_id)
    ${requests ? `UNION ALL SELECT i.merchant_ref, i.intent_id, 'REFERENCE' FROM vr.collection_intent i JOIN t USING (tenant_id)
    UNION ALL SELECT i.provider_execution_id::text, i.intent_id, 'EXECUTION' FROM vr.collection_intent i JOIN t USING (tenant_id)
    UNION ALL SELECT i.provider_execution_id::text, c.collection_id, 'EXECUTION'
                FROM vr.collection c JOIN vr.collection_intent i USING (intent_id) JOIN t ON t.tenant_id = i.tenant_id
    UNION ALL SELECT i.intent_id::text, i.intent_id, 'ID' FROM vr.collection_intent i JOIN t USING (tenant_id)` : ''}
    UNION ALL SELECT o.obligation_id::text, o.settlement_batch_id, 'ID' FROM vr.obligation o JOIN t USING (tenant_id)) x
   WHERE x.name IS NOT NULL AND x.id IS NOT NULL GROUP BY x.name, x.id`;

/** What a merchant's own key is told of its payments, one page after another, and of the last payments of players and settlements (0063),
 *  against the rows, the journals, the receipts and the statements. */
export async function assertLists(book: string, db: pg.Pool = admin): Promise<void> {
  if (!await scalar<boolean>(`SELECT to_regproc('vr_api.merchant_payments') IS NOT NULL`, [], db)) return; // a database before 0063
  const requests = await scalar<boolean>(`SELECT to_regproc('vr.intent_told') IS NOT NULL`, [], db); // listed since 0073
  const c = await db.connect();
  try {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const { rows: [r] } = await c.query<{ key: string | null } & Record<Listed, string[]>>(`
      SELECT (SELECT ${READER} FROM vr.book b JOIN vr.tenant t USING (tenant_id) WHERE b.book_id = $1 AND b.book_class = 'SERVICING') AS key,
             ARRAY(SELECT order_id::text FROM vr.payment_order WHERE book_id = $1 AND direction = 'PAYOUT' ORDER BY created_at DESC, order_id DESC) AS "PAYOUT",
             ARRAY(SELECT order_id::text FROM vr.payment_order WHERE book_id = $1 AND direction = 'REFUND' ORDER BY created_at DESC, order_id DESC) AS "REFUND",
             ARRAY(SELECT collection_id::text FROM vr.collection WHERE book_id = $1 ORDER BY created_at DESC, collection_id DESC) AS "COLLECTION",
             ARRAY(SELECT batch_id::text FROM vr.settlement_batch WHERE book_id = $1 ORDER BY approved_at DESC, batch_id DESC) AS "SETTLEMENT",
             ${requests ? `ARRAY(SELECT i.intent_id::text FROM vr.collection_intent i JOIN vr.book b USING (perimeter_id) WHERE b.book_id = $1
                                  ORDER BY i.created_at DESC, i.intent_id DESC)` : `'{}'::text[]`} AS "REQUEST"`, [book]);
    const key = r!.key;
    if (!key) return;
    const listed = new Map<string, Record<string, unknown>>();
    const kinds = (Object.keys(LISTS) as Listed[]).filter((kind) => kind !== 'REQUEST' || requests);
    for (const kind of kinds) {
      const shown: string[] = [];
      let more = true;
      while (more && shown.length < 21) {
        const after = shown.length ? `'${shown.at(-1)}'` : 'NULL';
        const page: Page = await toldTo<Page>(c, key, `merchant_payments('${book}', '${kind}', ${after}, 7)`);
        for (const x of page.payments) {
          shown.push(x[LISTS[kind]] as string);
          listed.set(shown.at(-1)!, x);
        }
        more = page.more;
      }
      assert.deepEqual(shown, more ? r![kind].slice(0, shown.length) : r![kind], `the pages of ${kind} do not show each of them once, the newest first`);
    }
    /** What the list says of a payment is what its own answer says, but for a due date that passed between the two questions. */
    const alike = (id: string, told: object): void => {
      const line = { ...listed.get(id)! };
      const now = told as Record<string, unknown>;
      if (line.overdue === false && now.overdue === true && String(now.due_at) <= String(now.as_of)) line.overdue = true;
      assert.deepEqual(line, Object.fromEntries(Object.keys(line).map((k) => [k, now[k]])), 'a list says something else');
    };
    const paid = (await c.query<{ id: string; amount: string; free: boolean; taken: string; from_pending: string; until: string | null; said: string[];
                                  refunds: { state: string; amount: string; back: string }[] }>(PLAYERS_PAID, [book])).rows;
    for (const p of paid) {
      const sum = (states: string[], what: 'amount' | 'back' = 'amount') =>
        p.refunds.reduce((n, x) => (states.includes(x.state) ? n + BigInt(x[what]) : n), 0n);
      const [out, back] = [sum(['EXECUTED']), sum(['EXECUTED'], 'back')];
      const open = sum(['RESERVED', 'DISPATCH_COMMITTED', 'PROCESSING', 'UNKNOWN']);
      const x: ToldOfCollection = await toldTo<ToldOfCollection>(c, key, `collection_status('${p.id}')`);
      alike(p.id, x);
      assert.deepEqual([x.amount, x.fees, x.refunds, x.refundable], [p.amount, { taken: p.taken, from_pending: p.from_pending },
        { given_back: String(out - back), came_back: String(back), open: String(open) }, String(p.free ? BigInt(p.amount) - out - open : 0n)],
        'what a merchant is told of the payment of a player is not what became of it');
      assert.deepEqual([x.reconciliation_status, x.statements_until],
        [['CONFLICT', 'PENDING', 'MATCHED'].find((y) => p.said.includes(y)), p.until], 'the statements say something else of the payment of a player');
    }
    const went = (await c.query<{ id: string; total: string; sent: boolean; until: string | null; lines: Record<string, string>[] }>(
      SETTLEMENTS_WENT, [book])).rows;
    for (const s of went) {
      const sum = (what: 'arrived' | 'returned') => s.lines.reduce((n, l) => n + BigInt(l[what]!), 0n);
      const x: ToldOfSettlement = await toldTo<ToldOfSettlement>(c, key, `settlement_status('${s.id}')`);
      alike(s.id, x);
      assert.deepEqual([x.total, x.arrived, x.returned, x.outstanding, x.statements_until], [s.total, String(sum('arrived')), String(sum('returned')),
        s.sent ? String(BigInt(s.total) - sum('arrived') - sum('returned')) : '0', s.until], 'what a merchant is told of a settlement is not what became of it');
      assert.deepEqual(x.lines.map(({ state, last_arrival_at, outstanding, ...l }) => l), s.lines, 'a line of a settlement is told differently');
      for (const l of x.lines) assert.equal(BigInt(l.outstanding), BigInt(l.amount) - BigInt(l.arrived) - BigInt(l.returned));
    }
    for (const id of [...r!.PAYOUT.slice(0, 2), ...r!.REFUND.slice(0, 2)]) {
      const x: Record<string, unknown> & { requested: { amount: string; accepted_at: string } } = await toldTo(c, key, `payment_status('${id}')`);
      const { returned, has_financial_exception, ...line } = listed.get(id)!;
      assert.deepEqual(line, { order_id: id, merchant_ref: x.merchant_ref, recorded_at: x.requested.accepted_at, amount: x.requested.amount,
        execution_status: x.execution_status, refund_of_collection_id: x.refund_of_collection_id, reissue_of_order_id: x.reissue_of_order_id },
        'a list says something else of a payment than payment_status');
      assert.ok(!has_financial_exception || x.has_financial_exception, 'a list knows of a dispute that payment_status does not');
    }
    for (const id of r!.REQUEST.slice(0, 3)) {
      const x = await toldTo<IntentTold & Record<string, unknown>>(c, key, `collection_intent_status('${id}')`);
      const line = listed.get(id)!;
      // Its time may be over between the two questions.
      if (line.status === x.status && line.next_action === x.next_action || Date.now() < Date.parse(x.open_until)) alike(id, x);
    }
    // The newest of each list are found by every name that they have, together with whatever else of the merchant has it (0070).
    if (!await scalar<boolean>(`SELECT to_regproc('vr_api.find_payments') IS NOT NULL`, [], c)) return;
    const named = (await c.query<{ name: string; id: string; found_by: string[] }>(namesOf(requests), [book])).rows;
    const newest = new Set(kinds.flatMap((kind) => r![kind].slice(0, 2)));
    for (const name of new Set(named.filter((x) => newest.has(x.id)).map((x) => x.name))) {
      const { payments }: { payments: Found[] } = await toldTo<{ payments: Found[] }>(c, key, `find_payments(${pg.escapeLiteral(name)})`);
      const found = payments.map((x) => ({ x, id: x.payment[LISTS[x.kind]] as string }));
      sameThings(found.map(({ x, id }) => `${x.found_by.join(' ')} ${id}`),
        named.filter((x) => x.name === name).map((x) => `${x.found_by.join(' ')} ${x.id}`), 'a name does not find what has it');
      for (const { x, id } of found) if (listed.has(id) && (x.kind !== 'REQUEST' || x.payment.status === listed.get(id)!.status)) alike(id, x.payment);
    }
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

/** What a merchant is told of the payments of a day or of a period (0064). */
export const FIGURES = ['accepted', 'cancelled', 'not_sent', 'sent', 'executed', 'not_executed', 'unclear', 'returned', 'matched', 'contradicted',
  'not_compared'] as const;
export type Figure = typeof FIGURES[number];
export type Figures = Record<Figure, { orders: number; amount: string }>;
/** The same of what players were asked for (0073). */
export const REQUEST_FIGURES = ['accepted', 'cancelled', 'not_asked', 'waiting', 'asked', 'paid', 'not_paid', 'unclear', 'received', 'matched',
  'contradicted', 'not_compared'] as const;
export type RequestFigure = typeof REQUEST_FIGURES[number];
export type RequestFigures = Record<RequestFigure, { requests: number; amount: string }>;
export interface BookFigures {
  book_id: string; asset_id: string; statements_until: string | null; payouts: Figures; refunds: Figures; requests: RequestFigures;
  days: { day: string; payouts: Figures; refunds: Figures; requests: RequestFigures }[];
}
/** How far the statements of a book are compared: none, if a statement of the last period or of one before it has come in since. */
const COMPARED_TO = `
  k AS MATERIALIZED (
    SELECT x.seen_until, s.until FROM s, LATERAL (
             SELECT c.seen_until FROM vr.statement y JOIN vr.statement_comparison c USING (statement_id)
              WHERE y.perimeter_id = s.perimeter_id AND y.period_from = s.last_from ORDER BY y.version DESC, c.run_no DESC LIMIT 1) x
     WHERE NOT EXISTS (SELECT 1 FROM vr.statement z
                        WHERE z.perimeter_id = s.perimeter_id AND z.period_from <= s.last_from AND z.db_seq > x.seen_until))`;
/** Every payment that a book accepted since a day ($2): what became of it, whether the last comparison of the last complete statement had
 *  each debit that ever executed it, and whether the statements show the one that executed it as the books have it. */
const PAYMENTS_OF_DAYS = `
  WITH ${SHOWN_TO}, ${COMPARED_TO}
  SELECT to_char(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, o.direction, o.state, o.amount::text AS amount,
         o.returned_amount::text AS back, coalesce(e.reached, true) AS reached, coalesce(e.shown, false) AS shown
    FROM vr.payment_order o, LATERAL (
           SELECT bool_and(coalesce(m.db_seq <= k.seen_until AND r.received_at < k.until, false)) AS reached,
                  bool_or(coalesce(c.classes[1], m.classification) = 'EXECUTION' AND y.shown) AS shown
             FROM vr.execution_instruction i JOIN vr.external_movement m USING (instruction_id)
             JOIN vr.observation r ON r.observation_id = m.first_observation_id LEFT JOIN k ON true,
                  LATERAL (SELECT array_agg(x.corrected_class ORDER BY x.version DESC) AS classes FROM vr.debit_correction x
                            WHERE x.perimeter_id = m.perimeter_id AND x.movement_ref = m.movement_ref) c,
                  LATERAL (SELECT bool_and(l.event_type IN ('EXECUTED', 'SET_ASIDE') AND (l.direction, l.amount) = ('DEBIT', o.amount)
                                           AND coalesce(l.related_ref = i.provider_execution_id::text, true))
                                    AND NOT EXISTS (SELECT 1 FROM l b WHERE b.event_type = 'SET_ASIDE_RETURNED'
                                                       AND b.related_ref = i.provider_execution_id::text) AS shown
                             FROM l WHERE l.movement_ref = m.movement_ref) y
            WHERE i.order_id = o.order_id AND 'EXECUTION' = ANY (m.classification || c.classes)) e
   WHERE o.book_id = $1 AND (o.created_at AT TIME ZONE 'UTC')::date >= $2`;

/** Every request to a player that an account accepted since a day ($2): what became of it, what came for it, whether the last comparison had
 *  all of that, and whether the statements show all of it as the books have it. */
const REQUESTS_OF_DAYS = `
  WITH ${SHOWN_TO}, ${COMPARED_TO}
  SELECT to_char(i.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, i.state, i.amount::text AS amount, e.credits::int AS credits,
         e.came::text AS came, coalesce(e.reached, true) AS reached, coalesce(e.shown, false) AS shown
    FROM vr.collection_intent i JOIN vr.book b USING (perimeter_id), LATERAL (
           SELECT count(*) AS credits, coalesce(sum(c.amount), 0) AS came,
                  bool_and(coalesce(m.db_seq <= k.seen_until AND r.received_at < k.until, false)) AS reached, bool_and(coalesce(y.shown, false)) AS shown
             FROM vr.collection c JOIN vr.external_movement m ON (m.perimeter_id, m.movement_ref) = (c.perimeter_id, c.movement_ref)
             JOIN vr.observation r ON r.observation_id = m.first_observation_id LEFT JOIN k ON true,
                  LATERAL (SELECT bool_and((l.event_type, l.direction, l.amount) = ('COLLECTION_CREDIT', 'CREDIT', c.amount)) AS shown
                             FROM l WHERE l.movement_ref = c.movement_ref) y
            WHERE c.intent_id = i.intent_id) e
   WHERE b.book_id = $1 AND (i.created_at AT TIME ZONE 'UTC')::date >= $2`;
type Tally<F extends string> = Record<F, { n: number; amount: bigint }>;
/** What the requests of each day and of the whole period come to, counted one by one. */
async function requestFigures(c: pg.PoolClient, book: string, since: string): Promise<{ period: RequestFigures; days: Map<string, RequestFigures> }> {
  const { rows } = await c.query<{ day: string; state: string; amount: string; credits: number; came: string; reached: boolean; shown: boolean }>(
    REQUESTS_OF_DAYS, [book, since]);
  const none = () => Object.fromEntries(REQUEST_FIGURES.map((f) => [f, { n: 0, amount: 0n }])) as Tally<RequestFigure>;
  const [period, days] = [none(), new Map<string, Tally<RequestFigure>>()];
  const late = new Set(rows.filter((x) => !x.reached).map((x) => x.day));
  for (const x of rows) {
    if (!days.has(x.day)) days.set(x.day, none());
    const asked = !['ACCEPTED', 'CANCELLED', 'NOT_ASKED'].includes(x.state);
    const does: [RequestFigure, boolean, number?, string?][] = [
      ['accepted', true], ['cancelled', x.state === 'CANCELLED'], ['not_asked', x.state === 'NOT_ASKED'], ['waiting', x.state === 'ACCEPTED'],
      ['asked', asked], ['paid', x.credits > 0], ['not_paid', x.state === 'NOT_PAID'], ['unclear', asked && !['PAID', 'NOT_PAID'].includes(x.state)],
      ['received', x.credits > 0, x.credits, x.came], [late.has(x.day) ? 'not_compared' : x.shown ? 'matched' : 'contradicted', x.credits > 0],
    ];
    for (const [f, counts, n = 1, amount = x.amount] of does) {
      if (!counts) continue;
      for (const sums of [days.get(x.day)!, period]) {
        sums[f].n += n;
        sums[f].amount += BigInt(amount);
      }
    }
  }
  const told = (s: Tally<RequestFigure>) =>
    Object.fromEntries(REQUEST_FIGURES.map((f) => [f, { requests: s[f].n, amount: String(s[f].amount) }])) as RequestFigures;
  return { period: told(period), days: new Map([...days].map(([day, x]) => [day, told(x)])) };
}

/** How many payments of each day became what, against the payments themselves, the debits and the statements (0064), and the same of the
 *  requests to players (0073). */
export async function assertFigures(book: string, db: pg.Pool = admin): Promise<void> {
  if (!await scalar<boolean>(`SELECT to_regproc('vr_api.payment_figures') IS NOT NULL`, [], db)) return; // a database before 0064
  const c = await db.connect();
  try {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const { rows: [r] } = await c.query<{ apart: string[] | null; first: string; last: string; key: string | null }>(`
      WITH t AS (SELECT day, direction, counted_as, orders, amount, last_seq, heard_until FROM vr.order_day WHERE book_id = $1),
           o AS (SELECT x.day, x.direction, x.counted_as, x.orders, x.amount FROM (${ORDER_DAYS}) x WHERE x.book_id = $1),
           e AS (SELECT x.day, x.direction, 'EXECUTED' AS counted_as, x.last_seq, x.heard_until FROM (${EXECUTION_DAYS}) x WHERE x.book_id = $1),
           p AS (SELECT (statement_timestamp() AT TIME ZONE 'UTC')::date AS today)
      SELECT (SELECT array_agg(format('%s days ago, %s %s: %s of %s and not %s of %s%s', today - day, direction, counted_as, coalesce(t.orders, 0),
                                      coalesce(t.amount, 0), coalesce(o.orders, 0), coalesce(o.amount, 0),
                                      CASE WHEN (t.last_seq, t.heard_until) IS DISTINCT FROM (e.last_seq, e.heard_until)
                                           THEN ', and another last debit' END) ORDER BY day, direction, counted_as)
                FROM p, t FULL JOIN o USING (day, direction, counted_as) FULL JOIN e USING (day, direction, counted_as)
               WHERE (coalesce(t.orders, 0), coalesce(t.amount, 0), t.last_seq, t.heard_until)
                       IS DISTINCT FROM (coalesce(o.orders, 0), coalesce(o.amount, 0), e.last_seq, e.heard_until)) AS apart,
             (SELECT to_char(today - 365, 'YYYY-MM-DD') FROM p) AS first, (SELECT to_char(today, 'YYYY-MM-DD') FROM p) AS last,
             (SELECT ${READER} FROM vr.book b JOIN vr.tenant t USING (tenant_id) WHERE b.book_id = $1 AND b.book_class = 'SERVICING') AS key`, [book]);
    assert.equal(r!.apart, null, 'the payments of a day are not those that the book accepted on it');
    const requests = await scalar<boolean>(`SELECT to_regclass('vr.intent_day') IS NOT NULL`, [], c); // counted since 0073
    if (requests) {
      const { rows: [q] } = await c.query<{ apart: string[] | null }>(`
        WITH p AS (SELECT perimeter_id FROM vr.book WHERE book_id = $1),
             t AS (SELECT day, counted_as, requests, amount, last_seq, heard_until FROM vr.intent_day JOIN p USING (perimeter_id)),
             o AS (SELECT x.day, x.counted_as, x.requests, x.amount, x.last_seq, x.heard_until
                     FROM (${intentDays(await canMatch(db))}) x JOIN p USING (perimeter_id))
        SELECT array_agg(format('%s days ago, %s: %s of %s and not %s of %s%s', (statement_timestamp() AT TIME ZONE 'UTC')::date - day, counted_as,
                                coalesce(t.requests, 0), coalesce(t.amount, 0), coalesce(o.requests, 0), coalesce(o.amount, 0),
                                CASE WHEN (t.last_seq, t.heard_until) IS DISTINCT FROM (o.last_seq, o.heard_until) THEN ', and another last credit' END)
                         ORDER BY day, counted_as) AS apart
          FROM t FULL JOIN o USING (day, counted_as)
         WHERE (coalesce(t.requests, 0), coalesce(t.amount, 0), t.last_seq, t.heard_until)
                 IS DISTINCT FROM (coalesce(o.requests, 0), coalesce(o.amount, 0), o.last_seq, o.heard_until)`, [book]);
      assert.equal(q!.apart, null, 'the requests of a day are not those that the account accepted on it');
    }
    if (!r!.key) return;
    const paid = (await c.query<{ day: string; direction: string; state: string; amount: string; back: string; reached: boolean; shown: boolean }>(
      PAYMENTS_OF_DAYS, [book, r!.first])).rows;
    type Sums = Record<Figure, { orders: number; amount: bigint }>;
    const none = () => Object.fromEntries(FIGURES.map((f) => [f, { orders: 0, amount: 0n }])) as Sums;
    const days = new Map<string, Record<'payouts' | 'refunds', Sums>>();
    const period = { payouts: none(), refunds: none() };
    const which = (x: { direction: string }) => (x.direction === 'PAYOUT' ? 'payouts' : 'refunds');
    const late = new Set(paid.filter((x) => !x.reached).map((x) => `${x.day} ${x.direction}`));
    for (const x of paid) {
      if (!days.has(x.day)) days.set(x.day, { payouts: none(), refunds: none() });
      const does: [Figure, boolean, string?][] = [
        ['accepted', true], ['cancelled', x.state === 'CANCELLED'], ['not_sent', x.state === 'RESERVED'],
        ['sent', !['RESERVED', 'CANCELLED'].includes(x.state)], ['executed', x.state === 'EXECUTED'], ['not_executed', x.state === 'NOT_EXECUTED'],
        ['unclear', ['DISPATCH_COMMITTED', 'PROCESSING', 'UNKNOWN'].includes(x.state)], ['returned', x.back !== '0', x.back],
        [late.has(`${x.day} ${x.direction}`) ? 'not_compared' : x.shown ? 'matched' : 'contradicted', x.state === 'EXECUTED'],
      ];
      for (const [f, counts, amount = x.amount] of does) {
        if (!counts) continue;
        for (const sums of [days.get(x.day)![which(x)], period[which(x)]]) {
          sums[f].orders += 1;
          sums[f].amount += BigInt(amount);
        }
      }
    }
    const told = (s: Sums): Figures => Object.fromEntries(FIGURES.map((f) => [f, { orders: s[f].orders, amount: String(s[f].amount) }])) as Figures;
    const { books } = await toldTo<{ books: BookFigures[] }>(c, r!.key, `payment_figures('${r!.first}', '${r!.last}')`);
    const { payouts, refunds, requests: asked, days: each } = books.find((b) => b.book_id === book)!;
    assert.deepEqual({ payouts, refunds, days: each.map(({ day, ...x }) => ({ day, payouts: x.payouts, refunds: x.refunds })).filter((x) => days.has(x.day)) }, {
      payouts: told(period.payouts), refunds: told(period.refunds),
      days: [...days].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, x]) => ({ day, payouts: told(x.payouts), refunds: told(x.refunds) })),
    }, 'the merchant is told other figures than its payments come to');
    if (!requests) return;
    const counted = await requestFigures(c, book, r!.first);
    assert.deepEqual({ asked, days: each.filter((x) => counted.days.has(x.day)).map((x) => [x.day, x.requests]) },
      { asked: counted.period, days: [...counted.days].sort(([a], [b]) => (a < b ? -1 : 1)) }, 'the merchant is told other figures than its requests come to');
    assert.deepEqual(each.map((x) => x.day), [...new Set([...days.keys(), ...counted.days.keys()])].sort(), 'each day with a payment or a request once');
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

/** What became of all that is known about a book's account (0056), against the books. Each verified observation is kept once, and no
 *  other. If it is done, the books have what it says, or had it before two people corrected them; or the payment ended after it was
 *  said, or the request to a player that it is about has ended (0071). If it is open or closed, nothing but such a correction has changed
 *  the books with it. */
export async function assertEvidence(book: string, db: pg.Pool = admin): Promise<void> {
  if (!await scalar<boolean>(`SELECT to_regclass('vr.inbox') IS NOT NULL`, [], db)) return; // a database before 0056
  const ended = await scalar<boolean>(`SELECT to_regclass('vr.collection_intent') IS NOT NULL`, [], db) ? `
                       OR EXISTS (SELECT 1 FROM vr.collection_intent q WHERE q.perimeter_id = o.perimeter_id
                                     AND q.provider_execution_id = o.provider_execution_id AND q.ended_at IS NOT NULL)` : '';
  const wrong = await db.query(
    `SELECT o.assertion, o.authenticity, x.state, x.code, y.*
       FROM vr.book b JOIN vr.observation o ON o.perimeter_id = b.perimeter_id
       LEFT JOIN vr.inbox x ON x.observation_id = o.observation_id
       LEFT JOIN vr.execution_instruction i ON i.tenant_id = o.tenant_id AND i.perimeter_id = o.perimeter_id
                                           AND i.provider_execution_id = o.provider_execution_id,
            LATERAL (SELECT
              EXISTS (SELECT 1 FROM vr.external_movement m WHERE m.first_observation_id = o.observation_id)
                OR EXISTS (SELECT 1 FROM vr.bank_receipt r WHERE r.observation_id = o.observation_id)
                OR EXISTS (SELECT 1 FROM vr.payment_reversal_evidence e WHERE e.observation_id = o.observation_id)
                OR EXISTS (SELECT 1 FROM vr.collection c JOIN vr.journal j ON j.journal_id = c.release_journal_id
                            WHERE c.perimeter_id = o.perimeter_id AND j.evidence_ref = o.observation_id::text)
                OR EXISTS (SELECT 1 FROM vr.reservation r JOIN vr.journal j ON j.journal_id IN (r.principal_journal_id, r.fee_journal_id)
                            WHERE r.book_id = b.book_id AND j.evidence_ref = o.observation_id::text) AS changed_the_books,
              EXISTS (SELECT 1 FROM vr.prefund_correction k WHERE k.book_id = b.book_id AND k.evidence_observation_id = o.observation_id)
                OR EXISTS (SELECT 1 FROM vr.collection_correction k
                            WHERE k.book_id = b.book_id AND o.observation_id IN (k.evidence_observation_id, k.release_observation_id))
                OR EXISTS (SELECT 1 FROM vr.fee_correction k WHERE k.book_id = b.book_id AND k.evidence_observation_id = o.observation_id)
                OR EXISTS (SELECT 1 FROM vr.debit_correction k
                            WHERE k.book_id = b.book_id AND k.evidence_observation_id = o.observation_id) AS corrected_the_books,
              CASE o.assertion
                WHEN 'NO_EXECUTION' THEN i.terminal_at IS NOT NULL
                       OR EXISTS (SELECT 1 FROM vr.debit_correction k WHERE k.instruction_id = i.instruction_id)${ended}
                WHEN 'COLLECTION_RELEASE' THEN EXISTS (SELECT 1 FROM vr.collection c WHERE c.perimeter_id = o.perimeter_id
                       AND c.movement_ref = o.related_movement_ref AND c.state = 'AVAILABLE'
                       AND (c.amount = o.amount OR EXISTS (SELECT 1 FROM vr.collection_correction k WHERE k.collection_id = c.collection_id
                                                             AND k.original_release_journal_id IS NOT NULL AND k.original_amount = o.amount)))
                WHEN 'BANK_CREDIT' THEN EXISTS (SELECT 1 FROM vr.bank_receipt r
                                                 WHERE r.book_id = b.book_id AND r.movement_ref = o.movement_ref AND r.amount = o.amount)
                WHEN 'EXECUTION_REVERSAL' THEN EXISTS (SELECT 1 FROM vr.payment_reversal_evidence e WHERE e.observation_id = o.observation_id)
                WHEN 'SETTLEMENT_REVERSAL' THEN EXISTS (SELECT 1 FROM vr.payment_reversal_evidence e WHERE e.observation_id = o.observation_id)
                ELSE o.amount IN (
                       SELECT m.amount FROM vr.external_movement m WHERE m.perimeter_id = o.perimeter_id AND m.movement_ref = o.movement_ref
                       UNION ALL
                       SELECT k.corrected_amount FROM (
                         SELECT k.perimeter_id, k.movement_ref, k.corrected_amount FROM vr.prefund_correction k UNION ALL
                         SELECT c.perimeter_id, c.movement_ref, k.corrected_amount FROM vr.collection_correction k
                           JOIN vr.collection c USING (collection_id) UNION ALL
                         SELECT k.perimeter_id, k.movement_ref, k.corrected_amount FROM vr.fee_correction k UNION ALL
                         SELECT k.perimeter_id, k.movement_ref, k.corrected_amount FROM vr.debit_correction k) k
                        WHERE k.perimeter_id = o.perimeter_id AND k.movement_ref = o.movement_ref)
                  OR o.assertion = 'FEE' AND o.movement_ref IS NULL AND EXISTS (
                       SELECT 1 FROM vr.reservation r WHERE r.reservation_id = i.reservation_id AND r.fee_state = 'RESOLVED'
                                                        AND r.fee_consumed = 0 AND r.fee_excess = 0)
                  OR o.assertion = 'EXECUTED' AND o.source <> 'STATEMENT' AND o.received_at < i.terminal_at
              END AS in_the_books) y
      WHERE b.book_id = $1
        AND ((o.authenticity = 'VERIFIED') <> (x.observation_id IS NOT NULL)
             OR x.state = 'DONE' AND NOT y.in_the_books OR x.state <> 'DONE' AND y.changed_the_books AND NOT y.corrected_the_books)`, [book]);
  assert.deepEqual(wrong.rows, [], 'what is said to have become of this evidence is not what the books show');
}

/** What the kernel answers about a piece of evidence (0056), whatever it asserts. */
export interface Recognized {
  observation_id: string; assertion: string; outcome: 'ACTED' | 'WAITS' | 'REFUSED' | 'CLOSED';
  result?: Record<string, unknown>; refused?: { code: string; message: string };
}
export const recognize = (w: MerchantWorld, observation: string, k = w.recon): Promise<Recognized> =>
  k.call<Recognized>('recognize_observation', [observation]);

/** Asks the kernel about everything that is open about an account, as the evidence worker does before a statement, and before
 *  anybody lifts a stop (0057). What it answered, in the order in which it came. */
export async function askAll(w: MerchantWorld): Promise<string[]> {
  const { observations } = await w.recon.call<{ observations: { observation_id: string }[] }>('open_observations', [w.perimeter, true]);
  const answers: string[] = [];
  for (const x of observations) answers.push((await recognize(w, x.observation_id)).outcome);
  return answers;
}

/** One observation of a group (0058), and what the kernel says when it has recorded it. */
export type Fact = Record<'source' | 'message_id' | 'assertion' | 'asset_id' | 'amount' | 'movement_ref' | 'provider_execution_id'
  | 'related_movement_ref' | 'payer_ref' | 'raw_hash' | 'authenticity', string | null>;
export interface Recorded { observation_id: string; replayed: boolean; state: 'OPEN' | 'DONE' | 'CLOSED' | null }
export const recordGroup = async (w: MerchantWorld, facts: unknown, k = w.evidence): Promise<Recorded[]> =>
  (await k.call<{ observations: Recorded[] }>('record_observations', [w.perimeter, JSON.stringify(facts)])).observations;
/** What was said about an account and is done, as lines of a statement that nobody has seen yet, in the order in which it came. */
export const saidAgain = async (w: MerchantWorld, db: pg.Pool = admin): Promise<Fact[]> => (await db.query<Fact>(
  `SELECT 'STATEMENT' AS source, 'line-' || gen_random_uuid() AS message_id, o.assertion, o.asset_id, o.amount::text, o.movement_ref,
          o.provider_execution_id, o.related_movement_ref, o.payer_ref, o.raw_hash, o.authenticity
     FROM vr.observation o JOIN vr.inbox x USING (observation_id)
    WHERE o.perimeter_id = $1 AND x.state = 'DONE' ORDER BY o.received_at, o.observation_id`, [w.perimeter])).rows;

/** What is open about an account, in the order in which it came, and why. */
export const openEvidence = async (w: MerchantWorld, db: pg.Pool = admin): Promise<string[]> => (await db.query<{ x: string }>(
  `SELECT o.assertion || ' ' || coalesce(x.code, 'never tried') AS x FROM vr.inbox x JOIN vr.observation o USING (observation_id)
    WHERE x.perimeter_id = $1 AND x.state = 'OPEN' ORDER BY x.received_at, x.observation_id`, [w.perimeter])).rows.map((r) => r.x);

/** An item of the work queue (0055), and the queue of one book. */
export interface WorkItem {
  queue: string; subject_type: string; subject_id: string; amount: string | null; fee: string | null; waits_since: string;
  owner: string; next_action: string; escalate_at: string; escalated: boolean; source: string | null; evidence_at: string | null;
  evidence_age_seconds: number | null; facts: Record<string, unknown>;
}
export interface BookOfWork {
  book_id: string; asset_id: string; restriction_state: string; not_available: Record<string, string>; explained: Record<string, string>;
  adds_up: boolean; more: number; items: WorkItem[];
  queues: Record<string, { items: number; to_do: number; escalated: number; amount: string; fee: string }>;
}
export interface WorkContract {
  item: object; next_action: object; owners: object;
  queues: Record<string, { subject_type: string[]; steps: Record<string, { owner: string; commands: string[]; told_by: string }> }>;
}

/** What the work queue shows of a book, against the book: its items add up to the money that the merchant cannot use, each is one that
 *  the contract knows, the step and the last evidence of a payment are those that its status gives, and there is one for whatever
 *  has not ended. */
export async function assertQueue(book: string, db: pg.Pool = admin): Promise<void> {
  const { queue, inbox, requests, matched } = await row<{ queue: boolean; inbox: boolean; requests: boolean; matched: boolean }>(
    `SELECT to_regtype('vr.work_item') IS NOT NULL AS queue, to_regclass('vr.inbox') IS NOT NULL AS inbox,
            to_regproc('vr.waiting_requests') IS NOT NULL AS requests, to_regclass('vr.collection_match') IS NOT NULL AS matched`, [], db);
  if (!queue) return; // a database before 0055
  type Status = { next_action: string; evidence: { last_at: string | null } };
  const { rows: [r] } = await db.query<{ q: BookOfWork; statuses: Record<string, Status> | null; open: string[]; unsent: string[] }>(
    `SELECT vr.work_of_book(t, b, statement_timestamp(), '7 days', '7 days', 100000) AS q,
            (SELECT jsonb_object_agg(o.order_id, vr.payment_answer(o.tenant_id, o.order_id, statement_timestamp()))
               FROM vr.payment_order o WHERE o.book_id = b.book_id AND NOT vr.awaits_recovery_resume(t)
                AND o.state NOT IN ('EXECUTED', 'NOT_EXECUTED', 'CANCELLED')) AS statuses,
            ARRAY(SELECT CASE o.state WHEN 'RESERVED' THEN 'NOT_SENT ' ELSE 'UNKNOWN_RESULT ' END || o.order_id
                    FROM vr.payment_order o WHERE o.book_id = b.book_id AND o.state NOT IN ('EXECUTED', 'NOT_EXECUTED', 'CANCELLED')
                  UNION ALL
                  SELECT 'FEE ' || i.order_id FROM vr.execution_instruction i JOIN vr.reservation r USING (reservation_id)
                   WHERE i.book_id = b.book_id AND i.terminal_at IS NOT NULL AND r.fee_state <> 'RESOLVED' AND r.fee_cap > 0
                  UNION ALL
                  SELECT 'RETURN ' || x.reversal_id FROM vr.payment_reversal x WHERE x.book_id = b.book_id AND x.state NOT IN ('POSTED', 'REJECTED_EVIDENCE')
                  UNION ALL
                  SELECT 'COLLECTION ' || x.collection_id FROM vr.collection x WHERE x.book_id = b.book_id AND x.state = 'PROVISIONAL'
                  UNION ALL
                  SELECT 'SETTLEMENT ' || x.batch_id FROM vr.settlement_batch x WHERE x.book_id = b.book_id AND x.state NOT IN ('RECEIVED', 'FAILED_PROVEN', 'CANCELLED')
                  UNION ALL
                  SELECT 'RECEIPT ' || x.receipt_id FROM vr.bank_receipt x
                   WHERE x.book_id = b.book_id
                     AND x.amount > (SELECT coalesce(sum(d.amount), 0) FROM vr.discharge d WHERE d.receipt_id = x.receipt_id)
                  UNION ALL
                  SELECT 'FROZEN_FUNDS ' || x.journal_id FROM vr.journal x WHERE x.book_id = b.book_id AND x.journal_kind = 'J15'
                  UNION ALL
                  SELECT 'STOPPED ' || t.tenant_id WHERE t.execution_state <> 'ACTIVE'
                  UNION ALL
                  SELECT 'STOPPED ' || b.book_id WHERE b.restriction_state <> 'OPEN'
                  UNION ALL
                  SELECT 'CONFLICT ' || f.incident_id FROM vr.financial_incident f
                   WHERE f.book_id = b.book_id AND f.kind <> 'RECOVERY_MISSING_IDENTITY' AND NOT EXISTS (
                           SELECT 1 FROM vr.approval_consumption a JOIN vr.approval_proposal p USING (proposal_id),
                                  jsonb_array_elements(p.exposure -> 'incidents') e
                            WHERE p.action = 'BOOK_UNFREEZE' AND e ->> 'incident_id' = f.incident_id::text AND a.result_control_change_id IS NOT NULL)
                  UNION ALL
                  SELECT 'RECOVERY ' || x.receipt_id FROM vr.recovery_receipt x
                   WHERE x.book_id = b.book_id AND x.outcome = 'MISSING_IDENTITY'
                     AND NOT EXISTS (SELECT 1 FROM vr.execution_instruction i
                                      WHERE (i.tenant_id, i.order_id, i.instruction_id, i.provider_execution_id, i.payload_digest)
                                            = (x.tenant_id, x.order_id, x.instruction_id, x.provider_execution_id, x.payload_digest))
                     AND NOT EXISTS (SELECT 1 FROM vr.obligation o JOIN vr.settlement_batch s ON s.batch_id = o.settlement_batch_id
                                      WHERE (s.tenant_id, s.batch_id, s.payload_digest) = (x.tenant_id, x.batch_id, x.payload_digest))
                  UNION ALL
                  SELECT 'PROPOSAL ' || p.proposal_id FROM vr.approval_proposal p, vr.authority_epoch e
                   WHERE p.book_id = b.book_id AND p.expires_at > statement_timestamp() AND coalesce(p.authorization_epoch, e.current_epoch) = e.current_epoch
                     AND NOT EXISTS (SELECT 1 FROM vr.approval_consumption a WHERE a.proposal_id = p.proposal_id)
                  ${inbox ? `UNION ALL
                  SELECT 'EVIDENCE ' || o.observation_id FROM vr.observation o
                   WHERE o.perimeter_id = b.perimeter_id AND o.authenticity = 'VERIFIED' AND NOT EXISTS (
                           SELECT 1 FROM vr.inbox x WHERE x.observation_id = o.observation_id AND x.state IN ('DONE', 'CLOSED'))` : ''}
                  ${requests ? `UNION ALL
                  SELECT 'REQUEST ' || x.intent_id FROM vr.collection_intent x
                   WHERE x.perimeter_id = b.perimeter_id AND x.ended_at IS NULL AND x.open_until <= statement_timestamp()` : ''}
                  ${matched ? `UNION ALL
                  SELECT 'UNMATCHED ' || x.collection_id FROM vr.collection x WHERE x.book_id = b.book_id AND x.may_answer` : ''}) AS open,
            ${requests ? `ARRAY(SELECT x.intent_id::text FROM vr.collection_intent x, vr.authority_epoch e
                   WHERE x.perimeter_id = b.perimeter_id AND x.state = 'ACCEPTED' AND x.authorization_epoch = e.current_epoch)` : `'{}'::text[]`} AS unsent
       FROM vr.book b JOIN vr.tenant t USING (tenant_id) WHERE b.book_id = $1 AND b.book_class = 'SERVICING'`, [book]);
  if (!r) return; // a book of VolumeRail itself
  assert.deepEqual(r.q.explained, r.q.not_available, 'what waits does not add up to the money that the merchant cannot use');
  sameThings(r.q.items.filter((i) => i.queue !== 'STATEMENT').map((i) => `${i.queue} ${i.subject_id}`), r.open, 'the work queue does not show what is open');
  const { queues } = readJson<WorkContract>('contracts/work-queue.json');
  for (const i of r.q.items) {
    const what = `${i.queue}: ${i.owner} ${i.next_action}`;
    assert.equal(queues[i.queue]?.steps[i.next_action]?.owner, i.owner, `${what} is not in the contract`);
    assert.ok(queues[i.queue]!.subject_type.includes(i.subject_type) && i.waits_since && i.escalate_at, `${what} is not complete`);
    if (i.queue === 'REQUEST') assert.equal(i.next_action === 'EXPIRE', r.unsent.includes(i.subject_id), `${what}: only what was never sent is ended by time`);
    const status: Status | undefined = r.statuses?.[i.subject_id];
    if (!status) continue;
    assert.equal(i.evidence_at, status.evidence.last_at, `${what}: the status of the payment knows of other evidence`);
    if (!['RELEASE_HOLD', 'AWAIT_RECOVERY', 'QUERY_RESULT', 'REVOKE'].includes(i.next_action)) {
      assert.equal(i.next_action, status.next_action, `${what}, and the status of the payment says something else`);
    }
  }
}

/** What one check told or found late, by queue (0065). */
export interface LateWork {
  announced: number;
  late: Record<string, { count: number; amount: string | null; fee: string; waiting_since: string; left_for_the_next: number }>;
}
/** The event that tells of a queue in which something new is late. */
export interface WorkOverdue {
  queue: string; new: number; steps: { owner: string; next_action: string; new: number }[]; late: number; amount: string | null; fee: string;
  waiting_since: string;
}

/** What is told of work that waits too long (0065), against the queue: a check for which everything that waits is late at once writes down
 *  each item that the contract leaves to it, unless it was told already that the same one has to do the same, and tells of each queue with
 *  one event. The next check has nothing to add. */
export async function assertLate(book: string, db: pg.Pool = admin): Promise<void> {
  if (!await scalar<boolean>(`SELECT to_regclass('vr.late_work') IS NOT NULL`, [], db)) return; // a database before 0065
  const { queues } = readJson<WorkContract>('contracts/work-queue.json');
  const c = await db.connect();
  try {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const { rows: [r] } = await c.query<{ q: BookOfWork; told: Record<string, string>; at: string }>(`
      SELECT vr.work_of_book(t, b, now(), '0 seconds', '0 seconds', 1000000) AS q, now()::text AS at,
             (SELECT coalesce(jsonb_object_agg(x.item, x.step), '{}') FROM (
                SELECT DISTINCT ON (item) concat_ws(' ', l.queue, l.subject_id, vr.utc_text(l.waits_since)) AS item,
                       l.owner || ' ' || l.next_action AS step
                  FROM vr.late_work l WHERE l.book_id = b.book_id ORDER BY item, l.recorded_at DESC) x) AS told
        FROM vr.book b JOIN vr.tenant t USING (tenant_id) WHERE b.book_id = $1 AND b.book_class = 'SERVICING'`, [book]);
    if (!r) return; // a book of VolumeRail itself
    // Before a deadline half of the time is over at once, and so is the whole of it where there is none.
    const before = (i: WorkItem) => i.queue === 'PROPOSAL' || ['AWAIT_DISPATCH', 'APPROVE', 'CANCEL', 'COMMIT'].includes(i.next_action);
    const late = r.q.items.filter((i) => queues[i.queue]!.steps[i.next_action]!.told_by === 'announce_late_work' && (i.escalated || before(i)));
    const step = (i: WorkItem) => `${i.owner} ${i.next_action}`;
    const news = late.filter((i) => r.told[`${i.queue} ${i.subject_id} ${i.waits_since}`] !== step(i));
    const sum = (x: WorkItem[], of: 'amount' | 'fee') => x.reduce((n, i) => n + BigInt(i[of] ?? 0), 0n);
    const inQueue = [...new Set(late.map((i) => i.queue))].sort().map((queue) => {
      const x = late.filter((i) => i.queue === queue); const y = news.filter((i) => i.queue === queue);
      return { queue, new: y.length,
               steps: [...new Set(y.map(step))].sort().map((s) => `${s} ${y.filter((i) => step(i) === s).length}`),
               late: x.length, fee: String(sum(x, 'fee')), waiting_since: x.map((i) => i.waits_since).sort()[0]!,
               // The stop of the merchant and the one of the book hold the same money.
               amount: x.every((i) => i.amount === null) ? null : String(queue === 'STOPPED' ? BigInt(x[0]!.amount!) : sum(x, 'amount')) };
    });
    const check = async (): Promise<LateWork> => (await c.query<{ a: LateWork }>(`
      SELECT vr.announce_late(b.tenant_id, b.book_id, ARRAY(SELECT ROW(w.*)::vr.work_item
               FROM vr.late_items(t, b, $2::timestamptz, '0 seconds', '0 seconds') w), '0 seconds', 1000000) AS a
        FROM vr.book b JOIN vr.tenant t USING (tenant_id) WHERE b.book_id = $1`, [book, r.at])).rows[0]!.a;
    const told = async (): Promise<WorkOverdue[]> => (await c.query<{ payload: WorkOverdue }>(`
      SELECT o.payload FROM vr.outbox o WHERE o.aggregate_id = $1 AND o.event_type = 'book.work_overdue' AND o.xmin = pg_current_xact_id()::xid
       ORDER BY o.outbox_id`, [book])).rows.map((x) => x.payload);
    const found = Object.fromEntries(inQueue.map((x) => [x.queue,
      { count: x.late, amount: x.amount, fee: x.fee, waiting_since: x.waiting_since, left_for_the_next: 0 }]));
    assert.deepEqual(await check(), { announced: news.length, late: found }, 'a check finds something else late than the queue');
    assert.deepEqual((await told()).map((e) => ({ ...e, steps: e.steps.map((s) => `${s.owner} ${s.next_action} ${s.new}`).sort() })),
      inQueue.filter((x) => x.new > 0), 'the events of a check do not tell what is new');
    assert.deepEqual(await check(), { announced: 0, late: found }, 'the next check tells of something again');
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

/** What a payout still may take of the book's window (0017), against the payouts themselves: the totals of 0051, and the window
 *  that begins at, just before or just after each of the first and the last `payouts`, or at the minute or the hour of one. It
 *  may also begin beside a payout that takes nothing: one that was cancelled, or that a checker has to approve. */
export async function assertVelocity(book: string, db: pg.Pool = admin, payouts = 5): Promise<void> {
  if (!await scalar<boolean>(`SELECT to_regclass('vr.payout_total') IS NOT NULL`, [], db)) return; // a database before 0051
  const COUNTED = `counted AS (SELECT o.amount, o.created_at FROM vr.payment_order o
                                WHERE o.book_id = $1 AND o.direction = 'PAYOUT' AND o.state <> 'CANCELLED'
                                  AND NOT EXISTS (SELECT 1 FROM vr.payout_review r WHERE r.order_id = o.order_id))`;
  const totals = await db.query(
    `WITH ${COUNTED},
          added AS (SELECT s.seconds, date_bin(make_interval(secs => s.seconds), c.created_at, 'epoch') AS starts_at,
                           sum(c.amount) AS amount, count(*) AS payouts
                      FROM counted c, (VALUES (60), (3600)) AS s (seconds) GROUP BY 1, 2)
     SELECT seconds, t.amount::text AS total, t.payouts AS of, a.amount::text, a.payouts::integer
       FROM added a FULL JOIN (SELECT * FROM vr.payout_total WHERE book_id = $1) t USING (seconds, starts_at)
      WHERE (coalesce(t.amount, 0), coalesce(t.payouts, 0)) <> (coalesce(a.amount, 0), coalesce(a.payouts, 0))
      ORDER BY seconds, starts_at`, [book]);
  assert.deepEqual(totals.rows, [], 'the totals differ from the payouts');
  const windows = await db.query(
    `WITH ${COUNTED},
          near AS ((SELECT created_at AS at FROM vr.payment_order WHERE book_id = $1 AND direction = 'PAYOUT' ORDER BY created_at LIMIT $2)
                   UNION (SELECT created_at FROM vr.payment_order WHERE book_id = $1 AND direction = 'PAYOUT' ORDER BY created_at DESC LIMIT $2)),
          since AS (SELECT DISTINCT x.at + d.d AS at
                      FROM near n, LATERAL (VALUES (n.at), (date_bin('1 minute', n.at, 'epoch')), (date_bin('1 hour', n.at, 'epoch'))) AS x (at),
                           (VALUES (interval '0'), (interval '1 microsecond'), (interval '-1 microsecond')) AS d (d))
     SELECT u.used_amount::text, u.used_count, f.amount::text, f.payouts
       FROM since s, LATERAL vr.payout_velocity_used($1, s.at) u,
            LATERAL (SELECT coalesce(sum(c.amount), 0) AS amount, count(*)::integer AS payouts FROM counted c WHERE c.created_at > s.at) f
      WHERE (u.used_amount, u.used_count) <> (f.amount, f.payouts) ORDER BY s.at`, [book, payouts]);
  assert.deepEqual(windows.rows, [], 'what the window has taken differs from the payouts in it');
}

/** What the comparison of a statement `s` finds, as 0050 and 0066 defined it: from every line, movement, settlement and payment of its account. */
const WHOLE_ACCOUNT = `
  WITH shown AS MATERIALIZED (
    SELECT l.* FROM vr.statement_line l JOIN vr.statement_in_force x ON x.statement_id = l.statement_id
     WHERE x.perimeter_id = s.perimeter_id AND x.period_from <= s.period_from),
  owed AS MATERIALIZED (
    SELECT o.obligation_id::text AS obligation, o.amount,
           (SELECT sum(l.amount) FROM shown l
             WHERE l.event_type = 'SETTLEMENT' AND l.direction = 'DEBIT' AND l.related_ref = o.obligation_id::text) AS sent,
           (SELECT sum(y.amount) FROM (
              SELECT d.amount FROM vr.discharge d JOIN vr.bank_receipt b ON b.receipt_id = d.receipt_id
                JOIN vr.observation r ON r.observation_id = b.observation_id
               WHERE d.obligation_id = o.obligation_id AND r.received_at < s.period_to
              UNION ALL -- what came back has left the account before, too
              SELECT c.amount FROM vr.payment_reversal c JOIN vr.observation r ON r.observation_id = c.statement_observation_id
               WHERE c.obligation_id = o.obligation_id AND c.state = 'POSTED' AND r.received_at < s.period_to) y) AS arrived
      FROM vr.obligation o WHERE o.book_id = s.book_id),
  aside AS MATERIALIZED ( -- lines about money set aside, and the payment that was sent from here under the name that they give
    SELECT l.*, x.period_from, i.instruction_id, i.state, i.terminal_at, i.amount AS ordered,
           row_number() OVER (PARTITION BY l.related_ref, l.event_type ORDER BY x.period_from, l.line_no) AS nth,
           bool_or(l.event_type = 'SET_ASIDE') OVER (PARTITION BY l.related_ref) AS taken
      FROM shown l JOIN vr.statement x ON x.statement_id = l.statement_id
      LEFT JOIN vr.execution_instruction i ON i.perimeter_id = s.perimeter_id AND i.provider_execution_id::text = l.related_ref
                                          AND i.dispatch_committed_at IS NOT NULL
     WHERE l.event_type IN ('SET_ASIDE', 'SET_ASIDE_RETURNED')),
  debited AS MATERIALIZED (
    SELECT DISTINCT ON (m.instruction_id) m.instruction_id, r.*
      FROM vr.external_movement m JOIN vr.recorded_movement r USING (perimeter_id, movement_ref)
     WHERE m.perimeter_id = s.perimeter_id AND m.instruction_id IS NOT NULL AND r.event_type = 'EXECUTED' ORDER BY m.instruction_id, m.db_seq)
  SELECT CASE WHEN r.movement_ref IS NOT NULL THEN 'DIFFERENT'
              WHEN vr.return_waits(s.perimeter_id, l) THEN 'WAITING' ELSE 'UNRECORDED' END AS kind,
         l.line_no, l.movement_ref, l.event_type, l.direction, l.amount, l.related_ref, r.event_type AS recorded_event_type,
         r.direction AS recorded_direction, r.amount AS recorded_amount, r.related_ref AS recorded_related_ref
    FROM vr.statement_line l
    LEFT JOIN vr.recorded_movement r ON r.perimeter_id = s.perimeter_id AND r.movement_ref = l.movement_ref
   WHERE l.statement_id = s.statement_id AND (l.event_type <> 'SETTLEMENT' OR r.movement_ref IS NOT NULL)
     AND l.event_type NOT IN ('SET_ASIDE', 'SET_ASIDE_RETURNED')
     AND (r.movement_ref IS NULL OR (l.event_type, l.direction, l.amount) <> (r.event_type, r.direction, r.amount)
          OR l.related_ref <> r.related_ref)
  UNION ALL -- a line about money set aside that the books do not explain
  SELECT CASE WHEN d.event_type IS NOT NULL OR a.fits THEN 'DIFFERENT' ELSE 'UNRECORDED' END, a.line_no, a.movement_ref, a.event_type,
         a.direction, a.amount, a.related_ref, x.*
    FROM (SELECT x.*, x.instruction_id IS NOT NULL AND x.nth = 1
                      AND (x.event_type = 'SET_ASIDE' OR (x.taken AND x.state = 'NO_EXECUTION_PROVEN')) AS fits
            FROM aside x WHERE x.statement_id = s.statement_id) a
    LEFT JOIN LATERAL (SELECT y.* FROM (
                SELECT 1 AS n, r.movement_ref, r.event_type, r.direction, r.amount, r.related_ref FROM vr.recorded_movement r
                 WHERE r.perimeter_id = s.perimeter_id AND r.movement_ref = a.movement_ref
                UNION ALL
                SELECT 2, r.movement_ref, r.event_type, r.direction, r.amount, r.related_ref FROM debited r
                 WHERE r.instruction_id = a.instruction_id) y ORDER BY y.n LIMIT 1) d ON true
    LEFT JOIN LATERAL (SELECT d.event_type, d.direction, d.amount, d.related_ref WHERE d.event_type IS NOT NULL
                       UNION ALL SELECT a.event_type, a.direction, a.ordered, a.related_ref WHERE d.event_type IS NULL AND a.fits) x ON true
   WHERE CASE WHEN d.event_type IS NOT NULL THEN a.event_type <> 'SET_ASIDE' OR d.event_type <> 'EXECUTED' OR d.movement_ref <> a.movement_ref
                                                 OR d.direction <> 'DEBIT' OR d.amount <> a.amount OR d.related_ref <> a.related_ref
              ELSE NOT a.fits OR a.amount <> a.ordered END
  UNION ALL -- a payment that failed, and its money did not come back
  SELECT 'MISSING', NULL, (array_agg(a.movement_ref ORDER BY a.period_from, a.line_no) FILTER (WHERE a.event_type = 'SET_ASIDE'))[1], NULL, NULL,
         NULL, NULL, 'SET_ASIDE_RETURNED', 'CREDIT', sum(CASE a.event_type WHEN 'SET_ASIDE' THEN a.amount ELSE -a.amount END), a.related_ref
    FROM aside a WHERE a.state = 'NO_EXECUTION_PROVEN' AND a.terminal_at < s.period_to - interval '1 hour'
                   AND a.instruction_id NOT IN (SELECT d.instruction_id FROM debited d)
   GROUP BY a.related_ref HAVING sum(CASE a.event_type WHEN 'SET_ASIDE' THEN a.amount ELSE -a.amount END) > 0
  UNION ALL
  SELECT CASE WHEN o.obligation IS NULL THEN 'UNRECORDED' ELSE 'DIFFERENT' END, l.line_no, l.movement_ref, l.event_type,
         l.direction, l.amount, l.related_ref, CASE WHEN o.obligation IS NOT NULL THEN 'SETTLEMENT' END,
         CASE WHEN o.obligation IS NOT NULL THEN 'DEBIT' END, o.amount, o.obligation
    FROM vr.statement_line l
    LEFT JOIN owed o ON o.obligation = l.related_ref AND l.direction = 'DEBIT'
   WHERE l.statement_id = s.statement_id AND l.event_type = 'SETTLEMENT'
     AND NOT EXISTS (SELECT 1 FROM vr.external_movement m WHERE m.perimeter_id = s.perimeter_id AND m.movement_ref = l.movement_ref)
     AND (o.obligation IS NULL OR o.sent > o.amount)
  UNION ALL
  SELECT 'MISSING', NULL, r.movement_ref, NULL, NULL, NULL, NULL, r.event_type, r.direction, r.amount, r.related_ref
    FROM vr.recorded_movement r
   WHERE r.perimeter_id = s.perimeter_id AND r.received_at < s.period_to
     AND NOT EXISTS (SELECT 1 FROM shown l WHERE l.movement_ref = r.movement_ref)
  UNION ALL
  SELECT 'MISSING', NULL, o.obligation, NULL, NULL, o.sent, NULL, 'SETTLEMENT', 'DEBIT', o.arrived, o.obligation
    FROM owed o WHERE o.arrived > coalesce(o.sent, 0)`;
/** Why it is not its whole period, as 0043 defined it: from all the statements of the account and their lines. */
const WHOLE_ACCOUNT_GAPS = `
  SELECT coalesce(array_agg(g.gap ORDER BY g.gap), '{}') FROM (VALUES
    ('UNVERIFIED', s.authenticity <> 'VERIFIED'), ('PAGES', cardinality(s.page_hashes) <> s.page_count),
    ('LINES', s.lines_received <> s.line_count), ('BALANCE', s.opening_balance + s.credits - s.debits <> s.closing_balance),
    ('PERIOD_OPEN', s.collected_at < s.period_to),
    ('LINE_PERIOD', EXISTS (SELECT 1 FROM vr.statement_line l WHERE l.statement_id = s.statement_id
                               AND NOT (l.occurred_at >= s.period_from AND l.occurred_at < s.period_to))),
    ('DUPLICATE', EXISTS (SELECT 1 FROM vr.statement_line l JOIN vr.statement_line d ON d.movement_ref = l.movement_ref
                            JOIN vr.statement_in_force x ON x.statement_id = d.statement_id AND x.perimeter_id = s.perimeter_id
                           WHERE l.statement_id = s.statement_id AND (d.statement_id, d.line_no) <> (l.statement_id, l.line_no))),
    ('PRIOR_PERIOD', coalesce((SELECT x.period_to < s.period_from FROM vr.statement_in_force x WHERE x.perimeter_id = s.perimeter_id
                                  AND x.period_from < s.period_from ORDER BY x.period_from DESC LIMIT 1), s.opening_balance <> 0)),
    ('OVERLAP', EXISTS (SELECT 1 FROM vr.statement_in_force x WHERE x.perimeter_id = s.perimeter_id AND x.period_from <> s.period_from
                           AND x.period_from < s.period_to AND x.period_to > s.period_from)),
    ('CONTINUITY', EXISTS (SELECT 1 FROM vr.statement_in_force x WHERE x.perimeter_id = s.perimeter_id
                              AND ((x.period_to = s.period_from AND x.closing_balance <> s.opening_balance)
                                   OR (x.period_from = s.period_to AND x.opening_balance <> s.closing_balance))))
  ) AS g (gap, found) WHERE g.found`;
/** The comparison whose breaks are known when it is compared: the last one of the period before it that was compared (0043). */
const COMPARED_BEFORE = `
  SELECT x.comparison_id FROM vr.statement_comparison x JOIN vr.statement y ON y.statement_id = x.statement_id
   WHERE y.perimeter_id = s.perimeter_id AND y.period_from < s.period_from ORDER BY y.period_from DESC, x.run_no DESC LIMIT 1`;

/** What a comparison finds when it goes on from the last one (0052), against what the whole account shows (0043, 0050): for
 *  every statement in force, or the last `n`, and for the one that comes next, if it had no line and never ended. */
export async function assertComparisons(book: string, db: pg.Pool = admin, n = 1_000): Promise<void> {
  if (!await scalar<boolean>(`SELECT to_regprocedure('vr.not_shown(vr.statement)') IS NOT NULL`, [], db)) return; // before 0052
  const aside = await scalar<boolean>(`SELECT to_regproc('vr.set_aside_breaks') IS NOT NULL`, [], db); // since 0066
  const FOUND = `SELECT b.* FROM vr.not_shown(q.s) n, LATERAL (SELECT * FROM vr.statement_breaks(q.s, n.movements, n.settlements)
                   ${aside ? 'UNION ALL SELECT * FROM vr.set_aside_breaks(q.s, n.kept)' : ''}) b`;
  // By what a test chooses first: the names are chosen at random, and a counterexample should read the same in every run.
  const IN_ORDER = 'b.kind, b.recorded_amount, b.amount, b.line_no, b.recorded_event_type, b.event_type, b.movement_ref';
  const rows = (await db.query<{ statement: string; found: unknown; whole: unknown; gaps: string[]; whole_gaps: string[];
                                 before: string | null; whole_before: string | null }>(`
    WITH known AS (SELECT x AS s FROM vr.statement x
                    WHERE x.book_id = $1 AND NOT EXISTS (SELECT 1 FROM vr.statement y WHERE y.perimeter_id = x.perimeter_id
                                                            AND y.period_from = x.period_from AND y.version > x.version)
                    ORDER BY x.period_from DESC LIMIT $2),
         next AS (SELECT jsonb_populate_record(k.s, jsonb_build_object('statement_id', gen_random_uuid(),
                           'period_from', (k.s).period_to, 'period_to', 'infinity')) AS s
                    FROM known k ORDER BY (k.s).period_to DESC, (k.s).period_from DESC LIMIT 1)
    SELECT (q.s).period_from::text || CASE WHEN q.next THEN ' and later' ELSE ' version ' || (q.s).version END AS statement,
           (SELECT coalesce(jsonb_agg(to_jsonb(b) ORDER BY ${IN_ORDER}), '[]') FROM (${FOUND}) b) AS found,
           (SELECT coalesce(jsonb_agg(to_jsonb(b) ORDER BY ${IN_ORDER}), '[]') FROM (${WHOLE_ACCOUNT}) b) AS whole,
           vr.statement_gaps(q.s) AS gaps, (${WHOLE_ACCOUNT_GAPS}) AS whole_gaps,
           (vr.comparison_before((q.s).perimeter_id, (q.s).period_from)).comparison_id AS before, (${COMPARED_BEFORE}) AS whole_before
      FROM (SELECT false AS next, k.s FROM known k UNION ALL SELECT true, x.s FROM next x) q, LATERAL (SELECT (q.s).*) s
     ORDER BY (q.s).period_from, q.next`, [book, n])).rows;
  for (const r of rows) {
    assert.deepEqual(r.found, r.whole, `the comparison of the statement from ${r.statement} differs from the whole account`);
    assert.deepEqual(r.gaps, r.whole_gaps, `the gaps of the statement from ${r.statement} differ from the whole account`);
    assert.equal(r.before, r.whole_before, `the statement from ${r.statement} follows another comparison`);
  }
}

/** How far the statements of the account are complete, as the kernel follows them (0053), against all of them. */
export async function assertProgress(book: string, db: pg.Pool = admin): Promise<void> {
  if (!await scalar<boolean>(`SELECT to_regclass('vr.statement_progress') IS NOT NULL`, [], db)) return; // before 0053
  const [followed, all] = await Promise.all(['vr.statement_progress', `(${COMPLETE_STATEMENTS})`].map((from) => scalar<string | null>(
    `SELECT (SELECT x.last_from AT TIME ZONE 'UTC' || ' to ' || x.until AT TIME ZONE 'UTC' FROM ${from} x
              WHERE x.perimeter_id = b.perimeter_id) FROM vr.book b WHERE b.book_id = $1`, [book], db)));
  assert.equal(followed, all, 'the last complete statement of the account is another one');
}

/** What a command decides about evidence while it holds the book (0040, 0041, 0049): the movement that the evidence repeats, or
 *  nothing if the books do not hold it, or if the evidence contradicts them and is refused. */
const UNDER_THE_LOCK = `
  CREATE OR REPLACE FUNCTION pg_temp.under_the_lock(o vr.observation) RETURNS vr.external_movement LANGUAGE plpgsql AS $$
  DECLARE m vr.external_movement; credit boolean := o.assertion IN ('PREFUND_RECEIPT', 'COLLECTION_CREDIT');
  BEGIN
    IF o.asset_id <> (SELECT b.asset_id FROM vr.book b WHERE b.perimeter_id = o.perimeter_id) THEN RETURN NULL; END IF;
    m := vr.movement_replay(o.tenant_id, o.perimeter_id, o.movement_ref, CASE WHEN credit THEN 'CREDIT' ELSE 'DEBIT' END, o.amount,
                            CASE WHEN o.assertion IN ('EXECUTED', 'FEE') THEN vr.instruction_named(o.tenant_id, o) END);
    IF m.movement_ref IS NOT NULL AND NOT credit THEN
      PERFORM vr.require_same_debit(m, o);
    ELSIF m.classification <> (CASE o.assertion WHEN 'PREFUND_RECEIPT' THEN 'PREFUND' ELSE 'COLLECTION' END)
       OR EXISTS (SELECT 1 FROM vr.collection x WHERE x.perimeter_id = o.perimeter_id AND x.movement_ref = o.movement_ref
                     AND x.payer_ref <> o.payer_ref)
       -- What names another request than the first report did, or one at last, says something new (0071).
       OR o.provider_execution_id IS DISTINCT FROM (SELECT f.provider_execution_id FROM vr.observation f
                                                     WHERE f.observation_id = m.first_observation_id) THEN
      RETURN NULL;
    END IF;
    RETURN m;
  EXCEPTION WHEN SQLSTATE 'VR409' OR SQLSTATE 'VR412' THEN
    RETURN NULL;
  END $$`;

/** The answer that evidence gets without the book, against the one that it gets under its lock, for the last `n` reports. */
export async function assertAnswers(book: string, db: pg.Pool = admin, n = 1_000): Promise<void> {
  if (!await scalar<boolean>(`SELECT to_regprocedure('vr.recorded_as_said(vr.observation)') IS NOT NULL`, [], db)) return; // before 0053
  const c = await db.connect();
  try {
    await c.query(UNDER_THE_LOCK);
    const { rows } = await c.query<{ said: string; known: unknown; held: unknown }>(`
      SELECT concat_ws(' ', (q.o).assertion, 'of', (q.o).amount) AS said, to_jsonb(vr.recorded_as_said(q.o)) AS known,
             to_jsonb(pg_temp.under_the_lock(q.o)) AS held
        FROM (SELECT x AS o FROM vr.observation x JOIN vr.book b ON b.perimeter_id = x.perimeter_id
               WHERE b.book_id = $1 AND x.movement_ref IS NOT NULL AND x.authenticity = 'VERIFIED'
                 AND x.assertion IN ('PREFUND_RECEIPT', 'COLLECTION_CREDIT', 'COLLECTION_FEE', 'EXECUTED', 'FEE')
               ORDER BY x.received_at DESC LIMIT $2) q`, [book, n]);
    for (const r of rows) assert.deepEqual(r.known, r.held, `${r.said} is answered in another way without the book`);
  } finally {
    c.release();
  }
}

/** The time of the database, as the kernel stamps what it records, to the microsecond. */
export const dbTime = (db: pg.Pool = admin): Promise<string> =>
  scalar<string>(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`, [], db);

/** One line of the processor's statement of a period (0043). */
export interface StatementLine {
  movement_ref: string; event_type: string; direction: 'CREDIT' | 'DEBIT'; amount: string; related_ref?: string;
  /** Without one: the beginning of the period. */
  occurred_at?: string;
}
/** What an export says of itself. Without other words: a whole and verified export of one page, taken at the end of the
 *  period, that begins with nothing and whose lines explain its closing balance. */
export interface ExportInput {
  ref?: string; account?: string; asset?: string; schema?: string; from?: string; to?: string; opening?: string;
  closing?: string; lineCount?: number; pageCount?: number; pages?: string[]; collectedAt?: string;
  authenticity?: 'VERIFIED' | 'UNVERIFIED';
  /** The database of the world, if it is a copy. */
  db?: pg.Pool;
}
export interface Exported {
  statement_id: string; version: number; restated_lines: number; replayed: boolean;
  from: string; to: string; closing: string;
}
export const STATEMENTS_BEGIN = '2026-01-01T00:00:00Z';
export async function exportStatement(w: MerchantWorld, lines: StatementLine[], o: ExportInput = {}, k = w.evidence):
  Promise<Exported> {
  const from = o.from ?? STATEMENTS_BEGIN;
  const to = o.to ?? await dbTime(o.db);
  const closing = o.closing ?? String(lines.reduce(
    (sum, l) => sum + (l.direction === 'CREDIT' ? BigInt(l.amount) : -BigInt(l.amount)), BigInt(o.opening ?? '0')));
  const r = await k.call<Omit<Exported, 'from' | 'to' | 'closing'>>('record_statement', {
    p_perimeter_id: w.perimeter, p_export_ref: o.ref ?? `export-${uid()}`,
    p_account_ref: o.account ?? await scalar<string>(
      'SELECT processor_account_ref FROM vr.funding_perimeter WHERE perimeter_id = $1', [w.perimeter], o.db),
    p_asset_id: o.asset ?? w.asset, p_schema_version: o.schema ?? 'csv-1', p_period_from: from, p_period_to: to,
    p_opening_balance: o.opening ?? '0', p_closing_balance: closing, p_line_count: o.lineCount ?? lines.length,
    p_page_count: o.pageCount ?? 1, p_page_hashes: o.pages ?? [sha(JSON.stringify(lines))], p_collected_at: o.collectedAt ?? to,
    p_authenticity: o.authenticity ?? 'VERIFIED',
    p_lines: JSON.stringify(lines.map((l) => ({ occurred_at: from, ...l }))),
  });
  return { ...r, from, to, closing };
}
export interface Compared {
  comparison_id: string; state: 'MATCHED' | 'BREAKS' | 'INCOMPLETE'; gaps: string[]; breaks: number;
  /** Of the breaks: the lines that wait for two people (0050), and the ones that the last comparison did not have and that stop the book. */
  waiting: number; new_breaks: number;
  froze: boolean; replayed: boolean;
}
export const compareStatement = (w: MerchantWorld, s: Pick<Exported, 'statement_id'>, k = w.recon): Promise<Compared> =>
  k.call<Compared>('compare_statement', [s.statement_id]);

/** Run promises concurrently and split outcomes. */
export async function settle<T>(tasks: Promise<T>[]): Promise<{ ok: T[]; errors: (Error & { code?: string })[] }> {
  const r = await Promise.allSettled(tasks);
  return {
    ok: r.flatMap((x) => (x.status === 'fulfilled' ? [x.value] : [])),
    errors: r.flatMap((x) => (x.status === 'rejected' ? [x.reason as Error & { code?: string }] : [])),
  };
}

/** A superuser's write that no trigger sees. */
export async function behindTheTriggers(sql: string, params: unknown[], db: pg.Pool = admin): Promise<void> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL session_replication_role = replica');
    await client.query(sql, params);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

/** So many hours pass for every payment of an account, or for one: what is on record about it, and when the credentials were revoked, moves back. */
export async function hoursPass(w: Pick<MerchantWorld, 'perimeter'>, hours: number, db: pg.Pool = admin, only: string | null = null): Promise<void> {
  await behindTheTriggers(`
    WITH t AS (SELECT $2::float8 * interval '1 hour' AS x),
         i AS (UPDATE vr.execution_instruction SET created_at = created_at - x, dispatch_committed_at = dispatch_committed_at - x,
                      terminal_at = terminal_at - x, sends_closed_at = sends_closed_at - x, handed_out_until = handed_out_until - x
                 FROM t WHERE perimeter_id = $1 AND ($3::uuid IS NULL OR instruction_id = $3) RETURNING instruction_id),
         a AS (UPDATE vr.send_authorization s SET authorized_at = authorized_at - x FROM t, i WHERE s.instruction_id = i.instruction_id),
         e AS (UPDATE vr.send_exchange s SET authorized_at = authorized_at - x FROM t, i WHERE s.instruction_id = i.instruction_id),
         n AS (UPDATE vr.not_found s SET asked_after = asked_after - x, recorded_at = recorded_at - x FROM t, i WHERE s.instruction_id = i.instruction_id)
    UPDATE vr.revocation SET handed_out_before = handed_out_before - x, recorded_at = recorded_at - x FROM t WHERE perimeter_id = $1`,
    [w.perimeter, hours, only], db);
}

/** Until `sessions` of the login of `k` wait for a lock that another transaction holds; fails after about five seconds
 *  without them. A test that waits for a fixed time instead would depend on how busy the machine is. */
export async function waitsForLock(k: Kernel, sessions = 1): Promise<void> {
  for (let i = 0; i < 250; i++) {
    const waiting = await scalar<number>(
      `SELECT count(*)::int FROM pg_stat_activity WHERE usename = $1 AND wait_event_type = 'Lock'`, [k.login]);
    if (waiting >= sessions) return;
    await sleep(20);
  }
  throw new Error(`${k.login} never waited for a lock`);
}
