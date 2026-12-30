// Books that were restored, and nobody said so (0077). A database is lost, and the one that answers in its place is a little older: the backup,
// or a standby that was behind. Its books know nothing of what left last, and nobody has begun a recovery. The gateway can tell, because its
// notes are not in the database.
//
//   - Nothing leaves, whether the other books answer before a send, while the sender waits for its permission, or while the request is on its
//     way. A permission from before a recovery is no longer one either.
//   - The merchant is paused, and nobody resumes it before a recovery has made up for the loss. Until then the books are treated as after the
//     beginning of one: money stays held, debits wait for their receipts, and the merchant is not told anything.
//   - A payment that the notes name needs its receipt, also if somebody has declared the recovery: an inventory without it is not complete. That
//     holds however much has left since, because the sender goes back through all that these books have not handed out themselves.
//   - Books that have lost nothing know all that the notes say, and nothing is written.
//
// What is still safe if the notes do not say in which order things left (those of before 0077): processor.test.ts and asking-players.test.ts,
// "and nobody began a recovery".

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type pg from 'pg';
import { objection, send, type Left, type Receipt } from '../../modules/execution/sender.ts';
import type { Args, Command, Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, adminFor, anotherAccount, approveReconstruction, approveResume, approveUnfreeze, askPlayer, copyDatabase, dispatch, dropDatabase, executed,
  financeFor, merchantWorld, notExecuted, orderFacts, orderState, payout, prefund, proposeReconstruction, proposeResume, proposeUnfreeze,
  provisioner, rejectsWith, row, scalar, sha, stopsAtCommit, uid, waitsForLock, worldIn, type MerchantWorld,
} from './harness.ts';
import { agrees, ask, asks, dispatched, hear, link, outcomes, pay, said, statement, wants, workerOf, type Link } from './link.ts';
import { Reads } from './reads.ts';

const REASON = 'the books do not know what has left: the database was restored';
const LOST = `check_sends: VR423 ${REASON}`;
const NOT_RESUMED = /nobody resumes the tenant before a recovery has made up for it/;

interface Checked { known: boolean; show_earlier: boolean; authority_epoch: string; lost?: number; execution_state?: string; control_version?: number }
const check = (w: MerchantWorld, left: unknown): Promise<Checked> =>
  w.gateway.call<Checked>('check_sends', [w.perimeter, JSON.stringify(left)]);
const sentAs = (id: string, kind: Left['kind'] = 'PAYMENT', epoch: string | number = '1') => ({ kind, id, epoch });

/** Whether the merchant is stopped, and how often that changed. */
const control = (w: MerchantWorld, db: pg.Pool = admin) => row<{ execution_state: string; paused_reason: string | null; control_version: number }>(
  'SELECT execution_state, paused_reason, control_version::int AS control_version FROM vr.tenant WHERE tenant_id = $1', [w.tenant], db);
/** What the books lack by the notes, as "kind id sent epoch/epoch of the books". */
const lost = async (w: MerchantWorld, db: pg.Pool = admin): Promise<string[]> => (await db.query<{ x: string }>(
  `SELECT format('%s %s %s/%s', kind, subject_id, sent_epoch, authority_epoch) AS x FROM vr.lost_send WHERE tenant_id = $1
    ORDER BY kind, sent_epoch, authority_epoch, subject_id`, [w.tenant])).rows.map((r) => r.x);
