// Many facts in one command (0058), after the foundation's "durable inbox insert and dedupe commit before acknowledging receipt". A
// statement repeats what the callbacks have said, so nearly all of its lines are done when they are recorded. Whether the kernel
// would have answered the same to each of them is asked here one by one.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  admin, anotherAccount, assertBookIntegrity, collect, collectionFee, correctedPrefund, dispatch, executedPayout, fee, financeFor, integrate,
  merchantWorld, notExecuted, observe, payout, payoutFee, prefund, proposeReturn, provisioner, recognize, recordGroup, rejectsWith, row,
  saidAgain, scalar, sha, uid, uuid, type Fact, type MerchantWorld, type Recorded,
} from './harness.ts';

/** The same fact in another message, but for what is changed. */
const again = (f: Fact, change: Partial<Fact> = {}): Fact => ({ ...f, message_id: `line-${uid()}`, raw_hash: sha(uid()), ...change });
/** Everything that a command could have changed. */
const books = (w: MerchantWorld): Promise<Record<string, string>> => row(
  `SELECT (SELECT count(*)::text FROM vr.journal WHERE book_id = $1) AS journals,
          (SELECT count(*)::text FROM vr.external_movement WHERE perimeter_id = $2) AS movements,
          (SELECT count(*)::text FROM vr.financial_incident WHERE book_id = $1) AS incidents,
          (SELECT restriction_state FROM vr.book WHERE book_id = $1) AS state`,
  [w.book, w.perimeter]);
/** A merchant with one of each: a prefund, a collection with its fee, a payout with its fee and one without. */
async function busy(): Promise<MerchantWorld> {
  const w = await merchantWorld();
  await prefund(w, '1000');
  await collectionFee(w, await collect(w, '200'), '5');
  await payoutFee(w, { amount: '100', feeCap: '10', fee: '7' });
  await executedPayout(w, '50');
  return w;
}

