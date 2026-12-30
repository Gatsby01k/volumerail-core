// A request to a player that nobody answers (0074), after the foundation's "Expiry screen does not say 'money cannot arrive'; late-payment
// investigation path". Once its time is over it waits in the queue of operations: first for the answer of the processor, then for a person,
// who may end the search. That decides nothing about money, so whatever the processor says later still counts. After every story the harness
// holds the queue, the questions for the processor and what the merchant is told against the books.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, adminFor, anotherAccount, askPlayer, assertBookIntegrity, bound, copyDatabase, dropDatabase, financeFor, integrate, loginId, merchantWorld,
  nonZero, observe, outboxTypes, person, prefund, provisioner, rejectsWith, releaseEvidence, resume, row, scalar, stopsAtCommit, timeOver, uid, uuid,
  waitsForLock, type Asked, type BookOfWork, type Found, type IntentTold, type LateWork, type MerchantWorld, type OpenQuestions, type WorkItem,
  type WorkOverdue,
} from './harness.ts';

type Request = Pick<Asked, 'intent_id'>;
const BECAUSE = 'the processor finds nothing under this name';
const close = (w: MerchantWorld, x: Request, reason: string | null = BECAUSE, k: Kernel = w.ops) =>
  k.call<{ intent_id: string; state: string; replayed: boolean }>('close_collection', [x.intent_id, reason]);
const send = (w: MerchantWorld, x: Request, key = `send-${uid()}`) => w.gateway.call('dispatch_collection', [x.intent_id, key]);
/** A request that was handed out, and whose time has been over for so many seconds. */
const unanswered = async (w: MerchantWorld, o: Parameters<typeof askPlayer>[1] = {}, seconds = 1): Promise<Asked> => {
  const x = await askPlayer(w, o);
  await send(w, x);
  await timeOver(x, seconds);
  return x;
};
/** The player pays after all, or the processor says that nobody will. */
const paid = async (w: MerchantWorld, x: Asked, movementRef = `credit-${uid()}`) => w.recon.call<{ collection_id: string; intent_id: string }>(
  'recognize_collection', [await observe(w, { assertion: 'COLLECTION_CREDIT', amount: '100', movementRef, payerRef: x.payer,
                                              providerExecutionId: x.provider_execution_id })]);
const refused = async (w: MerchantWorld, x: Asked) => w.recon.call<{ outcome: string }>('recognize_no_execution',
  [await observe(w, { assertion: 'NO_EXECUTION', providerExecutionId: x.provider_execution_id })]);

const told = (w: MerchantWorld, x: Request) => w.api.call<IntentTold>('collection_intent_status', [x.intent_id]);
const brief = async (w: MerchantWorld, x: Request) => {
  const a = await told(w, x);
  return [a.status, a.received, a.may_still_arrive, a.next_action, a.next_action_by];
};
const books = async (w: MerchantWorld, o: { result?: number; review?: number } = {}) => (await w.ops.call<{ books: BookOfWork[] }>('work_queue', {
  ...(o.result === undefined ? {} : { p_result_seconds: o.result }), ...(o.review === undefined ? {} : { p_review_seconds: o.review }) })).books;
/** The requests that wait in the queue of the first account. */
const waiting = async (w: MerchantWorld, o: Parameters<typeof books>[1] = {}): Promise<WorkItem[]> =>
  (await books(w, o))[0]!.items.filter((i) => i.queue === 'REQUEST');
const steps = async (w: MerchantWorld, o: Parameters<typeof books>[1] = {}) =>
  (await waiting(w, o)).map((i) => `${i.owner} ${i.next_action}${i.escalated ? ', late' : ''}`);
/** The requests that the worker asks the processor about. */
const questions = async (w: MerchantWorld) => (await w.recon.call<OpenQuestions>('open_questions', [w.perimeter])).questions.map((q) => q.subject_id);
const seconds = (i: WorkItem) => (Date.parse(i.escalate_at) - Date.parse(i.waits_since)) / 1000;
const known = async (w: MerchantWorld, answers: Record<string, string>) => integrate(await provisioner(), w.processorParty, w.asset, { answers });

