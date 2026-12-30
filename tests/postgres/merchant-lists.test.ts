// What became of a player's payment and of a settlement, and the payments of an account page by page (0063).
//   - A payment is not reduced to one word: whether its money is released, what it cost, what was given back of it and what the processor's
//     statements say of it are told apart.
//   - Each line of a settlement says for itself what left, what arrived, what came back and what is outstanding.
//   - The pages of a list show each payment once, the newest first, whatever comes in between.
//   - An answer is of one moment, and only about what is the caller's.
//
// assertBookIntegrity holds the same answers against the rows, the journals, the receipts and the statements after every other test.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Command, Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, adminFor, anotherAccount, apiKey, approveBatch, approveDestination, askPlayer, assertBookIntegrity, behindTheTriggers, collect,
  collectionFee, collectionStatement, commitBatch, commitSettlement, compareStatement, copyDatabase, dispatch, dropDatabase, executed,
  exportStatement, fee, financeFor, merchantWorld, notExecuted, observe, payout, prefund, proposeBatch, proposeReturn, provisioner, readJson,
  rejectsWith, releaseEvidence, reportSettlementReturn, resume, returnSettlement, settleTo, sha, sleep, uid, waitsForLock, type Accepted, type Asked,
  type Exported, type FinancePair, type MerchantWorld, type Page, type Proposed, type StatementLine, type ToldOfCollection, type ToldOfSettlement,
} from './harness.ts';

type Words = Record<string, string>;
const CONTRACT = readJson<Record<'page' | 'order' | 'collection' | 'settlement' | 'request' | 'collection_status' | 'settlement_status' | 'settlement_line'
  | 'reconciliation_status', Words>>('contracts/merchant-lists.json');
const LINES: Record<string, Words> = { PAYOUT: CONTRACT.order, REFUND: CONTRACT.order, COLLECTION: CONTRACT.collection, SETTLEMENT: CONTRACT.settlement,
                                       REQUEST: CONTRACT.request };

/** An answer says what the contract says that it does, no less and no more. */
const says = (answer: object, ...words: Words[]): void =>
  assert.deepEqual(Object.keys(answer).sort(), words.flatMap((w) => Object.keys(w)).sort());
async function collection(w: MerchantWorld, id: string, k: Kernel = w.api): Promise<ToldOfCollection> {
  const x = await k.call<ToldOfCollection>('collection_status', [id]);
  says(x, CONTRACT.collection, CONTRACT.collection_status);
  assert.ok(x.reconciliation_status in CONTRACT.reconciliation_status);
  return x;
}
async function settlement(w: MerchantWorld, id: string): Promise<ToldOfSettlement> {
  const x = await w.api.call<ToldOfSettlement>('settlement_status', [id]);
  says(x, CONTRACT.settlement, CONTRACT.settlement_status);
  for (const l of x.lines) says(l, CONTRACT.settlement_line);
  return x;
}
/** What the pages of a list show together. Each but the last is full. */
async function all(w: MerchantWorld, kind: string, size: number, between: () => Promise<unknown> = async () => undefined): Promise<string[]> {
  const shown: string[] = [];
  for (let n = 0; ; n++) {
    const page = await w.api.call<Page>('merchant_payments', [w.book, kind, shown.at(-1) ?? null, size]);
    says(page, CONTRACT.page);
    for (const x of page.payments) {
      says(x, LINES[kind]!);
      const id = (x.order_id ?? x.collection_id ?? x.batch_id ?? x.intent_id) as string;
      assert.ok(!shown.includes(id), 'a payment is shown twice');
      shown.push(id);
    }
    assert.ok(page.payments.length === size || !page.more, 'only the last page is not full');
    if (!page.more) return shown;
    if (n === 0) await between();
  }
}
const refund = (w: MerchantWorld, c: string, amount: string) =>
  w.api.call<Accepted>('accept_refund', [`idem-${uid()}`, `refund-${uid()}`, c, amount, '0']);
