// What a merchant may know about its money (0059), after the foundation's "Stale/unavailable data never shown as zero or fresh;
// spendable computation explains restrictions" and "Do not display a blended 'global available balance'". What the merchant is owed,
// what of it can go out now and what the processor has confirmed are three answers, for each account by itself. After every test of
// this repository the harness holds the answer against the books (assertPosition); these tests are about what the merchant is told.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  adminFor, anotherAccount, apiKey, approveUnfreeze, assertBookIntegrity, collect, commitSettlement, compareStatement,
  copyDatabase, dbTime, dispatch, executed, executedPayout, exportStatement, financeFor, GATE, integrate, merchantWorld, observe,
  payout, platformWorld, prefund, proposeUnfreeze, provisioner, readJson, rejectsWith, resume, scalar, stopsAtCommit, uid, uuid,
  worldIn, type ExportInput, type MerchantWorld, type Position, type StatementLine,
} from './harness.ts';

type Words = Record<string, string>;
const CONTRACT = readJson<{ book: Words; confirmed: Words; comparison: Words; closed_by: Words }>('contracts/merchant-position.json');
const DAY = 86_400_000;
const ago = (days: number): string => new Date(Date.now() - days * DAY).toISOString();

/** The merchant's own answer. It says what the contract says that it does, no less and no more. */
async function positions(w: MerchantWorld, k: Kernel = w.api): Promise<Position[]> {
  const { as_of, books, ...rest } = await k.call<{ as_of: string; books: Position[] }>('merchant_position', []);
  assert.match(as_of, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.deepEqual(rest, {});
  assert.ok(!books.includes(null as never), 'the answer keeps a place for an account that this key may not see');
  for (const b of books) {
    assert.deepEqual(Object.keys(b).sort(), Object.keys(CONTRACT.book).sort());
    for (const reason of b.closed_by) assert.ok(Object.hasOwn(CONTRACT.closed_by, reason), `${reason} is not in the contract`);
    if (!b.confirmed) continue;
    assert.deepEqual(Object.keys(b.confirmed).sort(), Object.keys(CONTRACT.confirmed).sort());
    assert.ok(Object.hasOwn(CONTRACT.comparison, b.confirmed.comparison), `${b.confirmed.comparison} is not in the contract`);
  }
  return books;
}
async function position(w: MerchantWorld): Promise<Position> {
  const mine = (await positions(w)).filter((b) => b.book_id === w.book);
  assert.equal(mine.length, 1);
  return mine[0]!;
}
const money = (b: Position) => ({ claim: b.claim, available: b.available, pending: b.pending, held: b.held, in_flight: b.in_flight,
                                  settling: b.settling, frozen: b.frozen });
const goesOut = (b: Position) => ({ available: b.available, missing: b.missing, spendable: b.spendable, closed_by: b.closed_by });
const OPEN = { missing: '0', closed_by: [] };

const funded = async (w: MerchantWorld, amount: string): Promise<StatementLine> => {
  const movement_ref = `prefund-${uid()}`;
  await w.recon.call('recognize_prefund', [await observe(w, { assertion: 'PREFUND_RECEIPT', amount, movementRef: movement_ref })]);
  return { movement_ref, event_type: 'PREFUND_RECEIPT', direction: 'CREDIT', amount };
};
const shown = async (w: MerchantWorld, lines: StatementLine[], o: ExportInput = {}) =>
  compareStatement(w, await exportStatement(w, lines, { collectedAt: await dbTime(), ...o }));

describe('what a merchant is owed, and what of it can go out', () => {
  test('part by part, and the most that can go out is what the kernel takes, to the unit', async () => {
    const w = await merchantWorld();
    const nothing = { claim: '0', available: '0', pending: '0', held: '0', in_flight: '0', settling: '0', frozen: '0' };
    assert.deepEqual(money(await position(w)), nothing);
    await prefund(w, '10000');
    await collect(w, '700', false);
    await payout(w, { amount: '100', feeCap: '5' });
    await dispatch(w, (await payout(w, { amount: '200', feeCap: '6' })).instruction_id);
    await commitSettlement(w, '60');
    await w.ops.call('apply_freeze', [`freeze-${uid()}`, w.book, '80', 'an authority asks for it']);
    const b = await position(w);
    assert.deepEqual(money(b), { claim: '10700', available: '9549', pending: '700', held: '111', in_flight: '200', settling: '60',
                                 frozen: '80' });
    assert.deepEqual(goesOut(b), { ...OPEN, available: '9549', spendable: '9549' });
    // Its fee cap is a part of what a payment takes.
    await rejectsWith(payout(w, { amount: '9540', feeCap: '10' }), 'VR402');
    const all = await payout(w, { amount: '9540', feeCap: '9' });
    const none = await position(w);
    assert.deepEqual([none.claim, none.spendable, none.held], ['10700', '0', '9660']);
    await rejectsWith(payout(w, { amount: '1' }), 'VR402');
    await w.api.call('cancel_order', [all.order_id]);
    assert.deepEqual(money(await position(w)), money(b));
    await assertBookIntegrity(w.book);
  });

  test('money that the processor took without a reason is owed, and cannot go out', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '1050');
    await executed(w, (await executedPayout(w, '50')).provider_execution_id, '50'); // paid once, and debited twice
    const taken = { ...OPEN, available: '1000', missing: '50' };
    assert.deepEqual(goesOut(await position(w)), { ...taken, spendable: '0', closed_by: ['STOPPED'] });
    await approveUnfreeze(f.checkerB, await proposeUnfreeze(w));
    assert.deepEqual(goesOut(await position(w)), { ...taken, spendable: '950' });
    await rejectsWith(payout(w, { amount: '951' }), 'VR402');
    await payout(w, { amount: '950' });
    assert.deepEqual(goesOut(await position(w)), { ...taken, available: '50', spendable: '0' });

    // It took more than there was.
    const more = await merchantWorld();
    await prefund(more, '1500');
    const p = await executedPayout(more, '1000');
    await executed(more, p.provider_execution_id, '1000');
    assert.deepEqual(goesOut(await position(more)),
                     { available: '500', missing: '500', spendable: '0', closed_by: ['STOPPED'] });
    for (const x of [w, more]) await assertBookIntegrity(x.book);
  });

  test('every account stands for itself, with the name of whoever holds the money, and nobody else\'s is among them', async () => {
    const w = await merchantWorld();
    const stranger = await merchantWorld();
    await prefund(stranger, '77');
    const [soles, second] = [await anotherAccount(w, { asset: 'FIAT:PEN' }), await anotherAccount(w)];
    await prefund(w, '1000');
    await prefund(soles, '20');
    await prefund(second, '3');
    const about = async (x: MerchantWorld) => ({
      book_id: x.book, asset_id: x.asset, claim: { [w.book]: '1000', [soles.book]: '20', [second.book]: '3' }[x.book],
      fund_holder: await scalar('SELECT name FROM vr.party WHERE party_id = $1', [w.processorParty]),
      account_ref: await scalar('SELECT processor_account_ref FROM vr.funding_perimeter WHERE perimeter_id = $1', [x.perimeter]),
    });
    const told = (await positions(w)).map((b) => ({ book_id: b.book_id, asset_id: b.asset_id, claim: b.claim, fund_holder: b.fund_holder,
                                                    account_ref: b.account_ref }));
    assert.equal(told.length, 3);
    assert.equal(new Set(told.map((b) => b.account_ref)).size, 3);
    for (const x of [w, soles, second]) assert.deepEqual(told.find((b) => b.book_id === x.book), await about(x));
    assert.deepEqual((await positions(stranger)).map((b) => [b.book_id, b.claim]), [[stranger.book, '77']]);
  });
});

