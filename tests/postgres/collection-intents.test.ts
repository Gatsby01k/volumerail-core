// A merchant asks a player for a payment (0071). The request itself is no money: the credit that names it is. The gateway hands the request
// out as it hands out a payment, and only the processor can say that nothing comes. Here are the stories of one request; the harness holds the
// answer about each against the books after every story.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, adminFor, apiKey, approveUnfreeze, askPlayer, assertBookIntegrity, behindTheTriggers, copyDatabase, dropDatabase, financeFor, INTEGRATION,
  integrate, merchantWorld, nonZero, observe, openEvidence, outboxTypes, payout, prefund, proposeUnfreeze, provisioner, rejectsWith, releaseEvidence,
  resume, scalar, sha, uid, timeOver, type Asked, type IntentTold, type MerchantWorld, type ObservationInput,
} from './harness.ts';

const status = (w: MerchantWorld, x: Pick<Asked, 'intent_id'>, k: Kernel = w.api) => k.call<IntentTold>('collection_intent_status', [x.intent_id]);
const brief = async (w: MerchantWorld, x: Pick<Asked, 'intent_id'>) => {
  const a = await status(w, x);
  return [a.status, a.received, a.may_still_arrive, a.next_action, a.next_action_by];
};
interface Sent { exchange: number; replayed: boolean; provider_execution_id: string; payload: Record<string, unknown> }
const send = (w: MerchantWorld, x: Pick<Asked, 'intent_id'>, key = `send-${uid()}`) => w.gateway.call<Sent>('dispatch_collection', [x.intent_id, key]);
const heard = (w: MerchantWorld, x: Pick<Asked, 'intent_id'>, outcome: string) =>
  w.gateway.call<{ state: string; ignored?: boolean; replayed?: boolean }>('record_collection_outcome', [x.intent_id, outcome]);
/** The player pays: a credit that names the request, unless the test says otherwise. */
const paid = async (w: MerchantWorld, x: Asked & { payer: string }, amount: string, o: Partial<ObservationInput> = {}) =>
  w.recon.call<{ collection_id: string; intent_id: string | null; replayed: boolean }>('recognize_collection', [await observe(w, {
    assertion: 'COLLECTION_CREDIT', amount, movementRef: `collection-${uid()}`, payerRef: x.payer, providerExecutionId: x.provider_execution_id, ...o })]);
const refused = async (w: MerchantWorld, x: Pick<Asked, 'provider_execution_id'>, o: Partial<ObservationInput> = {}) =>
  observe(w, { assertion: 'NO_EXECUTION', providerExecutionId: x.provider_execution_id, ...o });
const recognizeRefusal = async (w: MerchantWorld, observation: string) =>
  w.recon.call<{ outcome: string; replayed?: boolean }>('recognize_no_execution', [observation]);
const expire = (w: MerchantWorld, x: Pick<Asked, 'intent_id'>) =>
  w.gateway.call<{ state: string; replayed: boolean }>('expire_collection', [x.intent_id]);
const answers = async (w: MerchantWorld, a: Record<string, string>, o: { resendSeconds?: number; integration?: string } = {}) =>
  integrate(await provisioner(), w.processorParty, w.asset, { answers: a, ...o });

