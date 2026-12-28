// What waits for a merchant itself, and what is on its way to its bank (0060), after the foundation's "Merchant home answers: ...
// which payments need my action; what is due in settlement; ...". The payments are those that the queue of operations gives to the
// merchant, by the same rule: after every test of this repository the harness asks with the merchant's own key and holds the answer
// against that queue and against the money that is settling (assertMerchantWork). These tests are about what the merchant is told, and
// that it can act on it without asking for anything else.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  adminFor, anotherAccount, apiKey, approveBatch, assertBookIntegrity, beneficiary, collect, commitBatch, commitSettlement, copyDatabase,
  dispatch, dropDatabase, executed, financeFor, merchantWorld, observe, payout, person, prefund, proposeBatch, provisioner, readJson,
  rejectsWith, resume, reviewOf, scalar, settlementDestination, settlementFinance, sha, sleep, uid,
  type Accepted, type MerchantWork, type MerchantWorld,
} from './harness.ts';

type Words = Record<string, string>;
const CONTRACT = readJson<{ book: Words; payment: Words; settlement: Words; next_action: Record<string, { commands: string[] }> }>(
  'contracts/merchant-work.json');
const HOUR = 3_600_000;

/** The merchant's own answer. It says what the contract says that it does, no less and no more. */
async function work(w: MerchantWorld, o: { limit?: number; k?: Kernel } = {}): Promise<MerchantWork[]> {
  const { as_of, books, ...rest } = await (o.k ?? w.api).call<{ as_of: string; books: MerchantWork[] }>(
    'merchant_work', o.limit === undefined ? {} : { p_limit: o.limit });
  assert.match(as_of, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.deepEqual(rest, {});
  assert.ok(!books.includes(null as never), 'the answer keeps a place for an account that this key may not see');
  const keys = (x: object) => Object.keys(x).sort();
  for (const b of books) {
    assert.deepEqual(keys(b), keys(CONTRACT.book));
    for (const p of b.payments) {
      assert.deepEqual(keys(p), keys(CONTRACT.payment));
      assert.ok(Object.hasOwn(CONTRACT.next_action, p.next_action), `${p.next_action} is not in the contract`);
    }
    for (const s of b.settlements) assert.deepEqual(keys(s), keys(CONTRACT.settlement));
  }
  return books;
}
const only = async (w: MerchantWorld, o: Parameters<typeof work>[1] = {}): Promise<MerchantWork> => {
  const books = await work(w, o);
  assert.deepEqual(books.map((b) => b.book_id), [w.book]);
  return books[0]!;
};
/** A merchant whose payouts from 500 on wait for a checker. */
const reviewed = () => merchantWorld({ payoutReview: { from: '500', newBeneficiaryFrom: '500' } });

describe('what waits for the merchant', () => {
  test('a payment that needs a checker comes with what the checker\'s commands take, and is gone when it is decided', async () => {
    const w = await reviewed();
    await prefund(w, '10000');
    const checker = await apiKey(w.tenant, ['checker', 'read'], await person('checker'));
    await payout(w, { amount: '499' }); // nobody has to look at it
    const nothing = await only(w);
    assert.deepEqual([nothing.payments, nothing.more_payments, nothing.settlements, nothing.more_settlements], [[], 0, [], 0]);

    const landlord = sha(`wallet-${uid()}`);
    const { beneficiary_version_id: to } = await w.api.call<{ beneficiary_version_id: string }>(
      'register_beneficiary', ['MTN_MOMO_GH', landlord]);
    const rent = await payout(w, { amount: '600', feeCap: '7', merchantRef: 'rent-1', beneficiary: to });
    const fine = await payout(w, { amount: '700', merchantRef: 'fine-1' });
    const [first, second, ...others] = (await only(w, { k: checker })).payments;
    assert.equal(others.length, 0);
    const { waits_since, until, payload_digest, ...said } = first!;
    assert.deepEqual(said, {
      order_id: rent.order_id, merchant_ref: 'rent-1', direction: 'PAYOUT', amount: '600', fee_cap: '7', method: 'MTN_MOMO_GH',
      destination_digest: landlord, next_action: 'APPROVE', instruction_id: rent.instruction_id,
      review: reviewOf('high_value', 'new_beneficiary'),
    });
    assert.deepEqual(rent.review, first!.review);
    assert.ok(Math.abs(Date.parse(until) - Date.parse(waits_since) - 900_000) < 1_000, 'not the hold that the payment was accepted with');

    // Nothing but the answer is needed to decide.
    await checker.call('approve_payout', [first!.instruction_id, payload_digest]);
    await checker.call('reject_payout', [second!.instruction_id, second!.payload_digest, 'nobody ordered this']);
    assert.equal(second!.merchant_ref, 'fine-1');
    assert.deepEqual((await only(w)).payments, []);
    await dispatch(w, rent.instruction_id);
    const { execution_status } = await w.api.call<{ execution_status: string }>('payment_status', [fine.order_id]);
    assert.equal(execution_status, 'CANCELLED');
    await assertBookIntegrity(w.book);
  });

  test('the one whose hold ends first comes first, a hold that has ended waits for nobody, and a short answer says what it leaves out',
    async () => {
      const w = await reviewed();
      await prefund(w, '10000');
      const [long, short, middle, over] = [
        await payout(w, { amount: '900', holdSeconds: 900 }), await payout(w, { amount: '500', holdSeconds: 300 }),
        await payout(w, { amount: '700', holdSeconds: 600 }), await payout(w, { amount: '800', holdSeconds: 1 }),
      ];
      await sleep(1_100);
      const orders = (b: MerchantWork) => b.payments.map((p) => p.order_id);
      const all = await only(w);
      assert.deepEqual([orders(all), all.more_payments], [[short.order_id, middle.order_id, long.order_id], 0]);
      const two = await only(w, { limit: 2 });
      assert.deepEqual([orders(two), two.more_payments], [[short.order_id, middle.order_id], 1]);
      assert.equal(orders(all).includes(over.order_id), false);
      await assertBookIntegrity(w.book);
    });

  test('a payment that can no longer go out waits to be cancelled, and is gone when it is', async () => {
    const w = await merchantWorld();
    await prefund(w, '10000');
    const to = await beneficiary(w);
    const first = await payout(w, { amount: '100', beneficiary: to });
    await w.api.call('cancel_order', [first.order_id]);
    const second = await w.api.call<Accepted>(
      'accept_payout', [`idem-${uid()}`, `ref-${uid()}`, w.book, '100', '0', to, 900, first.order_id]);
    assert.deepEqual((await only(w)).payments, []);
    // The first one was paid after all.
    await executed(w, first.provider_execution_id, '100');
    const told = (await only(w)).payments.map((p) => [p.order_id, p.next_action, p.review]);
    assert.deepEqual(told, [[second.order_id, 'CANCEL', null]]);
    await w.api.call('cancel_order', [second.order_id]);
    assert.deepEqual((await only(w)).payments, []);
    await assertBookIntegrity(w.book);
  });

  test('every account has a list of its own, and nobody else\'s payments are in it', async () => {
    const w = await reviewed();
    const stranger = await reviewed();
    const second = await anotherAccount(w);
    await prefund(w, '1000');
    await prefund(stranger, '1000');
    const [mine, theirs] = [await payout(w, { amount: '500' }), await payout(stranger, { amount: '500' })];
    const { batch_id } = await commitSettlement(w, '40');
    const lists = async (x: MerchantWorld, accounts: string[]) => {
      const books = await work(x);
      assert.equal(books.length, accounts.length, 'the answer does not have one list for each account of the merchant');
      return accounts.map((id) => books.filter((b) => b.book_id === id)
        .flatMap((b) => [...b.payments.map((p) => p.order_id), ...b.settlements.map((s) => s.batch_id)]));
    };
    assert.deepEqual(await lists(w, [w.book, second.book]), [[mine.order_id, batch_id], []]);
    assert.deepEqual(await lists(stranger, [stranger.book]), [[theirs.order_id]]);
    for (const x of [w, second, stranger]) await assertBookIntegrity(x.book);
  });
});

describe('what is on its way to the merchant\'s bank', () => {
  test('what was sent, what of it has arrived, and whether the rest is late; the one that is due first comes first', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const fin = await settlementFinance(w);
    const { destination_id } = await settlementDestination(w);
    const batch = async (amounts: string[], dueAt: Date) => {
      const p = await proposeBatch(fin.makerA, w.book, destination_id, amounts, { dueAt });
      await approveBatch(fin.checkerB, p);
      return { ...p, commit: () => commitBatch(w.ops, p.proposal_id, p.payload_digest) };
    };
    const now = Date.now();
    const [later, late, waiting] = [await batch(['70', '30'], new Date(now + HOUR)), await batch(['50'], new Date(now - HOUR)),
                                    await batch(['60'], new Date(now + 2 * HOUR))];
    assert.deepEqual((await only(w)).settlements, [], 'nothing has left for the bank yet');
    const { lines } = await later.commit();
    await late.commit();
    const short = (b: MerchantWork) => b.settlements.map((s) => [s.batch_id, s.total, s.arrived, s.outstanding, s.overdue]);
    assert.deepEqual(short(await only(w)), [[late.proposal_id, '50', '0', '50', true], [later.proposal_id, '100', '0', '100', false]]);

    const arrives = async (amount: string, obligation: string) => {
      const { receipt_id } = await w.recon.call<{ receipt_id: string }>('register_bank_receipt',
        [await observe(w, { source: 'BANK', assertion: 'BANK_CREDIT', amount, movementRef: `bank-${uid()}` })]);
      await w.recon.call('allocate_receipt', [receipt_id, obligation, amount, `allocate-${uid()}`]);
    };
    await arrives('70', lines[0]!.obligation_id);
    const some = await only(w, { limit: 1 });
    assert.deepEqual([short(some), some.more_settlements], [[[late.proposal_id, '50', '0', '50', true]], 1]);
    assert.deepEqual(short(await only(w))[1], [later.proposal_id, '100', '70', '30', false]);
    await arrives('30', lines[1]!.obligation_id);
    assert.deepEqual((await only(w)).settlements.map((s) => s.batch_id), [late.proposal_id]);
    assert.equal(await scalar('SELECT state FROM vr.settlement_batch WHERE batch_id = $1', [waiting.proposal_id]), 'APPROVED');
    await assertBookIntegrity(w.book);
  });
});

