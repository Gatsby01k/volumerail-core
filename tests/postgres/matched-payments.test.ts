// Two people say which request a payment answers (0075), after the foundation's "Manual match requires amount/currency/account/reference
// evidence; correction needs separate approval". A payment that names no request, or one that the books do not know, waits for them if its
// payer was asked for money. What the processor itself has said they do not change; what people have said they may correct in the same way.
// After every story the harness holds the requests, the payments, the figures and the queue against the evidence and the matches.
//
//   VR_MATCHES_SEED=<n>  reproduce a run      VR_MATCHES_RUNS=<n> / VR_MATCHES_STEPS=<n>  scale it

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel, KernelError } from '../../modules/finance/kernel.ts';
import {
  admin, adminFor, anotherAccount, approveMatch, askPlayer, assertBookIntegrity, behindTheTriggers, collectionStatement, copyDatabase, countDaysAgain,
  dropDatabase, financeFor, integrate, merchantWorld, nameless, nonZero, notExecuted, observe, outboxTypes, prefund, proposeMatch, provisioner,
  recognize, rejectsWith, releaseEvidence, resume, scalar, sha, stopsAtCommit, timeOver, uid, uuid, waitsForLock, type Asked, type BookFigures, type BookOfWork,
  type FinancePair, type IntentTold, type LateWork, type Matched, type MerchantWorld, type OpenQuestions, type WorkOverdue,
} from './harness.ts';
import { mulberry32 } from './link.ts';

type Request = Pick<Asked, 'intent_id'>;
const send = (w: MerchantWorld, x: Request) => w.gateway.call('dispatch_collection', [x.intent_id, `send-${uid()}`]);
/** A player was asked. */
const asked = async (w: MerchantWorld, o: Parameters<typeof askPlayer>[1] = {}): Promise<Asked> => {
  const x = await askPlayer(w, o);
  await send(w, x);
  return x;
};
interface Paid { collection_id: string; intent_id: string | null; replayed: boolean }
/** What the processor says of a payment: it names the request, or another one, or none. */
const says = (w: MerchantWorld, o: { payer: string; names?: string; amount?: string; movementRef?: string }) =>
  observe(w, { assertion: 'COLLECTION_CREDIT', amount: o.amount ?? '100', movementRef: o.movementRef ?? `credit-${uid()}`, payerRef: o.payer,
               ...(o.names === undefined ? {} : { providerExecutionId: o.names }) });
const pays = async (w: MerchantWorld, x: Asked, amount = '100'): Promise<Paid> =>
  w.recon.call<Paid>('recognize_collection', [await says(w, { payer: x.payer, names: x.provider_execution_id, amount })]);
const movementOf = (collection: string) => scalar<string>('SELECT movement_ref FROM vr.collection WHERE collection_id = $1', [collection]);

const match = async (f: FinancePair, collection: string, intent: string | null, differs: string[] = []): Promise<Matched> =>
  approveMatch(f.checkerB, await proposeMatch(f.makerA, collection, intent, { differs }));
const told = (w: MerchantWorld, x: Request) => w.api.call<IntentTold>('collection_intent_status', [x.intent_id]);
const status = async (w: MerchantWorld, x: Request) => (await told(w, x)).status;
const brief = async (w: MerchantWorld, x: Request) => {
  const a = await told(w, x);
  return [a.status, a.received, a.differs, a.next_action];
};
const books = async (w: MerchantWorld) => (await w.ops.call<{ books: BookOfWork[] }>('work_queue', [])).books;
/** The payments of the first account that wait for somebody who says what they answer. */
const unmatched = async (w: MerchantWorld) => (await books(w)).find((b) => b.book_id === w.book)!.items.filter((i) => i.queue === 'UNMATCHED');
const steps = async (w: MerchantWorld) => (await unmatched(w)).map((i) => `${i.subject_id} ${i.owner} ${i.next_action}`);
const offered = async (w: MerchantWorld) => (await unmatched(w)).map((i) => (i.facts.requests as { intent_id: string }[]).map((x) => x.intent_id));
/** The requests that the worker asks the processor about. */
const questions = async (w: MerchantWorld) => (await w.recon.call<OpenQuestions>('open_questions', [w.perimeter])).questions
  .filter((q) => q.about === 'REQUEST').map((q) => q.subject_id);
const known = async (w: MerchantWorld, answers: Record<string, string>) => integrate(await provisioner(), w.processorParty, w.asset, { answers });
/** The merchant asked for it so many days earlier, and the time of the request ended that much earlier too. */
const earlier = async (w: MerchantWorld, x: Request, days: number): Promise<void> => {
  await behindTheTriggers(`UPDATE vr.collection_intent SET created_at = created_at - make_interval(days => $2),
                             open_until = open_until - make_interval(days => $2) WHERE intent_id = $1`, [x.intent_id, days]);
  await countDaysAgain(w.perimeter);
};
const world = async (): Promise<{ w: MerchantWorld; f: FinancePair }> => {
  const w = await merchantWorld();
  return { w, f: await financeFor(w.tenant) };
};

