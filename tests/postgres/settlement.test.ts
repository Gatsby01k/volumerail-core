// Settlement: J13 commits, J14 discharges only the evidenced amount, a bank receipt is one budget
// across obligations, allocations replay by key, freezes (J15) apply even while paused.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  assertBookIntegrity, merchantWorld, nonZero, observe, prefund, rejectsWith, row, settle, sha, uid, type MerchantWorld,
} from './harness.ts';

const commit = (w: MerchantWorld, amount: string) =>
  w.ops.call<{ obligation_id: string; state: string }>('commit_settlement', [`settle-${uid()}`, w.book, amount, sha('dest')]);
const receipt = async (w: MerchantWorld, amount: string, movementRef = `bank-${uid()}`) => {
  const obs = await observe(w, { source: 'BANK', assertion: 'BANK_CREDIT', amount, movementRef });
  return (await w.recon.call<{ receipt_id: string; replayed: boolean }>('register_bank_receipt', [obs]));
};
const allocate = (w: MerchantWorld, receiptId: string, obligationId: string, amount: string, key = `alloc-${uid()}`) =>
  w.recon.call<{ remaining: string; replayed: boolean; journal_id: string }>('allocate_receipt', [receiptId, obligationId, amount, key]);
const obligation = (id: string) => row<{ state: string; discharged_total: string }>(
  'SELECT state, discharged_total::text FROM vr.obligation WHERE obligation_id = $1', [id]);

describe('settlement', () => {
  test('a committed settlement stays open until bank evidence; partial discharge keeps the residual', async () => {
    const w = await merchantWorld();
    await prefund(w, '5000');
    const s = await commit(w, '3000');
    assert.equal(s.state, 'OPEN');
    assert.deepEqual(await nonZero(w.book), { P100: 2000n, P140: 3000n, M200: 2000n, M240: 3000n });

    const r1 = await receipt(w, '1000');
    const a1 = await allocate(w, r1.receipt_id, s.obligation_id, '1000');
    assert.equal(a1.remaining, '2000');
    assert.deepEqual(await obligation(s.obligation_id), { state: 'PARTIAL', discharged_total: '1000' });
    await rejectsWith(allocate(w, r1.receipt_id, s.obligation_id, '1'), 'VR402', /budget exceeded/);

    const r2 = await receipt(w, '2500');
    await rejectsWith(allocate(w, r2.receipt_id, s.obligation_id, '2500'), 'VR412', /remaining obligation 2000/);
    const a2 = await allocate(w, r2.receipt_id, s.obligation_id, '2000');
    assert.equal(a2.remaining, '0');
    assert.deepEqual(await obligation(s.obligation_id), { state: 'DISCHARGED', discharged_total: '3000' });
    assert.deepEqual(await nonZero(w.book), { P100: 2000n, M200: 2000n });
    await assertBookIntegrity(w.book);
  });

  test('one bank receipt is one allocation budget across obligations, under concurrency', async () => {
    const w = await merchantWorld({ poolMax: 10 });
    await prefund(w, '10000');
    const obligations = await Promise.all(Array.from({ length: 6 }, () => commit(w, '1000')));
    const r = await receipt(w, '3500');
    const results = await settle(obligations.map((o) => allocate(w, r.receipt_id, o.obligation_id, '1000')));
    assert.equal(results.ok.length, 3);
    assert.ok(results.errors.every((e) => e.code === 'VR402'),
      `unexpected errors: ${[...new Set(results.errors.map((e) => e.message))].join(' | ')}`);
    const rest = await settle(obligations.map((o) => allocate(w, r.receipt_id, o.obligation_id, '500')));
    assert.equal(rest.ok.length, 1);
    const total = await row<{ allocated_total: string; amount: string }>(
      'SELECT allocated_total::text, amount::text FROM vr.bank_receipt WHERE receipt_id = $1', [r.receipt_id]);
    assert.deepEqual(total, { allocated_total: '3500', amount: '3500' });
    await assertBookIntegrity(w.book);
  });

  test('allocations replay by key and refuse altered facts; receipts register once per movement', async () => {
    const w = await merchantWorld();
    await prefund(w, '3000');
    const s = await commit(w, '1000');
    const movementRef = `bank-${uid()}`;
    const r = await receipt(w, '600', movementRef);
    const again = await receipt(w, '600', movementRef);
    assert.equal(again.receipt_id, r.receipt_id);
    assert.equal(again.replayed, true);
    await rejectsWith(receipt(w, '700', movementRef), 'VR409', /different amount/);

    const key = `alloc-${uid()}`;
    const first = await allocate(w, r.receipt_id, s.obligation_id, '400', key);
    const replay = await allocate(w, r.receipt_id, s.obligation_id, '400', key);
    assert.equal(replay.replayed, true);
    assert.equal(replay.journal_id, first.journal_id);
    await rejectsWith(allocate(w, r.receipt_id, s.obligation_id, '401', key), 'VR409');
    assert.deepEqual(await obligation(s.obligation_id), { state: 'PARTIAL', discharged_total: '400' });
    await assertBookIntegrity(w.book);
  });

  test('a freeze restricts available funds and is allowed while execution is paused', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    await w.ops.call('pause_tenant', ['regulatory hold']);
    await rejectsWith(commit(w, '100'), 'VR423', /paused/);
    const key = `freeze-${uid()}`;
    await w.ops.call('apply_freeze', [key, w.book, '250', 'regulatory hold']);
    const replay = await w.ops.call<{ replayed: boolean }>('apply_freeze', [key, w.book, '250', 'regulatory hold']);
    assert.equal(replay.replayed, true);
    await rejectsWith(w.ops.call('apply_freeze', [`freeze-${uid()}`, w.book, '751', 'too much']), 'VR402');
    assert.deepEqual(await nonZero(w.book), { P100: 750n, P150: 250n, M200: 750n, M250: 250n });
    await assertBookIntegrity(w.book);
  });
});
