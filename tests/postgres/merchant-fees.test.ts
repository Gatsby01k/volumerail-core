// What the processor's fees of a period came to (0061), after the foundation's "Merchant home answers: ... what fees have I incurred?".
// After every test of this repository the harness holds what the kernel adds up for each day against the journals (assertFees). These
// tests are about what the merchant is told.

import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  adminFor, anotherAccount, apiKey, assertBookIntegrity, behindTheTriggers, collect, collectionFee, copyDatabase, dispatch, dropDatabase,
  executed, fee, feeStatement, financeFor, merchantWorld, payoutFee, prefund, provisioner, readJson, rejectsWith, releaseEvidence, resume,
  sleep, uid, type Accepted, type FeeProposal, type FinancePair, type MerchantWorld, type RecordedFee,
} from './harness.ts';

type Words = Record<string, string>;
const CONTRACT = readJson<{ answer: Words; book: Words; day: Words }>('contracts/merchant-fees.json');
interface Fees { payouts: string; refunds: string; collections: string; total: string }
interface BookFees extends Fees { book_id: string; asset_id: string; days: (Fees & { day: string })[] }

const DAY = 86_400_000;
const daysAgo = (n: number): string => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);
const today = (): string => daysAgo(0);
/** How many days ago that was. What a test shows is the same on whatever day it runs. */
const ago = (day: string): number => (Date.parse(today()) - Date.parse(day)) / DAY;
// These tests speak of days, so none begins in the last half minute of one.
before(async () => { if (DAY - Date.now() % DAY < 30_000) await sleep(DAY - Date.now() % DAY); });

/** The merchant's own answer. It says what the contract says that it does, no less and no more, and its days add up to the period. */
async function fees(w: MerchantWorld, o: { from?: string; to?: string; k?: Kernel } = {}): Promise<BookFees[]> {
  const { from = today(), to = today() } = o;
  const keys = (x: object) => Object.keys(x).sort();
  const answer = await (o.k ?? w.api).call<{ as_of: string; from: string; to: string; books: BookFees[] }>('merchant_fees', [from, to]);
  assert.deepEqual(keys(answer), keys(CONTRACT.answer));
  assert.match(answer.as_of, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.deepEqual([answer.from, answer.to], [from, to]);
  const { books } = answer;
  for (const b of books) {
    assert.deepEqual(keys(b), keys(CONTRACT.book));
    for (const d of b.days) assert.deepEqual(keys(d), keys(CONTRACT.day));
    for (const part of ['payouts', 'refunds', 'collections', 'total'] as const) {
      assert.equal(String(b.days.reduce((s, d) => s + BigInt(d[part]), 0n)), b[part], part);
    }
    for (const x of [b, ...b.days]) assert.equal(String(BigInt(x.payouts) + BigInt(x.refunds) + BigInt(x.collections)), x.total);
  }
  return books;
}
/** Payouts, refunds, collections of the only account. */
const parts = async (w: MerchantWorld, o: Parameters<typeof fees>[1] = {}): Promise<string[]> => {
  const books = await fees(w, o);
  assert.deepEqual(books.map((b) => b.book_id), [w.book]);
  return [books[0]!.payouts, books[0]!.refunds, books[0]!.collections];
};

/** The processor's statement shows another amount, and two people correct the fee to it (0041). */
async function correct(w: MerchantWorld, f: FinancePair, recorded: RecordedFee, amount: string): Promise<void> {
  const p = await f.makerA.call<FeeProposal>('propose_fee_correction',
    [await feeStatement(w, recorded, amount), 'the statement shows another fee', 600]);
  await f.checkerB.call('approve_fee_correction', [p.proposal_id, p.payload_digest]);
}
/** What the books have done so far happened some days ago. */
async function letDaysPass(w: MerchantWorld, days: number): Promise<void> {
  await behindTheTriggers(`UPDATE vr.journal SET occurred_at = occurred_at - make_interval(days => $2),
                                                 recorded_at = recorded_at - make_interval(days => $2) WHERE book_id = $1`, [w.book, days]);
  // Far away first, or a day meets the one before it, which has not moved yet.
  for (const by of [days + 10_000, -10_000]) {
    await behindTheTriggers('UPDATE vr.fee_day SET day = day - $2::int WHERE book_id = $1', [w.book, by]);
  }
}

describe('what the processor took', { concurrency: 3 }, () => {
  test('is added up by what it was for; what it took above the cap of a payment is not in it, and neither is what it did not take of a cap',
    async () => {
      const w = await merchantWorld();
      await prefund(w, '10000');
      assert.deepEqual((await fees(w))[0]!.days, []);
      await payoutFee(w, { amount: '100', feeCap: '5', fee: '3' });
      await payoutFee(w, { amount: '200', feeCap: '5', fee: '5' });
      const c = await collect(w, '1000');
      await collectionFee(w, c, '4');
      const back = await w.api.call<Accepted>('accept_refund', [`idem-${uid()}`, `refund-${uid()}`, c.collectionId, '50', '2']);
      await dispatch(w, back.instruction_id);
      await executed(w, back.provider_execution_id, '50');
      assert.deepEqual(await parts(w), ['8', '0', '4'], 'nobody has said yet what the refund costs');
      await fee(w, back.provider_execution_id, '1');
      assert.deepEqual(await parts(w), ['8', '1', '4']);
      const above = await payoutFee(w, { amount: '300', feeCap: '10', fee: '17' });
      assert.equal(above.result.outcome, 'FEE_ABOVE_CAP');
      assert.deepEqual(await parts(w), ['18', '1', '4']);
      await assertBookIntegrity(w.book);
    });

  test('a fee that was taken from pending money counts once, on the day on which it was taken', async () => {
    const w = await merchantWorld();
    const c = await collect(w, '1000', false);
    await collectionFee(w, c, '30');
    await letDaysPass(w, 2);
    await w.recon.call('release_collection', [await releaseEvidence(w, c.movementRef, '1000')]);
    assert.deepEqual(await parts(w, { from: daysAgo(2) }), ['0', '0', '30']);
    assert.deepEqual(await parts(w, { from: daysAgo(1) }), ['0', '0', '0']);
    await assertBookIntegrity(w.book);
  });

  test('what is said of a day that has passed does not change: a correction counts on its own day', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '1000');
    const taken = await payoutFee(w, { amount: '100', feeCap: '50', fee: '40' });
    await letDaysPass(w, 3);
    const then = { from: daysAgo(3), to: daysAgo(3) };
    assert.deepEqual(await parts(w, then), ['40', '0', '0']);
    await correct(w, f, taken, '30');
    assert.deepEqual([await parts(w, then), await parts(w), await parts(w, { from: daysAgo(3) })],
                     [['40', '0', '0'], ['-10', '0', '0'], ['30', '0', '0']]);
    await assertBookIntegrity(w.book);
  });

  test('a period has its first and its last day in it, and a day without a fee is not told', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    for (const amount of ['1', '2', '4']) {
      await payoutFee(w, { amount: '10', feeCap: '5', fee: amount });
      await letDaysPass(w, 2);
    }
    const days = async (from: number, to: number) =>
      (await fees(w, { from: daysAgo(from), to: daysAgo(to) }))[0]!.days.map((d) => [ago(d.day), d.payouts]);
    assert.deepEqual(await days(6, 2), [[6, '1'], [4, '2'], [2, '4']]);
    assert.deepEqual(await days(5, 3), [[4, '2']]);
    assert.deepEqual(await days(3, 3), []);
    await assertBookIntegrity(w.book);
  });

  test('each account has fees of its own, and nobody else\'s are in the answer', async () => {
    const [w, stranger] = [await merchantWorld(), await merchantWorld()];
    const second = await anotherAccount(w);
    for (const x of [w, stranger]) await prefund(x, '1000');
    await payoutFee(w, { amount: '100', feeCap: '5', fee: '3' });
    await payoutFee(stranger, { amount: '100', feeCap: '5', fee: '4' });
    const told = async (x: MerchantWorld, accounts: string[]) => {
      const books = await fees(x);
      assert.equal(books.length, accounts.length, 'the answer does not tell of each account of the merchant once');
      return accounts.map((id) => books.find((b) => b.book_id === id)?.total);
    };
    assert.deepEqual([await told(w, [w.book, second.book]), await told(stranger, [stranger.book])], [['3', '0'], ['4']]);
    for (const x of [w, second, stranger]) await assertBookIntegrity(x.book);
  });
});

