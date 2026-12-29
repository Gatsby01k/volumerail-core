// What a gateway has to ask of players (0072): the list that dispatch_work is for payments. After every story of this repository it is held
// against the commands, request by request (assertRequestWork). Here are the stories of the list itself: what is in it and when, in which
// order, and what it says of an account into which no player may be asked to pay.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, adminFor, anotherAccount, askPlayer, assertBookIntegrity, assertRequestWork, behindTheTriggers, compareStatement, copyDatabase, dropDatabase,
  executed, exportStatement, financeFor, GATE, integrate, merchantWorld, provisioner, rejectsWith, resume, scalar, uid, uuid,
  type Asked, type IntentTold, type MerchantWorld, type OpenQuestions, type RequestWork,
} from './harness.ts';

/** What the gateway of a merchant is told. After how long a request without a report counts as left behind is the kernel's unless a test
 *  names it. */
const work = (w: MerchantWorld, o: { left?: number; leave?: Asked[]; limit?: number; after?: Asked } = {}, k: Kernel = w.gateway) =>
  k.call<RequestWork>('collection_work', {
    p_perimeter_id: w.perimeter,
    ...(o.leave === undefined ? {} : { p_leave: o.leave.map((x) => x.intent_id) }),
    ...(o.left === undefined ? {} : { p_left_after_seconds: o.left }),
    ...(o.limit === undefined ? {} : { p_limit: o.limit }),
    ...(o.after === undefined ? {} : { p_again_after: o.after.intent_id }),
  });
/** The steps in the order of the answer, with the requests under the names that a test gives them. */
const steps = (a: RequestWork, made: Record<string, Asked>): string[] => a.requests.map((r) =>
  `${r.next_action} ${Object.keys(made).find((name) => made[name]!.intent_id === r.intent_id) ?? 'another'}`);

const send = (w: MerchantWorld, x: Asked) => w.gateway.call<{ exchange: number }>('dispatch_collection', [x.intent_id, `send-${uid()}`]);
const reported = (w: MerchantWorld, x: Asked, outcome: 'ACKNOWLEDGED' | 'UNKNOWN') =>
  w.gateway.call('record_collection_outcome', [x.intent_id, outcome]);
const doubted = async (w: MerchantWorld, x: Asked) => { await send(w, x); await reported(w, x, 'UNKNOWN'); };
/** The time of a request was over so long ago. */
const over = (x: Asked, seconds = 1, db = admin) => behindTheTriggers(`UPDATE vr.collection_intent
  SET created_at = created_at - interval '1 hour', open_until = clock_timestamp() - make_interval(secs => $2) WHERE intent_id = $1`,
  [x.intent_id, seconds], db);
/** Since then the processor takes the same request once. */
const handedOut = (x: Asked) => scalar<string>('SELECT vr.utc_text(sent_at) FROM vr.collection_intent WHERE intent_id = $1', [x.intent_id]);
const seconds = (from: string, until: string | null) => (Date.parse(until!) - Date.parse(from)) / 1000;
const known = async (w: MerchantWorld, answers: Record<string, string>, o: { resendSeconds?: number; integration?: string } = {}) =>
  integrate(await provisioner(), w.processorParty, w.asset, { answers, ...o });
const DAY = 86_400;

