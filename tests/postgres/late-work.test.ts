// What waits too long is told, whatever it waits for (0065), after the foundation's "Every item has an owner, amount/currency, source,
// evidence age, next safe action and escalation time" and "Queue backlog, unknown-value ageing, source coverage and overdue settlement
// matter as much as HTTP uptime". The work queue (0055) says who has to act, and only to whoever looks; a check on a timer tells it. The
// seconds are the caller's, so the tests wait for one second where the monitoring would wait for a day. After every test that checks a
// book the harness holds what is told against the queue (assertLate).

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, adminFor, anotherAccount, approveBatch, approveResume, assertBookIntegrity, balances, beneficiary, bound, collect, commitBatch,
  copyDatabase, dispatch, dropDatabase, executed, executedPayout, financeFor, merchantWorld, notificationChannel, observe, payout, prefund,
  proposeBatch, proposeResume, provisioner, readJson, recognize, rejectsWith, reportReturn, scalar, settle, settlementDestination,
  settlementFinance, sleep, stopsAtCommit, uid, uuid, waitsForLock, worldIn,
  type LateWork, type MerchantWorld, type WorkContract, type WorkItem, type WorkOverdue,
} from './harness.ts';

interface Told { as_of: string; books: (LateWork & { book_id: string })[]; beside_books: LateWork }

/** One round of the monitoring; the seconds and the limit are the kernel's unless a test names them. */
const announce = (w: MerchantWorld, o: { result?: number; review?: number; limit?: number } = {}, k: Kernel = w.recon) =>
  k.call<Told>('announce_late_work', {
    ...(o.result === undefined ? {} : { p_result_seconds: o.result }),
    ...(o.review === undefined ? {} : { p_review_seconds: o.review }),
    ...(o.limit === undefined ? {} : { p_limit: o.limit }),
  });
const news = async (w: MerchantWorld, o: Parameters<typeof announce>[1] = {}) => (await announce(w, o)).books.map((b) => b.announced);
/** The events of one type in the order of the outbox, in short: how many are new and late, what they come to, and who does what. */
const events = async (w: MerchantWorld, type = 'book.work_overdue') => (await admin.query<{ payload: WorkOverdue }>(
  'SELECT payload FROM vr.outbox WHERE tenant_id = $1 AND event_type = $2 ORDER BY outbox_id', [w.tenant, type])).rows.map((r) => r.payload);
const short = (e: WorkOverdue) => `${e.queue} ${e.new}/${e.late} ${e.amount ?? '-'}+${e.fee}: `
  + (e.steps ?? []).map((s) => `${s.new} ${s.owner} ${s.next_action}`).join(', ');
const said = async (w: MerchantWorld, type?: string) => (await events(w, type)).map(short);
/** What was written down about one thing, step by step. */
const steps = async (subject: string) => (await admin.query<{ x: string }>(
  `SELECT step || ' ' || owner || ' ' || next_action AS x FROM vr.late_work WHERE subject_id = $1 ORDER BY waits_since, step`, [subject])).rows.map((r) => r.x);
/** A second is over. */
const passed = () => sleep(1_100);