describe('a merchant asks a player for a payment', { concurrency: 6 }, () => {
  test('the request moves no money, can be neither spent nor given back, and the same request again gets the same answer', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const [before, journals] = [await nonZero(w.book), await scalar<number>('SELECT count(*)::int FROM vr.journal WHERE book_id = $1', [w.book])];
    const same = { amount: '500', payer: sha(`payer-${uid()}`), ref: `pay-${uid()}`, key: `idem-${uid()}` };
    const x = await askPlayer(w, same);
    assert.deepEqual([x.state, x.replayed], ['ACCEPTED', false]);
    assert.deepEqual(await askPlayer(w, same), { ...x, replayed: true });
    await rejectsWith(askPlayer(w, { ...same, amount: '501' }), 'VR409', /already used for a different accept_collection request/);
    await rejectsWith(askPlayer(w, { ...same, key: `idem-${uid()}` }), 'VR409', /already used for another request to a player/);
    assert.deepEqual([await nonZero(w.book), await scalar('SELECT count(*)::int FROM vr.journal WHERE book_id = $1', [w.book])], [before, journals]);
    await rejectsWith(payout(w, { amount: '1001' }), 'VR402');
    await rejectsWith(w.api.call('accept_refund', [`idem-${uid()}`, `refund-${uid()}`, x.intent_id, '1', '0']), 'VR403');
    const a = await status(w, x);
    assert.deepEqual([a.merchant_ref, a.book_id, a.asset_id, a.amount, a.method, a.payer_ref, a.asked_at, a.payments, a.differs],
                     [same.ref, w.book, w.asset, '500', 'MTN_MOMO_GH', same.payer, null, [], []]);
    assert.deepEqual(await brief(w, x), ['ACCEPTED', '0', true, 'AWAIT_DISPATCH', 'VOLUMERAIL']);
    await assertBookIntegrity(w.book);
  });

  test('the names of a request follow from the merchant and its reference, and no two requests share one', async () => {
    const [w, other] = [await merchantWorld(), await merchantWorld()];
    const [x, theirs, next] = [await askPlayer(w, { ref: 'order 1' }), await askPlayer(other, { ref: 'order 1' }), await askPlayer(w, { ref: 'order 2' })];
    // A payout may have the same reference, and has names of its own.
    await prefund(w, '1000');
    const p = await payout(w, { amount: '10', merchantRef: 'order 1' });
    const names = [...[x, theirs, next].flatMap((a) => [a.intent_id, a.provider_execution_id]), p.order_id, p.instruction_id, p.provider_execution_id];
    assert.equal(new Set(names).size, 9);
    assert.deepEqual(names.filter((n) => !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(n)), [], 'processors ask for this form');
    await rejectsWith(askPlayer(w, { ref: 'order 1' }), 'VR409', /already used for another request to a player/);
  });

  test('the same request twice at the same time is one request', async () => {
    const w = await merchantWorld();
    const same = { amount: '500', payer: sha(`payer-${uid()}`), ref: `pay-${uid()}`, key: `idem-${uid()}` };
    const all = await Promise.all(Array.from({ length: 6 }, () => askPlayer(w, same)));
    assert.deepEqual([new Set(all.map((x) => x.intent_id)).size, all.filter((x) => !x.replayed).length], [1, 1]);
    assert.equal(await scalar('SELECT count(*)::int FROM vr.collection_intent WHERE tenant_id = $1', [w.tenant]), 1);
  });

  test('what cannot be asked is refused, and nothing is written down', async () => {
    const w = await merchantWorld();
    for (const [o, why] of [[{ amount: '0' }, /amount/], [{ amount: '-5' }, /amount/], [{ amount: '1.5' }, /amount/], [{ ref: '' }, /merchant reference/],
                            [{ method: 'mtn' }, /method/], [{ payer: '0244123456' }, /sha256 digest/], [{ seconds: 0 }, /1 second and 1 day/],
                            [{ seconds: 86401 }, /1 second and 1 day/], [{ key: 'short' }, /idempotency key/]] as const) {
      await rejectsWith(askPlayer(w, o), 'VR422', why);
    }
    assert.equal(await scalar('SELECT count(*)::int FROM vr.collection_intent WHERE tenant_id = $1', [w.tenant]), 0);
  });

  test('it goes out once: a lost answer is given again under the same key, and another send needs a processor that asks the player once', async () => {
    const w = await merchantWorld();
    const x = await askPlayer(w, { amount: '500' });
    const [first, second] = [`send-${uid()}`, `send-${uid()}`];
    const sent = await send(w, x, first);
    assert.deepEqual([sent.exchange, sent.replayed, sent.provider_execution_id], [1, false, x.provider_execution_id]);
    assert.deepEqual({ ...sent.payload, open_until: null }, {
      intent_id: x.intent_id, provider_execution_id: x.provider_execution_id, perimeter_id: w.perimeter, integration: INTEGRATION, direction: 'COLLECTION',
      amount: '500', asset_id: w.asset, method: 'MTN_MOMO_GH', payer_ref: x.payer, open_until: null,
      authorization_epoch: await scalar<number>('SELECT current_epoch::int FROM vr.authority_epoch') });
    assert.deepEqual(await send(w, x, first), { ...sent, replayed: true });
    assert.deepEqual(await brief(w, x), ['ASKED', '0', true, 'AWAIT_PLAYER', 'PLAYER']);

    // The processor asks the player once however often the request arrives, so a sender in doubt may send it again.
    assert.equal((await send(w, x, second)).exchange, 2);
    assert.deepEqual([(await heard(w, x, 'UNKNOWN')).state, (await status(w, x)).status], ['UNKNOWN', 'UNKNOWN']);
    await rejectsWith(heard(w, x, 'PAID'), 'VR422', /ACKNOWLEDGED or UNKNOWN/);
    // What is not known of the processor is no permission.
    await answers(w, { SAME_REQUEST_ONCE: 'UNKNOWN' });
    await rejectsWith(send(w, x), 'VR412', /not known to take the same request once/);
    await answers(w, {}, { resendSeconds: 1 });
    await behindTheTriggers(`UPDATE vr.collection_send SET authorized_at = authorized_at - interval '2 seconds' WHERE intent_id = $1`, [x.intent_id]);
    await rejectsWith(send(w, x), 'VR412', /only for 1 seconds after it was first sent/);
    await answers(w, {});
    assert.equal((await send(w, x)).exchange, 3);
    assert.deepEqual([(await heard(w, x, 'ACKNOWLEDGED')).replayed, (await heard(w, x, 'ACKNOWLEDGED')).replayed], [false, true]);
    await rejectsWith(send(w, x), 'VR412', /not sent when it is ACKNOWLEDGED/);
    assert.deepEqual(await outboxTypes(w.tenant, x.intent_id), ['collection_intent.accepted', 'collection_intent.dispatch_committed',
      'collection_intent.unknown', 'collection_intent.acknowledged']);
    await assertBookIntegrity(w.book);
  });

  test('a first send in doubt is not handed out again under its own key', async () => {
    const w = await merchantWorld();
    const [x, key] = [await askPlayer(w), `send-${uid()}`];
    await rejectsWith(heard(w, x, 'ACKNOWLEDGED'), 'VR412', /not handed out/);
    await send(w, x, key);
    await heard(w, x, 'UNKNOWN');
    await rejectsWith(send(w, x, key), 'VR412', /not sent when it is UNKNOWN/);
  });

  test('a gateway whose notes know of a send that the books do not says so: the request is in doubt, is not sent again, and time does not end it',
       async () => {
    const w = await merchantWorld();
    const [x, cancelled] = [await askPlayer(w), await askPlayer(w)];
    await timeOver(x);
    assert.deepEqual(await brief(w, x), ['NOT_ASKED', '0', false, 'ASK_AGAIN', 'MERCHANT']);
    assert.deepEqual([(await heard(w, x, 'UNKNOWN')).replayed, (await heard(w, x, 'UNKNOWN')).replayed], [false, true]);
    assert.deepEqual(await brief(w, x), ['UNKNOWN', '0', true, 'INVESTIGATE', 'VOLUMERAIL']);
    await rejectsWith(send(w, x), 'VR412', /not sent when it is UNKNOWN/);
    await rejectsWith(expire(w, x), 'VR412', /time ends only a request that was not sent/);
    await w.api.call('cancel_collection', [cancelled.intent_id]);
    await rejectsWith(heard(w, cancelled, 'UNKNOWN'), 'VR412', /not handed out/);
    await recognizeRefusal(w, await refused(w, x));
    assert.deepEqual(await brief(w, x), ['NOT_PAID', '0', false, 'ASK_AGAIN', 'MERCHANT']);
    await assertBookIntegrity(w.book);
  });

  test('nobody is asked after its time, by a paused merchant, for a frozen account or through another integration, also when an answer was lost',
       async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    const [late, lost, held] = [await askPlayer(w), await askPlayer(w), await askPlayer(w)];
    const key = `send-${uid()}`;
    await send(w, lost, key);
    for (const x of [late, lost]) await timeOver(x);
    await rejectsWith(send(w, late), 'VR412', /time of this request is over/);
    await rejectsWith(send(w, lost, key), 'VR412', /time of this request is over/);
    // Nobody was asked, and nobody will be; whoever was asked can still pay.
    for (const last of [undefined, false, true]) {
      if (last !== undefined) assert.deepEqual([(await expire(w, late)).state, (await expire(w, late)).replayed], ['NOT_ASKED', true]);
      assert.deepEqual(await brief(w, late), ['NOT_ASKED', '0', false, 'ASK_AGAIN', 'MERCHANT']);
    }
    await rejectsWith(expire(w, lost), 'VR412', /time ends only a request that was not sent/);
    await rejectsWith(expire(w, held), 'VR412', /not over/);
    await rejectsWith(send(w, late), 'VR412', /not sent when it is NOT_ASKED/);
    await rejectsWith(w.api.call('cancel_collection', [late.intent_id]), 'VR412', /ended already: NOT_ASKED/);
    assert.deepEqual(await outboxTypes(w.tenant, late.intent_id), ['collection_intent.accepted', 'collection_intent.not_asked']);
    assert.deepEqual(await brief(w, lost), ['ASKED', '0', true, 'INVESTIGATE', 'VOLUMERAIL']);

    await answers(w, {}, { integration: 'fake-processor/v2/test-pack' });
    await rejectsWith(send(w, held), 'VR412', /written for the integration fake-processor\/v1\/test-pack/);
    await answers(w, {});
    await answers(w, { REFERENCE_IS_UNIQUE: 'UNKNOWN' });
    await rejectsWith(send(w, held), 'VR423', /REFERENCE_IS_UNIQUE/);
    await rejectsWith(askPlayer(w), 'VR423', /REFERENCE_IS_UNIQUE/);
    await answers(w, {});

    await admin.query("SELECT vr.freeze_book($1, 'fixture')", [w.book]);
    await rejectsWith(send(w, held), 'VR423', /frozen/);
    await rejectsWith(askPlayer(w), 'VR423', /frozen/);
    await approveUnfreeze(f.checkerB, await proposeUnfreeze(w));
    await w.ops.call('pause_tenant', ['the merchant reports a stolen key']);
    await rejectsWith(send(w, held), 'VR423', /paused/);
    await rejectsWith(askPlayer(w), 'VR423', /paused/);
    // What has come in is recorded all the same.
    assert.equal((await paid(w, lost, '100')).intent_id, lost.intent_id);
    await resume(w, f);
    assert.equal((await send(w, held)).exchange, 1);
    await assertBookIntegrity(w.book);
  });

  test('the merchant takes a request back while nobody was asked, and not afterwards', async () => {
    const w = await merchantWorld();
    const [x, y] = [await askPlayer(w), await askPlayer(w)];
    const cancel = (i: Asked) => w.api.call<{ state: string; replayed: boolean }>('cancel_collection', [i.intent_id]);
    assert.deepEqual([(await cancel(x)).replayed, (await cancel(x)).replayed], [false, true]);
    assert.deepEqual(await brief(w, x), ['CANCELLED', '0', false, 'ASK_AGAIN', 'MERCHANT']);
    await rejectsWith(send(w, x), 'VR412', /not sent when it is CANCELLED/);
    await send(w, y);
    await rejectsWith(cancel(y), 'VR412', /only the processor can say/);
    await paid(w, y, '100');
    await rejectsWith(cancel(y), 'VR412', /ended already: PAID/);
    // Whatever these books believed: the money is there.
    assert.equal((await paid(w, x, '100')).intent_id, x.intent_id);
    assert.deepEqual(await brief(w, x), ['PAID', '100', false, 'NONE', null]);
    await assertBookIntegrity(w.book);
  });
});

