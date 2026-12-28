// A payment is paid again only with the permission (0047), after the foundation's "manual reissue blocked without proof" and
// "unknown refund cannot be reissued as a new payout". A new payment that names the one it pays again is refused while the money
// of any attempt at that debt may have left. One that names nobody and looks like a reissue waits for a person.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type pg from 'pg';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, adminFor, anotherAccount, approveReconstruction, assertBookIntegrity, assertGatewayWork, behindTheTriggers, beneficiary, bound, collect,
  copyDatabase, dispatch, dispatchReceipt, dropDatabase, executed, financeFor, merchantWorld, notExecuted, observe, orderFacts,
  person, prefund, proposeReconstruction, proposeReturn, provisioner, rejectsWith, resume, row, scalar, settle, stopsAtCommit,
  uid, uuid, waitsForLock, worldIn,
  type Accepted, type Debited, type FinancePair, type MerchantWorld, type OrderFacts, type Proposed,
} from './harness.ts';

interface Answer {
  execution_status: string; may_pay_again: boolean; next_action: string; next_action_by: string | null;
  reissue_of_order_id: string | null; attempts: string[];
}
type Named = Pick<Accepted, 'order_id'>;
const answer = (w: MerchantWorld, p: Named) => w.api.call<Answer>('payment_status', [p.order_id]);
const says = async (w: MerchantWorld, p: Named) => {
  const a = await answer(w, p);
  assert.equal(a.may_pay_again, a.next_action === 'NEW_PAYMENT');
  return `${a.execution_status}: ${a.next_action}`;
};
const ids = (...p: Named[]) => p.map((x) => x.order_id);
interface Again { ben: string; amount?: string; again?: Named; key?: string; ref?: string; book?: string; k?: Kernel }
const pay = (w: MerchantWorld, a: Again) => (a.k ?? w.api).call<Accepted>('accept_payout', [
  a.key ?? `idem-${uid()}`, a.ref ?? `ref-${uid()}`, a.book ?? w.book, a.amount ?? '100', '0', a.ben, 900,
  a.again?.order_id ?? null]);
const refund = (w: MerchantWorld, collection: string, amount: string, again?: Named) => w.api.call<Accepted>('accept_refund', [
  `idem-${uid()}`, `ref-${uid()}`, collection, amount, '0', 900, again?.order_id ?? null]);
/** Why a payout waits for a checker, if it does. */
const reasons = (p: Accepted) => (p.review === null ? [] : Object.entries(p.review).filter(([, v]) => v).map(([k]) => k));
const sent = async (w: MerchantWorld, a: Again) => {
  const p = await pay(w, a);
  await dispatch(w, p.instruction_id);
  return p;
};
const failed = async (w: MerchantWorld, a: Again) => {
  const p = await sent(w, a);
  await notExecuted(w, p.provider_execution_id);
  return p;
};
const cancel = (w: MerchantWorld, p: Accepted) => w.api.call('cancel_order', [p.order_id]);
/** A report of a debit that nobody could verify yet. */
const heardOf = (w: MerchantWorld, p: Accepted, amount = '100') => observe(w, {
  assertion: 'EXECUTED', amount, providerExecutionId: p.provider_execution_id, movementRef: `late-${uid()}`,
  authenticity: 'UNVERIFIED' });
const comesBack = async (w: MerchantWorld, f: FinancePair, p: Debited) => {
  const r = await proposeReturn(w, f.makerA, p);
  await f.checkerB.call('approve_payment_reversal', [r.proposal_id, r.payload_digest]);
};
const OPEN = /this payment, or another attempt at the same debt, waits, is on its way or may have been paid: do not pay again/;
const NOT_SENT = /another attempt at the same debt may have been paid: this payment is not sent/;