describe('a request to a player that nobody answers', { concurrency: 8 }, () => {
  test('waits in the queue of operations from the end of its time on: for the answer of the processor, and after a day for a person', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const x = await askPlayer(w, { amount: '700' });
    await send(w, x);
    assert.deepEqual(await waiting(w), [], 'what waits for the player is the work of nobody');
    await timeOver(x, 60);
    const { open_until, asked_at } = await told(w, x);
    const [item, ...more] = await waiting(w);
    assert.deepEqual([{ ...item!, escalate_at: undefined }, seconds(item!), more], [{
      queue: 'REQUEST', subject_type: 'collection_intent', subject_id: x.intent_id, amount: '700', fee: null, waits_since: open_until,
      owner: 'reconciliation', next_action: 'AWAIT_ANSWER', escalate_at: undefined, escalated: false, source: null, evidence_at: null,
      evidence_age_seconds: null, facts: { state: 'DISPATCH_COMMITTED', provider_execution_id: x.provider_execution_id, asked_at } }, 86_400, []]);
    assert.deepEqual([await steps(w, { review: 61 + 60 }), await steps(w, { review: 30 })],
                     [['reconciliation AWAIT_ANSWER'], ['operations INVESTIGATE, late']]);
    // What a player was asked for is no money of the account.
    const [b] = await books(w);
    assert.deepEqual([b!.adds_up, new Set(Object.values(b!.explained)), b!.queues.REQUEST],
                     [true, new Set(['0']), { items: 1, to_do: 0, escalated: 0, amount: '700', fee: '0' }]);
    // What was heard of the send changes nothing.
    await w.gateway.call('record_collection_outcome', [x.intent_id, 'UNKNOWN']);
    assert.deepEqual((await waiting(w)).map((i) => [i.next_action, i.facts.state]), [['AWAIT_ANSWER', 'UNKNOWN']]);
    await assertBookIntegrity(w.book);
  });

  test('one that nobody has sent waits there until the gateway ends it, and nobody else can', async () => {
    const w = await merchantWorld();
    const x = await askPlayer(w);
    assert.deepEqual(await waiting(w), []);
    await timeOver(x, 60);
    const [item] = await waiting(w);
    assert.deepEqual([await steps(w), seconds(item!), item!.facts.asked_at], [['gateway EXPIRE'], 300, null]);
    assert.deepEqual(await steps(w, { result: 30, review: 1 }), ['gateway EXPIRE, late'], 'the gateway should have ended it long ago');
    await rejectsWith(close(w, x), 'VR412', /nobody has sent this request/);
    await w.gateway.call('expire_collection', [x.intent_id]);
    assert.deepEqual([await waiting(w), await brief(w, x)], [[], ['NOT_ASKED', '0', false, 'ASK_AGAIN', 'MERCHANT']]);
    await assertBookIntegrity(w.book);
  });

  test('a person ends the search: nobody asks the processor any more, the queue is empty, no money moves, and the merchant decides', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const [x, y] = [await unanswered(w, { amount: '700' }), await unanswered(w)];
    const held = [await nonZero(w.book), await scalar('SELECT count(*)::int FROM vr.journal WHERE book_id = $1', [w.book])];
    assert.deepEqual([await questions(w), await brief(w, x)], [[x.intent_id, y.intent_id], ['ASKED', '0', true, 'INVESTIGATE', 'VOLUMERAIL']]);
    assert.deepEqual(await close(w, x), { intent_id: x.intent_id, state: 'CLOSED', replayed: false });
    assert.deepEqual([await questions(w), (await waiting(w)).map((i) => i.subject_id)], [[y.intent_id], [y.intent_id]]);
    assert.deepEqual(await brief(w, x), ['CLOSED', '0', true, 'DECIDE', 'MERCHANT']);
    assert.deepEqual([await nonZero(w.book), await scalar('SELECT count(*)::int FROM vr.journal WHERE book_id = $1', [w.book])], held);
    assert.deepEqual((await outboxTypes(w.tenant, x.intent_id)).slice(-1), ['collection_intent.closed']);

    // The same call gives the same answer, and says so. The reason and whoever gave it stay with the request.
    assert.deepEqual(await close(w, x), { intent_id: x.intent_id, state: 'CLOSED', replayed: true });
    await rejectsWith(close(w, x, 'another reason'), 'VR409', /for another reason or by somebody else/);
    const colleague = await bound('operations', w.tenant, await person('ops'));
    await rejectsWith(close(w, x, BECAUSE, colleague), 'VR409', /for another reason or by somebody else/);
    assert.deepEqual(await row(
      `SELECT i.closed_reason, l.login_id::text AS login, i.closed_by_person_id = l.person_id AS person
         FROM vr.collection_intent i JOIN vr.login_binding l ON l.login_name = i.closed_by_login WHERE i.intent_id = $1`, [x.intent_id]),
      { closed_reason: BECAUSE, login: await loginId(w.ops), person: true });
    await assertBookIntegrity(w.book);
  });

  test('the merchant is told that it was closed, in its list, its figures and by an event, and not why', async () => {
    const w = await merchantWorld();
    const x = await unanswered(w, { amount: '700' });
    await close(w, x, 'the processor lost its records');
    const list = await w.api.call<{ payments: IntentTold[] }>('merchant_payments', [w.book, 'REQUEST']);
    const found = await w.api.call<{ payments: Found[] }>('find_payments', [x.provider_execution_id]);
    assert.deepEqual([list.payments.map((p) => p.status), found.payments.map((f) => f.payment.next_action)], [['CLOSED'], ['DECIDE']]);
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const figures = await w.api.call<{ books: { requests: Record<string, { requests: number; amount: string }> }[] }>('payment_figures', [yesterday, today]);
    const one = { requests: 1, amount: '700' };
    assert.deepEqual([figures.books[0]!.requests.asked, figures.books[0]!.requests.unclear, figures.books[0]!.requests.not_paid],
                     [one, one, { requests: 0, amount: '0' }], 'nobody knows whether it was paid');
    const { rows: events } = await admin.query('SELECT payload FROM vr.outbox WHERE tenant_id = $1', [w.tenant]);
    // U1209 keeps what is said here, so it names no day: the figures begin yesterday.
    assert.doesNotMatch(JSON.stringify([await told(w, x), list, found, figures, events]).replace(/"\d{4}-\d\d-\d\d"/g, '"<day>"'), /lost its records/);
    await assertBookIntegrity(w.book);
  });

  test('what the player may still answer, what has ended and what belongs to somebody else is not closed, and nobody closes it without a reason', async () => {
    const w = await merchantWorld();
    const x = await askPlayer(w);
    await send(w, x);
    await rejectsWith(close(w, x), 'VR412', /the time of this request is not over/);
    await timeOver(x);
    for (const reason of [null, '', 'no', 'x'.repeat(501)]) await rejectsWith(close(w, x, reason), 'VR422', /a reason of 3-500 characters/);
    const other = await merchantWorld();
    await rejectsWith(close(other, x), 'VR403');
    await rejectsWith(close(w, { intent_id: uuid() }), 'VR403');
    const ended: Record<string, Asked> = { PAID: x, NOT_PAID: await unanswered(w), CANCELLED: await askPlayer(w), NOT_ASKED: await askPlayer(w) };
    await paid(w, x);
    await refused(w, ended.NOT_PAID!);
    await w.api.call('cancel_collection', [ended.CANCELLED!.intent_id]);
    await timeOver(ended.NOT_ASKED!);
    await w.gateway.call('expire_collection', [ended.NOT_ASKED!.intent_id]);
    for (const [state, request] of Object.entries(ended)) {
      await rejectsWith(close(w, request), 'VR412', new RegExp(`this request has ended: ${state}`));
      assert.equal((await told(w, request)).status, state);
    }
    assert.equal(await scalar('SELECT count(closed_at)::int FROM vr.collection_intent WHERE tenant_id = $1', [w.tenant]), 0);
    await assertBookIntegrity(w.book);
  });

  test('whatever the processor says later counts as if nobody had closed it, and nothing else can happen to the request', async () => {
    const w = await merchantWorld();
    const [x, y, z] = [await unanswered(w), await unanswered(w), await unanswered(w)];
    for (const i of [x, y, z]) await close(w, i);
    const movementRef = `credit-${uid()}`;
    const { collection_id } = await paid(w, x, movementRef);
    assert.deepEqual(await brief(w, x), ['PAID', '100', false, 'NONE', null]);
    await w.recon.call('release_collection', [await releaseEvidence(w, movementRef, '100')]);
    assert.deepEqual((await told(w, x)).payments.map((p) => [p.collection_id, p.state, p.refundable]), [[collection_id, 'AVAILABLE', '100']]);
    await refused(w, y);
    assert.deepEqual(await brief(w, y), ['NOT_PAID', '0', false, 'ASK_AGAIN', 'MERCHANT']);
    // The gateway comes with its notes, and the merchant wants to take it back.
    assert.deepEqual(await w.gateway.call('record_collection_outcome', [z.intent_id, 'UNKNOWN']), { intent_id: z.intent_id, state: 'CLOSED', ignored: true });
    await rejectsWith(send(w, z), 'VR412', /not sent when it is CLOSED/);
    await rejectsWith(w.gateway.call('expire_collection', [z.intent_id]), 'VR412');
    await rejectsWith(w.api.call('cancel_collection', [z.intent_id]), 'VR412', /only the processor can say that no money comes/);
    assert.deepEqual([(await told(w, z)).status, await scalar('SELECT count(closed_at)::int FROM vr.collection_intent WHERE tenant_id = $1', [w.tenant])],
                     ['CLOSED', 3], 'who closed them, and why, is still there');
    await assertBookIntegrity(w.book);
  });

  test('after a refusal that the processor may take back, too, the merchant decides: nobody can find out more', async () => {
    const w = await merchantWorld();
    await known(w, { REJECTION_IS_FINAL: 'UNKNOWN' });
    const x = await unanswered(w);
    await refused(w, x);
    assert.deepEqual([await brief(w, x), await waiting(w), await questions(w)], [['NOT_PAID', '0', true, 'DECIDE', 'MERCHANT'], [], []]);
    await assertBookIntegrity(w.book);
  });

  test('a person closes it at the moment in which the money comes: the request is paid, whoever was first', async () => {
    const w = await merchantWorld();
    const [x, y] = [await unanswered(w), await unanswered(w)];
    const colleague = await stopsAtCommit('operations', w.tenant, await person('ops'));
    const closes = close(w, x, BECAUSE, colleague.k);
    await colleague.atCommit;
    const pays = paid(w, x);
    await waitsForLock(w.recon);
    colleague.release();
    assert.deepEqual([(await closes).state, (await pays).intent_id, (await told(w, x)).status], ['CLOSED', x.intent_id, 'PAID']);

    const worker = await stopsAtCommit('reconciliation', w.tenant);
    const credit = await observe(w, { assertion: 'COLLECTION_CREDIT', amount: '100', movementRef: `credit-${uid()}`, payerRef: y.payer,
                                      providerExecutionId: y.provider_execution_id });
    const comes = worker.k.call('recognize_collection', [credit]);
    await worker.atCommit;
    const late = rejectsWith(close(w, y), 'VR412', /this request has ended: PAID/);
    await waitsForLock(w.ops);
    worker.release();
    await Promise.all([comes, late]);
    assert.equal((await told(w, y)).status, 'PAID');
    await assertBookIntegrity(w.book);
  });

  test('that nobody ends it or answers it is told as everything else that waits too long: once, and again when somebody else has to act', async () => {
    const w = await merchantWorld();
    const announce = async (o: { result: number; review: number }) => (await w.recon.call<{ books: LateWork[] }>('announce_late_work',
      { p_result_seconds: o.result, p_review_seconds: o.review })).books[0]!.announced;
    const events = async () => (await admin.query<{ payload: WorkOverdue }>(
      `SELECT payload FROM vr.outbox WHERE tenant_id = $1 AND event_type = 'book.work_overdue' ORDER BY outbox_id`, [w.tenant])).rows
      .map(({ payload: e }) => `${e.queue} ${e.new}/${e.late} ${e.amount}: ${e.steps.map((s) => `${s.new} ${s.owner} ${s.next_action}`).join(', ')}`);
    const x = await unanswered(w, { amount: '700' }, 60);
    const y = await askPlayer(w, { amount: '50' });
    await timeOver(y, 60);
    assert.deepEqual([await announce({ result: 600, review: 600 }), await events()], [0, []], 'there is time left');
    assert.deepEqual([await announce({ result: 30, review: 600 }), await events()], [1, ['REQUEST 1/1 50: 1 gateway EXPIRE']]);
    assert.deepEqual([await announce({ result: 30, review: 30 }), (await events()).slice(1)], [1, ['REQUEST 1/2 750: 1 operations INVESTIGATE']]);
    assert.equal(await announce({ result: 30, review: 30 }), 0, 'once');
    await close(w, x);
    await w.gateway.call('expire_collection', [y.intent_id]);
    assert.equal(await announce({ result: 1, review: 1 }), 0);
    await assertBookIntegrity(w.book);
  });

  test('each account of a merchant shows its own requests', async () => {
    const w = await merchantWorld();
    const second = await anotherAccount(w);
    const [x, y] = [await unanswered(w, { amount: '700' }), await askPlayer(w, { amount: '50', book: second.book })];
    await timeOver(y, 1);
    const shown = new Map((await books(w)).map((b) => [b.book_id, b.items.filter((i) => i.queue === 'REQUEST').map((i) => i.subject_id)]));
    assert.deepEqual([shown.size, shown.get(w.book), shown.get(second.book)], [2, [x.intent_id], [y.intent_id]]);
    for (const book of [w.book, second.book]) await assertBookIntegrity(book);
  });
});

