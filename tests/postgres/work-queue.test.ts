// The work queue (0055), after the foundation's "Operations home is a work queue prioritized by financial exposure and required
// action, then deadline. [...] Every item has an owner, amount/currency, source, evidence age, next safe action and escalation
// time". An item is a row of the kernel in a state that is not its end, so nothing has to be put into the queue; what its items
// add up to is compared with the accounts whenever a test checks a book (assertQueue).

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  adminFor, anotherAccount, approveBatch, approveUnfreeze, assertBookIntegrity, beneficiary, collect, commitBatch, compareStatement,
  copyDatabase, dispatch,
  dropDatabase, executed, executedPayout, exportStatement, fee, financeFor, merchantWorld, notExecuted, notificationChannel, observe,
  payout, prefund, proposeBatch, proposeResume, proposeUnfreeze, provisioner, recognize, rejectsWith, reportReturn, scalar, settlementDestination,
  settlementFinance, sha, sleep, uid, uuid,
  type Accepted, type BookOfWork, type MerchantWorld, type Proposed, type WorkItem,
} from './harness.ts';

interface Queue { as_of: string; execution_state: string; books: BookOfWork[]; beside_books: WorkItem[] }

/** What operations sees; the seconds and the limit are the kernel's unless a test names them. */
const queue = (w: MerchantWorld, o: { result?: number; review?: number; delivery?: number; limit?: number } = {}, k: Kernel = w.ops) =>
  k.call<Queue>('work_queue', {
    ...(o.result === undefined ? {} : { p_result_seconds: o.result }),
    ...(o.review === undefined ? {} : { p_review_seconds: o.review }),
    ...(o.delivery === undefined ? {} : { p_delivery_seconds: o.delivery }),
    ...(o.limit === undefined ? {} : { p_limit: o.limit }),
  });
const work = async (w: MerchantWorld, o: Parameters<typeof queue>[1] = {}) => (await queue(w, o)).books[0]!;
/** An item in short: what it is about, how much hangs on it, and who does what next. */
const short = (i: WorkItem) => `${i.queue} ${i.amount ?? '-'}${i.fee ? `+${i.fee}` : ''} ${i.owner} ${i.next_action}`;
/** What a book shows, in its order, under the names that a test gives to what it has made: identifiers differ in every run. */
const named = (b: BookOfWork, made: Record<string, string>, say: (i: WorkItem) => string = short) =>
  b.items.map((i) => `${Object.keys(made).find((name) => made[name] === i.subject_id) ?? 'another'}: ${say(i)}`);
const only = (b: BookOfWork, q: string): WorkItem => {
  const found = b.items.filter((i) => i.queue === q);
  assert.equal(found.length, 1, `one item of ${q}: ${JSON.stringify(b.items.map(short))}`);
  return found[0]!;
};
const register = async (w: MerchantWorld, amount: string) => w.recon.call<{ receipt_id: string }>('register_bank_receipt',
  [await observe(w, { source: 'BANK', assertion: 'BANK_CREDIT', amount, movementRef: `bank-${uid()}` })]);

