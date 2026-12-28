// What became of every piece of evidence (0056), after the foundation's "Out-of-order observations are evidence, not last-write-wins
// status updates" and "no money inferred from job success". Whenever a test checks a book, what the kernel says became of the
// evidence is compared with the entries (assertEvidence), and what is open with the work queue (assertQueue).

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type pg from 'pg';
import type { Assertion, Observation } from '../../modules/execution/adapter.ts';
import { EvidenceWorker, type Taken } from '../../modules/execution/evidence.ts';
import type { Command, Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, anotherAccount, assertBookIntegrity, behindTheTriggers, bound, collect, collectionStatement, commitSettlement,
  compareStatement, contradictedPrefund, dispatch, exportStatement, financeFor, integrate, loginId, merchantWorld, nonZero, observe,
  openEvidence, payout, person, prefund, provisioner, readJson, recognize, rejectsWith, releaseEvidence, row, scalar, settle, sha,
  stopsAtCommit, uid, uuid, waitsForLock, type Accepted, type Correction, type MerchantWorld, type ObservationInput,
  type Recognized,
} from './harness.ts';

/** What the kernel keeps of it: how it stands, how often it was asked, and the last refusal. */
const kept = async (id: string, db: pg.Pool = admin): Promise<[state: string, attempts: number, code: string | null]> => {
  const x = await row<{ state: string; attempts: number; code: string | null }>(
    'SELECT state, attempts, code FROM vr.inbox WHERE observation_id = $1', [id], db);
  return [x.state, x.attempts, x.code];
};
/** An answer in short. */
const said = (a: Recognized): string => [a.outcome, a.refused?.code ?? a.result?.outcome].filter(Boolean).join(' ');
const ask = async (w: MerchantWorld, id: string, k?: Kernel): Promise<string> => said(await recognize(w, id, k));

interface Listed {
  observations: { observation_id: string; assertion: string; received_at: string; attempts: number; tried_at: string | null; code: string | null }[];
  more: boolean;
}
const listed = (w: MerchantWorld, o: { all?: boolean; after?: string; limit?: number } = {}, k = w.recon): Promise<Listed> =>
  k.call<Listed>('open_observations', [w.perimeter, o.all ?? false, o.after ?? null, o.limit ?? 100]);
const close = (w: MerchantWorld, id: string, reason = 'the processor took it back', k = w.ops) =>
  k.call<{ observation_id: string; closed_at: string; replayed: boolean }>('close_observation', [id, reason]);

const accountOf = (w: MerchantWorld): Promise<string> =>
  scalar<string>('SELECT processor_account_ref FROM vr.funding_perimeter WHERE perimeter_id = $1', [w.perimeter]);
/** A program that takes evidence. It knows nothing of the ones before it. */
const worker = async (w: MerchantWorld): Promise<EvidenceWorker> =>
  new EvidenceWorker(w.evidence, w.recon, { perimeter_id: w.perimeter, account_ref: await accountOf(w) });
const reported = async (w: MerchantWorld, o: Partial<Observation> & { assertion: Assertion }): Promise<Observation> => ({
  source: 'CALLBACK', message_id: `m-${uid()}`, account_ref: await accountOf(w), asset_id: w.asset, amount: null, movement_ref: null,
  provider_execution_id: null, related_movement_ref: null, payer_ref: null, raw_hash: sha(uid()), authenticity: 'VERIFIED', ...o,
}) as Observation;
const outcomes = (taken: Taken[]): string[] => taken.map((t) => `${t.assertion} ${t.outcome}`);

/** A payment that was sent and of which nobody knows what became of it, through an integration with these answers. */
async function sent(answers: Record<string, string> = {}): Promise<{ w: MerchantWorld; p: Accepted; says: (o: Partial<ObservationInput>) => Promise<string> }> {
  const w = await merchantWorld();
  await integrate(await provisioner(), w.processorParty, w.asset, { answers });
  await prefund(w, '1000');
  const p = await payout(w, { amount: '100' });
  await dispatch(w, p.instruction_id, 'UNKNOWN');
  const says = (o: Partial<ObservationInput>) => observe(w, {
    assertion: 'EXECUTED', source: 'STATUS_QUERY', providerExecutionId: p.provider_execution_id,
    ...(o.assertion === 'NO_EXECUTION' ? {} : { amount: '100', movementRef: `exec-${uid()}` }), ...o });
  return { w, p, says };
}
/** A line of a statement that shows money which came in. */
const credited = (movement_ref: string, amount: string) =>
  ({ movement_ref, event_type: 'PREFUND_RECEIPT', direction: 'CREDIT' as const, amount });
