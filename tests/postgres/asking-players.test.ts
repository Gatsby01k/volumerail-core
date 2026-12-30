// The sender asks players for payments (0072), against a processor with books of its own: what becomes of a request when an answer is lost,
// when a sender dies or meets another one, when nobody hears that the player has paid, and after a restore. The books of the processor
// are the measure: whom it asked, how often, and who has paid. The commands alone are in collection-intents.test.ts, the list of
// the gateway in collection-work.test.ts.
//
//   VR_REQUESTS_SEED=<n>  reproduce a run      VR_REQUESTS_RUNS=<n> / VR_REQUESTS_STEPS=<n>  scale it

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type pg from 'pg';
import { FakeProcessorV1 } from '../../adapters/fake-processor/v1.ts';
import type { Observation } from '../../modules/execution/adapter.ts';
import { EvidenceWorker } from '../../modules/execution/evidence.ts';
import { endRequest } from '../../modules/execution/sender.ts';
import type { Kernel } from '../../modules/finance/kernel.ts';
import { answers, certify, fakeSandbox } from '../contract/certification.ts';
import type { Course, Guarantee } from '../contract/fake-processor.ts';
import {
  adminFor, approveResume, assertBookIntegrity, copyDatabase, dropDatabase, financeFor, GUARANTEES,
  integrate, openEvidence, proposeResume, provisioner, rejectsWith, resume, scalar, uid, worldIn, timeOver, type Accepted, type Asked,
  type IntentTold, type OpenQuestions, type RequestWork,
} from './harness.ts';
import {
  agrees, ask, asks, died, dispatched, hear, link, mulberry32, outcomes, pay, said, statement, unless, unordered, wants, workerOf, type Link,
} from './link.ts';

const told = (c: Link, x: Asked): Promise<IntentTold> => c.w.api.call<IntentTold>('collection_intent_status', [x.intent_id]);
const status = async (c: Link, x: Asked): Promise<string> => (await told(c, x)).status;
/** What the gateway is told of, also what a sender has only just left behind. */
const work = async (c: Link) => (await c.w.gateway.call<RequestWork>('collection_work',
  { p_perimeter_id: c.w.perimeter, p_left_after_seconds: 0, p_limit: 1000 })).requests;
const arrived = (c: Link, x: Asked): number => c.processor.arrivals.filter((name) => name === x.provider_execution_id).length;
const paid = (c: Link, x: Asked): number => c.processor.credits(x.provider_execution_id).length;
/** The time of a request is over, for the kernel and for the processor. */
const over = async (c: Link, x: Asked): Promise<void> => {
  await timeOver(x, 0, c.db);
  const there = c.processor.requests.get(x.provider_execution_id);
  if (there) there.until = new Date().toISOString();
};
/** What a processor that takes everything it is told as a new request needs: no request goes out again. */
const ANYTHING = { breaks: ['SAME_REQUEST_ONCE'] as Guarantee[], answers: { SAME_REQUEST_ONCE: 'NO' } };
const how = (once: boolean): string => once ? 'the same request is taken once' : 'the processor asks whenever it is told to';