describe('what waits too long for somebody', { concurrency: 9 }, () => {
  test('is told once, with who has to act, what it comes to and since when; nothing happens to it', async () => {
    const w = await merchantWorld();
    await prefund(w, '10000');
    const pending = [await collect(w, '700', false), await collect(w, '50', false)];
    const back = await reportReturn(w, await executedPayout(w, '500'));
    const paid = await payout(w, { amount: '300', feeCap: '7' });
    await dispatch(w, paid.instruction_id);
    await executed(w, paid.provider_execution_id, '300');
    const asked = await observe(w, { assertion: 'COLLECTION_RELEASE', amount: '70', relatedMovementRef: `credit-${uid()}` });
    // What came to its end waits for nobody.
    await collect(w, '920');
    assert.deepEqual([await news(w), await events(w)], [[0], []], 'by default a person has a day, and evidence five minutes');
    await passed();
    const before = await balances(w.book);
    assert.deepEqual([await news(w, { result: 1 }), await said(w)], [[1], ['EVIDENCE 1/1 70+0: 1 reconciliation RECOGNIZE']], 'a program has less time');
    const first = await announce(w, { result: 1, review: 1 });
    const since = (id: string) => scalar<string>('SELECT vr.utc_text(min(waits_since)) FROM vr.late_work WHERE subject_id = $1', [id]);
    assert.deepEqual(first.books, [{ book_id: w.book, announced: 4, late: {
      COLLECTION: { count: 2, amount: '750', fee: '0', waiting_since: await since(pending[0]!.collectionId), left_for_the_next: 0 },
      EVIDENCE: { count: 1, amount: '70', fee: '0', waiting_since: await since(asked), left_for_the_next: 0 },
      FEE: { count: 1, amount: '0', fee: '7', waiting_since: await since(paid.order_id), left_for_the_next: 0 },
      RETURN: { count: 1, amount: '500', fee: '0', waiting_since: await since(back.reversal_id), left_for_the_next: 0 } } }]);
    assert.deepEqual(first.beside_books, { announced: 0, late: {} });
    assert.deepEqual((await said(w)).slice(1), ['COLLECTION 2/2 750+0: 2 operations INVESTIGATE', 'FEE 1/1 0+7: 1 operations INVESTIGATE',
      'RETURN 1/1 500+0: 1 operations INVESTIGATE']);
    assert.equal((await events(w))[1]!.waiting_since, await since(pending[0]!.collectionId), 'since the first of them');
    assert.deepEqual([await news(w, { result: 1, review: 1 }), (await events(w)).length], [[0], 4], 'once');
    assert.deepEqual(await balances(w.book), before);
    await assertBookIntegrity(w.book);
  });

  test('what has a deadline is told before it, when half of its time is over: a payment that nobody sent or approved, a batch, a proposal; '
     + 'or after the review time, if that is sooner', async () => {
    const w = await merchantWorld({ payoutReview: { from: '1000', newBeneficiaryFrom: '1000' } });
    await prefund(w, '10000');
    const ben = await beneficiary(w);
    const f = await settlementFinance(w); const d = await settlementDestination(w);
    // Twelve seconds each, so that a computer with other work is not late for the first look, and one hour.
    const [unsent, unapproved, proposed, approved] = await Promise.all([
      payout(w, { amount: '100', beneficiary: ben, holdSeconds: 12 }), payout(w, { amount: '1000', beneficiary: ben, holdSeconds: 12 }),
      proposeBatch(f.makerA, w.book, d.destination_id, ['50'], { ttlSeconds: 12 }),
      proposeBatch(f.makerA, w.book, d.destination_id, ['60'], { ttlSeconds: 12 })]);
    await approveBatch(f.checkerB, approved);
    const long = await payout(w, { amount: '7', beneficiary: ben, holdSeconds: 3_600 });
    assert.deepEqual(await news(w), [0]);
    await sleep(6_100);
    assert.deepEqual(await news(w), [4]);
    assert.deepEqual(await said(w), ['NOT_SENT 2/2 1100+0: 1 gateway AWAIT_DISPATCH, 1 merchant APPROVE', 'PROPOSAL 1/1 50+0: 1 finance APPROVE',
      'SETTLEMENT 1/1 60+0: 1 operations COMMIT']);
    assert.deepEqual(await Promise.all([unsent.order_id, unapproved.order_id, proposed.proposal_id, approved.proposal_id, long.order_id].map(steps)),
      [['1 gateway AWAIT_DISPATCH'], ['1 merchant APPROVE'], ['1 finance APPROVE'], ['1 operations COMMIT'], []]);
    assert.deepEqual(await news(w, { review: 1 }), [1], 'whoever reviews every second hears of the long hold too');
    // After the end nobody can approve the proposal any more; the hold is the business of 0045, and finance gives the batch up.
    await sleep(6_000);
    assert.deepEqual(await news(w), [1]);
    assert.deepEqual([await steps(approved.proposal_id), await steps(proposed.proposal_id), await steps(unsent.order_id)],
      [['1 operations COMMIT', '2 finance CANCEL'], ['1 finance APPROVE'], ['1 gateway AWAIT_DISPATCH']]);
    await assertBookIntegrity(w.book);
  });

  test('is told again when somebody else has to act, or something else is to be done, and not when time goes by', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const { makerA, checkerB } = await financeFor(w.tenant);
    await w.ops.call('pause_tenant', ['the provider does not answer']);
    assert.deepEqual(await news(w), [1], 'a stop is late from the first moment');
    await passed();
    assert.deepEqual(await news(w, { review: 1 }), [0]);
    const first = await proposeResume(w);
    assert.deepEqual(await news(w), [1]);
    await checkerB.call('reject_proposal', [first.proposal_id, first.payload_digest, 'not yet']);
    assert.deepEqual(await news(w), [1]);
    await approveResume(checkerB, await proposeResume(w));
    assert.deepEqual(await news(w), [0], 'it is over');
    await w.ops.call('pause_tenant', ['and again']);
    assert.deepEqual(await news(w), [1], 'this is another stop');
    assert.deepEqual(await steps(w.tenant),
      ['1 operations PROPOSE', '2 finance AWAIT_APPROVAL', '3 operations PROPOSE', '1 operations PROPOSE']);
    assert.deepEqual(new Set(await said(w)), new Set(['STOPPED 1/1 1000+0: 1 operations PROPOSE', 'STOPPED 1/1 1000+0: 1 finance AWAIT_APPROVAL']));

    // A return waited for the statement. Once it has come, two people decide.
    await approveResume(checkerB, await proposeResume(w));
    const p = await executedPayout(w, '500');
    const movementRef = `return-${uid()}`;
    const { reversal_id } = await reportReturn(w, p, { movementRef });
    await passed();
    assert.deepEqual(await news(w, { review: 1 }), [1]);
    await reportReturn(w, p, { movementRef, source: 'STATEMENT' });
    assert.deepEqual(await news(w, { review: 1 }), [1]);
    await makerA.call('propose_payment_reversal', [reversal_id, 'the bank returned the payment', 600]);
    assert.deepEqual(await news(w, { review: 1 }), [1]);
    assert.deepEqual(await steps(reversal_id), ['1 operations INVESTIGATE', '2 finance PROPOSE', '3 finance AWAIT_APPROVAL']);
    await assertBookIntegrity(w.book);
  });

  test('forty of one kind make one event, and a short check tells of the oldest and leaves the others to the next; other kinds do not '
     + 'wait for them', async () => {
    const w = await merchantWorld();
    const all: string[] = [];
    for (let i = 0; i < 40; i++) all.push((await collect(w, String(100 + i), false)).collectionId);
    await observe(w, { assertion: 'COLLECTION_RELEASE', amount: '70', relatedMovementRef: `credit-${uid()}` });
    await passed();
    const round = async () => {
      const { announced, late } = (await announce(w, { result: 1, review: 1, limit: 15 })).books[0]!;
      return [announced, late.COLLECTION!.count, late.COLLECTION!.left_for_the_next, late.EVIDENCE!.left_for_the_next];
    };
    assert.deepEqual([await round(), await round(), await round(), await round()], [[16, 40, 25, 0], [15, 40, 10, 0], [10, 40, 0, 0], [0, 40, 0, 0]]);
    assert.deepEqual((await events(w)).map((e) => [e.queue, e.new, e.late, e.amount]),
      [['COLLECTION', 15, 40, '4780'], ['EVIDENCE', 1, 1, '70'], ['COLLECTION', 15, 40, '4780'], ['COLLECTION', 10, 40, '4780']]);
    const told = (await admin.query<{ id: string }>(
      `SELECT subject_id AS id FROM vr.late_work WHERE tenant_id = $1 AND queue = 'COLLECTION' ORDER BY recorded_at`, [w.tenant]))
      .rows.map((r) => all.indexOf(r.id));
    const first = (from: number, to: number) => { const x = told.slice(from, to); return [x.length, Math.min(...x), Math.max(...x)]; };
    assert.deepEqual([first(0, 15), first(15, 30), first(30, 40)], [[15, 0, 14], [15, 15, 29], [10, 30, 39]], 'the oldest first');
    assert.equal(new Set(told).size, 40, 'each once');
    await assertBookIntegrity(w.book);
  });

  test('two checks at the same time tell of each thing once, and no payment waits for a check', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const ben = await beneficiary(w);
    for (let i = 0; i < 12; i++) await collect(w, '100', false);
    await sleep(2_100);
    const one = await stopsAtCommit('reconciliation', w.tenant);
    const other = await bound('reconciliation', w.tenant);
    const both = [announce(w, { review: 1 }, one.k)];
    await one.atCommit;
    // The first one has written everything down and is not over yet. The merchant goes on meanwhile.
    const pay = async () => {
      const p = await payout(w, { amount: '100', beneficiary: ben });
      await dispatch(w, p.instruction_id);
      await executed(w, p.provider_execution_id, '100');
      return 'the merchant goes on';
    };
    const paid = pay();
    paid.catch(() => undefined);
    const went = await Promise.race([paid, sleep(5_000).then(() => 'a payment waits for the check')]);
    if (went !== 'the merchant goes on') one.release();
    assert.equal(went, 'the merchant goes on');
    both.push(announce(w, { review: 2 }, other));
    await waitsForLock(other);
    one.release();
    const { ok, errors } = await settle(both);
    assert.deepEqual([errors.map((e) => e.code), ok.map((a) => a.books[0]!.announced)], [[], [12, 0]]);
    assert.deepEqual(await said(w), ['COLLECTION 12/12 1200+0: 12 operations INVESTIGATE']);
    // Every check writes in the order of the subjects, whatever its seconds are, so two never wait for each other in a circle.
    const written = (await admin.query<{ id: string }>(
      'SELECT subject_id AS id FROM vr.late_work WHERE tenant_id = $1 ORDER BY recorded_at, ctid', [w.tenant])).rows.map((r) => r.id);
    assert.ok(written.every((id, i) => i === 0 || written[i - 1]! < id), 'two checks may wait for each other in a circle');
    await assertBookIntegrity(w.book);
  });

  test('what the older checks tell is not told a second time: between them they tell of everything that is late', async () => {
    const w = await merchantWorld();
    await notificationChannel(w.tenant, 'silent', ['order.reserved']);
    await prefund(w, '10000');
    const f = await settlementFinance(w); const d = await settlementDestination(w);
    const batch = await proposeBatch(f.makerA, w.book, d.destination_id, ['60'], { dueAt: new Date(Date.now() + 1_000) });
    await approveBatch(f.checkerB, batch);
    await commitBatch(w.ops, batch.proposal_id, batch.payload_digest);
    const silent = await payout(w, { amount: '200' });
    await dispatch(w, silent.instruction_id, 'UNKNOWN');
    const hold = await payout(w, { amount: '400', holdSeconds: 1 });
    const pending = await collect(w, '700', false);
    await sleep(2_200);
    const late = { result: 1, review: 1 };
    assert.deepEqual(await news(w, late), [1], 'of the collection only');
    assert.deepEqual(await steps(pending.collectionId), ['1 operations INVESTIGATE']);
    const older = await w.recon.call<{ books: { announced: number }[]; channels: { announced: boolean }[] }>('check_overdue_work', [1, 1]);
    assert.deepEqual([older.books.map((b) => b.announced), older.channels.map((c) => c.announced)], [[3], [true]]);

    // Every item of the queue that is late stands in one of the tables, in the one that the contract says.
    const { queues } = readJson<WorkContract>('contracts/work-queue.json');
    const { books, beside_books } = await w.ops.call<{ books: { items: WorkItem[] }[]; beside_books: WorkItem[] }>('work_queue', [1, 1, 1]);
    const written = async (id: string) => (await admin.query<{ x: string }>(
      `SELECT 'announce_late_work' AS x FROM vr.late_work WHERE subject_id = $1 UNION ALL
       SELECT 'check_overdue_work' FROM vr.overdue_alert WHERE $1 IN (order_id, batch_id) UNION ALL
       SELECT 'check_overdue_work' FROM vr.channel_backlog_change WHERE channel_id = $1`, [id])).rows.map((r) => r.x);
    const shown = [...books[0]!.items, ...beside_books].filter((i) => i.escalated);
    assert.deepEqual(shown.map((i) => i.queue).sort(), ['COLLECTION', 'NOTIFICATION', 'NOT_SENT', 'SETTLEMENT', 'UNKNOWN_RESULT']);
    for (const i of shown) assert.deepEqual(await written(i.subject_id), [queues[i.queue]!.steps[i.next_action]!.told_by], `${i.queue} ${i.next_action}`);
    // A processor that contradicts itself about the payment is something else than its silence.
    await recognize(w, await observe(w,
      { assertion: 'EXECUTED', amount: '199', providerExecutionId: silent.provider_execution_id, movementRef: `exec-${uid()}` }));
    await announce(w, late);
    assert.deepEqual([await steps(silent.order_id), await steps(hold.order_id)], [['1 operations INVESTIGATE'], []]);
    await assertBookIntegrity(w.book);
  });

  test('what waits beside the accounts is told of the merchant: a proposal to let it go on, and evidence about an account without a book',
       async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    await w.ops.call('pause_tenant', ['the provider does not answer']);
    const { proposal_id } = await proposeResume(w);
    const prov = await provisioner();
    const perimeter = await prov.call<string>('prov_create_perimeter',
      [w.tenant, w.processorParty, `wallet-${uid()}`, w.asset, 'ENFORCEABLE_CLAIM', `funds-answer-${uid()}`]);
    const early = await observe(w, { assertion: 'PREFUND_RECEIPT', amount: '40', movementRef: `prefund-${uid()}`, perimeter });
    await passed();
    const { books, beside_books } = await announce(w, { result: 1, review: 1 });
    assert.deepEqual([books.map((b) => b.announced), beside_books.announced, Object.keys(beside_books.late)], [[1], 2, ['EVIDENCE', 'PROPOSAL']]);
    assert.deepEqual(await said(w, 'tenant.work_overdue'), ['EVIDENCE 1/1 40+0: 1 reconciliation RECOGNIZE', 'PROPOSAL 1/1 -+0: 1 finance APPROVE']);
    assert.deepEqual(await scalar(`SELECT array_agg(DISTINCT aggregate_id::text) FROM vr.outbox WHERE tenant_id = $1 AND event_type = 'tenant.work_overdue'`,
                                  [w.tenant]), [w.tenant]);
    assert.deepEqual((await announce(w, { result: 1, review: 1 })).beside_books.announced, 0);
    assert.deepEqual([await steps(proposal_id), await steps(early)], [['1 finance APPROVE'], ['1 reconciliation RECOGNIZE']]);
  });

  test('every account of a merchant is told of by itself, with its own money, also when the merchant stands still', async () => {
    const w = await merchantWorld();
    const soles = await anotherAccount(w, { asset: 'FIAT:PEN' });
    await Promise.all([prefund(w, '1000'), prefund(soles, '500')]);
    await collect(soles, '30', false);
    await recognize(w, await observe(w, { assertion: 'EXECUTED', amount: '100', providerExecutionId: uuid(), movementRef: `exec-${uid()}` }));
    await passed();
    await w.ops.call('pause_tenant', ['the provider does not answer']);
    const { books } = await announce(w, { review: 1 });
    assert.equal(books.reduce((n, b) => n + b.announced, 0), 5, 'the stop of the merchant is told for each of its accounts');
    const late = (book: string) => Object.entries(books.find((b) => b.book_id === book)!.late).map(([queue, x]) => `${queue} ${x.count} ${x.amount}`).sort();
    assert.deepEqual([late(w.book), late(soles.book)], [['CONFLICT 1 100', 'STOPPED 2 1000'], ['COLLECTION 1 30', 'STOPPED 1 500']]);
    assert.deepEqual((await said(w)).sort(), ['COLLECTION 1/1 30+0: 1 operations INVESTIGATE', 'CONFLICT 1/1 100+0: 1 operations INVESTIGATE',
      'STOPPED 1/1 500+0: 1 operations PROPOSE', 'STOPPED 2/2 1000+0: 2 operations PROPOSE'], 'both stops of an account hold the same money');
    assert.deepEqual(await news(w, { review: 1 }), [0, 0]);
    await Promise.all([w, soles].map((x) => assertBookIntegrity(x.book)));
  });

  test('is for the reconciliation, of its own merchant; what was told is not rewritten, and what it is asked has to make sense', async () => {
    const [w, other] = await Promise.all([merchantWorld(), merchantWorld()]);
    const theirs = await collect(other, '100', false);
    const ours = await collect(w, '200', false);
    await passed();
    for (const k of [w.api, w.ops, w.evidence, w.gateway]) await rejectsWith(announce(w, {}, k), '42501');
    for (const o of [{ result: 0 }, { result: 604_801 }, { review: 0 }, { review: 604_801 }]) {
      await rejectsWith(announce(w, o), 'VR422', /1-604800 seconds/);
    }
    for (const limit of [0, 1_001]) await rejectsWith(announce(w, { limit }), 'VR422', /1-1000/);
    for (const field of ['p_result_seconds', 'p_review_seconds', 'p_limit']) {
      await rejectsWith(w.recon.call('announce_late_work', { [field]: null }), 'VR422');
    }
    const { books } = await announce(w, { review: 1 });
    assert.equal(books.length, 1, 'the accounts of its own merchant');
    assert.deepEqual(books.map((b) => [b.book_id, b.announced, b.late.COLLECTION!.amount]), [[w.book, 1, '200']]);
    assert.deepEqual([await steps(ours.collectionId), await steps(theirs.collectionId)], [['1 operations INVESTIGATE'], []]);
    const read = async (k: Kernel) => (await k.pool.query('SELECT 1 FROM vr.late_work')).rowCount;
    assert.deepEqual([await read(w.recon), await read(w.ops), await read(other.recon)], [1, 1, 0]);
    await rejectsWith(admin.query('UPDATE vr.late_work SET step = step + 1 WHERE tenant_id = $1', [w.tenant]), 'VR500');
    await rejectsWith(admin.query('DELETE FROM vr.late_work WHERE tenant_id = $1', [w.tenant]), 'VR500');
  });
});

