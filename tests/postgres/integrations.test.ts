// What is known of a processor decides what the kernel does with it (0048), after the foundation's "UNKNOWN is a hard denial of
// any operation relying on that guarantee." and "Existing orders retain their tuple." Every guarantee is asked with every answer
// that is not YES, and each command goes on with the same evidence once the answer is YES.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, adminFor, anotherAccount, approveBatch, approveReconstruction, approveResume, approveUnfreeze, askAll,
  assertBookIntegrity, assertGatewayWork,
  behindTheTriggers, beneficiary, bindProvisioner, bound, collect, commitBatch, compareStatement, copyDatabase, dbTime,
  debitStatement, dispatch, dispatchReceipt, dropDatabase, executed, executedPayout, exportStatement, fee, financeFor,
  GUARANTEES, INTEGRATION, integrate, merchantWorld, nonZero, notExecuted, observe, orderFacts, orderState, payout, person,
  prefund, proposeBatch, proposeReconstruction, proposeReturn, proposeResume, proposeUnfreeze, provisioner, recognize,
  rejectsWith,
  releaseEvidence, resume, row, scalar, settle, settlementDestination, sha, stopsAtCommit, uid, uuid, waitsForLock, worldIn,
  type Accepted, type Debited, type IntegrationVersion, type MerchantWorld, type ObservationInput, type Proposed,
  type StatementLine,
} from './harness.ts';

const OTHER = 'fake-processor/v2/test-pack';
const NOT_YES = ['YES_WITH_CONDITIONS', 'NO', 'UNKNOWN', 'NOT_APPLICABLE'];
/** What is known of the world's processor from now on. A guarantee that is not named stays YES. */
interface Recorded { integration?: string; inForce?: boolean; resendSeconds?: number }
const answers = async (w: MerchantWorld, a: Record<string, string>, o: Recorded = {}) =>
  integrate(await provisioner(), w.processorParty, w.asset, { answers: a, ...o });
const retire = async (w: MerchantWorld, k?: Kernel) => (k ?? await provisioner()).call<IntegrationVersion>(
  'prov_retire_integration', [w.processorParty, w.asset, 'the contract with this processor ends']);

interface Send { exchange: number; authorized_at: string; replayed: boolean; payload: Record<string, unknown> }
type Sent = Pick<Accepted, 'instruction_id'>;
const send = (w: MerchantWorld, p: Sent, key: string | null = null) =>
  w.gateway.call<Send>('authorize_send', [p.instruction_id, key]);
const committed = async (w: MerchantWorld, amount = '10') => {
  const p = await payout(w, { amount });
  await w.gateway.call('commit_dispatch', [p.instruction_id]);
  return p;
};
const sends = (p: Accepted) => scalar<number>(
  `SELECT count(*)::int FROM vr.outbox WHERE aggregate_id = $1 AND event_type = 'order.send_authorized'`, [p.order_id]);
const says = async (w: MerchantWorld, p: Pick<Accepted, 'order_id'>) => {
  const a = await w.api.call<Record<'execution_status' | 'reconciliation_status' | 'next_action' | 'next_action_by', string>>(
    'payment_status', [p.order_id]);
  return `${a.execution_status}, ${a.reconciliation_status}: ${a.next_action} by ${a.next_action_by}`;
};
const writtenFor = (p: Sent, db = admin) => row<{ integration: string | null; version: number | null; status: string | null }>(
  `SELECT i.payload->>'integration' AS integration, v.version, v.status FROM vr.execution_instruction i
     LEFT JOIN vr.integration_version v USING (integration_version_id) WHERE i.instruction_id = $1 AND i.integration
       IS NOT DISTINCT FROM i.payload->>'integration'`, [p.instruction_id], db);
const statement = async (w: MerchantWorld, lines: StatementLine[], from: string | undefined, to: string, opening = '0') =>
  compareStatement(w, await exportStatement(w, lines, { from, to, opening, collectedAt: await dbTime() }));
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

const NONE = /no integration with the processor is in force for FIAT:GHS/;
const NO_REFERENCE = /not known to give every movement a reference of its own: this one is not recorded/;
const ONE_SEND = /this request was handed out before, and the processor is not known to take the same request once/;
const NOT_FINAL = /a rejection through this integration is not known to be final: the payment may still be executed/;
const NOT_DONE = /an execution reported through this integration is not known to be final: the statement decides/;
const REPLACED = /for the integration fake-processor\/v1\/test-pack, and fake-processor\/v2\/test-pack is in force: it is not sent/;
const MOVED = /a movement of money is recorded or reported for this payment already: it is not sent/;

