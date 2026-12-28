// Two-person resume and unfreeze (0013): a paused tenant resumes, and a frozen funding perimeter
// opens again, only when an operations person proposes it and a different person in finance
// approves that exact proposal while what it describes still holds: the control version, the
// exposure (pause, epoch, incidents, disputed debit, deficit, unresolved instructions, held
// principal; since 0031 also the settlement destination, the payout limits and the approved batches;
// since 0033 the party roles and, for a tenant, its api logins and notification channels; since 0057 the
// evidence that the books do not hold) and no open recovery. A deficit, a gap found by a recovery and
// evidence that the kernel was never asked about are not lifted by an approval.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, adminFor, apiKey, approveBatch, approveDestination, approveResume, approveUnfreeze, assertBookIntegrity, bound,
  copyDatabase, dropDatabase, executed, executedPayout, financeFor, GUARANTEES, INTEGRATION, limitsOf, limitsWorld, lowerLimits,
  merchantWorld, nonZero, notificationChannel, observe, outboxTypes, payout, PAYOUT_LIMITS, prefund, proposeBatch, proposeResume,
  proposeUnfreeze, provisioner, recognize, rejectsWith, releaseEvidence, row, scalar, SERVICE_SCOPES, sleep, stopsAtCommit, uid,
  uuid, waitsForLock, type BookOfWork, type ControlProposal, type MerchantWorld,
  type TenantExposure,
} from './harness.ts';

const REASON = 'the incident is resolved; exposure reviewed';

/** The person behind the world's operations login. */
const opsPerson = (w: MerchantWorld) =>
  scalar<string>('SELECT person_id::text FROM vr.login_binding WHERE login_name = $1', [w.ops.login]);

const epoch = () => scalar<string>('SELECT current_epoch::text FROM vr.authority_epoch');

/** One version of a party's role as the exposure shows it (0033). */
const roleVersion = (party: string, role: 'MERCHANT' | 'FUND_HOLDER', version: number) =>
  row('SELECT version, status, jurisdiction, vr.utc_text(valid_from) AS valid_from, vr.utc_text(valid_until) AS valid_until '
    + 'FROM vr.party_role WHERE party_id = $1 AND role = $2 AND version = $3', [party, role, version]);

/** What a book's exposure says of the roles, the settlements and the limits (0031, 0033) while both parties hold the role
 *  they were first granted, the processor guarantees everything (0048) and the book has no destination, no approved batch and no
 *  statement (0043): payments stop four days after its first movement (0044). */
const standing = async (w: MerchantWorld) => {
  const { limits, version } = await limitsOf(w.book);
  return {
    merchant_role: { party_id: w.merchantParty, in_force: 1, versions: [await roleVersion(w.merchantParty, 'MERCHANT', 1)] },
    fund_holder_role: { party_id: w.processorParty, in_force: 1,
                        versions: [await roleVersion(w.processorParty, 'FUND_HOLDER', 1)] },
    integration: { fund_holder_party_id: w.processorParty, asset_id: w.asset, version: 1, integration: INTEGRATION,
                   status: 'IN_FORCE', guarantees: Object.fromEntries(GUARANTEES.map((g) => [g, 'YES'])), resend_seconds: 86400 },
    settlement_destination: null, payout_limits: { ...limits, version }, approved_batches: [], evidence: [],
    statements: { matched_until: null, open: [], complete_until: null, stops_at: await scalar<string | null>(
      `SELECT vr.utc_text(min(recorded_at) + interval '96 hours') FROM vr.external_movement WHERE perimeter_id = $1`, [w.perimeter]) },
  };
};

/** An api login as the exposure shows it (0033): by the id of its binding. */
const apiLogin = (k: Kernel) =>
  row('SELECT login_id::text, scopes, vr.utc_text(created_at) AS bound_at FROM vr.login_binding WHERE login_name = $1',
    [k.login]);