const decide = (f: FinancePair, command: Command, p: Proposed) => f.checkerB.call(command, [p.proposal_id, p.payload_digest]);
async function received(w: MerchantWorld, obligation: string, amount: string): Promise<void> {
  const { receipt_id } = await w.recon.call<{ receipt_id: string }>('register_bank_receipt',
    [await observe(w, { source: 'BANK', assertion: 'BANK_CREDIT', amount, movementRef: `bank-${uid()}` })]);
  await w.recon.call('allocate_receipt', [receipt_id, obligation, amount, `alloc-${uid()}`]);
}
/** What the books have of an account, as the lines of a statement that is right. */
const recorded = async (w: MerchantWorld): Promise<StatementLine[]> => (await admin.query<{ l: StatementLine }>(
  `SELECT jsonb_strip_nulls(jsonb_build_object('movement_ref', movement_ref, 'event_type', event_type, 'direction', direction,
                                               'amount', amount::text, 'related_ref', related_ref)) AS l
     FROM vr.recorded_movement WHERE perimeter_id = $1 ORDER BY received_at`, [w.perimeter])).rows.map((r) => r.l);
/** The processor's statement of the time until now, or another version of one, compared with the books. */
const show = async (w: MerchantWorld, lines: StatementLine[], again: Partial<Exported> = {}): Promise<Exported> => {
  const s = await exportStatement(w, lines, { from: again.from, to: again.to });
  await compareStatement(w, s);
  return s;
};