describe('what is known of a processor decides', { concurrency: 6 }, () => {
  test('nothing goes out, by any command, unless fees are known to have a bound and references to be unique; then all '
     + 'of it does', async () => {
    const w = await merchantWorld({ payoutReview: { from: '900', newBeneficiaryFrom: '900' } });
    const f = await financeFor(w.tenant);
    await prefund(w, '5000');
    const c = await collect(w, '1000');
    const [held, waiting, reviewed] = [await payout(w, { amount: '100' }), await committed(w), await payout(w, { amount: '900' })];
    const checker = await bound('api', w.tenant, await person('merchant-checker'));
    const digest = await scalar('SELECT payload_digest FROM vr.execution_instruction WHERE instruction_id = $1',
      [reviewed.instruction_id]);
    const batch = await proposeBatch(f.makerA, w.book, (await settlementDestination(w)).destination_id, ['400']);
    const { batch_id } = await approveBatch(f.checkerB, batch);
    const outgoing: [string, () => Promise<unknown>][] = [
      ['accept_payout', () => payout(w, { amount: '1' })],
      ['accept_refund', () => w.api.call('accept_refund', [`idem-${uid()}`, `refund-${uid()}`, c.collectionId, '10', '0'])],
      ['commit_dispatch', () => w.gateway.call('commit_dispatch', [held.instruction_id])],
      ['authorize_send', () => send(w, waiting)],
      ['approve_payout', () => checker.call('approve_payout', [reviewed.instruction_id, digest])],
      ['commit_settlement', () => commitBatch(w.ops, batch_id, batch.payload_digest)],
    ];
    const before = await nonZero(w.book);
    const refused = async (names: string) => {
      const why = new RegExp(`not known to guarantee ${names}: nothing goes out through ${INTEGRATION}`);
      for (const [name, go] of outgoing) await rejectsWith(go().then(() => name), 'VR423', why);
    };
    for (const guarantee of ['FEE_IS_BOUNDED', 'REFERENCE_IS_UNIQUE']) {
      for (const answer of NOT_YES) {
        await answers(w, { [guarantee]: answer });
        await refused(guarantee);
      }
    }
    // What nobody answered is unknown.
    const silent = await (await provisioner()).call<IntegrationVersion>('prov_record_integration',
      [w.processorParty, w.asset, INTEGRATION, true, {}, null, 'the processor has not answered']);
    assert.deepEqual(silent.guarantees, Object.fromEntries(GUARANTEES.map((g) => [g, 'UNKNOWN'])));
    await refused('FEE_IS_BOUNDED and REFERENCE_IS_UNIQUE');
    // It is a refusal and not a freeze: nobody has to lift it.
    assert.deepEqual([await nonZero(w.book), await scalar('SELECT restriction_state FROM vr.book WHERE book_id = $1', [w.book])],
                     [before, 'OPEN']);
    await answers(w, {});
    for (const [, go] of outgoing) await go();
    await assertBookIntegrity(w.book);
  });

  test('without a record of the processor nothing goes out and no movement is recorded; the evidence is kept and counts '
     + 'later', async () => {
    const w = await merchantWorld({ integrated: false });
    const seen = await observe(w, { assertion: 'PREFUND_RECEIPT', amount: '1000', movementRef: `prefund-${uid()}` });
    const recognise = () => w.recon.call('recognize_prefund', [seen]);
    const stands = async () => {
      await rejectsWith(recognise(), 'VR412', NO_REFERENCE);
      await rejectsWith(payout(w, { amount: '1' }), 'VR423', NONE);
    };
    await stands();
    // What is only recorded is known, and in force nowhere.
    const recorded = await answers(w, {}, { inForce: false });
    assert.deepEqual([recorded.version, recorded.status], [1, 'RECORDED']);
    await stands();
    await answers(w, {});
    await recognise();
    assert.deepEqual(await writtenFor(await payout(w, { amount: '1' })),
                     { integration: INTEGRATION, version: 2, status: 'IN_FORCE' });
  });

  test('no command records a movement whose reference may not be its own, also not a return that two people approve', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '1000');
    const c = await collect(w, '500', false);
    const paid = await executedPayout(w, '100');
    const [p, free] = [await payout(w, { amount: '50', feeCap: '5' }), await payout(w, { amount: '20', feeCap: '5' })];
    for (const x of [p, free]) await dispatch(w, x.instruction_id);
    const back = await proposeReturn(w, f.makerA, paid);
    const own = { providerExecutionId: p.provider_execution_id };
    const recognise = async (command: Parameters<Kernel['call']>[0], o: Parameters<typeof observe>[1]) => {
      const seen = await observe(w, { movementRef: `movement-${uid()}`, ...o });
      return () => w.recon.call(command, [seen]);
    };
    const record = [
      await recognise('recognize_prefund', { assertion: 'PREFUND_RECEIPT', amount: '70' }),
      await recognise('recognize_collection', { assertion: 'COLLECTION_CREDIT', amount: '30', payerRef: sha('payer') }),
      await recognise('recognize_collection_fee', { assertion: 'COLLECTION_FEE', amount: '2', relatedMovementRef: c.movementRef }),
      await recognise('recognize_execution', { assertion: 'EXECUTED', amount: '50', ...own }),
      await recognise('recognize_fee', { assertion: 'FEE', amount: '3', ...own }),
      () => f.checkerB.call('approve_payment_reversal', [back.proposal_id, back.payload_digest]),
    ];
    const known = await observe(w, { assertion: 'PREFUND_RECEIPT', amount: '9', movementRef: `prefund-${uid()}` });
    await w.recon.call('recognize_prefund', [known]);
    const before = await nonZero(w.book);
    for (const answer of NOT_YES) {
      await answers(w, { REFERENCE_IS_UNIQUE: answer });
      for (const go of record) await rejectsWith(go(), 'VR412', NO_REFERENCE);
    }
    assert.deepEqual(await nonZero(w.book), before);
    // What is no new movement goes on: one that is recorded, a release, a fee of nothing and the end of a payment.
    assert.equal((await w.recon.call<{ replayed: boolean }>('recognize_prefund', [known])).replayed, true);
    await w.recon.call('release_collection', [await releaseEvidence(w, c.movementRef, '500')]);
    await fee(w, free.provider_execution_id, '0');
    await notExecuted(w, free.provider_execution_id);

    await answers(w, {});
    for (const go of record) await go();
    await assertBookIntegrity(w.book);
  });

  test('a request is handed out for one send: its sender gets the answer again, and anybody else needs the guarantee', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    for (const answer of NOT_YES) {
      await answers(w, { SAME_REQUEST_ONCE: answer });
      const p = await committed(w);
      const key = `send-${uid()}`;
      const first = await send(w, p, key);
      const again = await send(w, p, key);
      assert.deepEqual([first.exchange, first.replayed], [1, false]);
      assert.deepEqual(again, { ...first, replayed: true });
      for (const other of [`send-${uid()}`, null]) await rejectsWith(send(w, p, other), 'VR412', ONE_SEND);
      assert.equal(await sends(p), 1);
    }
    // Of three senders at the same time one gets it.
    const both = await committed(w);
    const { ok, errors } = await settle([1, 2, 3].map(() => send(w, both, `send-${uid()}`)));
    assert.deepEqual([ok.length, errors.map((e) => e.code), await sends(both)], [1, ['VR412', 'VR412'], 1]);
    // Who gives no key cannot ask for the answer again.
    const p = await committed(w);
    await rejectsWith(send(w, p, 'short'), 'VR422', /send key/);
    assert.equal((await send(w, p)).exchange, 1);
    await rejectsWith(send(w, p), 'VR412', ONE_SEND);
  });

  test('under the guarantee the same request goes out again, counted from the first send, also when the outcome is '
     + 'unknown', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    await answers(w, {}, { resendSeconds: 3600 });
    const sentAgo = async (p: Sent, seconds: number) => {
      for (const time of ['send_authorization SET authorized_at', 'execution_instruction SET dispatch_committed_at']) {
        await behindTheTriggers(`UPDATE vr.${time} = clock_timestamp() - make_interval(secs => $2) WHERE instruction_id = $1`,
                                [p.instruction_id, seconds]);
      }
    };
    const p = await committed(w);
    const keys = [1, 2, 3].map((n) => `send-${n}-${uid()}`);
    const first = await send(w, p, keys[0]);
    const second = await send(w, p, keys[1]);
    assert.deepEqual([second.exchange, second.replayed, second.payload], [2, false, first.payload]);
    await w.gateway.call('record_dispatch_outcome', [p.instruction_id, 'UNKNOWN']);
    await sentAgo(p, 3590);
    await assertGatewayWork(w.book);
    assert.deepEqual([(await send(w, p, keys[2])).exchange, (await send(w, p)).exchange, (await send(w, p, keys[1])).replayed],
                     [3, 4, true]);
    assert.equal(await sends(p), 4);
    await sentAgo(p, 3600);
    const over = /takes the same request once only for 3600 seconds after it was first sent: ask for its status/;
    for (const key of [...keys, null]) await rejectsWith(send(w, p, key), 'VR412', over);
    await assertGatewayWork(w.book);

    // The only send of a payment, whose sender did not get the answer, is still the first one after any time.
    const q = await committed(w);
    await send(w, q, keys[0]);
    await sentAgo(q, 7200);
    assert.equal((await send(w, q, keys[0])).replayed, true);
    await rejectsWith(send(w, q, keys[1]), 'VR412', over);
  });

  test('the sender of the first request gets it again only while nobody else was given it', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const p = await committed(w);
    const keys = [1, 2].map((n) => `send-${n}-${uid()}`);
    for (const key of keys) await send(w, p, key);
    assert.deepEqual([(await send(w, p, keys[0])).exchange, (await send(w, p, keys[1])).exchange, await sends(p)], [1, 2, 2]);
    await answers(w, { SAME_REQUEST_ONCE: 'NO' });
    for (const key of keys) await rejectsWith(send(w, p, key), 'VR412', ONE_SEND);
  });

  test('a send that was authorised before 0048 is the first one: another needs the guarantee, counted from it', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const p = await committed(w);
    await send(w, p);
    await behindTheTriggers('DELETE FROM vr.send_exchange WHERE instruction_id = $1', [p.instruction_id]);
    await answers(w, { SAME_REQUEST_ONCE: 'NO' });
    for (const key of [`send-${uid()}`, null]) await rejectsWith(send(w, p, key), 'VR412', ONE_SEND);
    await answers(w, {});
    const second = await send(w, p);
    assert.deepEqual([second.exchange, second.replayed], [2, false]);
  });

  test('what was reported of a send is not handed out as the first one again, and what arrived is not sent again', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const reported = async (outcome: 'ACKNOWLEDGED' | 'UNKNOWN') => {
      const p = await committed(w);
      const key = `send-${uid()}`;
      await send(w, p, key);
      await w.gateway.call('record_dispatch_outcome', [p.instruction_id, outcome]);
      return { p, key };
    };
    const [unknown, arrived, paid, failed] = [await reported('UNKNOWN'), await reported('ACKNOWLEDGED'), await reported('UNKNOWN'),
                                              await reported('UNKNOWN')];
    await rejectsWith(send(w, unknown.p, unknown.key), 'VR412', /send needs a dispatch-committed instruction, not UNKNOWN/);
    assert.equal((await send(w, unknown.p, `send-${uid()}`)).exchange, 2);
    await executed(w, paid.p.provider_execution_id, '10');
    await notExecuted(w, failed.p.provider_execution_id);
    for (const [{ p, key }, state] of [[arrived, 'ACKNOWLEDGED'], [paid, 'EXECUTED'], [failed, 'NO_EXECUTION_PROVEN']] as const) {
      for (const k of [key, `send-${uid()}`, null]) await rejectsWith(send(w, p, k), 'VR412', new RegExp(`not ${state}`));
    }
    // A later answer of the processor can put an acknowledged payment in doubt again, and then the guarantee covers it.
    await w.gateway.call('record_dispatch_outcome', [arrived.p.instruction_id, 'UNKNOWN']);
    assert.equal((await send(w, arrived.p, `send-${uid()}`)).exchange, 2);
  });

  test('a stop holds for a send whose sender still has it in hand', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '1000');
    const [p, key] = [await committed(w), `send-${uid()}`];
    await send(w, p, key);
    await w.ops.call('pause_tenant', ['the merchant reports a stolen key']);
    await rejectsWith(send(w, p, key), 'VR423', /paused/);
    await assertGatewayWork(w.book);
    // Whoever approves the resume saw what was known of the processor when it was proposed, or decides again.
    const proposal = await proposeResume(w);
    await answers(w, { REJECTION_IS_FINAL: 'NO' });
    await rejectsWith(approveResume(f.checkerB, proposal), 'VR412', /exposure/);
    await resume(w, f);
    assert.equal((await send(w, p, key)).replayed, true);
    await retire(w);
    await rejectsWith(send(w, p, key), 'VR423', NONE);
    await assertGatewayWork(w.book);
    await answers(w, {});
    await executed(w, uuid(), '5');
    await rejectsWith(send(w, p, key), 'VR423', /frozen/);
    await assertGatewayWork(w.book);
  });

  test('a rejection releases the hold only if it is known to be final; until then the debt is not paid again', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const ben = await beneficiary(w);
    const p = await payout(w, { amount: '100', beneficiary: ben });
    await dispatch(w, p.instruction_id, 'UNKNOWN');
    const rejection = await observe(w, {
      assertion: 'NO_EXECUTION', providerExecutionId: p.provider_execution_id, source: 'STATUS_QUERY' });
    const recognise = () => w.recon.call<{ outcome: string; replayed: boolean }>('recognize_no_execution', [rejection]);
    const payAgain = () => w.api.call<Accepted>('accept_payout',
      [`idem-${uid()}`, `ref-${uid()}`, w.book, '100', '0', ben, 900, p.order_id]);
    const before = await nonZero(w.book);
    for (const answer of NOT_YES) {
      await answers(w, { REJECTION_IS_FINAL: answer });
      await rejectsWith(recognise(), 'VR412', NOT_FINAL);
      await rejectsWith(payAgain(), 'VR412', /do not pay again/);
    }
    assert.deepEqual([await nonZero(w.book), await says(w, p)], [before, 'UNKNOWN, PENDING: AWAIT_RESULT by VOLUMERAIL']);
    await answers(w, {});
    assert.equal((await recognise()).outcome, 'NOT_EXECUTED');
    await payAgain();
    // What was recognised stays when the answer is taken back.
    await answers(w, { REJECTION_IS_FINAL: 'NO' });
    assert.equal((await recognise()).replayed, true);

    // A rejection of a payment that the books have as executed stops them, final or not.
    const paid = await payout(w, { amount: '30' });
    await dispatch(w, paid.instruction_id);
    await executed(w, paid.provider_execution_id, '30');
    assert.equal((await notExecuted(w, paid.provider_execution_id)).outcome, 'CONTRADICTS_EXECUTION');
    await assertBookIntegrity(w.book);
  });

  test('a callback or a query executes a payment only if it is known to be final; the statement always does', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    for (const answer of NOT_YES) {
      await answers(w, { EXECUTION_IS_FINAL: answer });
      const p = await payout(w, { amount: '10' });
      await dispatch(w, p.instruction_id);
      const debit = `exec-${uid()}`;
      const heard = (source: 'CALLBACK' | 'STATUS_QUERY' | 'STATEMENT') =>
        executed(w, p.provider_execution_id, '10', { source, movementRef: debit });
      for (const source of ['CALLBACK', 'STATUS_QUERY'] as const) await rejectsWith(heard(source), 'VR412', NOT_DONE);
      assert.equal(await orderState(p.order_id), 'PROCESSING');
      assert.equal((await heard('STATEMENT')).outcome, 'EXECUTED');
      // The debit is recorded, so a callback about it says nothing new.
      assert.equal((await heard('CALLBACK')).outcome, 'ALREADY_RECORDED');
    }
    // One that contradicts the books stops them at once: a debit of another amount, or of a payment that nobody knows.
    const p = await payout(w, { amount: '10' });
    await dispatch(w, p.instruction_id);
    assert.equal((await executed(w, p.provider_execution_id, '11')).outcome, 'AMOUNT_MISMATCH');
    assert.equal((await executed(w, uuid(), '12')).outcome, 'UNKNOWN_IDENTITY_DEBIT');
    await rejectsWith(payout(w, { amount: '1' }), 'VR423', /frozen/);
    await assertBookIntegrity(w.book);
  });

  test('a statement counts as complete only if a missing line of it would be noticed', async () => {
    const w = await merchantWorld();
    const movement_ref = `prefund-${uid()}`;
    const fund: StatementLine = { movement_ref, event_type: 'PREFUND_RECEIPT', direction: 'CREDIT', amount: '1000' };
    const seen = await observe(w, { assertion: 'PREFUND_RECEIPT', amount: '1000', movementRef: movement_ref });
    await w.recon.call('recognize_prefund', [seen]);
    const p = await executedPayout(w, '100');
    await behindTheTriggers(
      `UPDATE vr.external_movement SET recorded_at = recorded_at - interval '5 days' WHERE perimeter_id = $1`, [w.perimeter]);
    const debit: StatementLine = {
      movement_ref: p.debit, event_type: 'EXECUTED', direction: 'DEBIT', amount: '100', related_ref: p.provider_execution_id };
    assert.equal((await statement(w, [fund, debit], undefined, ago(1))).state, 'MATCHED');
    const chain = () => row(`SELECT state, gaps FROM vr.statement_chain($1)`, [w.perimeter]);
    assert.equal(await says(w, p), 'EXECUTED, MATCHED: NONE by null');
    for (const answer of NOT_YES) {
      await answers(w, { STATEMENT_IS_COMPLETE: answer });
      assert.deepEqual(await chain(), { state: 'INCOMPLETE', gaps: ['NOT_GUARANTEED'] });
      assert.equal(await says(w, p), 'EXECUTED, PENDING: NONE by null');
      await rejectsWith(payout(w, { amount: '1' }), 'VR423', /wait for a complete statement .*: there is none yet/);
    }
    await answers(w, {});
    assert.deepEqual([await chain(), await says(w, p)], [{ state: 'MATCHED', gaps: [] }, 'EXECUTED, MATCHED: NONE by null']);
    await payout(w, { amount: '1' });
  });

  test('nothing asks for the finality of a cancellation, and what the processor says of a payment counts whether its lookup is complete or not',
       async () => {
    const w = await merchantWorld();
    await answers(w, { CANCELLATION_IS_FINAL: 'NO', LOOKUP_IS_CONSISTENT: 'UNKNOWN' });
    await prefund(w, '1000');
    const [paid, failed, held] = [await committed(w), await committed(w), await payout(w, { amount: '10' })];
    for (const p of [paid, failed]) await send(w, p);
    assert.equal((await executed(w, paid.provider_execution_id, '10')).outcome, 'EXECUTED');
    assert.equal((await notExecuted(w, failed.provider_execution_id)).outcome, 'NOT_EXECUTED');
    await w.api.call('cancel_order', [held.order_id]);
  });
});

