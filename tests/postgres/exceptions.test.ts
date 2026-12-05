// Exceptions: a real external debit is never suppressed. Anything that does not match the immutable
// instruction exactly is recorded through X01, freezes the perimeter and opens an incident.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  admin, assertBookIntegrity, collect, dispatch, executed, fee, lines, merchantWorld, nonZero, notExecuted, observe,
  payout, prefund, rejectsWith, row, uid, uuid,
} from './harness.ts';

const frozen = async (book: string) =>
  (await row<{ restriction_state: string }>('SELECT restriction_state FROM vr.book WHERE book_id = $1', [book])).restriction_state;
const incidents = async (book: string) =>
  (await admin.query<{ kind: string }>('SELECT kind FROM vr.financial_incident WHERE book_id = $1 ORDER BY created_at', [book]))
    .rows.map((r) => r.kind);

describe('external debit exceptions', () => {
  test('an amount mismatch records the real debit, keeps the instruction in flight and freezes', async () => {
    const w = await merchantWorld();
    await prefund(w, '5000');
    const p = await payout(w, { amount: '1000', feeCap: '10' });
    await dispatch(w, p.instruction_id);
    const r = await executed(w, p.provider_execution_id, '1200');
    assert.equal(r.outcome, 'AMOUNT_MISMATCH');
    assert.deepEqual(await lines(r.journal_id as string), [['D', 'X900', '1200'], ['C', 'P100', '1200']]);
    assert.equal(await frozen(w.book), 'FROZEN');
    const o = await row<{ state: string; has_financial_exception: boolean }>(
      'SELECT state, has_financial_exception FROM vr.payment_order WHERE order_id = $1', [p.order_id]);
    assert.deepEqual(o, { state: 'PROCESSING', has_financial_exception: true });
    assert.deepEqual(await incidents(w.book), ['AMOUNT_MISMATCH']);
    await rejectsWith(payout(w, { amount: '1' }), 'VR423', /frozen/);
    await assertBookIntegrity(w.book);
  });

  test('a second debit after execution and a debit for an unknown identity are exceptions', async () => {
    const w = await merchantWorld();
    await prefund(w, '5000');
    const p = await payout(w, { amount: '1000' });
    await dispatch(w, p.instruction_id);
    assert.equal((await executed(w, p.provider_execution_id, '1000')).outcome, 'EXECUTED');
    assert.equal((await executed(w, p.provider_execution_id, '1000')).outcome, 'EXTRA_DEBIT');
    assert.equal((await executed(w, uuid(), '50')).outcome, 'UNKNOWN_IDENTITY_DEBIT');
    assert.deepEqual(await incidents(w.book), ['EXTRA_DEBIT', 'UNKNOWN_IDENTITY_DEBIT']);
    const b = await nonZero(w.book);
    assert.equal(b.X900, 1050n);
    assert.equal(b.M200, 4000n, 'merchant entitlement keeps the disputed amount');
    await assertBookIntegrity(w.book);
  });

  test('a fee above the cap consumes the cap and records the excess as an exception', async () => {
    const w = await merchantWorld();
    await prefund(w, '2000');
    const p = await payout(w, { amount: '1000', feeCap: '50' });
    await dispatch(w, p.instruction_id);
    await executed(w, p.provider_execution_id, '1000');
    const f = await fee(w, p.provider_execution_id, '80');
    assert.deepEqual([f.outcome, f.consumed, f.released, f.excess, f.book_frozen], ['FEE_ABOVE_CAP', '50', '0', '30', true]);
    assert.deepEqual(await lines(f.exception_journal_id as string), [['D', 'X900', '30'], ['C', 'P100', '30']]);
    assert.deepEqual(await incidents(w.book), ['FEE_ABOVE_CAP']);
    const extra = await fee(w, p.provider_execution_id, '5');
    assert.equal(extra.outcome, 'EXTRA_FEE_DEBIT');
    await assertBookIntegrity(w.book);
  });

  test('no-execution evidence against a recognised execution is a contradiction and reverses nothing', async () => {
    const w = await merchantWorld();
    await prefund(w, '2000');
    const p = await payout(w, { amount: '1000' });
    await dispatch(w, p.instruction_id);
    await executed(w, p.provider_execution_id, '1000');
    const before = await nonZero(w.book);
    const r = await notExecuted(w, p.provider_execution_id);
    assert.equal(r.outcome, 'CONTRADICTS_EXECUTION');
    assert.deepEqual(await nonZero(w.book), before);
    assert.equal(await frozen(w.book), 'FROZEN');
    assert.deepEqual(await incidents(w.book), ['CONTRADICTS_EXECUTION']);
  });

  test('a collection fee beyond available funds becomes an exception, not a negative balance', async () => {
    const w = await merchantWorld();
    const col = await collect(w, '100');
    const obs = await observe(w, { assertion: 'COLLECTION_FEE', amount: '150', movementRef: `cf-${uid()}`, relatedMovementRef: col.movementRef });
    const r = await w.recon.call<{ outcome: string; journal_id: string }>('recognize_collection_fee', [obs]);
    assert.equal(r.outcome, 'FEE_EXCEPTION');
    assert.deepEqual(await lines(r.journal_id), [['D', 'X900', '150'], ['C', 'P100', '100'], ['C', 'X901', '50']]);
    await assertBookIntegrity(w.book);
  });

  test('unverified evidence and asset mismatches produce no financial effect', async () => {
    const w = await merchantWorld();
    const unverified = await observe(w, { assertion: 'PREFUND_RECEIPT', amount: '100', movementRef: `pf-${uid()}`, authenticity: 'UNVERIFIED' });
    await rejectsWith(w.recon.call('recognize_prefund', [unverified]), 'VR412', /unverified/);
    const pen = await observe(w, { assertion: 'PREFUND_RECEIPT', amount: '100', movementRef: `pf-${uid()}`, asset: 'FIAT:PEN' });
    await rejectsWith(w.recon.call('recognize_prefund', [pen]), 'VR422', /does not match/);
    const wrong = await observe(w, { assertion: 'BANK_CREDIT', source: 'BANK', amount: '100', movementRef: `b-${uid()}` });
    await rejectsWith(w.recon.call('recognize_prefund', [wrong]), 'VR422', /asserts BANK_CREDIT/);
    await rejectsWith(observe(w, { assertion: 'EXECUTED', amount: '100', movementRef: null, providerExecutionId: uuid() }), 'VR422');
    await rejectsWith(observe(w, { assertion: 'NO_EXECUTION', amount: '1', providerExecutionId: uuid() }), 'VR422');
    assert.deepEqual(await nonZero(w.book), {});
  });
});