describe('a payment is paid again only with the permission', { concurrency: 6 }, () => {
  test('a payment that waits or was sent is not paid again before the proof; with it one payment follows, and both say so', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const ben = await beneficiary(w);
    const first = await pay(w, { ben });
    await rejectsWith(pay(w, { ben, again: first }), 'VR412', OPEN);
    await dispatch(w, first.instruction_id, 'UNKNOWN');
    await rejectsWith(pay(w, { ben, again: first }), 'VR412', OPEN);
    await notExecuted(w, first.provider_execution_id);
    assert.equal(await says(w, first), 'NOT_EXECUTED: NEW_PAYMENT');

    const second = await pay(w, { ben, again: first });
    assert.deepEqual(reasons(second), [], 'the permission is there, so nobody has to look at it');
    const [a, b] = [await answer(w, first), await answer(w, second)];
    assert.deepEqual([a.reissue_of_order_id, a.attempts, a.may_pay_again, a.next_action, a.next_action_by],
                     [null, ids(first, second), false, 'NONE', null]);
    assert.deepEqual([b.reissue_of_order_id, b.attempts, b.next_action, b.next_action_by],
                     [first.order_id, ids(first, second), 'AWAIT_DISPATCH', 'VOLUMERAIL']);
    await dispatch(w, second.instruction_id);
    for (const p of [first, second]) await rejectsWith(pay(w, { ben, again: p }), 'VR412', OPEN);
    await executed(w, second.provider_execution_id, '100');
    for (const p of [first, second]) await rejectsWith(pay(w, { ben, again: p }), 'VR412', OPEN);
    assert.deepEqual([await says(w, first), await says(w, second)], ['NOT_EXECUTED: NONE', 'EXECUTED: NONE']);
    const events = await admin.query<{ first: string | null; says: boolean }>(
      `SELECT payload ->> 'reissue_of_order_id' AS first, payload ? 'reissue_of_order_id' AS says FROM vr.outbox
        WHERE tenant_id = $1 AND event_type = 'order.reserved' ORDER BY outbox_id`, [w.tenant]);
    assert.deepEqual(events.rows, [{ first: null, says: false }, { first: first.order_id, says: true }]);
    await assertBookIntegrity(w.book);
  });

  test('a debit of the first payment that is heard before the second one goes out stops it, at the dispatch and at the send', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const ben = await beneficiary(w);
    const [first, other] = [await failed(w, { ben }), await failed(w, { ben, amount: '200' })];
    const [second, committed] = [await pay(w, { ben, again: first }), await pay(w, { ben, amount: '200', again: other })];
    await w.gateway.call('commit_dispatch', [committed.instruction_id]);
    await heardOf(w, first);
    await heardOf(w, other, '200');

    await rejectsWith(w.gateway.call('commit_dispatch', [second.instruction_id]), 'VR412', NOT_SENT);
    await assertGatewayWork(w.book);
    assert.deepEqual([await says(w, first), await says(w, second)], ['NOT_EXECUTED: INVESTIGATE', 'RESERVED: CANCEL']);
    await cancel(w, second);
    assert.equal(await says(w, second), 'CANCELLED: INVESTIGATE', 'the debt may be paid, whichever attempt is asked about');
    await rejectsWith(pay(w, { ben, again: second }), 'VR412', OPEN);

    // The gateway had stopped between the two steps. It does not send now, and the processor's proof ends the payment.
    await rejectsWith(w.gateway.call('authorize_send', [committed.instruction_id]), 'VR412', NOT_SENT);
    assert.equal(await says(w, committed), 'DISPATCH_COMMITTED: AWAIT_RESULT');
    await notExecuted(w, committed.provider_execution_id);
    assert.equal(await says(w, committed), 'NOT_EXECUTED: INVESTIGATE');
    await assertBookIntegrity(w.book);
  });

  test('a send that its sender still has in hand is answered again, until another attempt may have been paid', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const ben = await beneficiary(w);
    const first = await failed(w, { ben });
    const second = await pay(w, { ben, again: first });
    await w.gateway.call('commit_dispatch', [second.instruction_id]);
    const send = () => w.gateway.call<{ replayed: boolean; payload: Record<string, unknown> }>(
      'authorize_send', [second.instruction_id, 'the-send-in-hand']);
    assert.equal((await send()).replayed, false);
    const again = await send();
    assert.deepEqual([again.replayed, again.payload.reissue_of_order_id], [true, first.order_id]);
    await heardOf(w, first);
    await rejectsWith(send(), 'VR412', NOT_SENT);
    await w.gateway.call('record_dispatch_outcome', [second.instruction_id, 'UNKNOWN']);
    await assertGatewayWork(w.book); // in doubt, and not to be sent again
  });

  test('the attempts are one debt, whichever of them is named: one is open at a time, and a debit of any of them ends it', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const ben = await beneficiary(w);
    const first = await failed(w, { ben });
    const second = await pay(w, { ben, again: first });
    await cancel(w, second);
    // Named, the next one may have another amount and go to another beneficiary: the merchant says that it is the same debt.
    const third = await pay(w, { ben: await beneficiary(w), amount: '70', again: second });
    for (const p of [first, second, third]) {
      await rejectsWith(pay(w, { ben, again: p }), 'VR412', OPEN);
      assert.deepEqual((await answer(w, p)).attempts, ids(first, second, third));
    }
    await dispatch(w, third.instruction_id);
    await notExecuted(w, third.provider_execution_id);
    assert.deepEqual([await says(w, first), await says(w, second), await says(w, third)],
                     ['NOT_EXECUTED: NEW_PAYMENT', 'CANCELLED: NEW_PAYMENT', 'NOT_EXECUTED: NEW_PAYMENT']);
    const fourth = await pay(w, { ben, again: first });
    assert.equal(await scalar(
      'SELECT reissue_of_order_id FROM vr.payment_order WHERE order_id = $1', [third.order_id]), first.order_id);
    await cancel(w, fourth);
    await heardOf(w, second);
    for (const p of [first, second, third, fourth]) {
      assert.match(await says(w, p), /: INVESTIGATE$/);
      await rejectsWith(pay(w, { ben, again: p }), 'VR412', OPEN);
    }
  });

  test('a payment pays one of its own book and direction again, and a refund one of its own original payment', async () => {
    const w = await merchantWorld();
    const stranger = await merchantWorld();
    await prefund(w, '1000');
    await prefund(stranger, '1000');
    const ben = await beneficiary(w);
    const first = await failed(w, { ben });
    const [c, d] = [await collect(w, '300'), await collect(w, '300')];
    const back = await refund(w, c.collectionId, '40');
    await cancel(w, back);
    const KIND = /a payout pays a payout of its book again, and a refund one of the same original payment/;
    await rejectsWith(pay(w, { ben, again: back }), 'VR412', KIND);
    await rejectsWith(refund(w, c.collectionId, '40', first), 'VR412', KIND);
    await rejectsWith(refund(w, d.collectionId, '40', back), 'VR412', KIND);
    await rejectsWith(pay(w, { ben, again: { order_id: uuid() } }), 'VR403', /not in the caller's scope/);
    await rejectsWith(pay(stranger, { ben: await beneficiary(stranger), again: first }), 'VR403', /not in the caller's scope/);
    const elsewhere = await anotherAccount(w);
    await prefund(elsewhere, '1000');
    await rejectsWith(pay(elsewhere, { ben, again: first }), 'VR412', KIND);
    const next = await refund(w, c.collectionId, '30', back);
    assert.deepEqual((await answer(w, back)).attempts, ids(back, next));

    // Whoever writes it: a payment is not a reissue of itself, and what it pays again never changes.
    const id = uuid();
    await rejectsWith(admin.query(
      `INSERT INTO vr.payment_order (order_id, tenant_id, book_id, direction, merchant_ref, amount, fee_cap, asset_id,
                                     beneficiary_version_id, request_hash, reissue_of_order_id)
       VALUES ($1, $2, $3, 'PAYOUT', $4, 1, 0, $5, $6, 'h', $1)`, [id, w.tenant, w.book, `ref-${uid()}`, w.asset, ben]),
      '23514', /payment_order_reissues_another/);
    await assert.rejects(admin.query('UPDATE vr.payment_order SET reissue_of_order_id = NULL WHERE order_id = $1', [next.order_id]),
                         /immutable columns of vr.payment_order cannot change/);
  });

  test('the same request is answered again, and the same key with another payment to pay again is another request', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const ben = await beneficiary(w);
    const [first, other] = [await failed(w, { ben }), await failed(w, { ben, amount: '30' })];
    const same = { ben, key: `idem-${uid()}`, ref: `ref-${uid()}` };
    const second = await pay(w, { ...same, again: first });
    const again = await pay(w, { ...same, again: first });
    assert.deepEqual([again.order_id, again.replayed], [second.order_id, true],
                     'a replay is answered although the debt is open now');
    await rejectsWith(pay(w, { ...same, again: other }), 'VR409');
    await rejectsWith(pay(w, same), 'VR409');
    const c = await collect(w, '300');
    const back = await refund(w, c.collectionId, '40');
    await cancel(w, back);
    const request = [`idem-${uid()}`, `ref-${uid()}`, c.collectionId, '40', '0', 900];
    const next = await w.api.call<Accepted>('accept_refund', [...request, back.order_id]);
    const replay = await w.api.call<Accepted>('accept_refund', [...request, back.order_id]);
    assert.deepEqual([replay.order_id, replay.replayed], [next.order_id, true]);
    await rejectsWith(w.api.call('accept_refund', request), 'VR409');
    assert.equal(await scalar<number>(
      'SELECT count(*)::int FROM vr.payment_order WHERE reissue_of_order_id IS NOT NULL AND book_id = $1', [w.book]), 2);
  });

  test('requests at the same time: one pays the debt again, and the others wait for it and are told that the debt is open', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const ben = await beneficiary(w);
    const first = await failed(w, { ben });
    const slow = await stopsAtCommit('api', w.tenant);
    try {
      const paying = settle([pay(w, { ben, again: first, k: slow.k })]);
      await Promise.race([slow.atCommit, paying]);
      const others = settle([1, 2, 3].map(() => pay(w, { ben, again: first })));
      await waitsForLock(w.api, 3);
      slow.release();
      const { ok, errors } = await paying;
      assert.deepEqual([errors, (await others).errors.map((e) => e.code)], [[], ['VR412', 'VR412', 'VR412']]);
      assert.deepEqual((await answer(w, first)).attempts, ids(first, ok[0]!));
    } finally {
      slow.release();
    }
  });
});

