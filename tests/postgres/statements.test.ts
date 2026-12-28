// The statement of a period and its reconciliation with the books (0043). An export of the processor's account is stored as
// it came, complete or not. The comparison goes both ways: a line that the books do not have, a line that they have
// otherwise, and a recorded movement that no statement shows. It changes no journal and no payment. What it finds anew
// freezes the perimeter, and a statement with a hole never says that everything matches.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  admin, approveUnfreeze, assertBookIntegrity, bound, collect, collectionFee, collectionStatement, commitSettlement,
  compareStatement, correctedPrefund, dbTime, debitStatement, dispatch, executed, executedPayout, exportStatement, feeStatement,
  financeFor, merchantWorld, nonZero, observe, outboxTypes, payout, payoutFee, prefund, proposeReturn, proposeUnfreeze,
  rejectsWith, row, scalar, settle, sha, stopsAtCommit, uid, uuid, waitsForLock,
  type BookExposure, type Compared, type ControlProposal, type ExportInput, type FinancePair,
  type MerchantWorld, type Proposed, type StatementLine,
} from './harness.ts';

const line = (movement_ref: string, event_type: string, direction: StatementLine['direction'], amount: string,
              o: Partial<StatementLine> = {}): StatementLine => ({ movement_ref, event_type, direction, amount, ...o });
/** Money that the merchant funded, and its line in a statement that is right. */
async function funded(w: MerchantWorld, amount: string): Promise<StatementLine> {
  const movementRef = `prefund-${uid()}`;
  await w.recon.call('recognize_prefund', [await observe(w, { assertion: 'PREFUND_RECEIPT', amount, movementRef })]);
  return line(movementRef, 'PREFUND_RECEIPT', 'CREDIT', amount);
}
/** A debit that no payment explains. */
async function disputed(w: MerchantWorld, amount: string, movementRef = `exec-${uid()}`): Promise<StatementLine> {
  const execution = uuid();
  await executed(w, execution, amount, { movementRef, source: 'STATEMENT' });
  return line(movementRef, 'EXECUTED', 'DEBIT', amount, { related_ref: execution });
}
async function received(w: MerchantWorld, obligation: string, amount: string): Promise<void> {
  const obs = await observe(w, { source: 'BANK', assertion: 'BANK_CREDIT', amount, movementRef: `bank-${uid()}` });
  const { receipt_id } = await w.recon.call<{ receipt_id: string }>('register_bank_receipt', [obs]);
  await w.recon.call('allocate_receipt', [receipt_id, obligation, amount, `alloc-${uid()}`]);
}
type Break = Record<'kind' | 'movement_ref', string> & Record<string, string | number | boolean | null>;
/** The breaks of a comparison: only the columns that say something, in the order of their movements. */
const breaksOf = async (c: Pick<Compared, 'comparison_id'>): Promise<Partial<Break>[]> => (await admin.query<{ b: Break }>(
  `SELECT jsonb_strip_nulls(to_jsonb(b) - ARRAY['comparison_id', 'break_no', 'tenant_id']) AS b FROM vr.statement_break b
    WHERE comparison_id = $1 ORDER BY kind, line_no, movement_ref`, [c.comparison_id])).rows.map((r) => r.b);
const outcome = (c: Compared) => [c.state, c.gaps, c.breaks, c.new_breaks, c.froze, c.replayed];
const MATCHED = ['MATCHED', [], 0, 0, false, false];
const restriction = (w: MerchantWorld) => row<{ restriction_state: string; restriction_reason: string | null }>(
  'SELECT restriction_state, restriction_reason FROM vr.book WHERE book_id = $1', [w.book]);
const OPEN = { restriction_state: 'OPEN', restriction_reason: null };
const frozenFor = (restriction_reason: string) => ({ restriction_state: 'FROZEN', restriction_reason });
const count = (table: string, w: MerchantWorld) =>
  scalar<number>(`SELECT count(*)::int FROM vr.${table} WHERE tenant_id = $1`, [w.tenant]);
const unfreeze = async (w: MerchantWorld, f: FinancePair) => approveUnfreeze(f.checkerB, await proposeUnfreeze(w));
const exposed = async (w: MerchantWorld) =>
  ((await proposeUnfreeze(w)) as ControlProposal<BookExposure>).exposure.statements!;
const correct = async (f: FinancePair, what: 'prefund' | 'collection' | 'fee' | 'debit', args: unknown[]) => {
  const p = await f.makerA.call<Proposed>(`propose_${what}_correction`, args);
  await f.checkerB.call(`approve_${what}_correction`, [p.proposal_id, p.payload_digest]);
};
const REASON = 'the statement shows another amount';
/** When payments stop without another statement (0044), by the kernel's own limit. */
const fourDaysAfter = (iso: string) => new Date(Date.parse(iso) + 4 * 86_400_000).toISOString();