describe('what the player paid', { concurrency: 6 }, () => {
  test('the credit names the request, and from then on both know each other; a second message about it changes nothing', async () => {
    const w = await merchantWorld();
    const x = await askPlayer(w, { amount: '500' });
    await send(w, x);
    const movementRef = `collection-${uid()}`;
    const c = await paid(w, x, '500', { movementRef });
    assert.deepEqual([c.intent_id, c.replayed], [x.intent_id, false]);
    assert.deepEqual(await brief(w, x), ['PAID', '500', false, 'NONE', null]);
    const { payments } = await status(w, x);
    assert.deepEqual(payments.map((p) => [p.collection_id, p.state, p.refundable, p.intent_id]), [[c.collection_id, 'PROVISIONAL', '0', x.intent_id]]);
    assert.equal((await w.api.call<{ intent_id: string }>('collection_status', [c.collection_id])).intent_id, x.intent_id);
    assert.deepEqual(await paid(w, x, '500', { movementRef, source: 'STATUS_QUERY' }), { ...c, replayed: true });
    // The answer of the gateway may come later than the money.
    assert.deepEqual(await heard(w, x, 'ACKNOWLEDGED'), { intent_id: x.intent_id, state: 'PAID', ignored: true });
    // From here on it is a payment like any other: released, and given back.
    await w.recon.call('release_collection', [await releaseEvidence(w, movementRef, '500')]);
    assert.equal((await status(w, x)).payments[0]!.refundable, '500');
    assert.deepEqual(await outboxTypes(w.tenant, x.intent_id),
                     ['collection_intent.accepted', 'collection_intent.dispatch_committed', 'collection_intent.paid']);
    await assertBookIntegrity(w.book);
  });

  test('money that names no request, or one that nobody knows, is recorded; a later message may name it, and only one request', async () => {
    const w = await merchantWorld();
    const [x, y] = [await askPlayer(w), await askPlayer(w)];
    for (const i of [x, y]) await send(w, i);
    const unnamed = `collection-${uid()}`;
    const c = await paid(w, x, '100', { movementRef: unnamed, providerExecutionId: undefined });
    assert.deepEqual([c.intent_id, (await status(w, x)).status], [null, 'ASKED']);
    assert.equal((await paid(w, x, '70', { providerExecutionId: crypto.randomUUID() })).intent_id, null);
    assert.deepEqual(await paid(w, x, '100', { movementRef: unnamed, source: 'STATUS_QUERY' }), { ...c, intent_id: x.intent_id, replayed: true });
    assert.deepEqual(await brief(w, x), ['PAID', '100', false, 'NONE', null]);
    await rejectsWith(paid(w, y, '100', { movementRef: unnamed, payerRef: x.payer }), 'VR409', /payment of another request/);
    assert.deepEqual([(await status(w, y)).status, (await status(w, x)).received], ['ASKED', '100']);
    // A request of another account of the processor is not named by this one.
    const other = await merchantWorld();
    const z = await askPlayer(other);
    assert.equal((await paid(w, x, '30', { providerExecutionId: z.provider_execution_id })).intent_id, null);
    assert.equal((await status(other, z)).received, '0');
    await assertBookIntegrity(w.book);
  });

  test('what differs from the request is said: the amount, the payer, a second payment', async () => {
    const w = await merchantWorld();
    const differs = async (x: Asked) => { const a = await status(w, x); return [a.status, a.received, a.differs, a.next_action, a.next_action_by]; };
    const [less, other, twice] = [await askPlayer(w), await askPlayer(w), await askPlayer(w)];
    await paid(w, less, '99');
    await paid(w, other, '100', { payerRef: sha(`payer-${uid()}`) });
    await paid(w, twice, '100');
    await paid(w, twice, '100');
    assert.deepEqual(await differs(less), ['PAID', '99', ['AMOUNT'], 'CHECK_PAYMENT', 'MERCHANT']);
    assert.deepEqual(await differs(other), ['PAID', '100', ['PAYER'], 'CHECK_PAYMENT', 'MERCHANT']);
    assert.deepEqual(await differs(twice), ['PAID', '200', ['AMOUNT', 'SEVERAL'], 'CHECK_PAYMENT', 'MERCHANT']);
    await assertBookIntegrity(w.book);
  });
});

