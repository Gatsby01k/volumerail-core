// The fee of a collection that is still pending (0049): the processor takes its fee when the player pays and releases the
// money later. The fee is taken from that very money while it is pending, nothing stops, and the release brings the books to
// where every other fee stands. Corrections follow, and no fee takes more than is there.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  admin, assertBookIntegrity, collect, collectionFee, collectionStatement, compareStatement, exportStatement, feeStatement, financeFor,
  journals, lines, merchantWorld, nonZero, payout, prefund, rejectsWith, releaseEvidence, row, scalar, settle, uid,
  type Collected, type CollectionProposal, type CorrectedFee, type FeeProposal, type FinancePair, type MerchantWorld, type RecordedFee,
  type StatementLine,
} from './harness.ts';
import type { Kernel } from '../../modules/finance/kernel.ts';

const world = async (): Promise<{ w: MerchantWorld; f: FinancePair }> => {
  const w = await merchantWorld();
  return { w, f: await financeFor(w.tenant) };
};
const release = async (w: MerchantWorld, c: Collected, amount: string) => w.recon.call<{ journal_id: string; replayed: boolean }>(
  'release_collection', [await releaseEvidence(w, c.movementRef, amount)]);
const proposeFee = (k: Kernel, statement: string) =>
  k.call<FeeProposal>('propose_fee_correction', [statement, 'the processor statement shows another fee', 600]);
const approveFee = (k: Kernel, p: FeeProposal) => k.call<CorrectedFee>('approve_fee_correction', [p.proposal_id, p.payload_digest]);
const correct = async (w: MerchantWorld, f: FinancePair, of: RecordedFee, amount: string) =>
  approveFee(f.checkerB, await proposeFee(f.makerA, await feeStatement(w, of, amount)));
const proposeAmount = async (w: MerchantWorld, f: FinancePair, c: Collected, amount: string) => f.makerA.call<CollectionProposal>(
  'propose_collection_correction', [c.collectionId, await collectionStatement(w, c, amount), null, 'the statement shows another amount', 600]);
const approveAmount = (f: FinancePair, p: CollectionProposal) =>
  f.checkerB.call('approve_collection_correction', [p.proposal_id, p.payload_digest]);
const journalRow = (id: string) => row<{ journal_kind: string; reverses_journal_id: string | null; reference_id: string | null;
  evidence_ref: string; occurred_at: Date }>(
  'SELECT journal_kind, reverses_journal_id, reference_id, evidence_ref, occurred_at FROM vr.journal WHERE journal_id = $1', [id]);
const kinds = async (book: string) => (await journals(book)).map((j) => j.journal_kind);
const stops = async (book: string) => [await scalar('SELECT restriction_state FROM vr.book WHERE book_id = $1', [book]),
  (await admin.query('SELECT kind FROM vr.financial_incident WHERE book_id = $1 ORDER BY kind', [book])).rows.map((r) => r.kind)];
const replay = async (w: MerchantWorld, of: RecordedFee, amount: string) =>
  w.recon.call('recognize_collection_fee', [await feeStatement(w, of, amount)]);
const recorded = (journal: string | null) => ({ outcome: 'ALREADY_RECORDED', journal_id: journal, replayed: true });

