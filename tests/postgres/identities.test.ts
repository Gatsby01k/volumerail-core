// Staff identities (0012, 0020): merchant-facing and service logins read their tenant's rows without the
// logins and persons recorded in them. The mapping of logins to persons, which approval rows hold, is
// private ("Identity mapping is private"). Staff logins, operations and finance, keep whole rows.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import { deliverOnce } from '../../modules/notifications/worker.ts';
import {
  admin, approveBatch, approveDestination, askPlayer, bound, compareStatement, correctedPrefund, dbTime, dispatch, executed, exportStatement,
  financeFor, hoursPass, IDENTITY_COLUMNS_SQL, INTEGRATION, merchantWorld, notificationChannel, payout, person, proposeBatch, provisioner,
  rejectsWith, reportReturn, resume, scalar, settleBatch, sha, timeOver, uid, type MerchantWorld, type Proposed,
} from './harness.ts';

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** The columns of each kernel table that the querying login may read (all of them for the superuser). */
const READABLE_COLUMNS_SQL = `
  SELECT c.relname::text AS table, array_agg(a.attname::text ORDER BY a.attnum) AS columns
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid
   WHERE n.nspname = 'vr' AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND a.attnum > 0 AND NOT a.attisdropped
     AND has_column_privilege(c.oid, a.attnum, 'SELECT')
   GROUP BY c.relname ORDER BY 1`;

interface Readable { table: string; columns: string[] }
interface Identity { table: string; column: string }

const NARROWED = ['approval_consumption', 'approval_proposal', 'beneficiary_version', 'collection_intent', 'journal', 'lost_send',
                  'not_found', 'notification_channel', 'observation', 'payment_reversal', 'payout_limit_change', 'payout_review',
                  'recovery_receipt', 'revocation', 'send_authorization', 'send_exchange', 'settlement_batch', 'settlement_destination',
                  'statement', 'statement_comparison'];
/** Service logins read delivery attempts too, which the merchant-facing group does not read at all. */
const SERVICE_NARROWED = [...NARROWED, 'notification_attempt'].sort();
/** What else they do not read: why nobody waits any more for the answer of a player (0074), and what shows that credentials were revoked (0079). */
const REASONS: Record<string, string[]> = { collection_intent: ['closed_reason'], revocation: ['evidence_ref'] };

/** Everything a login can read in the kernel schema, as JSON text per table. */
async function everythingReadable(k: Kernel): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const t of (await k.pool.query<Readable>(READABLE_COLUMNS_SQL)).rows) {
    const r = await k.pool.query(`SELECT ${t.columns.map(ident).join(', ')} FROM vr.${ident(t.table)}`);
    out.set(t.table, JSON.stringify(r.rows));
  }
  return out;
}

/** Which of the identities occur in what a login can read, as "table: identity". */
async function found(k: Kernel, identities: Set<string>): Promise<string[]> {
  const hits: string[] = [];
  for (const [table, text] of await everythingReadable(k)) {
    for (const id of identities) if (text.includes(id)) hits.push(`${table}: ${id}`);
  }
  return hits.sort();
}

/** The identities of a tenant: every login bound to it, its person and the person's reference, and
 *  every value of an identity column in the tenant's rows (the superuser's view). */
async function identitiesOf(tenant: string): Promise<{ all: Set<string>; recorded: Set<string> }> {
  const all = new Set<string>();
  const bound = await admin.query<{ login: string; person: string | null; reference: string | null }>(
    `SELECT b.login_name::text AS login, b.person_id::text AS person, p.reference
       FROM vr.login_binding b LEFT JOIN vr.person p ON p.person_id = b.person_id WHERE b.tenant_id = $1`, [tenant]);
  for (const r of bound.rows) for (const v of [r.login, r.person, r.reference]) if (v) all.add(v);
  const recorded = new Set<string>();
  for (const { table, column } of (await admin.query<Identity>(IDENTITY_COLUMNS_SQL)).rows) {
    const scoped = await scalar<boolean>(`SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = $1::regclass
                                            AND attname = 'tenant_id' AND NOT attisdropped)`, [`vr.${table}`]);
    if (!scoped || table === 'login_binding') continue;
    const r = await admin.query<{ v: string }>(
      `SELECT DISTINCT ${ident(column)}::text AS v FROM vr.${ident(table)} WHERE tenant_id = $1 AND ${ident(column)} IS NOT NULL`,
      [tenant]);
    for (const { v } of r.rows) recorded.add(v);
  }
  for (const v of recorded) all.add(v);
  return { all, recorded };
}

