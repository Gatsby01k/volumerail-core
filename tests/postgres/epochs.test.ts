// The authority epoch of a proposal (0031): a correction, a settlement destination, a change of payout limits, an
// invoice reversal, a credit note (0037), a payment reversal (0038) and the correction of a collection (0040), of a fee
// (0041) or of a debit (0042) are approved only under the epoch they were proposed under, as a settlement batch is (0030). After an advance, by a recovery or by a
// release cut-over, none of the older ones is approved any more. Each can still be taken back, and what is still wanted
// is proposed anew. An approval and an advance at the same time wait for each other.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Command, Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, approveUnfreeze, askAll, assertBookIntegrity, behindTheTriggers, bound, collectedAmount, creditedTotal,
  feeConsumed, financeFor, invoiceState, limitsOf, limitsWorld,
  nonZero, PAYOUT_LIMITS, person, platformWorld, prefund, proposeCollectionCorrection, proposeCorrection, proposeCreditNote, proposeDestination,
  proposeCollectionMatch,
  orderState, proposeDebitCorrection, proposeFeeCorrection,
  proposeLimits, proposePaymentReversal, proposeResume, proposeReversal, proposeUnfreeze, provisioner, rejectsWith, returnedAmount, scalar,
  settle, waitsForLock, type Proposed,
} from './harness.ts';

const epoch = () => scalar<number>('SELECT current_epoch::int FROM vr.authority_epoch');

/** One kind of proposal: how it is made, and who approves it with which command. */
interface Kind {
  action: string; tenant: string; propose: () => Promise<Proposed>; checker: Kernel; command: Command;
  /** What two people do after its approval before it can be proposed anew. */
  reopen?: () => Promise<unknown>;
}

const approve = (kind: Kind, p: Proposed, k = kind.checker) => k.call(kind.command, [p.proposal_id, p.payload_digest]);

async function worlds() {
  const w = await limitsWorld();
  const f = await financeFor(w.tenant);
  const pw = await platformWorld();
  await prefund(w, '5000');
  let raises = 0;
  const raise = () => proposeLimits(w.ops, w.book,
    { ...PAYOUT_LIMITS, payout_velocity_amount: String(50_000 + 10_000 * raises++) });
  const kinds: Kind[] = [
    { action: 'PREFUND_CORRECTION', tenant: w.tenant, propose: () => proposeCorrection(w, f.makerA),
      checker: f.checkerB, command: 'approve_prefund_correction' },
    { action: 'SETTLEMENT_DESTINATION', tenant: w.tenant, propose: () => proposeDestination(f.makerA, w.book),
      checker: f.checkerB, command: 'approve_settlement_destination' },
    { action: 'PAYOUT_LIMITS', tenant: w.tenant, propose: raise,
      checker: f.checkerB, command: 'approve_payout_limits' },
    { action: 'INVOICE_REVERSAL', tenant: pw.tenant, propose: () => proposeReversal(pw),
      checker: pw.checkerB, command: 'approve_invoice_reversal' },
    { action: 'CREDIT_NOTE', tenant: pw.tenant, propose: () => proposeCreditNote(pw),
      checker: pw.checkerB, command: 'approve_credit_note' },
    { action: 'PAYMENT_REVERSAL', tenant: w.tenant, propose: () => proposePaymentReversal(w, f.makerA),
      checker: f.checkerB, command: 'approve_payment_reversal' },
    { action: 'COLLECTION_CORRECTION', tenant: w.tenant, propose: () => proposeCollectionCorrection(w, f.makerA),
      checker: f.checkerB, command: 'approve_collection_correction' },
    { action: 'COLLECTION_MATCH', tenant: w.tenant, propose: () => proposeCollectionMatch(w, f.makerA),
      checker: f.checkerB, command: 'approve_collection_match' },
    { action: 'FEE_CORRECTION', tenant: w.tenant, propose: () => proposeFeeCorrection(w, f.makerA),
      checker: f.checkerB, command: 'approve_fee_correction' },
    { action: 'DEBIT_CORRECTION', tenant: w.tenant, propose: () => proposeDebitCorrection(w, f.makerA),
      checker: f.checkerB, command: 'approve_debit_correction',
      // The disputed debit freezes the perimeter.
      reopen: async () => {
        await askAll(w);
        await approveUnfreeze(f.checkerB, await proposeUnfreeze(w));
      } },
  ];
  return { w, f, pw, kinds };
}