describe('one payment of a player', { concurrency: 4 }, () => {
  test('it is released or not, it cost what was taken for it, and it says what was given back, what may still be and what is left of it', async () => {
    const w = await merchantWorld();
    const c = await collect(w, '1000', false);
    await collectionFee(w, c, '30');
    let x = await collection(w, c.collectionId);
    assert.deepEqual([x.state, x.amount, x.fees, x.refundable, x.payer_ref, x.movement_ref],
                     ['PROVISIONAL', '1000', { taken: '30', from_pending: '30' }, '0', c.payerRef, c.movementRef]);
    await w.recon.call('release_collection', [await releaseEvidence(w, c.movementRef, '1000')]);
    x = await collection(w, c.collectionId);
    assert.deepEqual([x.state, x.fees, x.refundable], ['AVAILABLE', { taken: '30', from_pending: '0' }, '1000'], 'a fee counts once');

    const [paid, cancelled, failed] = [await refund(w, c.collectionId, '400'), await refund(w, c.collectionId, '100'), await refund(w, c.collectionId, '200')];
    x = await collection(w, c.collectionId);
    assert.deepEqual([x.refunds, x.refundable], [{ given_back: '0', came_back: '0', open: '700' }, '300']);
    await rejectsWith(refund(w, c.collectionId, '301'), 'VR402', /refundable remainder 300 /);
    await w.api.call('cancel_order', [cancelled.order_id]);
    await dispatch(w, paid.instruction_id);
    await dispatch(w, failed.instruction_id, 'UNKNOWN');
    x = await collection(w, c.collectionId);
    assert.deepEqual([x.refunds.open, x.refundable], ['600', '400'], 'one without a clear answer may have been paid');
    await executed(w, paid.provider_execution_id, '400');
    await notExecuted(w, failed.provider_execution_id);
    x = await collection(w, c.collectionId);
    assert.deepEqual([x.refunds, x.refundable, x.corrected], [{ given_back: '400', came_back: '0', open: '0' }, '600', false]);
    await assertBookIntegrity(w.book);
  });

  test('its amount is the one that two people corrected, and what a refund sent back does not make more of it', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '1000');
    const c = await collect(w, '1000');
    await decide(f, 'approve_collection_correction', await f.makerA.call<Proposed>('propose_collection_correction',
      [c.collectionId, await collectionStatement(w, c, '900'), null, 'the statement shows another amount', 600]));
    let x = await collection(w, c.collectionId);
    assert.deepEqual([x.amount, x.corrected, x.refundable], ['900', true, '900']);
    const r = await refund(w, c.collectionId, '400');
    await dispatch(w, r.instruction_id);
    const debit = `exec-${uid()}`;
    await executed(w, r.provider_execution_id, '400', { movementRef: debit });
    await decide(f, 'approve_payment_reversal',
      await proposeReturn(w, f.makerA, { provider_execution_id: r.provider_execution_id, amount: '400', debit }));
    x = await collection(w, c.collectionId);
    assert.deepEqual([x.refunds, x.refundable], [{ given_back: '0', came_back: '400', open: '0' }, '500']);
    await rejectsWith(refund(w, c.collectionId, '501'), 'VR402', /refundable remainder 500 /);
    await assertBookIntegrity(w.book);
  });

  test('while the evidence about a refund contradicts itself, nothing more of it can be given back', async () => {
    const w = await merchantWorld();
    const c = await collect(w, '1000');
    const r = await refund(w, c.collectionId, '300');
    await dispatch(w, r.instruction_id);
    await notExecuted(w, r.provider_execution_id);
    assert.equal((await collection(w, c.collectionId)).refundable, '1000');
    await executed(w, r.provider_execution_id, '300');
    const x = await collection(w, c.collectionId);
    assert.deepEqual([x.has_contradiction, x.refundable], [true, '0']);
    await rejectsWith(refund(w, c.collectionId, '10'), 'VR423');
    await assertBookIntegrity(w.book);
  });

  test('the processor\'s statements are asked about the payment and about its fee: they show both, or show or leave out one of them', async () => {
    const f = new Map<MerchantWorld, FinancePair>();
    const taken = async () => {
      const w = await merchantWorld();
      const c = await collect(w, '1000');
      await collectionFee(w, c, '30');
      f.set(w, await financeFor(w.tenant));
      const x = await collection(w, c.collectionId);
      assert.deepEqual([x.reconciliation_status, x.statements_until], ['PENDING', null]);
      return { w, c, lines: await recorded(w) };
    };
    const status = async (w: MerchantWorld, id: string) => (await collection(w, id)).reconciliation_status;

    const right = await taken();
    const s = await exportStatement(right.w, right.lines);
    assert.equal(await status(right.w, right.c.collectionId), 'PENDING', 'nobody has compared the statement yet');
    await compareStatement(right.w, s);
    const x = await collection(right.w, right.c.collectionId);
    assert.deepEqual([x.reconciliation_status, x.statements_until], ['MATCHED', `${s.to.slice(0, 23)}Z`]);

    const other = await taken();
    await show(other.w, other.lines.map((l) => (l.event_type === 'COLLECTION_CREDIT' ? { ...l, amount: '900' } : l)));
    assert.equal(await status(other.w, other.c.collectionId), 'CONFLICT');
    await decide(f.get(other.w)!, 'approve_collection_correction', await f.get(other.w)!.makerA.call<Proposed>('propose_collection_correction',
      [other.c.collectionId, await collectionStatement(other.w, other.c, '900'), null, 'the statement shows another amount', 600]));
    assert.equal(await status(other.w, other.c.collectionId), 'MATCHED');

    const without = await taken();
    await show(without.w, without.lines.filter((l) => l.event_type !== 'COLLECTION_FEE'));
    assert.equal(await status(without.w, without.c.collectionId), 'CONFLICT', 'the statement leaves the fee out');
    for (const y of [right, other, without]) await assertBookIntegrity(y.w.book);
  });

  test('its answer is of one moment: a correction that comes while it is read is in all of it or in none', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    const c = await collect(w, '1000');
    const p = await f.makerA.call<Proposed>('propose_collection_correction',
      [c.collectionId, await collectionStatement(w, c, '900'), null, 'the statement shows another amount', 600]);
    const client = await admin.connect();
    try {
      // The question stops at the statements, after it read the amount and before it asks whether somebody corrected it.
      await client.query('BEGIN');
      await client.query('LOCK TABLE vr.statement_progress IN ACCESS EXCLUSIVE MODE');
      const asked = collection(w, c.collectionId);
      asked.catch(() => undefined);
      await waitsForLock(w.api);
      await decide(f, 'approve_collection_correction', p);
      await client.query('COMMIT');
      const x = await asked;
      assert.deepEqual([x.amount, x.corrected], ['1000', false]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    const x = await collection(w, c.collectionId);
    assert.deepEqual([x.amount, x.corrected], ['900', true]);
  });
});