describe('two people say which request a payment answers', { concurrency: 8 }, () => {
  test('a payment that names no request waits for them if its payer was asked, and once they have said it the request is paid', async () => {
    const { w, f } = await world();
    await prefund(w, '1000');
    const x = await asked(w, { amount: '700' });
    const c = await nameless(w, x, '700');
    const held = [await nonZero(w.book), await scalar('SELECT count(*)::int FROM vr.journal WHERE book_id = $1', [w.book])];
    const { asked_at } = await told(w, x);
    const [item, ...more] = await unmatched(w);
    assert.deepEqual([{ ...item!, waits_since: null, escalate_at: null, evidence_at: null, evidence_age_seconds: null }, more], [{
      queue: 'UNMATCHED', subject_type: 'collection', subject_id: c, amount: '700', fee: null, waits_since: null, owner: 'finance',
      next_action: 'PROPOSE', escalate_at: null, escalated: false, source: 'CALLBACK', evidence_at: null, evidence_age_seconds: null,
      facts: { movement_ref: await movementOf(c), requests: [{ intent_id: x.intent_id, amount: '700', state: 'DISPATCH_COMMITTED', asked_at }] },
    }, []]);
    assert.equal(Date.parse(item!.escalate_at) - Date.parse(item!.waits_since), 86_400_000);
    assert.deepEqual(await brief(w, x), ['ASKED', '0', [], 'AWAIT_PLAYER'], 'the merchant is told of no guess');

    const p = await proposeMatch(f.makerA, c, x.intent_id);
    assert.deepEqual([p.collection_id, p.amount, p.from_intent_id, p.intent_id, p.differs], [c, '700', null, x.intent_id, []]);
    assert.deepEqual([await steps(w), await status(w, x)], [[`${c} finance AWAIT_APPROVAL`], 'ASKED']);
    await rejectsWith(approveMatch(f.makerA2, p), 'VR428', /maker and checker must be different people/);
    assert.deepEqual(await approveMatch(f.checkerB, p), { collection_id: c, from_intent_id: null, from_state: null, intent_id: x.intent_id, differs: [] });
    await rejectsWith(approveMatch(f.checkerB, p), 'VR409', /this approval was already consumed/);

    const now = await told(w, x);
    assert.deepEqual([now.status, now.received, now.differs, now.may_still_arrive, now.next_action, now.payments.map((y) => [y.collection_id, y.intent_id])],
                     ['PAID', '700', [], false, 'NONE', [[c, x.intent_id]]]);
    assert.deepEqual([await unmatched(w), await questions(w)], [[], []]);
    assert.deepEqual((await outboxTypes(w.tenant, x.intent_id)).slice(-1), ['collection_intent.paid']);
    assert.deepEqual([await nonZero(w.book), await scalar('SELECT count(*)::int FROM vr.journal WHERE book_id = $1', [w.book])], held, 'no money moves');
    await assertBookIntegrity(w.book);
  });

  test('it says which requests the payment may answer: what its payer was asked for in this account before it came, and has not paid', async () => {
    const { w } = await world();
    const payer = sha(`payer-${uid()}`);
    const [first, other, second] = [await asked(w, { payer, amount: '500' }), await asked(w, { payer, amount: '700' }),
      await asked(w, { payer, amount: '500' })];
    // What it cannot answer: taken back, not sent, paid, refused for good, long over, in another account, or of somebody else.
    const [back, , named, refused, old] = [await askPlayer(w, { payer }), await askPlayer(w, { payer, amount: '500' }), await asked(w, { payer }),
      await asked(w, { payer, amount: '500' }), await asked(w, { payer, amount: '500' })];
    await w.api.call('cancel_collection', [back.intent_id]);
    await pays(w, named);
    await notExecuted(w, refused.provider_execution_id);
    await earlier(w, old, 8);
    const elsewhere = await anotherAccount(w);
    const there = await asked(elsewhere, { payer, amount: '500', book: elsewhere.book });
    await asked(w, { amount: '500' });
    const c = await nameless(w, { payer }, '500');
    assert.deepEqual(await offered(w), [[second, first, other].map((x) => x.intent_id)], 'first those of the same amount, then the newest');
    // Three are enough to look at.
    await asked(w, { payer, amount: '900' });
    const d = await nameless(w, { payer }, '900');
    assert.deepEqual(new Map((await unmatched(w)).map((i) => [i.subject_id, (i.facts.requests as unknown[]).length])), new Map([[c, 3], [d, 3]]));
    // Nobody waits for a payment of somebody who was asked for nothing here, or not before.
    const stranger = sha(`payer-${uid()}`);
    await nameless(w, { payer: stranger });
    await asked(w, { payer: stranger });
    assert.equal((await unmatched(w)).length, 2);
    await nameless(elsewhere, { payer }, '1');
    assert.deepEqual((await books(w)).flatMap((b) => b.items).filter((i) => i.queue === 'UNMATCHED' && i.amount === '1')
      .map((i) => (i.facts.requests as { intent_id: string }[]).map((x) => x.intent_id)), [[there.intent_id]]);
    for (const book of [w.book, elsewhere.book]) await assertBookIntegrity(book);
  });

  test('a payment that is named after a request which nobody knows waits too', async () => {
    const { w, f } = await world();
    const x = await asked(w);
    const c = await w.recon.call<Paid>('recognize_collection', [await says(w, { payer: x.payer, names: uuid() })]);
    assert.deepEqual([c.intent_id, await offered(w)], [null, [[x.intent_id]]]);
    await match(f, c.collection_id, x.intent_id);
    assert.deepEqual(await brief(w, x), ['PAID', '100', [], 'NONE']);
    await assertBookIntegrity(w.book);
  });

  test('what differs from what the player was asked for has to be said, in the words in which the merchant is told of it', async () => {
    const { w, f } = await world();
    const x = await asked(w, { amount: '700' });
    const less = await nameless(w, x, '650');
    const says = (c: string, differs: string[]) => proposeMatch(f.makerA, c, x.intent_id, { differs });
    await rejectsWith(says(less, []), 'VR422', /differs in AMOUNT: the proposal has to say so/);
    await rejectsWith(says(less, ['PAYER']), 'VR422', /differs in AMOUNT/);
    await rejectsWith(says(less, ['AMOUNT', 'PAYER']), 'VR422', /differs in AMOUNT/);
    await match(f, less, x.intent_id, ['AMOUNT']);
    assert.deepEqual(await brief(w, x), ['PAID', '650', ['AMOUNT'], 'CHECK_PAYMENT']);
    // The rest comes from the account of a friend, and nobody was asked for it there.
    const rest = await nameless(w, { payer: sha(`payer-${uid()}`) }, '50');
    assert.deepEqual(await unmatched(w), []);
    await rejectsWith(says(rest, ['SEVERAL']), 'VR422', /differs in PAYER, SEVERAL/);
    const p = await proposeMatch(f.makerA, rest, x.intent_id, { differs: ['SEVERAL', 'PAYER'] });
    assert.deepEqual(p.differs, ['PAYER', 'SEVERAL']);
    assert.deepEqual((await approveMatch(f.checkerB, p)).differs, ['PAYER', 'SEVERAL']);
    assert.deepEqual(await brief(w, x), ['PAID', '700', ['PAYER', 'SEVERAL'], 'CHECK_PAYMENT']);
    const y = await asked(w);
    await rejectsWith(proposeMatch(f.makerA, await nameless(w, y), y.intent_id, { differs: ['AMOUNT'] }), 'VR422', /nothing differs/);
    await assertBookIntegrity(w.book);
  });

  test('what people cannot say: against the word of the processor, of a player who was not asked, or of another account', async () => {
    const { w, f } = await world();
    const x = await asked(w);
    const says = (c: string, i: string | null, code: string, why: RegExp) => rejectsWith(proposeMatch(f.makerA, c, i), code, why);
    const named = await pays(w, await asked(w, { payer: x.payer }));
    for (const i of [x.intent_id, null]) await says(named.collection_id, i, 'VR412', /the processor itself names the request that this payment answers/);

    const c = await nameless(w, x);
    const [unsent, back, late] = [await askPlayer(w), await askPlayer(w), await askPlayer(w, { seconds: 1 })];
    await w.api.call('cancel_collection', [back.intent_id]);
    await timeOver(late, 1);
    await w.gateway.call('expire_collection', [late.intent_id]);
    for (const y of [unsent, back, late]) await says(c, y.intent_id, 'VR412', /nobody has asked this player/);
    await send(w, unsent);
    await says(c, unsent.intent_id, 'VR412', /the payment came before the player was asked/);
    const refused = await asked(w);
    await notExecuted(w, refused.provider_execution_id);
    const after = await nameless(w, refused);
    await says(after, refused.intent_id, 'VR412', /what it refuses it does not execute later/);

    const [elsewhere, stranger] = [await anotherAccount(w), await world()];
    const there = await asked(elsewhere, { book: elsewhere.book });
    await says(await nameless(w, there), there.intent_id, 'VR422', /asked to pay into another account/);
    const theirs = await asked(stranger.w);
    await says(c, theirs.intent_id, 'VR403', /request to a player is not in the caller's scope/);
    await says(await nameless(stranger.w, theirs), x.intent_id, 'VR403', /collection is not in the caller's scope/);
    await says(uuid(), x.intent_id, 'VR403', /collection is not in the caller's scope/);
    // What the books say already nobody has to propose; and why is a part of the proposal.
    await says(after, null, 'VR422', /nothing to change/);
    await match(f, c, x.intent_id);
    await says(c, x.intent_id, 'VR422', /nothing to change/);
    await rejectsWith(proposeMatch(f.makerA, c, null, { reason: 'no' }), 'VR422', /a reason of 3-500 characters/);
    for (const ttl of [0, 604_801]) await rejectsWith(proposeMatch(f.makerA, c, null, { ttl }), 'VR422', /approval lifetime/);
    for (const k of [w.api, w.gateway, w.evidence, w.recon, w.ops]) await rejectsWith(proposeMatch(k, c, null), '42501');
    await assertBookIntegrity(w.book);
  });

  test('a refusal that is not known to be final leaves room for the payment after all', async () => {
    const { w, f } = await world();
    await known(w, { REJECTION_IS_FINAL: 'NO' });
    const x = await asked(w);
    await notExecuted(w, x.provider_execution_id);
    assert.deepEqual(await brief(w, x), ['NOT_PAID', '0', [], 'DECIDE']);
    const c = await nameless(w, x);
    assert.deepEqual(await offered(w), [[x.intent_id]]);
    await match(f, c, x.intent_id);
    assert.equal(await status(w, x), 'PAID');
    assert.equal((await match(f, c, null)).from_state, 'NOT_PAID', 'without the payment the word of the processor counts again');
    assert.deepEqual([await brief(w, x), await questions(w)], [['NOT_PAID', '0', [], 'DECIDE'], []]);
    await assertBookIntegrity(w.book);
  });

  test('they may also say that it answers nothing, and the processor may still name the request later', async () => {
    const { w, f } = await world();
    const x = await asked(w);
    const c = await nameless(w, x);
    assert.deepEqual(await match(f, c, null), { collection_id: c, from_intent_id: null, from_state: null, intent_id: null, differs: [] });
    assert.deepEqual([await unmatched(w), await brief(w, x)], [[], ['ASKED', '0', [], 'AWAIT_PLAYER']]);
    await rejectsWith(proposeMatch(f.makerA, c, null), 'VR422', /nothing to change/);
    const later = await says(w, { payer: x.payer, names: x.provider_execution_id, movementRef: await movementOf(c) });
    assert.deepEqual([(await recognize(w, later)).result?.intent_id, await status(w, x)], [x.intent_id, 'PAID']);
    await rejectsWith(proposeMatch(f.makerA, c, null), 'VR412', /the processor itself names the request/);
    await assertBookIntegrity(w.book);
  });

  test('two people take back what two people have said: the request is what is known of it without the payment, and the merchant is told', async () => {
    const { w, f } = await world();
    const [open, closed, twice] = [await asked(w), await asked(w), await asked(w)];
    await timeOver(closed, 1);
    await w.ops.call('close_collection', [closed.intent_id, 'the processor finds nothing under this name']);
    await pays(w, twice);
    const paid = new Map<Asked, string>();
    for (const x of [open, closed, twice]) {
      const c = await nameless(w, x);
      paid.set(x, c);
      await match(f, c, x.intent_id, x === twice ? ['AMOUNT', 'SEVERAL'] : []);
      assert.equal(await status(w, x), 'PAID');
    }
    assert.deepEqual(await questions(w), []);
    const back = async (x: Asked) => (await match(f, paid.get(x)!, null)).from_state;
    assert.deepEqual([await back(open), await back(closed), await back(twice)], ['UNKNOWN', 'CLOSED', 'PAID']);
    assert.deepEqual([await brief(w, open), await brief(w, closed), await brief(w, twice)],
      [['UNKNOWN', '0', [], 'INVESTIGATE'], ['CLOSED', '0', [], 'DECIDE'], ['PAID', '100', [], 'NONE']]);
    assert.deepEqual(await questions(w), [open.intent_id], 'the processor is asked again');
    for (const x of [open, closed, twice]) {
      assert.deepEqual((await outboxTypes(w.tenant, x.intent_id)).slice(-2), ['collection_intent.paid', 'collection_intent.payment_withdrawn']);
    }
    await pays(w, open);
    assert.equal(await status(w, open), 'PAID');
    await assertBookIntegrity(w.book);
  });

  test('a payment moves from one request to another, also of another day, and every day counts what came for its requests', async () => {
    const { w, f } = await world();
    const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
    const [x, y] = [await asked(w, { amount: '300' }), await asked(w, { amount: '300' })];
    await earlier(w, x, 1);
    const c = await nameless(w, x, '300');
    const figures = async () => {
      const [b] = (await w.api.call<{ books: BookFigures[] }>('payment_figures', [day(2), day(0)])).books;
      return b!.days.filter((d) => d.requests.accepted.requests).map((d) =>
        ['paid', 'unclear', 'received'].map((k) => d.requests[k as 'paid'].amount).join(' '));
    };
    await match(f, c, x.intent_id);
    assert.deepEqual(await figures(), ['300 0 300', '0 300 0']);
    // The server that takes over has a clock that is behind. What they say last counts all the same.
    await behindTheTriggers(`UPDATE vr.collection_match SET matched_at = matched_at + interval '1 hour' WHERE collection_id = $1`, [c]);
    assert.deepEqual(await match(f, c, y.intent_id, ['PAYER']),
      { collection_id: c, from_intent_id: x.intent_id, from_state: 'UNKNOWN', intent_id: y.intent_id, differs: ['PAYER'] });
    assert.deepEqual([await figures(), await status(w, x), await status(w, y)], [['0 300 0', '300 0 300'], 'UNKNOWN', 'PAID']);
    assert.deepEqual((await told(w, y)).payments.map((p) => p.collection_id), [c]);
    await assertBookIntegrity(w.book);
  });

  test('a message of the processor that comes later agrees, or it waits until two people have corrected what they said', async () => {
    const { w, f } = await world();
    const [x, y] = [await asked(w), await asked(w)];
    const [c, d] = [await nameless(w, x), await nameless(w, x)];
    await match(f, c, x.intent_id);
    await match(f, d, x.intent_id, ['AMOUNT', 'SEVERAL']);
    // The same message again names nothing. It is told what the payment answers by now.
    const again = await w.recon.call<Paid>('recognize_collection', [await says(w, { payer: x.payer, movementRef: await movementOf(c) })]);
    assert.deepEqual(again, { ...again, collection_id: c, intent_id: x.intent_id, replayed: true });
    const names = async (collection: string, z: Asked) =>
      says(w, { payer: x.payer, names: z.provider_execution_id, movementRef: await movementOf(collection) });
    assert.equal((await recognize(w, await names(c, x))).outcome, 'ACTED');
    await rejectsWith(proposeMatch(f.makerA, c, null), 'VR412', /the processor itself names the request/);
    const other = await names(d, y);
    const { outcome, refused } = await recognize(w, other);
    assert.deepEqual([outcome, refused?.code], ['REFUSED', 'VR409']);
    assert.deepEqual((await books(w))[0]!.items.filter((i) => i.queue === 'EVIDENCE').map((i) => i.subject_id), [other]);
    await match(f, d, y.intent_id, ['PAYER']);
    assert.equal((await recognize(w, other)).outcome, 'ACTED');
    assert.deepEqual([await brief(w, x), await brief(w, y)], [['PAID', '100', [], 'NONE'], ['PAID', '100', ['PAYER'], 'CHECK_PAYMENT']]);
    await assertBookIntegrity(w.book);
  });

  test('what changes between the two people makes the first one begin again', async () => {
    const { w, f } = await world();
    const x = await asked(w);
    const c = await nameless(w, x);
    const p = await proposeMatch(f.makerA, c, x.intent_id);
    await rejectsWith(approveMatch(f.checkerB, { ...p, payload_digest: sha('another match') }), 'VR409', /the approved digest does not match/);
    await rejectsWith(approveMatch(f.checkerB, { ...p, proposal_id: uuid() }), 'VR403', /proposal is not in the caller's scope/);
    // The request is paid by another payment, which the processor names.
    await pays(w, x);
    await rejectsWith(approveMatch(f.checkerB, p), 'VR412', /another payment for this request changed what differs/);
    const both = await proposeMatch(f.makerA, c, x.intent_id, { differs: ['AMOUNT', 'SEVERAL'] });
    // The statement shows that less came.
    const less = await f.makerA.call<{ proposal_id: string; payload_digest: string }>('propose_collection_correction',
      [c, await collectionStatement(w, { movementRef: await movementOf(c), payerRef: x.payer }, '90'), null, 'the statement shows another amount', 600]);
    await f.checkerB.call('approve_collection_correction', [less.proposal_id, less.payload_digest]);
    await rejectsWith(approveMatch(f.checkerB, both), 'VR412', /matched, named or corrected after the proposal/);
    const last = await proposeMatch(f.makerA, c, x.intent_id, { differs: ['AMOUNT', 'SEVERAL'] });
    await match(f, c, null);
    await match(f, c, x.intent_id, ['AMOUNT', 'SEVERAL']);
    await rejectsWith(approveMatch(f.checkerB, last), 'VR412', /matched, named or corrected after the proposal/);
    assert.deepEqual(await brief(w, x), ['PAID', '190', ['AMOUNT', 'SEVERAL'], 'CHECK_PAYMENT']);
    await assertBookIntegrity(w.book);
  });

  test('the second person and the message that names the request at the same time: one of them waits for the other', async () => {
    const { w, f } = await world();
    const [x, y, z] = [await asked(w), await asked(w), await asked(w)];
    const [c, d] = [await nameless(w, x), await nameless(w, z)];
    const named = async (k: Kernel, collection: string, payer: string, r: Asked) =>
      k.call<Paid>('recognize_collection', [await says(w, { payer, names: r.provider_execution_id, movementRef: await movementOf(collection) })]);

    const p = await proposeMatch(f.makerA, c, x.intent_id);
    const worker = await stopsAtCommit('reconciliation', w.tenant);
    const comes = named(worker.k, c, x.payer, y);
    await worker.atCommit;
    const late = rejectsWith(approveMatch(f.checkerB, p), 'VR412', /matched, named or corrected after the proposal/);
    await waitsForLock(f.checkerB);
    worker.release();
    await Promise.all([comes, late]);
    assert.deepEqual([await status(w, x), await brief(w, y)], ['ASKED', ['PAID', '100', ['PAYER'], 'CHECK_PAYMENT']]);

    const q = await proposeMatch(f.makerA, d, z.intent_id);
    const checker = await stopsAtCommit('finance', w.tenant, f.personB);
    const said = approveMatch(checker.k, q);
    await checker.atCommit;
    // What names nothing says nothing new, and waits for nobody.
    const again = await w.recon.call<Paid>('recognize_collection', [await says(w, { payer: z.payer, movementRef: await movementOf(d) })]);
    assert.deepEqual([again.collection_id, again.intent_id, again.replayed], [d, null, true]);
    const refused = rejectsWith(named(w.recon, d, z.payer, x), 'VR409', /already recorded as the payment of another request/);
    await waitsForLock(w.recon);
    checker.release();
    await Promise.all([said, refused]);
    assert.deepEqual([await status(w, z), await status(w, x)], ['PAID', 'ASKED']);
    await assertBookIntegrity(w.book);
  });

  test('two people give a payment to another request while the merchant repeats the one that the processor names: what they said stands', async () => {
    const { w, f } = await world();
    const ref = `request-${uid()}`;
    // A restore has lost this request (0076). The processor knows its name, and these books do not.
    const names = await scalar<string>(`SELECT vr.lasting_name('request at the processor', $1, $2)`, [w.tenant, ref]);
    const other = await asked(w);
    const { collection_id: c, intent_id: before } = await w.recon.call<Paid>('recognize_collection', [await says(w, { payer: other.payer, names })]);
    const p = await proposeMatch(f.makerA, c, other.intent_id);
    const checker = await stopsAtCommit('finance', w.tenant, f.personB);
    const matched = approveMatch(checker.k, p);
    await checker.atCommit;
    const repeated = askPlayer(w, { ref, payer: other.payer });
    await waitsForLock(w.api);
    checker.release();
    const [x] = await Promise.all([repeated, matched]);
    assert.deepEqual([before, x.provider_execution_id, x.state, await status(w, x), await brief(w, other)],
                     [null, names, 'ACCEPTED', 'ACCEPTED', ['PAID', '100', [], 'NONE']]);
    await assertBookIntegrity(w.book);

    // What the processor says of it next is news to these books, and waits until two people have taken back what they said.
    const message = await says(w, { payer: other.payer, names, movementRef: await movementOf(c) });
    assert.equal(await scalar('SELECT state FROM vr.inbox WHERE observation_id = $1', [message]), 'OPEN');
    await rejectsWith(w.recon.call('recognize_collection', [message]), 'VR409', /already recorded as the payment of another request/);
    await match(f, c, null);
    const again = await stopsAtCommit('finance', w.tenant, f.personB);
    const rematched = approveMatch(again.k, await proposeMatch(f.makerA, c, other.intent_id));
    await again.atCommit;
    const refused = rejectsWith(w.recon.call('recognize_collection', [message]), 'VR409', /already recorded as the payment of another request/);
    await waitsForLock(w.recon);
    again.release();
    await Promise.all([rematched, refused]);
    await match(f, c, null);
    await w.recon.call('recognize_collection', [message]);
    assert.deepEqual([await brief(w, x), await status(w, other)], [['PAID', '100', [], 'NONE'], 'UNKNOWN']);
    await assertBookIntegrity(w.book);
  });

  test('that nobody says it is told as everything else that waits too long: once, and again when the second person has to act', async () => {
    const { w, f } = await world();
    const announce = async (review: number) =>
      (await w.recon.call<{ books: LateWork[] }>('announce_late_work', { p_review_seconds: review })).books[0]!.announced;
    const events = async () => (await admin.query<{ payload: WorkOverdue }>(
      `SELECT payload FROM vr.outbox WHERE tenant_id = $1 AND event_type = 'book.work_overdue' ORDER BY outbox_id`, [w.tenant])).rows
      .map(({ payload: e }) => `${e.queue} ${e.new}/${e.late} ${e.amount}: ${e.steps.map((s) => `${s.new} ${s.owner} ${s.next_action}`).join(', ')}`);
    const c = await nameless(w, await asked(w, { amount: '700' }), '700');
    // Its money can be used, so nothing else waits.
    await w.recon.call('release_collection', [await releaseEvidence(w, await movementOf(c), '700')]);
    await behindTheTriggers(`UPDATE vr.collection SET created_at = created_at - interval '1 minute' WHERE collection_id = $1`, [c]);
    assert.deepEqual([await announce(600), await events()], [0, []], 'there is time left');
    assert.deepEqual([await announce(30), await announce(30), await events()], [1, 0, ['UNMATCHED 1/1 700: 1 finance PROPOSE']]);
    await proposeMatch(f.makerA, c, null);
    assert.deepEqual([await announce(30), (await events()).slice(1)], [1, ['UNMATCHED 1/1 700: 1 finance AWAIT_APPROVAL']]);
    await assertBookIntegrity(w.book);
  });

  test('whoever writes the books: a payment changes its request only as two people have matched it, and a request is paid exactly if a payment '
     + 'answers it', async () => {
    const { w, f } = await world();
    const [x, y] = [await asked(w), await asked(w)];
    const [named, c] = [(await pays(w, await asked(w))).collection_id, await nameless(w, x)];
    await match(f, c, x.intent_id);
    const free = await nameless(w, y);
    const as = (collection: string, intent: string | null) => admin.query(
      'UPDATE vr.collection SET intent_id = $2, may_answer = false WHERE collection_id = $1', [collection, intent]);
    for (const collection of [named, c]) {
      for (const intent of [null, y.intent_id]) await rejectsWith(as(collection, intent), 'VR500', /only as two people have matched it/);
    }
    await rejectsWith(as(free, y.intent_id), 'VR500', /is DISPATCH_COMMITTED, and its payments say otherwise/);
    const now = (i: string, state: string) => admin.query(
      `UPDATE vr.collection_intent SET state = $2, ended_at = CASE $2 WHEN 'PAID' THEN clock_timestamp() END WHERE intent_id = $1`, [i, state]);
    await rejectsWith(now(y.intent_id, 'PAID'), 'VR500', /is PAID, and its payments say otherwise/);
    await rejectsWith(now(x.intent_id, 'UNKNOWN'), 'VR500', /is UNKNOWN, and its payments say otherwise/);
    // A match that did not happen, and one that is taken away.
    const p = await proposeMatch(f.makerA, free, y.intent_id);
    await rejectsWith(admin.query(`INSERT INTO vr.collection_match (tenant_id, proposal_id, collection_id, intent_id) VALUES ($1, $2, $3, $4)`,
      [w.tenant, p.proposal_id, free, y.intent_id]), 'VR500', /only as two people have matched it/);
    for (const sql of ['UPDATE vr.collection_match SET intent_id = NULL', 'DELETE FROM vr.collection_match', 'TRUNCATE vr.collection_match CASCADE']) {
      await rejectsWith(admin.query(sql), 'VR500', /append-only/);
    }
    await rejectsWith(admin.query('UPDATE vr.collection SET may_answer = true WHERE collection_id = $1', [c]), '23514', /collection_may_answer/);
    await assertBookIntegrity(w.book);
  });
});

describe('payments and requests in any order', { concurrency: 4 }, () => {
  const BASE_SEED = Number(process.env.VR_MATCHES_SEED ?? 20261229);
  const RUNS = Number(process.env.VR_MATCHES_RUNS ?? 8);
  const STEPS = Number(process.env.VR_MATCHES_STEPS ?? 40);

  async function sequence(seed: number, log: string[], seen: Set<string>): Promise<void> {
    const random = mulberry32(seed);
    const one = <T>(of: T[]): T => of[Math.floor(random() * of.length)]!;
    const { w, f } = await world();
    await known(w, { REJECTION_IS_FINAL: random() < 0.5 ? 'YES' : 'NO' });
    const payers = [sha(`payer-${uid()}`), sha(`payer-${uid()}`)];
    const requests: Asked[] = [];
    const payments: { id: string; payer: string; amount: string; movementRef: string }[] = [];
    const proposals: Awaited<ReturnType<typeof proposeMatch>>[] = [];
    /** What a command answers, or the code with which it refuses what cannot be. */
    const unless = async <T>(what: Promise<T>): Promise<T | string> => what.catch((e: KernelError) => {
      if (!/^VR4(09|12|22)$/.test(e.code)) throw e;
      return e.code;
    });
    const does = async <T>(step: string, what: Promise<T>): Promise<T | string> => {
      const r = await unless(what);
      log.push(typeof r === 'string' ? `${step} ${r}` : step);
      seen.add(typeof r === 'string' ? `${step} refused` : step);
      return r;
    };
    const decide = async (p: Awaited<ReturnType<typeof proposeMatch>>): Promise<void> => {
      const r = await does('match', approveMatch(f.checkerB, p));
      if (typeof r !== 'string') seen.add(r.from_state === null ? 'matched' : `taken away: ${r.from_state}`);
    };
    for (let n = 0; n < STEPS; n++) {
      const dice = random();
      if (requests.length === 0 || dice < 0.2) {
        const x = await askPlayer(w, { payer: one(payers), amount: one(['100', '200']) });
        requests.push(x);
        if (random() < 0.9) await does('ask', send(w, x));
      } else if (dice < 0.4) {
        const [payer, amount, movementRef] = [one(payers), one(['100', '200']), `credit-${uid()}`];
        const names = random() < 0.3 ? one(requests).provider_execution_id : undefined;
        const { collection_id } = await w.recon.call<Paid>('recognize_collection',
          [await says(w, { payer, amount, movementRef, ...(names === undefined ? {} : { names }) })]);
        payments.push({ id: collection_id, payer, amount, movementRef });
        log.push(names === undefined ? 'pay' : 'pay by name');
      } else if (dice < 0.48) {
        await does('refuse', notExecuted(w, one(requests).provider_execution_id));
      } else if (dice < 0.54) {
        const x = one(requests);
        await timeOver(x, 1);
        await does('close', w.ops.call('close_collection', [x.intent_id, 'nobody knows of it']));
      } else if (payments.length === 0) {
        continue;
      } else if (dice < 0.62) {
        const c = one(payments);
        await does('name', w.recon.call('recognize_collection', [await says(w, { ...c, names: one(requests).provider_execution_id })]));
      } else {
        const [c, x] = [one(payments), random() < 0.3 ? null : one(requests)];
        // Whoever proposes it looks at what differs, and says so.
        const p = await does('propose', proposeMatch(f.makerA, c.id, x && x.intent_id).catch((e: KernelError) => {
          const differs = /differs in ([A-Z, ]+):/.exec(e.message)?.[1]!.split(', ');
          if (!differs) throw e;
          return proposeMatch(f.makerA, c.id, x && x.intent_id, { differs });
        }));
        if (typeof p === 'string') continue;
        if (random() < 0.8) await decide(p);
        else proposals.push(p);
      }
      if (proposals.length > 0 && random() < 0.1) await decide(proposals.shift()!);
      if (n % 10 === 9) await assertBookIntegrity(w.book);
    }
    await assertBookIntegrity(w.book);
    await Promise.all([w.api, w.gateway, w.evidence, w.recon, w.ops, f.makerA, f.makerA2, f.checkerB].map((k) => k.close()));
  }

  test(`${RUNS} seeded sequences of ${STEPS} steps: a payment always answers what was said of it last`, async (t) => {
    const seen = new Set<string>();
    await Promise.all(Array.from({ length: RUNS }, (_, i) => t.test(`seed ${BASE_SEED + i}`, async () => {
      const log: string[] = [];
      try {
        await sequence(BASE_SEED + i, log, seen);
      } catch (err) {
        (err as Error).message += `\nseed ${BASE_SEED + i}, steps: ${log.join(', ')}`;
        throw err;
      }
    })));
    if (RUNS >= 8 && STEPS >= 40) {
      for (const what of ['matched', 'taken away: UNKNOWN', 'taken away: PAID', 'match refused', 'propose refused', 'name', 'name refused', 'refuse', 'close']) {
        assert.ok(seen.has(what), `no sequence shows: ${what}`);
      }
    }
  });
});

describe('a payment for a request of before a restore', () => {
  test('may answer a request that the books take for unsent: the lost ones may have sent it. Without the payment nobody knows', async () => {
    const database = await copyDatabase('vr_matched');
    const db = adminFor(database);
    try {
      const w = await merchantWorld({ database });
      const x = await askPlayer(w);
      const prov = await provisioner(database);
      const { recovery_id } = await prov.call<{ recovery_id: string }>('prov_begin_recovery', ['primary lost; restored from the last backup']);
      await prov.call('prov_complete_recovery_inventory', [recovery_id, 0]);
      const f = await financeFor(w.tenant, database);
      await resume(w, f);
      const c = await nameless(w, x);
      assert.deepEqual(await offered(w), [[x.intent_id]]);
      await match(f, c, x.intent_id);
      assert.deepEqual([await brief(w, x), (await told(w, x)).asked_at], [['PAID', '100', [], 'NONE'], null]);
      assert.equal((await match(f, c, null)).from_state, 'UNKNOWN');
      assert.deepEqual([await brief(w, x), await questions(w)], [['UNKNOWN', '0', [], 'INVESTIGATE'], [x.intent_id]]);
      await assertBookIntegrity(w.book, db);
    } finally {
      await dropDatabase(database);
    }
  });
});
