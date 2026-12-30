// What waits for a gateway (0068, 0079). The kernel always said of one payment whether it may go out. Now it says which ones wait, and with
// which command. After every story of this repository the list is held against those commands, payment by payment (assertGatewayWork).
// Here are the stories of the list itself: what is in it and when, in which order, and what it says of an account that is closed.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  adminFor, admin, anotherAccount, apiKey, assertBookIntegrity, assertGatewayWork, behindTheTriggers, copyDatabase, dispatch, dropDatabase,
  financeFor, hoursPass, integrate, INTEGRATION, merchantWorld, payout, person, prefund, provisioner, rejectsWith, resume, scalar, uid,
  type Accepted, type GatewayWork, type MerchantWorld,
} from './harness.ts';

/** What the gateway of a merchant is told. After how long a payment without a report counts as left behind is the kernel's unless a test
 *  names it. */
const work = (w: MerchantWorld, o: { left?: number; leave?: Accepted[]; limit?: number; after?: Accepted } = {}, k: Kernel = w.gateway) =>
  k.call<GatewayWork>('dispatch_work', {
    p_perimeter_id: w.perimeter,
    ...(o.leave === undefined ? {} : { p_leave: o.leave.map((p) => p.instruction_id) }),
    ...(o.left === undefined ? {} : { p_left_after_seconds: o.left }),
    ...(o.limit === undefined ? {} : { p_limit: o.limit }),
    ...(o.after === undefined ? {} : { p_again_after: o.after.instruction_id }),
  });
/** The steps in the order of the answer, with the payments under the names that a test gives them. */
const steps = (a: GatewayWork, made: Record<string, Accepted>): string[] => a.payments.map((p) =>
  `${p.next_action} ${Object.keys(made).find((name) => made[name]!.instruction_id === p.instruction_id) ?? 'another'}`);

const send = (w: MerchantWorld, p: Accepted, command: 'commit_dispatch' | 'authorize_send' = 'commit_dispatch') =>
  w.gateway.call<{ exchange: number }>(command, [p.instruction_id, `send-${uid()}`]);
const reported = (w: MerchantWorld, p: Accepted, outcome: 'ACKNOWLEDGED' | 'UNKNOWN') =>
  w.gateway.call('record_dispatch_outcome', [p.instruction_id, outcome]);
/** The gateway has closed the keys of a payment, and a request may still arrive (never-arrived.test.ts). */
const closed = (w: MerchantWorld, p: Accepted) => w.gateway.call('close_sends', [p.instruction_id, [], true]);
/** The hold of a payment ended this long ago. */
const over = (p: Accepted, seconds = 1, db = admin) => behindTheTriggers(
  'UPDATE vr.reservation SET expires_at = clock_timestamp() - make_interval(secs => $2) WHERE order_id = $1', [p.order_id, seconds], db);
const holdEnds = (p: Accepted) => scalar('SELECT vr.utc_text(expires_at) FROM vr.reservation WHERE order_id = $1', [p.order_id]);
/** Since then the processor takes the same request once. */
const handedOut = (p: Accepted) => scalar<string>(
  'SELECT vr.utc_text(authorized_at) FROM vr.send_authorization WHERE instruction_id = $1', [p.instruction_id]);
const seconds = (from: string, until: string | null) => (Date.parse(until!) - Date.parse(from)) / 1000;