describe('a payment that says nothing and looks like a reissue', { concurrency: 6 }, () => {
  test('an equal payout to the same destination waits for a checker while the first one may have been paid, and nothing else does', async () => {
    const w = await merchantWorld();
    await prefund(w, '9000');
    const digest = uid().padEnd(64, '0').replace(/[^0-9a-f]/g, 'a').slice(0, 64);
    const version = async (method = 'MTN_MOMO_GH') =>
      (await w.api.call<{ beneficiary_version_id: string }>('register_beneficiary', [method, digest])).beneficiary_version_id;
    const ben = await version();
    const waiting = await pay(w, { ben });
    assert.deepEqual(reasons(await pay(w, { ben })), [], 'the first one was not sent, so nobody can have been paid');
    await dispatch(w, waiting.instruction_id);
    const second = await pay(w, { ben });
    assert.deepEqual(reasons(second), ['possible_reissue']);
    assert.deepEqual(reasons(await pay(w, { ben: await version() })), ['possible_reissue'],
                     'a new version of the same destination');
    assert.deepEqual(reasons(await pay(w, { ben, amount: '101' })), [], 'another amount is another debt');
    assert.deepEqual(reasons(await pay(w, { ben: await beneficiary(w) })), [], 'and so is another destination');
    assert.deepEqual(reasons(await pay(w, { ben: await version('VODAFONE_GH') })), [], 'or the same number at another operator');
    assert.deepEqual(await row(
      `SELECT payload ->> 'possible_reissue' AS event,
              (SELECT possible_reissue FROM vr.payout_review WHERE instruction_id = $3) AS review
         FROM vr.outbox WHERE tenant_id = $1 AND event_type = 'payout.review_required' AND aggregate_id = $2`,
      [w.tenant, second.order_id, second.instruction_id]), { event: 'true', review: true });

    // A person decides that it is another debt.
    await rejectsWith(w.gateway.call('commit_dispatch', [second.instruction_id]), 'VR412', /needs a checker's approval/);
    const checker = await bound('api', w.tenant, await person('checker'));
    await checker.call('approve_payout', [second.instruction_id, await scalar(
      'SELECT payload_digest FROM vr.execution_instruction WHERE instruction_id = $1', [second.instruction_id])]);
    await dispatch(w, second.instruction_id);
    await executed(w, waiting.provider_execution_id, '100');
    assert.deepEqual(reasons(await pay(w, { ben })), ['possible_reissue'], 'the second one is on its way now');
    await executed(w, second.provider_execution_id, '100');
    assert.deepEqual(reasons(await pay(w, { ben })), [], 'both were paid, so the next one is a new debt');
  });

  test('a debit that is heard after the proof counts like a payment on its way, and one that came back whole does not', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '9000');
    const ben = await beneficiary(w);
    const first = await failed(w, { ben });
    assert.deepEqual(reasons(await pay(w, { ben })), [], 'the proof permits another one');
    await heardOf(w, first);
    assert.deepEqual(reasons(await pay(w, { ben })), ['possible_reissue']);
    const [paid, debit] = [await sent(w, { ben, amount: '60' }), `exec-${uid()}`];
    assert.deepEqual(reasons(await pay(w, { ben, amount: '60' })), ['possible_reissue']);
    await executed(w, paid.provider_execution_id, '60', { movementRef: debit });
    await comesBack(w, f, { provider_execution_id: paid.provider_execution_id, amount: '60', debit });
    assert.deepEqual(reasons(await pay(w, { ben, amount: '60' })), []);
  });

  test('a payment that names an old failed one does not hide an equal one in doubt', async () => {
    const w = await merchantWorld();
    await prefund(w, '9000');
    const ben = await beneficiary(w);
    const old = await failed(w, { ben: await beneficiary(w), amount: '5' });
    await sent(w, { ben });
    assert.deepEqual(reasons(await pay(w, { ben, again: old })), ['possible_reissue']);
  });

  test('an unknown refund is not sent again, neither as a refund nor, without a checker, as a payout', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const [c, d] = [await collect(w, '500'), await collect(w, '500')];
    const first = await refund(w, c.collectionId, '50');
    await refund(w, c.collectionId, '50');
    await dispatch(w, first.instruction_id);
    await rejectsWith(refund(w, c.collectionId, '50'), 'VR412', /an equal refund of this payment may have been paid/);
    await rejectsWith(refund(w, c.collectionId, '50', first), 'VR412', OPEN);
    await refund(w, c.collectionId, '51');
    await refund(w, d.collectionId, '50');
    const ben = await beneficiary(w);
    assert.deepEqual(reasons(await pay(w, { ben, amount: '50' })), ['possible_reissue']);
    assert.deepEqual(reasons(await pay(w, { ben, amount: '52' })), []);
    const soles = await anotherAccount(w, { asset: 'FIAT:PEN' });
    await prefund(soles, '1000');
    assert.equal((await pay(soles, { ben, amount: '50' })).review?.possible_reissue, false,
                 '50 of another currency is another amount');

    await notExecuted(w, first.provider_execution_id);
    assert.deepEqual(reasons(await pay(w, { ben, amount: '50' })), []);
    const second = await refund(w, c.collectionId, '50', first);
    assert.deepEqual([(await answer(w, first)).attempts, await says(w, first)], [ids(first, second), 'NOT_EXECUTED: NONE']);
    await dispatch(w, second.instruction_id);
    await executed(w, second.provider_execution_id, '50');
    await refund(w, c.collectionId, '50');
    await assertBookIntegrity(w.book);
  });
});