describe('evidence in groups', { concurrency: 4 }, () => {
  test('what the books hold word for word is done when it is recorded, and the kernel would have said the same; whatever differs in one thing '
     + 'is open', async () => {
    const w = await busy();
    const known = (await saidAgain(w)).filter((f) => f.assertion !== 'COLLECTION_RELEASE');
    assert.deepEqual([...new Set(known.map((f) => f.assertion))].toSorted(),
      ['COLLECTION_CREDIT', 'COLLECTION_FEE', 'EXECUTED', 'FEE', 'PREFUND_RECEIPT']);
    const before = await books(w);
    const recorded = await recordGroup(w, known.map((f) => again(f)));
    assert.deepEqual(new Set(recorded.map((r) => `${r.state} ${r.replayed}`)), new Set(['DONE false']));
    for (const r of recorded) {
      assert.deepEqual(await row('SELECT attempts, tried_at, code FROM vr.inbox WHERE observation_id = $1', [r.observation_id]),
        { attempts: 0, tried_at: null, code: null });
      const { outcome, result } = await recognize(w, r.observation_id);
      assert.deepEqual([outcome, result?.replayed], ['ACTED', true]);
    }
    assert.deepEqual(await books(w), before);

    const changes: Partial<Fact>[] = [{ amount: '3' }, { movement_ref: `other-${uid()}` }, { payer_ref: 'somebody else' }, { payer_ref: null },
      { related_movement_ref: `other-${uid()}` }, { related_movement_ref: null }, { provider_execution_id: uuid() }, { provider_execution_id: null }];
    let tried = 0;
    for (const f of known) {
      for (const change of changes) {
        const [name, value] = Object.entries(change)[0] as [keyof Fact, string | null];
        if (f[name] === value) continue;
        // What an assertion does not allow is refused as malformed, in a group as alone.
        const r = await recordGroup(w, [again(f, change)]).catch((err: { code?: string }) => assert.equal(err.code, 'VR422'));
        if (!r) continue;
        tried++;
        assert.equal(r[0]!.state, 'OPEN', `${f.assertion} with another ${name}`);
      }
    }
    assert.ok(tried >= 12, `only ${tried} lines that differ`);
    assert.deepEqual(await books(w), before, 'recording changes no book');
  });

  test('releases, rejections, returned payments, receipts at the bank, fees of zero and what nobody has proved are never done by '
     + 'themselves', async () => {
    const w = await busy();
    const f = await financeFor(w.tenant);
    const returned = await proposeReturn(w, f.makerA, await executedPayout(w, '40'));
    await f.checkerB.call('approve_payment_reversal', [returned.proposal_id, returned.payload_digest]);
    const rejected = await payout(w, { amount: '20' });
    await dispatch(w, rejected.instruction_id);
    await notExecuted(w, rejected.provider_execution_id);
    const free = await executedPayout(w, '30');
    await fee(w, free.provider_execution_id, '0');
    await w.recon.call('register_bank_receipt',
      [await observe(w, { source: 'BANK', assertion: 'BANK_CREDIT', amount: '25', movementRef: `bank-${uid()}` })]);
    const all = await saidAgain(w);
    const kinds = ['BANK_CREDIT', 'COLLECTION_RELEASE', 'EXECUTION_REVERSAL', 'NO_EXECUTION'];
    const others = all.filter((x) => kinds.includes(x.assertion!) || x.amount === '0');
    assert.deepEqual(others.map((x) => `${x.assertion} ${x.amount ?? ''}`.trim()).toSorted(),
      ['BANK_CREDIT 25', 'COLLECTION_RELEASE 200', 'EXECUTION_REVERSAL 40', 'FEE 0', 'NO_EXECUTION']);
    const before = await books(w);
    for (const [i, r] of (await recordGroup(w, others.map((x) => again(x)))).entries()) {
      assert.deepEqual([r.state, r.replayed], ['OPEN', false], `${others[i]!.assertion} is asked about, whatever the books say`);
      assert.equal((await recognize(w, r.observation_id)).outcome, 'ACTED');
    }
    assert.deepEqual(await books(w), before, 'and nothing was new');
    const credit = all.find((x) => x.assertion === 'PREFUND_RECEIPT')!;
    assert.deepEqual((await recordGroup(w, [again(credit, { authenticity: 'UNVERIFIED' })])).map((r) => r.state), [null]);
    const alone = await w.evidence.call<Recorded>('record_observation',
      { ...Object.fromEntries(Object.entries(again(credit)).map(([name, value]) => [`p_${name}`, value])), p_perimeter_id: w.perimeter });
    assert.deepEqual([alone.state, alone.replayed], ['DONE', false], 'one at a time is told the same');
  });

  test('a group is recorded whole or not at all, and a refusal names the place', async () => {
    const [w, other] = await Promise.all([busy(), merchantWorld()]);
    const [f] = await saidAgain(w);
    const count = (): Promise<string> => scalar<string>('SELECT count(*)::text FROM vr.observation WHERE perimeter_id = $1', [w.perimeter]);
    const before = await count();
    const good = (): Fact => again(f!);
    const taken = good();
    await recordGroup(w, [taken]);
    const place = (nr: number, what = ''): RegExp => new RegExp(`^record_observations: VR4(09|22) observation ${nr} of the group: ${what}`);
    const refused: [string, unknown[], string, RegExp][] = [
      ['an amount', [good(), good(), again(f!, { amount: 'ten' })], 'VR422', place(3)],
      ['a message that said something else', [good(), { ...taken, amount: '3' }], 'VR409',
        place(2, 'message id was redelivered with different content')],
      ['an execution that is no ID', [again(f!, { provider_execution_id: 'x' }), good()], 'VR422', place(1)],
      ['a field that nobody knows', [good(), { ...good(), fee: '1' }], 'VR422',
        place(2, 'it is not an object of strings with the fields of record_observation')],
      ['an amount as a number', [{ ...good(), amount: 10 }], 'VR422', place(1, 'it is not an object of strings')],
      ['an asset that nobody knows', [good(), good(), good(), again(f!, { asset_id: 'FIAT:XXX' })], 'VR422', place(4)],
      ['no message', [good(), again(f!, { message_id: null })], 'VR422', place(2)],
      ['no object', [good(), 'line'], 'VR422', place(2, 'it is not an object')],
      ['nothing', [], 'VR422', /one group has 1-1000 observations/],
      ['too many', Array.from({ length: 1001 }, good), 'VR422', /one group has 1-1000 observations/],
    ];
    for (const [name, facts, code, message] of refused) await assert.doesNotReject(rejectsWith(recordGroup(w, facts), code, message), name);
    await rejectsWith(w.evidence.call('record_observations', [w.perimeter, '{}']), 'VR422', /one group has/);
    await rejectsWith(w.evidence.call('record_observations', [w.perimeter, null]), 'VR422', /one group has/);
    await rejectsWith(recordGroup({ ...w, perimeter: other.perimeter }, [good()]), 'VR403', /VR403 funding perimeter is not in the caller's scope/);
    await rejectsWith(recordGroup(w, [good()], w.recon), '42501');
    assert.equal(Number(await count()), Number(before) + 1, 'a refused group left something behind');
  });

  test('the answers come in the order of the group, and two programs with the same group in another order record it once', async () => {
    const w = await busy();
    const second = await anotherAccount(w);
    const known = await saidAgain(w);
    for (let round = 0; round < 8; round++) {
      const facts = Array.from({ length: 60 }, (_, i) => again(known[i % known.length]!));
      // Without the client, which would begin again after a deadlock and hide it.
      const alone = async (g: Fact[]): Promise<Recorded[]> => (await w.evidence.pool.query<{ r: { observations: Recorded[] } }>(
        'SELECT vr_api.record_observations($1, $2) AS r', [w.perimeter, JSON.stringify(g)])).rows[0]!.r.observations;
      const [one, two] = await Promise.all([alone(facts), alone(facts.toReversed())]);
      assert.deepEqual(two.toReversed().map((r) => r.observation_id), one.map((r) => r.observation_id));
      assert.equal(one.filter((r) => r.replayed).length + two.filter((r) => r.replayed).length, facts.length, 'each was recorded once');
      const { rows } = await admin.query<{ observation_id: string; message_id: string }>(
        'SELECT observation_id, message_id FROM vr.observation WHERE observation_id = ANY ($1)', [one.map((r) => r.observation_id)]);
      const named = new Map(rows.map((r) => [r.observation_id, r.message_id]));
      assert.deepEqual(one.map((r) => named.get(r.observation_id)), facts.map((f) => f.message_id));
    }
    // The books of another account of the same merchant say nothing about this one.
    const credit = known.find((f) => f.assertion === 'PREFUND_RECEIPT')!;
    assert.deepEqual((await recordGroup(second, [again(credit)])).map((r) => r.state), ['OPEN']);
  });

  test('the facts of a group came in the order in which they were given, whatever their messages are called', async () => {
    // The order of the message IDs is the other one each time.
    for (const [first, rejection, debit, outcome, state] of [['rejection', 'z', 'a', 'OVERTAKEN', 'OPEN'],
                                                              ['debit', 'a', 'z', 'CONTRADICTS_EXECUTION', 'FROZEN']] as const) {
      const w = await merchantWorld();
      await integrate(await provisioner(), w.processorParty, w.asset, { answers: { REJECTION_IS_FINAL: 'NO' } });
      await prefund(w, '1000');
      const p = await payout(w, { amount: '100' });
      await dispatch(w, p.instruction_id, 'UNKNOWN');
      const says = (assertion: string, message: string, o: Partial<Fact> = {}): Fact => ({
        source: 'STATUS_QUERY', message_id: `${message}-${uid()}`, assertion, asset_id: w.asset, amount: null, movement_ref: null,
        provider_execution_id: p.provider_execution_id, related_movement_ref: null, payer_ref: null, raw_hash: sha(uid()),
        authenticity: 'VERIFIED', ...o });
      const facts = [says('NO_EXECUTION', rejection), says('EXECUTED', debit, { amount: '100', movement_ref: `exec-${uid()}` })];
      const recorded = await recordGroup(w, first === 'debit' ? facts.toReversed() : facts);
      const [rejected, executed] = first === 'debit' ? recorded.toReversed() : recorded;
      assert.equal((await recognize(w, executed!.observation_id)).result!.outcome, 'EXECUTED');
      const { result } = await recognize(w, rejected!.observation_id);
      assert.deepEqual([result!.outcome, (await books(w)).state], [outcome, state], `the ${first} came first`);
      await assertBookIntegrity(w.book);
    }
  });

  test('after a correction the books say something else: what repeats the old amount is open, and what says the new one is done', async () => {
    const w = await merchantWorld();
    await correctedPrefund(w, '500', '400');
    const [f] = await saidAgain(w);
    assert.equal(f!.amount, '500');
    const [old, now] = await recordGroup(w, [again(f!), again(f!, { amount: '400' })]);
    assert.deepEqual([old!.state, now!.state], ['OPEN', 'DONE']);
    assert.equal((await recognize(w, old!.observation_id)).outcome, 'REFUSED');
    assert.equal((await recognize(w, now!.observation_id)).outcome, 'ACTED');
  });
});
