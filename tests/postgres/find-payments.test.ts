// A payment is found by the name that somebody holds (0070). After every story of this repository each payment that the lists show is looked
// for by every name that it has (assertFound). Here are the stories of the search itself: which names there are, what is found by one that
// two payments have, and that nobody learns anything by asking for a name.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  adminFor, anotherAccount, apiKey, approveBatch, approveDestination, askPlayer, assertBookIntegrity, collect, collectionFee, commitBatch,
  copyDatabase, dispatch, dropDatabase, executed, financeFor, merchantWorld, observe, payout, prefund, proposeBatch, proposeReturn, provisioner,
  rejectsWith, reportReturn, reportSettlementReturn, resume, sha, uid, type Accepted, type Found, type MerchantWorld,
} from './harness.ts';

const find = async (w: MerchantWorld, name: string, k: Kernel = w.api): Promise<Found[]> =>
  (await k.call<{ payments: Found[] }>('find_payments', [name])).payments;
/** What was found, under the names that a test gives the payments. */
const seen = (found: Found[], made: Record<string, string>): string[] => found.map((x) => {
  const id = x.payment.order_id ?? x.payment.collection_id ?? x.payment.batch_id ?? x.payment.intent_id;
  return `${x.kind} ${Object.keys(made).find((k) => made[k] === id) ?? 'another'}: ${x.found_by.join(' ')}`;
});
/** The payment of a player that the processor calls by this name. */
const credit = async (w: MerchantWorld, movementRef: string, amount: string): Promise<string> =>
  (await w.recon.call<{ collection_id: string }>('recognize_collection',
    [await observe(w, { assertion: 'COLLECTION_CREDIT', amount, movementRef, payerRef: sha(`payer-${uid()}`) })])).collection_id;