/** A copy of the database, and what the primary did after it: the copy is the restored ledger. */
async function restored(w: MerchantWorld, after: () => Promise<Accepted[]>, check: (x: {
  v: MerchantWorld; f: FinancePair; db: pg.Pool; prov: Kernel; lost: { p: Accepted; facts: OrderFacts; receipt: string }[];
}) => Promise<void>): Promise<void> {
  const name = await copyDatabase('vr_reissued');
  const db = adminFor(name);
  try {
    const gone = await after();
    const v = await worldIn(w, name);
    const f = await financeFor(w.tenant, name);
    const prov = await provisioner(name);
    const r = await prov.call<{ recovery_id: string }>('prov_begin_recovery', ['primary lost; restored from the last backup']);
    const lost = [];
    for (const p of gone) {
      const found = await v.recon.call<{ outcome: string; receipt_id: string }>(
        'reconstruct_dispatch', await dispatchReceipt(admin, p.instruction_id));
      assert.equal(found.outcome, 'MISSING_IDENTITY');
      lost.push({ p, facts: await orderFacts(admin, p.order_id), receipt: found.receipt_id });
    }
    await prov.call('prov_complete_recovery_inventory', [r.recovery_id, gone.length]);
    await resume(v, f);
    await check({ v, f, db, prov, lost });
    await assertBookIntegrity(w.book, db);
  } finally {
    await db.end();
    await dropDatabase(name);
  }
}
const naming = (k: Kernel, x: { facts: OrderFacts; receipt: string }, first: Named) => k.call<Proposed>('propose_order_reconstruction', {
  p_receipt_id: x.receipt, ...x.facts, p_reason: 'sent by the lost primary', p_evidence_ref: `evidence-${uid()}`, p_ttl_seconds: 600,
  p_reissue_of_order_id: first.order_id });