describe('a player is asked through a processor with its own books', { concurrency: 4 }, () => {
  test('the player pays: the money answers the request, can be used and leaves again, and both books agree', async () => {
    const c = await link();
    const x = await wants(c, '5000');
    c.processor.courses.push({ fee: 100n });
    assert.deepEqual(await asks(c, x), { intent_id: x.intent_id, state: 'ACKNOWLEDGED', sent: true });
    assert.deepEqual([await status(c, x), await work(c)], ['ASKED', []]);
    assert.deepEqual(outcomes(await hear(c)),
      ['COLLECTION_CREDIT ACTED', 'COLLECTION_FEE ACTED', 'COLLECTION_RELEASE ACTED', 'COLLECTION_FEE ACTED']);
    const { status: now, received, differs, next_action } = await told(c, x);
    assert.deepEqual([now, received, differs, next_action], ['PAID', '5000', [], 'NONE']);
    await dispatched(c, await pay(c, '4000'));
    await hear(c);
    assert.deepEqual([(await statement(c)).compared.state, c.processor.balance], ['MATCHED', 900n]);
    await agrees(c);
  });

  test('what becomes of a request is what the processor says: refused, too late, another amount, another payer', async () => {
    const c = await link();
    const ends = async (course: Course, late = false): Promise<unknown[]> => {
      const x = await wants(c, '1000');
      c.processor.courses.push(course);
      await asks(c, x);
      assert.deepEqual([await status(c, x), (await told(c, x)).next_action], ['ASKED', 'AWAIT_PLAYER']);
      if (late) await over(c, x);
      if (late) assert.equal((await told(c, x)).next_action, 'INVESTIGATE', 'time alone ends nothing');
      c.processor.later();
      await hear(c);
      const t = await told(c, x);
      return [t.status, t.received, t.differs, t.may_still_arrive, t.next_action];
    };
    assert.deepEqual(await ends({ payment: 'rejected' }), ['NOT_PAID', '0', [], false, 'ASK_AGAIN']);
    assert.deepEqual(await ends({ payment: 'pending' }, true), ['NOT_PAID', '0', [], false, 'ASK_AGAIN']);
    assert.deepEqual(await ends({ payment: 'pending' }), ['PAID', '1000', [], false, 'NONE']);
    assert.deepEqual(await ends({ debits: 999n }), ['PAID', '999', ['AMOUNT'], false, 'CHECK_PAYMENT']);
    assert.deepEqual(await ends({ payer: 'somebody else' }), ['PAID', '1000', ['PAYER'], false, 'CHECK_PAYMENT']);
    assert.equal((await statement(c)).compared.state, 'MATCHED');
    await agrees(c);
  });

  test('an answer that is lost, a request that is late and an error on the way: the same request goes out again and the player is asked once',
    async () => {
      const c = await link();
      for (const first of [{ answer: 'lost' }, { request: 'late' }, { request: 'lost' }, { stopped: 400 }, { stopped: 503 }] as Course[]) {
        const x = await wants(c, '1000');
        c.processor.courses.push(first);
        const what = JSON.stringify(first);
        assert.deepEqual(await asks(c, x), { intent_id: x.intent_id, state: 'UNKNOWN', sent: true }, what);
        assert.deepEqual([await status(c, x), (await work(c)).map((r) => r.next_action)], ['UNKNOWN', ['SEND_AGAIN']], what);
        assert.equal((await asks(c, x)).state, 'ACKNOWLEDGED', what);
        c.processor.later();
        await hear(c);
        assert.deepEqual([await status(c, x), paid(c, x)], ['PAID', 1], what);
        assert.deepEqual([...new Set(c.notes.keys.get(x.intent_id)!.map((k) => k.used))], [true], 'each send has a key of its own');
      }
      assert.equal((await statement(c)).compared.state, 'MATCHED');
      await agrees(c);
    });

  test('a sender dies before it has asked, and the time ends: the request is in doubt, and the gateway has nothing left to do', async () => {
    const c = await link();
    const [x, y] = [await wants(c, '1000'), await wants(c, '1000')];
    for (const i of [x, y]) await assert.rejects(asks(c, i, (s) => { if (s === 'authorized') throw new Error('died'); }), died);
    assert.deepEqual((await work(c)).map((r) => r.next_action), ['REPORT', 'REPORT']);
    await over(c, x);
    const { refused, ...now } = await asks(c, x);
    assert.deepEqual([refused?.code, now], ['VR412', { intent_id: x.intent_id, state: 'UNKNOWN', sent: false }]);
    const t = await told(c, x);
    assert.deepEqual([t.status, t.may_still_arrive, t.next_action, arrived(c, x)], ['UNKNOWN', true, 'INVESTIGATE', 0]);
    // The other one still has time. An account that is closed for a moment changes nothing: it goes out afterwards, under the same key.
    await c.w.ops.call('pause_tenant', ['a short stop']);
    assert.deepEqual([(await asks(c, y)).refused?.code, (await work(c)).map((r) => r.intent_id)], ['VR423', [y.intent_id]]);
    await resume(c.w);
    assert.deepEqual([await asks(c, y), await work(c)], [{ intent_id: y.intent_id, state: 'ACKNOWLEDGED', sent: true }, []]);
    await hear(c);
    assert.deepEqual([await status(c, y), await status(c, x)], ['PAID', 'UNKNOWN']);
    await agrees(c);
  });

  for (const once of [true, false]) {
    test(`a sender that dies after any step goes on, and nobody is asked twice (${how(once)})`, async () => {
      const c = await link(once ? {} : ANYTHING);
      // First the steps after which the request has left.
      for (const step of ['submitted', 'reported', 'key used', 'key written', 'authorized'] as const) {
        const x = await wants(c, '1000');
        await assert.rejects(asks(c, x, (s) => { if (s === step) throw new Error('died'); }), died);
        const left = step === 'submitted' || step === 'reported' ? 1 : 0;
        const again = await asks(c, x);
        const seen = { state: again.state, sent: again.sent, refused: again.refused?.code ?? null, arrived: arrived(c, x), paid: paid(c, x) };
        const goes = { state: 'ACKNOWLEDGED', sent: true, refused: null, arrived: 1, paid: 1 };
        // Where it may have left it is not sent again. If it had not, the request stays in doubt: that the processor does not know it
        // proves nothing.
        const waits = { state: 'UNKNOWN', sent: false, refused: 'VR412', arrived: left, paid: left };
        assert.deepEqual(seen, step === 'reported' ? { ...goes, sent: false } : once ? { ...goes, arrived: left + 1 }
          : step === 'submitted' || step === 'key used' ? waits : goes, `it died after: ${step}`);
        await hear(c);
        await ask(c);
        assert.equal(await status(c, x), once || step !== 'key used' ? 'PAID' : 'UNKNOWN', step);
      }
    });

    test(`two senders of one request at the same time ask once, wherever they meet (${how(once)})`, async () => {
      const c = await link(once ? {} : ANYTHING);
      for (const step of ['last key read', 'key written', 'authorized', 'key used', 'submitted', 'reported']) {
        const x = await wants(c, '1000');
        let other: { sent: boolean } | undefined;
        // The second sender does all of its work while the first one stands after this step.
        const first = await asks(c, x, async (at) => { if (at === step && !other) other = await asks(c, x); });
        assert.ok(other, step);
        assert.equal(first.sent || other.sent, true, step);
        // Once the key is marked nobody can know whether the request has left; only the processor's promise allows another one.
        const twice = once && (step === 'key used' || step === 'submitted');
        assert.deepEqual([arrived(c, x), (await asks(c, x)).state], [twice ? 2 : 1, 'ACKNOWLEDGED'], step);
        await hear(c);
        assert.deepEqual([await status(c, x), paid(c, x)], ['PAID', 1], step);
      }
    });
  }

  test('a request that was written for another integration does not go out through this adapter', async () => {
    const c = await link();
    await integrate(await provisioner(), c.w.processorParty, c.w.asset, { integration: 'fake-processor/v2/test-pack' });
    const x = await wants(c, '1000');
    await assert.rejects(asks(c, x), /this request goes out through another integration/);
    assert.deepEqual([await status(c, x), c.notes.keys.size, c.processor.arrivals.length], ['ACCEPTED', 0, 0]);
  });

  test('nobody knows who the player is: nothing is handed out, and nobody has to find out later whether the player was asked', async () => {
    const c = await link();
    const [x, y] = [await wants(c, '1000', { player: 'player-7' }), await wants(c, '1000')];
    c.players.delete(x.payer);
    assert.deepEqual(await asks(c, x), { intent_id: x.intent_id, state: 'ACCEPTED', sent: false,
      refused: { code: 'ADAPTER', message: 'nobody has told this adapter who the player is' } });
    assert.deepEqual([await status(c, x), c.notes.keys.size, c.processor.arrivals.length], ['ACCEPTED', 0, 0]);
    // A request that has not left can be taken back at once, and one that has left cannot.
    await c.w.api.call('cancel_collection', [x.intent_id]);

    const [seen, submit] = [[] as unknown[], c.adapter.askPlayer.bind(c.adapter)];
    const obstacle = c.adapter.obstacle.bind(c.adapter);
    c.adapter.obstacle = async (planned) => { seen.push(planned); return obstacle(planned); };
    c.adapter.askPlayer = async (handed) => { seen.push(handed); return submit(handed); };
    assert.equal((await asks(c, y)).state, 'ACKNOWLEDGED');
    assert.deepEqual([seen.length, seen[0]], [2, seen[1]], 'what is shown beforehand is what is handed out');
  });

  test('a sender dies before it has asked, and then nobody knows who the player is: it waits for the number, and ends with its time', async () => {
    const c = await link();
    const [x, y] = [await wants(c, '1000', { player: 'player-8' }), await wants(c, '1000', { player: 'player-9' })];
    for (const i of [x, y]) await assert.rejects(asks(c, i, (s) => { if (s === 'authorized') throw new Error('died'); }), died);
    c.players.clear();
    for (const i of [x, y]) {
      const { refused, ...now } = await asks(c, i);
      assert.deepEqual([refused?.code, now], ['ADAPTER', { intent_id: i.intent_id, state: 'DISPATCH_COMMITTED', sent: false }]);
    }
    assert.deepEqual([(await work(c)).map((r) => r.next_action), (await c.notes.lastKey(x.intent_id))!.left], [['REPORT', 'REPORT'], false]);
    c.players.set(y.payer, 'player-9');
    assert.deepEqual(await asks(c, y), { intent_id: y.intent_id, state: 'ACKNOWLEDGED', sent: true });
    await over(c, x);
    const { refused, ...now } = await asks(c, x);
    assert.deepEqual([refused?.code, now, await work(c)], ['VR412', { intent_id: x.intent_id, state: 'UNKNOWN', sent: false }, []]);
    assert.deepEqual([arrived(c, x), arrived(c, y)], [0, 1]);
  });

  test('no callback arrives: the statement brings the money and does not say what it answers, so the worker asks about the requests', async () => {
    const c = await link();
    c.processor.courses.push({ callbacks: 0 }, { callbacks: 0, payment: 'rejected' }, { callbacks: 0, payment: 'pending' });
    const [pays, refuses, waits] = [await wants(c, '1000'), await wants(c, '2000'), await wants(c, '3000')];
    for (const x of [pays, refuses, waits]) await asks(c, x);
    const states = async () => Promise.all([pays, refuses, waits].map((x) => status(c, x)));
    assert.deepEqual(outcomes((await statement(c)).taken), ['COLLECTION_CREDIT ACTED']);
    assert.deepEqual([await states(), (await told(c, pays)).received], [['ASKED', 'ASKED', 'ASKED'], '0']);
    // One that gets no answer does not hold up the others.
    c.processor.silent.add(refuses.provider_execution_id);
    const { taken, unanswered } = await c.worker.ask(c.adapter);
    assert.deepEqual([outcomes(taken), unanswered],
      [['COLLECTION_RELEASE ACTED', 'COLLECTION_CREDIT ACTED'], [{ provider_execution_id: refuses.provider_execution_id, why: 'no answer' }]]);
    c.processor.silent.clear();
    assert.deepEqual([outcomes(await ask(c)), await states()], [['NO_EXECUTION ACTED'], ['PAID', 'NOT_PAID', 'ASKED']]);
    c.processor.later();
    await ask(c);
    await ask(c); // now that the credit is there, whether its money can be used
    assert.deepEqual([await states(), await ask(c)], [['PAID', 'NOT_PAID', 'PAID'], []]);
    assert.equal((await statement(c)).compared.state, 'MATCHED');
    await agrees(c);
  });

  test('a request that never arrived stays in doubt, also after its time: that the processor does not find it proves nothing. A person ends the '
     + 'search, and then nobody asks', async () => {
    const c = await link(ANYTHING);
    const x = await wants(c, '1000');
    c.processor.courses.push({ request: 'lost' });
    await asks(c, x);
    for (const late of [false, true]) {
      if (late) await over(c, x);
      assert.deepEqual([(await asks(c, x)).refused?.code, await ask(c), await work(c)], ['VR412', [], []]);
      const t = await told(c, x);
      assert.deepEqual([t.status, t.may_still_arrive, t.next_action, t.next_action_by], ['UNKNOWN', true, 'INVESTIGATE', 'VOLUMERAIL']);
    }
    await c.w.ops.call('close_collection', [x.intent_id, 'the processor has never had this request']);
    const { questions } = await c.w.recon.call<OpenQuestions>('open_questions', [c.w.perimeter]);
    // The sender leaves alone what has ended.
    assert.deepEqual([questions, await asks(c, x), await work(c), await status(c, x), arrived(c, x)],
                     [[], { intent_id: x.intent_id, state: 'CLOSED', sent: false }, [], 'CLOSED', 0]);
  });

  test('time ends a request that nobody has sent; if the notes know of a send, the database was restored and the request is in doubt', async () => {
    const c = await link();
    const [unsent, begun, sent, open] = [await wants(c, '1000'), await wants(c, '1000'), await wants(c, '1000'), await wants(c, '1000')];
    await c.notes.writeKey(begun.intent_id, `send-${uid()}`, null);
    // The restored books know nothing of a send which the notes have, and the player has paid.
    const key = `send-${uid()}`;
    await c.notes.writeKey(sent.intent_id, key, null);
    await c.notes.useKey(sent.intent_id, key, { perimeter_id: c.w.perimeter, kind: 'REQUEST', epoch: '1' });
    await c.adapter.askPlayer({
      intent_id: sent.intent_id, provider_execution_id: sent.provider_execution_id, perimeter_id: c.w.perimeter, integration: c.adapter.integration,
      direction: 'COLLECTION', amount: '1000', asset_id: 'FIAT:GHS', method: 'MTN_MOMO_GH', payer_ref: sent.payer, open_until: sent.open_until,
      authorization_epoch: 1 });
    const ended = (x: Asked) => endRequest(c.w.gateway, c.notes, x.intent_id);
    assert.deepEqual((({ state, refused }) => [state, refused?.code, refused?.message])(await ended(open)),
      ['ACCEPTED', 'VR412', 'expire_collection: VR412 the time of this request is not over']);
    for (const x of [unsent, begun, sent]) await over(c, x);
    assert.deepEqual((await work(c)).filter((r) => r.next_action === 'EXPIRE').map((r) => r.intent_id).sort(),
      [unsent, begun, sent].map((x) => x.intent_id).sort());
    for (let i = 0; i < 2; i++) {
      assert.deepEqual([(await ended(unsent)).state, (await ended(begun)).state, (await ended(sent)).state], ['NOT_ASKED', 'NOT_ASKED', 'UNKNOWN']);
    }
    await ask(c);
    assert.deepEqual([await status(c, unsent), await status(c, begun), await status(c, sent)], ['NOT_ASKED', 'NOT_ASKED', 'PAID']);
    await assertBookIntegrity(c.w.book);
  });

  /** A request whose answer is lost and which is sent again, one that a player refuses and that the merchant repeats if it is told to, and
   *  what the processor can say about each. */
  async function story(c: Link): Promise<string[]> {
    const harm = new Set<string>();
    const [a, b] = [await wants(c, '1000'), await wants(c, '2000')];
    c.processor.courses.push({ answer: 'lost' }, {}, { payment: 'rejected' });
    await asks(c, a);
    await asks(c, a);
    c.processor.courses.splice(0, c.processor.courses.length, { payment: 'rejected' });
    await asks(c, b);
    await hear(c);
    await ask(c);
    const again = (await told(c, b)).next_action === 'ASK_AGAIN' ? await wants(c, '2000') : null;
    if (again) await asks(c, again);
    c.processor.later();
    await hear(c);
    await ask(c);
    if (paid(c, a) > 1) harm.add('a player paid twice for one request');
    if (again && paid(c, b) + paid(c, again) > 1) harm.add('a player was asked again and paid both times');
    for (const x of [a, b, ...(again ? [again] : [])]) {
      const t = await told(c, x);
      assert.equal(t.received, String(c.processor.credits(x.provider_execution_id).reduce((n, m) => n + m.amount, 0n)), 'the books hold what came');
      if (paid(c, x) > 0 && t.status !== 'PAID') harm.add(`a request stands as ${t.status} and was paid`);
    }
    assert.equal((await statement(c)).compared.state, 'MATCHED');
    await agrees(c);
    return [...harm];
  }
  const HARM: Partial<Record<Guarantee, string[]>> = {
    SAME_REQUEST_ONCE: ['a player paid twice for one request'],
    REJECTION_IS_FINAL: ['a player was asked again and paid both times'],
    LOOKUP_IS_CONSISTENT: [],
  };
  for (const broken of Object.keys(HARM) as Guarantee[]) {
    test(`a processor that breaks ${broken} does no harm to players once its certification is recorded${
      HARM[broken]!.length ? ', and with a wrong YES the harm shows' : ', nor with a wrong YES'}`, async () => {
      const recorded = answers(await certify(() => fakeSandbox([broken])), GUARANTEES as Guarantee[]);
      assert.equal(recorded[broken], 'NO');
      assert.deepEqual(await story(await link({ breaks: [broken], answers: recorded })), []);
      assert.deepEqual(await story(await link({ breaks: [broken] })), HARM[broken]);
    });
  }

  const BASE_SEED = Number(process.env.VR_REQUESTS_SEED ?? 20261229);
  const RUNS = Number(process.env.VR_REQUESTS_RUNS ?? 8);
  const STEPS = Number(process.env.VR_REQUESTS_STEPS ?? 40);
  test(`${RUNS} seeded sequences of ${STEPS} steps: everything is lost, late, repeated or out of order, and the sender dies at any step`, async (t) => {
    const seen = new Set<string>();
    await Promise.all(Array.from({ length: RUNS }, (_, i) => t.test(`seed ${BASE_SEED + i}`, async () => {
      const steps: string[] = [];
      const c = await link();
      try {
        await sequence(c, BASE_SEED + i, STEPS, steps, seen);
      } catch (err) {
        (err as Error).message += `\nseed ${BASE_SEED + i}, steps: ${steps.join(', ')}`;
        throw err;
      } finally {
        await Promise.all([c.w.api, c.w.gateway, c.w.evidence, c.w.recon, c.w.ops].map((k) => k.close()));
      }
    })));
    // With other seeds a run may do less.
    if (RUNS >= 8 && STEPS >= 40 && !process.env.VR_REQUESTS_SEED) {
      assert.deepEqual([...seen].sort(), ['answered after all', 'asked', 'closed', 'died', 'ended', 'heard', 'in doubt', 'money used', 'not asked',
        'not paid', 'over', 'paid', 'questions', 'recorded only', 'sent again', 'statement', 'taken back', 'time passed', 'two senders']);
    }
  });
});