const revoke = async (party: string, role: string, w: MerchantWorld) =>
  (await provisioner()).call('prov_revoke_party_role', [party, role, w.asset, 'the agreement ended']);
/** Six ways to close a book. */
const CLOSE: Record<string, (w: MerchantWorld) => Promise<unknown>> = {
  PAUSED: (w) => w.ops.call('pause_tenant', ['the provider does not answer']),
  STOPPED: (w) => executed(w, uuid(), '1'),
  MERCHANT_ROLE: (w) => revoke(w.merchantParty, 'MERCHANT', w),
  FUND_HOLDER_ROLE: (w) => revoke(w.processorParty, 'FUND_HOLDER', w),
  INTEGRATION: async (w) => integrate(await provisioner(), w.processorParty, w.asset, { answers: { FEE_IS_BOUNDED: 'UNKNOWN' } }),
  STATEMENTS: (w) => shown(w, [], { to: ago(5) }),
};
const refusal = async (w: MerchantWorld): Promise<string> =>
  (await rejectsWith(payout(w, { amount: '1' }), 'VR423')).message.replace(/^\w+: VR423 /, '');

describe('why nothing goes out', () => {
  test('each reason by itself, as the command that is refused says it', async () => {
    assert.deepEqual(Object.keys(CLOSE), Object.keys(CONTRACT.closed_by));
    const told = await Promise.all(Object.entries(CLOSE).map(async ([reason, close]) => {
      const w = await merchantWorld();
      await prefund(w, '1000');
      const before = await position(w);
      await close(w);
      return { reason, w, before, after: await position(w), refused: await refusal(w) };
    }));
    for (const { reason, w, before, after, refused } of told) {
      assert.deepEqual(before.closed_by, []);
      assert.deepEqual([after.closed_by, after.available, after.spendable], [[reason], '1000', '0'], reason);
      assert.match(refused, GATE[reason]!, reason);
      await assertBookIntegrity(w.book);
    }
  });

  test('all of them at once, in the order in which the command asks', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    for (const reason of ['STATEMENTS', 'INTEGRATION', 'FUND_HOLDER_ROLE', 'MERCHANT_ROLE', 'STOPPED', 'PAUSED']) await CLOSE[reason]!(w);
    assert.deepEqual((await position(w)).closed_by, Object.keys(CLOSE));
    assert.match(await refusal(w), GATE.PAUSED!);
    await assertBookIntegrity(w.book);
  });

  test('what is not known of the processor closes a book, whichever of the two guarantees it is, and so does a processor that nobody '
     + 'has looked at', async () => {
    const unknown = await merchantWorld({ integrated: false });
    const again = await merchantWorld();
    await integrate(await provisioner(), again.processorParty, again.asset, { answers: { REFERENCE_IS_UNIQUE: 'NO' } });
    for (const w of [unknown, again]) {
      assert.deepEqual((await position(w)).closed_by, ['INTEGRATION']);
      assert.match(await refusal(w), GATE.INTEGRATION!);
    }
    // What does not matter for a payment does not close it.
    const other = await merchantWorld();
    await integrate(await provisioner(), other.processorParty, other.asset, { answers: { REJECTION_IS_FINAL: 'NO' } });
    assert.deepEqual((await position(other)).closed_by, []);
  });
});