describe('one settlement', { concurrency: 3 }, () => {
  test('each of its lines says what left, what arrived, what came back and what is outstanding, from the approval to the end', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '1000');
    const digest = sha(`bank-account-${uid()}`);
    const d = await approveDestination(w, f, digest);
    const p = await proposeBatch(f.makerA, w.book, d.destination_id, ['300', '200', '100']);
    await approveBatch(f.checkerB, p);
    const told = async () => {
      const x = await settlement(w, p.proposal_id);
      return [`${x.state}: ${x.total}, ${x.arrived} arrived, ${x.returned} returned, ${x.outstanding} outstanding`,
              ...x.lines.map((l) => [l.amount, l.shown, l.arrived, l.returned, l.return_waits, l.outstanding, l.state].join(' '))];
    };
    const x = await settlement(w, p.proposal_id);
    assert.deepEqual([x.destination_id, x.destination_digest, x.sent_at, x.statements_until], [d.destination_id, digest, null, null]);
    assert.deepEqual(await told(), ['APPROVED: 600, 0 arrived, 0 returned, 0 outstanding']);

    const b = await commitBatch(w.ops, p.proposal_id, p.payload_digest);
    const [one, two, three] = b.lines.map((l) => l.obligation_id) as [string, string, string];
    assert.deepEqual(await told(), ['COMMITTED: 600, 0 arrived, 0 returned, 600 outstanding',
      '300 0 0 0 0 300 OPEN', '200 0 0 0 0 200 OPEN', '100 0 0 0 0 100 OPEN']);
    await received(w, one, '300');
    await received(w, two, '150');
    const { reversal_id } = await reportSettlementReturn(w, three, '100');
    assert.deepEqual(await told(), ['PARTIAL: 600, 450 arrived, 0 returned, 150 outstanding',
      '300 0 300 0 0 0 DISCHARGED', '200 0 150 0 0 50 PARTIAL', '100 0 0 0 100 100 OPEN'], 'nothing came back before two people say so');
    await decide(f, 'approve_payment_reversal',
      await f.makerA.call<Proposed>('propose_payment_reversal', [reversal_id, 'the bank did not take it', 600]));
    // The statement shows what left with two of the lines. The third one it does not show yet.
    const left = (id: string, amount: string): StatementLine =>
      ({ movement_ref: `out-${uid()}`, event_type: 'SETTLEMENT', direction: 'DEBIT', amount, related_ref: id });
    const lines = [...await recorded(w), left(one, '300'), left(three, '100')];
    const s = await show(w, lines);
    assert.deepEqual(await told(), ['PARTIAL: 600, 450 arrived, 100 returned, 50 outstanding',
      '300 300 300 0 0 0 DISCHARGED', '200 0 150 0 0 50 PARTIAL', '100 100 0 100 0 0 RETURNED']);
    await received(w, two, '50');
    await show(w, [...lines, left(two, '200')], s); // the processor corrects its statement: what the first one showed counts once
    assert.deepEqual(await told(), ['FAILED_PROVEN: 600, 500 arrived, 100 returned, 0 outstanding',
      '300 300 300 0 0 0 DISCHARGED', '200 200 200 0 0 0 DISCHARGED', '100 100 0 100 0 0 RETURNED']);
    const end = await settlement(w, p.proposal_id);
    assert.deepEqual([end.statements_until, end.lines.map((l) => l.last_arrival_at !== null)], [`${s.to.slice(0, 23)}Z`, [true, true, false]]);
    await assertBookIntegrity(w.book);
  });

  test('it is overdue from the moment when it should have arrived until nothing of it is outstanding', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '1000');
    const p = await proposeBatch(f.makerA, w.book, (await approveDestination(w, f)).destination_id, ['100'], { dueAt: new Date(Date.now() + 1_500) });
    await approveBatch(f.checkerB, p);
    const b = await commitBatch(w.ops, p.proposal_id, p.payload_digest);
    const before = await settlement(w, p.proposal_id);
    assert.equal(before.overdue, before.as_of >= before.due_at);
    await sleep(Math.max(0, Date.parse(before.due_at) - Date.now()) + 50);
    assert.equal((await settlement(w, p.proposal_id)).overdue, true);
    await received(w, b.lines[0]!.obligation_id, '100');
    const x = await settlement(w, p.proposal_id);
    assert.deepEqual([x.state, x.overdue, x.outstanding], ['RECEIVED', false, '0']);
  });
});