describe('the work queue', { concurrency: 8 }, () => {
  test('shows everything that waits, once, with its amount, its owner and its next step, and adds up to the books', async () => {
    const w = await merchantWorld();
    await prefund(w, '10000');
    const nothing = await work(w);
    assert.deepEqual([nothing.items, nothing.queues, nothing.more, nothing.adds_up], [[], {}, 0, true], 'money that is available waits for nobody');

    const pending = await collect(w, '700', false);
    const prepared = await payout(w, { amount: '100', feeCap: '5' });
    const sent = await payout(w, { amount: '200', feeCap: '6' });
    await dispatch(w, sent.instruction_id);
    const paid = await payout(w, { amount: '300', feeCap: '7' });
    await dispatch(w, paid.instruction_id);
    await executed(w, paid.provider_execution_id, '300');
    const refused = await payout(w, { amount: '400', feeCap: '8' });
    await dispatch(w, refused.instruction_id);
    await notExecuted(w, refused.provider_execution_id);
    const back = await executedPayout(w, '500');
    const returned = await reportReturn(w, back);
    const fin = await settlementFinance(w);
    const destination = await settlementDestination(w);
    const waiting = await proposeBatch(fin.makerA, w.book, destination.destination_id, ['50']);
    const approved = await proposeBatch(fin.makerA, w.book, destination.destination_id, ['60']);
    await approveBatch(fin.checkerB, approved);
    const committed = await proposeBatch(fin.makerA, w.book, destination.destination_id, ['70', '30']);
    await approveBatch(fin.checkerB, committed);
    const { lines } = await commitBatch(w.ops, committed.proposal_id, committed.payload_digest);
    const receipt = await register(w, '45');
    await w.recon.call('allocate_receipt', [receipt.receipt_id, lines[0]!.obligation_id, '40', `allocate-${uid()}`]);
    const frozen = await w.ops.call<{ journal_id: string }>('apply_freeze', [`freeze-${uid()}`, w.book, '80', 'an authority asks for it']);
    // What has ended is not shown: a payment with its fee, a cancelled one and a collection that is available.
    const ended = await payout(w, { amount: '900', feeCap: '9' });
    await dispatch(w, ended.instruction_id);
    await executed(w, ended.provider_execution_id, '900');
    await fee(w, ended.provider_execution_id, '9');
    await w.api.call('cancel_order', [(await payout(w, { amount: '910' })).order_id]);
    await collect(w, '920');

    const b = await work(w);
    const made = {
      frozen: frozen.journal_id, approved: approved.proposal_id, waiting: waiting.proposal_id, receipt: receipt.receipt_id,
      pending: pending.collectionId, returned: returned.reversal_id, sent: sent.order_id, prepared: prepared.order_id,
      committed: committed.proposal_id, refused: refused.order_id, paid: paid.order_id,
    };
    assert.deepEqual(named(b, made), [
      'frozen: FROZEN_FUNDS 80 operations INVESTIGATE',
      'approved: SETTLEMENT 60 operations COMMIT',
      'waiting: PROPOSAL 50 finance APPROVE',
      'receipt: RECEIPT 5 reconciliation ALLOCATE',
      'pending: COLLECTION 700 reconciliation AWAIT_RELEASE',
      'returned: RETURN 500 reconciliation AWAIT_STATEMENT',
      'sent: UNKNOWN_RESULT 200+6 reconciliation AWAIT_RESULT',
      'prepared: NOT_SENT 100+5 gateway AWAIT_DISPATCH',
      'committed: SETTLEMENT 60 reconciliation AWAIT_RECEIPT',
      'refused: FEE 0+8 reconciliation AWAIT_FEE',
      'paid: FEE 0+7 reconciliation AWAIT_FEE',
    ]);
    assert.deepEqual(b.not_available, { pending: '700', held: '126', in_flight: '200', settling: '60', frozen: '80' });
    assert.deepEqual([b.explained, b.adds_up, b.more], [b.not_available, true, 0]);
    assert.deepEqual(b.queues.SETTLEMENT, { items: 2, to_do: 1, escalated: 0, amount: '120', fee: '0' });
    assert.deepEqual(b.queues.FEE, { items: 2, to_do: 0, escalated: 0, amount: '0', fee: '15' });
    // Who said it last, and when: the bank about the settlement, a callback about the payment that came back, nobody about the sent one.
    const [bank, callback, silence] = [committed.proposal_id, returned.reversal_id, sent.order_id].map((id) => b.items.find((i) => i.subject_id === id)!);
    assert.deepEqual([bank!.source, callback!.source, silence!.source, silence!.evidence_age_seconds], ['BANK', 'CALLBACK', null, null]);
    assert.ok(bank!.evidence_age_seconds! >= 0 && bank!.evidence_age_seconds! < 60);
    for (const i of b.items) assert.ok(i.owner && i.next_action && i.escalate_at && i.waits_since, JSON.stringify(i));
    await assertBookIntegrity(w.book);
  });

  test('the next step changes with time, and never becomes a new payment: what has no result is asked about, a hold that is over '
     + 'is released, and a settlement that did not arrive is looked into', async () => {
    const w = await merchantWorld();
    await prefund(w, '10000');
    const pending = await collect(w, '700', false);
    const sent = await payout(w, { amount: '200' });
    await dispatch(w, sent.instruction_id, 'UNKNOWN');
    const paid = await payout(w, { amount: '300', feeCap: '7' });
    await dispatch(w, paid.instruction_id);
    await executed(w, paid.provider_execution_id, '300');
    const expired = await payout(w, { amount: '400', holdSeconds: 1 });
    const fin = await settlementFinance(w);
    const destination = await settlementDestination(w);
    const late = await proposeBatch(fin.makerA, w.book, destination.destination_id, ['60'], { dueAt: new Date(Date.now() + 1_500) });
    await approveBatch(fin.checkerB, late);
    await commitBatch(w.ops, late.proposal_id, late.payload_digest);
    const missed = await proposeBatch(fin.makerA, w.book, destination.destination_id, ['50'], { ttlSeconds: 1 });
    await approveBatch(fin.checkerB, missed);
    // Nobody approved this one in time, so nobody waits for it.
    await proposeBatch(fin.makerA, w.book, destination.destination_id, ['40'], { ttlSeconds: 1 });
    // What nobody verified is no evidence.
    await observe(w, { assertion: 'EXECUTED', amount: '200', providerExecutionId: sent.provider_execution_id,
                       movementRef: `said-${uid()}`, authenticity: 'UNVERIFIED' });
    await sleep(1_600);
    const made = {
      pending: pending.collectionId, sent: sent.order_id, paid: paid.order_id, expired: expired.order_id, late: late.proposal_id,
      missed: missed.proposal_id,
    };
    const steps = async (o: Parameters<typeof queue>[1]) =>
      named(await work(w, o), made, (i) => `${i.owner} ${i.next_action}${i.escalated ? ' !' : ''}`);
    assert.deepEqual(await steps({}), [
      'expired: gateway RELEASE_HOLD !', 'late: operations INVESTIGATE !', 'missed: finance CANCEL !',
      'pending: reconciliation AWAIT_RELEASE', 'sent: reconciliation AWAIT_RESULT', 'paid: reconciliation AWAIT_FEE',
    ]);
    // After the time that the caller gives them, a person has to look at the others too.
    assert.deepEqual(await steps({ result: 1, review: 1 }), [
      'pending: operations INVESTIGATE !', 'expired: gateway RELEASE_HOLD !', 'sent: operations QUERY_RESULT !',
      'late: operations INVESTIGATE !', 'missed: finance CANCEL !', 'paid: operations INVESTIGATE !',
    ]);
    // An unknown result is asked about, whatever the time: nothing in the queue sends money again.
    const b = await work(w, { result: 1, review: 1 });
    assert.deepEqual(b.items.filter((i) => /PAY|SEND/.test(i.next_action)), []);
    const unknown = only(b, 'UNKNOWN_RESULT');
    assert.deepEqual([unknown.facts.provider_execution_id, unknown.source, unknown.evidence_at], [sent.provider_execution_id, null, null], 'the name to ask by');
    await assertBookIntegrity(w.book);
  });

  test('the next step of a payment is the one that its status gives: a second attempt is cancelled once the first may have been paid, '
     + 'and what evidence contradicts is looked into', async () => {
    const w = await merchantWorld();
    await prefund(w, '10000');
    const to = await beneficiary(w);
    const first = await payout(w, { amount: '100', beneficiary: to });
    await w.api.call('cancel_order', [first.order_id]);
    const second = await w.api.call<Accepted>('accept_payout',
      [`idem-${uid()}`, `ref-${uid()}`, w.book, '100', '0', to, 900, first.order_id]);
    const sent = await payout(w, { amount: '200' });
    await dispatch(w, sent.instruction_id);
    const steps = async () => named(await work(w), { second: second.order_id, sent: sent.order_id });
    assert.deepEqual(await steps(), ['sent: UNKNOWN_RESULT 200 reconciliation AWAIT_RESULT', 'second: NOT_SENT 100 gateway AWAIT_DISPATCH']);
    // The first one was paid after all, and the other one is said to have taken more than it was to.
    await executed(w, first.provider_execution_id, '100');
    await executed(w, sent.provider_execution_id, '201');
    assert.deepEqual((await steps()).filter((x) => /^(second|sent)/.test(x)),
      ['sent: UNKNOWN_RESULT 200 operations INVESTIGATE', 'second: NOT_SENT 100 merchant CANCEL']);
    await assertBookIntegrity(w.book);
  });

  test('what came back waits for the statement, then for two people, and then for nobody; money that no settlement waits for is looked into',
       async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const p = await executedPayout(w, '500');
    const movementRef = `return-${uid()}`;
    const back = await reportReturn(w, p, { movementRef });
    const receipt = await register(w, '45');
    const made: Record<string, string> = { back: back.reversal_id, receipt: receipt.receipt_id };
    const steps = async (o: Parameters<typeof queue>[1] = {}) => named(await work(w, o), made);
    const nobody = 'receipt: RECEIPT 45 operations INVESTIGATE';
    assert.deepEqual(await steps(), [nobody, 'back: RETURN 500 reconciliation AWAIT_STATEMENT']);
    await sleep(1_100);
    assert.deepEqual(await steps({ review: 1 }), ['back: RETURN 500 operations INVESTIGATE', nobody], 'no statement shows it');
    await reportReturn(w, p, { movementRef, source: 'STATEMENT' });
    assert.deepEqual(await steps(), ['back: RETURN 500 finance PROPOSE', nobody]);
    assert.equal(only(await work(w), 'RETURN').source, 'STATEMENT');
    const f = await financeFor(w.tenant);
    const proposal = await f.makerA.call<Proposed>('propose_payment_reversal', [back.reversal_id, 'the network gave it back', 600]);
    made.proposal = proposal.proposal_id;
    assert.deepEqual(await steps(), ['proposal: PROPOSAL 500 finance APPROVE', nobody, 'back: RETURN 500 finance AWAIT_APPROVAL']);
    await f.checkerB.call('approve_payment_reversal', [proposal.proposal_id, proposal.payload_digest]);
    assert.deepEqual(await steps(), [nobody], 'the money is the merchant\'s again');
    await assertBookIntegrity(w.book);
  });

  test('every account of a merchant has a list of its own, in its own currency; what stops the merchant stands in each', async () => {
    const w = await merchantWorld();
    const soles = await anotherAccount(w, { asset: 'FIAT:PEN' });
    await Promise.all([prefund(w, '1000'), prefund(soles, '500')]);
    const [here, there] = await Promise.all([payout(w, { amount: '300' }), payout(soles, { amount: '200' })]);
    const lists = async () => {
      const { books } = await queue(w);
      assert.equal(books.length, 2);
      return [w, soles].map(({ book }) => books.find((b) => b.book_id === book)!)
        .map((b) => [b.asset_id, b.adds_up, ...named(b, { merchant: w.tenant, here: here.order_id, there: there.order_id })]);
    };
    assert.deepEqual(await lists(), [
      ['FIAT:GHS', true, 'here: NOT_SENT 300 gateway AWAIT_DISPATCH'], ['FIAT:PEN', true, 'there: NOT_SENT 200 merchant APPROVE'],
    ], 'nobody has set the limits of the new account, so its first payout to a payee needs a second person');
    await w.ops.call('pause_tenant', ['the provider does not answer']);
    assert.deepEqual(await lists(), [
      ['FIAT:GHS', true, 'merchant: STOPPED 1000 operations PROPOSE', 'here: NOT_SENT 300 gateway AWAIT_DISPATCH'],
      ['FIAT:PEN', true, 'merchant: STOPPED 500 operations PROPOSE', 'there: NOT_SENT 200 merchant APPROVE'],
    ]);
    await Promise.all([w, soles].map((x) => assertBookIntegrity(x.book)));
  });

  test('what somebody can do now comes first, then the larger amount, then what is due sooner; a short answer says what it leaves out',
       async () => {
    const w = await merchantWorld({ payoutReview: { from: '1000', newBeneficiaryFrom: '1000' } });
    await prefund(w, '100000');
    const small = await payout(w, { amount: '1000', holdSeconds: 900 });
    const sooner = await payout(w, { amount: '1500', holdSeconds: 300 });
    const later = await payout(w, { amount: '1400', feeCap: '100', holdSeconds: 900 });
    const large = await payout(w, { amount: '999' });
    await dispatch(w, large.instruction_id);
    const cents = await payout(w, { amount: '1' });
    const { collectionId } = await collect(w, '5000', false);
    const made = {
      small: small.order_id, sooner: sooner.order_id, later: later.order_id, large: large.order_id, cents: cents.order_id, player: collectionId,
    };
    const order = [
      'sooner: NOT_SENT 1500 merchant APPROVE', 'later: NOT_SENT 1400+100 merchant APPROVE', 'small: NOT_SENT 1000 merchant APPROVE',
      'player: COLLECTION 5000 reconciliation AWAIT_RELEASE', 'large: UNKNOWN_RESULT 999 reconciliation AWAIT_RESULT',
      'cents: NOT_SENT 1 gateway AWAIT_DISPATCH',
    ];
    const all = await work(w);
    assert.deepEqual(named(all, made), order);
    const two = await work(w, { limit: 2 });
    assert.deepEqual([named(two, made), two.more], [order.slice(0, 2), 4]);
    assert.deepEqual(two.queues, all.queues, 'the totals are those of everything');
    assert.equal(two.adds_up, true);
    // A payment that a checker rejected or that the merchant cancelled waits for nobody.
    await w.api.call('cancel_order', [small.order_id]);
    assert.deepEqual(named(await work(w), made), order.filter((x) => !x.startsWith('small')));
    await assertBookIntegrity(w.book);
  });

  test('a stop says whether two people could lift it, and what is in the way; a contradiction that they have seen does not wait again',
       async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    await payout(w, { amount: '300', feeCap: '10' });
    const unexplained = async (amount: string) => {
      const obs = await observe(w, { assertion: 'EXECUTED', amount, providerExecutionId: uuid(), movementRef: `exec-${uid()}` });
      await w.recon.call('recognize_execution', [obs]);
    };
    const cases = async () => (await work(w)).items.filter((i) => i.queue !== 'NOT_SENT').map(short);
    await unexplained('100');
    assert.deepEqual(await cases(), ['STOPPED 1000 operations PROPOSE', 'CONFLICT 100 operations INVESTIGATE']);
    const stop = only(await work(w), 'STOPPED');
    assert.deepEqual([stop.subject_type, stop.facts.blocked_by, stop.facts.disputed, stop.facts.deficit], ['book', null, '100', '0']);
    assert.equal(only(await work(w), 'CONFLICT').source, 'CALLBACK');

    const proposal = await proposeUnfreeze(w);
    assert.deepEqual(await cases(), ['CONFLICT 100 operations INVESTIGATE', 'PROPOSAL - finance APPROVE', 'STOPPED 1000 finance AWAIT_APPROVAL']);
    await approveUnfreeze((await financeFor(w.tenant)).checkerB, proposal);
    assert.deepEqual(await cases(), [], 'two people have seen it, and the book moves again');

    // More than there is: nobody can lift this stop, and only what is new is shown.
    await unexplained('1100');
    assert.deepEqual(await cases(), ['CONFLICT 1100 operations INVESTIGATE', 'STOPPED 1000 operations INVESTIGATE']);
    assert.match(String(only(await work(w), 'STOPPED').facts.blocked_by), /has a deficit of 510/);
    await assertBookIntegrity(w.book);
  });

  test('a merchant that is paused stands first in each of its books; the proposal to go on and a silent channel stand beside them', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    await payout(w, { amount: '300' });
    await notificationChannel(w.tenant, 'the-merchant', ['tenant.paused']);
    await w.ops.call('pause_tenant', ['the provider does not answer']);
    await sleep(1_100);
    const paused = await queue(w, { delivery: 1 });
    assert.equal(paused.execution_state, 'PAUSED');
    assert.deepEqual(paused.books[0]!.items.map(short), ['STOPPED 1000 operations PROPOSE', 'NOT_SENT 300 gateway AWAIT_DISPATCH']);
    assert.equal(paused.books[0]!.items[0]!.facts.reason, 'the provider does not answer');
    assert.deepEqual(paused.beside_books.map(short), ['NOTIFICATION - operations REPAIR']);
    assert.deepEqual((await queue(w)).beside_books, [], 'the channel has a quarter of an hour, unless the caller says otherwise');
    await proposeResume(w);
    const proposed = await queue(w, { delivery: 1 });
    assert.deepEqual(proposed.beside_books.map(short).sort(), ['NOTIFICATION - operations REPAIR', 'PROPOSAL - finance APPROVE']);
    assert.deepEqual(proposed.books[0]!.items.map(short), ['STOPPED 1000 finance AWAIT_APPROVAL', 'NOT_SENT 300 gateway AWAIT_DISPATCH']);
    await assertBookIntegrity(w.book);
  });

  test('the statements wait where they do not go on: one that nobody compared, a missing period, an incomplete one, or none in time', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    assert.deepEqual((await work(w)).items, [], 'the first statement has two days');
    const step = async () => {
      const i = only(await work(w), 'STATEMENT');
      return [i.owner, i.next_action, i.facts.level, i.facts.complete_until, i.facts.next_from];
    };
    const at = (month: number) => `2026-0${month}-01T00:00:00Z`;
    const utc = (month: number) => `2026-0${month}-01T00:00:00.000Z`;
    const january = await exportStatement(w, [], { from: at(1), to: at(2) });
    assert.deepEqual(await step(), ['reconciliation', 'COMPARE_STATEMENT', 'CURRENT', null, utc(1)]);
    await compareStatement(w, january);
    assert.deepEqual(await step(), ['evidence', 'REQUEST_STATEMENT', 'STOPPED', utc(2), null], 'the next one is long overdue');
    // March came and February did not.
    const march = await exportStatement(w, [], { from: at(3), to: at(4) });
    assert.deepEqual(await step(), ['reconciliation', 'COMPARE_STATEMENT', 'STOPPED', utc(2), utc(3)]);
    await compareStatement(w, march);
    assert.deepEqual(await step(), ['evidence', 'REQUEST_STATEMENT', 'STOPPED', utc(2), utc(3)]);
    // February comes, and a page of it is missing. Once it is whole, March can go on from it.
    const half = await exportStatement(w, [], { from: at(2), to: at(3), pageCount: 2 });
    assert.equal((await compareStatement(w, half)).state, 'INCOMPLETE');
    assert.deepEqual(await step(), ['evidence', 'REQUEST_STATEMENT', 'STOPPED', utc(2), utc(2)]);
    assert.deepEqual(only(await work(w), 'STATEMENT').facts.gaps, ['PAGES']);
    const whole = await exportStatement(w, [], { from: at(2), to: at(3) });
    assert.deepEqual(await step(), ['reconciliation', 'COMPARE_STATEMENT', 'STOPPED', utc(2), utc(2)]);
    await compareStatement(w, whole);
    assert.deepEqual(await step(), ['reconciliation', 'COMPARE_STATEMENT', 'STOPPED', utc(3), utc(3)], 'nothing is missing before March now');
    await compareStatement(w, march);
    assert.deepEqual(await step(), ['evidence', 'REQUEST_STATEMENT', 'STOPPED', utc(4), null]);
    assert.equal(only(await work(w), 'STATEMENT').amount, '1000', 'nothing of it can leave');
    await assertBookIntegrity(w.book);
  });

  test('what was said and the books do not hold: the kernel is asked, it waits for another fact, or a person looks at it; also about '
     + 'an account that has no book yet', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const credit = `credit-${uid()}`;
    const release = await observe(w, { assertion: 'COLLECTION_RELEASE', amount: '70', relatedMovementRef: credit });
    const item = async (o: Parameters<typeof queue>[1] = {}) => only(await work(w, o), 'EVIDENCE');
    const step = async (o: Parameters<typeof queue>[1] = {}) => {
      const i = await item(o);
      assert.deepEqual([i.subject_id, i.amount, i.fee, i.source, i.waits_since], [release, '70', null, 'CALLBACK', i.evidence_at]);
      return [i.owner, i.next_action, i.facts.code, i.facts.attempts, i.escalated];
    };
    assert.deepEqual(await step(), ['reconciliation', 'RECOGNIZE', null, 0, false]);
    const { facts, waits_since, escalate_at } = await item({ result: 60 });
    assert.deepEqual(facts, { assertion: 'COLLECTION_RELEASE', asset_id: w.asset, movement_ref: null, related_movement_ref: credit,
      provider_execution_id: null, attempts: 0, tried_at: null, code: null, message: null });
    assert.equal(Date.parse(escalate_at) - Date.parse(waits_since), 60_000);
    await recognize(w, release);
    assert.deepEqual(await step(), ['reconciliation', 'AWAIT_CHANGE', 'VR412', 1, false]);
    assert.match(String((await item()).facts.message), /collection that is not recorded/);
    await sleep(1_100);
    assert.deepEqual(await step({ review: 1 }), ['operations', 'INVESTIGATE', 'VR412', 1, true], 'it has waited too long');
    // The credit comes with another amount: what contradicts the books needs a person at once.
    await recognize(w, await observe(w, { assertion: 'COLLECTION_CREDIT', amount: '71', movementRef: credit, payerRef: sha(uid()) }));
    await recognize(w, release);
    assert.deepEqual(await step(), ['operations', 'INVESTIGATE', 'VR422', 2, false]);
    const { queues, adds_up } = await work(w);
    assert.deepEqual([queues.EVIDENCE, adds_up], [{ items: 1, to_do: 1, escalated: 0, amount: '70', fee: '0' }, true], 'what it says is not money in the books');
    await assertBookIntegrity(w.book);
    await w.ops.call('close_observation', [release, 'the processor confirms another amount']);
    assert.deepEqual((await work(w)).items.map(short), ['COLLECTION 71 reconciliation AWAIT_RELEASE']);

    const prov = await provisioner();
    const perimeter = await prov.call<string>('prov_create_perimeter',
      [w.tenant, w.processorParty, `wallet-${uid()}`, w.asset, 'ENFORCEABLE_CLAIM', `funds-answer-${uid()}`]);
    const early = await observe(w, { assertion: 'PREFUND_RECEIPT', amount: '40', movementRef: `prefund-${uid()}`, perimeter });
    const beside = async () => (await queue(w)).beside_books.map((i) => [short(i), i.subject_id, i.facts.asset_id]);
    assert.deepEqual(await beside(), [['EVIDENCE 40 reconciliation RECOGNIZE', early, w.asset]]);
    await recognize(w, early);
    assert.deepEqual(await beside(), [['EVIDENCE 40 reconciliation AWAIT_CHANGE', early, w.asset]]);
    const book = await prov.call<string>('prov_create_servicing_book', [w.tenant, w.recordingEntity, perimeter]);
    assert.deepEqual(await beside(), []);
    await assertBookIntegrity(book);
    await recognize(w, early);
    await assertBookIntegrity(book);
  });

  test('is for operations, of its own merchant, and in one snapshot; what it is asked has to make sense', async () => {
    const [w, other] = await Promise.all([merchantWorld(), merchantWorld()]);
    await Promise.all([w, other].map((x) => prefund(x, '1000')));
    const p = await payout(other, { amount: '100' });
    assert.deepEqual((await work(w)).items, []);
    assert.equal(only(await work(other), 'NOT_SENT').subject_id, p.order_id);
    for (const k of [w.api, w.gateway, w.recon, w.evidence]) await rejectsWith(k.call('work_queue', []), '42501');
    for (const o of [{ result: 0 }, { review: 604_801 }, { delivery: 0 }, { limit: 0 }, { limit: 1_001 }]) await rejectsWith(queue(w, o), 'VR422');
    assert.equal(await scalar(`SELECT provolatile::text FROM pg_proc WHERE proname = 'work_queue'`), 's', 'one snapshot for all that it reads');
  });
});