// The guarantee that covers a second send says nothing of a payment that was paid: whatever is known of the processor, its
// request has arrived, or somebody else used its name.
describe('a payment whose money has moved is not sent', { concurrency: 6 }, () => {
  const debit = (p: Pick<Accepted, 'provider_execution_id'>, amount: string): Debited =>
    ({ provider_execution_id: p.provider_execution_id, amount, debit: `exec-${uid()}` });
  const dispatched = (w: MerchantWorld, p: Sent) => w.gateway.call<{ state: string }>('commit_dispatch', [p.instruction_id]);

  test('what the books have stops the dispatch and every send, also once two people lifted the freeze, took the execution '
     + 'back or gave the money back', async () => {
    const w = await merchantWorld({ payoutReview: { from: '900', newBeneficiaryFrom: '900' } });
    const f = await financeFor(w.tenant);
    await prefund(w, '9000');
    const [held, reviewed] = [await payout(w, { amount: '100' }), await payout(w, { amount: '900' })];
    const [waiting, inHand, unknown, charged, clean] = [await committed(w, '200'), await committed(w, '300'),
      await committed(w, '400'), await committed(w, '500'), await committed(w, '10')];
    const back = await executedPayout(w, '600');
    const key = `send-${uid()}`;
    for (const p of [inHand, unknown, charged]) await send(w, p, key);
    for (const p of [unknown, charged]) await w.gateway.call('record_dispatch_outcome', [p.instruction_id, 'UNKNOWN']);

    const debits: Debited[] = [];
    for (const [p, amount, outcome] of [
      [held, '100', 'UNDISPATCHED_IDENTITY_DEBIT'], [reviewed, '900', 'UNDISPATCHED_IDENTITY_DEBIT'],
      [waiting, '190', 'AMOUNT_MISMATCH'], [inHand, '290', 'AMOUNT_MISMATCH'], [unknown, '390', 'AMOUNT_MISMATCH']] as const) {
      const d = debit(p, amount);
      assert.equal((await executed(w, p.provider_execution_id, amount, { movementRef: d.debit })).outcome, outcome);
      debits.push(d);
    }
    await fee(w, charged.provider_execution_id, '5');
    const taken = await f.makerA.call<Proposed>('propose_debit_correction',
      [await debitStatement(w, back, '590'), 'the statement shows another debit', 600]);
    await f.checkerB.call('approve_debit_correction', [taken.proposal_id, taken.payload_digest]);
    assert.equal(await orderState(back.order_id), 'UNKNOWN');

    await rejectsWith(send(w, clean), 'VR423', /frozen/);
    assert.deepEqual(await askAll(w), ['ACTED'], 'the books hold what the statement shows');
    await approveUnfreeze(f.checkerB, await proposeUnfreeze(w));
    const refused = async () => {
      for (const p of [held, reviewed]) await rejectsWith(dispatched(w, p), 'VR412', MOVED);
      for (const [p, k] of [[waiting, null], [inHand, key], [inHand, null], [unknown, null], [charged, null], [back, null]] as
        [Sent, string | null][]) await rejectsWith(send(w, p, k), 'VR412', MOVED);
      await assertGatewayWork(w.book);
      return [await says(w, held), await says(w, reviewed)];
    };
    assert.deepEqual(await refused(),
      ['RESERVED, CONFLICT: INVESTIGATE by VOLUMERAIL', 'REVIEW, CONFLICT: INVESTIGATE by VOLUMERAIL']);
    assert.equal((await send(w, clean)).exchange, 1);

    for (const d of debits) {
      const r = await proposeReturn(w, f.makerA, d);
      await f.checkerB.call('approve_payment_reversal', [r.proposal_id, r.payload_digest]);
    }
    assert.deepEqual(await refused(), ['RESERVED, PENDING: CANCEL by MERCHANT', 'REVIEW, PENDING: CANCEL by MERCHANT']);
    await w.api.call('cancel_order', [held.order_id]);
    await assertBookIntegrity(w.book);
  });

  test('a report is enough, verified or not, and so is a statement or another account of the merchant; a report counts until '
     + 'a complete statement that began after it does not show the debit', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    const other = await anotherAccount(w);
    const fund: StatementLine = { movement_ref: `prefund-${uid()}`, event_type: 'PREFUND_RECEIPT', direction: 'CREDIT',
                                  amount: '100' };
    await w.recon.call('recognize_prefund',
      [await observe(w, { assertion: 'PREFUND_RECEIPT', amount: '100', movementRef: fund.movement_ref })]);
    const [held, inHand, elsewhere, named, doubted] = [await payout(w, { amount: '10' }), await committed(w), await committed(w),
                                                       await committed(w), await committed(w)];
    const key = `send-${uid()}`;
    for (const p of [inHand, elsewhere, doubted]) await send(w, p, key);
    await w.gateway.call('record_dispatch_outcome', [doubted.instruction_id, 'UNKNOWN']);
    const reports = (at: MerchantWorld, p: Accepted, o: Partial<ObservationInput> = {}) => observe(at, {
      assertion: 'EXECUTED', amount: '10', providerExecutionId: p.provider_execution_id, movementRef: `exec-${uid()}`, ...o });
    for (const p of [held, doubted]) await reports(w, p, { authenticity: 'UNVERIFIED' });
    // The kernel has refused this one: another movement has its reference.
    assert.equal((await recognize(w, await reports(w, inHand, { assertion: 'FEE', amount: '1', movementRef: fund.movement_ref }))).outcome,
                 'REFUSED');
    const there = await other.recon.call<{ outcome: string }>('recognize_execution', [await reports(other, elsewhere)]);
    assert.equal(there.outcome, 'UNKNOWN_IDENTITY_DEBIT');
    const refused = async (...payments: Accepted[]) => {
      for (const p of payments) {
        await rejectsWith(p === held ? dispatched(w, p) : send(w, p, p === named || p === doubted ? null : key), 'VR412', MOVED);
      }
      await assertGatewayWork(w.book);
    };
    await refused(held, inHand, elsewhere, doubted);
    assert.equal(await says(w, held), 'RESERVED, PENDING: INVESTIGATE by VOLUMERAIL');

    // Nobody reported the debit that this statement names, and the comparison freezes the book until two people have looked.
    const until = await dbTime();
    const shown: StatementLine = { movement_ref: `exec-${uid()}`, event_type: 'EXECUTED', direction: 'DEBIT', amount: '10',
                                   related_ref: named.provider_execution_id };
    assert.equal((await statement(w, [fund, shown], undefined, until)).state, 'BREAKS');
    await approveUnfreeze(f.checkerB, await proposeUnfreeze(w));
    await refused(held, inHand, elsewhere, named, doubted);

    assert.equal((await statement(w, [], until, await dbTime(), '90')).state, 'MATCHED');
    await refused(elsewhere, named);
    assert.equal(await says(w, held), 'RESERVED, NOT_APPLICABLE: AWAIT_DISPATCH by VOLUMERAIL');
    assert.deepEqual([(await dispatched(w, held)).state, (await send(w, inHand, key)).replayed], ['DISPATCH_COMMITTED', true]);
    assert.equal((await send(w, doubted)).exchange, 2);
    await assertBookIntegrity(w.book);
  });
});