describe('the payments of an account', { concurrency: 4 }, () => {
  test('each is shown once, the newest first, whatever the size of a page, also those of one moment and while others come in', async () => {
    const w = await merchantWorld();
    await prefund(w, '10000');
    const orders: string[] = [];
    for (let i = 0; i < 7; i++) orders.push((await payout(w, { amount: String(100 + i) })).order_id);
    // As it does not happen in one account, whose payments follow one another: three of one moment. Then the id decides.
    await behindTheTriggers(`UPDATE vr.payment_order o SET created_at = (SELECT x.created_at FROM vr.payment_order x WHERE x.order_id = $1)
                              WHERE o.order_id = ANY ($2)`, [orders[3], [orders[2], orders[4]]]);
    const whole = (await admin.query<{ order_id: string }>(
      'SELECT order_id FROM vr.payment_order WHERE book_id = $1 ORDER BY created_at DESC, order_id DESC', [w.book])).rows.map((r) => r.order_id);
    for (const size of [1, 2, 3, 4, 7, 100]) assert.deepEqual(await all(w, 'PAYOUT', size), whole, `${size} on a page`);
    const came: string[] = [];
    assert.deepEqual(await all(w, 'PAYOUT', 3, async () => { came.push((await payout(w, { amount: '50' })).order_id); }), whole);
    assert.deepEqual(await all(w, 'PAYOUT', 3), [...came, ...whole]);
  });

  test('payouts, refunds, payments of players and settlements are lists of their own, and so are those of another account', async () => {
    const w = await merchantWorld({ payoutReview: { from: '500', newBeneficiaryFrom: '500' } });
    await prefund(w, '2000');
    const c = await collect(w, '500');
    const [waits, p, r, s] = [await payout(w, { amount: '600' }), await payout(w, { amount: '100' }), await refund(w, c.collectionId, '40'),
                              await commitSettlement(w, '200')];
    assert.deepEqual([await all(w, 'PAYOUT', 10), await all(w, 'REFUND', 10), await all(w, 'COLLECTION', 10), await all(w, 'SETTLEMENT', 10)],
                     [[p.order_id, waits.order_id], [r.order_id], [c.collectionId], [s.batch_id]]);
    const { payments } = await w.api.call<Page>('merchant_payments', [w.book, 'PAYOUT']);
    assert.deepEqual(payments.map((x) => [x.amount, x.execution_status]), [['100', 'RESERVED'], ['600', 'REVIEW']]);
    const second = await anotherAccount(w, { asset: 'FIAT:PEN' });
    assert.deepEqual(await all(second, 'PAYOUT', 10), []);
    await prefund(second, '1000');
    const there = await payout(second, { amount: '100' });
    assert.deepEqual([await all(second, 'PAYOUT', 10), await all(w, 'PAYOUT', 10)], [[there.order_id], [p.order_id, waits.order_id]]);
    await rejectsWith(w.api.call('merchant_payments', [w.book, 'PAYOUT', there.order_id]), 'VR403', /goes on after is not in this list/);
    for (const book of [w.book, second.book]) await assertBookIntegrity(book);
  });

  test('what players were asked for is a list of its own (0073): each request once, the newest first, with what its own answer says', async () => {
    const w = await merchantWorld();
    const asked: Asked[] = [];
    for (let i = 0; i < 7; i++) asked.push(await askPlayer(w, { amount: String(100 + i) }));
    // Three of one moment, as above.
    await behindTheTriggers(`UPDATE vr.collection_intent i SET created_at = (SELECT x.created_at FROM vr.collection_intent x WHERE x.intent_id = $1)
                              WHERE i.intent_id = ANY ($2)`, [asked[3]!.intent_id, [asked[2]!.intent_id, asked[4]!.intent_id]]);
    const [paid, back, refused, lost] = asked as [Asked, Asked, Asked, Asked];
    for (const x of [paid, refused, lost]) await w.gateway.call('dispatch_collection', [x.intent_id, `send-${uid()}`]);
    await w.recon.call('recognize_collection', [await observe(w, { assertion: 'COLLECTION_CREDIT', amount: '90', movementRef: `collection-${uid()}`,
                                                                   payerRef: paid.payer, providerExecutionId: paid.provider_execution_id })]);
    await w.api.call('cancel_collection', [back.intent_id]);
    await notExecuted(w, refused.provider_execution_id);
    await w.gateway.call('record_collection_outcome', [lost.intent_id, 'UNKNOWN']);
    const whole = (await admin.query<{ intent_id: string }>('SELECT intent_id FROM vr.collection_intent WHERE perimeter_id = $1 ORDER BY created_at DESC, '
      + 'intent_id DESC', [w.perimeter])).rows.map((r) => r.intent_id);
    for (const size of [1, 2, 3, 7, 100]) assert.deepEqual(await all(w, 'REQUEST', size), whole, `${size} on a page`);
    const late = await askPlayer(w, { seconds: 1 });
    await sleep(1_100);
    whole.unshift(late.intent_id);
    const came: string[] = [];
    assert.deepEqual(await all(w, 'REQUEST', 3, async () => { came.push((await askPlayer(w)).intent_id); }), whole);
    assert.deepEqual(await all(w, 'REQUEST', 3), [...came, ...whole]);
    const { payments } = await w.api.call<Page>('merchant_payments', [w.book, 'REQUEST']);
    const shown = (x: Asked) => payments.filter((p) => p.intent_id === x.intent_id)
      .map((p) => [p.status, p.received, p.differs, p.may_still_arrive, p.next_action]);
    assert.deepEqual([paid, back, refused, lost, asked[6]!].flatMap(shown), [['PAID', '90', ['AMOUNT'], false, 'CHECK_PAYMENT'],
      ['CANCELLED', '0', [], false, 'ASK_AGAIN'], ['NOT_PAID', '0', [], false, 'ASK_AGAIN'], ['UNKNOWN', '0', [], true, 'INVESTIGATE'],
      ['ACCEPTED', '0', [], true, 'AWAIT_DISPATCH']]);
    assert.deepEqual(shown(late), [['NOT_ASKED', '0', [], false, 'ASK_AGAIN']], 'its time is over, and the gateway has not come to it');
    // One account of the caller's own merchant, and a place that this list has.
    const [second, stranger] = [await anotherAccount(w, { asset: 'FIAT:PEN' }), await merchantWorld()];
    assert.deepEqual([await all(second, 'REQUEST', 10), await all(stranger, 'REQUEST', 10)], [[], []]);
    const there = await askPlayer(second);
    assert.deepEqual([await all(second, 'REQUEST', 10), await all(w, 'REQUEST', 100)], [[there.intent_id], [...came, ...whole]]);
    const theirs = await askPlayer(stranger);
    const credit = (await w.api.call<Page>('merchant_payments', [w.book, 'COLLECTION'])).payments[0]!.collection_id;
    for (const id of [there.intent_id, theirs.intent_id, credit]) {
      await rejectsWith(w.api.call('merchant_payments', [w.book, 'REQUEST', id]), 'VR403', /goes on after is not in this list/);
    }
    for (const book of [w.book, second.book]) await assertBookIntegrity(book);
  });

  test('a payment whose money is disputed is marked, and what came back of one is told', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '2000');
    const [back, odd] = [await payout(w, { amount: '300' }), await payout(w, { amount: '200' })];
    for (const p of [back, odd]) await dispatch(w, p.instruction_id);
    const debit = `exec-${uid()}`;
    await executed(w, back.provider_execution_id, '300', { movementRef: debit });
    await fee(w, back.provider_execution_id, '0');
    await decide(f, 'approve_payment_reversal',
      await proposeReturn(w, f.makerA, { provider_execution_id: back.provider_execution_id, amount: '300', debit }));
    await notExecuted(w, odd.provider_execution_id);
    await executed(w, odd.provider_execution_id, '200');
    const { payments } = await w.api.call<Page>('merchant_payments', [w.book, 'PAYOUT']);
    assert.deepEqual(payments.map((x) => [x.order_id, x.execution_status, x.returned, x.has_financial_exception]),
                     [[odd.order_id, 'NOT_EXECUTED', '0', true], [back.order_id, 'EXECUTED', '300', false]]);
    await assertBookIntegrity(w.book);
  });
});