interface Item { queue: string; subject_type: string; owner: string; next_action: string; facts: { lost_sends?: number } }
const items = async (w: MerchantWorld): Promise<Item[]> => (await w.ops.call<{ books: { items: Item[] }[] }>('work_queue')).books[0]!.items;
/** Whose turn it is with the stopped merchant, and how much of what has left is missing in the books and among the receipts. */
const turn = async (w: MerchantWorld): Promise<string> => {
  const i = (await items(w)).find((x) => x.queue === 'STOPPED' && x.subject_type === 'tenant');
  return i ? `${i.owner} ${i.next_action} ${i.facts.lost_sends}` : 'nobody';
};
/** A recovery whose receipt store has listed these receipts. */
const recovers = async (prov: Kernel, w: MerchantWorld, ...receipts: Receipt[]): Promise<{ epoch: number; outcomes: string[] }> => {
  const { recovery_id, recovery_epoch } = await prov.call<{ recovery_id: string; recovery_epoch: number }>('prov_begin_recovery', ['the primary was lost']);
  const told: string[] = [];
  for (const x of receipts) {
    told.push((await w.recon.call<{ outcome: string }>('reconstruct_dispatch', Object.fromEntries(Object.entries(x).map(([k, v]) => [`p_${k}`, v])))).outcome);
  }
  await prov.call('prov_complete_recovery_inventory', [recovery_id, receipts.length]);
  return { epoch: Number(recovery_epoch), outcomes: told };
};
/** The receipt of a payment that these books have never heard of. */
const receiptOf = (w: MerchantWorld, instruction_id: string): Receipt => ({
  receipt_ref: `receipt:${instruction_id}`, perimeter_id: w.perimeter, order_id: crypto.randomUUID(), instruction_id,
  provider_execution_id: crypto.randomUUID(), amount: '100', payload_digest: sha(instruction_id), authorization_epoch: '1',
});
/** The same account on the books of another database, at which the processor and the notes are what they were. */
const on = async (c: Link, database: string): Promise<Link> => {
  const w = await worldIn(c.w, database);
  return { ...c, w, db: adminFor(database), worker: workerOf(w, c.processor.account) };
};
/** The address at which a sender reaches the kernel. Other books can begin to answer there. */
const address = (c: Link): { c: Link; leadsTo(other: Link): void } => {
  let now = c.w.gateway;
  const gateway = { get pool() { return now.pool; }, call: (command: Command, args?: Args) => now.call(command, args) } as unknown as Kernel;
  return { c: { ...c, w: { ...c.w, gateway } }, leadsTo(other) { now = other.w.gateway; } };
};