describe('who may ask', () => {
  test('a key of the merchant that may read, and nobody else; a period has a first and a last day and at most 366 days', async () => {
    const w = await merchantWorld();
    await fees(w, { k: await apiKey(w.tenant, ['read']) });
    await rejectsWith(fees(w, { k: await apiKey(w.tenant, ['payout']) }), 'VR403', /scopes do not include read/);
    for (const k of [w.ops, w.recon, w.gateway]) await rejectsWith(fees(w, { k }), '42501');
    await fees(w, { from: '2028-01-01', to: '2028-12-31' });
    for (const [from, to] of [['2027-01-01', '2028-01-02'], ['2027-01-02', '2027-01-01'], [null, '2027-01-01'], ['2027-01-01', null],
                              ['-infinity', '2027-01-01'], ['2027-01-01', 'infinity']]) {
      await rejectsWith(w.api.call('merchant_fees', [from, to]), 'VR422', /at most 366 days/);
    }
  });

  test('after a restore nobody knows what the fees came to before the merchant has resumed', async () => {
    const database = await copyDatabase('vr_fees');
    try {
      const w = await merchantWorld({ database });
      await prefund(w, '1000');
      await payoutFee(w, { amount: '100', feeCap: '5', fee: '3' });
      const longAgo = { from: '2026-01-01', to: '2026-01-31' };
      const prov = await provisioner(database);
      const { recovery_id } = await prov.call<{ recovery_id: string }>(
        'prov_begin_recovery', ['primary lost; restored from the last backup']);
      await rejectsWith(fees(w, longAgo), 'VR423', /has not resumed since a recovery/);
      await prov.call('prov_complete_recovery_inventory', [recovery_id, 0]);
      await rejectsWith(fees(w, longAgo), 'VR423', /has not resumed since a recovery/);
      await resume(w, await financeFor(w.tenant, database));
      assert.deepEqual(await parts(w), ['3', '0', '0']);
      await assertBookIntegrity(w.book, adminFor(database));
    } finally {
      await dropDatabase(database);
    }
  });
});
