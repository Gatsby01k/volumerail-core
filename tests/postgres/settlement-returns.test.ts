// A settlement that came back (0062). The merchant's bank did not take it, and the processor's statement shows the credit. Two people in
// finance decide, the money is the merchant's again, and what had arrived stays arrived.
//   - Until they decide, the line waits and stops nothing. If they reject the evidence, nothing explains it, and the book stops.
//   - What arrived and what came back are together at most what was sent, whatever comes first and whatever happens at once.
//   - A reference of the processor is counted once: as a return, as funds of the merchant or as the return of a payment.
//   - What a restore has lost comes back from the receipt of the settlement and from the statement.
//
// The case and its two people are those of a returned payment: payment-reversals.test.ts holds the rules that both share.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, adminFor, anotherAccount, approveBatch, approveBatchReconstruction, approveDestination, approveUnfreeze,
  assertBookIntegrity, batchFacts, collect, commitBatch, commitSettlement, compareStatement, copyDatabase, dropDatabase,
  executedPayout, exportStatement, financeFor, merchantWorld, nonZero, observe, outboxTypes, prefund, proposeBatch,
  proposeBatchReconstruction, proposeUnfreeze, provisioner, rejectsWith, reportReturn, reportSettlementReturn, resume,
  returnSettlement, row, scalar, settle, settleBatch, settlementDestination, settlementFinance, settlementReceipt, uid, worldIn,
  type BookOfWork, type Compared, type FinancePair, type MerchantWork, type MerchantWorld, type Proposed, type Settlement,
  type SettlementReturn, type StatementLine,
} from './harness.ts';

const propose = (k: Kernel, c: Pick<SettlementReturn, 'reversal_id'>, ttl = 600): Promise<Proposed> =>
  k.call<Proposed>('propose_payment_reversal', [c.reversal_id, 'the bank did not take the settlement', ttl]);
const approve = (k: Kernel, p: Proposed) =>
  k.call<{ state: string; returned_total: string; outstanding: string }>('approve_payment_reversal', [p.proposal_id, p.payload_digest]);
const reject = (k: Kernel, c: Pick<SettlementReturn, 'reversal_id'>) =>
  k.call<{ state: string; froze: boolean }>('reject_reversal_evidence', [c.reversal_id, 'the bank shows this money']);
async function received(w: MerchantWorld, obligation: string, amount: string): Promise<void> {
  const { receipt_id } = await w.recon.call<{ receipt_id: string }>('register_bank_receipt',
    [await observe(w, { source: 'BANK', assertion: 'BANK_CREDIT', amount, movementRef: `bank-${uid()}` })]);
  await w.recon.call('allocate_receipt', [receipt_id, obligation, amount, `alloc-${uid()}`]);
}
const batchOf = (s: Pick<Settlement, 'batch_id'>, db = admin) => row<{ state: string; arrived: string; back: string }>(
  'SELECT state, discharged_total::text AS arrived, returned_total::text AS back FROM vr.settlement_batch WHERE batch_id = $1', [s.batch_id], db);
const restriction = (w: MerchantWorld) => scalar<string>('SELECT restriction_state FROM vr.book WHERE book_id = $1', [w.book]);
/** What a comparison says of the lines that nothing explains, and whether the book goes on. */
const says = async (w: MerchantWorld, c: Compared) => [c.state, c.waiting, c.new_breaks, await restriction(w)];

const credit = (movement_ref: string, amount: string): StatementLine =>
  ({ movement_ref, event_type: 'PREFUND_RECEIPT', direction: 'CREDIT', amount });
const left = (s: Settlement, amount: string): StatementLine =>
  ({ movement_ref: `out-${uid()}`, event_type: 'SETTLEMENT', direction: 'DEBIT', amount, related_ref: s.obligation_id });
const cameBack = (movement_ref: string, s: Settlement, amount: string): StatementLine =>
  ({ movement_ref, event_type: 'SETTLEMENT_REVERSAL', direction: 'CREDIT', amount, related_ref: s.obligation_id });

/** A merchant with money in its account, two people in finance, and the line of the statement that shows the money. */
async function world(amount = '1000'): Promise<{ w: MerchantWorld; f: FinancePair; funds: StatementLine }> {
  const w = await merchantWorld();
  const funds = credit(`prefund-${uid()}`, amount);
  await w.recon.call('recognize_prefund', [await observe(w, { assertion: 'PREFUND_RECEIPT', amount, movementRef: funds.movement_ref })]);
  return { w, f: await financeFor(w.tenant), funds };
}