describe('what the player did not pay', { concurrency: 6 }, () => {
  test('only the processor says so, and money that comes nevertheless is recorded', async () => {
    const w = await merchantWorld();
    const x = await askPlayer(w);
    await send(w, x);
    await rejectsWith(recognizeRefusal(w, await refused(w, { provider_execution_id: crypto.randomUUID() })), 'VR412', /unknown execution identity/);
    const no = await refused(w, x);
    assert.deepEqual(await recognizeRefusal(w, no), { outcome: 'NOT_PAID', intent_id: x.intent_id, replayed: false });
    assert.equal((await recognizeRefusal(w, await refused(w, x, { source: 'STATUS_QUERY' }))).replayed, true);
    assert.deepEqual(await brief(w, x), ['NOT_PAID', '0', false, 'ASK_AGAIN', 'MERCHANT']);
    assert.deepEqual([(await heard(w, x, 'UNKNOWN')).ignored, (await status(w, x)).status], [true, 'NOT_PAID']);
    await paid(w, x, '100');
    assert.deepEqual(await brief(w, x), ['PAID', '100', false, 'NONE', null]);
    assert.deepEqual(await outboxTypes(w.tenant, x.intent_id), ['collection_intent.accepted', 'collection_intent.dispatch_committed',
      'collection_intent.not_paid', 'collection_intent.paid']);
    await assertBookIntegrity(w.book);
  });

  test('a refusal that is not known to be final leaves it open whether money comes, and an older one is overtaken by the money', async () => {
    const w = await merchantWorld();
    await answers(w, { REJECTION_IS_FINAL: 'UNKNOWN' });
    const [x, y, z] = [await askPlayer(w), await askPlayer(w), await askPlayer(w)];
    for (const i of [x, y, z]) await send(w, i);
    await recognizeRefusal(w, await refused(w, x));
    assert.deepEqual(await brief(w, x), ['NOT_PAID', '0', true, 'DECIDE', 'MERCHANT']);
    // The refusal came first, and is read after the money.
    const early = await refused(w, y);
    await paid(w, y, '100');
    assert.equal((await recognizeRefusal(w, early)).outcome, 'OVERTAKEN');
    // One that came after the money contradicts it: a person has to look, and the money stays where it is.
    await paid(w, z, '100');
    await rejectsWith(recognizeRefusal(w, await refused(w, z)), 'VR412', /the processor says that there is none/);
    assert.deepEqual([(await status(w, z)).status, await openEvidence(w)], ['PAID', ['NO_EXECUTION never tried']]);
    await assertBookIntegrity(w.book);
  });

  test('a final refusal contradicts the money also when it is older', async () => {
    const w = await merchantWorld();
    const x = await askPlayer(w);
    await send(w, x);
    const early = await refused(w, x);
    await paid(w, x, '100');
    await rejectsWith(recognizeRefusal(w, early), 'VR412', /the processor says that there is none/);
  });
});

