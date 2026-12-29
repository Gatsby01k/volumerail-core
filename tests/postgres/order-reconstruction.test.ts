// Reconstruction of an order that the backup lacks (0035). Its dispatch receipt names its ids, its amount and the digest
// of what was sent. The rest is in the merchant's records: one person in finance proposes it, the kernel takes only facts
// that give that digest, and a second person approves.
//   - The order comes back as the lost primary recorded it, and its evidence finds it.
//   - A debit that comes before its order waits for it, keeps the perimeter frozen and is counted once.
//   - What the order rested on must be in the ledger again. Nothing that would refuse a new payment is asked.
//   - Two people unfreeze the perimeter once the ledger holds what each receipt names and each debit that waited.
//
// Receipts are controlled test inputs that stand in for the independent store, as in recovery.test.ts.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type pg from 'pg';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  adminFor, anotherAccount, approveReconstruction, approveResume, approveUnfreeze, askAll, assertBookIntegrity, behindTheTriggers, beneficiary, collect,
  compareStatement, copyDatabase, debitStatement, dispatch, dispatchReceipt, dropDatabase, executed, exportStatement, fee, financeFor, integrate,
  limitsOf, lowerLimits, merchantWorld, nonZero, notExecuted, observe, openEvidence, orderFacts, orderState, orderStates, payout, person, prefund,
  proposeReconstruction, proposeResume, proposeReturn, proposeUnfreeze, provisioner, recognize, rejectsWith, reportReturn, row, scalar, settle, sha,
  sleep, stopsAtCommit, uid, uuid, waitsForLock, worldIn, type CorrectedDebit, type DebitProposal, type DispatchReceipt, type Exported, type FinancePair,
  type MerchantWorld, type OrderFacts, type Proposed, type ReconstructionProposal, type StatementLine,
} from './harness.ts';

interface Presented { outcome: string; receipt_id: string; book_frozen: boolean; replayed: boolean }
interface Recovery { recovery_id: string; recovery_epoch: number }
interface Sent { order_id: string; instruction_id: string; provider_execution_id: string }

const present = (w: MerchantWorld, r: DispatchReceipt) => w.recon.call<Presented>('reconstruct_dispatch', r);
const beginRecovery = (k: Kernel) => k.call<Recovery>('prov_begin_recovery', ['primary lost; restored from the last backup']);
const completeInventory = (k: Kernel, r: Recovery, listed: number) =>
  k.call<{ outcomes: Record<string, number> }>('prov_complete_recovery_inventory', [r.recovery_id, listed]);
const refund = (w: MerchantWorld, collectionId: string, amount: string, feeCap = '0') =>
  w.api.call<Sent>('accept_refund', [`idem-${uid()}`, `refund-${uid()}`, collectionId, amount, feeCap]);
const restriction = (db: pg.Pool, book: string) =>
  row('SELECT restriction_state AS state, restriction_reason AS reason FROM vr.book WHERE book_id = $1', [book], db);
const refunded = (db: pg.Pool, movementRef: string) =>
  scalar('SELECT refund_allocated::text FROM vr.collection WHERE movement_ref = $1', [movementRef], db);
const orders = (db: pg.Pool, book: string) =>
  scalar<number>('SELECT count(*)::int FROM vr.payment_order WHERE book_id = $1', [book], db);

/** An order as the ledger records it, with its beneficiary, reservation, instruction and journals. What a copy of it
 *  cannot share is left out: the ids that name no one outside, the hash of the merchant's request, and the times. */
const recorded = (db: pg.Pool, orderId: string) => row(
  `SELECT to_jsonb(o) - '{beneficiary_version_id,request_hash,created_at,updated_at}'::text[] AS "order",
          (SELECT b.method || ' ' || b.destination_digest FROM vr.beneficiary_version b
            WHERE b.beneficiary_version_id = o.beneficiary_version_id) AS beneficiary,
          to_jsonb(r) - '{reservation_id,expires_at,reserve_journal_id,principal_journal_id,fee_journal_id,created_at,
                          updated_at}'::text[] AS reservation,
          to_jsonb(i) - '{reservation_id,merchant_role_id,fund_holder_role_id,dispatch_committed_at,dispatch_journal_id,
                          terminal_at,created_at,updated_at}'::text[] AS instruction,
          (SELECT array_agg(j.journal_kind || ' ' || j.recognition_key || ' ' || j.payload_hash ORDER BY j.db_seq)
             FROM vr.journal j WHERE j.order_id = o.order_id) AS journals
     FROM vr.payment_order o JOIN vr.reservation r USING (order_id) JOIN vr.execution_instruction i USING (order_id)
    WHERE o.order_id = $1`, [orderId], db);

/** A restored database with an open recovery: one merchant, 10,000 in its book, and its people in finance. */
interface Restored {
  database: string; db: pg.Pool; w: MerchantWorld; f: FinancePair; prov: Kernel; epoch: string; recovery: Recovery;
}
async function restored(before?: (w: MerchantWorld, database: string) => Promise<unknown>): Promise<Restored> {
  const database = await copyDatabase('vr_restored');
  const db = adminFor(database);
  const w = await merchantWorld({ database });
  const f = await financeFor(w.tenant, database);
  await prefund(w, '10000');
  await before?.(w, database);
  const prov = await provisioner(database);
  const epoch = await scalar('SELECT current_epoch::text FROM vr.authority_epoch', [], db);
  return { database, db, w, f, prov, epoch, recovery: await beginRecovery(prov) };
}

/** An order that the lost primary sent after the backup: its receipt, and the merchant's own record of it. */
interface Lost { receipt: DispatchReceipt; facts: OrderFacts }
async function lostOrder(r: Restored, o: {
  amount: string; feeCap?: string; refundOf?: { movementRef: string; payerRef: string }; merchantRef?: string;
  providerExecutionId?: string; integration?: string;
}): Promise<Lost> {
  const facts: OrderFacts = {
    p_direction: o.refundOf ? 'REFUND' : 'PAYOUT', p_merchant_ref: o.merchantRef ?? `ref-${uid()}`,
    p_fee_cap: o.feeCap ?? '0', p_method: o.refundOf ? null : 'MTN_MOMO_GH',
    p_beneficiary_digest: o.refundOf ? null : sha(`dest-${uid()}`), p_original_movement_ref: o.refundOf?.movementRef ?? null,
  };
  const ids = { instruction_id: uuid(), provider_execution_id: o.providerExecutionId ?? uuid() };
  const digest = await scalar('SELECT vr.digest($1::jsonb)', [JSON.stringify({
    ...ids, perimeter_id: r.w.perimeter, direction: facts.p_direction, amount: o.amount, fee_cap: facts.p_fee_cap,
    asset_id: r.w.asset, beneficiary_digest: o.refundOf?.payerRef ?? facts.p_beneficiary_digest,
    method: facts.p_method ?? 'ORIGINAL_SOURCE', authorization_epoch: Number(r.epoch),
    original_movement_ref: facts.p_original_movement_ref, ...(o.integration ? { integration: o.integration } : {}),
  })], r.db);
  return {
    facts,
    receipt: {
      p_receipt_ref: `receipt-${uid()}`, p_perimeter_id: r.w.perimeter, p_order_id: uuid(),
      p_instruction_id: ids.instruction_id, p_provider_execution_id: ids.provider_execution_id, p_amount: o.amount,
      p_payload_digest: digest, p_authorization_epoch: r.epoch, ...(o.integration ? { p_integration: o.integration } : {}),
    },
  };
}

/** Presents the receipt of an order that the ledger lacks; returns the receipt's id. */
async function missing(r: Restored, lost: Lost): Promise<string> {
  const found = await present(r.w, lost.receipt);
  assert.deepEqual([found.outcome, found.book_frozen], ['MISSING_IDENTITY', true]);
  return found.receipt_id;
}