describe('who may ask, and for what', { concurrency: 3 }, () => {
  test('a merchant asks about its own, with a key that may read, and names a list, a size and a payment of that list', async () => {
    const [w, stranger] = [await merchantWorld(), await merchantWorld()];
    await prefund(stranger, '1000');
    const theirs = await payout(stranger, { amount: '100' });
    const c = await collect(w, '500');
    const s = await commitSettlement(w, '200');
    const none = '00000000-0000-0000-0000-000000000000';
    for (const id of [c.collectionId, none]) {
      await rejectsWith(stranger.api.call('collection_status', [id]), 'VR403', / payment is not in the caller's scope/);
    }
    for (const id of [s.batch_id, none]) {
      await rejectsWith(stranger.api.call('settlement_status', [id]), 'VR403', / settlement is not in the caller's scope/);
    }
    for (const book of [w.book, none]) {
      await rejectsWith(stranger.api.call('merchant_payments', [book, 'COLLECTION']), 'VR403', / account is not in the caller's scope/);
    }
    for (const args of [[w.book, 'PREFUND'], [w.book, null], [w.book, 'PAYOUT', null, 0], [w.book, 'PAYOUT', null, 101], [w.book, 'PAYOUT', null, null]]) {
      await rejectsWith(w.api.call('merchant_payments', args), 'VR422', /one answer lists 1-100 payouts, refunds, collections, settlements or requests/);
    }
    // The page goes on after a payment of this list: not after one of another list, of another merchant or of nobody.
    for (const [kind, after] of [['PAYOUT', c.collectionId], ['COLLECTION', s.batch_id], ['SETTLEMENT', c.collectionId], ['REFUND', theirs.order_id],
                                 ['PAYOUT', theirs.order_id], ['PAYOUT', none]]) {
      await rejectsWith(w.api.call('merchant_payments', [w.book, kind, after]), 'VR403', /goes on after is not in this list/);
    }
    const [reads, pays] = [await apiKey(w.tenant, ['read']), await apiKey(w.tenant, ['payout'])];
    const asked: [Command, unknown[]][] = [['collection_status', [c.collectionId]], ['settlement_status', [s.batch_id]],
                                           ['merchant_payments', [w.book, 'COLLECTION']]];
    for (const [command, args] of asked) {
      await reads.call(command, args);
      await rejectsWith(pays.call(command, args), 'VR403', /scopes do not include read/);
    }
  });
});

describe('after a restore', () => {
  test('nobody knows what became of a payment before the merchant has resumed', async () => {
    const database = await copyDatabase('vr_lists');
    try {
      const w = await merchantWorld({ database });
      const c = await collect(w, '500');
      const f = await financeFor(w.tenant, database);
      const s = await settleTo(w, (await approveDestination(w, f)).destination_id, '200', { f });
      const prov = await provisioner(database);
      const { recovery_id } = await prov.call<{ recovery_id: string }>('prov_begin_recovery', [`drill-${uid()}`]);
      const asked: [Command, unknown[]][] = [['collection_status', [c.collectionId]], ['settlement_status', [s.batch_id]],
                                             ['merchant_payments', [w.book, 'COLLECTION']]];
      for (const [command, args] of asked) await rejectsWith(w.api.call(command, args), 'VR423', /has not resumed since a recovery/);
      await prov.call('prov_complete_recovery_inventory', [recovery_id, 0]);
      for (const [command, args] of asked) await rejectsWith(w.api.call(command, args), 'VR423', /has not resumed since a recovery/);
      await resume(w, await financeFor(w.tenant, database));
      for (const [command, args] of asked) await w.api.call(command, args);
      await assertBookIntegrity(w.book, adminFor(database));
    } finally {
      await dropDatabase(database);
    }
  });
});