describe('the statement of a period', () => {
  test('a statement that shows every movement of the books matches: funds, a collection, a payment, their fees, a return, a '
     + 'settlement and a disputed debit; the comparison changes nothing in the books', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    const lines = [await funded(w, '5000')];
    const c = await collect(w, '1000');
    lines.push(line(c.movementRef, 'COLLECTION_CREDIT', 'CREDIT', '1000'));
    lines.push(line((await collectionFee(w, c, '10')).movementRef, 'COLLECTION_FEE', 'DEBIT', '10', { related_ref: c.movementRef }));
    const paid = await payout(w, { amount: '300', feeCap: '20' });
    await dispatch(w, paid.instruction_id);
    const of = { related_ref: paid.provider_execution_id };
    await executed(w, paid.provider_execution_id, '300', { movementRef: 'exec-paid' });
    await w.recon.call('recognize_fee', [await observe(w, {
      assertion: 'FEE', amount: '5', providerExecutionId: paid.provider_execution_id, movementRef: 'fee-paid' })]);
    lines.push(line('exec-paid', 'EXECUTED', 'DEBIT', '300', of), line('fee-paid', 'FEE', 'DEBIT', '5', of));
    const back = await executedPayout(w, '200');
    const returned = await proposeReturn(w, f.makerA, back, { movementRef: 'return-back' });
    await f.checkerB.call('approve_payment_reversal', [returned.proposal_id, returned.payload_digest]);
    lines.push(line(back.debit, 'EXECUTED', 'DEBIT', '200', { related_ref: back.provider_execution_id }),
               line('return-back', 'EXECUTION_REVERSAL', 'CREDIT', '200', { related_ref: back.debit }));
    // A settlement that the bank received in full, and one that is on its way.
    const settled = await commitSettlement(w, '400');
    const onItsWay = await commitSettlement(w, '100');
    await received(w, settled.obligation_id, '400');
    lines.push(line('out-1', 'SETTLEMENT', 'DEBIT', '400', { related_ref: settled.obligation_id }),
               line('out-2', 'SETTLEMENT', 'DEBIT', '100', { related_ref: onItsWay.obligation_id }));

    const s = await exportStatement(w, lines);
    assert.deepEqual([s.version, s.restated_lines, s.replayed, s.closing], [1, 0, false, '5185']);
    const before = { balances: await nonZero(w.book), journals: await count('journal', w), movements: await count('external_movement', w) };
    const r = await compareStatement(w, s);
    assert.deepEqual(await breaksOf(r), []);
    assert.deepEqual(outcome(r), MATCHED);
    assert.deepEqual({ balances: await nonZero(w.book), journals: await count('journal', w),
                       movements: await count('external_movement', w) }, before);
    assert.deepEqual(await restriction(w), OPEN);
    assert.deepEqual(await outboxTypes(w.tenant, s.statement_id), ['statement.recorded', 'statement.compared']);
    // Compared again, it finds the same and writes nothing.
    const again = await compareStatement(w, s);
    assert.deepEqual([again.comparison_id, ...outcome(again)], [r.comparison_id, 'MATCHED', [], 0, 0, false, true]);
    assert.equal(await count('statement_comparison', w), 1);

    // The next period begins where this one ended. A disputed debit is a movement like any other.
    const next = await exportStatement(w, [await disputed(w, '50')], { from: s.to, opening: s.closing });
    assert.deepEqual(outcome(await compareStatement(w, next)), MATCHED);
    // A period without a movement has a statement too.
    const quiet = await exportStatement(w, [], { from: next.to, opening: next.closing });
    assert.deepEqual(outcome(await compareStatement(w, quiet)), MATCHED);
    const until = `${quiet.to.slice(0, 23)}Z`;
    assert.deepEqual(await exposed(w), { matched_until: until, complete_until: until, stops_at: fourDaysAfter(until), open: [] });
    await assertBookIntegrity(w.book);
  });

  test('a line that the books do not have, or have otherwise, is a break: it freezes the perimeter once, and what two people '
     + 'have seen does not freeze it again', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    const right = await funded(w, '10000');
    const wrongAmount = await funded(w, '1000');
    const wrongEvent = await funded(w, '500');
    const wrongDirection = await funded(w, '40');
    const p = await executedPayout(w, '300');
    const q = await executedPayout(w, '200');
    const other = uuid();
    const unknown = line(`exec-${uid()}`, 'EXECUTED', 'DEBIT', '70');
    const s = await exportStatement(w, [
      right, { ...wrongAmount, amount: '900' }, { ...wrongEvent, event_type: 'COLLECTION_CREDIT' },
      { ...wrongDirection, direction: 'DEBIT' }, line(p.debit, 'EXECUTED', 'DEBIT', '300', { related_ref: other }),
      // An export may say nothing of the execution.
      line(q.debit, 'EXECUTED', 'DEBIT', '200'), unknown]);
    const before = await nonZero(w.book);
    const r = await compareStatement(w, s);
    assert.deepEqual(outcome(r), ['BREAKS', [], 5, 5, true, false]);
    const recorded = (l: StatementLine) => ({ recorded_event_type: l.event_type, recorded_direction: l.direction, recorded_amount: Number(l.amount) });
    const shown = (l: StatementLine, line_no: number) =>
      ({ movement_ref: l.movement_ref, line_no, event_type: l.event_type, direction: l.direction, amount: Number(l.amount), known: false });
    const expected = [
      { kind: 'DIFFERENT', ...shown({ ...wrongAmount, amount: '900' }, 2), ...recorded(wrongAmount) },
      { kind: 'DIFFERENT', ...shown({ ...wrongEvent, event_type: 'COLLECTION_CREDIT' }, 3), ...recorded(wrongEvent) },
      { kind: 'DIFFERENT', ...shown({ ...wrongDirection, direction: 'DEBIT' }, 4), ...recorded(wrongDirection) },
      { kind: 'DIFFERENT', ...shown(line(p.debit, 'EXECUTED', 'DEBIT', '300'), 5), related_ref: other,
        ...recorded(line(p.debit, 'EXECUTED', 'DEBIT', '300')), recorded_related_ref: p.provider_execution_id },
      { kind: 'UNRECORDED', ...shown(unknown, 7) },
    ];
    const byLine = (a: Partial<Break>, b: Partial<Break>) => Number(a.line_no) - Number(b.line_no);
    assert.deepEqual((await breaksOf(r)).sort(byLine), expected);
    assert.deepEqual(await nonZero(w.book), before);
    assert.deepEqual(await restriction(w), frozenFor('statement_breaks'));
    assert.deepEqual(await row('SELECT kind, comparison_id FROM vr.financial_incident WHERE book_id = $1', [w.book]),
      { kind: 'statement_breaks', comparison_id: r.comparison_id });
    await rejectsWith(payout(w, { amount: '10' }), 'VR423', /frozen/);

    // Two people lift the freeze, and the same finding does not bring it back.
    await unfreeze(w, f);
    assert.deepEqual(outcome(await compareStatement(w, s)), ['BREAKS', [], 5, 0, false, true]);
    assert.deepEqual(await restriction(w), OPEN);
    // The correction of one of them leaves four that were known, and still no freeze.
    const evidence = await observe(w, { source: 'STATEMENT', assertion: 'PREFUND_RECEIPT', amount: '900', movementRef: wrongAmount.movement_ref });
    const journal = await scalar<string>('SELECT journal_id FROM vr.external_movement WHERE movement_ref = $1', [wrongAmount.movement_ref]);
    await correct(f, 'prefund', [journal, evidence, REASON, 600]);
    const fewer = await compareStatement(w, s);
    assert.deepEqual(outcome(fewer), ['BREAKS', [], 4, 0, false, false]);
    assert.deepEqual((await breaksOf(fewer)).sort(byLine), expected.slice(1).map((b) => ({ ...b, known: true })));
    assert.deepEqual(await restriction(w), OPEN);
    // The export is replaced: the same breaks stand on other lines, and one is new.
    const more = line(`fee-${uid()}`, 'FEE', 'DEBIT', '3');
    const v2 = await exportStatement(w, [
      more, right, { ...wrongAmount, amount: '900' }, { ...wrongEvent, event_type: 'COLLECTION_CREDIT' },
      { ...wrongDirection, direction: 'DEBIT' }, line(p.debit, 'EXECUTED', 'DEBIT', '300', { related_ref: other }),
      line(q.debit, 'EXECUTED', 'DEBIT', '200'), unknown], { to: s.to, collectedAt: await dbTime() });
    const grown = await compareStatement(w, v2);
    assert.deepEqual(outcome(grown), ['BREAKS', [], 5, 1, true, false]);
    assert.deepEqual((await breaksOf(grown)).filter((b) => !b.known).map((b) => b.movement_ref), [more.movement_ref]);
    assert.deepEqual(await restriction(w), frozenFor('statement_breaks'));
    assert.equal(await count('financial_incident', w), 2);
    await assertBookIntegrity(w.book);
  });

  test('a recorded movement that no statement shows is missing, if the kernel heard of it before the period ended', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    const first = await funded(w, '1000');
    const absent = await funded(w, '70');
    const to = await dbTime();
    const later = await funded(w, '500');
    const s1 = await exportStatement(w, [first], { to });
    const r1 = await compareStatement(w, s1);
    assert.deepEqual(outcome(r1), ['BREAKS', [], 1, 1, true, false]);
    const missing = { kind: 'MISSING', movement_ref: absent.movement_ref, recorded_event_type: 'PREFUND_RECEIPT',
                      recorded_direction: 'CREDIT', recorded_amount: 70 };
    assert.deepEqual(await breaksOf(r1), [{ ...missing, known: false }]);
    assert.deepEqual(await restriction(w), frozenFor('statement_breaks'));

    // It is still missing in the next period, and known.
    await unfreeze(w, f);
    const s2 = await exportStatement(w, [later], { from: s1.to, opening: s1.closing });
    const r2 = await compareStatement(w, s2);
    assert.deepEqual(outcome(r2), ['BREAKS', [], 1, 0, false, false]);
    assert.deepEqual(await breaksOf(r2), [{ ...missing, known: true }]);
    assert.deepEqual(await restriction(w), OPEN);

    // The processor's new export of the first period has it. The second one no longer continues its balance.
    const fixed = await exportStatement(w, [first, absent], { to, collectedAt: await dbTime() });
    assert.deepEqual([fixed.version, fixed.restated_lines], [2, 0]);
    assert.deepEqual(outcome(await compareStatement(w, s2)), ['INCOMPLETE', ['CONTINUITY'], 0, 0, true, false]);
    assert.deepEqual(outcome(await compareStatement(w, fixed)), ['INCOMPLETE', ['CONTINUITY'], 0, 0, true, false]);
    const both = await exportStatement(w, [later], { from: s1.to, to: s2.to, opening: fixed.closing, collectedAt: await dbTime() });
    assert.deepEqual(outcome(await compareStatement(w, both)), MATCHED);
    assert.deepEqual(outcome(await compareStatement(w, fixed)), MATCHED);
    // Gone again, it is a new finding.
    const gone = await exportStatement(w, [first], { to, closing: fixed.closing, collectedAt: await dbTime() });
    assert.deepEqual(outcome(await compareStatement(w, gone)), ['INCOMPLETE', ['BALANCE'], 1, 1, true, false]);
  });

  test('a statement with a hole is incomplete, whatever its lines say: each kind of hole is named and freezes the perimeter',
    async () => {
      const lookAt = async (w: MerchantWorld, lines: StatementLine[], o: ExportInput) =>
        outcome(await compareStatement(w, await exportStatement(w, lines, o)));
      const incomplete = (...gaps: string[]) => ['INCOMPLETE', gaps, 0, 0, true, false];
      const early = await dbTime();
      const alone: [gap: string, change: (l: StatementLine) => { lines?: StatementLine[] } & ExportInput][] = [
        ['UNVERIFIED', () => ({ authenticity: 'UNVERIFIED' })],
        ['PAGES', () => ({ pageCount: 2 })],
        ['LINES', () => ({ lineCount: 2 })],
        ['BALANCE', () => ({ closing: '101' })],
        ['PERIOD_OPEN', () => ({ collectedAt: early })],
        ['LINE_PERIOD', (l) => ({ lines: [{ ...l, occurred_at: '2025-12-31T23:59:59.999999Z' }] })],
        ['DUPLICATE', (l) => ({ lines: [l, l] })],
        ['PRIOR_PERIOD', () => ({ opening: '5' })],
      ];
      for (const [gap, change] of alone) {
        const w = await merchantWorld();
        const l = await funded(w, '100');
        const { lines = [l], ...o } = change(l);
        assert.deepEqual(await lookAt(w, lines, o), incomplete(gap), gap);
        assert.deepEqual(await restriction(w), frozenFor('statement_incomplete'), gap);
        assert.equal(await scalar('SELECT kind FROM vr.financial_incident WHERE book_id = $1', [w.book]), 'statement_incomplete');
      }

      // Between statements. A period ends just before the next one begins.
      const w = await merchantWorld();
      const a = await funded(w, '100');
      const b = await funded(w, '30');
      const [t1, t2, t3] = ['2026-02-01T00:00:00Z', '2026-03-01T00:00:00Z', '2026-04-01T00:00:00Z'];
      const collectedAt = await dbTime();
      assert.deepEqual(await lookAt(w, [a], { to: t1, collectedAt }), MATCHED);
      const feb = { from: t1, to: t2, opening: '100', collectedAt };
      assert.deepEqual(await lookAt(w, [{ ...b, occurred_at: t2 }], feb), incomplete('LINE_PERIOD'));
      assert.deepEqual(await lookAt(w, [a, b], feb), incomplete('DUPLICATE'));
      assert.deepEqual(await lookAt(w, [b], { ...feb, opening: '90' }), incomplete('CONTINUITY'));
      assert.deepEqual(await lookAt(w, [], { ...feb, from: '2026-02-01T00:00:01Z' }), incomplete('OVERLAP'));
      const w2 = await merchantWorld();
      const c = await funded(w2, '100');
      assert.deepEqual(await lookAt(w2, [c], { to: t1, collectedAt }), MATCHED);
      assert.deepEqual(await lookAt(w2, [], { from: t2, to: t3, opening: '100', collectedAt }), incomplete('PRIOR_PERIOD'));
      // The one that overlaps comes from the other side as well.
      assert.deepEqual(await lookAt(w2, [], { from: t1, to: '2026-03-01T00:00:01Z', opening: '100', collectedAt }), incomplete('OVERLAP'));
      assert.deepEqual(await lookAt(w2, [], { from: t1, to: t2, opening: '100', collectedAt }), MATCHED);
      assert.deepEqual(await lookAt(w2, [], { from: t2, to: t3, opening: '100', collectedAt }), MATCHED);
    });

  test('another export of a period replaces its statement and says what it shows otherwise; the same export is one statement',
    async () => {
      const w = await merchantWorld();
      const [a, b] = [await funded(w, '100'), await funded(w, '30')];
      const to = await dbTime();
      const half = await exportStatement(w, [a], { to, ref: 'export-one', closing: '130', lineCount: 2, pageCount: 2 });
      assert.deepEqual(outcome(await compareStatement(w, half)), ['INCOMPLETE', ['BALANCE', 'LINES', 'PAGES'], 1, 1, true, false]);
      // Delivered again it is the same, and other content under its name is refused.
      const same = { to, ref: 'export-one', closing: '130', lineCount: 2, pageCount: 2 };
      assert.deepEqual(await exportStatement(w, [a], same), { ...half, replayed: true });
      const others: [StatementLine, ExportInput][] = [[b, {}], [a, { closing: '131' }], [a, { pages: [sha('another')] }],
                                                      [a, { authenticity: 'UNVERIFIED' }], [a, { from: '2026-01-02T00:00:00Z' }]];
      for (const [l, o] of others) {
        await rejectsWith(exportStatement(w, [l], { ...same, ...o }), 'VR409', /redelivered with different content/);
      }
      const whole = await exportStatement(w, [a, b], { to, pages: [sha('1'), sha('2')], pageCount: 2 });
      assert.deepEqual([whole.version, whole.restated_lines], [2, 0]);
      await rejectsWith(compareStatement(w, half), 'VR412', /a later export of this period replaced the statement/);
      assert.deepEqual(outcome(await compareStatement(w, whole)), MATCHED);
      const restated = await exportStatement(w, [{ ...a, amount: '110' }, b], { to });
      assert.deepEqual([restated.version, restated.restated_lines], [3, 1]);
      assert.deepEqual(outcome(await compareStatement(w, restated)), ['BREAKS', [], 1, 1, true, false]);

      // Two exports of a period at once are two versions, and one delivered twice at once is one.
      const twice = await settle([exportStatement(w, [a, b], { to }), exportStatement(w, [a, b], { to })]);
      assert.deepEqual(twice.errors, []);
      assert.deepEqual(twice.ok.map((s) => s.version).sort(), [4, 5]);
      const once = await settle(Array.from({ length: 4 }, () => exportStatement(w, [a, b], { to, ref: 'export-twice' })));
      assert.deepEqual(once.errors, []);
      assert.deepEqual([new Set(once.ok.map((s) => s.statement_id)).size, once.ok.filter((s) => s.replayed).length], [1, 3]);
      // The comparison waits for a recognition that has not committed, and then sees its movement.
      const slow = await stopsAtCommit('reconciliation', w.tenant);
      try {
        const late = line(`prefund-${uid()}`, 'PREFUND_RECEIPT', 'CREDIT', '7');
        const obs = await observe(w, { assertion: 'PREFUND_RECEIPT', amount: '7', movementRef: late.movement_ref });
        const next = await exportStatement(w, [late], { from: to, opening: '130' });
        const recognizing = settle([slow.k.call('recognize_prefund', [obs])]);
        await Promise.race([slow.atCommit, recognizing]);
        const comparing = compareStatement(w, next);
        await waitsForLock(w.recon);
        slow.release();
        assert.deepEqual((await recognizing).errors, []);
        assert.deepEqual(outcome(await comparing), MATCHED);
      } finally {
        slow.release();
      }
    });

  test('a settlement leaves the account by lines that name it: at most what is owed, and at least what the bank received',
    async () => {
      const w = await merchantWorld();
      const f = await financeFor(w.tenant);
      const fund = await funded(w, '5000');
      const { obligation_id: obligation } = await commitSettlement(w, '400');
      const { obligation_id: later } = await commitSettlement(w, '60');
      await received(w, obligation, '350');
      const to = await dbTime();
      await received(w, later, '60');
      const look = async (...lines: StatementLine[]) => {
        const r = await compareStatement(w, await exportStatement(w, [fund, ...lines], { to, collectedAt: await dbTime() }));
        return { state: r.state, breaks: (await breaksOf(r)).map(({ known: _, ...b }) => b) };
      };
      const out = (amount: string, o: Partial<StatementLine> = {}) =>
        line(`out-${uid()}`, 'SETTLEMENT', 'DEBIT', amount, { related_ref: obligation, ...o });
      const missing = { kind: 'MISSING', movement_ref: obligation, recorded_event_type: 'SETTLEMENT', recorded_direction: 'DEBIT',
                        recorded_amount: 350, recorded_related_ref: obligation };
      const shown = (l: StatementLine, line_no: number) =>
        ({ movement_ref: l.movement_ref, line_no, event_type: 'SETTLEMENT', direction: l.direction, amount: Number(l.amount),
           ...(l.related_ref ? { related_ref: l.related_ref } : {}) });

      assert.deepEqual(await look(), { state: 'BREAKS', breaks: [missing] });
      assert.deepEqual(await look(out('300')), { state: 'BREAKS', breaks: [{ ...missing, amount: 300 }] });
      assert.deepEqual(await look(out('300'), out('50')), { state: 'MATCHED', breaks: [] });
      assert.deepEqual(await look(out('400')), { state: 'MATCHED', breaks: [] });
      const [x, y] = [out('400'), out('1')];
      const tooMuch = { kind: 'DIFFERENT', recorded_event_type: 'SETTLEMENT', recorded_direction: 'DEBIT', recorded_amount: 400,
                        recorded_related_ref: obligation };
      const over = await look(x, y);
      assert.equal(over.state, 'BREAKS');
      assert.deepEqual(over.breaks.sort((p, q) => Number(p.line_no) - Number(q.line_no)),
        [{ ...tooMuch, ...shown(x, 2) }, { ...tooMuch, ...shown(y, 3) }]);
      // Of nobody's obligation, of another book's, and a credit: money that comes back is a line of its own type (0062).
      const other = await merchantWorld();
      await prefund(other, '100');
      const theirs = (await commitSettlement(other, '100')).obligation_id;
      for (const stray of [out('5', { related_ref: undefined }), out('5', { related_ref: theirs }), out('5', { direction: 'CREDIT' })]) {
        assert.deepEqual(await look(out('400'), stray), { state: 'BREAKS', breaks: [{ kind: 'UNRECORDED', ...shown(stray, 3) }] });
      }
      // A recorded debit is not a settlement because a line calls it one.
      await unfreeze(w, f);
      const p = await executedPayout(w, '20');
      const s = await exportStatement(w, [fund, out('400'), line(p.debit, 'SETTLEMENT', 'DEBIT', '20', { related_ref: later })]);
      const r = await compareStatement(w, s);
      assert.deepEqual((await breaksOf(r)).map((b) => [b.kind, b.movement_ref, b.recorded_event_type]),
        [['DIFFERENT', p.debit, 'EXECUTED'], ['MISSING', later, 'SETTLEMENT']]);
    });

  test('the books are compared as they are after every correction', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    const fund = await correctedPrefund(w, '5000', '4000', f);
    const c = await collect(w, '1000');
    await correct(f, 'collection', [c.collectionId, await collectionStatement(w, c, '900'), null, REASON, 600]);
    const cf = await collectionFee(w, c, '10');
    await correct(f, 'fee', [await feeStatement(w, cf, '8'), REASON, 600]);
    const pf = await payoutFee(w, { amount: '300', feeCap: '50', fee: '40' });
    await correct(f, 'fee', [await feeStatement(w, pf, '30'), REASON, 600]);
    const debit = await scalar<string>(`SELECT m.movement_ref FROM vr.external_movement m JOIN vr.execution_instruction i USING (instruction_id)
                                         WHERE i.order_id = $1 AND m.classification = 'EXECUTION'`, [pf.orderId]);
    const p = await executedPayout(w, '100');
    await correct(f, 'debit', [await debitStatement(w, p, '90'), REASON, 600]);
    const now = [
      line(fund.movementRef, 'PREFUND_RECEIPT', 'CREDIT', '4000'), line(c.movementRef, 'COLLECTION_CREDIT', 'CREDIT', '900'),
      line(cf.movementRef, 'COLLECTION_FEE', 'DEBIT', '8'), line(pf.movementRef, 'FEE', 'DEBIT', '30'),
      line(debit, 'EXECUTED', 'DEBIT', '300'), line(p.debit, 'EXECUTED', 'DEBIT', '90')];
    const s = await exportStatement(w, now);
    const r = await compareStatement(w, s);
    assert.deepEqual(await breaksOf(r), []);
    assert.deepEqual(outcome(r), MATCHED);
    const first = ['5000', '1000', '10', '40', '300', '100'];
    const asRecorded = await exportStatement(w, now.map((l, i) => ({ ...l, amount: first[i]! })), { to: s.to });
    assert.deepEqual([asRecorded.version, asRecorded.restated_lines], [2, 5]);
    const old = await compareStatement(w, asRecorded);
    assert.deepEqual((await breaksOf(old)).map((b) => [b.amount, b.recorded_amount]).sort(),
      [[5000, 4000], [1000, 900], [10, 8], [40, 30], [100, 90]].sort());
  });

  test('whoever lifts a freeze sees how far the statements match and each one that does not, and approves nothing that '
     + 'changed since', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    const [t1, t2, t3] = ['2026-02-01T00:00:00Z', '2026-03-01T00:00:00Z', '2026-04-01T00:00:00Z'];
    const a = await funded(w, '100');
    const collectedAt = await dbTime();
    const jan = await exportStatement(w, [a], { to: t1, collectedAt });
    await compareStatement(w, jan);
    const unknown = line(`fee-${uid()}`, 'FEE', 'DEBIT', '3');
    const feb = await exportStatement(w, [unknown], { from: t1, to: t2, opening: '100', collectedAt });
    const mar = await exportStatement(w, [], { from: t2, to: t3, opening: '97', collectedAt });
    await compareStatement(w, mar);
    await w.ops.call('pause_tenant', ['the statements are being compared']);
    const waiting = { statement_id: feb.statement_id, version: 1, period_from: '2026-02-01T00:00:00.000Z',
                      period_to: '2026-03-01T00:00:00.000Z' };
    await compareStatement(w, feb);
    const seen = await proposeUnfreeze(w) as ControlProposal<BookExposure>;
    // March matches, and still the statements match without a hole only until the end of January.
    assert.deepEqual(seen.exposure.statements, { matched_until: '2026-02-01T00:00:00.000Z',
      complete_until: '2026-04-01T00:00:00.000Z', stops_at: '2026-04-05T00:00:00.000Z',
      open: [{ ...waiting, state: 'BREAKS', gaps: [], breaks: 1 }] });
    // A new export of February has not been compared with anything.
    const again = await exportStatement(w, [{ ...unknown, amount: '4' }], { from: t1, to: t2, opening: '100', closing: '97', collectedAt });
    await rejectsWith(approveUnfreeze(f.checkerB, seen), 'VR412', /exposure changed/);
    const open = { ...waiting, statement_id: again.statement_id, version: 2 };
    assert.deepEqual((await exposed(w)).open, [{ ...open, state: 'NOT_COMPARED', gaps: [], breaks: 0 }]);
    await compareStatement(w, again);
    assert.deepEqual((await exposed(w)).open, [{ ...open, state: 'INCOMPLETE', gaps: ['BALANCE'], breaks: 1 }]);
    await unfreeze(w, f);
    assert.deepEqual(await restriction(w), OPEN);
  });

  test('evidence records an export, reconciliation compares it, and each tenant sees its own; a malformed one is refused',
    async () => {
      const w = await merchantWorld();
      const f = await financeFor(w.tenant);
      const other = await merchantWorld();
      const a = await funded(w, '100');
      const s = await exportStatement(w, [a, line('fee-x', 'FEE', 'DEBIT', '1')]);
      const r = await compareStatement(w, s);
      await rejectsWith(exportStatement(w, [a], {}, w.recon), '42501');
      await rejectsWith(compareStatement(w, s, w.evidence), '42501');
      await rejectsWith(compareStatement(w, s, f.makerA), '42501');
      await rejectsWith(exportStatement(w, [a], {}, other.evidence), 'VR403');
      await rejectsWith(compareStatement(w, s, other.recon), 'VR403');
      await rejectsWith(compareStatement(w, { statement_id: uuid() }), 'VR403');
      const reader = await bound('api', w.tenant);
      const stranger = await bound('api', other.tenant);
      for (const [table, key, id, n] of [
        ['statement', 'statement_id', s.statement_id, 1], ['statement_line', 'statement_id', s.statement_id, 2],
        ['statement_comparison', 'comparison_id', r.comparison_id, 1], ['statement_break', 'comparison_id', r.comparison_id, 1]] as const) {
        const seen = async (k: typeof reader) =>
          Number((await k.pool.query(`SELECT count(tenant_id) FROM vr.${table} WHERE ${key} = $1`, [id])).rows[0].count);
        assert.deepEqual([await seen(reader), await seen(stranger)], [n, 0], table);
      }

      const refused: [ExportInput, RegExp][] = [
        [{ ref: 'short' }, /export reference/], [{ account: 'wallet-of-another' }, /another account/], [{ asset: 'FIAT:KES' }, /asset/],
        [{ opening: '1.5' }, /balance/], [{ closing: '-0' }, /balance/], [{ closing: '+1' }, /balance/], [{ opening: '9'.repeat(39) }, /balance/],
        [{ from: '2026-03-01T00:00:00Z', to: '2026-03-01T00:00:00Z' }, /malformed/], [{ from: '-infinity' }, /malformed/],
        [{ collectedAt: new Date(Date.now() + 3_600_000).toISOString() }, /future/], [{ schema: '' }, /malformed/],
        [{ lineCount: -1 }, /malformed/], [{ pageCount: 0 }, /malformed/], [{ pages: [] }, /malformed/], [{ pages: ['abc'] }, /malformed/],
        [{ authenticity: 'MAYBE' as 'VERIFIED' }, /malformed/],
      ];
      for (const [o, message] of refused) await rejectsWith(exportStatement(w, [a], { closing: '100', ...o }), 'VR422', message);
      const lines: Partial<StatementLine>[] = [
        { amount: '0' }, { amount: '-1' }, { amount: '1.0' }, { amount: 5 as unknown as string }, { direction: 'OUT' as 'DEBIT' },
        { event_type: 'NO_EXECUTION' }, { movement_ref: '' }, { movement_ref: undefined }, { occurred_at: '2026-02-01' },
        { occurred_at: '2026-02-01T00:00:00' }, { occurred_at: '2026-02-31T00:00:00Z' }, { related_ref: '' },
        { note: 'a field that nobody knows' } as Partial<StatementLine>,
      ];
      for (const l of lines) {
        await rejectsWith(exportStatement(w, [{ ...a, ...l }], { closing: '100' }), 'VR422', /malformed/);
      }
      const many = Array.from({ length: 10_001 }, () => a);
      await rejectsWith(exportStatement(w, many), 'VR422', /at most 10000 lines/);
      assert.equal(await count('statement', w), 1);
      // An account that is overdrawn has a balance below zero.
      const w2 = await merchantWorld();
      const overdrawn = await exportStatement(w2, [await disputed(w2, '30')]);
      assert.equal(overdrawn.closing, '-30');
      assert.deepEqual(outcome(await compareStatement(w2, overdrawn)), MATCHED);
      assert.equal(r.breaks, 1);
    });

  test('the tables refuse lines and breaks that their headers do not count, and any change, whoever writes them', async () => {
    const w = await merchantWorld();
    const s = await exportStatement(w, [await funded(w, '100'), line('fee-x', 'FEE', 'DEBIT', '1')]);
    const r = await compareStatement(w, s);
    const add = `INSERT INTO vr.statement_line (statement_id, line_no, tenant_id, movement_ref, event_type, direction, amount, occurred_at)
                 VALUES ($1, 3, $2, 'late', 'FEE', 'DEBIT', 1, now())`;
    await rejectsWith(admin.query(add, [s.statement_id, w.tenant]), 'VR500', /the lines of statement .* are not what it counts/);
    const copy = (table: string, key: string, change: string) => admin.query(
      `INSERT INTO vr.${table} (${change.split('|')[0]}) SELECT ${change.split('|')[1]} FROM vr.${table} WHERE ${key} = $1`,
      [table === 'statement' ? s.statement_id : r.comparison_id]);
    const header = 'tenant_id, book_id, perimeter_id, account_ref, asset_id, schema_version, period_from, period_to, opening_balance, '
      + 'closing_balance, line_count, page_count, page_hashes, collected_at, authenticity, lines_received, credits, debits, restated_lines, '
      + 'payload_hash';
    await rejectsWith(copy('statement', 'statement_id', `export_ref, version, ${header}|'export-forged', 2, ${header}`),
      'VR500', /the lines of statement/);
    const run = 'tenant_id, book_id, statement_id, gaps, break_count, froze, result_hash, seen_until, open_from';
    await rejectsWith(copy('statement_comparison', 'comparison_id', `run_no, ${run}|2, ${run}`), 'VR500', /the breaks of comparison/);
    // Nobody writes that it matched: the state follows from what was found.
    await rejectsWith(copy('statement_comparison', 'comparison_id', `run_no, state, ${run}|2, 'MATCHED', ${run}`), '428C9');
    const broken = 'comparison_id, tenant_id, kind, line_no, movement_ref, event_type, direction, amount, known';
    await rejectsWith(copy('statement_break', 'comparison_id', `break_no, ${broken}|2, ${broken}`), 'VR500', /the breaks of comparison/);
    for (const [table, key, id] of [['statement', 'statement_id', s.statement_id], ['statement_line', 'statement_id', s.statement_id],
                                    ['statement_comparison', 'comparison_id', r.comparison_id],
                                    ['statement_break', 'comparison_id', r.comparison_id]] as const) {
      await rejectsWith(admin.query(`UPDATE vr.${table} SET tenant_id = tenant_id WHERE ${key} = $1`, [id]), 'VR500', /append-only/);
      await rejectsWith(admin.query(`DELETE FROM vr.${table} WHERE ${key} = $1`, [id]), 'VR500', /append-only/);
    }
  });
});