describe('a request to a player of before a restore', () => {
  test('waits for an answer although the books take it for unsent: the lost ones may have sent it, and a person may close it once its time is over',
    async () => {
      const database = await copyDatabase('vr_closed');
      const db = adminFor(database);
      try {
        const w = await merchantWorld({ database });
        const [x, y] = [await askPlayer(w), await askPlayer(w)];
        const prov = await provisioner(database);
        const { recovery_id } = await prov.call<{ recovery_id: string }>('prov_begin_recovery', ['primary lost; restored from the last backup']);
        await prov.call('prov_complete_recovery_inventory', [recovery_id, 0]);
        await resume(w, await financeFor(w.tenant, database));
        await rejectsWith(close(w, x), 'VR412', /the time of this request is not over/);
        assert.deepEqual([await waiting(w), (await questions(w)).sort()], [[], [x.intent_id, y.intent_id].sort()]);
        for (const i of [x, y]) await timeOver(i, 60, db);
        assert.deepEqual([await steps(w), await steps(w, { review: 30 })],
          [Array(2).fill('reconciliation AWAIT_ANSWER'), Array(2).fill('operations INVESTIGATE, late')], 'time does not end them, and so not the gateway');
        await close(w, x);
        assert.deepEqual([await questions(w), (await waiting(w)).map((i) => i.subject_id)], [[y.intent_id], [y.intent_id]]);
        assert.deepEqual(await brief(w, x), ['CLOSED', '0', true, 'DECIDE', 'MERCHANT']);
        await paid(w, x);
        assert.equal((await told(w, x)).status, 'PAID');
        await assertBookIntegrity(w.book, db);
      } finally {
        await dropDatabase(database);
      }
    });
});
