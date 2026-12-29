// The kernel against a processor with books of its own (tests/contract/fake-processor.ts), with the sender, the
// adapter and the evidence worker in between, as they would run. Nothing here is told to the kernel by hand: it hears
// only what the processor says, on the ways that lose, delay, repeat and forge. The books of the processor are the
// measure: what it paid, how often, and what is left on the account.
//
//   VR_PROCESSOR_SEED=<n>  reproduce a run      VR_PROCESSOR_RUNS=<n> / VR_PROCESSOR_STEPS=<n>  scale it

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import { FakeProcessorV1 } from '../../adapters/fake-processor/v1.ts';
import type { Observation, StatementLine } from '../../modules/execution/adapter.ts';
import { EvidenceWorker, type Compared, type Taken } from '../../modules/execution/evidence.ts';
import type { Sent, Step } from '../../modules/execution/sender.ts';
import type { Kernel } from '../../modules/finance/kernel.ts';
import { answers, certify, fakeSandbox } from '../contract/certification.ts';
import type { Course, Guarantee } from '../contract/fake-processor.ts';
import {
  admin, adminFor, approveReconstruction, approveResume, approveUnfreeze, assertBookIntegrity, beneficiary, commitSettlement, copyDatabase,
  dropDatabase, financeFor, GUARANTEES, hoursPass, integrate, merchantWorld, nonZero, observe, openEvidence, orderFacts, orderState, orderStates,
  proposeReconstruction, proposeResume, proposeUnfreeze, provisioner, rejectsWith, scalar, sleep, uid, waitsForLock, worldIn,
  type Accepted, type FinancePair, type GatewayWork, type Position, type Proposed,
} from './harness.ts';
import {
  agrees, ask, closes, died, dispatched, exported, hear, link, mulberry32, outcomes, pay, revoke, said, statement, unless, unordered, workerOf,
  type Link,
} from './link.ts';

const ALL = GUARANTEES as Guarantee[];

/** The merchant's bank shows money of a settlement. The processor knows nothing of that. */
const arrives = async (c: Link, obligation: string, amount: string): Promise<void> => {
  const { receipt_id } = await c.w.recon.call<{ receipt_id: string }>('register_bank_receipt',
    [await observe(c.w, { source: 'BANK', assertion: 'BANK_CREDIT', amount, movementRef: `bank-${uid()}` })]);
  await c.w.recon.call('allocate_receipt', [receipt_id, obligation, amount, `alloc-${uid()}`]);
};
/** Two people post every return that the processor's statement has shown. Answers how many. */
const postReturns = async (c: Link, f: FinancePair): Promise<number> => {
  const { rows } = await c.db.query<{ id: string }>(
    `SELECT reversal_id::text AS id FROM vr.payment_reversal WHERE book_id = $1 AND state = 'VALIDATING' ORDER BY reported_at`, [c.w.book]);
  for (const { id } of rows) {
    const back = await f.makerA.call<Proposed>('propose_payment_reversal', [id, 'the network gave it back', 600]);
    await f.checkerB.call('approve_payment_reversal', [back.proposal_id, back.payload_digest]);
  }
  return rows.length;
};
const mayPayAgain = async (c: Link, p: Accepted): Promise<boolean> =>
  (await c.w.api.call<{ may_pay_again: boolean }>('payment_status', [p.order_id])).may_pay_again;