describe('what waits too long after a restore', () => {
  test('what the lost primary told since the backup is told once more, nothing leaves before the merchant goes on, and what waits for the '
     + 'recovery is told as well', async () => {
    const w = await merchantWorld();
    const { channel_id } = await notificationChannel(w.tenant, 'operations', ['book.work_overdue']);
    await prefund(w, '1000');
    await collect(w, '100', false);
    await payout(w, { amount: '300', holdSeconds: 5 });
    const over = Date.now() + 5_100; // by then the hold has come to its end
    await passed();
    const backup = await copyDatabase('vr_late');
    const db = adminFor(backup);
    try {
      assert.deepEqual(await news(w, { review: 1 }), [2]);
      const r = await worldIn(w, backup);
      const prov = await provisioner(backup);
      const recovery = await prov.call<{ recovery_id: string }>('prov_begin_recovery', ['primary lost; restored from the last backup']);
      await sleep(Math.max(1_100, over - Date.now()));
      // The hold waits for the recovery now, and is over: the lost primary may have sent the payment.
      const again = (await announce(r, { review: 1 })).books[0]!;
      const told = (await db.query<{ x: string }>(
        `SELECT queue || ' ' || owner || ' ' || next_action AS x FROM vr.late_work WHERE tenant_id = $1 ORDER BY 1`, [w.tenant])).rows.map((x) => x.x);
      assert.deepEqual([again.announced, told], [3, ['COLLECTION operations INVESTIGATE', 'NOT_SENT provisioning AWAIT_RECOVERY',
        'STOPPED provisioning COMPLETE_RECOVERY']]);
      const due = () => r.recon.call<unknown[]>('claim_notifications', [10, 60]);
      await rejectsWith(due(), 'VR423', /has not resumed since a recovery/);
      assert.equal(await scalar<number>('SELECT count(*)::integer FROM vr.notification_delivery WHERE channel_id = $1', [channel_id], db), 3);
      await prov.call('prov_complete_recovery_inventory', [recovery.recovery_id, 0]);
      const { checkerB } = await financeFor(w.tenant, backup);
      await approveResume(checkerB, await proposeResume(r));
      assert.equal((await due()).length, 3);
      await assertBookIntegrity(w.book, db);
    } finally {
      await dropDatabase(backup);
    }
  });
});