describe('a database that is restored from before a player was asked', () => {
  for (const declared of [false, true]) {
    test(`the notes know that a request may have left: nobody is asked twice, and the processor says what became of it ${
      declared ? 'after a recovery' : 'although nobody began a recovery'}`, async () => {
      const primary = await copyDatabase('vr_primary');
      const c = await link({ database: primary });
      const [pays, refuses, never] = [await wants(c, '1000'), await wants(c, '2000'), await wants(c, '3000')];
      const backup = await copyDatabase('vr_backup', primary);
      c.processor.courses.push({}, { payment: 'rejected' });
      for (const x of [pays, refuses]) await asks(c, x);
      const later = await wants(c, '4000'); // made after the backup
      await asks(c, later);
      await hear(c); // and with the database everything that was heard is lost
      await dropDatabase(primary);

      const w = await worldIn(c.w, backup);
      const r: Link = { ...c, w, db: adminFor(backup), worker: workerOf(w, c.processor.account) };
      const prov = await provisioner(backup);
      const f = await financeFor(w.tenant, backup);
      const recovery = declared ? await prov.call<{ recovery_id: string }>('prov_begin_recovery', ['primary lost; restored from the last backup']) : null;
      if (!declared) unordered(r);
      assert.deepEqual((await work(r)).map((x) => x.next_action), declared ? [] : ['SEND', 'SEND', 'SEND'], 'the books take all three for unsent');
      // This processor takes the same request once, but the books do not know since when.
      for (const x of [pays, refuses, pays]) {
        const again = await asks(r, x);
        assert.deepEqual([again.state, again.sent, again.refused?.code], ['UNKNOWN', false, 'VR412']);
      }
      if (recovery) {
        assert.equal((await asks(r, never)).refused?.code, 'VR423');
        await prov.call('prov_complete_recovery_inventory', [recovery.recovery_id, 0]);
        await approveResume(f.checkerB, await proposeResume(w));
        const again = await asks(r, never);
        assert.deepEqual([again.sent, again.refused?.message], [false, 'dispatch_collection: VR423 request belongs to an older authority epoch: it may have '
          + 'been sent already']);
        assert.deepEqual([await status(r, never), await work(r)], ['UNKNOWN', []]);
      } else {
        assert.equal((await asks(r, never)).sent, true, 'nothing is known of this one');
      }
      assert.deepEqual([pays, refuses, never, later].map((x) => arrived(c, x)), [1, 1, recovery ? 0 : 1, 1]);

      await ask(r);
      assert.deepEqual(await Promise.all([pays, refuses, never].map((x) => status(r, x))), ['PAID', 'NOT_PAID', recovery ? 'UNKNOWN' : 'PAID']);
      // The money for the request that the backup does not have is there all the same.
      await rejectsWith(status(r, later), 'VR403', /not in the caller's scope/);
      await statement(r);
      await ask(r);
      assert.deepEqual([(await statement(r)).compared.state, await openEvidence(w, r.db), c.processor.balance], ['MATCHED', [], recovery ? 5000n : 8000n]);
      await agrees(r);
    });
  }

  /** Five requests are lost with the database, and the merchant repeats them. Before that the new books may have heard of the money. */
  const askedAgain = async (heard: 'nothing' | 'a statement' | 'the processor'): Promise<void> => {
    const primary = await copyDatabase('vr_primary');
    const c = await link({ database: primary });
    const backup = await copyDatabase('vr_backup', primary);
    const name = (what: string) => ({ player: `player-${what}-${uid()}`, ref: `request-${what}-${uid()}`, key: `idem-${uid()}` });
    const [one, two, three, four, five] = [name('pays'), name('refuses'), name('less'), name('unsent'), name('forgotten')];
    const [pays, refuses, less, unsent, forgotten] = [
      await wants(c, '1000', one), await wants(c, '2000', two), await wants(c, '3000', three), await wants(c, '4000', four), await wants(c, '5000', five)];
    c.processor.courses.push({}, { payment: 'rejected' });
    for (const x of [pays, refuses, less, forgotten]) await asks(c, x);
    const messages = said(c);
    if (heard !== 'the processor') await c.worker.take(messages); // and with the database everything that was heard is lost
    const deposits = async (db: pg.Pool) => (await db.query<{ movement_ref: string; collection_id: string }>(
      'SELECT movement_ref, collection_id FROM vr.collection WHERE perimeter_id = $1', [c.w.perimeter])).rows;
    const before = await deposits(adminFor(primary));
    assert.equal(before.length, heard === 'the processor' ? 0 : 3);
    await dropDatabase(primary);

    const w = await worldIn(c.w, backup);
    const r: Link = { ...c, w, db: adminFor(backup), worker: workerOf(w, c.processor.account) };
    unordered(r);
    c.forget(forgotten.intent_id, forgotten.provider_execution_id); // what the gateway had written down of this one is lost as well
    if (heard === 'the processor') await r.worker.take(messages); // they name requests that these books do not know
    if (heard === 'a statement') await statement(r); // its lines name no request
    // The merchant's program missed the answers. It repeats a request as it was, with a key of its own, or for another amount.
    const again = [
      await wants(r, '1000', one), await wants(r, '2000', { ...two, key: `idem-${uid()}` }), await wants(r, '3500', three),
      await wants(r, '4000', four), await wants(r, '5000', five)];
    const known = heard === 'the processor';
    assert.deepEqual(again.map((x) => x.state), known ? ['PAID', 'ACCEPTED', 'PAID', 'ACCEPTED', 'PAID'] : again.map(() => 'ACCEPTED'),
      'a request is paid at once if the books hold its payment already');
    await assertBookIntegrity(w.book, r.db);
    const sent: unknown[] = [];
    for (const x of again) if (x.state === 'ACCEPTED') sent.push(await asks(r, x).then((a) => [a.state, a.sent]));
    const times = ({ player }: { player: string }): number =>
      [...c.processor.requests.values()].filter((x) => x.payer === player).flatMap((x) => c.processor.credits(x.id)).length;
    assert.deepEqual([one, two, three, four, five].map(times), [1, 0, 1, 1, 1], 'nobody has paid twice');
    assert.deepEqual([sent, again.map((x) => arrived(c, x))], known
      ? [[['UNKNOWN', false], ['ACKNOWLEDGED', true]], [1, 1, 1, 1, 1]]
      : [[['UNKNOWN', false], ['UNKNOWN', false], ['UNKNOWN', false], ['ACKNOWLEDGED', true], ['UNKNOWN', true]], [1, 1, 1, 1, 2]],
      'the notes know of the first three, and the processor of the last one');

    await ask(r);
    const now = await Promise.all(again.map((x) => told(r, x)));
    assert.deepEqual(now.map((x) => [x.status, x.received, x.differs, x.next_action]), [
      ['PAID', '1000', [], 'NONE'], ['NOT_PAID', '0', [], 'ASK_AGAIN'], ['PAID', '3000', ['AMOUNT'], 'CHECK_PAYMENT'], ['PAID', '4000', [], 'NONE'],
      ['PAID', '5000', [], 'NONE']]);
    assert.deepEqual(again.map((x) => [x.intent_id, x.provider_execution_id]),
                     [pays, refuses, less, unsent, forgotten].map((x) => [x.intent_id, x.provider_execution_id]));
    await statement(r);
    await ask(r);
    assert.deepEqual([(await statement(r)).compared.state, await openEvidence(w, r.db), c.processor.balance], ['MATCHED', [], 13_000n]);
    const after = await deposits(r.db);
    for (const x of before) assert.deepEqual(after.filter((y) => y.movement_ref === x.movement_ref), [x], 'a payment is another one after the restore');
    await agrees(r);
    // What the merchant has written down of a payment holds: it gives one back that it knows from before.
    for (const x of before.slice(0, 1)) {
      const refund = [`idem-${uid()}`, `refund-${uid()}`, x.collection_id, '1', '0'];
      assert.equal((await r.w.api.call<Accepted>('accept_refund', refund)).state, 'RESERVED');
    }
  };

  test('the merchant asks again for what the backup does not have: each request has the names of before, and nobody is asked twice', () =>
    askedAgain('nothing'));

  test('a statement shows the money before the merchant asks again: the payments find their requests, and nobody is asked twice', () =>
    askedAgain('a statement'));

  test('the processor names the payments before the merchant asks again: what the books hold is paid at once, and nobody is asked for it', () =>
    askedAgain('the processor'));
});

/** One run. The processor keeps its word, and everything between it and the kernel goes wrong at random. */
async function sequence(c: Link, seed: number, length: number, steps: string[], seen: Set<string>): Promise<void> {
  const rnd = mulberry32(seed);
  const int = (lo: number, hi: number): number => lo + Math.floor(rnd() * (hi - lo + 1));
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const course = (): Course => ({
    request: pick(['arrives', 'arrives', 'arrives', 'late', 'lost']), answer: pick(['arrives', 'arrives', 'lost']),
    ...(rnd() < 0.1 ? { stopped: pick([400, 409, 500, 503]) } : {}),
    payment: pick(['executed', 'executed', 'rejected', 'pending']), fee: BigInt(int(0, 9)), callbacks: int(0, 3), held: rnd() < 0.3,
  });
  c.processor.usual = course;
  const made: Asked[] = [];
  const closed = new Set<Asked>();
  const named = async (): Promise<{ x: Asked; step: string }[]> =>
    (await work(c)).map((r) => ({ x: made.find((x) => x.intent_id === r.intent_id)!, step: r.next_action }));
  const dying = new EvidenceWorker(c.w.evidence, { call: () => Promise.reject(new Error('died')) } as unknown as Kernel,
    { perimeter_id: c.w.perimeter, account_ref: c.processor.account });
  const undelivered: Observation[] = [];
  const deliver = async (n: number): Promise<void> => {
    undelivered.push(...said(c));
    for (let i = 0; i < n && undelivered.length; i++) {
      const [o] = undelivered.splice(int(0, undelivered.length - 1), 1);
      if (rnd() < 0.15) {
        if (!await dying.take([o!]).catch((err: Error) => { assert.ok(died(err)); })) seen.add('recorded only');
        continue;
      }
      const [t] = await c.worker.take([o!]);
      assert.ok(t!.outcome === 'ACTED' || t!.outcome === 'WAITS', JSON.stringify(t));
    }
    await c.worker.retry();
  };
  const sendOne = async (x: Asked, dies: string | null): Promise<void> => {
    let meets = rnd() < 0.2 ? pick(['last key read', 'key written', 'authorized', 'key used', 'submitted']) : null;
    const before = arrived(c, x);
    try {
      await asks(c, x, async (s) => {
        if (s === meets) {
          meets = null;
          await asks(c, x);
          seen.add('two senders');
        }
        if (s === dies) throw new Error('died');
      });
    } catch (err) {
      if (died(err as Error)) seen.add('died');
    }
    if (before > 0 && arrived(c, x) > before) seen.add('sent again');
  };
  /** The gateway does what the kernel names to it. */
  const gateway = async (n: number): Promise<void> => {
    for (const { x, step } of (await named()).slice(0, n)) {
      if (step !== 'EXPIRE') await sendOne(x, rnd() < 0.2 ? pick(['key used', 'submitted']) : null);
      else if ((await endRequest(c.w.gateway, c.notes, x.intent_id)).state === 'NOT_ASKED') seen.add('ended');
    }
  };
  const check = async (what: string): Promise<void> => {
    for (const x of made) assert.ok(paid(c, x) <= 1, `${what}: a player paid ${paid(c, x)} times for one request`);
    assert.equal(await scalar('SELECT count(*)::int FROM vr.financial_incident WHERE book_id = $1', [c.w.book]), 0, `${what}: the book was stopped`);
  };

  for (let i = 0; i < length; i++) {
    const what = pick(['asked', 'asked', 'asked', 'asked', 'taken back', 'gateway', 'gateway', 'heard', 'heard', 'questions', 'time passed', 'over',
                       'statement', 'money used', 'closed']);
    steps.push(what);
    if (what === 'asked') {
      const x = await wants(c, String(int(100, 5000)));
      made.push(x);
      if (rnd() < 0.8) await sendOne(x, rnd() < 0.3 ? pick(['key written', 'authorized', 'key used', 'submitted', 'reported']) : null);
      seen.add(what);
    } else if (what === 'taken back') {
      if (made.length && await unless(c.w.api.call('cancel_collection', [pick(made).intent_id]))) seen.add(what);
    } else if (what === 'closed') {
      // Nobody closes one that the player may still answer, or that the gateway has not sent.
      const open = made.filter((x) => c.notes.keys.get(x.intent_id)?.some((k) => k.used) && !closed.has(x));
      const x = open.length ? pick(open) : null;
      if (x) await over(c, x);
      if (x && await unless(c.w.ops.call('close_collection', [x.intent_id, 'nobody answers']))) {
        closed.add(x);
        seen.add(what);
      }
    } else if (what === 'gateway') {
      await gateway(int(1, 4));
    } else if (what === 'heard') {
      await deliver(int(1, 5));
      seen.add(what);
    } else if (what === 'questions') {
      await ask(c);
      seen.add(what);
    } else if (what === 'time passed') {
      c.processor.later();
      seen.add(what);
    } else if (what === 'over') {
      if (made.length) {
        await over(c, pick(made));
        seen.add(what);
      }
    } else if (what === 'money used') {
      const p = await unless(pay(c, String(int(1, 1500))));
      if (p?.review) await c.w.api.call('cancel_order', [p.order_id]);
      else if (p) {
        c.processor.courses.unshift({ request: 'arrives', answer: 'arrives' });
        await dispatched(c, p);
        seen.add(what);
      }
    } else {
      assert.equal((await statement(c)).compared.state, 'MATCHED');
      seen.add(what);
    }
    await check(what);
  }

  // Everything ends: the gateway does what is left to do, everything is heard and asked about, and what is open then never arrived.
  c.processor.usual = () => ({ ...course(), request: 'arrives', answer: 'arrives', stopped: undefined });
  for (let i = 0; (await named()).length > 0; i++) {
    assert.ok(i < 20, `these never end: ${JSON.stringify(await named())}`);
    await gateway(1000);
  }
  for (let i = 0; i < 3; i++) {
    c.processor.later();
    await deliver(undelivered.length + 1000);
    await ask(c);
  }
  await check('the end');
  for (const x of made) {
    const there = c.processor.requests.get(x.provider_execution_id);
    const t = await told(c, x);
    // Whoever was permitted to send it may have done so.
    const handedOut = await scalar<boolean>('SELECT EXISTS (SELECT 1 FROM vr.collection_send WHERE intent_id = $1)', [x.intent_id], c.db);
    const ends = { PAID: ['PAID'], DECLINED: ['NOT_PAID'], EXPIRED: ['NOT_PAID'], WAITING: [] as string[] };
    // Nobody asks about one that a person has closed. What is heard of it all the same counts as ever.
    const right = [...(there ? ends[there.status] : handedOut ? ['UNKNOWN'] : ['CANCELLED', 'NOT_ASKED']), ...(closed.has(x) ? ['CLOSED'] : [])];
    assert.ok(right.includes(t.status), `a request is ${t.status}, and at the processor it is ${there?.status ?? 'not known'}`);
    assert.equal(t.received, t.status === 'CLOSED' ? '0' : String(there?.credit?.amount ?? 0n));
    if (closed.has(x) && t.status !== 'CLOSED') seen.add('answered after all');
    seen.add({ PAID: 'paid', NOT_PAID: 'not paid', UNKNOWN: 'in doubt', CLOSED: 'closed' }[t.status] ?? 'not asked');
  }
  // What came for one that is closed may be on the statement alone. Then the worker asks when it can be used.
  await statement(c);
  await ask(c);
  const s = await statement(c);
  assert.deepEqual([s.compared.state, s.compared.gaps, await openEvidence(c.w)], ['MATCHED', [], []]);
  await agrees(c);
}