describe('what the processor has confirmed', () => {
  test('nobody has confirmed anything before the first complete statement, and that is not a balance of zero', async () => {
    const w = await merchantWorld();
    assert.deepEqual([(await position(w)).confirmed, (await position(w)).statement_needed_by], [null, null]);
    const line = await funded(w, '5000');
    const heard = await position(w);
    assert.deepEqual([heard.confirmed, heard.available], [null, '5000']);
    // The time counts from the first movement.
    const first = await scalar(`SELECT vr.utc_text(min(recorded_at) + interval '4 days') FROM vr.external_movement WHERE perimeter_id = $1`,
                               [w.perimeter]);
    assert.equal(heard.statement_needed_by, first);
    // One that leaves out a line that it counts confirms nothing either, and closes the book.
    const other = await merchantWorld();
    await shown(other, [await funded(other, '5000')], { to: ago(3), lineCount: 2 });
    assert.deepEqual([(await position(other)).confirmed, (await position(other)).closed_by], [null, ['STOPPED']]);
    assert.equal((await shown(w, [line], { to: ago(3) })).state, 'MATCHED');
    const { confirmed, statement_needed_by, closed_by } = await position(w);
    assert.deepEqual([confirmed?.balance, confirmed?.comparison, confirmed?.breaks], ['5000', 'MATCHED', 0]);
    assert.ok(Math.abs(confirmed!.age_seconds - 3 * 86_400) < 60, `${confirmed!.age_seconds} s`);
    assert.equal(Date.parse(statement_needed_by!) - Date.parse(confirmed!.until), 4 * DAY);
    assert.deepEqual(closed_by, []); // the next one is late already, and that alone closes nothing
    for (const x of [w, other]) await assertBookIntegrity(x.book);
  });

  test('it is as old as the last statement that follows the others without a hole, whatever has come since', async () => {
    const w = await merchantWorld();
    const line = await funded(w, '5000');
    const [end, next] = [ago(3), ago(2)];
    await shown(w, [line], { to: end });
    const name: Words = { [end]: 'the first end', [next]: 'the next one' };
    const until = async () => { const c = (await position(w)).confirmed; return c && [name[c.until] ?? c.until, c.balance]; };
    // The books go on, and the processor's answer stays what it was.
    const more = await funded(w, '900');
    assert.deepEqual([await until(), (await position(w)).available], [['the first end', '5000'], '5900']);
    // This one follows nothing, and half a day before it is still missing after the next one.
    await shown(w, [], { from: ago(1.5), to: ago(1), opening: '7000' });
    assert.deepEqual(await until(), ['the first end', '5000']);
    await shown(w, [], { from: end, to: next, opening: '5000' });
    assert.deepEqual(await until(), ['the next one', '5000']);
    // The processor sends the last one anew, with a line that it had left out. Until it is compared nobody knows what that changes.
    const again = await exportStatement(w, [more], { from: end, to: next, opening: '5000', collectedAt: await dbTime() });
    assert.deepEqual(await until(), ['the first end', '5000']);
    await compareStatement(w, again);
    assert.deepEqual(await until(), ['the next one', '5900']);
    await assertBookIntegrity(w.book);
  });

  test('a statement that contradicts the books is shown with its differences, and closes the book', async () => {
    const w = await merchantWorld();
    const line = await funded(w, '5000');
    const unheard: StatementLine = { movement_ref: `prefund-${uid()}`, event_type: 'PREFUND_RECEIPT', direction: 'CREDIT', amount: '300' };
    const s = await exportStatement(w, [line, unheard], { to: ago(1), collectedAt: await dbTime() });
    const says = async () => {
      const { available, confirmed: c, closed_by } = await position(w);
      return [available, c?.balance, c?.comparison, c?.breaks, closed_by];
    };
    await compareStatement(w, s);
    assert.deepEqual(await says(), ['5000', '5300', 'BREAKS', 1, ['STOPPED']]);
    // The books get what they lacked, and the same statement matches. Two people still decide when the book opens.
    await w.recon.call('recognize_prefund', [
      await observe(w, { assertion: 'PREFUND_RECEIPT', amount: '300', movementRef: unheard.movement_ref })]);
    await compareStatement(w, s);
    assert.deepEqual(await says(), ['5300', '5300', 'MATCHED', 0, ['STOPPED']]);
    await assertBookIntegrity(w.book);
  });

  test('a processor that is not known to export everything confirms nothing', async () => {
    const w = await merchantWorld();
    await shown(w, [await funded(w, '5000')], { to: ago(1) });
    assert.equal((await position(w)).confirmed?.balance, '5000');
    await integrate(await provisioner(), w.processorParty, w.asset, { answers: { STATEMENT_IS_COMPLETE: 'UNKNOWN' } });
    assert.equal((await position(w)).confirmed, null);
    await assertBookIntegrity(w.book);
  });
});