describe('two-person resume and unfreeze', () => {
  test('a paused tenant resumes only when operations proposes and a different person in finance approves '
     + 'the exact proposal', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '5000');
    const inflight = await payout(w, { amount: '1000' });
    await w.gateway.call('commit_dispatch', [inflight.instruction_id]);
    await payout(w, { amount: '400' });
    await rejectsWith(proposeResume(w), 'VR412', /not paused/);
    await w.ops.call('pause_tenant', ['incident 7: processor degraded']);

    // Operations proposes, finance cannot. The proposal records the control version and what the
    // tenant would resume into.
    await rejectsWith(f.makerA.pool.query('SELECT vr_api.propose_resume($1, $2, $3)', [REASON, 'incident-7', 600]), '42501');
    await rejectsWith(w.ops.call('propose_resume', ['no', 'incident-7', 600]), 'VR422', /reason/);
    await rejectsWith(w.ops.call('propose_resume', [REASON, 'incident-7', 0]), 'VR422', /lifetime/);
    const prop = await proposeResume(w);
    assert.equal(prop.control_version, 2);
    assert.deepEqual(prop.exposure, {
      authority_epoch: await epoch(), tenant_id: w.tenant, execution_state: 'PAUSED',
      paused_reason: 'incident 7: processor degraded', control_version: '2',
      books: [{
        book_id: w.book, asset_id: w.asset, restriction_state: 'OPEN', restriction_reason: null, incidents: [],
        disputed: '0', deficit: '0', held_principal: '400', unfrozen_before: 0,
        committed_unresolved: [{ instruction_id: inflight.instruction_id, order_id: inflight.order_id,
                                 state: 'DISPATCH_COMMITTED', amount: '1000' }],
        ...(await standing(w)),
      }],
      api_logins: [await apiLogin(w.api)], notification_channels: [],
    });

    // Operations cannot approve, and neither can the proposer's own person through a finance login.
    await rejectsWith(w.ops.pool.query('SELECT vr_api.approve_resume($1, $2)', [prop.proposal_id, prop.payload_digest]),
      '42501');
    const sameAsMaker = await bound('finance', w.tenant, await opsPerson(w));
    await rejectsWith(approveResume(sameAsMaker, prop), 'VR428', /different people/);
    await rejectsWith(f.checkerB.call('approve_resume', [prop.proposal_id, '0'.repeat(64)]), 'VR409', /digest/);
    // Another tenant's finance does not see the proposal.
    const other = await merchantWorld();
    await rejectsWith(approveResume((await financeFor(other.tenant)).checkerB, prop), 'VR403');
    await rejectsWith(payout(w, { amount: '1' }), 'VR423', /paused/);

    const r = await approveResume(f.checkerB, prop);
    assert.deepEqual([r.execution_state, r.control_version], ['ACTIVE', 3]);
    await rejectsWith(approveResume(f.checkerB, prop), 'VR409', /already consumed/);
    assert.equal((await payout(w, { amount: '10' })).state, 'RESERVED');

    // The lift is recorded: what it lifted, under which epoch, on which proposal. The consumed
    // approval points to it.
    assert.deepEqual(await row(
      `SELECT kind, book_id, control_version::text, lifted_reason, authority_epoch::text, proposal_id::text
         FROM vr.control_change WHERE change_id = $1`, [r.change_id]),
      { kind: 'TENANT_RESUMED', book_id: null, control_version: '3', lifted_reason: 'incident 7: processor degraded',
        authority_epoch: prop.exposure.authority_epoch, proposal_id: prop.proposal_id });
    assert.deepEqual(await row(
      `SELECT checker_person_id::text, result_control_change_id::text, result_journal_id, result_destination_id
         FROM vr.approval_consumption WHERE proposal_id = $1`, [prop.proposal_id]),
      { checker_person_id: f.personB, result_control_change_id: r.change_id, result_journal_id: null,
        result_destination_id: null });
    assert.deepEqual(await row('SELECT execution_state, paused_reason FROM vr.tenant WHERE tenant_id = $1', [w.tenant]),
      { execution_state: 'ACTIVE', paused_reason: null });
    assert.deepEqual(await outboxTypes(w.tenant, w.tenant), ['tenant.paused', 'tenant.resumed']);
    // The merchant sees that its tenant resumed and on which proposal, not who proposed or approved it.
    assert.deepEqual((await w.api.pool.query('SELECT kind, proposal_id::text FROM vr.control_change')).rows,
      [{ kind: 'TENANT_RESUMED', proposal_id: prop.proposal_id }]);
    await rejectsWith(w.api.pool.query('SELECT maker_person_id FROM vr.approval_proposal'), '42501');
    await assertBookIntegrity(w.book);
  });

  test('an approval covers the tenant as proposed: a pause since, a changed exposure, an edit or expiry refuses it', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '5000');
    const inflight = await payout(w, { amount: '1000' });
    await w.gateway.call('commit_dispatch', [inflight.instruction_id]);
    const held = await payout(w, { amount: '400' });
    await w.ops.call('pause_tenant', ['incident 8: callbacks delayed']);

    // A pause while paused changes no state but is a new control decision: a resume proposed
    // before it no longer applies.
    const early = await proposeResume(w);
    const again = await w.ops.call<{ changed: boolean; control_version: number }>('pause_tenant',
      ['incident 9: a second alert']);
    await rejectsWith(approveResume(f.checkerB, early), 'VR412', /control state changed/);
    assert.deepEqual([again.changed, again.control_version], [false, 3]);
    assert.equal(await scalar('SELECT paused_reason FROM vr.tenant WHERE tenant_id = $1', [w.tenant]),
      'incident 8: callbacks delayed; incident 9: a second alert');

    // Evidence still applies while paused. Once it resolves the instruction, the tenant is no
    // longer the one the checker would approve.
    const before = await proposeResume(w);
    await executed(w, inflight.provider_execution_id, '1000');
    await rejectsWith(approveResume(f.checkerB, before), 'VR412', /exposure changed/);

    // A proposal cannot be edited. One edited behind the kernel's back (a superuser bypassing its
    // triggers) to describe the tenant as it is now no longer matches its digest.
    const edited = await proposeResume(w);
    await w.api.call('cancel_order', [held.order_id]);
    const describeNow = 'UPDATE vr.approval_proposal SET exposure = vr.tenant_exposure(tenant_id) WHERE proposal_id = $1';
    await rejectsWith(admin.query(describeNow, [edited.proposal_id]), 'VR500');
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query(describeNow, [edited.proposal_id]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    await rejectsWith(approveResume(f.checkerB, edited), 'VR409', /digest/);

    const short = await proposeResume(w, 1);
    await sleep(1100);
    await rejectsWith(approveResume(f.checkerB, short), 'VR410');

    // The tenant as it is now, approved by a second person, resumes.
    const current = await proposeResume(w);
    assert.deepEqual(current.exposure.books.map((b) => [b.committed_unresolved, b.held_principal]), [[[], '0']]);
    assert.equal((await approveResume(f.checkerB, current)).control_version, 4);
    await rejectsWith(approveResume(f.checkerB, before), 'VR412', /control state changed/);
    assert.deepEqual(await outboxTypes(w.tenant, w.tenant), ['tenant.paused', 'tenant.paused', 'tenant.resumed']);
  });

  test('the exposure names the settlement destination, the payout limits and the approved batches: a change of any of '
     + 'them since the proposal refuses a resume or an unfreeze', async () => {
    const w = await limitsWorld();
    const f = await financeFor(w.tenant);
    // The checker's sessions keep another time zone than the maker's.
    await admin.query(`ALTER ROLE ${f.checkerB.login} SET TimeZone = 'Asia/Kolkata'`);
    await prefund(w, '5000');
    const d = await approveDestination(w, f);
    const batch = await proposeBatch(f.makerA, w.book, d.destination_id, ['600', '400']);
    await approveBatch(f.checkerB, batch);
    const shown = (p: ControlProposal<TenantExposure>) => {
      const [b] = p.exposure.books;
      return { destination: b!.settlement_destination, limits: b!.payout_limits, batches: b!.approved_batches };
    };
    await w.ops.call('pause_tenant', ['incident 12: the primary was lost']);
    const first = await proposeResume(w);
    await approveResume(f.checkerB, first);

    // Paused again: whatever changes after the proposal, the checker does not approve the tenant as it was.
    await w.ops.call('pause_tenant', ['incident 13: a merchant session was stolen']);
    const changes: (() => Promise<unknown>)[] = [
      () => w.ops.call('revoke_settlement_destination', [w.book, 'the account was reported as stolen']),
      () => lowerLimits(w.ops, w.book, { ...PAYOUT_LIMITS, payout_velocity_amount: '5000' }),
      () => f.checkerB.call('cancel_settlement_batch',
                            [batch.proposal_id, batch.payload_digest, 'it pays the stolen account']),
    ];
    let current = await proposeResume(w);
    for (const change of changes) {
      await change();
      await rejectsWith(approveResume(f.checkerB, current), 'VR412', /exposure changed/);
      current = await proposeResume(w);
    }
    assert.deepEqual(shown(first), {
      destination: { destination_id: d.destination_id, version: 1, status: 'APPROVED', destination_digest: d.digest,
                     country: d.country, usable_from: new Date(d.usable_from).toISOString() },
      limits: { ...PAYOUT_LIMITS, version: 0 },
      batches: [{ batch_id: batch.proposal_id, total: '1000', destination_version: 1, authorization_epoch: await epoch(),
                  expires_at: new Date(batch.expires_at).toISOString() }],
    });
    const { destination, limits, batches } = shown(current);
    assert.deepEqual({ ...destination, destination_id: null }, { destination_id: null, version: 2, status: 'REVOKED',
      destination_digest: null, country: null, usable_from: null });
    assert.deepEqual([limits, batches], [{ ...PAYOUT_LIMITS, payout_velocity_amount: '5000', version: 1 }, []]);
    await approveResume(f.checkerB, current);

    // An unfreeze covers the same facts of its book.
    assert.equal((await executed(w, uuid(), '50')).outcome, 'UNKNOWN_IDENTITY_DEBIT');
    const unfreeze = await proposeUnfreeze(w);
    await lowerLimits(w.ops, w.book, { ...PAYOUT_LIMITS, payout_velocity_amount: '4000' });
    await rejectsWith(approveUnfreeze(f.checkerB, unfreeze), 'VR412', /exposure changed/);
    assert.equal((await approveUnfreeze(f.checkerB, await proposeUnfreeze(w))).restriction_state, 'OPEN');
    await assertBookIntegrity(w.book);
  });

  test('the exposure names the party roles, the api logins and the notification channels: a change of any of them since '
     + 'the proposal refuses a resume, and a change of a role an unfreeze', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    const prov = await provisioner();
    // The checker's sessions keep another time zone than the maker's.
    await admin.query(`ALTER ROLE ${f.checkerB.login} SET TimeZone = 'Asia/Kolkata'`);
    await prefund(w, '1000');
    const key = await apiKey(w.tenant, ['payout', 'read']);
    const hooks = await notificationChannel(w.tenant, 'merchant-hooks', ['order.executed', 'order.reserved'], {
      endpoint: 'https://hooks.merchant.example:8443/t/a-token-of-the-merchant', keyIds: ['key-2026-11', 'key-2026-12'],
    });
    await w.ops.call('pause_tenant', ['incident 14: a merchant session was stolen']);
    let current = await proposeResume(w);
    assert.deepEqual(current.exposure.api_logins, [await apiLogin(w.api), await apiLogin(key)]);
    assert.deepEqual(current.exposure.notification_channels, [{
      channel_id: hooks.channel_id, name: 'merchant-hooks', endpoint_host: 'hooks.merchant.example:8443',
      signing_key_ids: ['key-2026-11', 'key-2026-12'], event_types: ['order.executed', 'order.reserved'],
    }]);

    // Whatever changes after the proposal, the checker does not approve the tenant as it was.
    const inAnHour = new Date(Date.now() + 3_600_000).toISOString();
    const changes: (() => Promise<unknown>)[] = [
      () => prov.call('prov_narrow_login_scopes', [key.login, ['read']]),
      () => apiKey(w.tenant, ['collection']),
      () => w.ops.call('disable_notification_channel', [hooks.channel_id, 'the endpoint was taken over']),
      () => prov.call('prov_grant_party_role',
                      [w.processorParty, 'FUND_HOLDER', w.asset, 'GH', `agreement-${uid()}`, inAnHour, null]),
      () => prov.call('prov_revoke_party_role', [w.merchantParty, 'MERCHANT', w.asset, 'the service agreement ended']),
    ];
    for (const change of changes) {
      await change();
      await rejectsWith(approveResume(f.checkerB, current), 'VR412', /exposure changed/);
      current = await proposeResume(w);
    }
    const { books: [book], api_logins: logins, notification_channels: channels } = current.exposure;
    assert.deepEqual([logins.map((l) => l.scopes), channels], [[SERVICE_SCOPES, ['read'], ['collection']], []]);
    // A revocation is in effect and leaves no role in force; a version scheduled for later is shown beside the one in force.
    const merchant = [await roleVersion(w.merchantParty, 'MERCHANT', 2)];
    const holder = [await roleVersion(w.processorParty, 'FUND_HOLDER', 1), await roleVersion(w.processorParty, 'FUND_HOLDER', 2)];
    assert.deepEqual([merchant[0]!.status, holder[1]!.valid_from], ['REVOKED', inAnHour]);
    assert.deepEqual([book!.merchant_role, book!.fund_holder_role],
      [{ party_id: w.merchantParty, in_force: null, versions: merchant },
       { party_id: w.processorParty, in_force: 1, versions: holder }]);
    await approveResume(f.checkerB, current);

    // An unfreeze covers the roles of its book.
    assert.equal((await executed(w, uuid(), '50')).outcome, 'UNKNOWN_IDENTITY_DEBIT');
    const unfreeze = await proposeUnfreeze(w);
    await prov.call('prov_revoke_party_role', [w.processorParty, 'FUND_HOLDER', w.asset, 'the licence was suspended']);
    await rejectsWith(approveUnfreeze(f.checkerB, unfreeze), 'VR412', /exposure changed/);
    assert.equal((await approveUnfreeze(f.checkerB, await proposeUnfreeze(w))).restriction_state, 'OPEN');
    await assertBookIntegrity(w.book);
  });

  test('a frozen perimeter is unfrozen by two people over its exposure; a deficit keeps it frozen', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '5000');
    await rejectsWith(proposeUnfreeze(w), 'VR412', /not frozen/);

    // A debit that the kernel cannot attribute is held as disputed (X900) and freezes the perimeter.
    assert.equal((await executed(w, uuid(), '50')).outcome, 'UNKNOWN_IDENTITY_DEBIT');
    await rejectsWith(payout(w, { amount: '10' }), 'VR423', /frozen/);
    await rejectsWith(f.makerA.pool.query('SELECT vr_api.propose_unfreeze($1, $2, $3, $4)', [w.book, REASON, 'ticket', 600]),
      '42501');
    await rejectsWith(merchantWorld().then((o) => o.ops.call('propose_unfreeze', [w.book, REASON, 'ticket', 600])), 'VR403');
    const prop = await proposeUnfreeze(w);
    const { incidents, ...facts } = prop.exposure;
    assert.deepEqual(facts, {
      authority_epoch: await epoch(), book_id: w.book, asset_id: w.asset, restriction_state: 'FROZEN',
      restriction_reason: 'UNKNOWN_IDENTITY_DEBIT', disputed: '50', deficit: '0', committed_unresolved: [],
      held_principal: '0', unfrozen_before: 0, ...(await standing(w)),
    });
    assert.deepEqual(incidents.map((i) => [i.kind, i.amount]), [['UNKNOWN_IDENTITY_DEBIT', '50']]);

    // The proposer's own person cannot approve it, and a resume approval does not take it.
    const sameAsMaker = await bound('finance', w.tenant, await opsPerson(w));
    await rejectsWith(approveUnfreeze(sameAsMaker, prop), 'VR428', /different people/);
    await rejectsWith(approveResume(f.checkerB, prop), 'VR412', /not a tenant resume/);

    // A second debit after the proposal changes what the checker would approve.
    await executed(w, uuid(), '20');
    await rejectsWith(approveUnfreeze(f.checkerB, prop), 'VR412', /exposure changed/);
    const current = await proposeUnfreeze(w);
    assert.deepEqual(current.exposure.incidents.map((i) => i.amount), ['50', '20']);
    const u = await approveUnfreeze(f.checkerB, current);
    assert.equal(u.restriction_state, 'OPEN');
    await rejectsWith(approveUnfreeze(f.checkerB, current), 'VR409', /already consumed/);
    assert.equal((await payout(w, { amount: '10' })).state, 'RESERVED');
    assert.deepEqual(await row(
      'SELECT kind, book_id::text, control_version, lifted_reason FROM vr.control_change WHERE change_id = $1', [u.change_id]),
      { kind: 'BOOK_UNFROZEN', book_id: w.book, control_version: null, lifted_reason: 'UNKNOWN_IDENTITY_DEBIT' });
    assert.deepEqual((await outboxTypes(w.tenant, w.book)).filter((t) => t === 'book.unfrozen'), ['book.unfrozen']);
    // Unfreezing moves no money: the disputed debits stay recorded.
    assert.equal((await nonZero(w.book)).X900, 70n);

    // A new incident freezes the book again. It needs its own approval, and its exposure counts
    // the earlier unfreeze.
    await executed(w, uuid(), '30');
    await rejectsWith(payout(w, { amount: '10' }), 'VR423', /frozen/);
    const next = await proposeUnfreeze(w);
    assert.equal(next.exposure.unfrozen_before, 1);

    // A debit beyond the remaining cash leaves a deficit (X901): no approval lifts that freeze.
    const cash = (await nonZero(w.book)).P100!;
    await executed(w, uuid(), String(cash + 100n));
    await rejectsWith(proposeUnfreeze(w), 'VR423', /deficit of 100.*loss allocation/);
    await rejectsWith(approveUnfreeze(f.checkerB, next), 'VR423', /deficit of 100/);
    assert.equal(await scalar('SELECT restriction_state FROM vr.book WHERE book_id = $1', [w.book]), 'FROZEN');
    await assertBookIntegrity(w.book);
  });

  test('while a recovery is open nothing resumes and no perimeter is unfrozen; a recovery since a proposal '
     + 'invalidates it', async () => {
    // A recovery pauses every tenant, so it runs in a copy of the database under test.
    const db = await copyDatabase('vr_controls');
    const w = await merchantWorld({ database: db });
    const f = await financeFor(w.tenant, db);
    await prefund(w, '5000');
    await executed(w, uuid(), '50');
    await w.ops.call('pause_tenant', [`incident ${uid()}: provider outage`]);
    const resumeBefore = await proposeResume(w);
    const unfreezeBefore = await proposeUnfreeze(w);

    // The tenant was paused already, so the recovery leaves its control version; the epoch moves.
    const prov = await provisioner(db);
    const recovery = await prov.call<{ recovery_id: string; recovery_epoch: number }>('prov_begin_recovery', ['restore drill']);
    // Proposals are taken during the inventory; their approvals wait for it, as do those of earlier ones.
    const resumeDuring = await proposeResume(w);
    const unfreezeDuring = await proposeUnfreeze(w);
    assert.equal(resumeDuring.exposure.authority_epoch, String(recovery.recovery_epoch));
    await rejectsWith(approveResume(f.checkerB, resumeDuring), 'VR423', /recovery is open/);
    await rejectsWith(approveUnfreeze(f.checkerB, unfreezeDuring), 'VR423', /recovery is open/);
    await rejectsWith(approveResume(f.checkerB, resumeBefore), 'VR423', /recovery is open/);
    await rejectsWith(approveUnfreeze(f.checkerB, unfreezeBefore), 'VR423', /recovery is open/);

    await prov.call('prov_complete_recovery_inventory', [recovery.recovery_id, 0]);
    // What was proposed before the recovery described another epoch, so it no longer applies.
    await rejectsWith(approveResume(f.checkerB, resumeBefore), 'VR412', /exposure changed/);
    await rejectsWith(approveUnfreeze(f.checkerB, unfreezeBefore), 'VR412', /exposure changed/);
    // What was proposed during it still describes the tenant and the book.
    await approveResume(f.checkerB, resumeDuring);
    await approveUnfreeze(f.checkerB, unfreezeDuring);
    assert.equal((await payout(w, { amount: '10' })).state, 'RESERVED');
    await dropDatabase(db);
  });

  test('whoever lifts a stop sees what was said and the books do not hold, also what one person has closed, and the kernel was '
     + 'asked about all of it', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '1000');
    const p = await executedPayout(w, '100');
    assert.equal((await executed(w, uuid(), '50')).outcome, 'UNKNOWN_IDENTITY_DEBIT');

    // The processor says that the same debit took more. The kernel refuses that, and it is no incident.
    const more = await observe(w, { assertion: 'EXECUTED', amount: '700', movementRef: p.debit,
                                    providerExecutionId: p.provider_execution_id });
    const unheard = /the kernel was never asked about evidence of this funding perimeter \(observations: 1\)/;
    await rejectsWith(proposeUnfreeze(w), 'VR423', unheard);
    const { books: [queue] } = await w.ops.call<{ books: BookOfWork[] }>('work_queue', []);
    assert.match(String(queue!.items.find((i) => i.queue === 'STOPPED')!.facts.blocked_by), unheard, 'operations sees what is in the way');
    assert.equal((await recognize(w, more)).outcome, 'REFUSED');
    const said = { observation_id: more, assertion: 'EXECUTED', movement_ref: p.debit, amount: '700', code: 'VR409',
                   closed_reason: null };
    const first = await proposeUnfreeze(w);
    assert.deepEqual(first.exposure.evidence, [said]);

    // Something else is said before the second person looks: asked about or not, it was not in the proposal.
    const early = await releaseEvidence(w, `credit-${uid()}`, '5');
    await rejectsWith(approveUnfreeze(f.checkerB, first), 'VR423', unheard);
    assert.equal((await recognize(w, early)).outcome, 'WAITS');
    await rejectsWith(approveUnfreeze(f.checkerB, first), 'VR412', /exposure changed/);

    // One person can close evidence. Whoever approves sees that too, until the book is open again.
    const second = await proposeUnfreeze(w);
    const reason = 'the processor took it back on the telephone';
    await w.ops.call('close_observation', [more, reason]);
    await rejectsWith(approveUnfreeze(f.checkerB, second), 'VR412', /exposure changed/);
    const waits = { observation_id: early, assertion: 'COLLECTION_RELEASE', movement_ref: null, amount: '5', code: 'VR412',
                    closed_reason: null };
    await w.ops.call('pause_tenant', ['incident 21: the processor contradicts itself']);
    assert.deepEqual((await proposeResume(w)).exposure.books[0]!.evidence, [{ ...said, closed_reason: reason }, waits]);
    const third = await proposeUnfreeze(w);
    assert.deepEqual(third.exposure.evidence, [{ ...said, closed_reason: reason }, waits]);
    assert.equal((await approveUnfreeze(f.checkerB, third)).restriction_state, 'OPEN');
    assert.equal((await executed(w, uuid(), '50')).outcome, 'UNKNOWN_IDENTITY_DEBIT');
    assert.deepEqual((await proposeUnfreeze(w)).exposure.evidence, [waits]);
    await assertBookIntegrity(w.book);
  });

  test('a resume or an unfreeze and a recovery declared at the same time cannot miss each other', async () => {
    const db = await copyDatabase('vr_controls');
    const w = await merchantWorld({ database: db });
    const f = await financeFor(w.tenant, db);
    const prov = await provisioner(db);
    await prefund(w, '1000');
    await executed(w, uuid(), '50');
    const executionState = () => scalar<string>('SELECT execution_state FROM vr.tenant WHERE tenant_id = $1', [w.tenant],
                                                adminFor(db));

    // The resume is in flight when the recovery is declared: the declaration waits for it, then
    // pauses the tenant again.
    await w.ops.call('pause_tenant', ['incident: provider outage']);
    const first = await stopsAtCommit('finance', w.tenant, f.personB, db);
    let declared = false;
    let declaring: Promise<{ recovery_id: string }> | undefined;
    try {
      const approving = approveResume(first.k, await proposeResume(w));
      await first.atCommit;
      declaring = prov.call<{ recovery_id: string }>('prov_begin_recovery', ['restore drill'])
        .finally(() => { declared = true; });
      await waitsForLock(prov);
      assert.equal(declared, false, 'the declaration waits for the resume in flight');
      first.release();
      assert.equal((await approving).execution_state, 'ACTIVE');
    } finally {
      first.release();
      await first.k.close();
    }
    const recovery = await declaring!;
    assert.equal(await executionState(), 'PAUSED', 'the recovery paused the resumed tenant again');
    await prov.call('prov_complete_recovery_inventory', [recovery.recovery_id, 0]);

    // The recovery is being declared when a resume and an unfreeze are approved: each approval waits
    // for it, then sees it.
    const [resumeProposal, unfreezeProposal] = [await proposeResume(w), await proposeUnfreeze(w)];
    const second = await stopsAtCommit('provisioning', null, null, db);
    let settled = 0;
    let approvals: Promise<unknown>[] = [];
    try {
      const declaringAgain = second.k.call('prov_begin_recovery', ['second drill']);
      await second.atCommit;
      approvals = [approveResume(f.checkerB, resumeProposal), approveUnfreeze(f.checkerB, unfreezeProposal)]
        .map((a) => a.finally(() => { settled += 1; }));
      for (const a of approvals) a.catch(() => undefined);
      await waitsForLock(f.checkerB, 2);
      assert.equal(settled, 0, 'the approvals wait for the recovery being declared');
      second.release();
      await declaringAgain;
    } finally {
      second.release();
      await second.k.close();
    }
    for (const a of approvals) await rejectsWith(a, 'VR423', /recovery is open/);
    assert.equal(await executionState(), 'PAUSED');
    assert.equal(await scalar('SELECT restriction_state FROM vr.book WHERE book_id = $1', [w.book], adminFor(db)), 'FROZEN');
    await dropDatabase(db);
  });
});