describe('the authority epoch of a proposal', () => {
  test('after an advance no proposal made before it is approved, whatever it proposes; it is still taken back, and what '
     + 'is still wanted is proposed anew', async () => {
    const { w, f, pw, kinds } = await worlds();
    const prov = await provisioner();
    const before = await epoch();
    const older: Proposed[] = [];
    for (const kind of kinds) older.push(await kind.propose());
    const ids = older.map((p) => p.proposal_id);
    const state = async () => ({
      balances: await nonZero(w.book), limits: await limitsOf(w.book),
      destinations: await scalar<number>('SELECT count(*)::int FROM vr.settlement_destination WHERE book_id = $1', [w.book]),
      invoice: await invoiceState((older[3] as Proposed & { invoice_id: string }).invoice_id),
      credited: await creditedTotal((older[4] as Proposed & { invoice_id: string }).invoice_id),
      returned: await returnedAmount((older[5] as Proposed & { order_id: string }).order_id),
      collected: await collectedAmount((older[6] as Proposed & { collection_id: string }).collection_id),
      fee: await feeConsumed((older[7] as Proposed & { order_id: string }).order_id),
      debit: await orderState((older[8] as Proposed & { order_id: string }).order_id),
    });
    const unchanged = await state();
    const named = async () => (await admin.query(
      `SELECT action, authorization_epoch::int AS epoch FROM vr.approval_proposal WHERE proposal_id = ANY ($1)
        ORDER BY array_position($1, proposal_id)`, [ids])).rows;
    assert.deepEqual(await named(), kinds.map(({ action }) => ({ action, epoch: before })));

    await prov.call('prov_advance_epoch');
    const fenced = new RegExp(`the proposal was made under authority epoch ${before}; current epoch is ${before + 1}; `
      + 'propose again');
    for (const [i, kind] of kinds.entries()) await rejectsWith(approve(kind, older[i]!), 'VR423', fenced);
    // The epoch is part of what the checker approves: written into the old proposals behind the triggers' back, the
    // current one no longer digests.
    const rewrite = (to: number) => behindTheTriggers(
      'UPDATE vr.approval_proposal SET authorization_epoch = $2 WHERE proposal_id = ANY ($1)', [ids, to]);
    await rewrite(before + 1);
    for (const [i, kind] of kinds.entries()) {
      await rejectsWith(approve(kind, older[i]!), 'VR409', /approved digest does not match the proposal/);
    }
    await rewrite(before);
    assert.deepEqual(await state(), unchanged);

    // Taking authority away needs no epoch: a checker rejects an older proposal, and its maker withdraws one.
    const [correction, destination, raise, reversal, credit, returned, collected, taken, debited] =
      older as [Proposed, Proposed, Proposed, Proposed, Proposed, Proposed, Proposed, Proposed, Proposed];
    const reason = 'proposed under an older epoch';
    await f.checkerB.call('reject_proposal', [correction.proposal_id, correction.payload_digest, reason]);
    await f.makerA.call('withdraw_finance_proposal', [destination.proposal_id, destination.payload_digest, reason]);
    await w.ops.call('withdraw_operations_proposal', [raise.proposal_id, raise.payload_digest, reason]);
    await pw.checkerB.call('reject_proposal', [reversal.proposal_id, reversal.payload_digest, reason]);
    await pw.makerA.call('withdraw_finance_proposal', [credit.proposal_id, credit.payload_digest, reason]);
    await f.checkerB.call('reject_proposal', [returned.proposal_id, returned.payload_digest, reason]);
    await f.makerA.call('withdraw_finance_proposal', [collected.proposal_id, collected.payload_digest, reason]);
    await f.checkerB.call('reject_proposal', [taken.proposal_id, taken.payload_digest, reason]);
    await f.makerA.call('withdraw_finance_proposal', [debited.proposal_id, debited.payload_digest, reason]);
    assert.deepEqual(await state(), unchanged);
    // Proposed anew, each is approved under the current epoch.
    for (const kind of kinds) await approve(kind, await kind.propose());
    const after = await state();
    assert.deepEqual([after.destinations, after.limits.version], [1, 1]);
    await assertBookIntegrity(w.book);
    await assertBookIntegrity(pw.book);

    // Whoever writes a proposal, it names an epoch; a resume and an unfreeze name theirs in the exposure instead.
    await w.ops.call('pause_tenant', ['release cut-over']);
    await proposeResume(w);
    const rows = [...kinds.map(({ action, tenant }) => [action, tenant, 'NULL']), ['TENANT_RESUME', w.tenant, '1']];
    for (const [action, tenant, value] of rows) {
      await rejectsWith(admin.query(
        `INSERT INTO vr.approval_proposal
         SELECT (jsonb_populate_record(p, jsonb_build_object('proposal_id', gen_random_uuid(),
                                                             'authorization_epoch', ${value}::bigint))).*
           FROM vr.approval_proposal p WHERE p.tenant_id = $1 AND p.action = $2 ORDER BY p.created_at DESC LIMIT 1`,
        [tenant, action]), '23514', /violates check constraint "approval_proposal_epoch"/);
    }
  });

  test('an approval and an advance at the same time cannot miss each other, whatever the approval covers', async () => {
    const { w, pw, kinds } = await worlds();
    const prov = await provisioner();
    for (const kind of kinds) {
      // An approval holds the epoch until it ends: the advance waits for it, and the approval stands.
      const first = await kind.propose();
      let reached!: () => void;
      let release!: () => void;
      const atCommit = new Promise<void>((r) => { reached = r; });
      const gate = new Promise<void>((r) => { release = r; });
      const slow = await bound('finance', kind.tenant, await person('finance-c'),
                               { maxAttempts: 1, beforeCommit: async () => { reached(); await gate; } });
      try {
        const approving = settle([approve(kind, first, slow)]);
        await Promise.race([atCommit, approving]);
        const advancing = settle([prov.call<number>('prov_advance_epoch')]);
        await waitsForLock(prov);
        release();
        assert.deepEqual((await approving).errors, [], kind.action);
        assert.equal((await advancing).ok.length, 1);
      } finally {
        release();
      }
      // An advance not yet committed holds it: the approval waits, and then finds the epoch moved on.
      await kind.reopen?.();
      const second = await kind.propose();
      const client = await admin.connect();
      try {
        await client.query('BEGIN');
        await client.query('UPDATE vr.authority_epoch SET current_epoch = current_epoch + 1, changed_at = now()');
        const approving = settle([approve(kind, second)]);
        await waitsForLock(kind.checker);
        await client.query('COMMIT');
        assert.deepEqual((await approving).errors.map((e) => e.code), ['VR423'], kind.action);
      } finally {
        client.release(true);
      }
    }
    await assertBookIntegrity(w.book);
    await assertBookIntegrity(pw.book);
  });
});