describe('the fee of a collection that is still pending', () => {
  test('is taken from its pending money, stops nothing and agrees with the statement of that day; the release books it as every '
     + 'other fee', async () => {
    const { w } = await world();
    const c = await collect(w, '1000', false);
    const taken = await collectionFee(w, c, '30');
    const early = taken.result.journal_id as string;
    assert.equal(taken.result.outcome, 'FEE_RECORDED');
    assert.deepEqual(await lines(early), [['D', 'M210', '30'], ['C', 'P110', '30']]);
    const j = await journalRow(early);
    assert.deepEqual([j.journal_kind, j.reference_id, j.evidence_ref], ['J18', c.collectionId, taken.observation]);
    assert.deepEqual(await nonZero(w.book), { P110: 970n, M210: 970n });
    assert.deepEqual(await stops(w.book), ['OPEN', []]);
    await rejectsWith(payout(w, { amount: '1', feeCap: '0' }), 'VR402');
    const day: StatementLine[] = [
      { movement_ref: c.movementRef, event_type: 'COLLECTION_CREDIT', direction: 'CREDIT', amount: '1000' },
      { movement_ref: taken.movementRef, event_type: 'COLLECTION_FEE', direction: 'DEBIT', amount: '30', related_ref: c.movementRef },
    ];
    assert.equal((await compareStatement(w, await exportStatement(w, day))).state, 'MATCHED');
    assert.deepEqual(await replay(w, taken, '30'), recorded(early));

    const r = await release(w, c, '1000');
    assert.deepEqual(await kinds(w.book), ['J02', 'J18', 'R18', 'J03', 'J04']);
    const [, , back, out, booked] = (await journals(w.book)).map((x) => x.journal_id) as [string, string, string, string, string];
    assert.equal(out, r.journal_id);
    assert.deepEqual([await lines(back), (await journalRow(back)).reverses_journal_id], [[['D', 'P110', '30'], ['C', 'M210', '30']], early]);
    assert.deepEqual(await lines(out), [['D', 'P100', '1000'], ['D', 'M210', '1000'], ['C', 'P110', '1000'], ['C', 'M200', '1000']]);
    assert.deepEqual(await lines(booked), [['D', 'M200', '30'], ['C', 'P100', '30']]);
    const b = await journalRow(booked);
    assert.deepEqual([b.reference_id, b.evidence_ref], [c.collectionId, taken.observation], 'under the evidence of the fee');
    assert.deepEqual(await nonZero(w.book), { P100: 970n, M200: 970n });
    assert.deepEqual(await stops(w.book), ['OPEN', []]);
    assert.deepEqual(await replay(w, taken, '30'), recorded(booked), 'a replay answers with the journal that is in force');
    assert.equal((await release(w, c, '1000')).replayed, true);
    assert.equal((await compareStatement(w, await exportStatement(w, day))).state, 'MATCHED');
    assert.equal((await kinds(w.book)).length, 5);
    await assertBookIntegrity(w.book);
  });

  test('takes the available money first, then the pending money of its own collection as far as it goes, and never that of '
     + 'another one', async () => {
    const { w } = await world();
    await prefund(w, '100');
    const [c, other] = [await collect(w, '1000', false), await collect(w, '500', false)];
    const kindOf = async (amount: string) => (await journalRow((await collectionFee(w, c, amount)).result.journal_id as string)).journal_kind;
    assert.deepEqual([await kindOf('100'), await kindOf('600'), await kindOf('400')], ['J04', 'J18', 'J18']);
    assert.deepEqual(await nonZero(w.book), { P110: 500n, M210: 500n });
    assert.deepEqual(await stops(w.book), ['OPEN', []]);
    const above = await collectionFee(w, c, '1');
    assert.equal(above.result.outcome, 'FEE_EXCEPTION');
    assert.deepEqual(await lines(above.result.journal_id as string), [['D', 'X900', '1'], ['C', 'X901', '1']]);
    assert.deepEqual(await stops(w.book), ['FROZEN', ['FEE_ABOVE_AVAILABLE']]);
    // All of its money went into fees: the release leaves nothing of it.
    await release(w, c, '1000');
    assert.deepEqual(await nonZero(w.book), { P110: 500n, M210: 500n, X900: 1n, X901: 1n });
    await release(w, other, '500');
    assert.deepEqual(await nonZero(w.book), { P100: 500n, M200: 500n, X900: 1n, X901: 1n });
    await assertBookIntegrity(w.book);
  });

  test('is corrected where it stands: within the pending money, to an exception and back, and to the available money once that '
     + 'covers it', async () => {
    const { w, f } = await world();
    const c = await collect(w, '1000', false);
    const taken = await collectionFee(w, c, '30');
    const early = taken.result.journal_id as string;
    const lower = await correct(w, f, taken, '20');
    assert.deepEqual(await lines(lower.fee_reversal_journal_id!), [['D', 'P110', '30'], ['C', 'M210', '30']]);
    assert.deepEqual(await lines(lower.corrected_fee_journal_id!), [['D', 'M210', '20'], ['C', 'P110', '20']]);
    const [o, n, x] = await Promise.all([early, lower.corrected_fee_journal_id!, lower.fee_reversal_journal_id!].map(journalRow));
    assert.deepEqual([n!.journal_kind, n!.reference_id, n!.reverses_journal_id], ['J18', c.collectionId, null]);
    assert.deepEqual([x!.journal_kind, x!.reference_id, x!.reverses_journal_id], ['R18', c.collectionId, early]);
    assert.ok([n!, x!].every((j) => j.occurred_at.getTime() === o!.occurred_at.getTime()), 'the original event time');
    assert.deepEqual(await nonZero(w.book), { P110: 980n, M210: 980n });
    // Exactly the money of the collection still covers it, and one more does not.
    await correct(w, f, taken, '1000');
    assert.deepEqual(await nonZero(w.book), {});
    const p = await proposeFee(f.makerA, await feeStatement(w, taken, '1001'));
    assert.equal(p.exception_amount, '1001');
    const above = await approveFee(f.checkerB, p);
    assert.deepEqual([above.corrected_fee_journal_id, await nonZero(w.book)], [null, { P110: 1000n, M210: 1000n, X900: 1001n, X901: 1001n }]);
    assert.deepEqual(await stops(w.book), ['FROZEN', ['FEE_ABOVE_AVAILABLE']]);
    const again = await correct(w, f, taken, '25');
    assert.equal((await journalRow(again.corrected_fee_journal_id!)).journal_kind, 'J18');
    assert.deepEqual(await nonZero(w.book), { P110: 975n, M210: 975n });
    await prefund(w, '500');
    const moved = await correct(w, f, taken, '40');
    assert.deepEqual([(await journalRow(moved.fee_reversal_journal_id!)).journal_kind, (await journalRow(moved.corrected_fee_journal_id!)).journal_kind],
      ['R18', 'J04']);
    assert.deepEqual(await nonZero(w.book), { P100: 460n, M200: 460n, P110: 1000n, M210: 1000n });
    await release(w, c, '1000');
    assert.deepEqual(await nonZero(w.book), { P100: 1460n, M200: 1460n });
    await assertBookIntegrity(w.book);
  });

  test('is corrected after the release like every other fee, also when it was corrected before', async () => {
    const { w, f } = await world();
    const c = await collect(w, '1000', false);
    const taken = await collectionFee(w, c, '30');
    await release(w, c, '1000');
    const booked = (await journals(w.book, 'J04'))[0]!.journal_id;
    const lower = await correct(w, f, taken, '20');
    assert.deepEqual([(await journalRow(lower.fee_reversal_journal_id!)).journal_kind, (await journalRow(lower.fee_reversal_journal_id!)).reverses_journal_id],
      ['R04', booked]);
    assert.deepEqual(await nonZero(w.book), { P100: 980n, M200: 980n });

    const d = await collect(w, '2000', false);
    await payout(w, { amount: '980', feeCap: '0' }); // nothing is available any more
    const second = await collectionFee(w, d, '30');
    await correct(w, f, second, '50');
    await release(w, d, '2000');
    const last = (await journals(w.book, 'J04')).at(-1)!.journal_id;
    assert.deepEqual(await replay(w, second, '50'), recorded(last));
    const right = await correct(w, f, second, '45');
    assert.equal((await journalRow(right.fee_reversal_journal_id!)).reverses_journal_id, last);
    assert.deepEqual(await nonZero(w.book), { P100: 1955n, M200: 1955n, P120: 980n, M220: 980n });
    assert.deepEqual(await stops(w.book), ['OPEN', []]);
    await assertBookIntegrity(w.book);
  });

  test('a correction that two people saw before the release is not approved after it', async () => {
    const { w, f } = await world();
    const c = await collect(w, '1000', false);
    const taken = await collectionFee(w, c, '30');
    const statement = await feeStatement(w, taken, '20');
    const p = await proposeFee(f.makerA, statement);
    await release(w, c, '1000');
    await rejectsWith(approveFee(f.checkerB, p), 'VR412', /was released after the proposal; propose again/);
    assert.deepEqual(await nonZero(w.book), { P100: 970n, M200: 970n });
    await approveFee(f.checkerB, await proposeFee(f.makerA, statement));
    assert.deepEqual(await nonZero(w.book), { P100: 980n, M200: 980n });
  });

  test('a collection is corrected with its fee on it, but not below it', async () => {
    const { w, f } = await world();
    const c = await collect(w, '1000', false);
    const low = await proposeAmount(w, f, c, '250');
    await collectionFee(w, c, '300');
    await rejectsWith(approveAmount(f, low), 'VR402', /fees of 300 are taken from the pending money of this collection, more than its corrected amount 250/);
    await rejectsWith(proposeAmount(w, f, c, '299'), 'VR402', /more than its corrected amount 299/);
    assert.deepEqual(await nonZero(w.book), { P110: 700n, M210: 700n });
    await approveAmount(f, await proposeAmount(w, f, c, '900'));
    assert.deepEqual(await nonZero(w.book), { P110: 600n, M210: 600n });
    await approveAmount(f, await proposeAmount(w, f, c, '300'));
    assert.deepEqual(await nonZero(w.book), {});
    await release(w, c, '300');
    assert.deepEqual([await nonZero(w.book), await stops(w.book)], [{}, ['OPEN', []]]);
    await assertBookIntegrity(w.book);
  });

  test('at the same time: two fees never take the same pending money, and a fee and the release end the same in either order', async () => {
    const { w } = await world();
    const c = await collect(w, '1000', false);
    const both = await Promise.all([collectionFee(w, c, '600'), collectionFee(w, c, '600')]);
    assert.deepEqual(both.map((x) => x.result.outcome).sort(), ['FEE_EXCEPTION', 'FEE_RECORDED']);
    assert.deepEqual(await nonZero(w.book), { P110: 400n, M210: 400n, X900: 600n, X901: 600n });

    const d = await world();
    const many = await Promise.all(Array.from({ length: 10 }, () => collect(d.w, '1000', false)));
    const r = await settle(many.flatMap((x) => [collectionFee(d.w, x, '30'), release(d.w, x, '1000')] as Promise<unknown>[]));
    assert.deepEqual(r.errors, []);
    assert.deepEqual(await nonZero(d.w.book), { P100: 9700n, M200: 9700n });
    assert.deepEqual(await stops(d.w.book), ['OPEN', []]);
    await assertBookIntegrity(d.w.book);
  });

  test('is checked at COMMIT, whoever writes it: only on pending money, and never more than there is', async () => {
    const { w } = await world();
    const [pending, released] = [await collect(w, '1000', false), await collect(w, '1000')];
    const post = (collection: string | null, amount: string) => admin.query(
      `SELECT vr.post_journal($1, $2, 'J18', $3, ARRAY['M210', 'P110'], ARRAY['D', 'C'], ARRAY[$4::numeric, $4::numeric], p_reference => $5)`,
      [w.tenant, w.book, `test:${uid()}`, amount, collection]);
    for (const [collection, amount] of [[released.collectionId, '1'], [null, '1']] as const) {
      await rejectsWith(post(collection, amount), 'VR500', /is not covered by the pending money of its collection/);
    }
    await collect(w, '5000', false);
    await rejectsWith(post(pending.collectionId, '1001'), 'VR500', /is not covered by the pending money of its collection/);
    await post(pending.collectionId, '1000');
    assert.deepEqual(await nonZero(w.book), { P100: 1000n, M200: 1000n, P110: 5000n, M210: 5000n });

    // A release that leaves a fee on the collection: the other pending money would have paid for it.
    const { w: v } = await world();
    const c = await collect(v, '700', false);
    await collectionFee(v, c, '30');
    await collect(v, '5000', false);
    await rejectsWith(admin.query(
      `WITH j AS (SELECT vr.post_journal('${v.tenant}', '${v.book}', 'J03', 'test:${uid()}', ARRAY['P100', 'M210', 'P110', 'M200'],
                                         ARRAY['D', 'D', 'C', 'C'], ARRAY[700, 700, 700, 700]::numeric[],
                                         p_reference => '${c.collectionId}') AS id)
       UPDATE vr.collection SET state = 'AVAILABLE', release_journal_id = j.id FROM j WHERE collection_id = '${c.collectionId}'`),
      'VR500', /does not match its journals \(credits in force 1, releases in force 1, left of its pending money -30, not matching: none\)/);
    await release(v, c, '700');
    assert.deepEqual(await nonZero(v.book), { P100: 670n, M200: 670n, P110: 5000n, M210: 5000n });
  });
});