describe('what a restore knows about a reissue', () => {
  test('a lost reissue comes back only with the first attempt; until then nothing of the book is paid again', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const ben = await beneficiary(w);
    const first = await failed(w, { ben });
    const idle = await pay(w, { ben: await beneficiary(w), amount: '7' });
    await cancel(w, idle);
    await restored(w, async () => [await sent(w, { ben, again: first })], async ({ v, f, db, prov, lost: [second] }) => {
      // Its book stays frozen, and another account of the merchant is told that an equal payment may have been paid.
      assert.equal(await says(v, idle), 'CANCELLED: INVESTIGATE', 'the lost payment may be its reissue');
      const elsewhere = await anotherAccount(v, { prov });
      await prefund(elsewhere, '1000');
      const anybody = await beneficiary(v);
      assert.equal((await pay(elsewhere, { ben: anybody })).review?.possible_reissue, true, 'the receipt names no beneficiary');
      const other = await pay(elsewhere, { ben, amount: '99' });
      assert.equal(other.review?.possible_reissue, false);
      await cancel(elsewhere, other);
      assert.equal(await says(elsewhere, other), 'CANCELLED: NEW_PAYMENT', 'a reissue is always of the same book');

      const NOT_THESE = /do not give the payload digest/;
      await rejectsWith(proposeReconstruction(f.makerA, second!.receipt, second!.facts), 'VR409', NOT_THESE);
      await rejectsWith(naming(f.makerA, second!, idle), 'VR409', NOT_THESE);
      const p = await naming(f.makerA, second!, first);
      const say = (order: Named) => behindTheTriggers(
        'UPDATE vr.approval_proposal SET order_reissue_of_order_id = $2 WHERE proposal_id = $1', [p.proposal_id, order.order_id], db);
      await say(idle);
      await rejectsWith(approveReconstruction(f.checkerB, p), 'VR409', /digest/);
      await say(first);
      await approveReconstruction(f.checkerB, p);

      const [a, b] = [await answer(v, first), await answer(v, second!.p)];
      assert.deepEqual([a.attempts, a.may_pay_again], [ids(first, second!.p), false]);
      assert.deepEqual([b.reissue_of_order_id, b.execution_status], [first.order_id, 'UNKNOWN']);
      assert.equal(await says(v, idle), 'CANCELLED: NEW_PAYMENT', 'nothing is missing any more');
    });
  });

  test('a first attempt that was never sent stays lost, and the attempts that followed are still one debt', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const ben = await beneficiary(w);
    await restored(w, async () => {
      const first = await pay(w, { ben });
      await cancel(w, first);
      return [await failed(w, { ben, again: first }), await sent(w, { ben, again: first })];
    }, async ({ v, f, lost: [second, third] }) => {
      const first = { order_id: await scalar<string>(
        'SELECT reissue_of_order_id FROM vr.payment_order WHERE order_id = $1', [second!.p.order_id]) };
      // In any order: neither of them needs the other, nor the one that no receipt can prove.
      for (const x of [third!, second!]) await approveReconstruction(f.checkerB, await naming(f.makerA, x, first));
      await notExecuted(v, second!.p.provider_execution_id);
      const a = await answer(v, second!.p);
      assert.deepEqual([a.reissue_of_order_id, a.attempts], [first.order_id, ids(third!.p, second!.p)]);
      assert.deepEqual([a.execution_status, a.may_pay_again], ['NOT_EXECUTED', false], 'the third attempt has no result');
      await rejectsWith(v.api.call('payment_status', [first.order_id]), 'VR403');
    });
  });
});