const stopped = (w: MerchantWorld): Promise<string> => scalar<string>('SELECT restriction_state FROM vr.book WHERE book_id = $1', [w.book]);

describe('what became of the evidence', { concurrency: 6 }, () => {
  test('it is open until a command has acted on it; one that never committed, and a message that comes again, change nothing', async () => {
    const w = await merchantWorld();
    const message = { messageId: `msg-${uid()}`, assertion: 'PREFUND_RECEIPT', amount: '500', movementRef: `prefund-${uid()}` };
    const id = await observe(w, message);
    assert.equal(await observe(w, message), id);
    assert.deepEqual([await kept(id), await openEvidence(w)], [['OPEN', 0, null], ['PREFUND_RECEIPT never tried']]);

    // The program and its session end before the command is committed.
    const lost = await stopsAtCommit('reconciliation', w.tenant);
    const never = settle([lost.k.call('recognize_prefund', [id])]);
    await lost.atCommit;
    await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1', [lost.k.login]);
    lost.release();
    assert.equal((await never).errors.length, 1);
    assert.deepEqual([await kept(id), await nonZero(w.book)], [['OPEN', 0, null], {}]);

    await w.recon.call('recognize_prefund', [id]);
    assert.deepEqual([await kept(id), await openEvidence(w)], [['DONE', 1, null], []]);
    assert.equal((await recognize(w, id)).result!.replayed, true);
    assert.deepEqual(await kept(id), ['DONE', 1, null], 'a repetition is no news');

    const unproved = await observe(w, { ...message, messageId: `msg-${uid()}`, authenticity: 'UNVERIFIED' });
    await rejectsWith(recognize(w, unproved), 'VR412', /unverified evidence/);
    assert.equal(await scalar('SELECT count(*)::int FROM vr.inbox WHERE observation_id = $1', [unproved]), 0);
    await assertBookIntegrity(w.book);
  });

  test('one command takes evidence of every kind to the command for what it says, and answers what that one answers', async () => {
    const w = await merchantWorld();
    const acted = new Set<string>();
    const acts = async (command: Command, id: string, o: ObservationInput) => {
      const observation = await observe(w, o);
      const a = await recognize(w, observation);
      assert.deepEqual([a.observation_id, a.assertion, a.outcome, a.refused], [observation, o.assertion, 'ACTED', undefined]);
      const direct = await w.recon.call<Record<string, unknown>>(command, [observation]);
      assert.ok(direct[id], `${command} answers with ${id}`);
      assert.deepEqual([a.result![id], direct.replayed], [direct[id], true], command);
      assert.deepEqual(await kept(observation), ['DONE', 1, null]);
      acted.add(o.assertion);
    };
    await acts('recognize_prefund', 'journal_id', { assertion: 'PREFUND_RECEIPT', amount: '1000', movementRef: `prefund-${uid()}` });
    const credit = `collection-${uid()}`;
    await acts('recognize_collection', 'collection_id', { assertion: 'COLLECTION_CREDIT', amount: '700', movementRef: credit, payerRef: sha(uid()) });
    await acts('recognize_collection_fee', 'journal_id',
      { assertion: 'COLLECTION_FEE', amount: '5', relatedMovementRef: credit, movementRef: `fee-${uid()}` });
    await acts('release_collection', 'journal_id', { assertion: 'COLLECTION_RELEASE', amount: '700', relatedMovementRef: credit });
    const [paid, failed] = [await payout(w, { amount: '100', feeCap: '10' }), await payout(w, { amount: '200' })];
    for (const p of [paid, failed]) await dispatch(w, p.instruction_id);
    const [ofPaid, ofFailed] = [paid, failed].map((p) => ({ providerExecutionId: p.provider_execution_id }));
    const debit = `exec-${uid()}`;
    await acts('recognize_execution', 'journal_id', { assertion: 'EXECUTED', amount: '100', movementRef: debit, ...ofPaid });
    await acts('recognize_fee', 'order_id', { assertion: 'FEE', amount: '3', movementRef: `fee-${uid()}`, ...ofPaid });
    await acts('recognize_no_execution', 'journal_id', { assertion: 'NO_EXECUTION', source: 'STATUS_QUERY', ...ofFailed });
    await acts('register_bank_receipt', 'receipt_id', { assertion: 'BANK_CREDIT', source: 'BANK', amount: '50', movementRef: `bank-${uid()}` });
    await acts('report_payment_reversal', 'reversal_id',
      { assertion: 'EXECUTION_REVERSAL', amount: '100', relatedMovementRef: debit, movementRef: `return-${uid()}`, ...ofPaid });
    const { obligation_id } = await commitSettlement(w, '200');
    await acts('report_settlement_reversal', 'reversal_id',
      { assertion: 'SETTLEMENT_REVERSAL', amount: '200', relatedMovementRef: obligation_id, movementRef: `return-${uid()}` });
    const { evidence } = readJson<{ evidence: { assertions: object } }>('contracts/integration.json');
    assert.deepEqual([...acted].sort(), Object.keys(evidence.assertions).sort(), 'every kind that there is');
    await assertBookIntegrity(w.book);
  });

  // D63: until 0056 only the memory of a program knew what had come too early. The processor had been told that its message was
  // received, and no statement shows a release.
  test('a program that ends loses nothing: another one goes on with what came too early and with what was never asked about', async () => {
    const w = await merchantWorld();
    const [player, credit] = [sha(uid()), `credit-${uid()}`];
    const first = await worker(w);
    assert.deepEqual(outcomes(await first.take([await reported(w, { assertion: 'COLLECTION_RELEASE', amount: '700', related_movement_ref: credit })])),
      ['COLLECTION_RELEASE WAITS']);
    // It ends between two commands: the credit is recorded, and nobody has asked about it.
    await observe(w, { assertion: 'COLLECTION_CREDIT', amount: '700', movementRef: credit, payerRef: player });
    assert.deepEqual(await openEvidence(w), ['COLLECTION_RELEASE VR412', 'COLLECTION_CREDIT never tried']);

    const next = await worker(w);
    assert.deepEqual(outcomes(await next.retry({ all: true })), ['COLLECTION_RELEASE WAITS', 'COLLECTION_CREDIT ACTED']);
    assert.deepEqual(await nonZero(w.book), { P110: 700n, M210: 700n }, 'the money of the player is pending');
    assert.deepEqual(outcomes(await next.retry({ all: true })), ['COLLECTION_RELEASE ACTED']);
    assert.deepEqual([await openEvidence(w), await next.retry({ all: true })], [[], []]);
    assert.deepEqual(await nonZero(w.book), { P100: 700n, M200: 700n });
    await assertBookIntegrity(w.book);
  });

  // D64: until 0056 a report that waited because it was not final was asked about again after the end, and stopped the account.
  describe('a report that was never final', () => {
    for (const answer of ['NO', 'UNKNOWN']) {
      test(`says nothing against what ended the payment after it: a rejection before the statement's debit (${answer})`, async () => {
        const { w, p, says } = await sent({ REJECTION_IS_FINAL: answer });
        const interim = await says({ assertion: 'NO_EXECUTION' });
        assert.equal(await ask(w, interim), 'WAITS VR412');
        assert.equal(await ask(w, await says({ source: 'STATEMENT' })), 'ACTED EXECUTED');
        const a = await recognize(w, interim);
        assert.deepEqual([said(a), a.result!.order_id, await stopped(w)], ['ACTED OVERTAKEN', p.order_id, 'OPEN']);
        assert.deepEqual([await kept(interim), await openEvidence(w)], [['DONE', 2, null], []]);
        assert.deepEqual(await nonZero(w.book), { P100: 900n, M200: 900n });
        assert.equal(await scalar('SELECT count(*)::int FROM vr.financial_incident WHERE book_id = $1', [w.book]), 0);
        await assertBookIntegrity(w.book);

        // What is said after the end contradicts it, final or not.
        assert.equal(await ask(w, await says({ assertion: 'NO_EXECUTION' })), 'ACTED CONTRADICTS_EXECUTION');
        assert.equal(await stopped(w), 'FROZEN');
        await assertBookIntegrity(w.book);
      });

      test(`says nothing against what ended the payment after it: an execution before a final rejection (${answer})`, async () => {
        const { w, p, says } = await sent({ EXECUTION_IS_FINAL: answer });
        const interim = await says({ source: 'CALLBACK' });
        assert.equal(await ask(w, interim), 'WAITS VR412');
        assert.equal(await ask(w, await says({ assertion: 'NO_EXECUTION' })), 'ACTED NOT_EXECUTED');
        const a = await recognize(w, interim);
        assert.deepEqual([said(a), a.result!.order_id, await stopped(w)], ['ACTED OVERTAKEN', p.order_id, 'OPEN']);
        assert.deepEqual(await nonZero(w.book), { P100: 1000n, M200: 1000n }, 'a debit that nobody saw is not in the books');
        // The merchant is still told to wait: only a statement says that no money left.
        const { may_pay_again } = await w.api.call<{ may_pay_again: boolean }>('payment_status', [p.order_id]);
        assert.equal(may_pay_again, false);
        await assertBookIntegrity(w.book);

        assert.equal(await ask(w, await says({ source: 'CALLBACK' })), 'ACTED CONTRADICTS_NO_EXECUTION');
        assert.deepEqual([await stopped(w), (await nonZero(w.book)).X900], ['FROZEN', 100n]);
        await assertBookIntegrity(w.book);
      });
    }

    test('names its own debit, and the statement shows the payment under another one: that is not a second debit', async () => {
      const { w, says } = await sent({ EXECUTION_IS_FINAL: 'NO' });
      const interim = await says({ source: 'CALLBACK' });
      assert.equal(await ask(w, interim), 'WAITS VR412');
      assert.equal(await ask(w, await says({ source: 'STATEMENT' })), 'ACTED EXECUTED');
      assert.equal(await ask(w, interim), 'ACTED OVERTAKEN');
      assert.deepEqual([await stopped(w), await nonZero(w.book)], ['OPEN', { P100: 900n, M200: 900n }]);
      // If the statement shows that debit too, money has left twice.
      assert.equal(await ask(w, await says({ source: 'STATEMENT' })), 'ACTED EXTRA_DEBIT');
      assert.equal(await stopped(w), 'FROZEN');
      await assertBookIntegrity(w.book);
    });
  });

  test('a report that is known to be final, and what a statement shows, stop the account also if they came before the end', async () => {
    const rejected = await sent();
    const final = await rejected.says({ assertion: 'NO_EXECUTION' });
    assert.equal(await ask(rejected.w, await rejected.says({ source: 'STATEMENT' })), 'ACTED EXECUTED');
    assert.equal(await ask(rejected.w, final), 'ACTED CONTRADICTS_EXECUTION');

    const executed = await sent();
    const debit = await executed.says({ source: 'CALLBACK' });
    assert.equal(await ask(executed.w, await executed.says({ assertion: 'NO_EXECUTION' })), 'ACTED NOT_EXECUTED');
    assert.equal(await ask(executed.w, debit), 'ACTED CONTRADICTS_NO_EXECUTION');

    // Whatever is known of the integration, a statement shows money that moved.
    const shown = await sent({ EXECUTION_IS_FINAL: 'NO' });
    const line = await shown.says({ source: 'STATEMENT' });
    assert.equal(await ask(shown.w, await shown.says({ assertion: 'NO_EXECUTION' })), 'ACTED NOT_EXECUTED');
    assert.equal(await ask(shown.w, line), 'ACTED CONTRADICTS_NO_EXECUTION');
    for (const { w } of [rejected, executed, shown]) {
      assert.equal(await stopped(w), 'FROZEN');
      await assertBookIntegrity(w.book);
    }
  });

  test('a refusal is an answer and is kept: what may still change waits, and what contradicts the books needs a person', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const refuses = async (outcome: string, code: string, message: RegExp, o: ObservationInput, account = w): Promise<string> => {
      const id = await observe(account, o);
      const before = await kept(id);
      const a = await recognize(account, id);
      assert.deepEqual([a.outcome, a.refused?.code, a.result], [outcome, code, undefined], o.assertion);
      assert.match(a.refused!.message, message);
      assert.deepEqual([before, await kept(id)], [['OPEN', 0, null], ['OPEN', 1, code]]);
      assert.equal(await scalar('SELECT message FROM vr.inbox WHERE observation_id = $1', [id]), a.refused!.message);
      return id;
    };
    const credit = `credit-${uid()}`;
    const early = await refuses('WAITS', 'VR412', /collection that is not recorded/,
      { assertion: 'COLLECTION_RELEASE', amount: '70', relatedMovementRef: credit });
    const c = await collect(w, '300');
    const wrong = await refuses('REFUSED', 'VR409', /recorded with different facts/,
      { assertion: 'PREFUND_RECEIPT', amount: '301', movementRef: c.movementRef });
    await refuses('REFUSED', 'VR422', /only in full/, { assertion: 'COLLECTION_RELEASE', amount: '299', relatedMovementRef: c.movementRef });

    // An account that has no book yet, and one whose processor does not say that its references are unique.
    const prov = await provisioner();
    const perimeter = await prov.call<string>('prov_create_perimeter',
      [w.tenant, w.processorParty, `wallet-${uid()}`, w.asset, 'ENFORCEABLE_CLAIM', `funds-answer-${uid()}`]);
    const bare = { ...w, perimeter };
    const first = await refuses('WAITS', 'VR403', /no servicing book/, { assertion: 'PREFUND_RECEIPT', amount: '40', movementRef: `prefund-${uid()}` }, bare);
    const book = await prov.call<string>('prov_create_servicing_book', [w.tenant, w.recordingEntity, perimeter]);
    assert.equal(await ask(bare, first), 'ACTED');
    assert.deepEqual(await nonZero(book), { P100: 40n, M200: 40n });
    const doubted = await merchantWorld();
    await integrate(prov, doubted.processorParty, doubted.asset, { answers: { REFERENCE_IS_UNIQUE: 'UNKNOWN' } });
    const unnamed = await refuses('WAITS', 'VR412', /reference/, { assertion: 'PREFUND_RECEIPT', amount: '50', movementRef: `prefund-${uid()}` }, doubted);
    await integrate(prov, doubted.processorParty, doubted.asset);
    assert.equal(await ask(doubted, unnamed), 'ACTED');

    // Asked again, the count and the time go on, and the first refusal gives way to what is true now.
    const tried = () => scalar<string>('SELECT tried_at::text FROM vr.inbox WHERE observation_id = $1', [early]);
    const before = await tried();
    assert.equal(await ask(w, early), 'WAITS VR412');
    assert.ok(await tried() > before);
    assert.deepEqual(await kept(early), ['OPEN', 2, 'VR412']);
    assert.equal(await ask(w, wrong), 'REFUSED VR409');
    await ask(w, await observe(w, { assertion: 'COLLECTION_CREDIT', amount: '71', movementRef: credit, payerRef: sha(uid()) }));
    assert.equal(await ask(w, early), 'REFUSED VR422');
    assert.deepEqual(await kept(early), ['OPEN', 3, 'VR422']);
    await assertBookIntegrity(w.book);
    await assertBookIntegrity(book);
  });

  test('a command that fails says nothing about the evidence, and a stranger is told nothing of it', async () => {
    const w = await merchantWorld();
    const id = await observe(w, { assertion: 'PREFUND_RECEIPT', amount: '10', movementRef: `prefund-${uid()}` });
    // The command waits for the book, until its patience is over or the server cancels it.
    const hasty = await bound('reconciliation', w.tenant);
    await admin.query(`ALTER ROLE ${hasty.login} SET lock_timeout = '50ms'`);
    const holder = await admin.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM vr.book WHERE book_id = $1 FOR UPDATE', [w.book]);
      await rejectsWith(recognize(w, id, hasty), '55P03');
      const cancelled = settle([recognize(w, id)]);
      await waitsForLock(w.recon);
      await admin.query(`SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE usename = $1 AND wait_event_type = 'Lock'`, [w.recon.login]);
      assert.deepEqual((await cancelled).errors.map((e) => e.code), ['57014']);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    const other = await merchantWorld();
    for (const [k, code] of [[other.recon, 'VR403'], [w.evidence, '42501'], [w.ops, '42501'], [w.api, '42501']] as const) {
      await rejectsWith(recognize(w, id, k), code);
      await rejectsWith(listed(w, {}, k), code);
    }
    await rejectsWith(recognize(w, uuid()), 'VR403');
    for (const k of [w.recon, w.evidence, w.api, (await financeFor(w.tenant)).makerA]) {
      await rejectsWith(close(w, id, 'not this one', k), '42501');
    }
    assert.deepEqual(await kept(id), ['OPEN', 0, null]);
  });

  test('the list has what is open about one account, in the order in which it came, page by page; what was refused is due again after '
     + 'as much time as had passed, at most five minutes', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const early = () => releaseEvidence(w, `credit-${uid()}`, '5');
    const never = await early();
    /** Evidence that came so many seconds ago and was refused so many seconds ago. */
    const now = await scalar<string>('SELECT clock_timestamp()::text');
    const refused = async (came: number, tried: number): Promise<string> => {
      const id = await early();
      assert.equal(await ask(w, id), 'WAITS VR412');
      await behindTheTriggers(`UPDATE vr.inbox SET received_at = $4::timestamptz - $2 * interval '1 second',
                                      tried_at = $4::timestamptz - $3 * interval '1 second' WHERE observation_id = $1`, [id, came, tried, now]);
      return id;
    };
    // Tried after 40 seconds, so again 40 seconds later; tried after days, so again after five minutes.
    const [soon, due] = [await refused(100, 60), await refused(100, 61)];
    const [later, notYet] = [await refused(200, 90), await refused(300_000, 280)];
    const longDue = await refused(300_000, 320);
    const elsewhere = await anotherAccount(w);
    await observe(elsewhere, { assertion: 'PREFUND_RECEIPT', amount: '5', movementRef: `prefund-${uid()}` });

    const ids = (l: Listed) => l.observations.map((x) => x.observation_id);
    const all = await listed(w, { all: true });
    assert.deepEqual([ids(all), all.more], [[...[notYet, longDue].sort(), later, ...[soon, due].sort(), never], false], 'two came at the same moment');
    const dueNow = ids(await listed(w));
    assert.deepEqual([later, notYet].map((id) => dueNow.includes(id)), [false, false], 'not due yet');
    assert.deepEqual(dueNow, ids(all).filter((id) => id !== later && id !== notYet));
    const { tried_at, received_at, ...first } = all.observations.at(-1)!;
    assert.deepEqual([first, tried_at], [{ observation_id: never, assertion: 'COLLECTION_RELEASE', attempts: 0, code: null }, null]);
    assert.match(received_at, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
    assert.deepEqual([all.observations[2]!.attempts, all.observations[2]!.code], [1, 'VR412']);

    // Page by page, also between two of the same moment, and if what a page ended with is not open any more.
    const pages: string[] = [];
    for (let after: string | undefined, more = true; more;) {
      const page: Listed = await listed(w, { all: true, after, limit: 2 });
      assert.equal(page.observations.length, 2);
      pages.push(...ids(page));
      after = pages.at(-1)!;
      more = page.more;
      if (pages.length === 2) await close(w, after);
    }
    assert.deepEqual(pages, ids(all));
    assert.deepEqual(await listed(w, { all: true, after: never }), { observations: [], more: false });

    for (const limit of [0, 1_001]) await rejectsWith(listed(w, { limit }), 'VR422');
    await rejectsWith(w.recon.call('open_observations', [w.perimeter, null]), 'VR422');
    await rejectsWith(listed(elsewhere, { after: never }), 'VR403');
    await rejectsWith(listed({ ...w, perimeter: uuid() }), 'VR403');
  });

  test('a person ends evidence that the kernel refused, once and with a reason: nothing recognises it any more, and the books stay as they are',
    async () => {
      const w = await merchantWorld();
      const c = await contradictedPrefund(w, '1000', '900');
      const never = await releaseEvidence(w, `credit-${uid()}`, '5');
      const early = await releaseEvidence(w, `credit-${uid()}`, '6');
      assert.deepEqual([await ask(w, c.statement), await ask(w, early)], ['REFUSED VR409', 'WAITS VR412']);
      const unproved = await observe(w, { assertion: 'PREFUND_RECEIPT', amount: '7', movementRef: `prefund-${uid()}`, authenticity: 'UNVERIFIED' });
      const other = await merchantWorld();

      await rejectsWith(close(w, c.callback), 'VR412', /the books hold this evidence/);
      await rejectsWith(close(w, never), 'VR412', /it is recognised first/);
      await rejectsWith(close(w, unproved), 'VR403');
      await rejectsWith(close(w, uuid()), 'VR403');
      await rejectsWith(close(w, early, undefined, other.ops), 'VR403');
      for (const reason of ['no', 'x'.repeat(501), null as unknown as string]) await rejectsWith(close(w, early, reason), 'VR422');

      const books = await nonZero(w.book);
      const because = 'the processor confirms that the statement was wrong';
      const closed = await close(w, c.statement, because);
      assert.deepEqual([closed.observation_id, closed.replayed, await close(w, c.statement, because)],
        [c.statement, false, { ...closed, replayed: true }]);
      await rejectsWith(close(w, c.statement, 'another reason'), 'VR409');
      const colleague = await bound('operations', w.tenant, await person('ops'));
      await rejectsWith(close(w, c.statement, because, colleague), 'VR409');
      assert.deepEqual(await row(
        `SELECT x.state, x.code, x.closed_reason, l.login_id::text AS login, x.closed_by_person_id = l.person_id AS person
           FROM vr.inbox x JOIN vr.login_binding l ON l.login_name = x.closed_by_login WHERE x.observation_id = $1`, [c.statement]),
        { state: 'CLOSED', code: 'VR409', closed_reason: because, login: await loginId(w.ops), person: true });

      const again = await recognize(w, c.statement);
      assert.deepEqual([said(again), await kept(c.statement)], ['CLOSED VR412', ['CLOSED', 1, 'VR409']]);
      await rejectsWith(w.recon.call('recognize_prefund', [c.statement]), 'VR412', /operations closed this evidence/);
      assert.deepEqual([await openEvidence(w), await nonZero(w.book)], [['COLLECTION_RELEASE never tried', 'COLLECTION_RELEASE VR412'], books]);
      await assertBookIntegrity(w.book);

      // Closed too early: the same fact in another message is evidence of its own.
      const credit = `credit-${uid()}`;
      const release = await releaseEvidence(w, credit, '700');
      await ask(w, release);
      await close(w, release);
      await ask(w, await observe(w, { assertion: 'COLLECTION_CREDIT', amount: '700', movementRef: credit, payerRef: sha(uid()) }));
      assert.equal(await ask(w, release), 'CLOSED VR412');
      assert.equal((await nonZero(w.book)).M210, 700n);
      assert.equal(await ask(w, await releaseEvidence(w, credit, '700')), 'ACTED');
      assert.equal((await nonZero(w.book)).M210, undefined);
      await assertBookIntegrity(w.book);
    });

  test('closing what was said against a payment does not allow it to be paid again: only the statements do', async () => {
    const { w, p, says } = await sent({ EXECUTION_IS_FINAL: 'NO' });
    const interim = await says({ source: 'CALLBACK' });
    assert.equal(await ask(w, interim), 'WAITS VR412');
    await close(w, interim, 'the processor does not know this debit');
    assert.equal(await ask(w, await says({ assertion: 'NO_EXECUTION' })), 'ACTED NOT_EXECUTED');
    const again = async () => (await w.api.call<{ may_pay_again: boolean }>('payment_status', [p.order_id])).may_pay_again;
    assert.equal(await again(), false);
    // The statement in which the debit would be, and the first one that begins after it.
    const s = await exportStatement(w, [credited(
      await scalar<string>('SELECT movement_ref FROM vr.external_movement WHERE perimeter_id = $1', [w.perimeter]), '1000')]);
    await compareStatement(w, s);
    assert.equal(await again(), false);
    await compareStatement(w, await exportStatement(w, [], { from: s.to, opening: s.closing }));
    assert.equal(await again(), true);
    await assertBookIntegrity(w.book);
  });

  test('the same evidence at the same time is acted on once, and whoever closes it meanwhile waits for the answer', async () => {
    const w = await merchantWorld();
    const id = await observe(w, { assertion: 'PREFUND_RECEIPT', amount: '10', movementRef: `prefund-${uid()}` });
    const first = await stopsAtCommit('reconciliation', w.tenant);
    try {
      const [one, two] = [recognize(w, id, first.k), first.atCommit.then(() => recognize(w, id))];
      await waitsForLock(w.recon);
      first.release();
      assert.deepEqual([(await one).result!.replayed, (await two).result!.replayed], [false, true]);
    } finally {
      first.release();
    }
    assert.deepEqual([await kept(id), await nonZero(w.book)], [['DONE', 1, null], { P100: 10n, M200: 10n }]);

    const early = await releaseEvidence(w, `credit-${uid()}`, '5');
    await ask(w, early);
    const second = await stopsAtCommit('reconciliation', w.tenant);
    try {
      const [asked, closed] = [recognize(w, early, second.k), second.atCommit.then(() => close(w, early))];
      await waitsForLock(w.ops);
      second.release();
      assert.deepEqual([said(await asked), (await closed).replayed, await kept(early)], ['WAITS VR412', false, ['CLOSED', 2, 'VR412']]);
    } finally {
      second.release();
    }
    // The credit has come, so the kernel acts on the release while somebody wants to close it.
    const credit = `credit-${uid()}`;
    const release = await releaseEvidence(w, credit, '70');
    await ask(w, release);
    await ask(w, await observe(w, { assertion: 'COLLECTION_CREDIT', amount: '70', movementRef: credit, payerRef: sha(uid()) }));
    const acting = await stopsAtCommit('reconciliation', w.tenant);
    try {
      const [asked, closed] = [recognize(w, release, acting.k), acting.atCommit.then(() => rejectsWith(close(w, release), 'VR412'))];
      await waitsForLock(w.ops);
      acting.release();
      await closed;
      assert.deepEqual([said(await asked), await kept(release)], ['ACTED', ['DONE', 2, null]]);
    } finally {
      acting.release();
    }
    const late = await releaseEvidence(w, `credit-${uid()}`, '5');
    await ask(w, late);
    const third = await stopsAtCommit('operations', w.tenant, await person('ops'));
    try {
      const [closed, asked] = [close(w, late, 'nobody knows it', third.k), third.atCommit.then(() => recognize(w, late))];
      await waitsForLock(w.recon);
      third.release();
      assert.deepEqual([(await closed).replayed, said(await asked), await kept(late)], [false, 'CLOSED VR412', ['CLOSED', 1, 'VR412']]);
    } finally {
      third.release();
    }
    await assertBookIntegrity(w.book);
  });

  test('two people correct the books from evidence while the kernel is asked about it: neither waits for the other for good, and asked '
     + 'again it agrees with the books', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    const c = await collect(w, '1000');
    // The processor credited and released more than it had said at first.
    const [credit, release] = [await collectionStatement(w, c, '1100'), await releaseEvidence(w, c.movementRef, '1100')];
    assert.deepEqual([await ask(w, credit), await ask(w, release)], ['REFUSED VR409', 'REFUSED VR422']);
    // Neither of them would repeat a command that a deadlock ended.
    const once = { maxAttempts: 1 };
    const [maker, checker, recon] = [await bound('finance', w.tenant, f.personA, once), await bound('finance', w.tenant, f.personB, once),
                                     await bound('reconciliation', w.tenant, null, once)];
    /** Finance is the first in the line for the book, and whoever asks about the release comes second. */
    const meanwhile = async (k: Kernel, command: Command, params: unknown[]): Promise<[Correction, string]> => {
      const holder = await admin.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM vr.book WHERE book_id = $1 FOR UPDATE', [w.book]);
        const both = settle<unknown>([k.call(command, params), waitsForLock(k).then(() => recognize(w, release, recon))]);
        await waitsForLock(recon);
        await holder.query('ROLLBACK');
        const { ok, errors } = await both;
        assert.deepEqual(errors.map((e) => e.code), [], command);
        return [ok[0] as Correction, said(ok[1] as Recognized)];
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
    };
    const [p, asBefore] = await meanwhile(maker, 'propose_collection_correction', [c.collectionId, credit, release, 'the statement shows more', 600]);
    assert.deepEqual([asBefore, await openEvidence(w)], ['REFUSED VR422', ['COLLECTION_CREDIT VR409', 'COLLECTION_RELEASE VR422']]);
    const [, corrected] = await meanwhile(checker, 'approve_collection_correction', [p.proposal_id, p.payload_digest]);
    assert.equal(corrected, 'ACTED');
    assert.deepEqual([await openEvidence(w), await ask(w, credit), await openEvidence(w)], [['COLLECTION_CREDIT VR409'], 'ACTED', []]);
    // What had been acted on before the correction is not opened again, although the books say something else now.
    assert.equal(await ask(w, c.credit), 'REFUSED VR409');
    assert.deepEqual([await kept(c.credit), await openEvidence(w)], [['DONE', 1, null], []]);
    assert.deepEqual(await nonZero(w.book), { P100: 1100n, M200: 1100n });
    await assertBookIntegrity(w.book);
  });

  test('a statement is not compared before the kernel was asked about evidence of its lines that the books do not have', async () => {
    const w = await merchantWorld();
    const [shown, other] = [`prefund-${uid()}`, `prefund-${uid()}`];
    const evidence = await observe(w, { source: 'STATEMENT', assertion: 'PREFUND_RECEIPT', amount: '10', movementRef: shown });
    const same = await observe(w, { assertion: 'PREFUND_RECEIPT', amount: '10', movementRef: shown });
    const s = await exportStatement(w, [credited(shown, '10')]);
    const before = () => rejectsWith(compareStatement(w, s), 'VR412', new RegExp(`evidence of ${shown}, which this statement shows, is open`));
    await before();
    assert.deepEqual([await stopped(w), await scalar('SELECT count(*)::int FROM vr.statement_comparison WHERE statement_id = $1', [s.statement_id])],
      ['OPEN', 0]);
    // A command that refuses in its own name keeps no answer; it has none to keep if it acts.
    await ask(w, evidence);
    // Evidence of nothing that this statement shows does not hold it up, and neither does what another message has brought already:
    // the second one came before the books had it, so it is open, and nobody has asked about it.
    const elsewhere = await observe(w, { assertion: 'PREFUND_RECEIPT', amount: '20', movementRef: other });
    assert.deepEqual((await listed(w)).observations.map((o) => [o.observation_id, o.tried_at]), [[same, null], [elsewhere, null]]);
    assert.deepEqual((({ state, breaks }) => [state, breaks])(await compareStatement(w, s)), ['MATCHED', 0]);
    await ask(w, same);
    await assertBookIntegrity(w.book);

    // What was refused is known: the comparison finds the contradiction and stops the account.
    const next = await exportStatement(w, [credited(other, '21')], { from: s.to, opening: s.closing });
    const wrong = await observe(w, { source: 'STATEMENT', assertion: 'PREFUND_RECEIPT', amount: '21', movementRef: other });
    await rejectsWith(compareStatement(w, next), 'VR412', /recognize_observation comes before the comparison/);
    await ask(w, elsewhere);
    await rejectsWith(w.recon.call('recognize_prefund', [wrong]), 'VR409');
    await rejectsWith(compareStatement(w, next), 'VR412', /no answer to it is kept/);
    assert.equal(await ask(w, wrong), 'REFUSED VR409');
    assert.deepEqual((({ state, breaks }) => [state, breaks])(await compareStatement(w, next)), ['BREAKS', 1]);
    assert.equal(await stopped(w), 'FROZEN');
    await assertBookIntegrity(w.book);
  });
});