describe('a payment keeps the integration it was written for', { concurrency: 6 }, () => {
  test('it goes out through no other: what has not left is cancelled and paid again, and what left waits for its '
     + 'evidence', async () => {
    const w = await merchantWorld({ payoutReview: { from: '900', newBeneficiaryFrom: '900' } });
    await prefund(w, '5000');
    const [held, reviewed, waiting, sent] = [
      await payout(w, { amount: '100' }), await payout(w, { amount: '900' }), await committed(w), await committed(w)];
    await send(w, sent);
    await w.gateway.call('record_dispatch_outcome', [sent.instruction_id, 'UNKNOWN']);
    assert.deepEqual([await says(w, held), await says(w, reviewed)],
                     ['RESERVED, NOT_APPLICABLE: AWAIT_DISPATCH by VOLUMERAIL', 'REVIEW, NOT_APPLICABLE: APPROVE by MERCHANT']);
    await answers(w, {}, { integration: OTHER });
    await rejectsWith(w.gateway.call('commit_dispatch', [held.instruction_id]), 'VR412', REPLACED);
    for (const p of [waiting, sent]) await rejectsWith(send(w, p, `send-${uid()}`), 'VR412', REPLACED);
    await assertGatewayWork(w.book);
    assert.deepEqual([await says(w, held), await says(w, reviewed), await says(w, waiting)],
                     ['RESERVED, NOT_APPLICABLE: CANCEL by MERCHANT', 'REVIEW, NOT_APPLICABLE: CANCEL by MERCHANT',
                      'DISPATCH_COMMITTED, PENDING: AWAIT_RESULT by VOLUMERAIL']);
    await w.api.call('cancel_order', [held.order_id]);
    assert.equal(await says(w, held), 'CANCELLED, NOT_APPLICABLE: NEW_PAYMENT by MERCHANT');
    const next = await committed(w, '100');
    assert.deepEqual(await writtenFor(next), { integration: OTHER, version: 2, status: 'IN_FORCE' });
    assert.equal((await send(w, next)).payload.integration, OTHER);

    assert.equal((await executed(w, sent.provider_execution_id, '10')).outcome, 'EXECUTED');
    // In force again, its payments go out again.
    await answers(w, {});
    assert.equal((await send(w, waiting)).payload.integration, INTEGRATION);
    assert.equal(await says(w, reviewed), 'REVIEW, NOT_APPLICABLE: APPROVE by MERCHANT');
    await assertBookIntegrity(w.book);
  });

  test('what was sent follows what is known of its own integration today, and to learn it puts nothing in force', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    await answers(w, { REJECTION_IS_FINAL: 'NO', EXECUTION_IS_FINAL: 'UNKNOWN' });
    const [a, b] = [await committed(w), await committed(w)];
    await answers(w, {}, { integration: OTHER });
    const [c, d] = [await committed(w), await committed(w)];
    await rejectsWith(notExecuted(w, a.provider_execution_id), 'VR412', NOT_FINAL);
    await rejectsWith(executed(w, b.provider_execution_id, '10'), 'VR412', NOT_DONE);
    assert.equal((await notExecuted(w, c.provider_execution_id)).outcome, 'NOT_EXECUTED');

    const learned = await answers(w, {}, { inForce: false });
    assert.deepEqual([learned.integration, learned.version, learned.status], [INTEGRATION, 4, 'RECORDED']);
    assert.equal((await writtenFor(await payout(w, { amount: '1' }))).integration, OTHER);
    assert.equal((await notExecuted(w, a.provider_execution_id)).outcome, 'NOT_EXECUTED');
    assert.equal((await executed(w, b.provider_execution_id, '10')).outcome, 'EXECUTED');

    // Retired, it keeps its answers for what was sent, and they can still be learned.
    await answers(w, { REJECTION_IS_FINAL: 'NO' }, { integration: OTHER });
    const gone = await retire(w);
    assert.deepEqual([gone.integration, gone.version, gone.status, gone.changed, (await retire(w)).changed],
                     [OTHER, 6, 'RETIRED', true, false]);
    await rejectsWith(payout(w, { amount: '1' }), 'VR423', NONE);
    await prefund(w, '5');
    await rejectsWith(notExecuted(w, d.provider_execution_id), 'VR412', NOT_FINAL);
    await answers(w, {}, { integration: OTHER, inForce: false });
    assert.equal((await notExecuted(w, d.provider_execution_id)).outcome, 'NOT_EXECUTED');
    await rejectsWith(payout(w, { amount: '1' }), 'VR423', NONE);
    await assertBookIntegrity(w.book);
  });

  test('a record holds for one processor and one currency', async () => {
    const [w, other] = [await merchantWorld(), await merchantWorld()];
    const soles = await anotherAccount(w, { asset: 'FIAT:PEN' });
    for (const x of [w, other, soles]) await prefund(x, '100');
    await retire(w);
    await rejectsWith(payout(w, { amount: '1' }), 'VR423', NONE);
    for (const x of [other, soles]) await payout(x, { amount: '1', beneficiary: await beneficiary(x) });
  });
});