describe('books that were restored, and nobody said so', () => {
  test('what left after the backup is in the notes: nothing more leaves, and until a recovery begins the books are treated as after its '
     + 'beginning', async () => {
    const primary = await copyDatabase('vr_primary');
    const c = await link({ database: primary });
    c.processor.deposit(10_000n);
    await hear(c);
    const [sent, never, asked] = [await pay(c, '1000'), await pay(c, '700'), await wants(c, '500')];
    const backup = await copyDatabase('vr_backup', primary);
    await dispatched(c, sent);
    const later = await pay(c, '2000');
    await dispatched(c, later);
    const facts = await orderFacts(adminFor(primary), later.order_id); // the merchant's own record of it
    await dropDatabase(primary);

    const r = await on(c, backup);
    const { w } = r;
    const f = await financeFor(w.tenant, backup);
    const before = await control(w, r.db);
    for (const p of [never, sent, never]) {
      assert.deepEqual(await dispatched(r, p), { instruction_id: p.instruction_id, state: 'PREPARED', sent: false, refused: { code: 'VR423', message: LOST } });
    }
    assert.equal((await asks(r, asked)).refused?.message, LOST);
    assert.equal(c.processor.arrivals.length, 2, 'something left on the word of these books');
    assert.deepEqual(await control(w, r.db),
      { execution_state: 'PAUSED', paused_reason: REASON, control_version: before.control_version + 1 }, 'paused, and only once');
    assert.deepEqual(await lost(w, r.db), [sent, later].map((p) => `PAYMENT ${p.instruction_id} 1/1`).sort());

    // The money of what may have left stays held, and the merchant is told nothing that the restored books cannot know.
    await rejectsWith(w.api.call('cancel_order', [sent.order_id]), 'VR423', /was restored from a backup and may have been dispatched after it/);
    await rejectsWith(w.api.call('cancel_collection', [asked.intent_id]), 'VR412', /the player may have been asked already/);
    await rejectsWith(w.api.call('payment_status', [sent.order_id]), 'VR423');
    await rejectsWith(w.recon.call('claim_notifications', [100, 60]), 'VR423');
    await rejectsWith(pay(r, '6000'), 'VR423');
    // Both debits arrive. One payment is not known as sent, and the other one is not known.
    assert.deepEqual(outcomes(await r.worker.take(said(r))).filter((x) => x.startsWith('EXECUTED')), ['EXECUTED WAITS', 'EXECUTED WAITS']);
    const debits = await scalar(`SELECT count(*)::int FROM vr.external_movement WHERE direction = 'DEBIT' AND perimeter_id = $1`, [w.perimeter], r.db);
    assert.deepEqual([await turn(w), debits], ['provisioning BEGIN_RECOVERY 2', 0]);
    assert.deepEqual((await items(w)).filter((i) => i.queue === 'NOT_SENT').map((i) => `${i.owner} ${i.next_action}`),
      ['provisioning AWAIT_RECOVERY', 'provisioning AWAIT_RECOVERY'], 'the queue leaves it to somebody to send what may have left');
    await rejectsWith(proposeResume(w), 'VR423', NOT_RESUMED);

    // From the beginning of a recovery on everything is as it was before 0077.
    const prov = await provisioner(backup);
    const { recovery_id } = await prov.call<{ recovery_id: string }>('prov_begin_recovery', ['the gateway knows what the books lack']);
    assert.equal(await turn(w), 'provisioning COMPLETE_RECOVERY 2');
    const receipts = [...c.notes.receipts.values()];
    const presented = [];
    for (const x of receipts) {
      presented.push(await w.recon.call<{ outcome: string; receipt_id: string }>('reconstruct_dispatch',
        Object.fromEntries(Object.entries(x).map(([k, v]) => [`p_${k}`, v]))));
    }
    assert.deepEqual([presented.map((x) => x.outcome), await turn(w)], [['RECONSTRUCTED', 'MISSING_IDENTITY'], 'provisioning COMPLETE_RECOVERY 0']);
    await prov.call('prov_complete_recovery_inventory', [recovery_id, receipts.length]);
    await approveResume(f.checkerB, await proposeResume(w));
    await approveReconstruction(f.checkerB, await proposeReconstruction(f.makerA, presented[1]!.receipt_id, facts));
    assert.deepEqual(outcomes(await r.worker.retry({ all: true })).filter((x) => x.startsWith('EXECUTED')), ['EXECUTED ACTED', 'EXECUTED ACTED']);
    await approveUnfreeze(f.checkerB, await proposeUnfreeze(w));
    await w.api.call('cancel_order', [never.order_id]);
    // The old sends are in the notes for ever. They say nothing about these books any more, and new payments leave.
    const next = await pay(r, '300');
    assert.deepEqual([(await dispatched(r, next)).sent, await objection(w.gateway, c.notes, w.perimeter)], [true, null]);
    await hear(r);
    await ask(r);
    assert.equal((await statement(r)).compared.state, 'MATCHED');
    assert.deepEqual([sent, never, later, next].map((p) => c.processor.debits(p.provider_execution_id).length), [1, 0, 1, 1]);
    await agrees(r);
  });

  test('somebody declares the recovery, and the receipts are listed without one that the gateway names: this merchant is stopped again, and the money '
     + 'of the payment stays held until another recovery has its receipt', async () => {
    const primary = await copyDatabase('vr_primary');
    const c = await link({ database: primary });
    c.processor.deposit(10_000n);
    await hear(c);
    const [forgotten, listed] = [await pay(c, '1000'), await pay(c, '700')];
    const other = await merchantWorld({ database: primary });
    const backup = await copyDatabase('vr_backup', primary);
    for (const p of [forgotten, listed]) await dispatched(c, p);
    await dropDatabase(primary);

    const r = await on(c, backup);
    const { w } = r;
    const [prov, f] = [await provisioner(backup), await financeFor(w.tenant, backup)];
    const [first, second] = [forgotten, listed].map((p) => c.notes.receipts.get(p.instruction_id)!);
    // Whoever lists the receipts takes the backup for a little younger than it is. What was listed was presented, so the count is right.
    assert.deepEqual((await recovers(prov, w, second!)).outcomes, ['RECONSTRUCTED']);
    await approveResume(f.checkerB, await proposeResume(w));
    const next = await pay(r, '300');
    assert.equal((await dispatched(r, next)).refused?.message, LOST);
    assert.deepEqual([await control(w, r.db).then((x) => [x.execution_state, x.paused_reason]), await lost(w, r.db), await turn(w)],
      [['PAUSED', REASON], [`PAYMENT ${forgotten.instruction_id} 1/2`], 'provisioning BEGIN_RECOVERY 1']);
    await rejectsWith(w.api.call('cancel_order', [forgotten.order_id]), 'VR423', /may have been dispatched after it/);
    await rejectsWith(proposeResume(w), 'VR423', NOT_RESUMED);
    // Nobody else waits for it.
    const elsewhere = await worldIn(other, backup);
    await approveResume((await financeFor(other.tenant, backup)).checkerB, await proposeResume(elsewhere));

    assert.deepEqual((await recovers(prov, w, first!, second!)).outcomes, ['RECONSTRUCTED', 'ALREADY_RECORDED']);
    // They know it as sent, but it was a receipt that has told them.
    assert.deepEqual(await check(w, [sentAs(listed.instruction_id)]), { known: true, show_earlier: true, authority_epoch: '3' });
    await approveResume(f.checkerB, await proposeResume(w));
    await w.api.call('cancel_order', [next.order_id]); // it was accepted before this recovery
    assert.equal(await objection(w.gateway, c.notes, w.perimeter), null);
    await hear(r);
    await ask(r);
    assert.deepEqual([(await statement(r)).compared.state, c.processor.arrivals.length], ['MATCHED', 2]);
    await agrees(r);
  });

  test('more has left since the backup than the notes show at a time: a payment that left before all this and whose receipt was not listed stops the '
     + 'merchant before the next one leaves, and if nobody has declared a recovery, all of it is missing', async () => {
    const primary = await copyDatabase('vr_primary');
    const c = await link({ database: primary });
    c.processor.deposit(10_000n);
    await hear(c);
    const [known, forgotten] = [await pay(c, '1000'), await pay(c, '700')];
    await dispatched(c, known);
    const [silent, declared] = [await copyDatabase('vr_backup', primary), await copyDatabase('vr_backup', primary)];
    await dispatched(c, forgotten);
    await dropDatabase(primary);
    // So many players were asked after it.
    for (let i = 0; i < 150; i++) {
      const [id, key] = [crypto.randomUUID(), `send-${uid()}`];
      await c.notes.writeKey(id, key, null);
      await c.notes.useKey(id, key, { perimeter_id: c.w.perimeter, kind: 'REQUEST', epoch: '1' });
    }

    const r = await on(c, declared);
    const { w } = r;
    const [prov, f] = [await provisioner(declared), await financeFor(w.tenant, declared)];
    await recovers(prov, w);
    await approveResume(f.checkerB, await proposeResume(w));
    const next = await pay(r, '300');
    assert.equal((await dispatched(r, next)).refused?.message, LOST);
    assert.deepEqual([await lost(w, r.db), await turn(w)], [[`PAYMENT ${forgotten.instruction_id} 1/2`], 'provisioning BEGIN_RECOVERY 1']);
    await rejectsWith(w.api.call('cancel_order', [forgotten.order_id]), 'VR423', /may have been dispatched after it/);
    assert.deepEqual((await recovers(prov, w, c.notes.receipts.get(forgotten.instruction_id)!)).outcomes, ['RECONSTRUCTED']);
    await approveResume(f.checkerB, await proposeResume(w));
    await w.api.call('cancel_order', [next.order_id]); // it was accepted before this recovery
    assert.equal((await dispatched(r, await pay(r, '300'))).sent, true);
    await hear(r);
    await ask(r);
    assert.deepEqual([(await statement(r)).compared.state, c.processor.arrivals.length], ['MATCHED', 3]);
    await agrees(r);

    // On a copy about which nobody has said anything, all of that is missing, and the payment that has just left.
    const s = await on(c, silent);
    assert.equal(await objection(s.w.gateway, c.notes, s.w.perimeter), REASON);
    assert.deepEqual([(await lost(s.w, s.db)).length, await turn(s.w)], [152, 'provisioning BEGIN_RECOVERY 152']);
  });

  for (const kind of ['PAYMENT', 'REQUEST'] as const) {
    const what = kind === 'PAYMENT' ? 'a payment' : 'a request to a player';
    /** The primary, its standby, and something to send that both know. `go` sends it over an address that can lead to either. */
    const setting = async () => {
      const primary = await copyDatabase('vr_primary');
      const c = await link({ database: primary });
      c.processor.deposit(10_000n);
      await hear(c);
      const p = kind === 'PAYMENT' ? await pay(c, '1000') : await wants(c, '1000');
      const id = 'instruction_id' in p ? p.instruction_id : p.intent_id;
      const behind = await on(c, await copyDatabase('vr_backup', primary));
      const at = address(c);
      return { c, p, id, behind, at, go: (after: Parameters<typeof dispatched>[2]) =>
        ('instruction_id' in p ? dispatched(at.c, p, after) : asks(at.c, p, after)) };
    };

    test(`a standby takes over that does not know of the permission for ${what}: it does not leave`, async () => {
      const { c, id, behind, at, go } = await setting();
      const x = await go((s) => { if (s === 'authorized') at.leadsTo(behind); });
      assert.deepEqual([x.sent, x.state, x.refused], [false, kind === 'PAYMENT' ? 'PREPARED' : 'ACCEPTED', { code: 'VR423', message: LOST }]);
      assert.deepEqual([c.processor.arrivals.length, c.notes.keys.get(id)!.map((k) => k.used)], [0, [false]]);
      assert.deepEqual([(await control(behind.w, behind.db)).execution_state, await lost(behind.w, behind.db)], ['PAUSED', [`${kind} ${id} 1/1`]]);
    });

    test(`it takes over while ${what} is on its way: the sender says that it left, and the merchant is paused at once`, async () => {
      const { c, id, behind, at, go } = await setting();
      const x = await go((s) => { if (s === 'submitted') at.leadsTo(behind); });
      assert.deepEqual([x.sent, x.state, x.refused?.code], [true, kind === 'PAYMENT' ? 'PREPARED' : 'ACCEPTED', 'VR412']);
      assert.deepEqual([c.processor.arrivals.length, (await control(behind.w, behind.db)).execution_state, await lost(behind.w, behind.db)],
        [1, 'PAUSED', [`${kind} ${id} 1/1`]]);
    });

    test(`a recovery begins after the permission for ${what}: it does not leave`, async () => {
      const { c, id, go } = await setting();
      const prov = await provisioner(c.db.options.database);
      const x = await go(async (s) => { if (s === 'authorized') await prov.call('prov_begin_recovery', ['the primary is not what it was']); });
      assert.deepEqual([x.sent, x.state, x.refused], [false, 'DISPATCH_COMMITTED',
        { code: 'VR423', message: 'check_sends: VR423 a recovery has begun since the kernel permitted this' }]);
      assert.deepEqual([c.processor.arrivals.length, c.notes.keys.get(id)!.map((k) => k.used), await lost(c.w, c.db)], [0, [false], []]);
    });
  }

  test('a standby takes over that has never heard of the payment: it does not leave, and one that has left stops the merchant at once', async () => {
    const primary = await copyDatabase('vr_primary');
    const c = await link({ database: primary });
    c.processor.deposit(10_000n);
    await hear(c);
    const behind = await on(c, await copyDatabase('vr_backup', primary));
    const [stays, leaves] = [await pay(c, '1000'), await pay(c, '700')];
    const [one, two] = [address(c), address(c)];
    await assert.rejects(dispatched(one.c, stays, (s) => { if (s === 'authorized') one.leadsTo(behind); }), /is not in the scope of this login/);
    assert.deepEqual([c.processor.arrivals.length, await lost(behind.w, behind.db)], [0, [`PAYMENT ${stays.instruction_id} 1/1`]]);
    await rejectsWith(dispatched(two.c, leaves, (s) => { if (s === 'submitted') two.leadsTo(behind); }), 'VR403');
    assert.deepEqual([c.processor.arrivals.length, await lost(behind.w, behind.db)],
      [1, [stays, leaves].map((p) => `PAYMENT ${p.instruction_id} 1/1`).sort()]);
  });

  test('of two senders the one whose payment was committed last writes it down first: the loss is seen although the last note is known', async () => {
    const primary = await copyDatabase('vr_primary');
    const c = await link({ database: primary });
    c.processor.deposit(10_000n);
    await hear(c);
    const [first, second, third] = [await pay(c, '1000'), await pay(c, '700'), await pay(c, '400')];
    let backup = '';
    // While the first sender holds its permission, the standby falls behind and the second one is through.
    await dispatched(c, first, async (s) => {
      if (s !== 'authorized') return;
      backup = await copyDatabase('vr_backup', primary);
      assert.equal((await dispatched(c, second)).sent, true);
    });
    assert.deepEqual((await c.notes.lastLeft(c.w.perimeter, 10)).map((x) => x.id), [second, first].map((p) => p.instruction_id));
    const r = await on(c, backup);
    assert.equal((await dispatched(r, third)).refused?.message, LOST);
    assert.deepEqual([await lost(r.w, r.db), c.processor.arrivals.length], [[`PAYMENT ${second.instruction_id} 1/1`], 2]);
  });
});