describe('the work queue after a restore', () => {
  test('nobody decides a payment of before until the receipts are complete; then it can only be cancelled, and a receipt that the '
     + 'books lack waits for finance', async () => {
    const database = await copyDatabase('vr_queue');
    const db = adminFor(database);
    try {
      const w = await merchantWorld({ database });
      await prefund(w, '1000');
      const held = await payout(w, { amount: '100' });
      const sent = await payout(w, { amount: '200' });
      await dispatch(w, sent.instruction_id);
      const prov = await provisioner(database);
      const epoch = await scalar('SELECT current_epoch::text FROM vr.authority_epoch', [], db);
      const recovery = await prov.call<{ recovery_id: string }>('prov_begin_recovery', ['primary lost; restored from the last backup']);
      const lost = await w.recon.call<{ outcome: string; receipt_id: string }>('reconstruct_dispatch', {
        p_receipt_ref: `receipt-${uid()}`, p_perimeter_id: w.perimeter, p_order_id: uuid(), p_instruction_id: uuid(),
        p_provider_execution_id: uuid(), p_amount: '50', p_payload_digest: 'a'.repeat(64), p_authorization_epoch: epoch });
      assert.equal(lost.outcome, 'MISSING_IDENTITY');
      const shown = async () => named(await work(w),
        { merchant: w.tenant, book: w.book, held: held.order_id, lost: lost.receipt_id, sent: sent.order_id });
      assert.deepEqual(await shown(), [
        'merchant: STOPPED 800 provisioning COMPLETE_RECOVERY', 'book: STOPPED 800 operations INVESTIGATE', 'lost: RECOVERY 50 finance PROPOSE',
        'sent: UNKNOWN_RESULT 200 reconciliation AWAIT_RESULT', 'held: NOT_SENT 100 provisioning AWAIT_RECOVERY',
      ]);
      await assertBookIntegrity(w.book, db);
      await prov.call('prov_complete_recovery_inventory', [recovery.recovery_id, 1]);
      assert.deepEqual((await shown()).filter((x) => /^(merchant|held)/.test(x)),
        ['merchant: STOPPED 800 operations PROPOSE', 'held: NOT_SENT 100 merchant CANCEL']);
      const stop = (await work(w)).items.find((i) => i.subject_id === w.book)!;
      assert.match(String(stop.facts.blocked_by), /is missing from the ledger/);
      await assertBookIntegrity(w.book, db);
    } finally {
      await dropDatabase(database);
    }
  });
});