describe('against a processor with its own books', { concurrency: 4 }, () => {
  test('one that takes the money when the request arrives: what is on its way is out of the balance and may still fail; only its '
     + 'callback or its answer says that a payment was executed, and the money that comes back says that one failed', async () => {
    const c = await link({ setsAside: true });
    c.processor.deposit(10_000n);
    await hear(c);
    // Nobody hears a word of any of them.
    c.processor.usual = () => ({ callbacks: 0 });
    c.processor.courses.push({ payment: 'pending', callbacks: 0 }, { callbacks: 0 }, { payment: 'rejected', callbacks: 0 });
    const [flying, paid, failed] = [await pay(c, '1000'), await pay(c, '2000'), await pay(c, '3000')];
    for (const p of [flying, paid, failed]) await dispatched(c, p);
    const s = await statement(c);
    assert.deepEqual([outcomes(s.taken), s.compared.state], [['PREFUND_RECEIPT ACTED', 'NO_EXECUTION ACTED'], 'MATCHED']);
    const states = async () => Promise.all([flying, paid, failed].map((p) => orderState(p.order_id)));
    assert.deepEqual(await states(), ['PROCESSING', 'PROCESSING', 'NOT_EXECUTED']);
    const { books } = await c.w.api.call<{ books: Position[] }>('merchant_position', []);
    const { confirmed, in_flight, available } = books[0]!;
    assert.deepEqual([confirmed!.balance, confirmed!.set_aside, in_flight, available], ['7000', '3000', '3000', '7000']);
    assert.deepEqual([c.processor.balance, c.processor.aside], [7000n, 1000n], 'it knows already that one of them was executed');
    await ask(c);
    c.processor.later();
    await ask(c);
    assert.deepEqual(await states(), ['EXECUTED', 'EXECUTED', 'NOT_EXECUTED']);
    assert.equal((await statement(c)).compared.state, 'MATCHED');
    await agrees(c);
  });

  test('... and one that was executed and came back before anybody said so: the statement shows the return and not the execution, so the '
     + 'worker asks, and without an answer nothing is compared and nothing stops', async () => {
    const c = await link({ setsAside: true });
    const f = await financeFor(c.w.tenant);
    c.processor.deposit(10_000n);
    c.processor.usual = () => ({ callbacks: 0 });
    await hear(c);
    const p = await pay(c, '1000');
    await dispatched(c, p);
    c.processor.giveBack(p.provider_execution_id, 0);
    c.processor.silent.add(p.provider_execution_id);
    await assert.rejects(statement(c), /no answer/);
    await rejectsWith(c.worker.statement(await exported(c)), 'VR412', /shows the return of payment .* the processor is asked before the comparison/);
    assert.deepEqual([await orderState(p.order_id), await scalar('SELECT restriction_state FROM vr.book WHERE book_id = $1', [c.w.book])],
      ['PROCESSING', 'OPEN']);
    c.processor.silent.clear();
    const { compared } = await statement(c);
    assert.deepEqual([await orderState(p.order_id), compared.state, compared.breaks, compared.waiting], ['EXECUTED', 'BREAKS', 1, 1]);
    assert.deepEqual([await postReturns(c, f), (await statement(c)).compared.state], [1, 'MATCHED']);
    assert.equal(await mayPayAgain(c, p), true);
    await ask(c);
    await agrees(c);
  });

  test('money comes in, a payment goes out with its fee and one comes back rejected, and both books agree with the statement', async () => {
    const c = await link();
    c.processor.deposit(100_000n);
    c.processor.collect(50_000n, 250n);
    assert.deepEqual(outcomes(await hear(c)),
      ['PREFUND_RECEIPT ACTED', 'COLLECTION_CREDIT ACTED', 'COLLECTION_FEE ACTED', 'COLLECTION_RELEASE ACTED', 'COLLECTION_FEE ACTED']);
    c.processor.courses.push({ fee: 30n }, { payment: 'rejected' });
    const [a, b] = [await pay(c, '30000', { cap: '50' }), await pay(c, '20000', { cap: '50' })];
    assert.deepEqual([(await dispatched(c, a)).state, (await dispatched(c, b)).state], ['ACKNOWLEDGED', 'ACKNOWLEDGED']);
    assert.deepEqual(outcomes(await hear(c)), ['EXECUTED ACTED', 'FEE ACTED', 'NO_EXECUTION ACTED', 'FEE ACTED']);
    assert.deepEqual([await orderState(a.order_id), await orderState(b.order_id)], ['EXECUTED', 'NOT_EXECUTED']);
    const s = await statement(c);
    assert.deepEqual([s.compared.state, s.compared.gaps, s.compared.breaks], ['MATCHED', [], 0]);
    assert.equal(c.processor.balance, 119_720n);
    await agrees(c);
  });

  test('an answer that is lost, a request that is late and an error on the way: the same payment goes out again and is executed once', async () => {
    const c = await link();
    c.processor.deposit(10_000n);
    await hear(c);
    for (const first of [{ answer: 'lost' }, { request: 'late' }, { request: 'lost' }, { stopped: 400 }, { stopped: 503 }] as Course[]) {
      const p = await pay(c, '1000');
      c.processor.courses.push(first);
      const what = JSON.stringify(first);
      assert.deepEqual({ ...await dispatched(c, p), instruction_id: '' }, { instruction_id: '', state: 'UNKNOWN', sent: true }, what);
      assert.equal(await mayPayAgain(c, p), false, what);
      assert.equal((await dispatched(c, p)).state, 'ACKNOWLEDGED', what);
      c.processor.later();
      await hear(c);
      assert.equal(await orderState(p.order_id), 'EXECUTED', what);
      assert.equal(c.processor.debits(p.provider_execution_id).length, 1, what);
      assert.deepEqual([...new Set(c.notes.keys.get(p.instruction_id)!.map((k) => k.used))], [true], 'each send has a key of its own');
    }
    assert.equal((await statement(c)).compared.state, 'MATCHED');
  });

  for (const once of [true, false]) {
    test(`a sender that dies after any step goes on without a second payment (${once ? 'the same request is taken once'
      : 'the processor executes whatever arrives'})`, async () => {
      const c = await link(once ? {} : { breaks: ['SAME_REQUEST_ONCE'], answers: { SAME_REQUEST_ONCE: 'NO' } });
      c.processor.deposit(10_000n);
      await hear(c);
      // First the steps after which the request has left.
      for (const step of ['submitted', 'reported', 'key used', 'key written', 'authorized', 'receipt kept'] as const) {
        const p = await pay(c, '1000');
        await assert.rejects(dispatched(c, p, (s) => { if (s === step) throw new Error('died'); }), died);
        const left = step === 'submitted' || step === 'reported' ? 1 : 0;
        const again = await dispatched(c, p);
        const executed = () => c.processor.debits(p.provider_execution_id).length;
        const seen = { state: again.state, sent: again.sent, refused: again.refused?.code ?? null,
                       arrived: c.processor.arrivals.filter((x) => x === p.provider_execution_id).length, executed: executed() };
        const goes = { state: 'ACKNOWLEDGED', sent: true, refused: null, arrived: 1, executed: 1 };
        // Where it may have left it is not sent again. If it had not, the payment waits for evidence.
        const waits = { state: 'UNKNOWN', sent: false, refused: 'VR412', arrived: left, executed: left };
        assert.deepEqual(seen, step === 'reported' ? { ...goes, sent: false } : once ? { ...goes, arrived: left + 1 }
          : step === 'submitted' || step === 'key used' ? waits : goes, `it died after: ${step}`);
        await hear(c);
        const paid = once || step !== 'key used';
        assert.deepEqual([await orderState(p.order_id), executed()], paid ? ['EXECUTED', 1] : ['UNKNOWN', 0], step);
      }
    });
  }

  for (const once of [true, false]) {
    test(`two senders of one payment at the same time send it once, wherever they meet (${once ? 'the same request is taken once'
      : 'the processor executes whatever arrives'})`, async () => {
      const c = await link(once ? {} : { breaks: ['SAME_REQUEST_ONCE'], answers: { SAME_REQUEST_ONCE: 'NO' } });
      c.processor.deposit(10_000n);
      await hear(c);
      for (const step of ['last key read', 'key written', 'authorized', 'receipt kept', 'key used', 'submitted', 'reported']) {
        const p = await pay(c, '1000');
        let other: Sent | undefined;
        // The second sender does all of its work while the first one stands after this step.
        const meets = async (at: string): Promise<void> => { if (at === step && !other) other = await dispatched(c, p); };
        const first = await dispatched(c, p, meets);
        assert.ok(other, step);
        assert.equal(first.sent || other.sent, true, step);
        // Once the key is marked nobody can know whether the request has left; only the processor's promise allows another one.
        const twice = once && (step === 'key used' || step === 'submitted');
        assert.deepEqual([c.processor.arrivals.filter((x) => x === p.provider_execution_id).length, (await dispatched(c, p)).state],
          [twice ? 2 : 1, 'ACKNOWLEDGED'], step);
        await hear(c);
        assert.deepEqual([await orderState(p.order_id), c.processor.debits(p.provider_execution_id).length], ['EXECUTED', 1], step);
      }
    });
  }

  test('a payment that was written for another integration does not go out through this adapter', async () => {
    const c = await link();
    c.processor.deposit(10_000n);
    await hear(c);
    await integrate(await provisioner(), c.w.processorParty, c.w.asset, { integration: 'fake-processor/v2/test-pack' });
    const p = await pay(c, '1000');
    await assert.rejects(dispatched(c, p), /goes out through another integration/);
    assert.deepEqual([(await orderStates(c.db, p.order_id)).instruction, c.notes.keys.size, c.processor.arrivals.length], ['PREPARED', 0, 0]);
  });

  test('a payment that the adapter cannot put into words is not asked for: its money is not in flight, and it goes out when the adapter can',
    async () => {
      const c = await link();
      c.processor.deposit(10_000n);
      await hear(c);
      const p = await pay(c, '1000');
      const money = async () => (await c.w.api.call<{ books: Position[] }>('merchant_position', [])).books[0]!.in_flight;
      const [seen, can, submit] = [[] as unknown[], c.adapter.obstacle.bind(c.adapter), c.adapter.submit.bind(c.adapter)];
      c.adapter.obstacle = async (planned) => { seen.push(planned); return 'nobody has told this adapter who the payee is'; };
      const nothing = { instruction_id: p.instruction_id, state: 'PREPARED', sent: false,
                        refused: { code: 'ADAPTER', message: 'nobody has told this adapter who the payee is' } };
      assert.deepEqual([await dispatched(c, p), await dispatched(c, p)], [nothing, nothing]);
      assert.deepEqual([c.notes.keys.size, c.notes.receipts.size, c.notes.sends, c.processor.arrivals, await money()], [0, 0, [], [], '0']);
      // An adapter that has to ask somebody else and gets no answer has said nothing either.
      c.adapter.obstacle = async () => { throw new Error('the numbers do not answer'); };
      await assert.rejects(dispatched(c, p), /the numbers do not answer/);
      assert.deepEqual([(await orderStates(c.db, p.order_id)).instruction, c.notes.keys.size], ['PREPARED', 0]);

      c.adapter.obstacle = can;
      c.adapter.submit = async (handed) => { seen.push(handed); return submit(handed); };
      assert.equal((await dispatched(c, p)).state, 'ACKNOWLEDGED');
      assert.deepEqual([seen.length, seen[0], await money()], [3, seen[2], '1000'], 'what is shown beforehand is what is handed out');
      await hear(c);
      assert.equal(await orderState(p.order_id), 'EXECUTED');
    });

  test('callbacks come twice and in another order; what comes too early waits and is acted on later', async () => {
    const c = await link();
    c.processor.collect(5_000n, 100n, 2);
    c.processor.deposit(5_000n, 3);
    const backwards = said(c).reverse();
    const taken = outcomes(await c.worker.take(backwards));
    assert.deepEqual(taken.slice(0, 5), ['PREFUND_RECEIPT ACTED', 'PREFUND_RECEIPT ACTED', 'PREFUND_RECEIPT ACTED',
                                         'COLLECTION_FEE WAITS', 'COLLECTION_FEE WAITS']);
    assert.deepEqual(taken.slice(5), ['COLLECTION_RELEASE WAITS', 'COLLECTION_FEE WAITS', 'COLLECTION_RELEASE WAITS', 'COLLECTION_FEE WAITS',
                                      'COLLECTION_CREDIT ACTED', 'COLLECTION_CREDIT ACTED']);
    await c.worker.retry({ all: true });
    assert.deepEqual(await openEvidence(c.w), []);
    await agrees(c);
  });

  // D46: until 0049 the kernel took a fee only from released money, recorded a deficit that was none, and stopped for good.
  test('a fee that the processor takes before it releases the money is covered by that money, and a release brings its fee along',
    async () => {
      const c = await link();
      c.processor.collect(5_000n, 100n);
      const facts = said(c);
      assert.deepEqual(facts.map((o) => o.assertion), ['COLLECTION_CREDIT', 'COLLECTION_FEE', 'COLLECTION_RELEASE', 'COLLECTION_FEE']);
      const [credit, told, release, fee] = facts;
      const taken = await c.worker.take([credit!, fee!]);
      assert.deepEqual([outcomes(taken), taken[1]!.result!.outcome], [['COLLECTION_CREDIT ACTED', 'COLLECTION_FEE ACTED'], 'FEE_RECORDED']);
      assert.deepEqual(await nonZero(c.w.book), { P110: 4_900n, M210: 4_900n });
      // The books hold the first of them already, so nobody asks about it.
      assert.deepEqual((await c.worker.take([told!, release!])).map((t) => [t.outcome, t.result !== undefined]), [['ACTED', false], ['ACTED', true]]);
      assert.equal((await statement(c)).compared.state, 'MATCHED');
      await agrees(c);

      // The message about the fee is lost, and the money is spent as soon as it can be: the release had said it.
      const d = await link();
      d.processor.collect(5_000n, 100n);
      await d.worker.take(said(d).slice(0, 3));
      assert.equal(await unless(pay(d, '5000')), null);
      await dispatched(d, await pay(d, '4900'));
      await hear(d);
      assert.equal((await statement(d)).compared.state, 'MATCHED');
      await agrees(d);
    });

  test('a callback that nobody signed moves no money and does not take the place of the real one', async () => {
    const c = await link();
    c.processor.deposit(5_000n);
    const [real] = c.processor.callbacks();
    const body = real!.body.replace('"amount":"50.00"', '"amount":"99.00"');
    assert.notEqual(body, real!.body);
    const forged = [
      c.processor.sign(body, [['k-1', randomBytes(32)]]),                      // another key under the same id
      c.processor.sign(body, [['k-9', randomBytes(32)]]),                      // a key that nobody knows
      { headers: {}, body },                                                   // none
      { ...c.processor.sign(real!.body), body },                               // a signature of another message
      c.processor.sign(real!.body, c.processor.keys, Math.floor(Date.now() / 1000) - 3600), // an old one, played again
    ];
    for (const f of forged) {
      assert.deepEqual(outcomes(await c.worker.take(c.adapter.received(f.headers, f.body))), ['PREFUND_RECEIPT KEPT']);
    }
    assert.deepEqual(await nonZero(c.w.book), {});
    assert.deepEqual(outcomes(await c.worker.take(c.adapter.received(real!.headers, real!.body))), ['PREFUND_RECEIPT ACTED']);
    await agrees(c);
  });

  test('the callback key is changed while both are known, and the old one then proves nothing', async () => {
    const c = await link();
    const [old] = c.processor.keys;
    const fresh = ['k-2', randomBytes(32)] as const;
    const account = c.processor.account;
    const both = new FakeProcessorV1(c.processor, { account, asset: 'FIAT:GHS', keys: new Map([old!, fresh]) });
    const last = new FakeProcessorV1(c.processor, { account, asset: 'FIAT:GHS', keys: new Map([fresh]) });
    const how = (a: FakeProcessorV1, keys: typeof c.processor.keys): string => {
      const { headers, body } = c.processor.sign(JSON.stringify({ eventId: `ev-${uid()}`, account, currency: 'GHS', type: 'deposit',
                                                                  movementId: `m-${uid()}`, amount: '1.00' }), keys);
      return a.received(headers, body)[0]!.authenticity;
    };
    assert.deepEqual([how(c.adapter, [old!]), how(c.adapter, [old!, fresh]), how(both, [old!]), how(both, [old!, fresh]), how(both, [fresh]),
                      how(last, [old!, fresh]), how(last, [old!])],
      ['VERIFIED', 'VERIFIED', 'VERIFIED', 'VERIFIED', 'VERIFIED', 'VERIFIED', 'UNVERIFIED']);
  });

  test('a payment that is only being processed, is not found or was refused on the way proves nothing while it may still arrive', async () => {
    const c = await link();
    c.processor.deposit(10_000n);
    await hear(c);
    const [pending, lost, refused] = [await pay(c, '1000'), await pay(c, '1000'), await pay(c, '1000')];
    c.processor.courses.push({ payment: 'pending' }, { request: 'lost' }, { stopped: 422 });
    for (const p of [pending, lost, refused]) await dispatched(c, p);
    const said = await Promise.all([pending, lost, refused].map((p) => c.adapter.query(p.provider_execution_id)));
    assert.deepEqual(said.map((a) => (a.found ? a.observations : 'not found')), [[], 'not found', 'not found']);
    assert.deepEqual(await c.worker.ask(c.adapter), { taken: [], not_found: [], unanswered: [] });
    assert.equal((await statement(c)).compared.state, 'MATCHED');
    for (const p of [pending, lost, refused]) {
      assert.equal(await mayPayAgain(c, p), false);
      assert.equal((await nonZero(c.w.book)).P130, 3000n, 'the money of all three stays in flight');
    }
  });

  test('what no callback said is asked for: how a payment ended, and that it cost nothing. One that gets no answer does not hold '
     + 'up the others', async () => {
    const c = await link();
    c.processor.deposit(10_000n);
    await hear(c);
    c.processor.usual = () => ({ callbacks: 0 });
    const paid = [await pay(c, '100', { cap: '50' }), await pay(c, '200', { cap: '50' }), await pay(c, '300', { cap: '50' })];
    for (const p of paid) await dispatched(c, p);
    // The statement shows that they were executed, and has no line that says that they cost nothing.
    assert.equal((await statement(c)).compared.state, 'MATCHED');
    assert.deepEqual(await nonZero(c.w.book), { P100: 9250n, M200: 9250n, P120: 150n, M220: 150n });
    c.processor.silent.add(paid[0]!.provider_execution_id);
    const { taken, unanswered } = await c.worker.ask(c.adapter);
    assert.deepEqual(outcomes(taken), ['EXECUTED ACTED', 'FEE ACTED', 'EXECUTED ACTED', 'FEE ACTED']);
    assert.deepEqual(unanswered, [{ provider_execution_id: paid[0]!.provider_execution_id, why: 'no answer' }]);
    assert.equal((await nonZero(c.w.book)).P120, 50n);
    c.processor.silent.clear();
    assert.deepEqual(outcomes(await ask(c)), ['EXECUTED ACTED', 'FEE ACTED']);
    assert.deepEqual(await c.worker.ask(c.adapter), { taken: [], not_found: [], unanswered: [] });
    await agrees(c);
  });

  test('money of a payer that can be used is released although nobody heard that it can: no statement says so, and the worker asks. '
     + 'What cannot be used yet stays pending, and one that gets no answer does not hold up the others', async () => {
    const c = await link();
    const first = c.processor.collect(5_000n, 100n, 0);
    c.processor.collect(2_000n, 20n, 0);
    c.processor.collect(700n, 0n, 0, { pending: true });
    assert.deepEqual(await hear(c), []);
    assert.equal((await statement(c)).compared.state, 'MATCHED');
    assert.deepEqual(await nonZero(c.w.book), { P110: 7580n, M210: 7580n });
    c.processor.silent.add(first.id);
    const { taken, unanswered } = await c.worker.ask(c.adapter);
    assert.deepEqual(outcomes(taken), ['COLLECTION_FEE ACTED', 'COLLECTION_RELEASE ACTED']);
    assert.deepEqual(unanswered, [{ movement_ref: first.id, why: 'no answer' }]);
    assert.deepEqual(await nonZero(c.w.book), { P100: 1980n, M200: 1980n, P110: 5600n, M210: 5600n });
    c.processor.silent.clear();
    assert.deepEqual(outcomes(await ask(c)), ['COLLECTION_FEE ACTED', 'COLLECTION_RELEASE ACTED']);
    assert.deepEqual(await c.worker.ask(c.adapter), { taken: [], not_found: [], unanswered: [] }, 'the last one cannot be used yet');
    c.processor.later();
    assert.deepEqual(await hear(c), [], 'nobody hears of that either');
    assert.deepEqual(outcomes(await ask(c)), ['COLLECTION_RELEASE ACTED']);
    assert.deepEqual(await c.worker.ask(c.adapter), { taken: [], not_found: [], unanswered: [] });
    await agrees(c);
  });

  test('the worker asks about a few things at a time: each time about the next ones, and after the newest about the oldest again', async () => {
    const c = await link();
    const credits = Array.from({ length: 5 }, () => c.processor.collect(100n, 0n, 1, { pending: true }).id);
    await hear(c);
    const worker = new EvidenceWorker(c.w.evidence, c.w.recon, { perimeter_id: c.w.perimeter, account_ref: c.processor.account }, { questions: 2 });
    let asked: number[] = [];
    const adapter = Object.assign(Object.create(c.adapter) as FakeProcessorV1, {
      queryCollection: (ref: string) => {
        asked.push(credits.indexOf(ref));
        return c.adapter.queryCollection(ref);
      },
    });
    for (const round of [[0, 1], [2, 3], [4], [0, 1]]) {
      asked = [];
      assert.deepEqual(await worker.ask(adapter), { taken: [], not_found: [], unanswered: [] });
      assert.deepEqual(asked, round);
    }
  });

  test('a session that ends while it recognises a payment says nothing against it: the worker asks again before it compares the '
     + 'statement, and finds no break', async () => {
    const c = await link();
    c.processor.deposit(10_000n);
    await hear(c);
    c.processor.usual = () => ({ callbacks: 0 });
    const p = await pay(c, '1000');
    await dispatched(c, p);
    // The statement is the first to tell of the payment, and the server ends the session that waits to recognise it.
    const holder = await admin.connect();
    let asked: ReturnType<typeof statement>;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM vr.book WHERE book_id = $1 FOR UPDATE', [c.w.book]);
      asked = statement(c);
      asked.catch(() => undefined);
      await waitsForLock(c.w.recon);
      await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1 AND wait_event_type = 'Lock'`,
        [c.w.recon.login]);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    const { taken, compared } = await asked;
    assert.deepEqual([outcomes(taken), compared.state, compared.breaks],
      [['PREFUND_RECEIPT ACTED', 'EXECUTED WAITS', 'EXECUTED ACTED'], 'MATCHED', 0]);
    assert.match(taken[1]!.failed!, /57P01/);
    assert.equal(await orderState(p.order_id), 'EXECUTED');
    await ask(c);
    await agrees(c);
  });

  test('a payment that comes back stops nothing: two people post it once the statement shows it, and the debt is paid again', async () => {
    const c = await link();
    const f = await financeFor(c.w.tenant);
    c.processor.deposit(10_000n);
    await hear(c);
    const p = await pay(c, '1000');
    await dispatched(c, p);
    await hear(c);
    c.processor.giveBack(p.provider_execution_id);
    const [told] = await hear(c);
    assert.deepEqual([told!.assertion, told!.result!.state, await mayPayAgain(c, p)], ['EXECUTION_REVERSAL', 'REPORTED', false]);
    const { compared } = await statement(c);
    assert.deepEqual([compared.state, compared.breaks, compared.waiting], ['BREAKS', 1, 1]);
    assert.equal((await dispatched(c, await pay(c, '500'))).state, 'ACKNOWLEDGED');
    await hear(c);
    assert.deepEqual([await postReturns(c, f), (await statement(c)).compared.state], [1, 'MATCHED']);
    assert.equal(await mayPayAgain(c, p), true);
    await dispatched(c, await pay(c, '1000', { again: p }));
    await hear(c);
    assert.equal(c.processor.balance, 8_500n);
    assert.equal((await statement(c)).compared.state, 'MATCHED');
    await agrees(c);
  });

  test('a settlement that the bank does not take stops nothing: two people post it once the statement shows it, and the money can be used', async () => {
    const c = await link();
    const f = await financeFor(c.w.tenant);
    c.processor.deposit(10_000n);
    await hear(c);
    const [back, partly] = [(await commitSettlement(c.w, '4000')).obligation_id, (await commitSettlement(c.w, '3000')).obligation_id];
    c.processor.settle(back, 4_000n);
    c.processor.settle(partly, 3_000n);
    assert.equal((await statement(c)).compared.state, 'MATCHED');
    c.processor.settlementReturned(back, 4_000n);
    const [told] = await hear(c);
    assert.deepEqual([told!.assertion, told!.outcome, told!.result!.state], ['SETTLEMENT_REVERSAL', 'ACTED', 'REPORTED']);
    c.processor.settlementReturned(partly, 500n, 0); // nobody hears of this one before the statement
    const { compared } = await statement(c);
    assert.deepEqual([compared.state, compared.breaks, compared.waiting], ['BREAKS', 2, 2]);
    assert.deepEqual([await postReturns(c, f), (await statement(c)).compared.state], [2, 'MATCHED']);
    await arrives(c, partly, '2500');
    assert.equal((await dispatched(c, await pay(c, '7000'))).state, 'ACKNOWLEDGED');
    await hear(c);
    await ask(c);
    assert.equal((await statement(c)).compared.state, 'MATCHED');
    assert.equal(c.processor.balance, 500n);
    await agrees(c);
  });

  test('a debit of another amount stops the book, and evidence about another account is not taken', async () => {
    const c = await link();
    c.processor.deposit(10_000n);
    await hear(c);
    const p = await pay(c, '1000');
    c.processor.courses.push({ debits: 1001n });
    await dispatched(c, p);
    const [t] = await hear(c);
    assert.deepEqual([t!.result!.outcome, t!.result!.book_frozen], ['AMOUNT_MISMATCH', true]);

    const other = await link();
    other.processor.deposit(700n);
    const [d] = other.processor.callbacks();
    const elsewhere = new FakeProcessorV1(c.processor, { account: other.processor.account, asset: 'FIAT:GHS', keys: new Map(other.processor.keys) });
    await assert.rejects(c.worker.take(elsewhere.received(d!.headers, d!.body)), /evidence about another account/);
  });

  // What the money comes to with a processor that breaks one guarantee, by what is recorded about it.
  const HARM: Record<Guarantee, string[]> = {
    SAME_REQUEST_ONCE: ['a debt was paid twice'],
    REJECTION_IS_FINAL: ['a debt was paid twice', 'a payment stands as not executed and was paid'],
    EXECUTION_IS_FINAL: ['a payment stands as executed and no money left'],
    REFERENCE_IS_UNIQUE: ['money that was reported is not in the books'],
    FEE_IS_BOUNDED: ['more was taken for a payment than its cap'],
    STATEMENT_IS_COMPLETE: ['a statement that counts as complete lacks a payment'],
    CANCELLATION_IS_FINAL: [],
    LOOKUP_IS_CONSISTENT: ['a debt was paid twice', 'a payment stands as not executed and was paid'],
  };

  /** Deposits, a lost answer, a rejection that is paid again, a fee, a payment that only the statement knows of, and one that nobody has heard of
   *  after a day. */
  async function story(c: Link): Promise<string[]> {
    const harm = new Set<string>();
    const debts: Accepted[][] = [];
    const caps = new Map<string, bigint>();
    const go = async (amount: string, course: Course, again?: Accepted[]): Promise<Accepted | null> => {
      const p = await unless(pay(c, amount, { cap: '50', again: again?.at(-1) }));
      if (!p) return null;
      if (again) again.push(p);
      else debts.push([p]);
      caps.set(p.provider_execution_id, 50n);
      c.processor.courses.splice(0, c.processor.courses.length, course);
      await dispatched(c, p);
      return p;
    };
    /** Every deposit that was reported and acted on is a movement of its own. */
    const reported = async (): Promise<void> => {
      for (const t of await hear(c)) if (t.outcome === 'ACTED' && t.assertion === 'PREFUND_RECEIPT') told.add(t.observation_id);
      const known = await scalar<number>(
        `SELECT count(*)::int FROM vr.external_movement WHERE perimeter_id = $1 AND classification = 'PREFUND'`, [c.w.perimeter]);
      if (known < told.size) harm.add('money that was reported is not in the books');
    };
    const told = new Set<string>();

    c.processor.deposit(5_000n);
    await reported();
    const a = await go('1000', { answer: 'lost' });
    if (a) await dispatched(c, a); // asked for again, with the usual course
    await reported();
    const b = await go('500', { payment: 'rejected' });
    await reported();
    if (b && await mayPayAgain(c, b)) await go('500', {}, debts.at(-1));
    await go('700', { fee: 50n });
    c.processor.deposit(5_000n);
    c.processor.deposit(5_000n);
    c.processor.deposit(5_000n);
    await reported();
    await go('300', { callbacks: 0 });
    const s = await exported(c);
    await c.worker.statement(s);
    const complete = await scalar<string | null>(
      `SELECT (vr.statement_coverage(b, clock_timestamp())).complete_until::text FROM vr.book b WHERE b.book_id = $1`, [c.w.book]);
    const executed = [...c.processor.payouts.keys()].flatMap((id) => c.processor.debits(id));
    if (complete !== null && executed.some((m) => !s.lines.some((l) => l.movement_ref === m.id))) {
      harm.add('a statement that counts as complete lacks a payment');
    }
    // The processor has it and has not paid it yet. The gateway closes it, its credentials are revoked, and the processor is asked.
    const silent = await go('200', { answer: 'lost', payment: 'pending', callbacks: 0 });
    if (silent) {
      await hoursPass(c.w, 25, c.db, silent.instruction_id);
      await closes(c, silent.instruction_id);
      await revoke(c, await provisioner());
      await ask(c);
      await hoursPass(c.w, 2, c.db, silent.instruction_id);
      await c.worker.statement(await exported(c));
      await ask(c);
      if (await mayPayAgain(c, silent)) await go('200', {}, debts.at(-1));
    }
    c.processor.later();
    await reported();
    await ask(c);

    for (const debt of debts) {
      if (debt.reduce((n, p) => n + c.processor.debits(p.provider_execution_id).length, 0) > 1) harm.add('a debt was paid twice');
      for (const p of debt) {
        const [said, paid] = [await orderState(p.order_id), c.processor.debits(p.provider_execution_id).length];
        if (said === 'EXECUTED' && paid === 0) harm.add('a payment stands as executed and no money left');
        if (said === 'NOT_EXECUTED' && paid > 0) harm.add('a payment stands as not executed and was paid');
        const fees = c.processor.movements.filter((m) => m.type === 'PAYOUT_FEE' && m.payoutId === p.provider_execution_id);
        if (-fees.reduce((n, m) => n + m.amount, 0n) > caps.get(p.provider_execution_id)!) harm.add('more was taken for a payment than its cap');
      }
    }
    assert.ok(c.processor.balance >= 0n);
    await assertBookIntegrity(c.w.book);
    return [...harm].sort();
  }

  for (const setsAside of [false, true]) {
    const that = setsAside ? 'that takes the money when the request arrives and' : 'that';
    for (const broken of ALL) {
      // What the lookup hides of such a payment, the statement shows: the money was taken when the request arrived.
      const shown = setsAside && broken === 'LOOKUP_IS_CONSISTENT';
      const harm = shown ? [] : HARM[broken];
      test(`a processor ${that} breaks ${broken} does no harm once its certification is recorded`, async () => {
        const recorded = answers(await certify(() => fakeSandbox([broken], setsAside)), ALL);
        assert.equal(recorded[broken], 'NO');
        assert.deepEqual(await story(await link({ breaks: [broken], setsAside, answers: recorded })), []);
      });

      test(`... and with a wrong YES to ${broken} ${harm.length ? 'the harm shows' : shown ? 'its statement shows what the lookup hides'
        : 'nothing changes: P0 never relies on it'}`, async () => {
        assert.deepEqual(await story(await link({ breaks: [broken], setsAside })), harm);
      });
    }

    test(`the same story with a processor ${that} keeps its word ends with both books equal`, async () => {
      const c = await link({ setsAside });
      assert.deepEqual(await story(c), []);
      await agrees(c);
    });
  }

  const BASE_SEED = Number(process.env.VR_PROCESSOR_SEED ?? 20261227);
  const RUNS = Number(process.env.VR_PROCESSOR_RUNS ?? 12);
  const STEPS = Number(process.env.VR_PROCESSOR_STEPS ?? 40);
  test(`${RUNS} seeded sequences of ${STEPS} steps: everything is lost, late, repeated or out of order, and the sender dies at any step`, async (t) => {
    const seen = new Set<string>();
    // Every third processor takes the money when the request arrives.
    await Promise.all(Array.from({ length: RUNS }, (_, i) => t.test(`seed ${BASE_SEED + i}${i % 3 === 2 ? ', set aside' : ''}`, async () => {
      const steps: string[] = [];
      const c = await link({ setsAside: i % 3 === 2 });
      const f = await financeFor(c.w.tenant);
      try {
        await sequence(c, f, BASE_SEED + i, STEPS, steps, seen);
      } catch (err) {
        (err as Error).message += `\nseed ${BASE_SEED + i}, steps: ${steps.join(', ')}`;
        throw err;
      } finally {
        // Each has eight logins of its own. Hundreds of sequences would hold more open files than a computer has.
        await Promise.all([c.w.api, c.w.gateway, c.w.evidence, c.w.recon, c.w.ops, f.makerA, f.makerA2, f.checkerB].map((k) => k.close()));
      }
    })));
    if (RUNS >= 12 && STEPS >= 40) {
      assert.deepEqual([...seen].sort(), ['a day passed', 'arrived after it was closed', 'asked', 'came back', 'cleared up', 'closed',
        'closed by half', 'died', 'heard', 'held already', 'money in', 'never arrived', 'paid again', 'paid out', 'posted', 'recorded only',
        'refused', 'resent', 'revoked', 'sent back', 'settled', 'statement', 'time passed', 'two senders']);
    }
  });
});

describe('a database that is restored from before a payment', () => {
  test('the receipts that the sender kept say what may have left: nothing is paid twice, and both books agree again', async () => {
    const primary = await copyDatabase('vr_primary');
    const c = await link({ database: primary });
    c.processor.deposit(10_000n);
    await hear(c);
    const [sent, never] = [await pay(c, '1000'), await pay(c, '700')];
    const backup = await copyDatabase('vr_backup', primary);
    // After the backup one of them is sent, and another payment is accepted and sent. Then the database is lost.
    await dispatched(c, sent);
    const later = await pay(c, '2000');
    await dispatched(c, later);
    const facts = await orderFacts(adminFor(primary), later.order_id); // the merchant's own record of it
    await dropDatabase(primary);
    assert.equal(c.processor.balance, 7_000n);

    const w = await worldIn(c.w, backup);
    const r: Link = { ...c, w, db: adminFor(backup), worker: workerOf(w, c.processor.account) };
    const f = await financeFor(w.tenant, backup);
    const prov = await provisioner(backup);
    const { recovery_id } = await prov.call<{ recovery_id: string }>('prov_begin_recovery', ['primary lost; restored from the last backup']);
    // The restored database knows nothing of either request. The sender does not send again, and what the processor says waits.
    assert.deepEqual([(await dispatched(r, sent)).refused?.code, (await dispatched(r, never)).refused?.code], ['VR423', 'VR423']);
    const early = said(r);
    assert.deepEqual(outcomes(await r.worker.take(early)).filter((x) => x.startsWith('EXECUTED')), ['EXECUTED WAITS', 'EXECUTED WAITS']);

    const receipts = [...c.notes.receipts.values()];
    const presented = [];
    for (const x of receipts) {
      presented.push(await w.recon.call<{ outcome: string; receipt_id: string }>('reconstruct_dispatch',
        Object.fromEntries(Object.entries(x).map(([k, v]) => [`p_${k}`, v]))));
    }
    assert.deepEqual(presented.map((x) => x.outcome), ['RECONSTRUCTED', 'MISSING_IDENTITY']);
    await prov.call('prov_complete_recovery_inventory', [recovery_id, receipts.length]);
    await approveResume(f.checkerB, await proposeResume(w));
    await approveReconstruction(f.checkerB, await proposeReconstruction(f.makerA, presented[1]!.receipt_id, facts));
    assert.deepEqual(outcomes(await r.worker.retry({ all: true })).filter((x) => x.startsWith('EXECUTED')), ['EXECUTED ACTED', 'EXECUTED ACTED']);
    await approveUnfreeze(f.checkerB, await proposeUnfreeze(w));
    assert.deepEqual([(await dispatched(r, sent)).sent, (await dispatched(r, never)).refused?.code], [false, 'VR423'],
      'one is executed, and the other was written under the authority from before the loss');
    await w.api.call('cancel_order', [never.order_id]);
    assert.deepEqual((await orderStates(r.db, sent.order_id)).order, 'EXECUTED');
    await ask(r);
    assert.equal((await statement(r)).compared.state, 'MATCHED');
    assert.deepEqual([sent, never, later].map((p) => c.processor.debits(p.provider_execution_id).length), [1, 0, 1]);
    await agrees(r);
  });

  test('money of a payer that could be used after the backup, and was paid out then, is there again: the message was acknowledged '
     + 'before the loss, no statement repeats it, and the worker asks', async () => {
    const primary = await copyDatabase('vr_primary');
    const c = await link({ database: primary });
    c.processor.collect(5_000n, 100n, 1, { pending: true });
    await hear(c);
    const backup = await copyDatabase('vr_backup', primary);
    c.processor.later();
    assert.deepEqual(outcomes(await hear(c)), ['COLLECTION_FEE ACTED', 'COLLECTION_RELEASE ACTED']);
    const paid = await pay(c, '3000');
    await dispatched(c, paid);
    const facts = await orderFacts(adminFor(primary), paid.order_id);
    await dropDatabase(primary);

    const w = await worldIn(c.w, backup);
    const r: Link = { ...c, w, db: adminFor(backup), worker: workerOf(w, c.processor.account) };
    const f = await financeFor(w.tenant, backup);
    const prov = await provisioner(backup);
    const { recovery_id } = await prov.call<{ recovery_id: string }>('prov_begin_recovery', ['primary lost; restored from the last backup']);
    const [receipt] = [...c.notes.receipts.values()];
    const { receipt_id } = await w.recon.call<{ receipt_id: string }>('reconstruct_dispatch',
      Object.fromEntries(Object.entries(receipt!).map(([k, v]) => [`p_${k}`, v])));
    await prov.call('prov_complete_recovery_inventory', [recovery_id, 1]);
    await approveResume(f.checkerB, await proposeResume(w));
    // The statement brings the debit, which waits for its payment, and the payment waits for the money that it rested on.
    await statement(r);
    assert.deepEqual(await openEvidence(w, r.db), ['EXECUTED PENDING_RECONSTRUCTION']);
    const missing = await proposeReconstruction(f.makerA, receipt_id, facts);
    await rejectsWith(approveReconstruction(f.checkerB, missing), 'VR402', /available/);
    assert.deepEqual(await nonZero(w.book, r.db), { P110: 4900n, M210: 4900n });
    assert.deepEqual(outcomes(await ask(r)), ['COLLECTION_FEE ACTED', 'COLLECTION_RELEASE ACTED']);
    await approveReconstruction(f.checkerB, missing);
    assert.deepEqual(outcomes(await r.worker.retry({ all: true })).filter((x) => x.startsWith('EXECUTED')), ['EXECUTED ACTED']);
    await approveUnfreeze(f.checkerB, await proposeUnfreeze(w));
    await ask(r);
    assert.equal((await statement(r)).compared.state, 'MATCHED');
    await agrees(r);
  });

  test('and nobody began a recovery: what the notes know as sent is held as in flight and not sent again, and the processor decides', async () => {
    const primary = await copyDatabase('vr_primary');
    const c = await link({ database: primary, breaks: ['SAME_REQUEST_ONCE'], answers: { SAME_REQUEST_ONCE: 'NO' } });
    c.processor.deposit(10_000n);
    await hear(c);
    const [sent, never] = [await pay(c, '1000'), await pay(c, '700')];
    const backup = await copyDatabase('vr_backup', primary);
    await dispatched(c, sent);
    await dropDatabase(primary);

    const w = await worldIn(c.w, backup);
    const r: Link = { ...c, w, db: adminFor(backup), worker: workerOf(w, c.processor.account) };
    unordered(r);
    for (let i = 0; i < 2; i++) {
      const again = await dispatched(r, sent);
      assert.deepEqual([again.sent, again.state, again.refused?.code], [false, 'DISPATCH_COMMITTED', 'VR412']);
    }
    assert.equal(c.processor.arrivals.length, 1);
    assert.equal((await dispatched(r, never)).sent, true, 'nothing is known of this one');
    await hear(r);
    assert.deepEqual([sent, never].map((p) => c.processor.debits(p.provider_execution_id).length), [1, 1]);
    assert.deepEqual([(await orderStates(r.db, sent.order_id)).order, (await orderStates(r.db, never.order_id)).order], ['EXECUTED', 'EXECUTED']);
    await agrees(r);
  });

  // D95: the sender looked at the last key only.
  test('also if the kernel had refused another send before the loss: that key was never used, and the one before it was', async () => {
    const primary = await copyDatabase('vr_primary');
    const c = await link({ database: primary, breaks: ['SAME_REQUEST_ONCE'], answers: { SAME_REQUEST_ONCE: 'NO' } });
    c.processor.deposit(10_000n);
    await hear(c);
    const p = await pay(c, '1000');
    const backup = await copyDatabase('vr_backup', primary);
    c.processor.courses.push({ answer: 'lost' });
    assert.equal((await dispatched(c, p)).state, 'UNKNOWN');
    assert.equal((await dispatched(c, p)).refused?.code, 'VR412', 'this processor would execute it again');
    assert.deepEqual(c.notes.keys.get(p.instruction_id)!.map((k) => k.used), [true, false]);
    await dropDatabase(primary);

    const w = await worldIn(c.w, backup);
    const r: Link = { ...c, w, db: adminFor(backup), worker: workerOf(w, c.processor.account) };
    unordered(r);
    const again = await dispatched(r, p);
    assert.equal(c.processor.debits(p.provider_execution_id).length, 1, 'the payment left a second time');
    assert.deepEqual([again.sent, again.refused?.code], [false, 'VR412']);
    await hear(r);
    assert.equal((await orderStates(r.db, p.order_id)).order, 'EXECUTED');
    await agrees(r);
  });

  /** An account with money, and the database that is restored later. The payouts are accepted in between, so the backup lacks them. */
  const lostPayouts = async (...amounts: string[]) => {
    const primary = await copyDatabase('vr_primary');
    const c = await link({ database: primary });
    c.processor.deposit(10_000n);
    await hear(c);
    const ben = await beneficiary(c.w);
    const backup = await copyDatabase('vr_backup', primary);
    const calls = amounts.map((amount) => [`idem-${uid()}`, `ref-${uid()}`, c.w.book, amount, '0', ben, 900, null]);
    const lost: Accepted[] = [];
    for (const x of calls) lost.push(await c.w.api.call<Accepted>('accept_payout', x));
    const restored = async (): Promise<Link> => {
      await dropDatabase(primary);
      unordered(c);
      const w = await worldIn(c.w, backup);
      return { ...c, w, db: adminFor(backup), worker: workerOf(w, c.processor.account) };
    };
    return { c, calls, lost, restored, backup };
  };

  test('nobody began a recovery, and the merchant repeats what the backup lacks: each payout has the names of before and is paid once', async () => {
    const { c, calls, lost, restored } = await lostPayouts('1000', '700', '400');
    // Two were sent. Of the second one the sender's notes are lost as well.
    for (const p of lost.slice(0, 2)) await dispatched(c, p);
    c.forget(lost[1]!.instruction_id, lost[1]!.provider_execution_id);
    const r = await restored();
    const again: Accepted[] = [];
    for (const x of calls) again.push(await r.w.api.call<Accepted>('accept_payout', x));
    const sent: Sent[] = [];
    for (const p of again) sent.push(await dispatched(r, p));
    assert.equal(c.processor.balance, 7_900n, 'somebody was paid twice');
    assert.deepEqual(sent.map((x) => [x.sent, x.state]), [[false, 'DISPATCH_COMMITTED'], [true, 'ACKNOWLEDGED'], [true, 'ACKNOWLEDGED']]);
    await hear(r);
    assert.deepEqual(await Promise.all(again.map((p) => orderState(p.order_id, r.db))), ['EXECUTED', 'EXECUTED', 'EXECUTED']);
    assert.deepEqual(again.map((p) => [p.order_id, p.instruction_id, p.provider_execution_id]),
      lost.map((p) => [p.order_id, p.instruction_id, p.provider_execution_id]));
    await ask(r);
    assert.equal((await statement(r)).compared.state, 'MATCHED');
    await agrees(r);
  });

  test('the books heard of the debit before the merchant repeats the payout: it is not sent, and nobody tells the merchant to pay again', async () => {
    const { c, calls: [call], lost: [paid], restored, backup } = await lostPayouts('1000');
    await dispatched(c, paid!);
    const r = await restored();
    assert.deepEqual(outcomes(await hear(r)).filter((x) => x.startsWith('EXECUTED')), ['EXECUTED ACTED']);
    await rejectsWith(r.w.api.call('accept_payout', call!), 'VR423');
    const f = await financeFor(r.w.tenant, backup);
    await approveUnfreeze(f.checkerB, await proposeUnfreeze(r.w));
    const again = await r.w.api.call<Accepted>('accept_payout', call!);
    const sent = await dispatched(r, again);
    assert.equal(c.processor.balance, 9_000n, 'it was paid twice');
    assert.deepEqual([sent.sent, sent.state, sent.refused?.code], [false, 'PREPARED', 'VR412']);
    await r.w.api.call('cancel_order', [again.order_id]);
    const told = await r.w.api.call<{ may_pay_again: boolean; next_action: string; observed: { disputed: string } }>('payment_status', [again.order_id]);
    assert.deepEqual([told.may_pay_again, told.next_action, told.observed.disputed], [false, 'INVESTIGATE', '1000']);
    await assertBookIntegrity(r.w.book, r.db);
  });
});

/** One run. The processor keeps its word, and everything between it and the kernel goes wrong at random. */
async function sequence(c: Link, f: FinancePair, seed: number, length: number, steps: string[], seen: Set<string>): Promise<void> {
  const rnd = mulberry32(seed);
  const int = (lo: number, hi: number): number => lo + Math.floor(rnd() * (hi - lo + 1));
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const ben = await beneficiary(c.w);
  const prov = await provisioner();
  // The account is not empty at the beginning. In a short run most steps would wait for money otherwise.
  c.processor.deposit(5_000n);
  await hear(c);
  const course = (): Course => ({
    request: pick(['arrives', 'arrives', 'arrives', 'arrives', 'late', 'late', 'lost', 'refused']), answer: pick(['arrives', 'arrives', 'lost']),
    ...(rnd() < 0.1 ? { stopped: pick([400, 409, 500, 503]) } : {}),
    payment: pick(['executed', 'executed', 'rejected', 'pending']), fee: BigInt(int(0, 50)), callbacks: int(0, 3),
  });
  c.processor.usual = course;
  const debts: Accepted[][] = [];
  /** What the merchant's bank has not sent back of each settlement. */
  const settled = new Map<string, number>();
  const undelivered: Observation[] = [];
  let lowest = 0n;
  const open = async (): Promise<Accepted[]> => {
    const states = await Promise.all(debts.map(async (d) => ({ p: d.at(-1)!, state: await orderState(d.at(-1)!.order_id) })));
    return states.filter((x) => x.state !== 'EXECUTED' && x.state !== 'NOT_EXECUTED').map((x) => x.p);
  };
  /** What the kernel names to the gateway, also what a sender has only just left behind, and whether it is to be closed. */
  const named = async (): Promise<(readonly [p: Accepted, close: boolean])[]> => {
    const { payments } = await c.w.gateway.call<GatewayWork>('dispatch_work', { p_perimeter_id: c.w.perimeter, p_left_after_seconds: 0, p_limit: 1000 });
    return payments.map((x) => [debts.flat().find((p) => p.instruction_id === x.instruction_id)!, x.next_action === 'CLOSE'] as const);
  };
  // A worker that ends after it has recorded something and before it has asked the kernel about it. The next one goes on.
  const gone = { call: () => Promise.reject(new Error('died')) } as unknown as Kernel;
  const dying = new EvidenceWorker(c.w.evidence, gone, { perimeter_id: c.w.perimeter, account_ref: c.processor.account });
  const deliver = async (n: number): Promise<void> => {
    undelivered.push(...said(c));
    for (let i = 0; i < n && undelivered.length; i++) {
      const [o] = undelivered.splice(int(0, undelivered.length - 1), 1);
      if (rnd() < 0.15) {
        // What the books hold already is done as soon as it is recorded: there is nothing left to ask, and nothing to die at.
        const t = await dying.take([o!]).catch((err: Error) => { assert.ok(died(err)); });
        if (t) assert.deepEqual(outcomes(t), [`${o!.assertion} ACTED`]);
        seen.add(t ? 'held already' : 'recorded only');
        continue;
      }
      const [t] = await c.worker.take([o!]);
      assert.ok(t!.outcome === 'ACTED' || t!.outcome === 'WAITS', JSON.stringify(t));
    }
    await c.worker.retry();
  };
  /** A gateway that dies when its notes are closed has not told the kernel, and the next one says the same. */
  const closeOne = async (p: Accepted): Promise<void> => {
    const dies = rnd() < 0.3;
    try {
      assert.deepEqual(await closes(c, p.instruction_id, dies ? gone : undefined), { instruction_id: p.instruction_id, state: 'UNKNOWN', sent: false });
      seen.add('closed');
    } catch (err) {
      if (died(err as Error)) seen.add('closed by half');
    }
  };
  const aDayPasses = async (): Promise<void> => {
    await hoursPass(c.w, 25);
    for (const [p, close] of await named()) if (close) await closeOne(p);
  };
  const sendOne = async (p: Accepted, dies: Step | null): Promise<void> => {
    let meets = rnd() < 0.2 ? pick(['last key read', 'key written', 'authorized', 'receipt kept', 'key used', 'submitted']) : null;
    try {
      const r = await dispatched(c, p, async (s) => {
        if (s === meets) {
          meets = null;
          // Another sender has it as well, or this one stands there for a day and another gateway closes the payment.
          if (rnd() < 0.7) await dispatched(c, p);
          else await aDayPasses();
          seen.add('two senders');
        }
        if (s === dies) throw new Error('died');
      });
      if (r.sent) seen.add('resent');
    } catch (err) {
      if (died(err as Error)) seen.add('died');
    }
  };
  /** The worker asks the processor. What it does not know may end. */
  const askNow = async (): Promise<void> => {
    const { not_found } = await c.worker.ask(c.adapter);
    if (not_found.some((x) => x.outcome === 'ENDED')) seen.add('never arrived');
  };
  /** What the books lack is what the statement shows as returned and nobody has posted yet. */
  const agreesButForReturns = async ({ lines, compared }: { lines: StatementLine[]; compared: Compared }): Promise<void> => {
    const posted = await scalar<number>(`SELECT count(*)::int FROM vr.payment_reversal WHERE book_id = $1 AND state = 'POSTED'`, [c.w.book]);
    const open = lines.filter((l) => l.event_type.endsWith('_REVERSAL')).length - posted;
    assert.deepEqual([compared.state, compared.gaps, compared.breaks, compared.waiting], [open ? 'BREAKS' : 'MATCHED', [], open, open],
      JSON.stringify(compared));
  };
  const check = async (what: string): Promise<void> => {
    if (c.processor.balance < lowest) lowest = c.processor.balance;
    assert.ok(lowest >= 0n, `${what}: the account was overdrawn`);
    for (const d of debts) {
      const paid = d.filter((p) => c.processor.paid(p.provider_execution_id) > 0n).length;
      assert.ok(paid <= 1 && d.every((p) => c.processor.debits(p.provider_execution_id).length <= 1), `${what}: a debt was paid ${paid} times`);
    }
    const stopped = await scalar<string | null>(
      `SELECT string_agg(i.kind || ' of ' || coalesce(o.assertion || ' ' || o.source || ' ' || coalesce(o.amount::text, ''), '?'), '; ')
         FROM vr.financial_incident i LEFT JOIN vr.observation o USING (observation_id) WHERE i.book_id = $1`, [c.w.book]);
    assert.equal(stopped, null, `${what}: the book was stopped (${steps.join(', ')})`);
  };

  for (let i = 0; i < length; i++) {
    const what = pick(['money in', 'money in', 'paid out', 'paid out', 'paid out', 'resend', 'resend', 'paid again', 'paid again', 'heard', 'heard',
                       'asked', 'time passed', 'statement', 'came back', 'came back', 'posted', 'posted', 'settled', 'sent back', 'sent back',
                       'a day passed', 'revoked', 'cleared up', 'cleared up']);
    steps.push(what);
    if (what === 'money in') {
      if (rnd() < 0.5) c.processor.deposit(BigInt(int(1, 5000)), int(0, 2));
      else c.processor.collect(BigInt(int(100, 5000)), BigInt(int(0, 20)), int(0, 2), { pending: rnd() < 0.3 });
      seen.add(what);
    } else if (what === 'paid out') {
      const p = await unless(pay(c, String(int(1, 1500)), { cap: '50', ben }));
      if (p) {
        if (p.review) { // An equal payment may have been paid already: this one waits for a person, who says no.
          await c.w.api.call('cancel_order', [p.order_id]);
          continue;
        }
        debts.push([p]);
        await sendOne(p, rnd() < 0.3 ? pick(['key written', 'authorized', 'receipt kept', 'key used', 'submitted', 'reported']) : null);
        seen.add(what);
      }
    } else if (what === 'resend') {
      // Also what nobody has named: whoever sends that is refused if it is closed.
      const ps = rnd() < 0.5 ? (await open()).map((p) => [p, false] as const) : await named();
      const [p, close] = ps.length ? pick(ps) : [];
      if (p && close) await closeOne(p);
      else if (p) await sendOne(p, rnd() < 0.2 ? pick(['key used', 'submitted']) : null);
    } else if (what === 'paid again') {
      for (const d of debts) {
        const last = d.at(-1)!;
        if (await orderState(last.order_id) !== 'NOT_EXECUTED' && !await mayPayAgain(c, last)) continue;
        const amount = await scalar<string>('SELECT amount::text FROM vr.payment_order WHERE order_id = $1', [last.order_id]);
        const p = await unless(pay(c, amount, { cap: '50', ben, again: last }));
        if (!p) continue;
        d.push(p);
        await sendOne(p, null);
        seen.add(what);
        break;
      }
    } else if (what === 'heard') {
      await deliver(int(1, 5));
      seen.add(what);
    } else if (what === 'asked') {
      await askNow();
      seen.add(what);
    } else if (what === 'time passed') {
      c.processor.later();
      seen.add(what);
    } else if (what === 'a day passed') {
      await aDayPasses();
      seen.add(what);
    } else if (what === 'revoked') {
      await revoke(c, prov);
      seen.add(what);
    } else if (what === 'cleared up') {
      // Everything that ends a payment that never arrived, but whether somebody has revoked the credentials is chance.
      await aDayPasses();
      if (rnd() < 0.5) await revoke(c, prov);
      await askNow();
      await hoursPass(c.w, 2);
      await agreesButForReturns(await statement(c));
      await askNow();
      seen.add(what);
    } else if (what === 'came back') {
      const paid = debts.flat().filter((p) => c.processor.paid(p.provider_execution_id) > 0n);
      if (paid.length) {
        const p = pick(paid);
        const all = c.processor.paid(p.provider_execution_id);
        c.processor.giveBack(p.provider_execution_id, int(0, 2), rnd() < 0.7 ? all : BigInt(int(1, Number(all))));
        seen.add(what);
      }
    } else if (what === 'settled') {
      const x = int(1, 1500);
      const s = await unless(commitSettlement(c.w, String(x)));
      if (s) {
        c.processor.settle(s.obligation_id, BigInt(x));
        settled.set(s.obligation_id, x);
        seen.add(what);
      }
    } else if (what === 'sent back') {
      const [name, left] = pick([...settled].filter(([, x]) => x > 0)) ?? [];
      if (name && left) {
        const x = rnd() < 0.7 ? left : int(1, left);
        c.processor.settlementReturned(name, BigInt(x), int(0, 2));
        settled.set(name, left - x);
        seen.add(what);
      }
    } else if (what === 'posted') {
      await agreesButForReturns(await statement(c)); // two people post only what a statement shows
      if (await postReturns(c, f)) seen.add(what);
    } else {
      await agreesButForReturns(await statement(c));
      seen.add(what);
    }
    await check(what);
  }

  // Everything ends: what the kernel names to the gateway is taken to the processor or closed, asked about and heard, until nothing is open.
  c.processor.usual = () => ({ ...course(), request: 'arrives', answer: 'arrives' });
  for (let i = 0; (await open()).length > 0; i++) {
    assert.ok(i < 20, `these never end: ${JSON.stringify(await open())}`);
    for (const [p, close] of await named()) await (close ? closeOne(p) : sendOne(p, null));
    c.processor.later();
    // What has not arrived by now never will.
    await revoke(c, prov);
    await askNow();
    await hoursPass(c.w, 2);
    await agreesButForReturns(await statement(c));
    await askNow();
    await check('the end');
  }
  await deliver(undelivered.length + 1000);
  await ask(c);
  await agreesButForReturns(await statement(c));
  // The statement brought the credits that nobody had heard of. When their money can be used it does not say.
  c.processor.later();
  await ask(c);
  await postReturns(c, f);
  for (const [name, x] of settled) if (x > 0) await arrives(c, name, String(x));
  const s = await statement(c);
  assert.deepEqual([s.compared.state, s.compared.gaps, await openEvidence(c.w)], ['MATCHED', [], []]);
  for (const d of debts) {
    for (const p of d) {
      const paid = c.processor.debits(p.provider_execution_id).length;
      assert.equal(await orderState(p.order_id), paid ? 'EXECUTED' : 'NOT_EXECUTED');
      if (paid && c.notes.closed.has(p.instruction_id)) seen.add('arrived after it was closed');
    }
  }
  if ([...c.notes.keys.values()].flat().some((k) => k.refused)) seen.add('refused');
  await agrees(c);
}