describe('the notes are held against the books', { concurrency: 4 }, () => {
  test('books that have lost nothing know all that has left, whatever became of it, and nothing is written', async () => {
    const w = await merchantWorld();
    await prefund(w, '10000');
    const paid = await payout(w, { amount: '100' });
    const refused = await payout(w, { amount: '100' });
    const open = await payout(w, { amount: '100' });
    for (const p of [paid, refused, open]) await dispatch(w, p.instruction_id);
    await executed(w, paid.provider_execution_id, '100');
    await notExecuted(w, refused.provider_execution_id);
    const asked = await askPlayer(w);
    await w.gateway.call('dispatch_collection', [asked.intent_id, `send-${uid()}`]);
    assert.deepEqual([await orderState(paid.order_id), await orderState(refused.order_id)], ['EXECUTED', 'NOT_EXECUTED']);
    const before = await control(w);
    const left = [...[paid, refused, open].map((p) => sentAs(p.instruction_id)), sentAs(asked.intent_id, 'REQUEST')];
    // What is about to leave a second time is in the list twice.
    assert.deepEqual(await check(w, [...left, left[2]]), { known: true, show_earlier: false, authority_epoch: '1' });
    assert.deepEqual([await control(w), await lost(w)], [before, []]);
  });

  test('what was not sent by these books is lost, and so is what they never knew; shown again it is written once, and a stop from before '
     + 'keeps its reason', async () => {
    const w = await merchantWorld();
    await prefund(w, '10000');
    const [prepared, cancelled] = [await payout(w, { amount: '100' }), await payout(w, { amount: '100' })];
    await w.api.call('cancel_order', [cancelled.order_id]);
    const [accepted, withdrawn] = [await askPlayer(w), await askPlayer(w)];
    await w.api.call('cancel_collection', [withdrawn.intent_id]);
    const strange = crypto.randomUUID();
    await w.ops.call('pause_tenant', ['the bank is closed']);
    const { control_version: from } = await control(w);
    const all = [...[prepared.instruction_id, cancelled.instruction_id, strange].map((id) => sentAs(id)),
                 ...[accepted.intent_id, withdrawn.intent_id].map((id) => sentAs(id, 'REQUEST'))];
    const answer = (n: number, later: number) => (
      { known: false, show_earlier: true, authority_epoch: '1', lost: n, execution_state: 'PAUSED', control_version: from + later });
    assert.deepEqual(await check(w, all.slice(0, 2)), answer(2, 1));
    assert.deepEqual(await check(w, all.slice(0, 2)), answer(2, 1));
    assert.deepEqual(await check(w, [...all, all[0]]), answer(5, 2));
    assert.deepEqual(await control(w), { execution_state: 'PAUSED', paused_reason: `the bank is closed; ${REASON}`, control_version: from + 2 });
    assert.deepEqual(await lost(w), all.map((x) => `${x.kind} ${x.id} 1/1`).sort());
  });

  test('what these books know as sent through another account of the merchant did not leave through this one, and a payment is no request', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const p = await payout(w, { amount: '100' });
    await dispatch(w, p.instruction_id);
    const second = await anotherAccount(w);
    const x = await askPlayer(second);
    await second.gateway.call('dispatch_collection', [x.intent_id, `send-${uid()}`]);
    assert.deepEqual([(await check(w, [sentAs(p.instruction_id)])).known, (await check(second, [sentAs(x.intent_id, 'REQUEST')])).known], [true, true]);
    assert.deepEqual([(await check(second, [sentAs(p.instruction_id)])).lost, (await check(w, [sentAs(x.intent_id, 'REQUEST')])).lost,
                      (await check(w, [sentAs(p.instruction_id, 'REQUEST')])).lost, (await check(second, [sentAs(x.intent_id)])).lost], [1, 1, 1, 1]);
  });

  test('a proposal to resume from before the loss was noticed is void, and nobody makes another one, also if the gateway tells the books afterwards',
    async () => {
      const w = await merchantWorld();
      const f = await financeFor(w.tenant);
      const x = await askPlayer(w);
      await w.ops.call('pause_tenant', ['the bank is closed']);
      const p = await proposeResume(w);
      await check(w, [sentAs(x.intent_id, 'REQUEST')]);
      await rejectsWith(approveResume(f.checkerB, p), 'VR412', /control state changed after the proposal/);
      await rejectsWith(proposeResume(w), 'VR423', NOT_RESUMED);
      await w.gateway.call('record_collection_outcome', [x.intent_id, 'UNKNOWN']);
      assert.deepEqual(await check(w, [sentAs(x.intent_id, 'REQUEST')]), { known: true, show_earlier: true, authority_epoch: '1' });
      await rejectsWith(proposeResume(w), 'VR423', NOT_RESUMED);
    });

  test('only the gateway of the merchant shows its notes, only for its own account, and only as a list of sends', async () => {
    const [w, other] = [await merchantWorld(), await merchantWorld()];
    const one = sentAs(crypto.randomUUID());
    for (const k of [w.api, w.recon, w.evidence, w.ops]) await rejectsWith(k.call('check_sends', [w.perimeter, JSON.stringify([one])]), '42501');
    await rejectsWith(other.gateway.call('check_sends', [w.perimeter, JSON.stringify([one])]), 'VR403', /not in the caller's scope/);
    for (const left of [[], {}, null, Array.from({ length: 101 }, () => one)]) await rejectsWith(check(w, left), 'VR422', /1-100 sends at a time/);
    for (const left of ['x', null, { ...one, kind: 'REFUND' }, { ...one, id: one.id.toUpperCase() }, { ...one, epoch: 0 }, { ...one, epoch: '1.5' },
                        { ...one, note: 'x' }, { kind: one.kind, id: one.id }]) {
      await rejectsWith(check(w, [one, left]), 'VR422', /has a kind \(PAYMENT or REQUEST\), the id of what left and its epoch/);
    }
    // The next recovery gets an epoch above all of them, and that is the epoch of every merchant.
    for (const epoch of ['1000002', '9'.repeat(18)]) {
      await rejectsWith(check(w, [one, { ...one, epoch }]), 'VR422', /an epoch that is far ahead of these books/);
    }
    assert.deepEqual([(await control(w)).execution_state, (await control(other)).execution_state, await lost(w)], ['ACTIVE', 'ACTIVE', []]);
    // A loss stops the merchant whose gateway saw it. Nobody else is stopped by it or reads of it.
    await check(w, [one]);
    const seen = async (k: Kernel) => (await k.pool.query('SELECT 1 FROM vr.lost_send')).rowCount;
    assert.deepEqual([(await control(w)).execution_state, (await control(other)).execution_state, await seen(w.gateway), await seen(other.gateway)],
      ['PAUSED', 'ACTIVE', 1, 0]);
    for (const sql of ['UPDATE vr.lost_send SET sent_epoch = 2', 'DELETE FROM vr.lost_send', 'TRUNCATE vr.lost_send']) {
      await rejectsWith(admin.query(sql), 'VR500');
    }
  });

  test('two senders notice it at the same moment: it is written once', async () => {
    const w = await merchantWorld();
    const before = await control(w);
    const id = crypto.randomUUID();
    const first = await stopsAtCommit('gateway', w.tenant);
    const shown = first.k.call<Checked>('check_sends', [w.perimeter, JSON.stringify([sentAs(id)])]);
    await first.atCommit;
    const again = check(w, [sentAs(id)]);
    await waitsForLock(w.gateway);
    first.release();
    const at = before.control_version + 1;
    const answer = { known: false, show_earlier: true, authority_epoch: '1', lost: 1, execution_state: 'PAUSED', control_version: at };
    assert.deepEqual([await shown, await again], [answer, answer]);
    assert.deepEqual([await lost(w), (await control(w)).control_version], [[`PAYMENT ${id} 1/1`], at]);
  });
});