describe('who may ask', () => {
  test('a key of the merchant that may read, and nobody else; what it is asked has to make sense', async () => {
    const w = await merchantWorld();
    await only(w, { k: await apiKey(w.tenant, ['read']) });
    await rejectsWith(work(w, { k: await apiKey(w.tenant, ['payout']) }), 'VR403', /scopes do not include read/);
    for (const k of [w.ops, w.recon, w.gateway]) await rejectsWith(work(w, { k }), '42501');
    for (const limit of [0, 1001, null]) {
      await rejectsWith(w.api.call('merchant_work', { p_limit: limit }), 'VR422', /1-1000/);
    }
  });

  test('after a restore nobody knows what waits before the merchant has resumed', async () => {
    const database = await copyDatabase('vr_home');
    const db = adminFor(database);
    try {
      const w = await merchantWorld({ database });
      await prefund(w, '1000');
      const p = await payout(w, { amount: '100', holdSeconds: 600 });
      const c = await collect(w, '300');
      const refund = await w.api.call<Accepted>('accept_refund', [`idem-${uid()}`, `refund-${uid()}`, c.collectionId, '50', '0']);
      const prov = await provisioner(database);
      const { recovery_id } = await prov.call<{ recovery_id: string }>(
        'prov_begin_recovery', ['primary lost; restored from the last backup']);
      await rejectsWith(work(w), 'VR423', /has not resumed since a recovery/);
      await prov.call('prov_complete_recovery_inventory', [recovery_id, 0]);
      await rejectsWith(work(w), 'VR423', /has not resumed since a recovery/);
      await resume(w, await financeFor(w.tenant, database));
      // They were authorized before the restore, so they can only be cancelled. A refund names no payee: it goes back to whoever paid.
      const told = (await only(w)).payments.map((x) => [x.order_id, x.direction, x.next_action, x.method, x.destination_digest === null]);
      assert.deepEqual(told,
                       [[p.order_id, 'PAYOUT', 'CANCEL', 'MTN_MOMO_GH', false], [refund.order_id, 'REFUND', 'CANCEL', null, true]]);
      await assertBookIntegrity(w.book, db);
    } finally {
      await dropDatabase(database);
    }
  });
});