describe('a payment is found by a name', { concurrency: 6 }, () => {
  test('a payout by the merchant\'s reference, by the processor\'s name for it, by each movement of its money, and by the ids of the kernel',
       async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '1000');
    const [ref, debit, cost, back] = [`order-${uid()}`, `exec-${uid()}`, `fee-${uid()}`, `back-${uid()}`];
    const p = await payout(w, { amount: '100', feeCap: '5', merchantRef: ref });
    const made = { p: p.order_id };
    for (const [name, by] of [[ref, 'REFERENCE'], [p.provider_execution_id, 'EXECUTION'], [p.order_id, 'ID'], [p.instruction_id, 'ID'],
                              [p.order_id.toUpperCase(), 'ID']] as const) {
      assert.deepEqual(seen(await find(w, name), made), [`PAYOUT p: ${by}`], name);
    }
    for (const name of [debit, cost, back]) assert.deepEqual(await find(w, name), []);
    await dispatch(w, p.instruction_id);
    await executed(w, p.provider_execution_id, '100', { movementRef: debit });
    await w.recon.call('recognize_fee', [await observe(w, { assertion: 'FEE', amount: '3', providerExecutionId: p.provider_execution_id, movementRef: cost })]);
    for (const name of [debit, cost]) assert.deepEqual(seen(await find(w, name), made), ['PAYOUT p: MOVEMENT']);
    const returned = await proposeReturn(w, f.makerA, { provider_execution_id: p.provider_execution_id, amount: '100', debit }, { movementRef: back });
    assert.deepEqual(seen(await find(w, back), made), ['PAYOUT p: MOVEMENT'], 'also before two people have decided on what came back');
    await f.checkerB.call('approve_payment_reversal', [returned.proposal_id, returned.payload_digest]);
    const [x] = await find(w, back);
    assert.deepEqual([x!.payment.returned, x!.book_id, x!.asset_id], ['100', w.book, 'FIAT:GHS']);
    await assertBookIntegrity(w.book);
  });

  test('the payment of a player by its credit and by what the processor took for it, and a refund of it by names of its own', async () => {
    const w = await merchantWorld();
    const c = await collect(w, '1000');
    const { movementRef: cost } = await collectionFee(w, c, '30');
    const r = await w.api.call<Accepted>('accept_refund', [`idem-${uid()}`, `refund-${uid()}`, c.collectionId, '400', '0']);
    const made = { c: c.collectionId, r: r.order_id };
    for (const [name, what] of [[c.movementRef, 'COLLECTION c: MOVEMENT'], [cost, 'COLLECTION c: MOVEMENT'], [c.collectionId, 'COLLECTION c: ID'],
                                [r.provider_execution_id, 'REFUND r: EXECUTION'], [r.order_id, 'REFUND r: ID']] as const) {
      assert.deepEqual(seen(await find(w, name), made), [what]);
    }
    await assertBookIntegrity(w.book);
  });

  test('a request to a player by the merchant\'s reference, by the processor\'s name for it and by its id (0073), and what came for it by the '
     + 'processor\'s name too', async () => {
    const w = await merchantWorld();
    const [ref, other] = [`request-${uid()}`, `request-${uid()}`];
    const [x, waits] = [await askPlayer(w, { ref }), await askPlayer(w, { ref: other })];
    await w.gateway.call('dispatch_collection', [x.intent_id, `send-${uid()}`]);
    const came: string[] = [];
    for (const movementRef of [`collection-${uid()}`, `collection-${uid()}`]) {
      came.push((await w.recon.call<{ collection_id: string }>('recognize_collection', [await observe(w, { assertion: 'COLLECTION_CREDIT', amount: '100',
        movementRef, payerRef: x.payer, providerExecutionId: x.provider_execution_id })])).collection_id);
    }
    const made = { it: x.intent_id, waits: waits.intent_id, first: came[0]!, second: came[1]! };
    assert.deepEqual(seen(await find(w, ref), made), ['REQUEST it: REFERENCE']);
    assert.deepEqual(seen(await find(w, x.provider_execution_id), made),
      ['COLLECTION second: EXECUTION', 'COLLECTION first: EXECUTION', 'REQUEST it: EXECUTION']);
    assert.deepEqual(seen(await find(w, x.intent_id), made), ['REQUEST it: ID']);
    assert.deepEqual([...seen(await find(w, other), made), ...seen(await find(w, waits.provider_execution_id), made)],
      ['REQUEST waits: REFERENCE', 'REQUEST waits: EXECUTION']);
    const [{ payment }] = await find(w, ref) as [Found];
    assert.deepEqual([payment.status, payment.received, payment.differs], ['PAID', '200', ['AMOUNT', 'SEVERAL']]);
    // A payout may have the same reference: they are different things of the merchant.
    await prefund(w, '500');
    const p = await payout(w, { amount: '10', merchantRef: ref });
    assert.deepEqual(seen(await find(w, ref), { ...made, p: p.order_id }), ['PAYOUT p: REFERENCE', 'REQUEST it: REFERENCE']);
    const stranger = await merchantWorld();
    for (const name of [ref, x.provider_execution_id, x.intent_id]) assert.deepEqual(await find(stranger, name), []);
    await assertBookIntegrity(w.book);
  });

  test('a settlement by the bank\'s name for a credit, by what came back of it, and by its lines', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '1000');
    const { destination_id } = await approveDestination(w, f);
    const batch = async (...amounts: string[]) => {
      const p = await proposeBatch(f.makerA, w.book, destination_id, amounts);
      await approveBatch(f.checkerB, p);
      return { id: p.proposal_id, lines: (await commitBatch(w.ops, p.proposal_id, p.payload_digest)).lines.map((l) => l.obligation_id) };
    };
    const [one, two] = [await batch('300', '200'), await batch('100')];
    const made = { one: one.id, two: two.id };
    // The bank shows one credit for lines of both.
    const bank = `bank-${uid()}`;
    const { receipt_id } = await w.recon.call<{ receipt_id: string }>('register_bank_receipt',
      [await observe(w, { source: 'BANK', assertion: 'BANK_CREDIT', amount: '400', movementRef: bank })]);
    assert.deepEqual(await find(w, bank), [], 'nobody has said yet what it pays');
    for (const [line, amount] of [[one.lines[0]!, '300'], [two.lines[0]!, '100']] as const) {
      await w.recon.call('allocate_receipt', [receipt_id, line, amount, `alloc-${uid()}`]);
    }
    assert.deepEqual(seen(await find(w, bank), made), ['SETTLEMENT two: BANK', 'SETTLEMENT one: BANK'], 'the newest first');
    const back = `back-${uid()}`;
    await reportSettlementReturn(w, one.lines[1]!, '200', { movementRef: back });
    for (const [name, by] of [[back, 'MOVEMENT'], [one.lines[1]!, 'ID'], [one.id, 'ID']] as const) {
      assert.deepEqual(seen(await find(w, name), made), [`SETTLEMENT one: ${by}`]);
    }
    await assertBookIntegrity(w.book);
  });

  test('one name may belong to several payments, and one payment may have a name twice', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const first = await payout(w, { amount: '100' });
    // The merchant calls its next payment as the processor calls the first one, and the processor calls the debit of it the same again.
    const second = await payout(w, { amount: '200', merchantRef: first.provider_execution_id });
    await dispatch(w, second.instruction_id);
    await executed(w, second.provider_execution_id, '200', { movementRef: first.provider_execution_id });
    const made = { first: first.order_id, second: second.order_id };
    assert.deepEqual(seen(await find(w, first.provider_execution_id), made), ['PAYOUT second: MOVEMENT REFERENCE', 'PAYOUT first: EXECUTION']);
    // Two accounts of the merchant are two numberings of a processor.
    const other = await anotherAccount(w, { asset: 'FIAT:PEN' });
    const ref = `credit-${uid()}`;
    const [here, there] = [await credit(w, ref, '10'), await credit(other, ref, '20')];
    const found = await find(w, ref);
    assert.deepEqual(seen(found, { here, there }), ['COLLECTION there: MOVEMENT', 'COLLECTION here: MOVEMENT']);
    assert.deepEqual(found.map((x) => [x.book_id, x.asset_id]), [[other.book, 'FIAT:PEN'], [w.book, 'FIAT:GHS']]);
    // What was taken for one of them names its credit, and so not the other one.
    const { movementRef: cost } = await collectionFee(w, { movementRef: ref }, '1');
    assert.deepEqual(seen(await find(w, cost), { here, there }), ['COLLECTION here: MOVEMENT']);
    for (const book of [w.book, other.book]) await assertBookIntegrity(book);
  });

  test('nothing is found by a part of a name, by one that no payment has, and by what finance has rejected', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '1000');
    const [ref, debit, back] = [`Order-${uid()}`, `exec-${uid()}`, `back-${uid()}`];
    const p = await payout(w, { amount: '100', merchantRef: ref });
    const others = { 'its beginning': ref.slice(0, -1), 'in small letters': ref.toLowerCase(), 'behind a space': ` ${ref}`, 'any end': `${ref}%`,
                     'anything': '%', 'any letters': '_'.repeat(ref.length), 'an unknown name': uid(), 'an account': w.book, 'a merchant': w.tenant };
    for (const [what, name] of Object.entries(others)) assert.deepEqual(await find(w, name), [], what);
    await dispatch(w, p.instruction_id);
    await executed(w, p.provider_execution_id, '100', { movementRef: debit });
    const { reversal_id } = await reportReturn(w, { provider_execution_id: p.provider_execution_id, amount: '100', debit }, { movementRef: back });
    assert.equal((await find(w, back)).length, 1);
    await f.makerA.call('reject_reversal_evidence', [reversal_id, 'the processor took it back']);
    assert.deepEqual(await find(w, back), []);
    await assertBookIntegrity(w.book);
  });

  test('a merchant finds its own, with a key that may read, and learns nothing of another merchant', async () => {
    const [w, stranger] = [await merchantWorld(), await merchantWorld()];
    await prefund(stranger, '1000');
    const ref = `order-${uid()}`;
    const theirs = await payout(stranger, { amount: '100', merchantRef: ref });
    const c = await collect(stranger, '500');
    for (const name of [ref, theirs.order_id, theirs.instruction_id, theirs.provider_execution_id, c.collectionId, c.movementRef]) {
      assert.equal((await find(stranger, name)).length, 1);
      assert.deepEqual(await find(w, name), []);
    }
    await rejectsWith(find(w, ref, await apiKey(w.tenant, ['payout'])), 'VR403');
    for (const k of [w.recon, w.evidence, w.gateway, w.ops]) await rejectsWith(find(w, ref, k), '42501');
    for (const name of ['', 'x'.repeat(201)]) await rejectsWith(find(w, name), 'VR422', /1-200 characters/);
    await rejectsWith(w.api.call('find_payments', [null]), 'VR422', /1-200 characters/);
  });
});

describe('after a restore', () => {
  test('nobody says that there is no such payment before the merchant has resumed: the restored books may lack it', async () => {
    const database = await copyDatabase('vr_names');
    try {
      const w = await merchantWorld({ database });
      const c = await collect(w, '500');
      const prov = await provisioner(database);
      const { recovery_id } = await prov.call<{ recovery_id: string }>('prov_begin_recovery', [`drill-${uid()}`]);
      for (const name of [c.movementRef, uid()]) await rejectsWith(find(w, name), 'VR423', /nobody knows which payment has this name until/);
      await prov.call('prov_complete_recovery_inventory', [recovery_id, 0]);
      await resume(w, await financeFor(w.tenant, database));
      assert.deepEqual([(await find(w, c.movementRef)).length, await find(w, uid())], [1, []]);
      await assertBookIntegrity(w.book, adminFor(database));
    } finally {
      await dropDatabase(database);
    }
  });
});
