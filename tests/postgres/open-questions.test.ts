// What a processor has to be asked about (0069). The evidence worker had read that from the tables itself. After every story of this
// repository the list is held against the queue of operations, question by question (assertOpenQuestions). Here are the stories of the
// list itself: what is in it and since when, in which order, and how somebody comes through all of it.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  anotherAccount, assertBookIntegrity, collect, dispatch, executed, executedPayout, fee, merchantWorld, notExecuted, payout, prefund,
  rejectsWith, releaseEvidence, scalar, uid,
  type Accepted, type Collected, type MerchantWorld, type OpenQuestions, type Question,
} from './harness.ts';

type Ask = { result?: string; fee?: string; release?: string; limit?: number };
/** What the worker of a merchant is told, behind these payments and this credit. */
const open = (w: MerchantWorld, o: Ask = {}, k: Kernel = w.recon) => k.call<OpenQuestions>('open_questions', {
  p_perimeter_id: w.perimeter, p_result_after: o.result ?? null, p_fee_after: o.fee ?? null, p_release_after: o.release ?? null,
  ...(o.limit === undefined ? {} : { p_limit: o.limit }),
});
/** The questions in the order of the answer, with the payments and credits under the names that a test gives them. */
const asked = (a: Pick<OpenQuestions, 'questions'>, made: Record<string, Accepted | Collected>): string[] => a.questions.map((q) => {
  const id = (x: Accepted | Collected) => 'collectionId' in x ? x.collectionId : x.instruction_id;
  return `${q.about} ${Object.keys(made).find((name) => id(made[name]!) === q.subject_id) ?? 'another'}`;
});
const moment = (what: string, id: string) => scalar<string>({
  sent: 'SELECT vr.utc_text(dispatch_committed_at) FROM vr.execution_instruction WHERE instruction_id = $1',
  ended: 'SELECT vr.utc_text(terminal_at) FROM vr.execution_instruction WHERE instruction_id = $1',
  credited: 'SELECT vr.utc_text(created_at) FROM vr.collection WHERE collection_id = $1',
}[what]!, [id]);