/** A merchant tenant after two people allowlist a destination and correct a prefund, a payout that a
 *  merchant's checker approved goes out through the gateway and one the checker rejected is released, two
 *  people post the part of that payout that came back and one rejects the evidence of another part, a payout that
 *  the processor does not know waits after its credentials were revoked, two
 *  people approve a settlement batch that operations commits, a finance checker rejects another, a third
 *  finance person cancels one that two people approved, operations revokes the destination, the tenant is
 *  paused and resumed by two people, two people raise the book's payout limits, the notifications worker
 *  delivers the tenant's events, operations closes a request that no player answered, the processor's statement
 *  is recorded and compared, and operations disables a channel. At last its gateway shows a send that the books lack. */
async function busyTenant(): Promise<{ w: MerchantWorld; fin: Awaited<ReturnType<typeof financeFor>>;
                                       checker: { login: string; person: string };
                                       canceller: { login: string; person: string } }> {
  const w = await merchantWorld({ payoutReview: 'default' });
  const fin = await financeFor(w.tenant);
  const checkerPerson = await person('merchant-checker');
  const checker = await bound('api', w.tenant, checkerPerson);
  await notificationChannel(w.tenant, 'staff-alerts', ['tenant.paused', 'tenant.resumed', 'notification_channel.disabled']);
  const hooks = await notificationChannel(w.tenant, 'merchant-hooks', ['order.reserved', 'order.executed', 'payout.approved', 'payout.rejected']);
  await correctedPrefund(w, '5000', '4000', fin);
  const p = await payout(w, { amount: '100' });
  const digest = await scalar<string>('SELECT payload_digest FROM vr.execution_instruction WHERE instruction_id = $1',
                                      [p.instruction_id]);
  await checker.call('approve_payout', [p.instruction_id, digest]);
  await dispatch(w, p.instruction_id);
  const debit = `exec-${uid()}`;
  await executed(w, p.provider_execution_id, '100', { movementRef: debit });
  const paid = { provider_execution_id: p.provider_execution_id, debit };
  const back = await reportReturn(w, { ...paid, amount: '60' }, { source: 'STATEMENT' });
  const returned = await fin.makerA.call<Proposed>('propose_payment_reversal', [back.reversal_id, 'the bank returned a part', 600]);
  await fin.checkerB.call('approve_payment_reversal', [returned.proposal_id, returned.payload_digest]);
  const unproven = await reportReturn(w, { ...paid, amount: '40' });
  await fin.checkerB.call('reject_reversal_evidence', [unproven.reversal_id, 'the statement shows no such credit']);
  const lost = await payout(w, { amount: '100' });
  await checker.call('approve_payout', [lost.instruction_id, await scalar<string>(
    'SELECT payload_digest FROM vr.execution_instruction WHERE instruction_id = $1', [lost.instruction_id])]);
  await dispatch(w, lost.instruction_id, 'UNKNOWN');
  await hoursPass(w, 25, admin, lost.instruction_id);
  await w.gateway.call('close_sends', [lost.instruction_id, [], true]);
  await (await provisioner()).call('prov_record_revocation', [w.perimeter, `ticket-${uid()}`]);
  await w.evidence.call('record_not_found', [w.perimeter, lost.provider_execution_id, INTEGRATION, await dbTime(), sha('not found')]);
  const refused = await payout(w, { amount: '100' });
  const refusedDigest = await scalar<string>(
    'SELECT payload_digest FROM vr.execution_instruction WHERE instruction_id = $1', [refused.instruction_id]);
  await checker.call('reject_payout', [refused.instruction_id, refusedDigest, 'the beneficiary is not a supplier the merchant knows']);
  const d = await approveDestination(w, fin);
  await settleBatch(w, d.destination_id, ['600', '400'], { f: fin });
  const wrong = await proposeBatch(fin.makerA, w.book, d.destination_id, ['300']);
  await fin.checkerB.call('reject_settlement_batch', [wrong.proposal_id, wrong.payload_digest,
                                                      'the lines do not match the payable statement']);
  const dropped = await proposeBatch(fin.makerA, w.book, d.destination_id, ['200']);
  await approveBatch(fin.checkerB, dropped);
  const cancellerPerson = await person('finance-c');
  const canceller = await bound('finance', w.tenant, cancellerPerson);
  await canceller.call('cancel_settlement_batch', [dropped.proposal_id, dropped.payload_digest,
                                                   'the merchant disputes the statement behind it']);
  await w.ops.call('revoke_settlement_destination', [w.book, 'the merchant reported a compromised account']);
  await w.ops.call('pause_tenant', ['the merchant reported a compromised account']);
  await resume(w, fin);
  const limits = await scalar<Record<string, string | number>>(
    'SELECT vr.payout_limits(b) FROM vr.book b WHERE book_id = $1', [w.book]);
  const raise = await w.ops.call<{ proposal_id: string; payload_digest: string }>('propose_payout_limits', [
    w.book, '1000', '1000', limits.payout_velocity_amount, limits.payout_velocity_count, limits.payout_velocity_seconds,
    limits.beneficiary_velocity_amount, limits.beneficiary_velocity_count, limits.statement_alert_seconds,
    limits.statement_stop_seconds, 'onboarding raised the review thresholds',
    `risk-review-${uid()}`, 600]);
  await fin.checkerB.call('approve_payout_limits', [raise.proposal_id, raise.payload_digest]);
  const sent = await deliverOnce(w.recon, { send: async () => ({ status: 200 }) }, new Map([['key-2026-12', randomBytes(32)]]));
  assert.ok(sent.length > 0 && sent.every((s) => s.state === 'DELIVERED'));
  const asked = await askPlayer(w);
  await w.gateway.call('dispatch_collection', [asked.intent_id, `send-${uid()}`]);
  await timeOver(asked);
  await w.ops.call('close_collection', [asked.intent_id, 'the processor lost its records']);
  // It lacks all of this, so the account stops.
  await compareStatement(w, await exportStatement(w, []));
  await w.ops.call('disable_notification_channel', [hooks.channel_id, 'the merchant moved to a new endpoint']);
  await w.gateway.call('check_sends', [w.perimeter, JSON.stringify([{ kind: 'PAYMENT', id: crypto.randomUUID(), epoch: '1' }])]);
  return { w, fin, checker: { login: checker.login, person: checkerPerson },
           canceller: { login: canceller.login, person: cancellerPerson } };
}