describe('who may ask, and when', () => {
  test('a key of the merchant that may read, and nobody else', async () => {
    const w = await merchantWorld();
    await prefund(w, '10');
    assert.equal((await positions(w, await apiKey(w.tenant, ['read'])))[0]!.claim, '10');
    const payer = await apiKey(w.tenant, ['payout', 'collection']);
    await rejectsWith(payer.call('merchant_position', []), 'VR403', /scopes do not include read/);
    for (const k of [w.ops, w.recon, w.evidence, w.gateway]) await rejectsWith(k.call('merchant_position', []), '42501');
    // VolumeRail's own books are no merchant's money.
    assert.deepEqual(await positions(w, await apiKey((await platformWorld()).tenant, ['read'])), []);
  });

  test('it waits for nobody, and what goes on meanwhile moves money from one part to another and never out of the claim', async () => {
    const w = await merchantWorld();
    await prefund(w, '10000');
    // Somebody holds the book.
    const slow = await stopsAtCommit('api', w.tenant);
    const accepted = payout({ ...w, api: slow.k }, { amount: '100' });
    await slow.atCommit;
    assert.deepEqual([(await position(w)).available, (await position(w)).held], ['10000', '0']);
    slow.release();
    await accepted;
    let going = true;
    const payers = Promise.all([1, 2, 3, 4].map(async (n) => {
      for (let i = 0; i < 8; i++) {
        const p = await payout(w, { amount: String(n * 10), feeCap: '3' });
        if (i % 2) await dispatch(w, p.instruction_id);
        else await w.api.call('cancel_order', [p.order_id]);
      }
    })).finally(() => { going = false; });
    const seen = new Set<string>();
    while (going) {
      const b = await position(w);
      assert.equal(b.claim, '10000');
      seen.add(`${b.available} ${b.held} ${b.in_flight}`);
    }
    await payers;
    assert.ok(seen.size > 5, `${seen.size} different answers`);
    await assertBookIntegrity(w.book);
  });

  test('after a restore there is no position before the merchant has resumed', async () => {
    const primary = await copyDatabase('vr_primary');
    const before = await merchantWorld({ database: primary });
    await prefund(before, '1000');
    const database = await copyDatabase('vr_backup', primary);
    // The lost primary went on without a copy.
    await dispatch(before, (await payout(before, { amount: '400' })).instruction_id);
    const w = await worldIn(before, database);
    assert.equal((await position(w)).spendable, '1000');
    const prov = await provisioner(database);
    const recovery = await prov.call<{ recovery_id: string }>('prov_begin_recovery', ['restore drill']);
    const NO_ANSWER = /money may have moved after the backup, so there is no position until two people approve the resume/;
    await rejectsWith(positions(w), 'VR423', NO_ANSWER);
    await prov.call('prov_complete_recovery_inventory', [recovery.recovery_id, 0]);
    await rejectsWith(positions(w), 'VR423', NO_ANSWER);
    await resume(w, await financeFor(w.tenant, database));
    assert.deepEqual([(await position(w)).claim, (await position(w)).closed_by], ['1000', []]);
    await assertBookIntegrity(w.book, adminFor(database));
  });
});