describe('what a processor has to be asked about', { concurrency: 8 }, () => {
  test('a payment from the moment it was sent until it has an end, and then its fee until the books have it', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const p = await payout(w, { amount: '100', feeCap: '5' });
    const { as_of, ...none } = await open(w);
    assert.ok(Math.abs(Date.parse(as_of) - Date.now()) < 60_000);
    assert.deepEqual(none, { book_id: w.book, questions: [], more: [] }, 'nobody can know what has not left');
    const said = async (): Promise<Question[]> => (await open(w)).questions;
    const about = { subject_id: p.instruction_id, provider_execution_id: p.provider_execution_id, movement_ref: null };
    await w.gateway.call('commit_dispatch', [p.instruction_id]);
    const result = [{ about: 'RESULT', ...about, since: await moment('sent', p.instruction_id) }];
    assert.deepEqual(await said(), result);
    await w.gateway.call('authorize_send', [p.instruction_id]);
    for (const outcome of ['UNKNOWN', 'ACKNOWLEDGED']) {
      await w.gateway.call('record_dispatch_outcome', [p.instruction_id, outcome]);
      assert.deepEqual(await said(), result);
    }
    await executed(w, p.provider_execution_id, '100');
    assert.deepEqual(await said(), [{ about: 'FEE', ...about, since: await moment('ended', p.instruction_id) }]);
    await fee(w, p.provider_execution_id, '3');
    assert.deepEqual(await said(), []);
    await assertBookIntegrity(w.book);
  });

  test('a payment that is proven not executed may still have cost something, and one that may cost nothing is not asked about once it has '
     + 'ended', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const made = { failed: await payout(w, { amount: '100', feeCap: '5' }), free: await payout(w, { amount: '200' }),
                   never: await payout(w, { amount: '300', feeCap: '5' }) };
    for (const p of [made.failed, made.free]) await dispatch(w, p.instruction_id, 'UNKNOWN');
    assert.deepEqual(asked(await open(w), made), ['RESULT failed', 'RESULT free']);
    await notExecuted(w, made.failed.provider_execution_id);
    await executed(w, made.free.provider_execution_id, '200');
    await w.api.call('cancel_order', [made.never.order_id]);
    assert.deepEqual(asked(await open(w), made), ['FEE failed']);
    await fee(w, made.failed.provider_execution_id, '0');
    assert.deepEqual((await open(w)).questions, []);
    await assertBookIntegrity(w.book);
  });

  test('a credit until its money can be used', async () => {
    const w = await merchantWorld();
    const [free, c] = [await collect(w, '100'), await collect(w, '500', false)];
    assert.deepEqual((await open(w)).questions, [{
      about: 'RELEASE', subject_id: c.collectionId, provider_execution_id: null, movement_ref: c.movementRef,
      since: await moment('credited', c.collectionId) }]);
    await w.recon.call('release_collection', [await releaseEvidence(w, c.movementRef, '500')]);
    assert.deepEqual([(await open(w)).questions, free.released === null], [[], false]);
    await assertBookIntegrity(w.book);
  });

  test('the oldest first, at most so many of each kind, and whoever goes on behind the last ones comes through all of them', async () => {
    const w = await merchantWorld();
    await prefund(w, '10000');
    const made: Record<string, Accepted | Collected> = {};
    // In each state that has no end, one after the other, so that the order is not that of the states.
    for (const [i, outcome] of (['UNKNOWN', null, 'ACKNOWLEDGED', 'UNKNOWN', null] as const).entries()) {
      const p = await payout(w, { amount: '10' });
      await dispatch(w, p.instruction_id, outcome);
      made[`r${i}`] = p;
    }
    for (const i of [0, 1, 2]) {
      const p = await payout(w, { amount: '10', feeCap: '5' });
      await dispatch(w, p.instruction_id);
      await executed(w, p.provider_execution_id, '10');
      made[`f${i}`] = p;
      made[`c${i}`] = await collect(w, '10', false);
    }
    const all = ['RESULT r0', 'RESULT r1', 'RESULT r2', 'RESULT r3', 'RESULT r4', 'FEE f0', 'FEE f1', 'FEE f2',
                 'RELEASE c0', 'RELEASE c1', 'RELEASE c2'];
    assert.deepEqual([asked(await open(w), made), (await open(w)).more], [all, []]);
    // As the worker does: behind the last one of each kind, and the kinds that have come to their end begin again.
    const seen: string[][] = [];
    let after: Ask = {};
    for (let i = 0; i < 4; i++) {
      const { questions, more } = await open(w, { ...after, limit: 2 });
      seen.push([...asked({ questions }, made), ...more]);
      const last = (about: Question['about']) => more.includes(about) ? questions.findLast((q) => q.about === about)!.subject_id : undefined;
      after = { result: last('RESULT'), fee: last('FEE'), release: last('RELEASE') };
    }
    assert.deepEqual(seen, [
      ['RESULT r0', 'RESULT r1', 'FEE f0', 'FEE f1', 'RELEASE c0', 'RELEASE c1', 'FEE', 'RELEASE', 'RESULT'],
      ['RESULT r2', 'RESULT r3', 'FEE f2', 'RELEASE c2', 'RESULT'],
      ['RESULT r4', 'FEE f0', 'FEE f1', 'RELEASE c0', 'RELEASE c1', 'FEE', 'RELEASE'],
      ['RESULT r0', 'RESULT r1', 'FEE f2', 'RELEASE c2', 'RESULT'],
    ]);
    // Whoever was told of one goes on behind it also after it has ended.
    const [ended, credit] = [made.r1 as Accepted, made.c0 as Collected];
    await executed(w, ended.provider_execution_id, '10');
    await w.recon.call('release_collection', [await releaseEvidence(w, credit.movementRef, '10')]);
    assert.deepEqual(asked(await open(w, { result: ended.instruction_id, release: credit.collectionId, fee: (made.f2 as Accepted).instruction_id }), made),
                     ['RESULT r2', 'RESULT r3', 'RESULT r4', 'RELEASE c1', 'RELEASE c2']);
    await assertBookIntegrity(w.book);
  });

  test('a worker asks about one account of its own merchant, and goes on behind what belongs to it', async () => {
    const w = await merchantWorld();
    const [second, stranger] = [await anotherAccount(w, { asset: 'FIAT:PEN' }), await merchantWorld()];
    await prefund(w, '1000');
    await prefund(stranger, '1000');
    const [mine, sent, theirs] = [await payout(w, { amount: '10' }), await executedPayout(w, '10'), await executedPayout(stranger, '10')];
    const [here, there, away] = [await collect(w, '10', false), await collect(second, '10', false), await collect(stranger, '10', false)];
    assert.deepEqual([asked(await open(w), { here }), asked(await open(second), { there }), asked(await open(stranger), { away })],
                     [['RELEASE here'], ['RELEASE there'], ['RELEASE away']]);
    await rejectsWith(open(w, {}, stranger.recon), 'VR403', /funding perimeter is not in the caller's scope/);
    for (const k of [w.api, w.evidence, w.gateway, w.ops]) await rejectsWith(open(w, {}, k), '42501');
    for (const limit of [0, 1001]) await rejectsWith(open(w, { limit }), 'VR422', /1-1000/);
    await rejectsWith(w.recon.call('open_questions', { p_perimeter_id: w.perimeter, p_limit: null }), 'VR422', /1-1000/);
    const behind = /go on behind a payment or a credit of this account/;
    for (const o of [{ result: mine.instruction_id }, { result: theirs.instruction_id }, { fee: theirs.instruction_id }, { release: there.collectionId },
                     { release: away.collectionId }, { release: sent.instruction_id }, { fee: w.book }] satisfies Ask[]) {
      await rejectsWith(open(w, o), 'VR403', behind);
    }
    assert.deepEqual(asked(await open(w, { result: sent.instruction_id, fee: sent.instruction_id }), { here }), ['RELEASE here']);
  });
});
