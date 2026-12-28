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
  adminFor, approveReconstruction, approveResume, approveUnfreeze, askAll, assertBookIntegrity, behindTheTriggers, beneficiary,
  collect, copyDatabase, dispatch, dispatchReceipt, dropDatabase, executed, fee, financeFor, limitsOf, lowerLimits,
  merchantWorld, nonZero,
  notExecuted, observe, openEvidence, orderFacts, orderStates, payout, person, prefund, proposeReconstruction, proposeResume,
  proposeUnfreeze, provisioner, recognize, rejectsWith, row, scalar, settle, sha, sleep, stopsAtCommit, uid, uuid, waitsForLock,
  worldIn, type DispatchReceipt, type FinancePair, type MerchantWorld, type OrderFacts, type ReconstructionProposal,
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
async function restored(before?: (w: MerchantWorld) => Promise<unknown>): Promise<Restored> {
  const database = await copyDatabase('vr_restored');
  const db = adminFor(database);
  const w = await merchantWorld({ database });
  const f = await financeFor(w.tenant, database);
  await prefund(w, '10000');
  await before?.(w);
  const prov = await provisioner(database);
  const epoch = await scalar('SELECT current_epoch::text FROM vr.authority_epoch', [], db);
  return { database, db, w, f, prov, epoch, recovery: await beginRecovery(prov) };
}

/** An order that the lost primary sent after the backup: its receipt, and the merchant's own record of it. */
interface Lost { receipt: DispatchReceipt; facts: OrderFacts }
async function lostOrder(r: Restored, o: {
  amount: string; feeCap?: string; refundOf?: { movementRef: string; payerRef: string }; merchantRef?: string;
  providerExecutionId?: string;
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
    original_movement_ref: facts.p_original_movement_ref,
  })], r.db);
  return {
    facts,
    receipt: {
      p_receipt_ref: `receipt-${uid()}`, p_perimeter_id: r.w.perimeter, p_order_id: uuid(),
      p_instruction_id: ids.instruction_id, p_provider_execution_id: ids.provider_execution_id, p_amount: o.amount,
      p_payload_digest: digest, p_authorization_epoch: r.epoch,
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

  test('a debit that was booked as an unexplained one before the recovery is not counted twice: its order does not come back, '
     + 'and the perimeter stays frozen', async () => {
    const ids = { paid: uuid(), fee: uuid() };
    const r = await restored(async (w) => {
      assert.equal((await executed(w, ids.paid, '1500')).outcome, 'UNKNOWN_IDENTITY_DEBIT');
      assert.equal((await fee(w, ids.fee, '12')).outcome, 'UNKNOWN_IDENTITY_FEE');
    });
    const { db, w, f, prov } = r;
    const before = await nonZero(w.book, db);
    for (const provider of [ids.paid, ids.fee]) {
      const lost = await lostOrder(r, { amount: '1500', feeCap: '20', providerExecutionId: provider });
      await rejectsWith(proposeReconstruction(f.makerA, await missing(r, lost), lost.facts), 'VR412',
        /already booked as an unexplained one; its reconstruction would count it twice/);
    }
    await completeInventory(prov, r.recovery, 2);
    await rejectsWith(proposeUnfreeze(w), 'VR423', /two people in finance reconstruct the order/);
    assert.deepEqual([await orders(db, w.book), await nonZero(w.book, db)], [0, before]);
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
