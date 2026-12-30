// The correction of a collection (0040): what a player paid was recorded with one amount, and the processor's statement
// shows another. Two people correct it, before or after its release, as linked reversals plus corrected journals at the
// original event times. More money becomes spendable only on release evidence, refunds follow the corrected amount, and
// one credit line is one fact.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  admin, assertBookIntegrity, behindTheTriggers, collect, collectedAmount, collectionStatement, dispatch, executed,
  financeFor, journals, lines, merchantWorld, nonZero, observe, outboxTypes, payout, person, prefund, proposeCorrection,
  rejectsWith, releaseEvidence, row, scalar, settle, sha, sleep, stopsAtCommit, uid, waitsForLock, type Collected,
  type CollectionProposal, type CorrectedCollection, type FinancePair, type MerchantWorld,
} from './harness.ts';
import type { Kernel } from '../../modules/finance/kernel.ts';

const REASON = 'the processor statement shows another amount';
const propose = (k: Kernel, c: Pick<Collected, 'collectionId'>, statement: string, release: string | null = null, ttl = 600) =>
  k.call<CollectionProposal>('propose_collection_correction', [c.collectionId, statement, release, REASON, ttl]);
const approve = (k: Kernel, p: Pick<CollectionProposal, 'proposal_id' | 'payload_digest'>) =>
  k.call<CorrectedCollection>('approve_collection_correction', [p.proposal_id, p.payload_digest]);
const refund = (w: MerchantWorld, c: Collected, amount: string) =>
  w.api.call<{ order_id: string; instruction_id: string; provider_execution_id: string }>('accept_refund',
    [`idem-${uid()}`, `refund-${uid()}`, c.collectionId, amount, '0']);
const journalRow = (id: string) => row<{ journal_kind: string; reverses_journal_id: string | null; reference_id: string;
  evidence_ref: string; occurred_at: Date; recorded_at: Date }>(
  'SELECT journal_kind, reverses_journal_id, reference_id, evidence_ref, occurred_at, recorded_at FROM vr.journal WHERE journal_id = $1', [id]);
const collectionRow = (id: string) => row<{ state: string; amount: string; credit_journal_id: string; release_journal_id: string | null }>(
  'SELECT state, amount::text, credit_journal_id, release_journal_id FROM vr.collection WHERE collection_id = $1', [id]);
const consumed = (proposal: string) =>
  scalar<number>('SELECT count(*)::int FROM vr.approval_consumption WHERE proposal_id = $1', [proposal]);
const world = async (): Promise<{ w: MerchantWorld; f: FinancePair }> => {
  const w = await merchantWorld();
  return { w, f: await financeFor(w.tenant) };
};