describe('what waits for a gateway', { concurrency: 8 }, () => {
  test('a payment is named with the command that takes it, from the moment it may go out until its request has arrived', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    assert.deepEqual((await work(w)).payments, [], 'money that is available waits for nobody');
    const p = await payout(w, { amount: '100', holdSeconds: 600 });
    const { as_of, ...said } = await work(w);
    assert.ok(Math.abs(Date.parse(as_of) - Date.now()) < 60_000);
    assert.deepEqual(said, { book_id: w.book, closed_by: [], more: [], payments: [{
      instruction_id: p.instruction_id, provider_execution_id: p.provider_execution_id, next_action: 'SEND', until: await holdEnds(p) }] });

    await send(w, p);
    assert.deepEqual((await work(w)).payments, [], 'the gateway that took it has it in its hands');
    const [taken] = (await work(w, { left: 0 })).payments;
    assert.deepEqual([taken!.next_action, taken!.until], ['REPORT', null]);
    await reported(w, p, 'UNKNOWN');
    const [doubt] = (await work(w)).payments;
    assert.deepEqual([doubt!.next_action, seconds(await handedOut(p), doubt!.until)], ['SEND_AGAIN', 86_400]);
    assert.equal((await send(w, p, 'authorize_send')).exchange, 2);
    assert.deepEqual(steps(await work(w), { p }), ['SEND_AGAIN p'], 'nobody has said yet what became of the second request');
    await reported(w, p, 'ACKNOWLEDGED');
    assert.deepEqual((await work(w, { left: 0 })).payments, []);
    await assertBookIntegrity(w.book);
  });

  test('a payment that waits for a person does not wait for the gateway: it is named once it was approved, and never if it was rejected',
    async () => {
      const w = await merchantWorld({ payoutReview: { from: '500', newBeneficiaryFrom: '500' } });
      await prefund(w, '5000');
      const checker = await apiKey(w.tenant, ['checker'], await person('checker'));
      const made = { small: await payout(w, { amount: '499', holdSeconds: 900 }), rent: await payout(w, { amount: '500', holdSeconds: 600 }),
                     fine: await payout(w, { amount: '600', holdSeconds: 300 }) };
      assert.deepEqual(steps(await work(w), made), ['SEND small']);
      const digest = (p: Accepted) => scalar('SELECT payload_digest FROM vr.execution_instruction WHERE instruction_id = $1', [p.instruction_id]);
      await checker.call('approve_payout', [made.rent.instruction_id, await digest(made.rent)]);
      assert.deepEqual(steps(await work(w), made), ['SEND rent', 'SEND small']);
      await checker.call('reject_payout', [made.fine.instruction_id, await digest(made.fine), 'nobody ordered this']);
      assert.deepEqual(steps(await work(w), made), ['SEND rent', 'SEND small']);
      await assertBookIntegrity(w.book);
    });

  test('what ends first comes first, each step has a limit of its own, and what a gateway has in its hands is left out', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const held = (holdSeconds: number) => payout(w, { amount: '10', holdSeconds });
    const [third, first, second, late, later] = [await held(900), await held(300), await held(600), await held(900), await held(900)];
    const [doubt, another] = [await held(900), await held(900)];
    for (const p of [doubt, another]) await dispatch(w, p.instruction_id, 'UNKNOWN');
    await over(late, 1);
    await over(later, 2);
    const made = { third, first, second, late, later, doubt, another };
    assert.deepEqual(steps(await work(w), made), ['RELEASE_HOLD later', 'RELEASE_HOLD late', 'SEND first', 'SEND second', 'SEND third',
                                                  'SEND_AGAIN doubt', 'SEND_AGAIN another']);
    const answers = async (o: Parameters<typeof work>[1]) => { const a = await work(w, o); return [steps(a, made), a.more]; };
    assert.deepEqual(await answers({ limit: 2 }), [
      ['RELEASE_HOLD later', 'RELEASE_HOLD late', 'SEND first', 'SEND second', 'SEND_AGAIN doubt', 'SEND_AGAIN another'], ['SEND']]);
    assert.deepEqual(await answers({ limit: 1 }), [
      ['RELEASE_HOLD later', 'SEND first', 'SEND_AGAIN doubt'], ['RELEASE_HOLD', 'SEND', 'SEND_AGAIN']]);
    assert.deepEqual(await answers({ limit: 1, leave: [first, doubt, later, late] }), [['SEND second', 'SEND_AGAIN another'], ['SEND']]);
    assert.deepEqual(await answers({ leave: Object.values(made) }), [[], []]);
    // The processor may have a payment for hours that stays in doubt. A gateway that has asked about it goes on behind it.
    const others = { limit: 1, leave: [first, second, third, late] };
    assert.deepEqual(await answers({ ...others, after: doubt }), [['RELEASE_HOLD later', 'SEND_AGAIN another'], []]);
    assert.deepEqual(await answers({ ...others, after: another }), [['RELEASE_HOLD later'], []]);
    for (const p of [later, late]) await w.gateway.call('expire_hold', [p.instruction_id]);
    assert.deepEqual(await answers({ leave: [doubt, another] }), [['SEND first', 'SEND second', 'SEND third'], []]);
    await assertBookIntegrity(w.book);
  });

  test('while the account is closed nothing goes out, and the answer says why; a hold that is over is still given back, and what became '
     + 'of a request is still asked for', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const made = { held: await payout(w, { amount: '10' }), late: await payout(w, { amount: '20' }), taken: await payout(w, { amount: '30' }),
                   doubt: await payout(w, { amount: '40' }), unsent: await payout(w, { amount: '50' }) };
    await over(made.late);
    await send(w, made.taken);
    await dispatch(w, made.doubt.instruction_id, 'UNKNOWN');
    await w.gateway.call('commit_dispatch', [made.unsent.instruction_id]);
    const all = ['RELEASE_HOLD late', 'REPORT taken', 'SEND unsent', 'SEND held', 'SEND_AGAIN doubt'];
    assert.deepEqual(steps(await work(w, { left: 0 }), made), all);
    await w.ops.call('pause_tenant', ['the merchant reports a stolen key']);
    const closed = await work(w, { left: 0 });
    assert.deepEqual([closed.closed_by, steps(closed, made)], [['PAUSED'], ['RELEASE_HOLD late', 'REPORT taken']]);
    await assertBookIntegrity(w.book);
    await w.gateway.call('expire_hold', [made.late.instruction_id]);
    await reported(w, made.taken, 'ACKNOWLEDGED');
    assert.deepEqual((await work(w, { left: 0 })).payments, []);
    await resume(w);
    assert.deepEqual(steps(await work(w, { left: 0 }), made), all.slice(2));
  });

  test('a payment in doubt goes out again only while the processor takes the same request once; after that the gateway closes it, and evidence '
     + 'decides', async () => {
    const w = await merchantWorld();
    const known = async (answer: string, resendSeconds: number | null) =>
      integrate(await provisioner(), w.processorParty, w.asset, { answers: { SAME_REQUEST_ONCE: answer }, resendSeconds });
    await prefund(w, '1000');
    const p = await payout(w, { amount: '100' });
    await dispatch(w, p.instruction_id, 'UNKNOWN');
    const close = { instruction_id: p.instruction_id, provider_execution_id: p.provider_execution_id, next_action: 'CLOSE', until: null };
    for (const answer of ['NO', 'UNKNOWN']) {
      await known(answer, null);
      assert.deepEqual((await work(w)).payments, [close]);
      await assertGatewayWork(w.book);
    }
    await known('YES', 3600);
    const [again] = (await work(w)).payments;
    assert.deepEqual([again!.next_action, seconds(await handedOut(p), again!.until)], ['SEND_AGAIN', 3600]);
    await hoursPass(w, 1);
    assert.deepEqual((await work(w)).payments, [close]);
    await closed(w, p);
    assert.deepEqual((await work(w, { left: 0 })).payments, []);
    await known('YES', 86_400);
    assert.deepEqual((await work(w, { left: 0 })).payments, [], 'what was closed is never handed out again, whatever changes');
    await assertBookIntegrity(w.book);
  });

  test('a payment that was written for another integration than the one in force is closed as soon as no gateway has it in its hands, whether '
     + 'it had left or not, and the oldest first', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const made: Record<string, Accepted> = {};
    for (const name of ['unsent', 'doubt', 'taken', 'arrived', 'held']) made[name] = await payout(w, { amount: '10' });
    await w.gateway.call('commit_dispatch', [made.unsent!.instruction_id]);
    await dispatch(w, made.doubt!.instruction_id, 'UNKNOWN');
    await send(w, made.taken!);
    await dispatch(w, made.arrived!.instruction_id, 'ACKNOWLEDGED');
    const before = ['REPORT taken', 'SEND unsent', 'SEND held', 'SEND_AGAIN doubt'];
    assert.deepEqual(steps(await work(w, { left: 0 }), made), before);
    const use = async (integration: string) => integrate(await provisioner(), w.processorParty, w.asset, { integration });
    await use('another-processor/v2/test-pack');
    assert.deepEqual(steps(await work(w), made), ['CLOSE doubt'], 'a gateway may still have the others in its hands');
    const all = ['CLOSE unsent', 'CLOSE doubt', 'CLOSE taken'];
    assert.deepEqual(steps(await work(w, { left: 0 }), made), all);
    const some = async (o: Parameters<typeof work>[1]) => { const a = await work(w, { left: 0, ...o }); return [steps(a, made), a.more]; };
    assert.deepEqual(await some({ limit: 2 }), [all.slice(0, 2), ['CLOSE']]);
    assert.deepEqual(await some({ limit: 1, leave: [made.unsent!, made.taken!] }), [[all[1]], []]);
    await assertBookIntegrity(w.book);
    // Two hours later the last one turns out to be committed after that, by a command that had begun before it and waited for most of an hour.
    await hoursPass(w, 2);
    await behindTheTriggers(`UPDATE vr.integration_version SET recorded_at = recorded_at - interval '2 hours' WHERE fund_holder_party_id = $1`,
      [w.processorParty]);
    await behindTheTriggers(`UPDATE vr.execution_instruction SET dispatch_committed_at = (
        SELECT max(v.recorded_at) + interval '59 minutes' FROM vr.integration_version v WHERE v.fund_holder_party_id = $2) WHERE instruction_id = $1`,
      [made.taken!.instruction_id, w.processorParty]);
    assert.deepEqual(steps(await work(w), made), all);
    await assertBookIntegrity(w.book);
    // None is in force: then nothing that was committed is handed out.
    await (await provisioner()).call('prov_retire_integration', [w.processorParty, w.asset, 'the contract with this processor ends']);
    assert.deepEqual(steps(await work(w), made), all);
    await assertBookIntegrity(w.book);
    await closed(w, made.unsent!);
    await closed(w, made.doubt!);
    await use(INTEGRATION);
    assert.deepEqual(steps(await work(w, { left: 0 }), made), ['REPORT taken', 'SEND held'], 'the two others stay closed');
    await assertBookIntegrity(w.book);
  });

  test('a payment that was committed and never handed out has not left: it goes out for the first time, whatever the processor guarantees',
    async () => {
      const w = await merchantWorld();
      await integrate(await provisioner(), w.processorParty, w.asset, { answers: { SAME_REQUEST_ONCE: 'NO' } });
      await prefund(w, '1000');
      const [unsent, held] = [await payout(w, { amount: '100' }), await payout(w, { amount: '200' })];
      await w.gateway.call('commit_dispatch', [unsent.instruction_id]); // its gateway died before it asked for the request
      assert.deepEqual(steps(await work(w), { unsent, held }), ['SEND held']);
      const all = await work(w, { left: 0 });
      assert.deepEqual([steps(all, { unsent, held }), all.payments[0]!.until], [['SEND unsent', 'SEND held'], null]);
      assert.deepEqual([(await work(w, { left: 0, limit: 1 })).more, steps(await work(w, { left: 0, limit: 1 }), { unsent, held })],
                       [['SEND'], ['SEND unsent']]);
      await assertGatewayWork(w.book);
      assert.equal((await send(w, unsent)).exchange, 1);
      assert.deepEqual(steps(await work(w, { left: 0 }), { unsent, held }), ['REPORT unsent', 'SEND held']);
      await reported(w, unsent, 'UNKNOWN');
      assert.deepEqual(steps(await work(w, { left: 0 }), { unsent, held }), ['CLOSE unsent', 'SEND held']);
      await assertBookIntegrity(w.book);
    });

  test('a gateway asks about one account of its own merchant; what it is asked has to make sense', async () => {
    const w = await merchantWorld();
    const [second, stranger] = [await anotherAccount(w, { asset: 'FIAT:PEN' }), await merchantWorld()];
    const made: Record<string, Accepted> = {};
    for (const [name, x] of Object.entries({ first: w, second, stranger })) {
      await prefund(x, '1000');
      made[name] = await payout(x, { amount: '100' });
    }
    assert.deepEqual(steps(await work(w), made), ['SEND first']);
    // This book has the kernel's own policy, by which a person looks at every payout.
    assert.deepEqual([(await work(second)).book_id, (await work(second)).payments], [second.book, []]);
    assert.deepEqual(steps(await work(stranger), made), ['SEND stranger']);
    await rejectsWith(work(w, {}, stranger.gateway), 'VR403', /funding perimeter is not in the caller's scope/);
    for (const k of [w.api, w.evidence, w.recon, w.ops]) await rejectsWith(work(w, {}, k), '42501');
    const asked = (o: Record<string, unknown>) => w.gateway.call('dispatch_work', { p_perimeter_id: w.perimeter, ...o } as never);
    for (const s of [-1, 86_401, null]) await rejectsWith(asked({ p_left_after_seconds: s }), 'VR422', /after 0-86400 seconds/);
    for (const n of [0, 1001, null]) await rejectsWith(asked({ p_limit: n }), 'VR422', /1-1000/);
    for (const leave of [null, [null], Array.from({ length: 1001 }, () => w.book)]) {
      await rejectsWith(asked({ p_leave: leave }), 'VR422', /leaves out at most 1000/);
    }
    // It goes on behind a payment that was sent, and not behind one of another account, whoever it belongs to.
    const checker = await apiKey(w.tenant, ['checker'], await person('checker'));
    await checker.call('approve_payout', [made.second!.instruction_id,
      await scalar('SELECT payload_digest FROM vr.execution_instruction WHERE instruction_id = $1', [made.second!.instruction_id])]);
    for (const [name, x] of Object.entries({ second, stranger })) await dispatch(x, made[name]!.instruction_id, 'UNKNOWN');
    assert.deepEqual((await work(second, { after: made.second! })).payments, []);
    for (const after of ['first', 'second', 'stranger']) {
      await rejectsWith(work(w, { after: made[after]! }), 'VR403', /goes on behind a payment of this account that was sent/);
    }
  });
});