describe('a settlement that came back', () => {
  test('its line waits for two people and stops nothing; then the money is the merchant\'s again and can be sent to the bank once more', async () => {
    const { w, f, funds } = await world();
    const s = await commitSettlement(w, '400');
    const back = `back-${uid()}`;
    const shown = [funds, left(s, '400'), cameBack(back, s, '400')];
    const c = await reportSettlementReturn(w, s.obligation_id, '400', { movementRef: back });
    assert.deepEqual([c.state, c.debit_class, c.obligation_id, c.amount, c.replayed], ['VALIDATING', 'SETTLEMENT', s.obligation_id, '400', false]);
    assert.deepEqual(await says(w, await compareStatement(w, await exportStatement(w, shown))), ['BREAKS', 1, 0, 'OPEN']);
    assert.deepEqual(await nonZero(w.book), { P100: 600n, P140: 400n, M200: 600n, M240: 400n }, 'nothing is posted before they decide');

    const posted = await approve(f.checkerB, await propose(f.makerA, c));
    assert.deepEqual([posted.state, posted.returned_total, posted.outstanding], ['POSTED', '400', '0']);
    assert.deepEqual(await nonZero(w.book), { P100: 1000n, M200: 1000n });
    assert.deepEqual(await batchOf(s), { state: 'FAILED_PROVEN', arrived: '0', back: '400' });
    assert.deepEqual((await outboxTypes(w.tenant, s.batch_id)).slice(-2), ['settlement_batch.return_reported', 'settlement_batch.return_posted']);
    assert.deepEqual(await says(w, await compareStatement(w, await exportStatement(w, shown))), ['MATCHED', 0, 0, 'OPEN']);

    const again = await commitSettlement(w, '1000');
    await received(w, again.obligation_id, '1000');
    assert.deepEqual([await nonZero(w.book), (await batchOf(again)).state], [{}, 'RECEIVED']);
    await assertBookIntegrity(w.book);
  });

  test('what arrived stays arrived, whichever came first', async () => {
    for (const first of ['receipt', 'return']) {
      const { w, f } = await world();
      const b = await settleBatch(w, (await settlementDestination(w)).destination_id, ['600', '400']);
      const [x, y] = b.lines.map((l) => l.obligation_id) as [string, string];
      const steps = [() => received(w, x, '600'), async () => { await returnSettlement(w, f, y, '400'); }];
      for (const step of first === 'receipt' ? steps : steps.reverse()) await step();
      assert.deepEqual(await batchOf(b), { state: 'FAILED_PROVEN', arrived: '600', back: '400' }, first);
      assert.deepEqual(await nonZero(w.book), { P100: 400n, M200: 400n }, first);
      await assertBookIntegrity(w.book);
    }
  });

  test('never more comes back than is on its way, and never more arrives', async () => {
    const { w, f } = await world();
    const s = await commitSettlement(w, '500');
    await commitSettlement(w, '300'); // on its way as well, and none of its money is this one's
    await received(w, s.obligation_id, '200');
    await rejectsWith(reportSettlementReturn(w, s.obligation_id, '301'), 'VR412', /more would have come back than is on its way .*of 500, 200 arrived and 0/);
    const open = await reportSettlementReturn(w, s.obligation_id, '100');
    await rejectsWith(reportSettlementReturn(w, s.obligation_id, '201'), 'VR412', /200 arrived and 100 is already reported as returned/);
    await approve(f.checkerB, await propose(f.makerA, open));
    assert.deepEqual(await batchOf(s), { state: 'PARTIAL', arrived: '200', back: '100' });
    await rejectsWith(received(w, s.obligation_id, '201'), 'VR412', /exceeds the remaining obligation 200/);
    await received(w, s.obligation_id, '200');
    assert.deepEqual(await batchOf(s), { state: 'FAILED_PROVEN', arrived: '400', back: '100' });
    await rejectsWith(reportSettlementReturn(w, s.obligation_id, '1'), 'VR412', /more would have come back/);
    await assertBookIntegrity(w.book);
  });

  test('one credit is counted once: as the return of a settlement, as funds of the merchant, or as the return of a payment', async () => {
    const { w, f } = await world('2000');
    const [s, p] = [await commitSettlement(w, '500'), await executedPayout(w, '500')];
    const back = `back-${uid()}`;
    const asFunds = async () => w.recon.call('recognize_prefund',
      [await observe(w, { assertion: 'PREFUND_RECEIPT', amount: '500', movementRef: back })]);
    const c = await reportSettlementReturn(w, s.obligation_id, '500', { movementRef: back });
    await rejectsWith(asFunds(), 'VR412', /reported as the return of a debit .*that case is decided first/);
    await rejectsWith(reportReturn(w, p, { movementRef: back }), 'VR409', /reports this credit with different facts/);
    await rejectsWith(reportSettlementReturn(w, s.obligation_id, '400', { movementRef: back }), 'VR409', /with different facts/);
    await approve(f.checkerB, await propose(f.makerA, c));
    await rejectsWith(asFunds(), 'VR409', /already recorded with different facts/);
    await rejectsWith(reportReturn(w, p, { movementRef: back }), 'VR409', /with different facts/);
    const twice = await reportSettlementReturn(w, s.obligation_id, '500', { movementRef: back, source: 'CALLBACK' });
    assert.deepEqual([twice.reversal_id, twice.state], [c.reversal_id, 'POSTED'], 'another message about the same credit is evidence for the same case');

    // The other way round: what the books have as something else is no return of a settlement.
    const other = await commitSettlement(w, '100');
    const { movementRef } = await collect(w, '100');
    await rejectsWith(reportSettlementReturn(w, other.obligation_id, '100', { movementRef }), 'VR409', /already recorded with different facts/);
    const returned = `back-${uid()}`;
    await reportReturn(w, p, { amount: '100', movementRef: returned });
    await rejectsWith(reportSettlementReturn(w, other.obligation_id, '100', { movementRef: returned }), 'VR409', /with different facts/);
    await assertBookIntegrity(w.book);
  });

  test('if the bank shows the money after all, nobody posts the return, and the line that nothing explains stops the book', async () => {
    const { w, f, funds } = await world();
    const s = await commitSettlement(w, '500');
    await commitSettlement(w, '500'); // on its way as well, and none of its money is this one's
    const back = `back-${uid()}`;
    const c = await reportSettlementReturn(w, s.obligation_id, '500', { movementRef: back });
    const p = await propose(f.makerA, c);
    assert.deepEqual(await says(w, await compareStatement(w, await exportStatement(w, [funds, left(s, '500'), cameBack(back, s, '500')]))),
      ['BREAKS', 1, 0, 'OPEN']);
    await received(w, s.obligation_id, '500');
    await rejectsWith(approve(f.checkerB, p), 'VR412', /the bank has received 500 of 500 since/);
    const r = await reject(f.checkerB, c);
    assert.deepEqual([r.state, r.froze, await restriction(w)], ['REJECTED_EVIDENCE', true, 'FROZEN']);
    assert.equal((await outboxTypes(w.tenant, s.batch_id)).at(-1), 'settlement_batch.return_rejected');
    assert.deepEqual(await nonZero(w.book), { P140: 500n, M240: 500n });
    await assertBookIntegrity(w.book);
  });

  test('a callback only reports it: two people in finance decide once the statement shows it, and nobody else', async () => {
    const { w, f } = await world();
    const s = await commitSettlement(w, '300');
    const back = `back-${uid()}`;
    const told = await reportSettlementReturn(w, s.obligation_id, '300', { movementRef: back, source: 'CALLBACK' });
    assert.equal(told.state, 'REPORTED');
    await rejectsWith(propose(f.makerA, told), 'VR412', /statement does not show this return yet/);
    const c = await reportSettlementReturn(w, s.obligation_id, '300', { movementRef: back });
    assert.deepEqual([c.reversal_id, c.state], [told.reversal_id, 'VALIDATING']);
    const p = await propose(f.makerA, c);
    for (const k of [f.makerA, f.makerA2]) await rejectsWith(approve(k, p), 'VR428', /different people/);

    const stranger = await merchantWorld();
    const theirs = await financeFor(stranger.tenant);
    await rejectsWith(propose(theirs.makerA, c), 'VR403', /not in the caller's scope/);
    await rejectsWith(approve(theirs.checkerB, p), 'VR403', /not in the caller's scope/);
    await rejectsWith(reportSettlementReturn(stranger, s.obligation_id, '300'), 'VR412', /a settlement that this ledger does not hold/);
    const evidence = await observe(w, { source: 'STATEMENT', assertion: 'SETTLEMENT_REVERSAL', amount: '1', relatedMovementRef: s.obligation_id,
                                        movementRef: `back-${uid()}` });
    await rejectsWith(stranger.recon.call('report_settlement_reversal', [evidence]), 'VR403', /observation is not in the caller's scope/);
    for (const k of [w.api, w.ops, w.evidence, w.gateway, f.makerA]) await rejectsWith(k.call('report_settlement_reversal', [evidence]), '42501');
    // The merchant reads the case and what it is about, and not who in finance decides.
    const seen = (k: Kernel) => k.pool.query('SELECT obligation_id, amount::text FROM vr.payment_reversal');
    assert.deepEqual([(await seen(w.api)).rows, (await seen(stranger.api)).rows], [[{ obligation_id: s.obligation_id, amount: '300' }], []]);
    await approve(f.checkerB, p);
    await rejectsWith(approve(f.checkerB, p), 'VR409', /already consumed/);
    await assertBookIntegrity(w.book);
  });

  test('a return names a settlement of its own account', async () => {
    const { w } = await world();
    const { w: stranger } = await world();
    const second = await anotherAccount(w);
    await prefund(second, '1000');
    const [s, ...others] = [await commitSettlement(w, '300'), await commitSettlement(second, '300'), await commitSettlement(stranger, '300')];
    for (const ref of [s!.batch_id, `out-${uid()}`, ...others.map((x) => x.obligation_id)]) {
      await rejectsWith(reportSettlementReturn(w, ref, '300'), 'VR412', /a settlement that this ledger does not hold/);
    }
    // Before the settlement is committed there is nothing on its way that could come back.
    const fin = await settlementFinance(w);
    const p = await proposeBatch(fin.makerA, w.book, (await settlementDestination(w)).destination_id, ['100']);
    await approveBatch(fin.checkerB, p);
    await rejectsWith(reportSettlementReturn(w, p.proposal_id, '100'), 'VR412', /does not hold/);
    for (const x of [w, second]) await assertBookIntegrity(x.book);
  });
});

describe('what is outstanding after a part came back', () => {
  test('the merchant, the queue of operations and what is announced as late name the same amount, and nothing once all is decided', async () => {
    const { w, f } = await world();
    const fin = await settlementFinance(w);
    const p = await proposeBatch(fin.makerA, w.book, (await settlementDestination(w)).destination_id, ['60', '40'],
                                 { dueAt: new Date(Date.now() - 3_600_000) });
    await approveBatch(fin.checkerB, p);
    const b = await commitBatch(w.ops, p.proposal_id, p.payload_digest);
    const [x, y] = b.lines.map((l) => l.obligation_id) as [string, string];
    await received(w, x, '50');
    const c = await reportSettlementReturn(w, y, '15');
    const named = async () => {
      const { books: [m] } = await w.api.call<{ books: MerchantWork[] }>('merchant_work', []);
      const { books: [q] } = await w.ops.call<{ books: BookOfWork[] }>('work_queue', []);
      const { books: [late] } = await w.recon.call<{ books: { overdue: Record<string, { count: number; amount: string }> }[] }>(
        'check_overdue_work', []);
      return {
        merchant: m!.settlements.map((s) => [s.total, s.arrived, s.returned, s.outstanding, s.overdue]),
        operations: q!.items.filter((i) => i.queue === 'SETTLEMENT').map((i) => [i.amount, i.next_action]),
        returns: q!.items.filter((i) => i.queue === 'RETURN').map((i) => [i.subject_id, i.amount, i.next_action, i.facts.obligation_id]),
        late: [late!.overdue.SETTLEMENT!.count, late!.overdue.SETTLEMENT!.amount],
      };
    };
    assert.deepEqual(await named(), { merchant: [['100', '50', '0', '50', true]], operations: [['50', 'INVESTIGATE']],
                                      returns: [[c.reversal_id, '15', 'PROPOSE', y]], late: [1, '50'] });
    await approve(f.checkerB, await propose(f.makerA, c));
    assert.deepEqual(await named(), { merchant: [['100', '50', '15', '35', true]], operations: [['35', 'INVESTIGATE']], returns: [], late: [1, '35'] });
    await returnSettlement(w, f, y, '25');
    await returnSettlement(w, f, x, '10');
    assert.deepEqual(await named(), { merchant: [], operations: [], returns: [], late: [0, '0'] });
    await assertBookIntegrity(w.book);
  });
});

describe('at the same time', () => {
  test('two reports, two approvals and a receipt of the bank never count one sum twice', async () => {
    const { w, f } = await world('5000');
    for (let i = 0; i < 4; i++) {
      const s = await commitSettlement(w, '1000');
      const reports = await settle([reportSettlementReturn(w, s.obligation_id, '600'), reportSettlementReturn(w, s.obligation_id, '600')]);
      assert.deepEqual([reports.ok.length, reports.errors.map((e) => e.code)], [1, ['VR412']]);
      const c = reports.ok[0]!;
      const [a, b] = [await propose(f.makerA, c), await propose(f.makerA, c)];
      const race = await settle<unknown>([approve(f.checkerB, a), received(w, s.obligation_id, '500'), approve(f.checkerB, b)]);
      assert.deepEqual([race.ok.length, race.errors.map((e) => e.code)], [1, ['VR412', 'VR412']]);
      const { arrived, back } = await batchOf(s);
      assert.ok((arrived === '500' && back === '0') || (arrived === '0' && back === '600'), `arrived ${arrived}, came back ${back}`);
      if (back === '0') assert.equal((await reject(f.checkerB, c)).state, 'REJECTED_EVIDENCE');
    }
    await assertBookIntegrity(w.book);
  });
});

describe('what the tables refuse, whoever writes', () => {
  test('a total without its case, a case without its settlement, and one whose money the books do not count', async () => {
    const { w, f } = await world();
    const s = await commitSettlement(w, '500');
    /** One transaction of somebody who has the whole database. */
    const write = async (...changes: string[]) => {
      const client = await admin.connect();
      try {
        await client.query('BEGIN');
        for (const sql of changes) await client.query(sql);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    };
    const line = (change: string) => `UPDATE vr.obligation SET ${change} WHERE obligation_id = '${s.obligation_id}'`;
    const batch = (change: string) => `UPDATE vr.settlement_batch SET ${change} WHERE batch_id = '${s.batch_id}'`;
    const unmatched = (returned: number, posted: number, without: string) => new RegExp(
      `does not match its posted returns \\(returned ${returned}, posted ${posted}, without their external movement: ${without}\\)`);
    await rejectsWith(write(line('returned_total = 501')), '23514', /"obligation_outstanding"/);
    await rejectsWith(write(line('returned_total = 500')), '23514', /"obligation_returned"/);
    for (const change of [line('returned_total = 100'), batch('returned_total = 100')]) {
      await rejectsWith(write(change), 'VR500', /does not match its approved lines, their discharges and their returns/);
    }
    await rejectsWith(write(line('returned_total = 100'), batch('returned_total = 100')), 'VR500', unmatched(100, 0, 'none'));
    await rejectsWith(write(line(`returned_total = 500, state = 'RETURNED'`), batch(`returned_total = 500, state = 'FAILED_PROVEN'`)),
      'VR500', unmatched(500, 0, 'none'));

    const c = await reportSettlementReturn(w, s.obligation_id, '100');
    const of = /"payment_reversal_of"/;
    const p = await executedPayout(w, '100');
    const copy = (change: Record<string, unknown>) => admin.query(
      `INSERT INTO vr.payment_reversal SELECT (jsonb_populate_record(r, jsonb_build_object('reversal_id', gen_random_uuid(),
         'movement_ref', 'back-' || gen_random_uuid()) || $2::jsonb)).* FROM vr.payment_reversal r WHERE r.reversal_id = $1`,
      [c.reversal_id, JSON.stringify(change)]);
    const { instruction_id } = await row<{ instruction_id: string }>('SELECT instruction_id FROM vr.execution_instruction WHERE order_id = $1', [p.order_id]);
    for (const change of [{ obligation_id: null }, { order_id: p.order_id, instruction_id }, { debit_class: 'EXCEPTION' },
                          { debit_class: 'EXECUTION', order_id: p.order_id, instruction_id }]) {
      await rejectsWith(copy(change), '23514', of);
    }
    // Posted past the command: once uncounted by the settlement, and once without the movement of its credit.
    const proposal = await propose(f.makerA, c);
    const j13 = await scalar('SELECT source_journal_id FROM vr.obligation WHERE obligation_id = $1', [s.obligation_id]);
    const posted = `UPDATE vr.payment_reversal SET state = 'POSTED', proposal_id = '${proposal.proposal_id}', journal_id = '${j13}',
                      decided_at = now() WHERE reversal_id = '${c.reversal_id}'`;
    await rejectsWith(write(posted), 'VR500', unmatched(0, 100, c.reversal_id));
    await rejectsWith(write(posted, line('returned_total = 100'), batch('returned_total = 100')), 'VR500', unmatched(100, 100, c.reversal_id));
    await approve(f.checkerB, proposal);
    await rejectsWith(write(line('returned_total = 99')), 'VR500', /neither a discharge nor a return can be undone/);
    await assertBookIntegrity(w.book);
  });
});

/** What is left when the primary is lost: a backup from before a settlement was approved or before it was committed, the receipt of the
 *  settlement and finance's records of it. On the primary the bank had sent its first line back. */
async function restored(before: 'approval' | 'commitment') {
  const primary = await copyDatabase('vr_primary');
  const m = await merchantWorld({ database: primary });
  const f = await financeFor(m.tenant, primary);
  await prefund(m, '1000');
  const d = await approveDestination(m, f);
  let backup = before === 'approval' ? await copyDatabase('vr_backup', primary) : null;
  const p = await proposeBatch(f.makerA, m.book, d.destination_id, ['300', '200']);
  await approveBatch(f.checkerB, p);
  backup ??= await copyDatabase('vr_backup', primary);
  await commitBatch(m.ops, p.proposal_id, p.payload_digest);
  const [receipt, facts] = [await settlementReceipt(adminFor(primary), p.proposal_id), await batchFacts(adminFor(primary), p.proposal_id)];
  const back = `back-${uid()}`;
  await returnSettlement(m, f, receipt.p_obligation_ids[0]!, '300', { movementRef: back });
  const books = await nonZero(m.book, adminFor(primary));
  assert.deepEqual(books, { P100: 800n, P140: 200n, M200: 800n, M240: 200n });
  await dropDatabase(primary);

  const prov = await provisioner(backup);
  const { recovery_id } = await prov.call<{ recovery_id: string }>('prov_begin_recovery', ['primary lost; restored from the last backup']);
  return { db: adminFor(backup), w: await worldIn(m, backup), f: await financeFor(m.tenant, backup), receipt, facts, back, books,
           inventory: () => prov.call('prov_complete_recovery_inventory', [recovery_id, 1]) };
}

describe('after a restore', () => {
  test('the settlement comes back from its receipt, and what the bank had sent back from the statement', async () => {
    const { db, w, f, receipt, back, books, inventory } = await restored('commitment');
    const evidence = await observe(w, { source: 'STATEMENT', assertion: 'SETTLEMENT_REVERSAL', amount: '300', movementRef: back,
                                        relatedMovementRef: receipt.p_obligation_ids[0]! });
    const heard = () => w.recon.call<{ outcome: string; result?: { reversal_id: string; state: string } }>('recognize_observation', [evidence]);
    assert.equal((await heard()).outcome, 'WAITS', 'the ledger does not hold the settlement yet');
    await w.recon.call('reconstruct_settlement', receipt);
    const { outcome, result } = await heard();
    assert.deepEqual([outcome, result!.state], ['ACTED', 'VALIDATING']);
    await inventory();
    await resume(w, f);
    await approve(f.checkerB, await propose(f.makerA, result!));
    assert.deepEqual(await nonZero(w.book, db), books);
    assert.deepEqual(await batchOf({ batch_id: receipt.p_batch_id }, db), { state: 'COMMITTED', arrived: '0', back: '300' });
    await assertBookIntegrity(w.book, db);
  });

  test('two people put back a settlement that the backup lacked, and all of it may have come back: then the account is opened again', async () => {
    const { db, w, f, receipt, facts, inventory } = await restored('approval');
    const found = await w.recon.call<{ outcome: string; receipt_id: string; book_frozen: boolean }>('reconstruct_settlement', receipt);
    assert.deepEqual([found.outcome, found.book_frozen], ['MISSING_IDENTITY', true]);
    await inventory();
    await resume(w, f);
    await approveBatchReconstruction(f.checkerB, await proposeBatchReconstruction(f.makerA, found.receipt_id, facts));
    for (const [i, amount] of receipt.p_amounts.entries()) await returnSettlement(w, f, receipt.p_obligation_ids[i]!, amount);
    assert.deepEqual(await batchOf({ batch_id: receipt.p_batch_id }, db), { state: 'FAILED_PROVEN', arrived: '0', back: '500' });
    assert.equal((await approveUnfreeze(f.checkerB, await proposeUnfreeze(w))).restriction_state, 'OPEN');
    assert.deepEqual(await nonZero(w.book, db), { P100: 1000n, M200: 1000n });
    await assertBookIntegrity(w.book, db);
  });
});