describe('staff identities', () => {
  test('merchant and service logins read their rows without the logins and persons recorded in them; staff read whole '
     + 'rows', async () => {
    const w = await merchantWorld();
    const fin = await financeFor(w.tenant);
    const d = await approveDestination(w, fin);
    const proposal = await scalar<string>('SELECT proposal_id::text FROM vr.settlement_destination WHERE destination_id = $1',
                                          [d.destination_id]);
    const narrowed: [Kernel, string[]][] = [[w.api, NARROWED], [w.gateway, SERVICE_NARROWED], [w.evidence, SERVICE_NARROWED],
                                            [w.recon, SERVICE_NARROWED]];

    // Every identity column of the kernel is refused to a merchant login and to a service login.
    const identity = (await admin.query<Identity>(IDENTITY_COLUMNS_SQL)).rows;
    const names = identity.map((i) => `${i.table}.${i.column}`);
    for (const c of ['approval_proposal.maker_login', 'approval_proposal.maker_person_id', 'approval_consumption.checker_login',
                     'approval_consumption.checker_person_id', 'settlement_destination.recorded_by_person_id', 'journal.recorded_by',
                     'notification_attempt.claimed_by_login', 'login_binding.person_id', 'person.reference']) {
      assert.ok(names.includes(c), `${c} is an identity column`);
    }
    for (const [k] of narrowed) {
      for (const { table, column } of identity) {
        await rejectsWith(k.pool.query(`SELECT ${ident(column)} FROM vr.${ident(table)} LIMIT 1`), '42501');
      }
      await rejectsWith(k.pool.query('SELECT * FROM vr.approval_proposal'), '42501');
    }

    // Of each table it reads, each reads every other column; they still read the narrowed tables.
    const all = new Map((await admin.query<Readable>(READABLE_COLUMNS_SQL)).rows.map((r) => [r.table, r.columns]));
    const hidden = (table: string) => [...identity.filter((i) => i.table === table).map((i) => i.column), ...REASONS[table] ?? []];
    const visibleTo = async (k: Kernel) => (await k.pool.query<Readable>(READABLE_COLUMNS_SQL)).rows;
    for (const [k, tables] of narrowed) {
      const visible = await visibleTo(k);
      for (const { table, columns } of visible) {
        assert.deepEqual(columns, all.get(table)!.filter((c) => !hidden(table).includes(c)), `vr.${table}`);
      }
      assert.deepEqual(visible.filter((v) => hidden(v.table).length > 0).map((v) => v.table), tables);
      for (const table of tables) await rejectsWith(k.pool.query(`SELECT * FROM vr.${table} LIMIT 1`), '42501');
    }

    // Those columns hold exactly what the superuser sees, for the tenant's own rows.
    for (const k of [w.api, w.gateway]) {
      const visible = await visibleTo(k);
      for (const [table, key, id] of [['approval_proposal', 'proposal_id', proposal],
                                      ['settlement_destination', 'destination_id', d.destination_id]] as const) {
        const cols = visible.find((v) => v.table === table)!.columns.map(ident).join(', ');
        const sql = `SELECT ${cols} FROM vr.${table} WHERE ${key} = $1`;
        const mine = (await k.pool.query(sql, [id])).rows;
        assert.equal(mine.length, 1, table);
        assert.deepEqual(mine, (await admin.query(sql, [id])).rows, table);
      }
    }

    // Staff read whole rows: the checker sees who proposed, operations who approved.
    const maker = 'SELECT maker_login::text AS login, maker_person_id::text AS person FROM vr.approval_proposal WHERE proposal_id = $1';
    for (const k of [fin.checkerB, w.ops]) {
      assert.deepEqual((await k.pool.query(maker, [proposal])).rows, [{ login: fin.makerA.login, person: fin.personA }]);
    }
    const recorder = `SELECT recorded_by_login::text AS login, recorded_by_person_id::text AS person
                        FROM vr.settlement_destination WHERE destination_id = $1`;
    assert.deepEqual((await w.ops.pool.query(recorder, [d.destination_id])).rows, [{ login: fin.checkerB.login, person: fin.personB }]);
    for (const k of [w.ops, fin.makerA]) {
      for (const table of SERVICE_NARROWED) await k.pool.query(`SELECT * FROM vr.${table} LIMIT 1`);
    }
  });

  test('after approvals, rejections, a cancellation, a correction, a payout, a settlement, a resume and notifications, '
     + 'nothing a merchant or service login can read names a login or a person', async () => {
    const { w, fin, checker, canceller } = await busyTenant();
    const { all, recorded } = await identitiesOf(w.tenant);

    // The tenant's rows did record staff, service and merchant logins and persons.
    for (const id of [fin.makerA.login, fin.personA, fin.checkerB.login, fin.personB, w.ops.login, w.gateway.login,
                      w.evidence.login, w.recon.login, w.api.login, checker.login, checker.person, canceller.login,
                      canceller.person]) {
      assert.ok(recorded.has(id), `${id} is recorded in the tenant's rows`);
    }
    // A finance login, which reads whole rows, finds every one of them: the search works.
    const seen = new Set((await found(fin.checkerB, recorded)).map((h) => h.slice(h.indexOf(': ') + 2)));
    assert.deepEqual([...recorded].filter((id) => !seen.has(id)), [], 'identities a finance login cannot find');
    // The merchant login finds none, anywhere in the kernel schema, and neither do the service logins.
    assert.deepEqual(await found(w.api, all), [], 'identities a merchant login can read');
    for (const [purpose, k] of [['gateway', w.gateway], ['evidence', w.evidence], ['reconciliation', w.recon]] as const) {
      assert.deepEqual(await found(k, all), [], `identities a ${purpose} login can read`);
    }
  });
});