describe('what makes up for a loss', () => {
  test('another epoch alone does not, nor an inventory without the receipt of the payment, nor its receipt for another account; and the next recovery '
     + 'gets an epoch above every one that the notes name', async () => {
    const database = await copyDatabase('vr_backup');
    const db = adminFor(database);
    const w = await merchantWorld({ database });
    const [prov, f] = [await provisioner(database), await financeFor(w.tenant, database)];
    const second = await anotherAccount(w, { prov });
    await prefund(w, '1000');
    const p = await payout(w, { amount: '100' });
    await dispatch(w, p.instruction_id);
    // Whoever takes over may only have wanted to shut out the old primary.
    await prov.call('prov_advance_epoch');
    const [payment, request, later] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const named = [sentAs(p.instruction_id), sentAs(payment), sentAs(request, 'REQUEST'), sentAs(later, 'REQUEST', 6)];
    const answer = await check(w, named);
    assert.deepEqual([answer.known, answer.lost, await lost(w, db)],
      [false, 3, [`PAYMENT ${payment} 1/2`, `REQUEST ${request} 1/2`, `REQUEST ${later} 6/2`]]);
    await prov.call('prov_advance_epoch');
    assert.equal(await turn(w), 'provisioning BEGIN_RECOVERY 3');
    await rejectsWith(proposeResume(w), 'VR423', NOT_RESUMED);

    // For a request to a player the beginning of a recovery is enough: the processor is asked about all of them.
    assert.deepEqual([await recovers(prov, w), await turn(w)], [{ epoch: 7, outcomes: [] }, 'provisioning BEGIN_RECOVERY 1']);
    await rejectsWith(proposeResume(w), 'VR423', NOT_RESUMED);
    assert.deepEqual([await recovers(prov, w, receiptOf(second, payment)), await turn(w)],
      [{ epoch: 8, outcomes: ['MISSING_IDENTITY'] }, 'provisioning BEGIN_RECOVERY 1']);
    assert.deepEqual([await recovers(prov, w, receiptOf(w, payment)), await turn(w)],
      [{ epoch: 9, outcomes: ['MISSING_IDENTITY'] }, 'operations PROPOSE 0']);
    await approveResume(f.checkerB, await proposeResume(w));
    // The notes go on naming it all, and that says nothing about the books any more.
    assert.deepEqual(await check(w, named), { known: true, show_earlier: true, authority_epoch: '9' });
    assert.deepEqual([(await control(w, db)).execution_state, (await lost(w, db)).length], ['ACTIVE', 3]);
  });

  test('a request is shown while a recovery is being declared: the check waits for it, has nothing to say, and tells the epoch of after it', async () => {
    const database = await copyDatabase('vr_backup');
    const w = await merchantWorld({ database });
    const gate = await stopsAtCommit('provisioning', null, null, database);
    const declared = gate.k.call('prov_begin_recovery', ['two at the same moment']);
    await gate.atCommit;
    const shown = check(w, [sentAs(crypto.randomUUID(), 'REQUEST')]);
    await waitsForLock(w.gateway);
    gate.release();
    await declared;
    assert.deepEqual([await shown, await lost(w, adminFor(database))], [{ known: true, show_earlier: true, authority_epoch: '2' }, []]);
  });

  test('among many receipts that of a payment is looked up, what is lost is not read again for every payment that waits, and once the merchant has '
     + 'resumed nobody reads it', async (t) => {
    const database = await copyDatabase('vr_backup');
    const db = adminFor(database);
    const reads = new Reads();
    const w = await merchantWorld({ database, poolMax: 1, options: reads.options });
    const [prov, f] = [await provisioner(database), await financeFor(w.tenant, database)];
    await prefund(w, '1000');
    for (let i = 0; i < 20; i++) await payout(w, { amount: '10' });
    const payment = crypto.randomUUID();
    await check(w, [sentAs(payment), ...Array.from({ length: 99 }, () => sentAs(crypto.randomUUID(), 'REQUEST'))]);
    const { recovery_id } = await prov.call<{ recovery_id: string }>('prov_begin_recovery', ['a long gap']);
    // They stand before that of the payment, and their names come before its name: whoever goes through them meets it last.
    const others = 1500;
    await db.query(`INSERT INTO vr.recovery_receipt (recovery_id, tenant_id, book_id, perimeter_id, receipt_ref, order_id, instruction_id,
                                                     provider_execution_id, amount, payload_digest, authorization_epoch, outcome, payload_hash)
                    SELECT $1, $2, $3, $4, 'another:' || n, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 100, $5, 1, 'ALREADY_RECORDED', $5
                      FROM generate_series(1, $6::int) n`, [recovery_id, w.tenant, w.book, w.perimeter, sha('another'), others]);
    await w.recon.call('reconstruct_dispatch', Object.fromEntries(Object.entries(receiptOf(w, payment)).map(([k, v]) => [`p_${k}`, v])));
    await db.query('VACUUM ANALYZE vr.recovery_receipt');
    await prov.call('prov_complete_recovery_inventory', [recovery_id, others + 1]);

    reads.counting = true;
    const p = await proposeResume(w);
    await w.ops.call('work_queue');
    reads.counting = false;
    const of = (table: string) => [...reads.most].filter(([what, n]) => what.endsWith(` ${table}`) && n > 0).map(([what, n]) => `${what} ${n}`);
    t.diagnostic([...of('lost_send'), ...of('recovery_receipt')].join(', '));
    assert.ok((reads.most.get('propose_resume recovery_receipt') ?? 0) < 10, 'whoever resumes reads all receipts for each payment that was lost');
    assert.ok((reads.most.get('work_queue lost_send') ?? 0) < 1000, 'the queue reads all that was lost for each payment that waits');
    await approveResume(f.checkerB, p);
    reads.most.clear();
    reads.counting = true;
    await w.ops.call('work_queue');
    await w.api.call('merchant_work');
    reads.counting = false;
    assert.deepEqual([[...reads.commands].sort(), of('lost_send')], [['merchant_work', 'propose_resume', 'work_queue'], []]);
  });
});