describe('provisioning records what is known', { concurrency: 6 }, () => {
  test('only what can be true is recorded, the same again changes nothing, and what is in force is not only recorded', async () => {
    const w = await merchantWorld();
    const prov = await provisioner();
    const yes = Object.fromEntries(GUARANTEES.map((g) => [g, 'YES']));
    const good = { p_fund_holder_party_id: w.processorParty, p_asset_id: w.asset, p_integration: INTEGRATION, p_in_force: true,
                   p_guarantees: yes, p_resend_seconds: 60, p_evidence_ref: 'certification-7' };
    const record = (o: Record<string, unknown> = {}) => prov.call<IntegrationVersion>('prov_record_integration', { ...good, ...o });
    const first = await record();
    assert.deepEqual([first.version, first.changed], [2, true]);
    assert.deepEqual(await record(), { ...first, changed: false });
    const name = /adapter\/interface\/pack in lower case/;
    const misspelt = ['fake', 'a/b', 'a/b/c/d', 'a//c', 'Fake/v1/pack', 'a/b/c ', '-a/b/c', `${'x'.repeat(41)}/b/c`];
    for (const p_integration of [null, ...misspelt]) {
      await rejectsWith(record({ p_integration }), 'VR422', name);
    }
    for (const o of [{ p_in_force: null }, { p_resend_seconds: 0 }, { p_resend_seconds: 31536001 }, { p_evidence_ref: null },
                     { p_evidence_ref: 'no' }]) await rejectsWith(record(o), 'VR422', name);
    for (const p_guarantees of [null, '"YES"', '["YES"]', { ...yes, SAME_REQUEST_ONCE: 'yes' }, { ...yes, FEE_IS_BOUNDED: true },
                                { ...yes, FEE_IS_BOUNDED: null }, { ...yes, ALLOW_UNSAFE_RETRY: 'YES' }]) {
      await rejectsWith(record({ p_guarantees }), 'VR422', /answer the guarantees by their names/);
    }
    for (const o of [{ p_resend_seconds: null }, { p_guarantees: { ...yes, SAME_REQUEST_ONCE: 'NO' } }]) {
      await rejectsWith(record(o), 'VR422', /SAME_REQUEST_ONCE is YES for a number of seconds/);
    }
    await rejectsWith(record({ p_asset_id: 'FIAT:XXX' }), 'VR422', /unknown asset/);
    for (const party of [w.merchantParty, uuid(), null]) {
      await rejectsWith(record({ p_fund_holder_party_id: party }), 'VR422', /a processor, a bank or a mobile network operator/);
    }
    await rejectsWith(record({ p_in_force: false }), 'VR412', /is in force: record it as in force, or retire it first/);
    assert.equal((await record({ p_evidence_ref: 'certification-8' })).version, 3);
    // Replaced and put in force again, it is a new version with the same answers.
    assert.deepEqual([(await record({ p_integration: OTHER })).version,
                      (await record({ p_evidence_ref: 'certification-8' })).version], [4, 5]);
    assert.deepEqual((await record({ p_integration: OTHER, p_in_force: false })).status, 'RECORDED');
    assert.equal((await record({ p_integration: OTHER, p_in_force: false })).changed, false);
    assert.equal((await record({ p_evidence_ref: 'certification-8' })).changed, false);

    const end = (party: string, asset: string, reason: string | null) =>
      prov.call('prov_retire_integration', [party, asset, reason]);
    for (const reason of [null, 'no']) await rejectsWith(end(w.processorParty, w.asset, reason), 'VR422', /reason must be 3-500/);
    await rejectsWith(end(w.processorParty, 'FIAT:PEN', 'never had one'), 'VR422', /was ever in force/);
    await rejectsWith(end(w.merchantParty, w.asset, 'not a processor'), 'VR422', /a processor, a bank/);
  });

  test('every tenant with an account at that processor in that currency hears of a change, without the evidence, and nobody '
     + 'else', async () => {
    const w = await merchantWorld();
    const prov = await provisioner();
    const party = await prov.call<string>('prov_create_party', ['MERCHANT', `Neighbour ${uid()}`, null]);
    const neighbour = await prov.call<string>('prov_create_tenant', ['MERCHANT', `neighbour-${uid()}`, party]);
    const apart = await merchantWorld();
    await prov.call('prov_create_perimeter',
      [neighbour, w.processorParty, `wallet-${uid()}`, w.asset, 'ENFORCEABLE_CLAIM', 'funds-answer-9']);
    const heard = async (tenant: string) => (await admin.query<{ event_type: string; payload: object }>(
      `SELECT event_type, payload FROM vr.outbox WHERE tenant_id = $1 AND event_type LIKE 'integration.%' ORDER BY outbox_id`,
      [tenant])).rows;
    const [learned, gone] = [await answers(w, { FEE_IS_BOUNDED: 'NO' }), await retire(w)];
    const facts = ({ changed, integration_version_id, ...v }: IntegrationVersion) => v;
    const told = [{ event_type: 'integration.recorded', payload: facts(learned) },
                  { event_type: 'integration.retired', payload: facts(gone) }];
    assert.deepEqual(Object.keys(facts(gone)).sort(),
                     ['asset_id', 'fund_holder_party_id', 'guarantees', 'integration', 'resend_seconds', 'status', 'version']);
    assert.deepEqual([(await heard(w.tenant)).slice(-2), await heard(neighbour), await heard(apart.tenant)], [told, told, []]);
    // An account in another currency has a record of its own.
    const soles = await anotherAccount(w, { asset: 'FIAT:PEN' });
    const before = (await heard(neighbour)).length;
    await answers(soles, {});
    assert.equal((await heard(neighbour)).length, before);
  });

  test('a change waits for what is on its way out, and everything after it sees the change', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const ben = await beneficiary(w);
    const prov = await bindProvisioner();
    const slow = await stopsAtCommit('api', w.tenant);
    const accepting = slow.k.call<Accepted>('accept_payout', [`idem-${uid()}`, `ref-${uid()}`, w.book, '100', '0', ben, 900]);
    await slow.atCommit;
    let done = false;
    const retiring = retire(w, prov).finally(() => { done = true; });
    await waitsForLock(prov);
    assert.equal(done, false);
    slow.release();
    const accepted = await accepting;
    await retiring;
    await rejectsWith(w.gateway.call('commit_dispatch', [accepted.instruction_id]), 'VR423', NONE);

    // The other way round, a payout waits for a change that is not committed, and is written for the new integration.
    const changing = await stopsAtCommit('provisioning', null);
    const put = integrate(changing.k, w.processorParty, w.asset, { integration: OTHER });
    await changing.atCommit;
    const paying = payout(w, { amount: '1', beneficiary: ben });
    await waitsForLock(w.api);
    changing.release();
    await put;
    assert.equal((await writtenFor(await paying)).integration, OTHER);
  });
});

