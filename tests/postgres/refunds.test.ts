// Refunds: only from a released original payment, only to its original payer, never above its
// amount under concurrency; cancelled or failed refunds return the budget once; contradictions block.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  assertBookIntegrity, collect, dispatch, executed, fee, journals, merchantWorld, nonZero, notExecuted, observe, rejectsWith,
  row, settle, uid,
} from './harness.ts';

interface Refund {
  order_id: string;
  instruction_id: string;
  provider_execution_id: string;
  replayed: boolean;
}

const refund = (w: Awaited<ReturnType<typeof merchantWorld>>, collectionId: string, amount: string, feeCap = '0') =>
  w.api.call<Refund>('accept_refund', [`idem-${uid()}`, `refund-${uid()}`, collectionId, amount, feeCap]);
const allocated = async (collectionId: string) =>
  (await row<{ a: string }>('SELECT refund_allocated::text AS a FROM vr.collection WHERE collection_id = $1', [collectionId])).a;

describe('refunds', () => {
  test('a refund needs the original payment released, and goes only to the original payer', async () => {
    const w = await merchantWorld();
    const col = await collect(w, '1000', false);
    await rejectsWith(refund(w, col.collectionId, '100'), 'VR412', /confirmed accessible/);
    const rel = await observe(w, { assertion: 'COLLECTION_RELEASE', amount: '1000', relatedMovementRef: col.movementRef });
    await w.recon.call('release_collection', [rel]);
    const r = await refund(w, col.collectionId, '100', '2');
    const ins = await row<{ payload: Record<string, unknown>; beneficiary_digest: string }>(
      'SELECT payload, beneficiary_digest FROM vr.execution_instruction WHERE instruction_id = $1', [r.instruction_id]);
    assert.equal(ins.beneficiary_digest, col.payerRef);
    assert.equal(ins.payload.method, 'ORIGINAL_SOURCE');
    assert.equal(ins.payload.original_movement_ref, col.movementRef);
    assert.equal(ins.payload.direction, 'REFUND');
    assert.equal(await allocated(col.collectionId), '100');
    await rejectsWith(refund(w, col.collectionId, '901'), 'VR402', /refundable remainder 900/);
    await assertBookIntegrity(w.book);
  });

  test('12 concurrent refunds of one original never exceed it', async () => {
    const w = await merchantWorld({ poolMax: 12 });
    const col = await collect(w, '1000');
    const r = await settle(Array.from({ length: 12 }, () => refund(w, col.collectionId, '100')));
    assert.equal(r.ok.length, 10);
    assert.ok(r.errors.every((e) => e.code === 'VR402'), r.errors.map((e) => `${e.code} ${e.message}`).join('\n'));
    assert.equal(await allocated(col.collectionId), '1000');
    assert.deepEqual(await nonZero(w.book), { P120: 1000n, M220: 1000n });
    await assertBookIntegrity(w.book);
  });

  test('cancelled and not-executed refunds return the refundable budget exactly once', async () => {
    const w = await merchantWorld();
    const col = await collect(w, '1000');
    const a = await refund(w, col.collectionId, '400', '4');
    await w.api.call('cancel_order', [a.order_id]);
    await w.api.call('cancel_order', [a.order_id]);
    assert.equal(await allocated(col.collectionId), '0');

    const b = await refund(w, col.collectionId, '600', '6');
    await dispatch(w, b.instruction_id);
    await notExecuted(w, b.provider_execution_id);
    await notExecuted(w, b.provider_execution_id);
    assert.equal(await allocated(col.collectionId), '0');
    await fee(w, b.provider_execution_id, '0');

    const c = await refund(w, col.collectionId, '1000');
    await dispatch(w, c.instruction_id);
    await executed(w, c.provider_execution_id, '1000');
    await fee(w, c.provider_execution_id, '0');
    assert.equal(await allocated(col.collectionId), '1000');
    await rejectsWith(refund(w, col.collectionId, '1'), 'VR402');
    assert.deepEqual(await nonZero(w.book), {});
    await assertBookIntegrity(w.book);
  });

  test('execution evidence after proven non-execution is a contradiction: it is recorded and blocks refunds', async () => {
    const w = await merchantWorld();
    const col = await collect(w, '1000');
    const r = await refund(w, col.collectionId, '300');
    await dispatch(w, r.instruction_id);
    await notExecuted(w, r.provider_execution_id);
    const ex = await executed(w, r.provider_execution_id, '300');
    assert.equal(ex.outcome, 'CONTRADICTS_NO_EXECUTION');
    assert.equal(ex.book_frozen, true);
    const c = await row<{ contradiction_flag: boolean }>('SELECT contradiction_flag FROM vr.collection WHERE collection_id = $1',
      [col.collectionId]);
    assert.equal(c.contradiction_flag, true);
    await rejectsWith(refund(w, col.collectionId, '10'), 'VR423');
    assert.equal((await journals(w.book, 'X01')).length, 1);
    await assertBookIntegrity(w.book);
  });
});