describe('who may ask and who may know', () => {
  test('a key asks with the collection scope and looks with the read scope, and only its own merchant', async () => {
    const [w, other] = [await merchantWorld(), await merchantWorld()];
    const x = await askPlayer(w);
    const [reads, asks] = [await apiKey(w.tenant, ['read']), await apiKey(w.tenant, ['collection'])];
    assert.equal((await status(w, x, reads)).status, 'ACCEPTED');
    await rejectsWith(status(w, x, asks), 'VR403', /do not include read/);
    await rejectsWith(askPlayer(w, { k: reads }), 'VR403', /do not include collection/);
    await rejectsWith(reads.call('cancel_collection', [x.intent_id]), 'VR403', /do not include collection/);
    assert.equal((await askPlayer(w, { k: asks })).state, 'ACCEPTED');
    await rejectsWith(status(w, x, other.api), 'VR403', /not in the caller's scope/);
    await rejectsWith(other.api.call('cancel_collection', [x.intent_id]), 'VR403', /not in the caller's scope/);
    await rejectsWith(other.gateway.call('dispatch_collection', [x.intent_id, `send-${uid()}`]), 'VR403', /not in the caller's scope/);
    await rejectsWith(askPlayer(other, { book: w.book }), 'VR403', /not a servicing book in the caller's scope/);
    await rejectsWith(w.recon.call('dispatch_collection', [x.intent_id, `send-${uid()}`]), '42501');
    assert.equal((await status(w, x)).status, 'ACCEPTED');
  });
});

describe('a request after a restore', () => {
  test('it may have been sent in the time that the books lost: it is neither sent again nor taken back, and only the processor ends it', async () => {
    const database = await copyDatabase('vr_intents');
    const db = adminFor(database);
    try {
      const w = await merchantWorld({ database });
      const [x, y, cancelled, ended] = [await askPlayer(w), await askPlayer(w), await askPlayer(w), await askPlayer(w, { seconds: 1 })];
      await w.api.call('cancel_collection', [cancelled.intent_id]);
      await timeOver(ended, 0, db);
      await expire(w, ended);
      const prov = await provisioner(database);
      const { recovery_id } = await prov.call<{ recovery_id: string }>('prov_begin_recovery', ['primary lost; restored from the last backup']);
      await rejectsWith(status(w, x), 'VR423', /has not resumed since a recovery/);
      await prov.call('prov_complete_recovery_inventory', [recovery_id, 0]);
      await resume(w, await financeFor(w.tenant, database));
      assert.deepEqual(await brief(w, x), ['UNKNOWN', '0', true, 'INVESTIGATE', 'VOLUMERAIL']);
      await rejectsWith(send(w, x), 'VR423', /older authority epoch/);
      await rejectsWith(w.api.call('cancel_collection', [x.intent_id]), 'VR412', /only the processor can say/);
      await timeOver(x, 0, db);
      await rejectsWith(expire(w, x), 'VR412', /time ends only a request that was not sent/);
      assert.deepEqual(await brief(w, x), ['UNKNOWN', '0', true, 'INVESTIGATE', 'VOLUMERAIL']);
      // What had ended in these books was not sent afterwards either.
      assert.deepEqual([(await status(w, cancelled)).status, (await status(w, ended)).status], ['CANCELLED', 'NOT_ASKED']);
      await recognizeRefusal(w, await refused(w, x));
      await paid(w, y, '100');
      assert.deepEqual([(await status(w, x)).status, (await status(w, y)).status], ['NOT_PAID', 'PAID']);
      await assertBookIntegrity(w.book, db);
    } finally {
      await dropDatabase(database);
    }
  });
});