describe('reconstruction of an order the backup lacks', () => {
  test('payouts and a refund accepted after the backup come back by two people as the lost primary recorded them, and '
     + 'their evidence finds them', async () => {
    // --- The primary ------------------------------------------------------------------------------------------------
    const primary = await copyDatabase('vr_primary');
    const w = await merchantWorld({ database: primary });
    await prefund(w, '10000');
    const paid = await collect(w, '1000');
    const known = await beneficiary(w);
    const backup = await copyDatabase('vr_backup', primary);
    // After the backup the merchant sends a payout to a new beneficiary, one to a known beneficiary, and a refund.
    const sent: Sent[] = [
      await payout(w, { amount: '1500', feeCap: '20' }),
      await payout(w, { amount: '300', feeCap: '3', beneficiary: known }),
      await refund(w, paid.collectionId, '400', '5'),
    ];
    const lost = [];
    for (const o of sent) {
      const receipt = await dispatchReceipt(adminFor(primary), o.instruction_id);
      await dispatch(w, o.instruction_id, 'UNKNOWN');
      lost.push({ ...o, receipt, facts: await orderFacts(adminFor(primary), o.order_id),
                  asSent: await recorded(adminFor(primary), o.order_id) });
    }
    /** The provider's evidence: the first payout was executed for a fee, the second never, and the refund without a fee. */
    const results = async (m: MerchantWorld) => {
      const [first, second, third] = sent.map((o) => o.provider_execution_id) as [string, string, string];
      return [await executed(m, first, '1500'), await fee(m, first, '12'), await notExecuted(m, second),
              await fee(m, second, '0'), await executed(m, third, '400'), await fee(m, third, '0')].map((x) => x.outcome);
    };
    const outcomes = ['EXECUTED', 'FEE_RESOLVED', 'NOT_EXECUTED', 'FEE_RESOLVED', 'EXECUTED', 'FEE_RESOLVED'];
    assert.deepEqual(await results(w), outcomes);
    const ledger = async (db: pg.Pool) => ({
      orders: await Promise.all(sent.map((o) => recorded(db, o.order_id))), balances: await nonZero(w.book, db),
      refunded: await refunded(db, paid.movementRef),
    });
    const atTheLoss = await ledger(adminFor(primary));
    await dropDatabase(primary);

    // --- Restore: each receipt names an order that nobody here knows ----------------------------------------------------
    const db = adminFor(backup);
    const r = await worldIn(w, backup);
    const f = await financeFor(w.tenant, backup);
    const prov = await provisioner(backup);
    const recovery = await beginRecovery(prov);
    for (const o of lost) {
      const found = await present(r, o.receipt);
      assert.deepEqual([found.outcome, found.book_frozen], ['MISSING_IDENTITY', true]);
      assert.deepEqual(await restriction(db, w.book), { state: 'FROZEN', reason: 'RECOVERY_MISSING_IDENTITY' });
      const proposal = await proposeReconstruction(f.makerA, found.receipt_id, o.facts);
      assert.deepEqual([proposal.order_id, proposal.amount, proposal.fee_cap],
        [o.order_id, o.receipt.p_amount, o.facts.p_fee_cap]);
      assert.equal(await scalar('SELECT count(*)::int FROM vr.payment_order WHERE order_id = $1', [o.order_id], db), 0,
        'one person brings nothing back');
      const back = await approveReconstruction(f.checkerB, proposal);
      assert.deepEqual([back.order_id, back.instruction_id, back.state], [o.order_id, o.instruction_id, 'UNKNOWN'],
        'under its original ids');
      assert.deepEqual(await recorded(db, o.order_id), o.asSent);
      assert.deepEqual((await db.query(
        `SELECT event_type, payload ->> 'reconstructed_from' AS receipt, payload ->> 'recovery_id' AS recovery,
                payload ->> 'proposal_id' AS proposal FROM vr.outbox WHERE aggregate_id = $1`, [o.order_id])).rows,
        [{ event_type: 'order.unknown', receipt: o.receipt.p_receipt_ref, recovery: recovery.recovery_id,
           proposal: proposal.proposal_id }]);
      assert.equal(await scalar('SELECT result_journal_id FROM vr.approval_consumption WHERE proposal_id = $1',
                                [proposal.proposal_id], db), back.dispatch_journal_id);
    }
    // The beneficiary that the backup lacks is recorded, and the known one is not recorded twice.
    for (const o of lost.slice(0, 2)) {
      assert.equal(await scalar('SELECT count(*)::int FROM vr.beneficiary_version WHERE tenant_id = $1 AND destination_digest = $2',
                                [w.tenant, o.facts.p_beneficiary_digest], db), 1);
    }
    // They left already: none of them is sent again or expires.
    assert.deepEqual((await completeInventory(prov, recovery, 3)).outcomes, { MISSING_IDENTITY: 3 });
    await approveResume(f.checkerB, await proposeResume(r));
    for (const o of sent) {
      const { state, replayed } = await r.gateway.call('commit_dispatch', [o.instruction_id]);
      assert.deepEqual([state, replayed], ['UNKNOWN', true], 'the dispatch is the recorded one');
      await rejectsWith(r.gateway.call('authorize_send', [o.instruction_id]), 'VR412', /not UNKNOWN/);
      await rejectsWith(r.gateway.call('expire_hold', [o.instruction_id]), 'VR412');
    }
    // The roles they were accepted under are the lost primary's: they name none.
    assert.equal(await scalar(`SELECT count(*)::int FROM vr.execution_instruction WHERE instruction_id = ANY($1::uuid[])
                                  AND merchant_role_id IS NULL AND fund_holder_role_id IS NULL`,
                              [sent.map((o) => o.instruction_id)], db), 3);

    // --- The same evidence gives the same ledger ------------------------------------------------------------------------
    assert.deepEqual(await results(r), outcomes);
    assert.deepEqual(await ledger(db), atTheLoss);
    await assertBookIntegrity(w.book, db);
    await approveUnfreeze(f.checkerB, await proposeUnfreeze(r));
    assert.deepEqual(await restriction(db, w.book), { state: 'OPEN', reason: null });
    // The merchant that repeats its request does not pay twice.
    await rejectsWith(payout(r, { amount: '1500', feeCap: '20', merchantRef: lost[0]!.facts.p_merchant_ref }), 'VR409',
      /merchant reference is already used by another order/);
    await payout(r, { amount: '100' });
  });

  test('only facts that give the receipt\'s digest are taken, only from finance, and only for the receipt of a payment '
     + 'that the ledger lacks', async () => {
    let held!: Sent;
    let [first, second] = [{ movementRef: '', payerRef: '' }, { movementRef: '', payerRef: '' }];
    const r = await restored(async (w) => {
      held = await payout(w, { amount: '200' });
      [first, second] = [await collect(w, '1000'), await collect(w, '1000')];
    });
    const { db, w, f } = r;
    const payoutLost = await lostOrder(r, { amount: '1500', feeCap: '20' });
    const refundLost = await lostOrder(r, { amount: '400', feeCap: '5', refundOf: first });
    const [p, q] = [await missing(r, payoutLost), await missing(r, refundLost)];
    const propose = (receipt: string | null, facts: object, k = f.makerA) =>
      proposeReconstruction(k, receipt as string, facts as OrderFacts);
    const asRefund = { p_direction: 'REFUND', p_method: null, p_beneficiary_digest: null };

    // --- Each fact that was sent is checked against the digest --------------------------------------------------------
    for (const change of [
      { p_fee_cap: '21' }, { p_fee_cap: '0' }, { p_method: 'TELECEL_CASH_GH' }, { p_beneficiary_digest: sha('another account') },
      { ...asRefund, p_original_movement_ref: first.movementRef },
    ]) {
      await rejectsWith(propose(p, { ...payoutLost.facts, ...change }), 'VR409', /do not give the payload digest/);
    }
    for (const change of [
      { p_fee_cap: '6' }, { p_original_movement_ref: second.movementRef },
      { p_direction: 'PAYOUT', p_method: 'ORIGINAL_SOURCE', p_beneficiary_digest: first.payerRef, p_original_movement_ref: null },
    ]) {
      await rejectsWith(propose(q, { ...refundLost.facts, ...change }), 'VR409', /do not give the payload digest/);
    }
    await rejectsWith(propose(q, { ...refundLost.facts, p_original_movement_ref: `collection-${uid()}` }), 'VR412',
      /original payment is not in the ledger; recognise it from its evidence first/);

    // --- Malformed ----------------------------------------------------------------------------------------------------
    for (const [change, refusal] of [
      [{ p_direction: null }, /a PAYOUT names/], [{ p_direction: 'TRANSFER' }, /a PAYOUT names/], [{ p_method: null }, /a PAYOUT names/],
      [{ p_beneficiary_digest: null }, /a PAYOUT names/], [{ p_original_movement_ref: first.movementRef }, /a PAYOUT names/],
      [{ p_direction: 'REFUND' }, /a PAYOUT names/], [asRefund, /a PAYOUT names/],
      [{ p_fee_cap: null }, /canonical string/], [{ p_fee_cap: '-1' }, /canonical string/], [{ p_fee_cap: '20.0' }, /canonical string/],
      [{ p_merchant_ref: null }, /a merchant reference of 1-128/], [{ p_merchant_ref: '' }, /a merchant reference of 1-128/],
      [{ p_merchant_ref: 'r'.repeat(129) }, /a merchant reference of 1-128/],
    ] as const) {
      await rejectsWith(propose(p, { ...payoutLost.facts, ...change }), 'VR422', refusal);
    }
    for (const [change, refusal] of [
      [{ p_ttl_seconds: 0 }, /between 1 second and 7 days/], [{ p_ttl_seconds: 604_801 }, /between 1 second and 7 days/],
      [{ p_ttl_seconds: null }, /between 1 second and 7 days/], [{ p_reason: 'no' }, /a reason of 3-500/],
      [{ p_evidence_ref: null }, /an evidence reference of 3-300/],
    ] as const) {
      const whole = {
        p_receipt_id: p, ...payoutLost.facts, p_reason: 'the backup lacks this order', p_evidence_ref: 'merchant-record',
        p_ttl_seconds: 600,
      };
      await rejectsWith(f.makerA.call('propose_order_reconstruction', { ...whole, ...change }), 'VR422', refusal);
    }

    // --- Whose receipt, and which --------------------------------------------------------------------------------------
    const other = await merchantWorld({ database: r.database });
    const theirs = await financeFor(other.tenant, r.database);
    for (const [receipt, k] of [[p, theirs.makerA], [uuid(), f.makerA], [null, f.makerA]] as const) {
      await rejectsWith(propose(receipt, payoutLost.facts, k), 'VR403', /receipt is not in the caller's scope/);
    }
    for (const k of [w.ops, w.api, w.gateway, w.evidence, w.recon]) {
      await rejectsWith(propose(p, payoutLost.facts, k), '42501');
    }
    // A payment that the backup holds comes back from its receipt alone, or contradicts it; a settlement is no payment.
    const known = await dispatchReceipt(db, held.instruction_id);
    const others = [
      await present(w, { ...known, p_receipt_ref: `receipt-${uid()}`, p_amount: '201' }),
      await present(w, known), await present(w, { ...known, p_receipt_ref: `receipt-${uid()}` }),
    ];
    assert.deepEqual(others.map((x) => x.outcome), ['CONFLICT', 'RECONSTRUCTED', 'ALREADY_RECORDED']);
    for (const o of others) {
      await rejectsWith(propose(o.receipt_id, payoutLost.facts), 'VR412', new RegExp(`this dispatch receipt was ${o.outcome}`));
    }
    const batch = await w.recon.call<Presented>('reconstruct_settlement', {
      p_receipt_ref: `receipt-${uid()}`, p_perimeter_id: w.perimeter, p_batch_id: uuid(), p_payload_digest: sha('a lost batch'),
      p_obligation_ids: [uuid()], p_amounts: ['1500'], p_authorization_epoch: r.epoch,
    });
    assert.equal(batch.outcome, 'MISSING_IDENTITY');
    await rejectsWith(propose(batch.receipt_id, payoutLost.facts), 'VR412', /this settlement receipt was MISSING_IDENTITY/);
    assert.equal(await scalar('SELECT count(*)::int FROM vr.approval_proposal WHERE tenant_id = $1', [w.tenant], db), 0,
      'a refusal records nothing');

    // --- What each reads ----------------------------------------------------------------------------------------------
    // The checker sees the order that it approves, also the one fact that the receipt's digest does not cover.
    const proposal = await propose(p, payoutLost.facts);
    const shown = async (k: Kernel) => (await k.pool.query(
      `SELECT action, order_direction, order_merchant_ref, amount::text, order_fee_cap::text, asset_id, order_method,
              order_beneficiary_digest, order_collection_id, recovery_receipt_id FROM vr.approval_proposal`)).rows;
    const order = {
      action: 'ORDER_RECONSTRUCTION', order_direction: 'PAYOUT', order_merchant_ref: payoutLost.facts.p_merchant_ref,
      amount: '1500', order_fee_cap: '20', asset_id: w.asset, order_method: 'MTN_MOMO_GH',
      order_beneficiary_digest: payoutLost.facts.p_beneficiary_digest, order_collection_id: null, recovery_receipt_id: p,
    };
    assert.deepEqual(await Promise.all([f.checkerB, w.ops, w.api, w.gateway, w.evidence, w.recon, theirs.checkerB].map(shown)),
      [[order], [order], [order], [order], [order], [order], []]);
    // Whoever writes a proposal, the table keeps a reconstruction whole, and the facts of an order out of any other one.
    const written = (change: object) => db.query(
      `INSERT INTO vr.approval_proposal
       SELECT (jsonb_populate_record(x, $2::jsonb)).* FROM vr.approval_proposal x WHERE x.proposal_id = $1`,
      [proposal.proposal_id, JSON.stringify({ proposal_id: uuid(), ...change })]);
    // Since 0036 a constraint of its own says that a reconstruction, and nothing else, names the receipt it answers.
    await rejectsWith(written({ recovery_receipt_id: null }), '23514',
      /violates check constraint "approval_proposal_receipt_named"/);
    for (const change of [
      { order_direction: null }, { order_merchant_ref: null }, { order_fee_cap: null },
      { order_method: null }, { order_beneficiary_digest: null }, { order_direction: 'REFUND' },
      { order_collection_id: await scalar('SELECT collection_id FROM vr.collection WHERE movement_ref = $1', [first.movementRef], db) },
      { action: 'PREFUND_CORRECTION' },
    ]) {
      await rejectsWith(written(change), '23514', /violates check constraint "approval_proposal_order"/);
    }
    for (const change of [{ amount: null }, { corrected_amount: 1 }, { destination_version: 1 }]) {
      await rejectsWith(written(change), '23514', /violates check constraint "approval_proposal_shape"/);
    }
  });

  test('one person proposes and another approves, once, exactly what was proposed, in time and under the authority it was '
     + 'proposed under', async () => {
    const r = await restored();
    const { db, w, f, prov } = r;
    const lost = await lostOrder(r, { amount: '1500', feeCap: '20' });
    const receipt = await missing(r, lost);
    const propose = (ttlSeconds?: number, facts = lost.facts) => proposeReconstruction(f.makerA, receipt, facts, ttlSeconds);
    const short = await propose(1);
    const p = await propose();

    await rejectsWith(approveReconstruction(f.makerA, p), 'VR428', /different people/);
    await rejectsWith(approveReconstruction(f.makerA2, p), 'VR428', /different people/);
    await rejectsWith(approveReconstruction(f.checkerB, { ...p, payload_digest: sha('something else') }), 'VR409', /digest does not match/);
    await rejectsWith(f.checkerB.call('approve_order_reconstruction', [p.proposal_id, null]), 'VR409', /digest does not match/);
    const other = await merchantWorld({ database: r.database });
    const theirs = await financeFor(other.tenant, r.database);
    await rejectsWith(approveReconstruction(theirs.checkerB, p), 'VR403', /proposal is not in the caller's scope/);
    for (const k of [w.ops, w.api, w.gateway, w.evidence, w.recon]) {
      await rejectsWith(approveReconstruction(k, p), '42501');
    }
    // Neither command of the envelope approves the other's proposals.
    await rejectsWith(f.checkerB.call('approve_prefund_correction', [p.proposal_id, p.payload_digest]), 'VR412',
      /proposal is a ORDER_RECONSTRUCTION/);
    const destination = await f.makerA.call<typeof p>('propose_settlement_destination',
      [w.book, sha('bank account'), 'GH', 'bank-letter', 'the merchant\'s account', 600]);
    await rejectsWith(approveReconstruction(f.checkerB, destination), 'VR412',
      /proposal is a SETTLEMENT_DESTINATION, not an order reconstruction/);

    // A proposal that was edited in the store is not what was approved, whichever of its facts was changed.
    const stored = await row('SELECT * FROM vr.approval_proposal WHERE proposal_id = $1', [p.proposal_id], db);
    for (const [column, value] of Object.entries({
      order_merchant_ref: 'another-reference', order_fee_cap: 19, amount: 1499, order_method: 'TELECEL_CASH_GH',
      order_beneficiary_digest: sha('another account'), reason: 'another reason', evidence_ref: 'another-record',
      expires_at: '2100-01-01T00:00:00Z', maker_person_id: theirs.personA,
    })) {
      const edit = (to: unknown) => behindTheTriggers(`UPDATE vr.approval_proposal SET ${column} = $2 WHERE proposal_id = $1`,
                                                      [p.proposal_id, to], db);
      await edit(value);
      await rejectsWith(approveReconstruction(f.checkerB, p), 'VR409', /digest does not match the proposal/);
      await edit(stored[column]);
    }

    // Too late, withdrawn, rejected, or proposed before the authority changed.
    await sleep(1100);
    await rejectsWith(approveReconstruction(f.checkerB, short), 'VR410', /expired/);
    const [withdrawn, rejected, stale] = [await propose(), await propose(), await propose()];
    await f.makerA.call('withdraw_finance_proposal', [withdrawn.proposal_id, withdrawn.payload_digest, 'a wrong reference']);
    await f.checkerB.call('reject_proposal', [rejected.proposal_id, rejected.payload_digest, 'not in the merchant\'s records']);
    for (const q of [withdrawn, rejected]) {
      await rejectsWith(approveReconstruction(f.checkerB, q), 'VR409', /already consumed/);
    }
    await prov.call('prov_advance_epoch');
    for (const q of [stale, p]) {
      await rejectsWith(approveReconstruction(f.checkerB, q), 'VR423', /made under authority epoch .*; propose again/);
    }
    // The epoch is part of what the checker approves: written into the old proposal, the current one no longer digests.
    const rewrite = (to: string) => behindTheTriggers(
      'UPDATE vr.approval_proposal SET authorization_epoch = $2 WHERE proposal_id = $1', [p.proposal_id, to], db);
    await rewrite(await scalar('SELECT current_epoch::text FROM vr.authority_epoch', [], db));
    await rejectsWith(approveReconstruction(f.checkerB, p), 'VR409', /digest does not match the proposal/);
    await rewrite(String(stored.authorization_epoch));
    assert.deepEqual([await orders(db, w.book), await nonZero(w.book, db)], [0, { P100: 10000n, M200: 10000n }],
      'a refusal brings nothing back');

    // Two people approve two proposals of the same order at once: it comes back once.
    const [anew, twin] = [await propose(), await propose()];
    const second = await financeFor(w.tenant, r.database);
    const race = await settle([
      approveReconstruction(f.checkerB, anew), approveReconstruction(second.checkerB, anew), approveReconstruction(second.makerA, twin),
    ]);
    assert.equal(race.ok.length, 1);
    assert.ok(race.errors.every((e) => ['VR409', 'VR412'].includes(e.code!)), race.errors.map((e) => e.message).join('; '));
    for (const q of [anew, twin]) {
      const e = await approveReconstruction(f.checkerB, q).then(() => undefined, (x: Error & { code?: string }) => x);
      assert.ok(['VR409', 'VR412'].includes(e?.code ?? 'approved'), e?.message);
    }
    await rejectsWith(propose(), 'VR412', /already holds an order under this receipt's identities/);
    assert.deepEqual([await orders(db, w.book), await nonZero(w.book, db)],
      [1, { P100: 8480n, P120: 20n, P130: 1500n, M200: 8480n, M220: 20n, M230: 1500n }]);
    await assertBookIntegrity(w.book, db);
  });

  test('what the order rested on must be in the ledger again: a book that is short, or a refund whose original payment is '
     + 'missing, not released or used up, refuses it, and the same proposal is approved once the evidence is recognised',
  async () => {
    let held!: Sent;
    let paid = { movementRef: '', payerRef: '', collectionId: '' };
    const r = await restored(async (w) => {
      paid = await collect(w, '1000');
      held = await refund(w, paid.collectionId, '400');
    });
    const { db, w, f, prov } = r;
    // It happened: neither a role revoked since nor limits lowered since stop it, nor a review that a payout would need now.
    await prov.call('prov_revoke_party_role', [w.processorParty, 'FUND_HOLDER', w.asset, 'the licence was suspended']);
    const { limits } = await limitsOf(w.book, db);
    await lowerLimits(w.ops, w.book, {
      ...limits, payout_review_from: '1', new_beneficiary_review_from: '1', payout_velocity_amount: '0',
      payout_velocity_count: 0, beneficiary_velocity_amount: '0', beneficiary_velocity_count: 0,
    });
    /** The proposal is refused, and nothing changes; after `evidence` the same proposal is approved. */
    const onlyAfter = async (lost: Lost, code: string, refusal: RegExp, evidence: () => Promise<unknown>) => {
      const p = await proposeReconstruction(f.makerA, await missing(r, lost), lost.facts);
      const before = [await nonZero(w.book, db), await refunded(db, paid.movementRef)];
      await rejectsWith(approveReconstruction(f.checkerB, p), code, refusal);
      assert.deepEqual([await nonZero(w.book, db), await refunded(db, paid.movementRef)], before);
      await evidence();
      await approveReconstruction(f.checkerB, p);
      // It was sent: a cancellation records only that the merchant asked, and the order may still execute.
      const cancelled = await w.api.call<{ state: string }>('cancel_order', [lost.receipt.p_order_id]);
      assert.equal(cancelled.state, 'UNKNOWN');
      assert.deepEqual(await orderStates(db, lost.receipt.p_order_id),
        { order: 'UNKNOWN', instruction: 'UNKNOWN', principal: 'IN_FLIGHT' });
      assert.equal(await scalar('SELECT count(*)::int FROM vr.payout_review WHERE order_id = $1', [lost.receipt.p_order_id], db),
        0, 'it was sent: nobody reviews it');
      assert.deepEqual(await row(`SELECT merchant_role_id, fund_holder_role_id FROM vr.execution_instruction
                                   WHERE order_id = $1`, [lost.receipt.p_order_id], db),
        { merchant_role_id: null, fund_holder_role_id: null }, 'the roles in force now are not the ones it was sent under');
    };

    // --- A payout paid from a credit that came after the backup -----------------------------------------------------------
    // 10,600 are available: the prefund, and what is left of the collection beside the held refund.
    assert.deepEqual(await nonZero(w.book, db), { P100: 10600n, P120: 400n, M200: 10600n, M220: 400n });
    await onlyAfter(await lostOrder(r, { amount: '11000', feeCap: '20' }), 'VR402',
      /has 10600 available and the order had reserved 11020/, () => prefund(w, '420'));
    assert.deepEqual(await nonZero(w.book, db), { P120: 420n, P130: 11000n, M220: 420n, M230: 11000n });

    // --- A refund of a payment that came after the backup ------------------------------------------------------------------
    const late = { movementRef: `collection-${uid()}`, payerRef: sha(`payer-${uid()}`) };
    const lateRefund = await lostOrder(r, { amount: '500', refundOf: late });
    const lateReceipt = await missing(r, lateRefund);
    await rejectsWith(proposeReconstruction(f.makerA, lateReceipt, lateRefund.facts), 'VR412', /not in the ledger; recognise it/);
    const credit = await observe(w, { assertion: 'COLLECTION_CREDIT', amount: '500', ...late });
    await w.recon.call('recognize_collection', [credit]);
    const lateProposal = await proposeReconstruction(f.makerA, lateReceipt, lateRefund.facts);
    await prefund(w, '500'); // so that only the release is missing
    await rejectsWith(approveReconstruction(f.checkerB, lateProposal), 'VR412', /is not released in the ledger/);
    const release = await observe(w, { assertion: 'COLLECTION_RELEASE', amount: '500', relatedMovementRef: late.movementRef });
    await w.recon.call('release_collection', [release]);
    await approveReconstruction(f.checkerB, lateProposal);
    assert.equal(await refunded(db, late.movementRef), '500');

    // --- A refund that the primary accepted because an earlier one had failed ------------------------------------------------
    await present(w, await dispatchReceipt(db, held.instruction_id));
    await prefund(w, '700');
    assert.equal(await refunded(db, paid.movementRef), '400');
    await onlyAfter(await lostOrder(r, { amount: '700', refundOf: paid }), 'VR402',
      /exceeds the refundable remainder 600/, () => notExecuted(w, held.provider_execution_id));
    assert.equal(await refunded(db, paid.movementRef), '700');

    // --- An id or a reference that another order has ---------------------------------------------------------------------------
    // The digest covers neither the order's id nor the merchant's reference. Both are refused without saying whose they are.
    const other = await merchantWorld({ database: r.database });
    await prefund(w, '5000');
    const mine = await scalar('SELECT merchant_ref FROM vr.payment_order WHERE order_id = $1', [held.order_id], db);
    const taken = await lostOrder(r, { amount: '100', merchantRef: mine });
    await rejectsWith(approveReconstruction(f.checkerB,
      await proposeReconstruction(f.makerA, await missing(r, taken), taken.facts)), 'VR409', /merchant reference is already used/);
    const g = await financeFor(other.tenant, r.database);
    await prefund(other, '1000');
    const theirs = await lostOrder({ ...r, w: other }, { amount: '100' });
    const clash = { ...theirs, receipt: { ...theirs.receipt, p_order_id: held.order_id } };
    const clashing = await proposeReconstruction(g.makerA, await missing({ ...r, w: other }, clash), clash.facts);
    await rejectsWith(approveReconstruction(g.checkerB, clashing), 'VR409', /VR409 an id or the merchant reference of this order is already in use$/);
    assert.equal(await orders(db, other.book), 0);
    await assertBookIntegrity(w.book, db);
    await assertBookIntegrity(other.book, db);
  });

  test('a debit waits while its order may come back: it freezes the perimeter, is told once and posts nothing; then it is the '
     + 'order\'s, or an unexplained one if no receipt names it', async () => {
    const r = await restored();
    const { db, w, f, prov } = r;
    const untouched = { P100: 10000n, M200: 10000n };
    const debit = (assertion: 'EXECUTED' | 'FEE', amount: string, providerExecutionId: string) =>
      observe(w, { assertion, amount, providerExecutionId, movementRef: `${assertion.toLowerCase()}-${uid()}`, source: 'STATEMENT' });
    const recognise = async (observation: string, command: 'recognize_execution' | 'recognize_fee' = 'recognize_execution') => {
      const a = await w.recon.call<Record<string, unknown>>(command, [observation]);
      return [a.outcome, a.replayed];
    };
    const told = () => scalar<number>(
      `SELECT count(*)::int FROM vr.outbox WHERE event_type = 'incident.recovery_debit' AND tenant_id = $1`, [w.tenant], db);
    const waiting = async () => (await db.query(
      `SELECT observation_id, amount::text, journal_id FROM vr.financial_incident
        WHERE kind = 'RECOVERY_PENDING_DEBIT' AND book_id = $1 ORDER BY created_at`, [w.book])).rows;

    // --- The inventory is open, and no receipt has been presented yet ---------------------------------------------------------
    const lost = await lostOrder(r, { amount: '1500', feeCap: '20' });
    const [paidOut, charged] = [await debit('EXECUTED', '1500', lost.receipt.p_provider_execution_id),
                                await debit('FEE', '12', lost.receipt.p_provider_execution_id)];
    const unexplained = await debit('EXECUTED', '77', uuid());
    assert.deepEqual(await recognise(paidOut), ['PENDING_RECONSTRUCTION', false]);
    assert.deepEqual(await restriction(db, w.book), { state: 'FROZEN', reason: 'RECOVERY_PENDING_DEBIT' });
    assert.deepEqual(await recognise(charged, 'recognize_fee'), ['PENDING_RECONSTRUCTION', false]);
    assert.deepEqual(await recognise(unexplained), ['PENDING_RECONSTRUCTION', false]);
    assert.deepEqual(await recognise(paidOut), ['PENDING_RECONSTRUCTION', true]);
    assert.deepEqual(await recognise(charged, 'recognize_fee'), ['PENDING_RECONSTRUCTION', true]);
    const incidents = [[paidOut, '1500'], [charged, '12'], [unexplained, '77']]
      .map(([observation_id, amount]) => ({ observation_id, amount, journal_id: null }));
    assert.deepEqual([await waiting(), await told()], [incidents, 3]);
    assert.deepEqual(await nonZero(w.book, db), untouched, 'a waiting debit is not in the ledger');
    // Each of them stays open, and nobody can end it: it moved money.
    const again = await recognize(w, paidOut);
    assert.deepEqual([again.outcome, again.result!.outcome, again.refused], ['WAITS', 'PENDING_RECONSTRUCTION', undefined]);
    assert.deepEqual(await openEvidence(w, db),
      ['EXECUTED PENDING_RECONSTRUCTION', 'FEE PENDING_RECONSTRUCTION', 'EXECUTED PENDING_RECONSTRUCTION']);
    await rejectsWith(w.ops.call('close_observation', [paidOut, 'nobody knows it']), 'VR412', /waits for its payment to be reconstructed/);
    assert.equal(await scalar('SELECT count(*)::int FROM vr.external_movement WHERE perimeter_id = $1 AND direction = $2',
                              [w.perimeter, 'DEBIT'], db), 0);
    // Evidence that moves nothing has nothing to wait with.
    const free = await observe(w, { assertion: 'FEE', amount: '0', providerExecutionId: lost.receipt.p_provider_execution_id });
    await rejectsWith(w.recon.call('recognize_fee', [free]), 'VR412', /unknown execution identity/);
    await rejectsWith(notExecuted(w, lost.receipt.p_provider_execution_id), 'VR412', /unknown execution identity/);
    assert.deepEqual(await askAll(w), Array(5).fill('WAITS'), 'nothing is refused for good while the payment may come back');

    // --- The inventory is complete: a debit that no receipt names waits no longer ------------------------------------------------
    const receipt = await missing(r, lost);
    await completeInventory(prov, r.recovery, 1);
    await approveResume(f.checkerB, await proposeResume(w));
    assert.deepEqual(await recognise(paidOut), ['PENDING_RECONSTRUCTION', true], 'its receipt shows the order missing');
    assert.deepEqual(await recognise(charged, 'recognize_fee'), ['PENDING_RECONSTRUCTION', true]);
    assert.deepEqual(await recognise(unexplained), ['UNKNOWN_IDENTITY_DEBIT', false]);
    assert.deepEqual(await recognise(await debit('FEE', '3', uuid()), 'recognize_fee'), ['UNKNOWN_IDENTITY_FEE', false]);
    const exceptions = { P100: 9920n, M200: 10000n, X900: 80n };
    assert.deepEqual(await nonZero(w.book, db), exceptions);

    // --- Nobody unfreezes the perimeter before the order is back and its debits are in the ledger ----------------------------------
    await rejectsWith(proposeUnfreeze(w), 'VR423',
      new RegExp(`missing from the ledger \\(order ${lost.receipt.p_order_id} of receipt ${lost.receipt.p_receipt_ref}\\)`));
    await approveReconstruction(f.checkerB, await proposeReconstruction(f.makerA, receipt, lost.facts));
    await rejectsWith(proposeUnfreeze(w), 'VR423', /a debit that waited for its order is not in the ledger yet \(movement /);
    assert.deepEqual(await recognise(paidOut), ['EXECUTED', false]);
    await rejectsWith(proposeUnfreeze(w), 'VR423', /not in the ledger yet \(movement fee-/);
    assert.deepEqual(await recognise(charged, 'recognize_fee'), ['FEE_RESOLVED', false]);
    assert.deepEqual([await recognise(paidOut), await recognise(charged, 'recognize_fee')],
      [['ALREADY_RECORDED', true], ['ALREADY_RECORDED', true]]);
    assert.deepEqual(await nonZero(w.book, db), { P100: 8408n, M200: 8488n, X900: 80n }, 'each debit is counted once');
    assert.deepEqual((await openEvidence(w, db)).filter((x) => x.includes('PENDING')), [], 'nothing waits for a payment any more');
    await approveUnfreeze(f.checkerB, await proposeUnfreeze(w));
    assert.deepEqual([await waiting(), await told()], [incidents, 3], 'the incidents stay on record');
    await payout(w, { amount: '100' });
    await assertBookIntegrity(w.book, db);
  });

  test('the perimeter is unfrozen when the ledger holds exactly what each receipt names: a second receipt of the same '
     + 'order is answered with it, one that contradicts it is a conflict', async () => {
    const r = await restored();
    const { db, w, f, prov } = r;
    const lost = await lostOrder(r, { amount: '1500', feeCap: '20' });
    const receipt = await missing(r, lost);
    const twin = { ...lost.receipt, p_receipt_ref: `receipt-${uid()}` };
    const contrary = { ...lost.receipt, p_receipt_ref: `receipt-${uid()}`, p_amount: '1499' };
    const [twinId, contraryId] = [await missing(r, { ...lost, receipt: twin }), await missing(r, { ...lost, receipt: contrary })];
    await completeInventory(prov, r.recovery, 3);
    await approveResume(f.checkerB, await proposeResume(w));
    const named = new RegExp(`\\(${[lost.receipt, twin, contrary].map((x) => `order ${x.p_order_id} of receipt ${x.p_receipt_ref}`)
      .join(', ')}\\)`);
    await rejectsWith(proposeUnfreeze(w), 'VR423', named);

    await approveReconstruction(f.checkerB, await proposeReconstruction(f.makerA, receipt, lost.facts));
    for (const id of [receipt, twinId, contraryId]) {
      await rejectsWith(proposeReconstruction(f.makerA, id, lost.facts), 'VR412', /already holds an order/);
    }
    await rejectsWith(proposeUnfreeze(w), 'VR423', /gap in this funding perimeter \(RECOVERY_CONFLICT\)/);
    assert.deepEqual(await restriction(db, w.book), { state: 'FROZEN', reason: 'RECOVERY_MISSING_IDENTITY' });
    assert.deepEqual(await orderStates(db, lost.receipt.p_order_id), { order: 'UNKNOWN', instruction: 'UNKNOWN', principal: 'IN_FLIGHT' });
  });

  test('evidence and an approval at the same time cannot miss each other, nor can two books that take one reference', async () => {
    const r = await restored();
    const { database, db, w, f, prov } = r;
    const orderOf = (amount: string) => lostOrder(r, { amount, feeCap: '5' });
    const lost = [await orderOf('100'), await orderOf('200'), await orderOf('300'), await orderOf('400'), await orderOf('50'),
                  await orderOf('60')] as const;
    const proposals = [];
    for (const o of lost) proposals.push(await proposeReconstruction(f.makerA, await missing(r, o), o.facts));
    const [first, second, third, fourth, fifth, sixth] = proposals as [ReconstructionProposal, ReconstructionProposal,
      ReconstructionProposal, ReconstructionProposal, ReconstructionProposal, ReconstructionProposal];
    await completeInventory(prov, r.recovery, 6);
    await approveResume(f.checkerB, await proposeResume(w));

    // The approval is in flight when the evidence comes: the evidence waits for it, and finds the order.
    for (const [p, evidence, outcome] of [
      [first, () => executed(w, lost[0].receipt.p_provider_execution_id, '100'), 'EXECUTED'],
      [second, () => fee(w, lost[1].receipt.p_provider_execution_id, '5'), 'FEE_RESOLVED'],
    ] as const) {
      const slow = await stopsAtCommit('finance', w.tenant, await person('finance-c', database), database);
      try {
        const approving = approveReconstruction(slow.k, p);
        await Promise.race([slow.atCommit, approving]);
        const recognising = evidence();
        recognising.catch(() => undefined);
        await waitsForLock(w.recon);
        slow.release();
        await approving;
        assert.equal((await recognising).outcome, outcome);
      } finally {
        slow.release();
      }
    }

    // The evidence is in flight when the approval comes: it is recorded as waiting, and then finds the order.
    const debit = await observe(w, {
      assertion: 'EXECUTED', amount: '300', providerExecutionId: lost[2].receipt.p_provider_execution_id, movementRef: `exec-${uid()}`,
    });
    const recon = await stopsAtCommit('reconciliation', w.tenant, null, database);
    try {
      const recognising = recon.k.call('recognize_execution', [debit]);
      await Promise.race([recon.atCommit, recognising]);
      const approving = approveReconstruction(f.checkerB, third);
      approving.catch(() => undefined);
      await waitsForLock(f.checkerB);
      recon.release();
      assert.equal((await recognising).outcome, 'PENDING_RECONSTRUCTION');
      await approving;
    } finally {
      recon.release();
    }
    assert.equal((await w.recon.call('recognize_execution', [debit])).outcome, 'EXECUTED');

    // The merchant repeats the fourth order in another book, under the same reference, while the approval is made.
    const perimeter = await prov.call<string>('prov_create_perimeter',
      [w.tenant, w.processorParty, `wallet-${uid()}`, w.asset, 'ENFORCEABLE_CLAIM', `funds-answer-${uid()}`]);
    const book = await prov.call<string>('prov_create_servicing_book', [w.tenant, w.recordingEntity, perimeter]);
    await prefund({ ...w, perimeter }, '1000');
    const api = await stopsAtCommit('api', w.tenant, null, database);
    try {
      const repeating = payout({ ...w, book }, { amount: '400', merchantRef: lost[3].facts.p_merchant_ref, kernel: api.k });
      await Promise.race([api.atCommit, repeating]);
      const approving = approveReconstruction(f.checkerB, fourth);
      approving.catch(() => undefined);
      await waitsForLock(f.checkerB);
      api.release();
      await repeating;
      await rejectsWith(approving, 'VR409', /VR409 an id or the merchant reference of this order is already in use$/);
    } finally {
      api.release();
    }

    // An advance of the authority epoch waits for an approval in flight, and an approval for an advance in flight.
    const slow = await stopsAtCommit('finance', w.tenant, await person('finance-c', database), database);
    try {
      const approving = approveReconstruction(slow.k, fifth);
      await Promise.race([slow.atCommit, approving]);
      const advancing = prov.call('prov_advance_epoch');
      advancing.catch(() => undefined);
      await waitsForLock(prov);
      slow.release();
      await approving;
      await advancing;
    } finally {
      slow.release();
    }
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query('UPDATE vr.authority_epoch SET current_epoch = current_epoch + 1, changed_at = now()');
      const approving = approveReconstruction(f.checkerB, sixth);
      approving.catch(() => undefined);
      await waitsForLock(f.checkerB);
      await client.query('COMMIT');
      await rejectsWith(approving, 'VR423', /propose again/);
    } finally {
      client.release(true);
    }
    assert.deepEqual([await orders(db, w.book), await orders(db, book)], [4, 1], 'the sixth and the fourth are not back');
    await assertBookIntegrity(w.book, db);
    await assertBookIntegrity(book, db);
  });
});

/** What the processor says of a payment: a debit or a fee, and through which channel. */
type Said = { of: number; assertion: 'EXECUTED' | 'FEE'; amount: string; movementRef: string; source?: 'STATEMENT' };

describe('a debit that is heard before anybody knows that its payment is missing', () => {
  const movements = async (db: pg.Pool, book: string) => (await db.query<{ x: string }>(
    `SELECT m.movement_ref || ' ' || m.amount || ' ' || m.classification || ' ' || coalesce(i.order_id::text, 'of no payment') AS x
       FROM vr.external_movement m JOIN vr.journal j USING (journal_id) LEFT JOIN vr.execution_instruction i USING (instruction_id)
      WHERE j.book_id = $1 AND m.direction = 'DEBIT' ORDER BY m.movement_ref`, [book])).rows.map((r) => r.x);
  const kinds = async (db: pg.Pool, book: string, kind: string) => scalar<number>(
    'SELECT count(*)::int FROM vr.journal WHERE book_id = $1 AND journal_kind = $2', [book, kind], db);
  const tell = async (w: MerchantWorld, x: Pick<Said, 'amount' | 'movementRef' | 'source'> & { name: string; assertion?: Said['assertion'] }) => {
    const { name, assertion = 'EXECUTED', ...said } = x;
    const id = await observe(w, { ...said, assertion, providerExecutionId: name });
    return { id, answer: (await recognize(w, id)).result?.outcome };
  };
  /** Finance puts the payment back; what the approval says of the debits that it took back. */
  const putBack = async (r: Restored, lost: Lost, receipt: string) =>
    (await approveReconstruction(r.f.checkerB, await proposeReconstruction(r.f.makerA, receipt, lost.facts))).taken_back;

  test('a debit that was booked as an unexplained one before the recovery is taken back when its order comes back: the books end as if it had '
     + 'waited, whatever the processor had taken', async () => {
    const backup = await copyDatabase('vr_backup');
    const w = await merchantWorld({ database: backup });
    await prefund(w, '10000');
    const paid = await collect(w, '1000');
    const epoch = await scalar('SELECT current_epoch::text FROM vr.authority_epoch', [], adminFor(backup));
    const from = { w, db: adminFor(backup), epoch } as Restored;
    const lost = [
      await lostOrder(from, { amount: '1500', feeCap: '20' }), await lostOrder(from, { amount: '400', feeCap: '5', refundOf: paid }),
      await lostOrder(from, { amount: '300', feeCap: '3' }), await lostOrder(from, { amount: '200', feeCap: '2' }),
      await lostOrder(from, { amount: '100', feeCap: '1' }), await lostOrder(from, { amount: '50', feeCap: '4' }),
      await lostOrder(from, { amount: '70' }),
    ];
    const line = (n: string) => `${n}-${uid()}`;
    const [whole, twice, over] = [line('exec'), line('exec'), line('fee')];
    const said: Said[] = [
      { of: 0, assertion: 'EXECUTED', amount: '1500', movementRef: whole },                      // executed, and its fee,
      { of: 0, assertion: 'FEE', amount: '12', movementRef: line('fee') },
      { of: 0, assertion: 'EXECUTED', amount: '1500', movementRef: whole, source: 'STATEMENT' }, // told once more by the statement
      { of: 1, assertion: 'EXECUTED', amount: '400', movementRef: line('exec') },                // a refund, and no word of its fee
      { of: 2, assertion: 'FEE', amount: '3', movementRef: line('fee') },                        // only a fee
      { of: 3, assertion: 'EXECUTED', amount: '190', movementRef: line('exec') },                // another amount than was sent
      { of: 4, assertion: 'EXECUTED', amount: '100', movementRef: twice },                       // executed, and debited once more
      { of: 4, assertion: 'EXECUTED', amount: '100', movementRef: line('exec') },
      { of: 5, assertion: 'FEE', amount: '6', movementRef: over },                               // a fee above its cap, and another one
      { of: 5, assertion: 'FEE', amount: '1', movementRef: line('fee') },
    ];
    const names = lost.map((l) => l.receipt.p_provider_execution_id);
    // Two copies of the same books. In one the processor's word comes before anybody has noticed that they are old, in the other after that.
    const books = [];
    for (const early of [true, false]) {
      const database = await copyDatabase(early ? 'vr_early' : 'vr_late', backup);
      const db = adminFor(database);
      const mine = await worldIn(w, database);
      const prov = await provisioner(database);
      const hear = async () => { const x = []; for (const s of said) x.push((await tell(mine, { ...s, name: names[s.of]! })).answer); return x; };
      const heard = early ? await hear() : [];
      if (early) {
        assert.deepEqual([heard.filter((x) => x === 'UNKNOWN_IDENTITY_DEBIT').length, heard.filter((x) => x === 'UNKNOWN_IDENTITY_FEE').length, heard[2]],
          [5, 4, 'ALREADY_RECORDED']);
        assert.deepEqual(await nonZero(w.book, db), { P100: 8688n, M200: 11000n, X900: 2312n }, 'money that left, and nobody here knows why');
      }
      const r: Restored = { database, db, w: mine, prov, epoch, f: await financeFor(w.tenant, database), recovery: await beginRecovery(prov) };
      if (!early) assert.deepEqual(await hear(), said.map(() => 'PENDING_RECONSTRUCTION'));
      const receipts = [];
      for (const l of lost) receipts.push(await missing(r, l));
      await completeInventory(prov, r.recovery, lost.length);
      await approveResume(r.f.checkerB, await proposeResume(mine));
      await rejectsWith(proposeUnfreeze(mine), 'VR423', /two people in finance reconstruct the order/);
      for (const [n, l] of lost.entries()) {
        const mineOnly = [...new Map(said.filter((s) => s.of === n).map((s) => [s.movementRef, s.amount]))];
        const back = await putBack(r, l, receipts[n]!);
        assert.deepEqual(back.map((x) => [x.movement_ref, x.amount]), early ? mineOnly : [], 'the approval says what it takes back');
        for (const x of back) assert.equal(await scalar('SELECT journal_kind FROM vr.journal WHERE journal_id = $1', [x.reversal_journal_id], db), 'X04');
      }
      // Nothing is counted twice, and nobody lifts the stop before the books hold each of them again.
      assert.deepEqual([await nonZero(w.book, db), await movements(db, w.book)],
        [{ P100: 8345n, P120: 35n, P130: 2620n, M200: 8345n, M220: 35n, M230: 2620n }, []]);
      assert.deepEqual([(await openEvidence(mine, db)).length, await kinds(db, w.book, 'X04')], [said.length, early ? 9 : 0]);
      await rejectsWith(proposeUnfreeze(mine), 'VR423', /a debit that waited for its order is not in the ledger yet \(movement /);
      assert.deepEqual(await askAll(mine), said.map(() => 'ACTED'));
      assert.deepEqual(await openEvidence(mine, db), []);
      const merchant = [];
      const untimed = (x: unknown) => JSON.stringify(x).replace(/"\d{4}-\d\d-\d\dT[^"]*"/g, '"<time>"')
        .replace(/"age_seconds":\d+/g, '"age_seconds":"<age>"');
      for (const l of lost) {
        // What stays on record is told by reference: in one copy also that nobody knew the debit at first.
        const { exception_refs, ...told } = await mine.api.call<Record<string, unknown>>('payment_status', [l.receipt.p_order_id]);
        assert.equal((exception_refs as string[]).length > 0, l !== lost.at(-1));
        merchant.push(untimed(told));
      }
      const days = await row<{ from: string; to: string }>('SELECT (vr.utc_day(now()) - 1)::text AS "from", vr.utc_day(now())::text AS "to"', [], db);
      for (const question of ['merchant_fees', 'payment_figures'] as const) merchant.push(untimed(await mine.api.call(question, [days.from, days.to])));
      merchant.push(untimed(await mine.api.call('merchant_position', [])));
      books.push({
        balances: await nonZero(w.book, db), movements: await movements(db, w.book), refunded: await refunded(db, paid.movementRef), merchant,
        disputed: (await db.query<{ x: string }>(`SELECT kind || ' ' || amount || ' ' || order_id AS x FROM vr.financial_incident
          WHERE book_id = $1 AND order_id IS NOT NULL ORDER BY 1`, [w.book])).rows.map((x) => x.x),
        // A debit that is disputed again has a journal of its own, and its key says from which message.
        orders: JSON.parse(JSON.stringify(await Promise.all(lost.map((l) => recorded(db, l.receipt.p_order_id))))
          .replace(new RegExp(`(exception:${w.perimeter}:[a-z]+-[0-9a-f]{12}):[0-9a-f-]{36}`, 'g'), '$1')) as unknown,
      });
      await approveUnfreeze(r.f.checkerB, await proposeUnfreeze(mine));
      await payout(mine, { amount: '100' });
      await assertBookIntegrity(w.book, db);
    }
    assert.deepEqual(books[0]!.balances, { P100: 8060n, P120: 8n, P130: 620n, M200: 8353n, M220: 8n, M230: 620n, X900: 293n });
    assert.deepEqual(books[0], books[1], 'both know the same, and it does not matter when they heard it');
  });

  test('its money is there for its order again, after the deficit that it had left; and if that order was paid from a credit that the books lack, '
     + 'nothing is taken back before they have it', async () => {
    const [name, movementRef] = [uuid(), `exec-${uid()}`];
    const r = await restored((w) => tell(w, { name, amount: '10500', movementRef }));
    const { db, w, f } = r;
    assert.deepEqual(await nonZero(w.book, db), { M200: 10000n, X900: 10500n, X901: 500n });
    const lost = await lostOrder(r, { amount: '10500', feeCap: '20', providerExecutionId: name });
    const proposal = await proposeReconstruction(f.makerA, await missing(r, lost), lost.facts);
    const held = async () => [await nonZero(w.book, db), await movements(db, w.book), await kinds(db, w.book, 'X04'), await openEvidence(w, db)];
    const before = await held();
    await rejectsWith(approveReconstruction(f.checkerB, proposal), 'VR402', /has 10000 available and the order had reserved 10520/);
    assert.deepEqual(await held(), before, 'a refused approval takes nothing back');
    await prefund(w, '520');
    assert.deepEqual((await approveReconstruction(f.checkerB, proposal)).taken_back.map((x) => x.movement_ref), [movementRef]);
    assert.deepEqual(await nonZero(w.book, db), { P120: 20n, P130: 10500n, M220: 20n, M230: 10500n });
    assert.deepEqual(await askAll(w), ['ACTED']);
    assert.deepEqual(await nonZero(w.book, db), { P120: 20n, M220: 20n });
    await assertBookIntegrity(w.book, db);
  });

  test('what two people have decided about it since stays: its order does not come back beside it, unless what came back of it was only '
     + 'reported, and finance rejects that', async () => {
    const debits = ['100', '200', '300'].map((amount) => ({ amount, provider_execution_id: uuid(), debit: `exec-${uid()}` }));
    const r = await restored(async (w) => {
      for (const d of debits) await tell(w, { name: d.provider_execution_id, amount: d.amount, movementRef: d.debit });
    });
    const { db, w, f } = r;
    const lost = [];
    for (const d of debits) lost.push(await lostOrder(r, { amount: d.amount, providerExecutionId: d.provider_execution_id }));
    const proposals = [];
    for (const l of lost) proposals.push(await proposeReconstruction(f.makerA, await missing(r, l), l.facts));
    // One was corrected, one came back, and somebody has said that the third one came back.
    const [corrected, returned, reported] = debits as [typeof debits[0], typeof debits[0], typeof debits[0]];
    const k = await f.makerA.call<Proposed>('propose_debit_correction', [await debitStatement(w, corrected, '90'), 'the statement shows another debit', 600]);
    await f.checkerB.call('approve_debit_correction', [k.proposal_id, k.payload_digest]);
    const back = await proposeReturn(w, f.makerA, returned);
    await f.checkerB.call('approve_payment_reversal', [back.proposal_id, back.payload_digest]);
    const line = `return-${uid()}`;
    const said = await reportReturn(w, reported, { movementRef: line });
    const before = [await nonZero(w.book, db), await movements(db, w.book)];
    assert.deepEqual(before[0], { P100: 9610n, M200: 10000n, X900: 390n });
    for (const [n, d] of debits.entries()) {
      const decided = new RegExp(`booked as an unexplained one, and it was corrected or came back since \\(${d.debit}\\): it is not taken back`);
      await rejectsWith(approveReconstruction(f.checkerB, proposals[n]!), 'VR412', decided);
      await rejectsWith(proposeReconstruction(f.makerA, await missing(r, { ...lost[n]!, receipt: { ...lost[n]!.receipt, p_receipt_ref: `receipt-${uid()}` } }),
        lost[n]!.facts), 'VR412', decided);
    }
    assert.deepEqual([await nonZero(w.book, db), await movements(db, w.book)], before);
    await f.makerA.call('reject_reversal_evidence', [said.reversal_id, 'the payment that it speaks of comes back first']);
    assert.deepEqual((await approveReconstruction(f.checkerB, proposals[2]!)).taken_back.map((x) => x.movement_ref), [reported.debit]);
    assert.equal((await recognize(w, (await scalar<string>(`SELECT o.observation_id FROM vr.observation o JOIN vr.inbox x USING (observation_id)
      WHERE o.movement_ref = $1 AND x.state = 'OPEN'`, [reported.debit], db)))).result?.outcome, 'EXECUTED');
    // Now it is the return of a payment.
    const again = await reportReturn(w, reported, { movementRef: line, source: 'STATEMENT' });
    assert.deepEqual([again.order_id, again.debit_class, again.state], [lost[2]!.receipt.p_order_id, 'EXECUTION', 'VALIDATING']);
    const [first, second] = lost.map((l) => `order ${l.receipt.p_order_id} of receipt [^,]*`);
    await rejectsWith(proposeUnfreeze(w), 'VR423', new RegExp(`missing from the ledger \\(${first}, ${second}`));
    await assertBookIntegrity(w.book, db);
  });

  test('a correction of it that was proposed before is not one of what holds it afterwards', async () => {
    const paid = { amount: '100', provider_execution_id: uuid(), debit: `exec-${uid()}` };
    let first = '';
    const r = await restored(async (w) => { first = (await tell(w, { name: paid.provider_execution_id, amount: '100', movementRef: paid.debit })).id; });
    const { db, w, f } = r;
    const lost = await lostOrder(r, { amount: '100', feeCap: '2', providerExecutionId: paid.provider_execution_id });
    const order = lost.receipt.p_order_id;
    const statement = await debitStatement(w, paid, '90');
    const propose = () => f.makerA.call<DebitProposal>('propose_debit_correction', [statement, 'the statement shows another debit', 600]);
    const approve = (p: DebitProposal) => f.checkerB.call<CorrectedDebit>('approve_debit_correction', [p.proposal_id, p.payload_digest]);
    const before = await propose();
    assert.deepEqual([before.order_id, before.outcome], [null, 'UNKNOWN_IDENTITY_DEBIT']);
    assert.equal((await putBack(r, lost, await missing(r, lost))).length, 1);
    await rejectsWith(approve(before), 'VR412', /no debit is recorded for this line; recognise it instead/);
    assert.equal((await recognize(w, first)).result?.outcome, 'EXECUTED');
    await rejectsWith(approve(before), 'VR412', /taken back after the proposal, and it is in another journal now; propose again/);
    assert.equal(await orderState(order, db), 'EXECUTED');
    // Proposed again, it says whose debit it is, and that the result of a payment is unknown afterwards.
    const after = await propose();
    assert.deepEqual([after.order_id, after.outcome], [order, 'AMOUNT_MISMATCH']);
    assert.equal((await approve(after)).order_state, 'UNKNOWN');
    assert.deepEqual(await nonZero(w.book, db), { P100: 9808n, P120: 2n, P130: 100n, M200: 9898n, M220: 2n, M230: 100n, X900: 90n });
    await assertBookIntegrity(w.book, db);
  });

  test('a statement that agreed with the books while nobody could explain the debit agrees with them afterwards, and so does the next one', async () => {
    const [name, movementRef] = [uuid(), `exec-${uid()}`];
    let shown!: Exported;
    const r = await restored(async (w, database) => {
      await tell(w, { name, amount: '1500', movementRef });
      const db = adminFor(database);
      const lines = (await db.query<StatementLine>(
        `SELECT m.movement_ref, o.assertion AS event_type, m.direction, m.amount::text, o.provider_execution_id::text AS related_ref
           FROM vr.external_movement m JOIN vr.observation o ON o.observation_id = m.first_observation_id WHERE m.perimeter_id = $1 ORDER BY m.db_seq`,
        [w.perimeter])).rows;
      shown = await exportStatement(w, lines.map((l) => ({ ...l, related_ref: l.related_ref ?? undefined })), { db });
      assert.deepEqual([lines.length, (await compareStatement(w, shown)).state, await openEvidence(w, db)], [2, 'MATCHED', []]);
    });
    const { db, w, f, prov } = r;
    const lost = await lostOrder(r, { amount: '1500', feeCap: '20', providerExecutionId: name });
    assert.equal((await putBack(r, lost, await missing(r, lost))).length, 1);
    await rejectsWith(compareStatement(w, shown), 'VR412', /which this statement shows, is open and no answer to it is kept/);
    assert.deepEqual([await askAll(w), await openEvidence(w, db)], [['ACTED'], []]);
    const next = await exportStatement(w, [], { from: shown.to, opening: shown.closing, db });
    for (const s of [shown, next]) assert.equal((await compareStatement(w, s)).state, 'MATCHED');
    await completeInventory(prov, r.recovery, 1);
    await approveResume(f.checkerB, await proposeResume(w));
    await approveUnfreeze(f.checkerB, await proposeUnfreeze(w));
    await assertBookIntegrity(w.book, db);
  });

  test('only what has the name that the receipt gives, through its account, is taken back; and nothing else takes a movement away, whoever writes it',
       async () => {
    const [name, mine, there, unknown] = [uuid(), `exec-${uid()}`, `exec-${uid()}`, `exec-${uid()}`];
    let other!: MerchantWorld;
    const r = await restored(async (w, database) => {
      other = await anotherAccount(w, { prov: await provisioner(database) });
      await tell(w, { name, amount: '1500', movementRef: mine });
      await tell(other, { name, amount: '1500', movementRef: there });
      await tell(w, { name: uuid(), amount: '77', movementRef: unknown });
    });
    const { db, w } = r;
    const lost = await lostOrder(r, { amount: '1500', feeCap: '20', providerExecutionId: name });
    const back = await putBack(r, lost, await missing(r, lost));
    assert.deepEqual(back.map((x) => x.movement_ref), [mine]);
    assert.deepEqual([await movements(db, w.book), await movements(db, other.book)],
      [[`${unknown} 77 EXCEPTION of no payment`], [`${there} 1500 EXCEPTION of no payment`]]);
    assert.deepEqual(await row(`SELECT movement_ref, amount::text, order_id, reversal_journal_id FROM vr.withdrawn_debit WHERE tenant_id = $1`, [w.tenant], db),
      { movement_ref: mine, amount: '1500', order_id: lost.receipt.p_order_id, reversal_journal_id: back[0]!.reversal_journal_id });
    assert.deepEqual(await row(`SELECT x.reverses_journal_id = j.journal_id AS linked, x.occurred_at = j.occurred_at AS same_event,
        x.recorded_at > j.recorded_at AS later FROM vr.withdrawn_debit w JOIN vr.journal j ON j.journal_id = w.journal_id
        JOIN vr.journal x ON x.journal_id = w.reversal_journal_id`, [], db),
      { linked: true, same_event: true, later: true });

    for (const [sql, what] of [['DELETE FROM vr.external_movement WHERE movement_ref = $1', 'DELETE'],
                               ['UPDATE vr.external_movement SET amount = 1 WHERE movement_ref = $1', 'UPDATE']] as const) {
      await rejectsWith(db.query(sql, [unknown]), 'VR500', new RegExp(`external_movement is append-only: ${what} is not permitted`));
    }
    // Somebody writes that another debit was taken back for the same payment.
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      await c.query(`INSERT INTO vr.withdrawn_debit (perimeter_id, movement_ref, tenant_id, book_id, order_id, proposal_id, amount, first_observation_id,
                                                     journal_id, reversal_journal_id, recorded_at)
        SELECT m.perimeter_id, m.movement_ref, m.tenant_id, d.book_id, d.order_id, d.proposal_id, m.amount, m.first_observation_id, m.journal_id,
               (SELECT j.journal_id FROM vr.journal j WHERE j.order_id = d.order_id ORDER BY j.db_seq LIMIT 1), m.recorded_at
          FROM vr.external_movement m, vr.withdrawn_debit d WHERE m.movement_ref = $1`, [unknown]);
      assert.equal((await c.query('DELETE FROM vr.external_movement WHERE movement_ref = $1', [unknown])).rowCount, 1);
      await rejectsWith(c.query('COMMIT'), 'VR500', /was taken back, and the books do not show how or for which payment/);
    } finally {
      c.release(true);
    }
    await assertBookIntegrity(w.book, db);
    await assertBookIntegrity(other.book, db);
  });

  test('a report that may still change waits for the statement, and its line is heard also if it comes while the debit is taken back', async () => {
    const [name, movementRef, integration] = [uuid(), `exec-${uid()}`, `fake-processor/v3/${uid()}`];
    const r = await restored(async (w, database) => {
      await integrate(await provisioner(database), w.processorParty, w.asset, { integration, answers: { EXECUTION_IS_FINAL: 'NO' } });
      await tell(w, { name, amount: '1500', movementRef });
    });
    const { database, db, w, f, prov } = r;
    const lost = await lostOrder(r, { amount: '1500', feeCap: '20', providerExecutionId: name, integration });
    const proposal = await proposeReconstruction(f.makerA, await missing(r, lost), lost.facts);
    await completeInventory(prov, r.recovery, 1);
    await approveResume(f.checkerB, await proposeResume(w));

    // One message is being recorded when the approval comes, and one comes while the approval is made. Both say what the books hold.
    const line = (m: MerchantWorld, source: 'STATUS_QUERY' | 'STATEMENT') =>
      observe(m, { source, assertion: 'EXECUTED', amount: '1500', providerExecutionId: name, movementRef });
    const [slow, second] = [await stopsAtCommit('evidence', w.tenant, null, database),
                            await stopsAtCommit('finance', w.tenant, await person('finance-c', database), database)];
    try {
      const asked = line({ ...w, evidence: slow.k }, 'STATUS_QUERY');
      await Promise.race([slow.atCommit, asked]);
      const approving = approveReconstruction(second.k, proposal);
      approving.catch(() => undefined);
      await waitsForLock(second.k);
      slow.release();
      await asked;
      await Promise.race([second.atCommit, approving]);
      const shown = line(w, 'STATEMENT');
      await waitsForLock(w.evidence);
      second.release();
      assert.deepEqual((await approving).taken_back.map((x) => x.movement_ref), [movementRef]);
      await shown;
    } finally {
      slow.release();
      second.release();
    }
    assert.deepEqual(await openEvidence(w, db), ['EXECUTED never tried', 'EXECUTED never tried', 'EXECUTED never tried']);
    const waiting = (await db.query<{ id: string }>(`SELECT observation_id AS id FROM vr.observation
      WHERE provider_execution_id = $1 AND source <> 'STATEMENT' ORDER BY received_at`, [name])).rows;
    for (const { id } of waiting) {
      const a = await recognize(w, id);
      assert.deepEqual([a.outcome, a.refused?.code], ['WAITS', 'VR412'], 'what the processor says of it may still change');
    }
    await rejectsWith(proposeUnfreeze(w), 'VR423', new RegExp(`a debit that waited for its order is not in the ledger yet \\(movement ${movementRef}\\)`));
    assert.deepEqual(await askAll(w), ['WAITS', 'WAITS', 'ACTED']);
    assert.deepEqual([await askAll(w), await openEvidence(w, db)], [['ACTED', 'ACTED'], []]);
    assert.deepEqual(await nonZero(w.book, db), { P100: 8480n, P120: 20n, M200: 8480n, M220: 20n });
    await approveUnfreeze(f.checkerB, await proposeUnfreeze(w));
    await assertBookIntegrity(w.book, db);
  });
});