describe('corrections of a collection', () => {
  test('a released collection recorded too high is corrected by two people: corrected journals and linked reversals at the '
     + 'original event times, and refunds and replays follow', async () => {
    const { w, f } = await world();
    const c = await collect(w, '1000');
    const before = await collectionRow(c.collectionId);
    const statement = await collectionStatement(w, c, '900');
    // Before a correction, the contradicting statement cannot change the books.
    await rejectsWith(w.recon.call('recognize_collection', [statement]), 'VR409', /already recorded with different facts/);

    const p = await propose(f.makerA, c, statement);
    assert.deepEqual([p.collection_id, p.state, p.amount, p.corrected_amount], [c.collectionId, 'AVAILABLE', '1000', '900']);
    assert.deepEqual(await collectionRow(c.collectionId), before, 'a proposal changes nothing');
    const r = await approve(f.checkerB, p);
    assert.deepEqual([r.state, r.amount, r.corrected_amount], ['AVAILABLE', '1000', '900']);
    assert.deepEqual(await nonZero(w.book), { P100: 900n, M200: 900n });
    assert.deepEqual(await collectionRow(c.collectionId), { state: 'AVAILABLE', amount: '900',
      credit_journal_id: r.corrected_credit_journal_id, release_journal_id: r.corrected_release_journal_id });

    assert.deepEqual(await lines(r.corrected_credit_journal_id), [['D', 'P110', '900'], ['C', 'M210', '900']]);
    assert.deepEqual(await lines(r.credit_reversal_journal_id), [['D', 'M210', '1000'], ['C', 'P110', '1000']]);
    assert.deepEqual(await lines(r.corrected_release_journal_id!),
      [['D', 'P100', '900'], ['D', 'M210', '900'], ['C', 'P110', '900'], ['C', 'M200', '900']]);
    assert.deepEqual(await lines(r.release_reversal_journal_id!),
      [['D', 'P110', '1000'], ['D', 'M200', '1000'], ['C', 'P100', '1000'], ['C', 'M210', '1000']]);
    const originals = { J02: before.credit_journal_id, J03: before.release_journal_id! };
    for (const [kind, corrected, reversal, reversalKind] of [
      ['J02', r.corrected_credit_journal_id, r.credit_reversal_journal_id, 'R02'],
      ['J03', r.corrected_release_journal_id!, r.release_reversal_journal_id!, 'R03']] as const) {
      const [o, n, x] = await Promise.all([journalRow(originals[kind]), journalRow(corrected), journalRow(reversal)]);
      assert.deepEqual([n.journal_kind, n.reference_id, n.reverses_journal_id], [kind, c.collectionId, null]);
      assert.deepEqual([x.journal_kind, x.reference_id, x.reverses_journal_id], [reversalKind, corrected, originals[kind]]);
      for (const j of [n, x]) {
        assert.ok(j.occurred_at.getTime() === o.occurred_at.getTime(), 'the original event time');
        assert.ok(j.recorded_at > o.recorded_at, 'its own recording time');
        assert.equal(j.evidence_ref, statement);
      }
    }
    assert.ok((await outboxTypes(w.tenant)).includes('collection.corrected'));

    // Replays follow: the statement answers with the corrected journal, and the superseded evidence is refused.
    assert.deepEqual(await w.recon.call('recognize_collection', [statement]),
      { collection_id: c.collectionId, intent_id: null, journal_id: r.corrected_credit_journal_id, replayed: true });
    await rejectsWith(w.recon.call('recognize_collection', [c.credit]), 'VR409', /different facts/);
    await rejectsWith(w.recon.call('release_collection', [c.released]), 'VR422', /only in full/);
    assert.deepEqual(await w.recon.call('release_collection', [await releaseEvidence(w, c.movementRef, '900')]),
      { collection_id: c.collectionId, journal_id: r.corrected_release_journal_id, replayed: true });
    // Refunds follow: at most what the player paid.
    await rejectsWith(refund(w, c, '901'), 'VR402', /refundable remainder 900/);
    await refund(w, c, '900');

    // The merchant reads its corrections; another tenant reads none.
    const count = 'SELECT count(*)::int AS n FROM vr.collection_correction';
    assert.equal((await w.api.pool.query<{ n: number }>(count)).rows[0]!.n, 1);
    const other = await merchantWorld();
    assert.equal((await other.api.pool.query<{ n: number }>(count)).rows[0]!.n, 0);
    await assertBookIntegrity(w.book);
  });

  test('a collection that is not released is corrected up or down, and is then released at its corrected amount', async () => {
    const { w, f } = await world();
    for (const [first, shown] of [['1000', '900'], ['1000', '1200']] as const) {
      const c = await collect(w, first, false);
      const start = await nonZero(w.book);
      const r = await approve(f.checkerB, await propose(f.makerA, c, await collectionStatement(w, c, shown)));
      assert.deepEqual([r.state, r.corrected_release_journal_id, r.release_reversal_journal_id], ['PROVISIONAL', null, null]);
      const change = BigInt(shown) - BigInt(first);
      assert.deepEqual(await nonZero(w.book), { ...start, P110: start.P110! + change, M210: start.M210! + change },
        'nothing became spendable');
      await rejectsWith(refund(w, c, '1'), 'VR412', /confirmed accessible/);
      await rejectsWith(w.recon.call('release_collection', [await releaseEvidence(w, c.movementRef, first)]), 'VR422', /only in full/);
      await w.recon.call('release_collection', [await releaseEvidence(w, c.movementRef, shown)]);
      assert.equal((await collectionRow(c.collectionId)).amount, shown);
    }
    assert.deepEqual(await nonZero(w.book), { P100: 2100n, M200: 2100n });

    // A release after the proposal changes what the correction would do: it is proposed again.
    const c = await collect(w, '500', false);
    const p = await propose(f.makerA, c, await collectionStatement(w, c, '400'));
    await w.recon.call('release_collection', [await releaseEvidence(w, c.movementRef, '500')]);
    await rejectsWith(approve(f.checkerB, p), 'VR412', /corrected or released after the proposal/);
    assert.equal(await consumed(p.proposal_id), 0);
    await approve(f.checkerB, await propose(f.makerA, c, await collectionStatement(w, c, '400')));
    assert.deepEqual(await nonZero(w.book), { P100: 2500n, M200: 2500n });
    await assertBookIntegrity(w.book);
  });

  test('a released collection is raised only with verified release evidence for the corrected amount', async () => {
    const { w, f } = await world();
    const c = await collect(w, '900');
    const other = await collect(w, '1000');
    const statement = await collectionStatement(w, c, '1000');
    await rejectsWith(propose(f.makerA, c, statement), 'VR412', /raised only with release evidence for the corrected amount/);
    const about = /not about this collection at the corrected amount/;
    await rejectsWith(propose(f.makerA, c, statement, c.released), 'VR422', about);
    await rejectsWith(propose(f.makerA, c, statement, other.released), 'VR422', about);
    await rejectsWith(propose(f.makerA, c, statement, await releaseEvidence(w, c.movementRef, '1000', { asset: 'FIAT:PEN' })),
      'VR422', about);
    await rejectsWith(propose(f.makerA, c, statement, statement), 'VR422', /asserts COLLECTION_CREDIT, not COLLECTION_RELEASE/);
    await rejectsWith(propose(f.makerA, c, statement, await releaseEvidence(w, c.movementRef, '1000', { authenticity: 'UNVERIFIED' })),
      'VR412', /unverified evidence/);
    // A collection that is not released is not released by its correction either.
    const waiting = await collect(w, '900', false);
    await rejectsWith(propose(f.makerA, waiting, await collectionStatement(w, waiting, '1000'),
      await releaseEvidence(w, waiting.movementRef, '1000')), 'VR422', /not released; it is released by its own command/);

    const release = await releaseEvidence(w, c.movementRef, '1000');
    const p = await propose(f.makerA, c, statement, release);
    const r = await approve(f.checkerB, p);
    assert.deepEqual(await nonZero(w.book), { P100: 2000n, M200: 2000n, P110: 900n, M210: 900n });
    assert.equal((await journalRow(r.corrected_release_journal_id!)).evidence_ref, release);
    assert.deepEqual(await row('SELECT evidence_observation_id AS s, release_observation_id AS r FROM vr.collection_correction WHERE proposal_id = $1',
      [p.proposal_id]), { s: statement, r: release });
    assert.deepEqual(await w.recon.call('release_collection', [release]),
      { collection_id: c.collectionId, journal_id: r.corrected_release_journal_id, replayed: true });

    // A corrected collection is corrected in turn; release evidence may come with a lower amount too.
    const lower = await approve(f.checkerB, await propose(f.makerA, c, await collectionStatement(w, c, '950'),
      await releaseEvidence(w, c.movementRef, '950')));
    assert.equal((await journalRow(lower.credit_reversal_journal_id)).reverses_journal_id, r.corrected_credit_journal_id);
    assert.equal((await journalRow(lower.release_reversal_journal_id!)).reverses_journal_id, r.corrected_release_journal_id);
    assert.deepEqual(await nonZero(w.book), { P100: 1950n, M200: 1950n, P110: 900n, M210: 900n });
    await assertBookIntegrity(w.book);
  });

  test('a correction rests on a verified statement line about the same payment: its movement, currency and payer', async () => {
    const { w, f } = await world();
    const c = await collect(w, '1000');
    const refused = async (o: Parameters<typeof collectionStatement>[3], code: string, message: RegExp, amount = '900') =>
      rejectsWith(propose(f.makerA, c, await collectionStatement(w, c, amount, o)), code, message);
    await refused({ source: 'CALLBACK' }, 'VR422', /only from a statement line/);
    await refused({ authenticity: 'UNVERIFIED' }, 'VR412', /unverified evidence cannot correct a collection/);
    await refused({ movementRef: `collection-${uid()}` }, 'VR422', /another movement/);
    await refused({ asset: 'FIAT:PEN' }, 'VR422', /asset FIAT:PEN does not match book asset FIAT:GHS/);
    await refused({ payerRef: sha('another payer') }, 'VR422', /names another payer/);
    await refused({}, 'VR422', /nothing to correct/, '1000');
    await rejectsWith(propose(f.makerA, c, await releaseEvidence(w, c.movementRef, '900', { source: 'STATEMENT' })), 'VR422',
      /asserting the collection credit/);
    const statement = await collectionStatement(w, c, '900');
    await rejectsWith(f.makerA.call('propose_collection_correction', [c.collectionId, statement, null, 'x', 600]), 'VR422', /reason/);
    await rejectsWith(propose(f.makerA, c, statement, null, 0), 'VR422', /lifetime/);

    // Only in the caller's tenant: neither the collection nor the evidence of another.
    const other = await world();
    const theirs = await collect(other.w, '1000');
    await rejectsWith(propose(other.f.makerA, c, statement), 'VR403', /collection is not in the caller's scope/);
    await rejectsWith(propose(other.f.makerA, theirs, statement), 'VR403', /observation is not in the caller's scope/);

    // Each approval command consumes only its own action.
    const p = await propose(f.makerA, c, statement);
    await rejectsWith(f.checkerB.call('approve_prefund_correction', [p.proposal_id, p.payload_digest]), 'VR412',
      /COLLECTION_CORRECTION, not a prefund correction/);
    const q = await proposeCorrection(w, f.makerA);
    await rejectsWith(approve(f.checkerB, q), 'VR412', /PREFUND_CORRECTION, not a collection correction/);
    await rejectsWith(approve(other.f.checkerB, p), 'VR403', /proposal is not in the caller's scope/);
    assert.deepEqual([await consumed(p.proposal_id), await consumed(q.proposal_id)], [0, 0]);
    assert.equal(await collectedAmount(c.collectionId), '1000');
  });

  test('another person approves the exact digest, once, before it expires; a collection corrected since is proposed again', async () => {
    const { w, f } = await world();
    const c = await collect(w, '1000');
    const statement = await collectionStatement(w, c, '900');
    const p = await propose(f.makerA, c, statement);
    const second = await propose(f.makerA, c, statement);
    for (const k of [f.makerA, f.makerA2]) await rejectsWith(approve(k, p), 'VR428', /different people/);
    await rejectsWith(approve(f.checkerB, { ...p, payload_digest: '0'.repeat(64) }), 'VR409', /digest/);
    // Whatever the checker did not see is not approved: a proposal edited in the store no longer digests.
    for (const [column, value] of [['corrected_amount', '901'],
                                   ['release_observation_id', await releaseEvidence(w, c.movementRef, '900')],
                                   ['release_journal_id', null]] as const) {
      const was = await scalar(`SELECT ${column}::text FROM vr.approval_proposal WHERE proposal_id = $1`, [p.proposal_id]);
      const write = (v: unknown) => behindTheTriggers(`UPDATE vr.approval_proposal SET ${column} = $2 WHERE proposal_id = $1`, [p.proposal_id, v]);
      await write(value);
      await rejectsWith(approve(f.checkerB, p), 'VR409', /digest does not match/);
      await write(was);
    }
    const short = await propose(f.makerA, c, statement, null, 1);
    await sleep(1_100);
    await rejectsWith(approve(f.checkerB, short), 'VR410', /expired/);
    assert.equal(await collectedAmount(c.collectionId), '1000');

    await approve(f.checkerB, p);
    await rejectsWith(approve(f.checkerB, p), 'VR409', /already consumed/);
    await rejectsWith(approve(f.checkerB, second), 'VR412', /corrected or released after the proposal/);
    await rejectsWith(propose(f.makerA, c, statement), 'VR422', /nothing to correct/);
    assert.deepEqual([(await journals(w.book, 'R02')).length, (await journals(w.book, 'R03')).length], [1, 1]);
    await assertBookIntegrity(w.book);
  });

  test('a collection is not lowered below its refunds or below what is available; a refused approval stays open', async () => {
    const { w, f } = await world();
    await prefund(w, '5000');
    // There is enough money, but 600 of this payment is on its way back to the player.
    const c = await collect(w, '1000');
    const back = await refund(w, c, '600');
    const p = await propose(f.makerA, c, await collectionStatement(w, c, '500'));
    const held = await nonZero(w.book);
    await rejectsWith(approve(f.checkerB, p), 'VR402', /refunds of 600 are allocated from this collection, more than its corrected amount 500/);
    assert.deepEqual([await nonZero(w.book), await consumed(p.proposal_id)], [held, 0]);
    // Exactly what is allocated is enough, and nothing more is refunded.
    await approve(f.checkerB, await propose(f.makerA, c, await collectionStatement(w, c, '600')));
    await rejectsWith(refund(w, c, '1'), 'VR402', /refundable remainder 0/);
    await dispatch(w, back.instruction_id);
    await executed(w, back.provider_execution_id, '600');
    assert.deepEqual(await nonZero(w.book), { P100: 5000n, M200: 5000n });

    // The money of a collection may have gone out already: 400 is left of 1000, and 500 would have to go.
    const d = await world();
    const spent = await collect(d.w, '1000');
    const out = await payout(d.w, { amount: '600' });
    const q = await propose(d.f.makerA, spent, await collectionStatement(d.w, spent, '500'));
    await rejectsWith(approve(d.f.checkerB, q), 'VR402', /insufficient balance in (P100|M200) for this R03 journal/);
    assert.deepEqual([await consumed(q.proposal_id), await collectedAmount(spent.collectionId)], [0, '1000']);
    assert.deepEqual(await journals(d.w.book, 'R02'), [], 'a refused approval posts nothing');
    await d.w.api.call('cancel_order', [out.order_id]);
    await approve(d.f.checkerB, q);
    assert.deepEqual(await nonZero(d.w.book), { P100: 500n, M200: 500n });
    // What counts is the difference: with 200 of the 500 left, 100 less is still covered.
    await payout(d.w, { amount: '300' });
    await approve(d.f.checkerB, await propose(d.f.makerA, spent, await collectionStatement(d.w, spent, '400')));
    assert.equal((await nonZero(d.w.book)).M200, 100n);
    await assertBookIntegrity(w.book);
    await assertBookIntegrity(d.w.book);
  });

  test('a correction does not pass the execution gate: it applies while the tenant is paused and the perimeter is frozen', async () => {
    const { w, f } = await world();
    const c = await collect(w, '1000');
    const statement = await collectionStatement(w, c, '900');
    await executed(w, 'c0a80101-0000-4000-8000-000000000001', '50');  // An unknown debit freezes the perimeter.
    await w.ops.call('pause_tenant', ['statement review']);
    const before = await nonZero(w.book);
    await approve(f.checkerB, await propose(f.makerA, c, statement));
    assert.deepEqual(await nonZero(w.book), { ...before, P100: before.P100! - 100n, M200: before.M200! - 100n });
    await rejectsWith(refund(w, c, '1'), 'VR423');
    await assertBookIntegrity(w.book);
  });

  test('one credit line is one fact: another kind of credit or another payer is not a replay of it', async () => {
    const { w } = await world();
    const recorded = /already recorded with different facts/;
    const c = await collect(w, '500');
    const asPrefund = await observe(w, { source: 'STATEMENT', assertion: 'PREFUND_RECEIPT', amount: '500', movementRef: c.movementRef });
    await rejectsWith(w.recon.call('recognize_prefund', [asPrefund]), 'VR409', recorded);
    await rejectsWith(w.recon.call('recognize_collection', [await collectionStatement(w, c, '500', { payerRef: sha('another payer') })]),
      'VR409', recorded);
    const line = { movementRef: `prefund-${uid()}`, payerRef: sha('payer') };
    const deposit = await observe(w, { assertion: 'PREFUND_RECEIPT', amount: '700', movementRef: line.movementRef });
    await w.recon.call('recognize_prefund', [deposit]);
    await rejectsWith(w.recon.call('recognize_collection', [await collectionStatement(w, line, '700')]), 'VR409', recorded);
    // The same fact from another source still replays.
    for (const [command, obs] of [['recognize_prefund', deposit],
                                  ['recognize_collection', await collectionStatement(w, c, '500')]] as const) {
      assert.equal((await w.recon.call<{ replayed: boolean }>(command, [obs])).replayed, true);
    }
    assert.deepEqual(await nonZero(w.book), { P100: 1200n, M200: 1200n });
  });

  test('approvals at the same time correct a collection once, and a refund at the same time sees the corrected amount', async () => {
    const { w, f } = await world();
    const c = await collect(w, '1000');
    const statement = await collectionStatement(w, c, '900');
    const proposals = await Promise.all([0, 1, 2].map(() => propose(f.makerA, c, statement)));
    const { ok, errors } = await settle(proposals.flatMap((p) => [0, 1].map(() => approve(f.checkerB, p))));
    assert.equal(ok.length, 1);
    assert.ok(errors.length === 5 && errors.every((e) => e.code === 'VR409' || e.code === 'VR412'),
      `unexpected errors: ${errors.map((e) => `${e.code} ${e.message}`).join('; ')}`);
    assert.equal((await journals(w.book, 'R02')).length, 1);

    // Other money covers both, so only the collection itself says how much of it may go back.
    await prefund(w, '5000');
    const lower = await propose(f.makerA, c, await collectionStatement(w, c, '400'));
    const slow = await stopsAtCommit('finance', w.tenant, await person('finance-c'));
    try {
      const correcting = settle([approve(slow.k, lower)]);
      await Promise.race([slow.atCommit, correcting]);
      const refunding = settle([refund(w, c, '500')]);
      await waitsForLock(w.api);
      slow.release();
      assert.deepEqual((await correcting).errors, []);
      assert.deepEqual((await refunding).errors.map((e) => [e.code, /refundable remainder 400/.test(e.message)]), [['VR402', true]]);
    } finally {
      slow.release();
    }
    await assertBookIntegrity(w.book);
  });

  test('the tables refuse a collection that does not match its journals, whoever writes it', async () => {
    const { w, f } = await world();
    const c = await collect(w, '1000');
    const waiting = await collect(w, '300', false);
    const unmatched = /collection .* does not match its journals/;
    const set = (id: string, change: string) => admin.query(`UPDATE vr.collection SET ${change} WHERE collection_id = $1`, [id]);
    await rejectsWith(set(c.collectionId, 'amount = 900'), 'VR500', unmatched);
    await rejectsWith(set(waiting.collectionId, 'amount = 200'), 'VR500', unmatched);
    const theirs = await collectionRow(waiting.collectionId);
    await rejectsWith(set(c.collectionId, `credit_journal_id = '${theirs.credit_journal_id}'`), 'VR500', unmatched);
    await rejectsWith(set(c.collectionId, 'release_journal_id = NULL'), 'VR500', unmatched);
    await rejectsWith(set(waiting.collectionId, "state = 'AVAILABLE'"), 'VR500', unmatched);
    await rejectsWith(set(c.collectionId, "payer_ref = repeat('0', 64)"), 'VR500', /immutable columns/);

    // A raise of a released collection names its release evidence, and a correction is never edited.
    await approve(f.checkerB, await propose(f.makerA, c, await collectionStatement(w, c, '900')));
    const copy = (change: Record<string, unknown>) => admin.query(
      `INSERT INTO vr.collection_correction
       SELECT (jsonb_populate_record(x, $2::jsonb)).* FROM vr.collection_correction x WHERE x.collection_id = $1`,
      [c.collectionId, JSON.stringify(change)]);
    await rejectsWith(copy({ corrected_amount: 1100 }), '23514', /collection_correction_raise/);
    await rejectsWith(copy({ release_reversal_journal_id: null }), '23514', /collection_correction_release/);
    await rejectsWith(copy({}), '23505');
    await rejectsWith(admin.query('UPDATE vr.collection_correction SET corrected_amount = 1 WHERE collection_id = $1', [c.collectionId]),
      'VR500');
    await assertBookIntegrity(w.book);
  });
});