describe('what a restore knows of an integration', () => {
  test('the receipt names it, the digest proves it, and nothing is rebuilt for an integration that nobody recorded '
     + 'again', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const [kept, silent, wrong] = [
      await payout(w, { amount: '10' }), await payout(w, { amount: '20' }), await payout(w, { amount: '30' })];
    const name = await copyDatabase('vr_integrated');
    const db = adminFor(name);
    try {
      // After the backup the primary sends what waited, and one more payment through another integration.
      for (const p of [kept, silent, wrong]) await dispatch(w, p.instruction_id, 'UNKNOWN');
      await answers(w, {}, { integration: OTHER });
      const lost = await payout(w, { amount: '40' });
      await dispatch(w, lost.instruction_id, 'UNKNOWN');

      const v = await worldIn(w, name);
      const f = await financeFor(w.tenant, name);
      const prov = await provisioner(name);
      const { recovery_id } = await prov.call<{ recovery_id: string }>(
        'prov_begin_recovery', ['primary lost; restored from the last backup']);
      const receipt = async (p: Accepted, o: object = {}) => ({ ...await dispatchReceipt(admin, p.instruction_id), ...o });
      const present = async (p: Accepted, o: object = {}) =>
        v.recon.call<{ outcome: string; receipt_id: string; replayed: boolean }>('reconstruct_dispatch', await receipt(p, o));
      const named = await receipt(kept);
      assert.equal(named.p_integration, INTEGRATION);
      const again = () => v.recon.call<{ outcome: string; replayed: boolean }>('reconstruct_dispatch', named);
      assert.deepEqual([(await again()).outcome, (await again()).replayed], ['RECONSTRUCTED', true]);
      await rejectsWith(v.recon.call('reconstruct_dispatch', { ...named, p_integration: OTHER }), 'VR409', /different content/);
      await rejectsWith(present(lost, { p_receipt_ref: 'misspelt', p_integration: 'fake-processor/v2' }), 'VR422',
        /only as adapter\/interface\/pack/);
      // A receipt may leave it out, because the digest says it. One that names another contradicts the backup.
      assert.equal((await present(silent, { p_integration: null })).outcome, 'RECONSTRUCTED');
      const missing = await present(lost);
      const unnamed = await present(lost, { p_integration: null });
      assert.deepEqual([missing.outcome, unnamed.outcome], ['MISSING_IDENTITY', 'MISSING_IDENTITY']);
      assert.equal((await present(wrong, { p_integration: OTHER })).outcome, 'CONFLICT');
      await prov.call('prov_complete_recovery_inventory', [recovery_id, 5]);
      // Whoever resumes sees what the backup knows of the processor: not that another integration took over.
      const known = (await proposeResume(v)).exposure.books[0]!.integration;
      assert.deepEqual([known?.integration, known?.version, known?.status], [INTEGRATION, 1, 'IN_FORCE']);
      await resume(v, f);

      const facts = await orderFacts(admin, lost.order_id);
      await rejectsWith(proposeReconstruction(f.makerA, unnamed.receipt_id, facts), 'VR409',
        /do not give the payload digest that the receipt names/);
      const proposal = await proposeReconstruction(f.makerA, missing.receipt_id, facts);
      await rejectsWith(approveReconstruction(f.checkerB, proposal), 'VR412',
        /nothing is recorded of the integration fake-processor\/v2\/test-pack/);
      const recorded = await integrate(prov, w.processorParty, w.asset, {
        integration: OTHER, inForce: false, answers: { REJECTION_IS_FINAL: 'NO' } });
      await approveReconstruction(f.checkerB, proposal);
      assert.deepEqual(await writtenFor(lost, db), { integration: OTHER, version: recorded.version, status: 'RECORDED' });
      await rejectsWith(notExecuted(v, lost.provider_execution_id), 'VR412', NOT_FINAL);
      assert.equal((await notExecuted(v, kept.provider_execution_id)).outcome, 'NOT_EXECUTED');
      await assertBookIntegrity(w.book, db);
    } finally {
      await db.end();
      await dropDatabase(name);
    }
  });
});