describe('a gateway after a restore', () => {
  test('nothing of before goes out, and what was committed is closed; no hold is given back before the receipts are complete: the lost database '
     + 'may have sent it',
    async () => {
      const database = await copyDatabase('vr_gateway');
      const db = adminFor(database);
      try {
        const w = await merchantWorld({ database });
        await prefund(w, '1000');
        const made: Record<string, Accepted> = {};
        for (const name of ['held', 'late', 'taken', 'doubt', 'unsent']) made[name] = await payout(w, { amount: '10' });
        await over(made.late!, 1, db);
        await w.gateway.call('commit_dispatch', [made.unsent!.instruction_id]);
        await send(w, made.taken!);
        await dispatch(w, made.doubt!.instruction_id, 'UNKNOWN');
        const prov = await provisioner(database);
        const { recovery_id } = await prov.call<{ recovery_id: string }>('prov_begin_recovery', ['primary lost; restored from the last backup']);
        const told = async () => { const a = await work(w, { left: 0 }); return [a.closed_by, steps(a, made)]; };
        const committed = ['CLOSE unsent', 'CLOSE taken', 'CLOSE doubt'];
        assert.deepEqual(await told(), [['PAUSED'], committed]);
        await assertBookIntegrity(w.book, db);
        await closed(w, made.taken!);
        await prov.call('prov_complete_recovery_inventory', [recovery_id, 0]);
        assert.deepEqual(await told(), [['PAUSED'], ['CLOSE unsent', 'CLOSE doubt', 'RELEASE_HOLD late']]);
        await assertBookIntegrity(w.book, db);
        await resume(w, await financeFor(w.tenant, database));
        made.fresh = await payout(w, { amount: '20' });
        assert.deepEqual(await told(), [[], ['CLOSE unsent', 'CLOSE doubt', 'RELEASE_HOLD late', 'SEND fresh']]);
        for (const p of [made.unsent!, made.doubt!]) await closed(w, p);
        assert.deepEqual(await told(), [[], ['RELEASE_HOLD late', 'SEND fresh']]);
        await assertBookIntegrity(w.book, db);
      } finally {
        await dropDatabase(database);
      }
    });
});