describe('what a gateway has to ask of players', { concurrency: 8 }, () => {
  test('a request is named with the command that takes it, from the moment it was made until the processor has it', async () => {
    const w = await merchantWorld();
    const none = { book_id: w.book, closed_by: [], more: [], requests: [] };
    assert.deepEqual({ ...(await work(w)), as_of: undefined }, { ...none, as_of: undefined });
    const x = await askPlayer(w, { seconds: 600 });
    const { as_of, ...said } = await work(w);
    assert.ok(Math.abs(Date.parse(as_of) - Date.now()) < 60_000);
    assert.deepEqual(said, { ...none, requests: [{
      intent_id: x.intent_id, provider_execution_id: x.provider_execution_id, next_action: 'SEND', until: x.open_until }] });

    await send(w, x);
    assert.deepEqual((await work(w)).requests, [], 'the gateway that took it has it in its hands');
    const [taken] = (await work(w, { left: 0 })).requests;
    assert.deepEqual([taken!.next_action, taken!.until], ['REPORT', null]);
    await reported(w, x, 'UNKNOWN');
    const [doubt] = (await work(w)).requests;
    assert.deepEqual([doubt!.next_action, doubt!.until], ['SEND_AGAIN', x.open_until], 'nobody asks a player after the time of the request');
    assert.equal((await send(w, x)).exchange, 2);
    assert.deepEqual(steps(await work(w), { x }), ['SEND_AGAIN x'], 'nobody has said yet what became of the second one');
    await reported(w, x, 'ACKNOWLEDGED');
    assert.deepEqual((await work(w, { left: 0 })).requests, []);
    await assertBookIntegrity(w.book);
  });

  test('what ends first comes first, each step has a limit of its own, and what a gateway has in its hands is left out', async () => {
    const w = await merchantWorld();
    const [third, first, second, late, later] = [await askPlayer(w), await askPlayer(w, { seconds: 300 }), await askPlayer(w, { seconds: 600 }),
                                                 await askPlayer(w), await askPlayer(w)];
    const [doubt, another] = [await askPlayer(w), await askPlayer(w, { seconds: 60 })];
    for (const x of [doubt, another]) await doubted(w, x);
    await over(late, 1);
    await over(later, 2);
    const made = { third, first, second, late, later, doubt, another };
    assert.deepEqual(steps(await work(w), made), ['EXPIRE later', 'EXPIRE late', 'SEND first', 'SEND second', 'SEND third',
                                                  'SEND_AGAIN doubt', 'SEND_AGAIN another']);
    const answers = async (o: Parameters<typeof work>[1]) => { const a = await work(w, o); return [steps(a, made), a.more]; };
    assert.deepEqual(await answers({ limit: 2 }), [
      ['EXPIRE later', 'EXPIRE late', 'SEND first', 'SEND second', 'SEND_AGAIN doubt', 'SEND_AGAIN another'], ['SEND']]);
    assert.deepEqual(await answers({ limit: 1 }), [['EXPIRE later', 'SEND first', 'SEND_AGAIN doubt'], ['EXPIRE', 'SEND', 'SEND_AGAIN']]);
    assert.deepEqual(await answers({ limit: 1, leave: [first, doubt, later, late] }), [['SEND second', 'SEND_AGAIN another'], ['SEND']]);
    assert.deepEqual(await answers({ leave: Object.values(made) }), [[], []]);
    // The processor may have a request that stays in doubt. A gateway that has asked about it goes on behind it.
    const others = { limit: 1, leave: [first, second, third, late] };
    assert.deepEqual(await answers({ ...others, after: doubt }), [['EXPIRE later', 'SEND_AGAIN another'], []]);
    assert.deepEqual(await answers({ ...others, after: another }), [['EXPIRE later'], []]);
    for (const x of [later, late]) await w.gateway.call('expire_collection', [x.intent_id]);
    assert.deepEqual(await answers({ leave: [doubt, another] }), [['SEND first', 'SEND second', 'SEND third'], []]);
    await assertBookIntegrity(w.book);
  });

  test('while no player may be asked the answer says why, each reason as the command says it; time still ends what was not sent, and what '
     + 'became of a request is still asked for', async () => {
    const revoke = async (w: MerchantWorld, party: string, role: string) =>
      (await provisioner()).call('prov_revoke_party_role', [party, role, w.asset, 'the agreement ended']);
    const says = (reason: string) => new RegExp(GATE[reason]!.source.replace('^', '^dispatch_collection: VR423 '));
    const close: Record<string, [RegExp, (w: MerchantWorld) => Promise<unknown>]> = {
      PAUSED: [says('PAUSED'), (w) => w.ops.call('pause_tenant', ['the merchant reports a stolen key'])],
      STOPPED: [says('STOPPED'), (w) => executed(w, uuid(), '1')],
      MERCHANT_ROLE: [says('MERCHANT_ROLE'), (w) => revoke(w, w.merchantParty, 'MERCHANT')],
      FUND_HOLDER_ROLE: [says('FUND_HOLDER_ROLE'), (w) => revoke(w, w.processorParty, 'FUND_HOLDER')],
      INTEGRATION: [/is not known to guarantee REFERENCE_IS_UNIQUE/, (w) => known(w, { REFERENCE_IS_UNIQUE: 'NO' })],
    };
    const all = ['EXPIRE late', 'REPORT taken', 'SEND asked', 'SEND_AGAIN doubt'];
    const closed = await Promise.all(Object.entries(close).map(async ([reason, [refusal, closes]]) => {
      const w = await merchantWorld();
      const made = { asked: await askPlayer(w), late: await askPlayer(w), taken: await askPlayer(w), doubt: await askPlayer(w) };
      await over(made.late);
      await send(w, made.taken);
      await doubted(w, made.doubt);
      assert.deepEqual(steps(await work(w, { left: 0 }), made), all);
      await closes(w);
      return { w, made, reason, refusal, answer: await work(w, { left: 0 }) };
    }));
    assert.deepEqual(closed.map(({ answer, made }) => [answer.closed_by, steps(answer, made)]),
                     closed.map(({ reason }) => [[reason], ['EXPIRE late', 'REPORT taken']]));
    await Promise.all(closed.map(async ({ w, made, reason, refusal }) => {
      for (const x of [made.asked, made.doubt]) await rejectsWith(send(w, x), 'VR423', refusal);
      await w.gateway.call('expire_collection', [made.late.intent_id]);
      await reported(w, made.taken, 'ACKNOWLEDGED');
      assert.deepEqual((await work(w, { left: 0 })).requests, []);
      await assertRequestWork(w.book);
      if (reason !== 'PAUSED') return;
      await resume(w);
      assert.deepEqual(steps(await work(w), made), all.slice(2));
    }));
  });

  test('what stops only money from going out does not stop a request for money: a late statement, or a fee that is not known to be bounded',
    async () => {
      const w = await merchantWorld();
      const x = await askPlayer(w);
      await compareStatement(w, await exportStatement(w, [], { to: new Date(Date.now() - 5 * DAY * 1000).toISOString() }));
      await known(w, { FEE_IS_BOUNDED: 'UNKNOWN' });
      const out = await w.gateway.call<{ closed_by: string[] }>('dispatch_work', [w.perimeter]);
      assert.deepEqual(out.closed_by, ['INTEGRATION', 'STATEMENTS']);
      const a = await work(w);
      assert.deepEqual([a.closed_by, steps(a, { x })], [[], ['SEND x']]);
      assert.equal((await send(w, x)).exchange, 1);
      await assertBookIntegrity(w.book);
    });

  test('a request in doubt goes out again only while the processor takes the same request once, and to the processor it was written for; after '
     + 'that evidence decides', async () => {
    const w = await merchantWorld();
    const [x, unsent, late] = [await askPlayer(w, { seconds: DAY }), await askPlayer(w), await askPlayer(w)];
    for (const y of [x, late]) await doubted(w, y);
    await over(late);
    assert.deepEqual(steps(await work(w), { x, unsent, late }), ['SEND unsent', 'SEND_AGAIN x'], 'nobody is asked after the time of the request');
    for (const answer of ['NO', 'UNKNOWN']) {
      await known(w, { SAME_REQUEST_ONCE: answer });
      assert.deepEqual(steps(await work(w), { x, unsent }), ['SEND unsent'], 'what was never sent leaves for the first time');
      await assertRequestWork(w.book);
    }
    await known(w, {}, { resendSeconds: 3600 });
    const again = (await work(w)).requests.find((r) => r.intent_id === x.intent_id)!;
    assert.deepEqual([again.next_action, seconds(await handedOut(x), again.until)], ['SEND_AGAIN', 3600]);
    for (const [table, column] of [['collection_send', 'authorized_at'], ['collection_intent', 'sent_at']]) {
      await behindTheTriggers(`UPDATE vr.${table} SET ${column} = ${column} - interval '1 hour' WHERE intent_id = $1`, [x.intent_id]);
    }
    assert.deepEqual(steps(await work(w), { x, unsent }), ['SEND unsent']);
    await known(w, {}, { integration: 'another-processor/v1/test-pack' });
    const other = await work(w);
    assert.deepEqual([other.closed_by, other.requests], [[], []], 'the account is open, and these two were written for another processor');
    await over(unsent);
    assert.deepEqual(steps(await work(w), { x, unsent }), ['EXPIRE unsent']);
    await assertBookIntegrity(w.book);
  });

  test('a send that only the notes of the gateway know is not permitted again, and so nobody is told to repeat it', async () => {
    const w = await merchantWorld();
    const x = await askPlayer(w);
    await reported(w, x, 'UNKNOWN');
    assert.deepEqual((await work(w, { left: 0 })).requests, []);
    await rejectsWith(send(w, x), 'VR412', /not sent when it is UNKNOWN/);
    await assertBookIntegrity(w.book);
  });

  test('a gateway asks about one account of its own merchant; what it is asked has to make sense', async () => {
    const w = await merchantWorld();
    const [second, stranger] = [await anotherAccount(w, { asset: 'FIAT:PEN' }), await merchantWorld()];
    const made: Record<string, Asked> = { first: await askPlayer(w), second: await askPlayer(second), stranger: await askPlayer(stranger) };
    for (const [x, name] of [[w, 'first'], [second, 'second'], [stranger, 'stranger']] as const) {
      const a = await work(x);
      assert.deepEqual([a.book_id, steps(a, made)], [x.book, [`SEND ${name}`]]);
    }
    await rejectsWith(work(w, {}, stranger.gateway), 'VR403', /funding perimeter is not in the caller's scope/);
    for (const k of [w.api, w.evidence, w.recon, w.ops]) await rejectsWith(work(w, {}, k), '42501');
    const asked = (o: Record<string, unknown>) => w.gateway.call('collection_work', { p_perimeter_id: w.perimeter, ...o } as never);
    for (const s of [-1, DAY + 1, null]) await rejectsWith(asked({ p_left_after_seconds: s }), 'VR422', /after 0-86400 seconds/);
    for (const n of [0, 1001, null]) await rejectsWith(asked({ p_limit: n }), 'VR422', /1-1000/);
    for (const leave of [null, [null], Array.from({ length: 1001 }, () => w.book)]) {
      await rejectsWith(asked({ p_leave: leave }), 'VR422', /leaves out at most 1000/);
    }
    // It goes on behind a request that was sent, and not behind one of another account, whoever it belongs to.
    for (const [x, name] of [[second, 'second'], [stranger, 'stranger']] as const) await doubted(x, made[name]!);
    assert.deepEqual((await work(second, { after: made.second! })).requests, []);
    for (const after of ['first', 'second', 'stranger']) {
      await rejectsWith(work(w, { after: made[after]! }), 'VR403', /goes on behind a request of this account that was sent/);
    }
  });
});

describe('requests to players after a restore', () => {
  test('nobody is asked for what was made before, and time does not end it: the lost database may have sent it, so the processor is asked',
    async () => {
      const database = await copyDatabase('vr_requests');
      const db = adminFor(database);
      try {
        const w = await merchantWorld({ database });
        const made: Record<string, Asked> = {};
        for (const name of ['asked', 'late', 'taken', 'doubt', 'done']) made[name] = await askPlayer(w);
        await over(made.late!, 1, db);
        await send(w, made.taken!);
        await doubted(w, made.doubt!);
        await w.api.call('cancel_collection', [made.done!.intent_id]);
        const told = async () => { const a = await work(w, { left: 0 }); return [a.closed_by, steps(a, made)]; };
        assert.deepEqual(await told(), [[], ['EXPIRE late', 'REPORT taken', 'SEND asked', 'SEND_AGAIN doubt']]);
        const prov = await provisioner(database);
        const { recovery_id } = await prov.call<{ recovery_id: string }>('prov_begin_recovery', ['primary lost; restored from the last backup']);
        assert.deepEqual(await told(), [['PAUSED'], ['REPORT taken']]);
        await prov.call('prov_complete_recovery_inventory', [recovery_id, 0]);
        await resume(w, await financeFor(w.tenant, database));
        made.fresh = await askPlayer(w);
        assert.deepEqual(await told(), [[], ['REPORT taken', 'SEND fresh']]);
        // No statement shows a request, so somebody has to ask the processor for each of them.
        const { questions } = await w.recon.call<OpenQuestions>('open_questions', [w.perimeter]);
        const names = questions.map((q) => `${q.about} ${Object.keys(made).find((name) => made[name]!.intent_id === q.subject_id)}`);
        assert.deepEqual(names.sort(), ['REQUEST asked', 'REQUEST doubt', 'REQUEST late', 'REQUEST taken']);
        for (const name of ['asked', 'late']) {
          const a = await w.api.call<IntentTold>('collection_intent_status', [made[name]!.intent_id]);
          assert.deepEqual([a.status, a.next_action], ['UNKNOWN', 'INVESTIGATE'], name);
        }
        await assertBookIntegrity(w.book, db);
      } finally {
        await dropDatabase(database);
      }
    });
});