// Not next to another test: TRUNCATE … CASCADE locks whole tables, one after the other, and a command that runs at the same time
// holds some of them, so each could wait for the other until the database ends one of the two.
describe('what is known is only ever added to', () => {
  test('its versions and the sends are only ever added to, and no other login records or reads what is known', async () => {
    const w = await merchantWorld();
    await prefund(w, '100');
    const p = await committed(w);
    await send(w, p);
    const stranger = await merchantWorld();
    for (const table of ['integration_version', 'send_exchange']) {
      const sql = [`DELETE FROM vr.${table}`, `TRUNCATE vr.${table} CASCADE`,
                   `UPDATE vr.${table} SET ${table === 'send_exchange' ? 'send_key' : 'evidence_ref'} = 'another-one'`];
      for (const s of sql) await rejectsWith(admin.query(s), 'VR500', /append-only/);
    }
    const f = await financeFor(w.tenant);
    for (const k of [w.api, w.gateway, w.evidence, w.recon, w.ops, f.makerA]) {
      await rejectsWith(k.pool.query('SELECT 1 FROM vr.integration_version'), '42501');
      for (const call of [`prov_retire_integration($1, $2, 'by the merchant')`,
                          `prov_record_integration($1, $2, 'a/b/c', true, '{}', NULL, 'by the merchant')`]) {
        await rejectsWith(k.pool.query(`SELECT vr_api.${call}`, [w.processorParty, w.asset]), '42501');
      }
    }
    const seen = async (k: Kernel) =>
      (await k.pool.query('SELECT 1 FROM vr.send_exchange WHERE instruction_id = $1', [p.instruction_id])).rowCount;
    assert.deepEqual([await seen(w.api), await seen(stranger.api)], [1, 0]);
  });
});
