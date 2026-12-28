// What a merchant may know about a payment (0046), after the foundation's "a payment is not reduced to one misleading green
// status" and "the UI must not show unqualified failure or retry permission". What was asked, what was observed and what
// follows are answered apart. The permission to pay again is the one answer that can cost money, so most of these tests are
// about when it is not given: a debit after the proof, evidence that nobody decided, a statement that says something else, a
// receipt that a restored ledger does not explain.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, adminFor, anotherAccount, apiKey, approveReconstruction, approveUnfreeze, assertBookIntegrity, behindTheTriggers,
  bound, collect, compareStatement, copyDatabase, dbTime, debitStatement, dispatch, dispatchReceipt, dropDatabase, executed,
  executedPayout, exportStatement, fee, feeStatement, financeFor, merchantWorld, notExecuted, observe, orderFacts, payout,
  payoutFee, person, prefund, proposeReconstruction, proposeReturn, proposeUnfreeze, provisioner, readJson, recognize, rejectsWith,
  reportReturn, resume, scalar, sleep, stopsAtCommit, uid, uuid, waitsForLock, worldIn, type Accepted, type Compared,
  type Debited, type DispatchReceipt, type Exported, type FinancePair, type MerchantWorld, type Proposed, type StatementLine,
} from './harness.ts';

interface Status {
  order_id: string; as_of: string; direction: string; merchant_ref: string; refund_of_collection_id: string | null;
  requested: { amount: string; fee_cap: string; asset_id: string; accepted_at: string };
  observed: { debited: string; disputed: string; returned: string; set_aside: string };
  fee: { charged: string | null; disputed: string };
  has_financial_exception: boolean; execution_status: string; fee_status: string; reconciliation_status: string;
  settlement_status: string; finality_status: string; may_pay_again: boolean; next_action: string; next_action_by: string | null;
  exception_refs: string[]; evidence: { last_at: string | null; age_seconds: number | null; statements_until: string | null };
  hold_expires_at: string | null; dispatch_committed_at: string | null; cancel_requested_at: string | null;
}
const CONTRACT = readJson<Record<string, Record<string, string>>>('contracts/payment-status.json');
const ANSWERS = ['execution_status', 'fee_status', 'reconciliation_status', 'settlement_status', 'finality_status',
                 'next_action'] as const;
const BY: Record<string, string | null> = { NONE: null, APPROVE: 'MERCHANT', CANCEL: 'MERCHANT', NEW_PAYMENT: 'MERCHANT' };

/** The answer about a payment. Whatever it says is in the contract, and only the step "pay again" comes with the permission. */
async function status(w: MerchantWorld, p: Pick<Accepted, 'order_id'>, k: Kernel = w.api): Promise<Status> {
  const s = await k.call<Status>('payment_status', [p.order_id]);
  for (const a of ANSWERS) assert.ok(Object.hasOwn(CONTRACT[a]!, s[a]), `${a} ${s[a]} is not in the contract`);
  assert.equal(s.next_action_by, s.next_action in BY ? BY[s.next_action] : 'VOLUMERAIL');
  assert.equal(s.may_pay_again, s.next_action === 'NEW_PAYMENT', `${s.next_action} and may_pay_again ${s.may_pay_again}`);
  return s;
}
const said = (s: Status) => `${s.execution_status}, ${s.reconciliation_status}: ${s.next_action}`;
const says = async (w: MerchantWorld, p: Pick<Accepted, 'order_id'>) => said(await status(w, p));
const money = (s: Status) => [s.observed.debited, s.observed.disputed, s.observed.returned];

const time = (column: string, from: string, id: string) => scalar<string>(`SELECT vr.utc_text(${column}) FROM ${from} = $1`, [id]);
const digestOf = (p: Accepted) =>
  scalar<string>('SELECT payload_digest FROM vr.execution_instruction WHERE instruction_id = $1', [p.instruction_id]);
/** The incidents of a payment or, by `of`, of a book: the newest first. */
const incidents = async (id: string, of: 'order_id' | 'book_id' = 'order_id', db = admin) => (await db.query<{ id: string }>(
  `SELECT incident_id::text AS id FROM vr.financial_incident WHERE ${of} = $1 ORDER BY created_at DESC`, [id])).rows.map((r) => r.id);
const incidentOf = (c: Pick<Compared, 'comparison_id'>) =>
  scalar<string>('SELECT incident_id::text FROM vr.financial_incident WHERE comparison_id = $1', [c.comparison_id]);
const cancel = (w: MerchantWorld, p: Accepted) => w.api.call('cancel_order', [p.order_id]);
const sent = async (w: MerchantWorld, amount: string, feeCap = '0') => {
  const p = await payout(w, { amount, feeCap });
  await dispatch(w, p.instruction_id);
  return p;
};
const refund = (w: MerchantWorld, collection: string, amount: string) =>
  w.api.call<Accepted>('accept_refund', [`idem-${uid()}`, `refund-${uid()}`, collection, amount, '0']);
/** The return of a debit, shown by the processor's statement and accepted by two people. */
const comesBack = async (w: MerchantWorld, f: FinancePair, p: Debited) => {
  const r = await proposeReturn(w, f.makerA, p);
  await f.checkerB.call('approve_payment_reversal', [r.proposal_id, r.payload_digest]);
};
const debited = (p: Accepted, amount: string, debit: string): Debited =>
  ({ provider_execution_id: p.provider_execution_id, amount, debit });
/** A debit as an export shows it that does not say which payment it is about. */
const unnamed = (movement_ref: string, amount: string): StatementLine =>
  ({ movement_ref, event_type: 'EXECUTED', direction: 'DEBIT', amount });

/** The movements of the books that no statement shows yet, as the lines of one that is right. */
const unshown = async (w: MerchantWorld, db = admin): Promise<StatementLine[]> => (await db.query<{ l: StatementLine }>(
  `SELECT jsonb_strip_nulls(jsonb_build_object('movement_ref', r.movement_ref, 'event_type', r.event_type, 'direction', r.direction,
                                               'amount', r.amount::text, 'related_ref', r.related_ref)) AS l
     FROM vr.recorded_movement r
    WHERE r.perimeter_id = $1 AND NOT EXISTS (SELECT 1 FROM vr.statement_line x JOIN vr.statement s USING (statement_id)
                                               WHERE s.perimeter_id = r.perimeter_id AND x.movement_ref = r.movement_ref)
    ORDER BY r.received_at`, [w.perimeter])).rows.map((r) => r.l);
/** The processor's statement of the time since the last one until now, compared with the books. */
async function period(w: MerchantWorld, change: (lines: StatementLine[]) => StatementLine[] = (l) => l, db = admin):
  Promise<Exported & Compared> {
  const last = (await db.query<{ from: string; opening: string }>(
    `SELECT to_char(period_to AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "from", closing_balance::text AS opening
       FROM vr.statement WHERE perimeter_id = $1 ORDER BY period_from DESC, version DESC LIMIT 1`, [w.perimeter])).rows[0];
  const s = await exportStatement(w, change(await unshown(w, db)), { ...last, db });
  return { ...s, ...await compareStatement(w, s) };
}

describe('what a merchant may know about a payment', { concurrency: 9 }, () => {
  test('one payout from its review to its match: what was asked never changes, what was observed is told apart from it, and '
     + 'an unknown fee is not a fee of zero', async () => {
    const w = await merchantWorld({ payoutReview: { from: '500', newBeneficiaryFrom: '500' } });
    await prefund(w, '10000');
    const merchantRef = `salary-${uid()}`;
    const before = Date.parse(await dbTime());
    const p = await payout(w, { amount: '600', feeCap: '20', merchantRef });
    const asked = await status(w, p);
    assert.ok(before <= Date.parse(asked.as_of) && Date.parse(asked.as_of) <= Date.parse(await dbTime()));
    const requested = { amount: '600', fee_cap: '20', asset_id: 'FIAT:GHS',
                        accepted_at: await time('created_at', 'vr.payment_order WHERE order_id', p.order_id) };
    assert.deepEqual(asked, {
      order_id: p.order_id, as_of: asked.as_of, direction: 'PAYOUT', merchant_ref: merchantRef, refund_of_collection_id: null,
      requested, observed: { debited: '0', disputed: '0', returned: '0', set_aside: '0' }, fee: { charged: null, disputed: '0' },
      has_financial_exception: false, execution_status: 'REVIEW', fee_status: 'HELD', reconciliation_status: 'NOT_APPLICABLE',
      settlement_status: 'NOT_APPLICABLE', finality_status: 'NOT_APPLICABLE', may_pay_again: false, next_action: 'APPROVE',
      next_action_by: 'MERCHANT', exception_refs: [], evidence: { last_at: null, age_seconds: null, statements_until: null },
      hold_expires_at: await time('expires_at', 'vr.reservation WHERE order_id', p.order_id), dispatch_committed_at: null,
      cancel_requested_at: null, reissue_of_order_id: null, attempts: [p.order_id],
    });

    await (await bound('api', w.tenant, await person('checker'))).call('approve_payout', [p.instruction_id, await digestOf(p)]);
    assert.equal(await says(w, p), 'RESERVED, NOT_APPLICABLE: AWAIT_DISPATCH');
    // From here on it may have been paid, whatever the gateway hears.
    await w.gateway.call('commit_dispatch', [p.instruction_id]);
    const committed = await status(w, p);
    assert.equal(said(committed), 'DISPATCH_COMMITTED, PENDING: AWAIT_RESULT');
    assert.deepEqual([committed.finality_status, committed.hold_expires_at, committed.dispatch_committed_at],
      ['NOT_ESTABLISHED', null,
       await time('dispatch_committed_at', 'vr.execution_instruction WHERE instruction_id', p.instruction_id)]);
    await w.gateway.call('authorize_send', [p.instruction_id]);
    await w.gateway.call('record_dispatch_outcome', [p.instruction_id, 'ACKNOWLEDGED']);
    assert.equal(await says(w, p), 'PROCESSING, PENDING: AWAIT_RESULT');
    // A cancellation is only a request now.
    await cancel(w, p);
    await w.gateway.call('record_dispatch_outcome', [p.instruction_id, 'UNKNOWN']);
    const unknown = await status(w, p);
    assert.equal(said(unknown), 'UNKNOWN, PENDING: AWAIT_RESULT');
    assert.equal(unknown.cancel_requested_at, await time('cancel_requested_at', 'vr.payment_order WHERE order_id', p.order_id));
    assert.deepEqual([unknown.evidence.last_at, unknown.evidence.age_seconds, money(unknown)], [null, null, ['0', '0', '0']]);

    const debit = await observe(w, { assertion: 'EXECUTED', amount: '600', providerExecutionId: p.provider_execution_id,
                                     movementRef: `exec-${uid()}` });
    await w.recon.call('recognize_execution', [debit]);
    const paid = await status(w, p);
    assert.equal(said(paid), 'EXECUTED, PENDING: NONE');
    assert.deepEqual([money(paid), paid.fee, paid.fee_status], [['600', '0', '0'], { charged: null, disputed: '0' }, 'HELD']);
    assert.equal(paid.evidence.last_at, await time('received_at', 'vr.observation WHERE observation_id', debit));
    assert.equal(paid.evidence.age_seconds,
      Math.floor((Date.parse(paid.as_of) - Date.parse(paid.evidence.last_at!)) / 1000));

    await fee(w, p.provider_execution_id, '5');
    const s = await period(w);
    const matched = await status(w, p);
    assert.equal(said(matched), 'EXECUTED, MATCHED: NONE');
    assert.deepEqual([matched.fee, matched.fee_status, matched.finality_status, matched.settlement_status, matched.requested],
      [{ charged: '5', disputed: '0' }, 'RESOLVED', 'NOT_ESTABLISHED', 'NOT_APPLICABLE', requested]);
    assert.equal(matched.evidence.statements_until, `${s.to.slice(0, 23)}Z`);
    await assertBookIntegrity(w.book);
  });

  test('a payment proven not executed may be paid again at once; a debit after the proof keeps its history, is a conflict with a '
     + 'reference, and takes the permission back until the money returned and the statements show both', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '1000');
    const p = await sent(w, '100');
    await notExecuted(w, p.provider_execution_id);
    assert.equal(await says(w, p), 'NOT_EXECUTED, PENDING: NEW_PAYMENT');
    // The statement of the day of the proof does not match it: what was booked after midnight is on the next one.
    await period(w);
    assert.equal(await says(w, p), 'NOT_EXECUTED, PENDING: NEW_PAYMENT');
    await period(w);
    assert.equal(await says(w, p), 'NOT_EXECUTED, MATCHED: NEW_PAYMENT');

    const debit = `exec-${uid()}`;
    assert.equal((await executed(w, p.provider_execution_id, '100', { movementRef: debit })).outcome, 'CONTRADICTS_NO_EXECUTION');
    const broken = await status(w, p);
    assert.equal(said(broken), 'NOT_EXECUTED, CONFLICT: INVESTIGATE');
    assert.deepEqual([money(broken), broken.has_financial_exception, broken.exception_refs],
      [['100', '100', '0'], true, await incidents(p.order_id)]);
    assert.equal(broken.exception_refs.length, 1);
    await period(w);
    assert.equal(await says(w, p), 'NOT_EXECUTED, CONFLICT: INVESTIGATE', 'a statement that shows the debit does not settle it');

    await comesBack(w, f, debited(p, '100', debit));
    const returned = await status(w, p);
    assert.equal(said(returned), 'NOT_EXECUTED, PENDING: INVESTIGATE');
    assert.deepEqual([money(returned), returned.has_financial_exception], [['100', '0', '100'], true]);
    await period(w);
    assert.equal(await says(w, p), 'NOT_EXECUTED, MATCHED: NEW_PAYMENT');
    await assertBookIntegrity(w.book);
  });

  test('evidence that nobody decided takes the permission, verified or not, until a complete statement that began after it does '
     + 'not show the debit', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const [never, failed, waiting] = [await payout(w, { amount: '100' }), await sent(w, '200'), await sent(w, '300')];
    await cancel(w, never);
    await notExecuted(w, failed.provider_execution_id);
    const PERMITTED = ['CANCELLED, NOT_APPLICABLE: NEW_PAYMENT', 'NOT_EXECUTED, MATCHED: NEW_PAYMENT'];
    const WITHHELD = ['CANCELLED, PENDING: INVESTIGATE', 'NOT_EXECUTED, PENDING: INVESTIGATE'];
    const both = async () => [await says(w, never), await says(w, failed)];
    await period(w);
    await period(w);
    assert.deepEqual(await both(), PERMITTED);

    const claims = (p: Accepted, amount: string, o: Partial<Parameters<typeof observe>[1]> = {}) => observe(w, {
      assertion: 'EXECUTED', amount, providerExecutionId: p.provider_execution_id, movementRef: `exec-${uid()}`, ...o });
    await claims(never, '100', { authenticity: 'UNVERIFIED' });
    const heard = await claims(failed, '200');
    await claims(waiting, '300');
    assert.deepEqual(await both(), WITHHELD);
    assert.equal((await status(w, never)).evidence.last_at, null, 'what could not be verified is no evidence to show');
    assert.equal((await status(w, failed)).evidence.last_at, await time('received_at', 'vr.observation WHERE observation_id', heard));
    assert.equal(await says(w, waiting), 'PROCESSING, PENDING: AWAIT_RESULT');
    await period(w);
    assert.deepEqual(await both(), WITHHELD, 'the statement of that day is not enough');
    await period(w);
    assert.deepEqual(await both(), PERMITTED);

    // A fee of a payment that was never sent, and the return of a debit that nobody recorded, say that there was one.
    await claims(never, '3', { assertion: 'FEE', movementRef: `fee-${uid()}` });
    await claims(failed, '200',
      { assertion: 'EXECUTION_REVERSAL', movementRef: `return-${uid()}`, relatedMovementRef: `exec-${uid()}` });
    assert.deepEqual(await both(), WITHHELD);
    // A fee of zero is no debit.
    await period(w);
    await period(w);
    await fee(w, failed.provider_execution_id, '0');
    assert.deepEqual(await both(), PERMITTED);
  });

  test('a debit under the payment\'s name on another account of the merchant counts like one on its own: the statements of that '
     + 'account answer what was heard there, and what was recorded there is a conflict until it came back', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    const other = await anotherAccount(w);
    await prefund(w, '1000');
    await prefund(other, '1000');
    const [never, quiet, failed, paid] = [await payout(w, { amount: '100' }), await payout(w, { amount: '100' }),
                                          await sent(w, '200'), await executedPayout(w, '300')];
    for (const p of [never, quiet]) await cancel(w, p);
    await notExecuted(w, failed.provider_execution_id);
    const every = () => Promise.all([never, failed, paid].map((p) => says(w, p)));
    for (const x of [w, w, other]) await period(x);
    const [NEVER, FAILED, PAID] = ['CANCELLED, NOT_APPLICABLE: NEW_PAYMENT', 'NOT_EXECUTED, MATCHED: NEW_PAYMENT',
                                   'EXECUTED, MATCHED: NONE'];
    assert.deepEqual(await every(), [NEVER, FAILED, PAID]);

    await observe(other, { assertion: 'EXECUTED', amount: '100', providerExecutionId: never.provider_execution_id,
                           movementRef: `exec-${uid()}`, authenticity: 'UNVERIFIED' });
    assert.deepEqual(await every(), ['CANCELLED, PENDING: INVESTIGATE', FAILED, PAID]);
    for (const x of [w, w, other]) await period(x);
    assert.deepEqual(await every(), ['CANCELLED, PENDING: INVESTIGATE', FAILED, PAID], 'the other account has not answered yet');
    await period(other);
    assert.deepEqual(await every(), [NEVER, FAILED, PAID]);

    // The books of the other account hold no such payment, so they record both debits for nobody.
    const [debit, extra] = [`exec-${uid()}`, `fee-${uid()}`];
    assert.equal((await executed(other, failed.provider_execution_id, '200', { movementRef: debit })).outcome,
      'UNKNOWN_IDENTITY_DEBIT');
    assert.equal((await w.recon.call<{ outcome: string }>('recognize_fee', [await observe(other, {
      assertion: 'FEE', amount: '3', providerExecutionId: paid.provider_execution_id, movementRef: extra })])).outcome,
      'UNKNOWN_IDENTITY_FEE');
    assert.deepEqual(await every(), [NEVER, 'NOT_EXECUTED, CONFLICT: INVESTIGATE', 'EXECUTED, CONFLICT: INVESTIGATE']);
    const about = await incidents(other.book, 'book_id');
    const [broken, charged] = [await status(w, failed), await status(w, paid)];
    assert.deepEqual([charged.exception_refs, broken.exception_refs], [about.slice(0, 1), about.slice(1)]);
    // What it took elsewhere is not in the money of its own account.
    assert.deepEqual([money(broken), money(charged), charged.fee], [['0', '0', '0'], ['300', '0', '0'],
      { charged: null, disputed: '0' }]);
    assert.deepEqual([broken.has_financial_exception, charged.has_financial_exception], [true, true]);

    for (const x of [debited(failed, '200', debit), debited(paid, '3', extra)]) await comesBack(other, f, x);
    assert.deepEqual(await every(), [NEVER, 'NOT_EXECUTED, PENDING: INVESTIGATE', 'EXECUTED, PENDING: NONE']);
    for (const x of [w, w]) await period(x);
    assert.deepEqual(await every(), [NEVER, 'NOT_EXECUTED, PENDING: INVESTIGATE', 'EXECUTED, PENDING: NONE']);
    await period(other);
    assert.deepEqual(await every(), [NEVER, FAILED, PAID]);

    const found = await period(other, (lines) => [...lines, {
      ...unnamed(`exec-${uid()}`, '100'), related_ref: quiet.provider_execution_id }]);
    const shown = await status(w, quiet);
    assert.deepEqual([said(shown), shown.exception_refs], ['CANCELLED, CONFLICT: INVESTIGATE', [await incidentOf(found)]]);
    assert.deepEqual(await every(), [NEVER, FAILED, PAID]);
    for (const x of [w, other]) await assertBookIntegrity(x.book);
  });

  test('where a statement does not say which payment a line is about, the debit is of the payment that evidence gives it to; one '
     + 'that nobody can explain may be of any payment of its amount that has no money out', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '5000');
    const old = await sent(w, '200');
    await notExecuted(w, old.provider_execution_id);
    await period(w);
    await period(w);
    const [never, idle, failed, less, back, taker, waiting] = [
      await payout(w, { amount: '100' }), await payout(w, { amount: '200' }), await sent(w, '200'), await sent(w, '199'),
      await executedPayout(w, '200'), await sent(w, '100'), await sent(w, '200')];
    for (const p of [never, idle]) await cancel(w, p);
    for (const p of [failed, less]) await notExecuted(w, p.provider_execution_id);
    await comesBack(w, f, back);
    const every = () => Promise.all([old, never, idle, failed, less, back, waiting].map((p) => says(w, p)));
    const [CANCELLED, OPEN, MATCHED] = ['CANCELLED, NOT_APPLICABLE: NEW_PAYMENT', 'NOT_EXECUTED, PENDING: NEW_PAYMENT',
                                        'NOT_EXECUTED, MATCHED: NEW_PAYMENT'];
    const WAITS = 'PROCESSING, PENDING: AWAIT_RESULT';
    assert.deepEqual(await every(), [MATCHED, CANCELLED, CANCELLED, OPEN, OPEN, 'EXECUTED, PENDING: NEW_PAYMENT', WAITS]);

    const heard = `exec-${uid()}`;
    await observe(w, { assertion: 'EXECUTED', amount: '100', providerExecutionId: never.provider_execution_id, movementRef: heard,
                       authenticity: 'UNVERIFIED' });
    const first = await period(w, (lines) => [...lines, unnamed(heard, '100')]);
    assert.deepEqual([first.state, first.breaks], ['BREAKS', 1]);
    assert.deepEqual(await every(),
      [MATCHED, 'CANCELLED, CONFLICT: INVESTIGATE', CANCELLED, OPEN, OPEN, 'EXECUTED, MATCHED: NEW_PAYMENT', WAITS]);
    assert.deepEqual((await status(w, never)).exception_refs, [await incidentOf(first)]);

    // The next statement does not take the first one back, and it shows a debit of 200 that nobody has heard of. It can be of the
    // payment that is on its way, or of one that was proven not executed on the day before, or a second one of the one that came
    // back. It cannot be of one that never went out, of another amount, or of a day that the statements had closed.
    const strange = `exec-${uid()}`;
    const next = await period(w, (lines) => [...lines, unnamed(strange, '200')]);
    assert.deepEqual(await every(), [MATCHED, 'CANCELLED, CONFLICT: INVESTIGATE', CANCELLED,
      'NOT_EXECUTED, PENDING: INVESTIGATE', MATCHED, 'EXECUTED, PENDING: INVESTIGATE', WAITS]);
    for (const p of [failed, back]) assert.deepEqual((await status(w, p)).exception_refs, [await incidentOf(next)]);
    assert.deepEqual((await status(w, waiting)).exception_refs, []);

    // Evidence says whose debits they were.
    await executed(w, taker.provider_execution_id, '100', { movementRef: heard });
    await executed(w, waiting.provider_execution_id, '200', { movementRef: strange });
    assert.deepEqual(await every(),
      [MATCHED, CANCELLED, CANCELLED, MATCHED, MATCHED, 'EXECUTED, MATCHED: NEW_PAYMENT', 'EXECUTED, MATCHED: NONE']);
    await assertBookIntegrity(w.book);
  });

  test('such a debit is looked for in every statement from the one in which the payment was sent to the first complete one after '
     + 'its result', async () => {
    const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    /** A payment of 200 that was sent four hours ago and came to nothing, and the statements of an account with 1000. */
    const failed = async (...statements: [from: string | undefined, to: string, o?: { debit?: true; pageCount?: number }][]) => {
      const w = await merchantWorld();
      await prefund(w, '1000');
      const [fund] = await unshown(w);
      const p = await sent(w, '200');
      await notExecuted(w, p.provider_execution_id);
      await behindTheTriggers(`UPDATE vr.execution_instruction SET created_at = created_at - x.h, terminal_at = terminal_at - x.h,
          dispatch_committed_at = dispatch_committed_at - x.h FROM (SELECT interval '4 hours' AS h) x WHERE instruction_id = $1`, [p.instruction_id]);
      let opening = '0';
      for (const [from, to, o = {}] of statements) {
        const lines = [...(from === undefined ? [fund!] : []), ...(o.debit ? [unnamed(`exec-${uid()}`, '200')] : [])];
        const s = await exportStatement(w, lines, {
          ...(from === undefined ? {} : { from }), to, opening, pageCount: o.pageCount ?? 1, collectedAt: await dbTime() });
        await compareStatement(w, s);
        opening = s.closing;
      }
      return [await says(w, p), (await status(w, p)).evidence.statements_until?.slice(0, 19)];
    };
    const until = (to: string) => to.slice(0, 19);
    const LOOK = 'NOT_EXECUTED, PENDING: INVESTIGATE';
    const [eight, six, middle, three, two, one] = [ago(8), ago(6), ago(4.5), ago(3), ago(2), ago(1)];
    // The two clocks may differ by an hour, so the debit can be on the statement that ended half an hour before the payment.
    assert.deepEqual(await failed([undefined, eight], [eight, six], [six, middle, { debit: true }], [middle, three]), [LOOK, until(three)]);
    // On the one before that it is not looked for.
    assert.deepEqual(await failed([undefined, eight], [eight, six, { debit: true }], [six, middle], [middle, three]),
      ['NOT_EXECUTED, PENDING: NEW_PAYMENT', until(three)]);
    // Behind the last complete statement they can overlap: this one lacks a page, and another begins within its time.
    assert.deepEqual(await failed([undefined, eight], [eight, six], [six, three, { debit: true, pageCount: 2 }], [ago(5.5), ago(5.2)]),
      [LOOK, until(six)]);
    // The first one after the result ends the search only if it is complete.
    assert.deepEqual(await failed([undefined, three], [three, two, { pageCount: 2 }], [two, one, { debit: true }]), [LOOK, until(three)]);
    assert.deepEqual(await failed([undefined, three], [three, two], [two, one, { debit: true }]),
      ['NOT_EXECUTED, MATCHED: NEW_PAYMENT', until(one)]);
  });

  test('a debit without a name can be on a statement that ended just before the dispatch, because the processor\'s clock is not the '
     + 'kernel\'s; one that ended long before it shows other debits', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const failed = [await sent(w, '100'), await sent(w, '200')];
    for (const p of failed) await notExecuted(w, p.provider_execution_id);
    const every = () => Promise.all(failed.map((p) => says(w, p)));
    const now = Date.parse(await dbTime());
    const [long, short] = [2 * 3600, 1800].map((seconds) => new Date(now - seconds * 1000).toISOString());
    const before = await exportStatement(w, [...await unshown(w), unnamed(`exec-${uid()}`, '100')], { to: long });
    assert.equal((await compareStatement(w, before)).breaks, 1);
    assert.deepEqual(await every(), ['NOT_EXECUTED, PENDING: NEW_PAYMENT', 'NOT_EXECUTED, PENDING: NEW_PAYMENT']);
    await exportStatement(w, [unnamed(`exec-${uid()}`, '200')], { from: long, to: short, opening: before.closing });
    assert.deepEqual(await every(), ['NOT_EXECUTED, PENDING: NEW_PAYMENT', 'NOT_EXECUTED, PENDING: INVESTIGATE']);
  });

  test('a debit without a name can hold the fee of its payment too: it counts from the amount to the amount with the whole cap',
    async () => {
      const w = await merchantWorld();
      await prefund(w, '5000');
      const failed = [await sent(w, '100', '10'), await sent(w, '200', '10'), await sent(w, '300', '10'), await sent(w, '400', '10')];
      for (const p of failed) await notExecuted(w, p.provider_execution_id);
      const every = () => Promise.all(failed.map((p) => says(w, p)));
      const [OPEN, HELD] = ['NOT_EXECUTED, PENDING: NEW_PAYMENT', 'NOT_EXECUTED, PENDING: INVESTIGATE'];
      assert.deepEqual(await every(), [OPEN, OPEN, OPEN, OPEN]);
      await period(w, (lines) => [...lines, ...['99', '201', '310', '411'].map((amount) => unnamed(`exec-${uid()}`, amount))]);
      assert.deepEqual(await every(), [OPEN, HELD, HELD, OPEN]);
    });

  test('a debit that the books hold for nobody is the payment\'s once verified evidence says so; a word that nobody verified only '
     + 'takes the permission until the next statements', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '1000');
    const p = await payout(w, { amount: '100' });
    await cancel(w, p);
    const debit = { provider_execution_id: uuid(), amount: '100', debit: `exec-${uid()}` };
    assert.equal((await executed(w, debit.provider_execution_id, '100', { movementRef: debit.debit })).outcome,
      'UNKNOWN_IDENTITY_DEBIT');
    const CLEAR = 'CANCELLED, NOT_APPLICABLE: NEW_PAYMENT';
    assert.equal(await says(w, p), CLEAR);
    const names = (authenticity: 'VERIFIED' | 'UNVERIFIED') => observe(w, {
      assertion: 'EXECUTED', amount: '100', providerExecutionId: p.provider_execution_id, movementRef: debit.debit, authenticity });
    await names('UNVERIFIED');
    const claimed = await status(w, p);
    assert.deepEqual([said(claimed), money(claimed), claimed.has_financial_exception, claimed.exception_refs],
      ['CANCELLED, PENDING: INVESTIGATE', ['0', '0', '0'], false, []]);
    await period(w);
    await period(w);
    assert.equal(await says(w, p), CLEAR);

    await rejectsWith(w.recon.call('recognize_execution', [await names('VERIFIED')]), 'VR409', /recorded with different facts/);
    await period(w);
    await period(w);
    const given = await status(w, p);
    assert.deepEqual([said(given), money(given), given.has_financial_exception, given.exception_refs],
      ['CANCELLED, CONFLICT: INVESTIGATE', ['100', '100', '0'], true, await incidents(w.book, 'book_id')]);
    await comesBack(w, f, debit);
    const returned = await status(w, p);
    assert.deepEqual([said(returned), money(returned)], ['CANCELLED, PENDING: INVESTIGATE', ['100', '0', '100']]);
    await period(w);
    assert.equal(await says(w, p), 'CANCELLED, MATCHED: NEW_PAYMENT');
  });

  test('evidence that says something else than the books is not decided: a debit that they have for another payment, until a '
     + 'statement names that one, and another amount of a debit, until the next statement', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '5000');
    const [taker, failed, doubted, back] = [await executedPayout(w, '200'), await sent(w, '200'), await sent(w, '200'),
                                            await executedPayout(w, '300')];
    for (const p of [failed, doubted]) await notExecuted(w, p.provider_execution_id);
    await comesBack(w, f, back);
    const every = () => Promise.all([taker, failed, doubted, back].map((p) => says(w, p)));
    const hears = (p: Accepted, movementRef: string, amount: string, authenticity: 'VERIFIED' | 'UNVERIFIED' = 'VERIFIED') =>
      observe(w, { assertion: 'EXECUTED', amount, providerExecutionId: p.provider_execution_id, movementRef, authenticity });
    const FREE = 'NOT_EXECUTED, PENDING: NEW_PAYMENT';
    await hears(back, back.debit, '300');
    assert.deepEqual(await every(), ['EXECUTED, PENDING: NONE', FREE, FREE, 'EXECUTED, PENDING: NEW_PAYMENT'],
      'the same facts again are no news');

    const refused = async (observation: string) => {
      const a = await recognize(w, observation);
      assert.deepEqual([a.outcome, a.refused?.code], ['REFUSED', 'VR409']);
      assert.match(a.refused!.message, /recorded with different facts/);
    };
    await refused(await hears(failed, taker.debit, '200'));
    await hears(doubted, taker.debit, '200', 'UNVERIFIED');
    await refused(await hears(back, back.debit, '400'));
    const [HELD, OTHERWISE] = ['NOT_EXECUTED, PENDING: INVESTIGATE', 'EXECUTED, PENDING: INVESTIGATE'];
    assert.deepEqual(await every(), ['EXECUTED, PENDING: NONE', HELD, HELD, OTHERWISE]);

    // The export shows the debit, and does not say whose it is.
    const lines = await unshown(w);
    const first = await period(w, (all) => all.map(({ related_ref: _, ...l }) => l));
    assert.equal(first.state, 'MATCHED');
    const [MATCHED, CONFLICT] = ['EXECUTED, MATCHED: NONE', 'NOT_EXECUTED, CONFLICT: INVESTIGATE'];
    assert.deepEqual(await every(), [MATCHED, CONFLICT, HELD, OTHERWISE]);
    await period(w);
    assert.deepEqual(await every(),
      [MATCHED, CONFLICT, 'NOT_EXECUTED, MATCHED: NEW_PAYMENT', 'EXECUTED, MATCHED: NEW_PAYMENT']);
    // The processor says it in another version of the statement.
    await compareStatement(w, await exportStatement(w, lines, { from: first.from, to: first.to }));
    assert.equal(await says(w, failed), 'NOT_EXECUTED, MATCHED: NEW_PAYMENT');
  });

  test('a result that is recognised after the statements should have shown it is a conflict before the next comparison finds it',
    async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const p = await sent(w, '100');
    const late = await observe(w, { assertion: 'EXECUTED', amount: '100', providerExecutionId: p.provider_execution_id,
                                    movementRef: `exec-${uid()}` });
    const s = await period(w);
    assert.equal(s.state, 'MATCHED');
    assert.equal(await says(w, p), 'PROCESSING, PENDING: AWAIT_RESULT');
    await w.recon.call('recognize_execution', [late]);
    const seen = await status(w, p);
    assert.deepEqual([said(seen), money(seen), seen.exception_refs], ['EXECUTED, CONFLICT: INVESTIGATE', ['100', '0', '0'], []]);
    const found = await compareStatement(w, s);
    assert.deepEqual([found.state, found.breaks], ['BREAKS', 1]);
    assert.deepEqual((await status(w, p)).exception_refs, [await incidentOf(found)]);
  });

  test('a payment that never went out may be paid again once it is over; until then a hold that is over is cancelled first',
    async () => {
    const w = await merchantWorld({ payoutReview: { from: '500', newBeneficiaryFrom: '500' } });
    await prefund(w, '10000');
    const checker = await bound('api', w.tenant, await person('checker'));
    const cancelled = await payout(w, { amount: '100', feeCap: '5' });
    await cancel(w, cancelled);
    const s = await status(w, cancelled);
    assert.equal(said(s), 'CANCELLED, NOT_APPLICABLE: NEW_PAYMENT');
    assert.deepEqual([s.fee, s.fee_status, s.finality_status, s.hold_expires_at],
      [{ charged: '0', disputed: '0' }, 'RESOLVED', 'NOT_APPLICABLE', null]);
    const refused = await payout(w, { amount: '600' });
    await checker.call('reject_payout', [refused.instruction_id, await digestOf(refused), 'not a supplier that we know']);
    assert.equal(await says(w, refused), 'CANCELLED, NOT_APPLICABLE: NEW_PAYMENT');

    const [idle, unread] = [
      await payout(w, { amount: '100', holdSeconds: 1 }), await payout(w, { amount: '600', holdSeconds: 1 })];
    assert.deepEqual([await says(w, idle), await says(w, unread)],
      ['RESERVED, NOT_APPLICABLE: AWAIT_DISPATCH', 'REVIEW, NOT_APPLICABLE: APPROVE']);
    await sleep(1100);
    assert.deepEqual([await says(w, idle), await says(w, unread)],
      ['RESERVED, NOT_APPLICABLE: CANCEL', 'REVIEW, NOT_APPLICABLE: CANCEL']);
    await cancel(w, idle);
    await w.gateway.call('expire_hold', [unread.instruction_id]);
    assert.deepEqual([await says(w, idle), await says(w, unread)],
      ['CANCELLED, NOT_APPLICABLE: NEW_PAYMENT', 'CANCELLED, NOT_APPLICABLE: NEW_PAYMENT']);

    // The processor debits both a cancelled payment and one that still waits: nobody sent either.
    const held = await payout(w, { amount: '100' });
    for (const p of [cancelled, held]) await executed(w, p.provider_execution_id, '100');
    assert.deepEqual([await says(w, cancelled), await says(w, held)],
      ['CANCELLED, CONFLICT: INVESTIGATE', 'RESERVED, CONFLICT: INVESTIGATE']);
    assert.equal((await status(w, cancelled)).finality_status, 'NOT_ESTABLISHED');
  });

  test('money that nobody ordered is disputed until it is corrected or comes back: another amount, a second debit, a fee above '
     + 'its cap and a second fee', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '10000');
    // The first of them freezes the perimeter, so everything is sent before.
    const [other, twice, again] = [await sent(w, '100'), await executedPayout(w, '200'), await sent(w, '400', '10')];
    const capped = await payoutFee(w, { amount: '300', feeCap: '10', fee: '15' });
    await executed(w, other.provider_execution_id, '90');
    const second = `exec-${uid()}`;
    await executed(w, twice.provider_execution_id, '200', { movementRef: second });
    await executed(w, again.provider_execution_id, '400');
    await fee(w, again.provider_execution_id, '4');
    const extra = `fee-${uid()}`;
    await w.recon.call('recognize_fee', [await observe(w, {
      assertion: 'FEE', amount: '3', providerExecutionId: again.provider_execution_id, movementRef: extra })]);

    const over = { order_id: capped.orderId! };
    const all = async () => {
      const s = await Promise.all([other, twice, over, again].map((p) => status(w, p)));
      return s.map((x) => [said(x), x.requested.amount, ...money(x), x.fee.charged, x.fee.disputed, x.fee_status]);
    };
    assert.deepEqual(await all(), [
      ['PROCESSING, CONFLICT: INVESTIGATE', '100', '90', '90', '0', null, '0', 'HELD'],
      ['EXECUTED, CONFLICT: INVESTIGATE', '200', '400', '200', '0', null, '0', 'HELD'],
      ['EXECUTED, CONFLICT: INVESTIGATE', '300', '300', '0', '0', '10', '5', 'DISPUTED'],
      ['EXECUTED, CONFLICT: INVESTIGATE', '400', '400', '0', '0', '4', '3', 'DISPUTED'],
    ]);
    for (const p of [other, twice, over, again]) {
      const s = await status(w, p);
      assert.deepEqual([s.exception_refs, s.has_financial_exception], [await incidents(p.order_id), true]);
      assert.equal(s.exception_refs.length, 1);
    }

    await comesBack(w, f, debited(twice, '200', second));
    await comesBack(w, f, debited(again, '3', extra));
    const c = await f.makerA.call<Proposed>('propose_fee_correction',
      [await feeStatement(w, capped, '10'), 'the statement shows the cap', 600]);
    await f.checkerB.call('approve_fee_correction', [c.proposal_id, c.payload_digest]);
    assert.deepEqual((await all()).slice(1), [
      ['EXECUTED, PENDING: NONE', '200', '400', '0', '200', null, '0', 'HELD'],
      ['EXECUTED, PENDING: NONE', '300', '300', '0', '0', '10', '0', 'RESOLVED'],
      ['EXECUTED, PENDING: NONE', '400', '400', '0', '0', '4', '0', 'RESOLVED'],
    ]);
    await period(w);
    assert.deepEqual((await all()).map((x) => x[0]), ['PROCESSING, CONFLICT: INVESTIGATE', 'EXECUTED, MATCHED: NONE',
      'EXECUTED, MATCHED: NONE', 'EXECUTED, MATCHED: NONE']);
    await assertBookIntegrity(w.book);
  });

  test('a complete statement that shows a payment otherwise is a conflict of that payment and of no other one, until another '
     + 'version of the statement or a correction agrees', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '10000');
    const [right, wrong, absent, doubled, back, named, cancelled] = [
      await executedPayout(w, '100'), await executedPayout(w, '110'), await executedPayout(w, '120'),
      await executedPayout(w, '130'), await executedPayout(w, '140'), await executedPayout(w, '150'),
      await payout(w, { amount: '160' })];
    await cancel(w, cancelled);
    const all = [right, wrong, absent, doubled, back, named, cancelled];
    const every = () => Promise.all(all.map((p) => says(w, p)));
    const AWAITED = [...Array<string>(6).fill('EXECUTED, PENDING: NONE'), 'CANCELLED, NOT_APPLICABLE: NEW_PAYMENT'];
    assert.deepEqual(await every(), AWAITED);

    const lines = await unshown(w);
    const more = (related_ref: string, event_type: string, direction: StatementLine['direction'], amount: string): StatementLine =>
      ({ movement_ref: `line-${uid()}`, event_type, direction, amount, related_ref });
    const altered = lines.filter((l) => l.movement_ref !== absent.debit).map((l) => {
      if (l.movement_ref === wrong.debit) return { ...l, amount: '109' };
      return l.movement_ref === named.debit ? { ...l, related_ref: cancelled.provider_execution_id } : l;
    });
    altered.push(more(doubled.provider_execution_id, 'EXECUTED', 'DEBIT', '130'),
                 more(back.debit, 'EXECUTION_REVERSAL', 'CREDIT', '140'));
    const s = await exportStatement(w, altered);
    // Recorded and not compared yet: a line that names a payment is a claim, and nothing is matched.
    const ONE = 'EXECUTED, PENDING: NONE';
    const CLAIMED = 'EXECUTED, PENDING: INVESTIGATE';
    assert.deepEqual(await every(), [ONE, ONE, ONE, CLAIMED, CLAIMED, ONE, 'CANCELLED, PENDING: INVESTIGATE']);
    const r = await compareStatement(w, s);
    assert.deepEqual([r.state, r.breaks], ['BREAKS', 5]);
    const CONFLICT = 'EXECUTED, CONFLICT: INVESTIGATE';
    assert.deepEqual(await every(), ['EXECUTED, MATCHED: NONE', CONFLICT, CONFLICT, CONFLICT, CONFLICT, CONFLICT,
      'CANCELLED, CONFLICT: INVESTIGATE']);
    const incident = await incidentOf(r);
    assert.deepEqual(await Promise.all(all.map(async (p) => (await status(w, p)).exception_refs)),
      [[], ...Array<string[]>(6).fill([incident])]);
    assert.deepEqual(money(await status(w, doubled)), ['130', '0', '0'], 'what only the statement says is not in the books');

    // The processor corrects its statement, except the debit that it took otherwise: two people correct that one.
    const v2 = await exportStatement(w, lines.map((l) => (l.movement_ref === wrong.debit ? { ...l, amount: '109' } : l)),
      { from: s.from, to: s.to });
    assert.deepEqual(await every(), AWAITED, 'a new version matches nothing before it is compared');
    await compareStatement(w, v2);
    const MATCHED = 'EXECUTED, MATCHED: NONE';
    const REST = [MATCHED, MATCHED, MATCHED, MATCHED, 'CANCELLED, NOT_APPLICABLE: NEW_PAYMENT'];
    assert.deepEqual(await every(), [MATCHED, CONFLICT, ...REST]);
    const c = await f.makerA.call<Proposed>('propose_debit_correction',
      [await debitStatement(w, wrong, '109'), 'the statement shows another debit', 600]);
    await f.checkerB.call('approve_debit_correction', [c.proposal_id, c.payload_digest]);
    // It took another amount than ordered, so it has no result again, and the debit is disputed.
    assert.deepEqual([await every(), money(await status(w, wrong))],
      [[MATCHED, 'UNKNOWN, CONFLICT: INVESTIGATE', ...REST], ['109', '109', '0']]);
    await assertBookIntegrity(w.book);
  });

  test('an executed payment that the processor calls not executed is a conflict until a complete statement that began later '
     + 'still shows the debit', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const p = await executedPayout(w, '100');
    await period(w);
    assert.equal(await says(w, p), 'EXECUTED, MATCHED: NONE');
    assert.equal((await notExecuted(w, p.provider_execution_id)).outcome, 'CONTRADICTS_EXECUTION');
    const s = await status(w, p);
    assert.equal(said(s), 'EXECUTED, CONFLICT: INVESTIGATE');
    assert.deepEqual([money(s), s.has_financial_exception, s.exception_refs], [['100', '0', '0'], true, await incidents(p.order_id)]);
    await period(w);
    assert.equal(await says(w, p), 'EXECUTED, CONFLICT: INVESTIGATE');
    await period(w);
    assert.equal(await says(w, p), 'EXECUTED, MATCHED: NONE');
  });

  test('a statement that is not compared, not verified, or not the whole of its time matches nothing and settles nothing',
    async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const p = await executedPayout(w, '100');
    const lines = await unshown(w);
    const from = await dbTime();
    const s = await exportStatement(w, lines, { authenticity: 'UNVERIFIED' });
    const PENDING = 'EXECUTED, PENDING: NONE';
    assert.equal(await says(w, p), PENDING);
    assert.deepEqual((await compareStatement(w, s)).gaps, ['UNVERIFIED']);
    assert.equal(await says(w, p), PENDING);
    assert.equal((await status(w, p)).evidence.statements_until, null);
    const whole = await exportStatement(w, lines, { from: s.from, to: s.to });
    assert.equal((await compareStatement(w, whole)).state, 'MATCHED');
    assert.equal(await says(w, p), 'EXECUTED, MATCHED: NONE');

    // A second statement inside the time of the first one is not complete, whatever it says and however early it ends.
    const inside = await exportStatement(w, lines.filter((l) => l.movement_ref === p.debit).map((l) => ({ ...l, amount: '90' })),
      { from, to: s.to, opening: '1000' });
    assert.equal((await compareStatement(w, inside)).state, 'INCOMPLETE');
    const after = await status(w, p);
    assert.equal(said(after), 'EXECUTED, MATCHED: NONE');
    assert.equal(after.evidence.statements_until, `${s.to.slice(0, 23)}Z`);
  });

  test('a statement behind a hole proves nothing, however well it matches by itself: the debit can be in the hole', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const p = await payout(w, { amount: '100' });
    await cancel(w, p);
    const before = await period(w);
    await observe(w, { assertion: 'EXECUTED', amount: '100', providerExecutionId: p.provider_execution_id,
                       movementRef: `exec-${uid()}` });
    const hole = { from: before.to, to: await dbTime(), opening: before.closing };
    const behind = await exportStatement(w, [], { from: hole.to, opening: before.closing });
    assert.deepEqual((await compareStatement(w, behind)).gaps, ['PRIOR_PERIOD']);
    assert.equal((await period(w)).state, 'MATCHED');
    const s = await status(w, p);
    assert.equal(said(s), 'CANCELLED, PENDING: INVESTIGATE');
    assert.equal(s.evidence.statements_until, `${before.to.slice(0, 23)}Z`);
    await compareStatement(w, await exportStatement(w, [], hole));
    assert.equal((await compareStatement(w, behind)).state, 'MATCHED');
    assert.equal(await says(w, p), 'CANCELLED, NOT_APPLICABLE: NEW_PAYMENT');
  });

  test('a payout that came back is paid again only when all of it did; a refund that came back needs a person', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '1000');
    const p = await executedPayout(w, '100');
    const reported = await reportReturn(w, p, { amount: '40' });
    assert.equal(await says(w, p), 'EXECUTED, PENDING: AWAIT_RETURN');
    await f.checkerB.call('reject_reversal_evidence', [reported.reversal_id, 'the bank knows no such return']);
    assert.equal(await says(w, p), 'EXECUTED, PENDING: NONE');
    await comesBack(w, f, { ...p, amount: '40' });
    assert.deepEqual([await says(w, p), money(await status(w, p))], ['EXECUTED, PENDING: NONE', ['100', '0', '40']]);
    await comesBack(w, f, { ...p, amount: '60' });
    assert.deepEqual([await says(w, p), money(await status(w, p))], ['EXECUTED, PENDING: NEW_PAYMENT', ['100', '0', '100']]);

    const c = await collect(w, '500');
    const q = await refund(w, c.collectionId, '500');
    const asked = await status(w, q);
    assert.deepEqual([asked.direction, asked.refund_of_collection_id, said(asked)],
      ['REFUND', c.collectionId, 'RESERVED, NOT_APPLICABLE: AWAIT_DISPATCH']);
    await dispatch(w, q.instruction_id);
    const debit = `exec-${uid()}`;
    await executed(w, q.provider_execution_id, '500', { movementRef: debit });
    await comesBack(w, f, debited(q, '500', debit));
    assert.equal(await says(w, q), 'EXECUTED, PENDING: INVESTIGATE');
    await rejectsWith(refund(w, c.collectionId, '500'), 'VR402', /refundable remainder 0/);
  });

  test('a refund that was not executed is made again; after a contradictory result no refund of that payer is, as the kernel '
     + 'takes none', async () => {
    const w = await merchantWorld();
    const f = await financeFor(w.tenant);
    await prefund(w, '1000');
    const c = await collect(w, '500');
    const first = await refund(w, c.collectionId, '300');
    await dispatch(w, first.instruction_id);
    await notExecuted(w, first.provider_execution_id);
    assert.equal(await says(w, first), 'NOT_EXECUTED, PENDING: NEW_PAYMENT');
    const second = await refund(w, c.collectionId, '300');
    await cancel(w, second);
    assert.equal(await says(w, second), 'CANCELLED, NOT_APPLICABLE: NEW_PAYMENT');

    const debit = `exec-${uid()}`;
    await executed(w, first.provider_execution_id, '300', { movementRef: debit });
    await comesBack(w, f, debited(first, '300', debit));
    await period(w);
    await period(w);
    assert.deepEqual([await says(w, first), await says(w, second)],
      ['NOT_EXECUTED, MATCHED: INVESTIGATE', 'CANCELLED, NOT_APPLICABLE: INVESTIGATE']);
    // Two people lift the freeze that the debit caused; the payer's refunds stay blocked.
    await behindTheTriggers(`UPDATE vr.book SET restriction_state = 'OPEN', restriction_reason = NULL WHERE book_id = $1`, [w.book]);
    await rejectsWith(refund(w, c.collectionId, '300'), 'VR423', /contradictory refund result/);
  });

  test('only a key of the merchant that may read asks, and only about the merchant\'s own payments; the answer names no execution, '
     + 'no movement and no person, and neither a pause, a freeze nor a word about another merchant\'s account changes it',
    async () => {
    const [w, other] = [await merchantWorld(), await merchantWorld()];
    const f = await financeFor(w.tenant);
    await prefund(w, '1000');
    const p = await executedPayout(w, '100');
    const debit = `exec-${uid()}`;
    await executed(w, p.provider_execution_id, '100', { movementRef: debit });
    await w.ops.call('pause_tenant', ['the provider debits twice']);
    const s = await status(w, p, await apiKey(w.tenant, ['read']));
    assert.equal(said(s), 'EXECUTED, CONFLICT: INVESTIGATE');
    const text = JSON.stringify(s);
    const hidden = [p.provider_execution_id, p.instruction_id, p.reservation_id, p.debit, debit, w.perimeter, w.recon.login,
                    w.api.login, 'EXTRA_DEBIT'];
    assert.deepEqual(hidden.filter((x) => text.includes(x)), []);

    await prefund(other, '1000');
    const free = await payout(other, { amount: '100' });
    await cancel(other, free);
    await observe(w, { assertion: 'EXECUTED', amount: '100', providerExecutionId: free.provider_execution_id,
                       movementRef: `exec-${uid()}` });
    assert.equal(await says(other, free), 'CANCELLED, NOT_APPLICABLE: NEW_PAYMENT');

    const scope = /^payment_status: VR403 payment is not in the caller's scope$/;
    await rejectsWith(status(other, p), 'VR403', scope);
    await rejectsWith(status(w, { order_id: uuid() }), 'VR403', scope);
    await rejectsWith(status(w, p, await apiKey(w.tenant, ['collection', 'payout'])), 'VR403', /scopes do not include read/);
    for (const k of [w.gateway, w.evidence, w.recon, w.ops, f.makerA]) await rejectsWith(status(w, p, k), '42501');
    await rejectsWith(w.api.pool.query('SELECT vr.payment_view($1, $2, now())', [w.tenant, p.order_id]), '42501');
  });
});

describe('what a merchant may know after a restore, and while something happens', () => {
  test('after a restore nothing is said before the resume; then a receipt that the ledger does not explain is a conflict, and a '
     + 'payment that the backup lacks is not called unknown', async () => {
    const primary = await copyDatabase('vr_primary');
    const before = await merchantWorld({ database: primary });
    await prefund(before, '10000');
    const [cancelled, crossed, borrowed, rebuilt, idle, inFlight] = [
      await payout(before, { amount: '100' }), await payout(before, { amount: '200' }), await payout(before, { amount: '300' }),
      await payout(before, { amount: '400' }), await payout(before, { amount: '500' }), await sent(before, '600')];
    await cancel(before, cancelled);
    assert.equal(await says(before, cancelled), 'CANCELLED, NOT_APPLICABLE: NEW_PAYMENT');
    // After the backup the primary accepts two more payments. What it sent then is known only from its receipts.
    const database = await copyDatabase('vr_backup', primary);
    const [lost, doubted] = [await payout(before, { amount: '700' }), await payout(before, { amount: '800' })];
    const facts = [await orderFacts(adminFor(primary), lost.order_id), await orderFacts(adminFor(primary), doubted.order_id)];
    const receipts: DispatchReceipt[] = [];
    for (const p of [cancelled, crossed, rebuilt, lost, doubted]) {
      receipts.push(await dispatchReceipt(adminFor(primary), p.instruction_id));
    }
    // One payment went out under the identity of another one, and a second receipt names another amount.
    receipts[1]!.p_provider_execution_id = borrowed.provider_execution_id;
    receipts.push({ ...receipts[4]!, p_receipt_ref: `receipt-${uid()}`, p_amount: '801' });
    await dropDatabase(primary);

    const db = adminFor(database);
    const w = await worldIn(before, database);
    const f = await financeFor(w.tenant, database);
    const prov = await provisioner(database);
    const recovery = await prov.call<{ recovery_id: string }>('prov_begin_recovery', ['restore drill']);
    const presented: { outcome: string; receipt_id: string }[] = [];
    for (const r of receipts) presented.push(await w.recon.call('reconstruct_dispatch', r));
    assert.deepEqual(presented.map((r) => r.outcome),
      ['CONFLICT', 'CONFLICT', 'RECONSTRUCTED', 'MISSING_IDENTITY', 'MISSING_IDENTITY', 'MISSING_IDENTITY']);
    const unknown = { order_id: uuid() };
    const everyone = [cancelled, crossed, borrowed, rebuilt, idle, inFlight, lost, doubted, unknown];
    const RESTORED = /has not resumed since a recovery: this payment may have been sent .* so do not pay again/;
    for (const p of everyone) await rejectsWith(status(w, p), 'VR423', RESTORED);
    await prov.call('prov_complete_recovery_inventory', [recovery.recovery_id, receipts.length]);
    for (const p of everyone) await rejectsWith(status(w, p), 'VR423', RESTORED);

    await resume(w, f);
    assert.deepEqual(await Promise.all([cancelled, crossed, borrowed, rebuilt, idle, inFlight].map((p) => says(w, p))), [
      'CANCELLED, CONFLICT: INVESTIGATE', 'RESERVED, CONFLICT: INVESTIGATE', 'RESERVED, CONFLICT: INVESTIGATE',
      'UNKNOWN, PENDING: AWAIT_RESULT', 'RESERVED, NOT_APPLICABLE: CANCEL', 'PROCESSING, PENDING: AWAIT_RESULT']);
    const about = await incidents(w.book, 'book_id', db);
    assert.equal(about.length, 5);
    for (const p of [cancelled, crossed, borrowed]) assert.deepEqual((await status(w, p)).exception_refs, about);
    for (const p of [rebuilt, idle]) assert.deepEqual((await status(w, p)).exception_refs, []);
    // The conflict outlives a cancellation: the receipt still says that the payment went out.
    for (const p of [borrowed, idle]) await cancel(w, p);
    assert.deepEqual([await says(w, borrowed), await says(w, idle)],
      ['CANCELLED, CONFLICT: INVESTIGATE', 'CANCELLED, NOT_APPLICABLE: INVESTIGATE'], 'one that the backup lacks may pay it again (0047)');

    for (const p of [lost, doubted]) {
      await rejectsWith(status(w, p), 'VR423', /sent after the backup, and the restored ledger lacks it: do not pay again/);
    }
    await rejectsWith(status(w, unknown), 'VR403', /not in the caller's scope/);
    // Another merchant learns nothing of this one's receipts.
    await rejectsWith(status(await merchantWorld({ database }), lost), 'VR403', /not in the caller's scope/);
    // Two people bring both back, each from its first receipt. The second receipt of one still says something else.
    for (const n of [0, 1]) {
      await approveReconstruction(f.checkerB, await proposeReconstruction(f.makerA, presented[3 + n]!.receipt_id, facts[n]!));
    }
    assert.deepEqual([await says(w, lost), await says(w, doubted), await says(w, idle)],
      ['UNKNOWN, PENDING: AWAIT_RESULT', 'UNKNOWN, CONFLICT: INVESTIGATE', 'CANCELLED, NOT_APPLICABLE: NEW_PAYMENT']);
    // Now only their own receipts hold the two that were cancelled.
    for (const p of [cancelled, borrowed]) assert.equal(await says(w, p), 'CANCELLED, CONFLICT: INVESTIGATE');
  });

  test('after a restore the books lack what the lost primary heard, and the time of a dispatch: nothing that was sent is paid again '
     + 'before a whole statement after the recovery, nor while one of any day shows a debit that can be its own', async () => {
    const primary = await copyDatabase('vr_primary');
    const before = await merchantWorld({ database: primary });
    await prefund(before, '10000');
    const [quiet, late, known] = [await sent(before, '100'), await sent(before, '200'), await sent(before, '300')];
    const [rebuilt, idle] = [await payout(before, { amount: '400' }), await payout(before, { amount: '500' })];
    const [OPEN, WAITS, MATCHED] = ['NOT_EXECUTED, PENDING: NEW_PAYMENT', 'NOT_EXECUTED, PENDING: INVESTIGATE',
                                    'NOT_EXECUTED, MATCHED: NEW_PAYMENT'];
    const CONFLICT = 'NOT_EXECUTED, CONFLICT: INVESTIGATE';
    for (const p of [quiet, late]) await notExecuted(before, p.provider_execution_id);
    assert.deepEqual([await says(before, quiet), await says(before, late)], [OPEN, OPEN]);
    const database = await copyDatabase('vr_backup', primary);
    // After the backup the primary sends one payment that the backup holds, accepts and sends another one, and hears that one was
    // debited after the proof.
    await dispatch(before, rebuilt.instruction_id);
    const lost = await sent(before, '600');
    await executed(before, late.provider_execution_id, '200');
    assert.equal(await says(before, late), CONFLICT);
    const facts = await orderFacts(adminFor(primary), lost.order_id);
    const receipts: DispatchReceipt[] = [];
    for (const p of [known, rebuilt, lost]) receipts.push(await dispatchReceipt(adminFor(primary), p.instruction_id));
    await dropDatabase(primary);

    const db = adminFor(database);
    const w = await worldIn(before, database);
    const f = await financeFor(w.tenant, database);
    const prov = await provisioner(database);
    const recovery = await prov.call<{ recovery_id: string }>('prov_begin_recovery', ['restore drill']);
    const presented: { outcome: string; receipt_id: string }[] = [];
    for (const r of receipts) presented.push(await w.recon.call('reconstruct_dispatch', r));
    assert.deepEqual(presented.map((r) => r.outcome), ['ALREADY_RECORDED', 'RECONSTRUCTED', 'MISSING_IDENTITY']);
    await prov.call('prov_complete_recovery_inventory', [recovery.recovery_id, receipts.length]);
    await resume(w, f);
    await approveReconstruction(f.checkerB, await proposeReconstruction(f.makerA, presented[2]!.receipt_id, facts));
    await approveUnfreeze(f.checkerB, await proposeUnfreeze(w));

    // What was never sent, and what is accepted after the recovery, does not wait. The proof of the others is not enough.
    await cancel(w, idle);
    assert.equal(await says(w, idle), 'CANCELLED, NOT_APPLICABLE: NEW_PAYMENT');
    const fresh = await sent(w, '700');
    for (const p of [known, rebuilt, lost, fresh]) await notExecuted(w, p.provider_execution_id);
    const every = () => Promise.all([quiet, late, known, rebuilt, lost, fresh].map((p) => says(w, p)));
    assert.deepEqual(await every(), [WAITS, WAITS, WAITS, WAITS, WAITS, OPEN]);

    // One statement ended two hours before these books heard of any dispatch. It shows three debits that name nobody.
    const long = new Date(Date.parse(await dbTime(db)) - 2 * 3600 * 1000).toISOString();
    const first = await exportStatement(w, [...await unshown(w, db),
      ...['300', '400', '600'].map((amount) => unnamed(`exec-${uid()}`, amount))], { to: long, db });
    assert.equal((await compareStatement(w, first)).breaks, 3);
    assert.deepEqual(await every(), [WAITS, WAITS, WAITS, WAITS, WAITS, OPEN]);
    // The next one reaches past the recovery, and it shows the debit that the lost primary had heard of.
    const heard: StatementLine = { ...unnamed(`exec-${uid()}`, '200'), related_ref: late.provider_execution_id };
    await period(w, (lines) => [...lines, heard], db);
    assert.deepEqual(await every(), [WAITS, CONFLICT, WAITS, WAITS, WAITS, OPEN]);
    // The one after it began after the recovery. The backup knew when the third was sent, and nobody knows it of the next two.
    await period(w, undefined, db);
    assert.deepEqual(await every(), [MATCHED, CONFLICT, MATCHED, WAITS, WAITS, MATCHED]);
    await assertBookIntegrity(w.book, db);
  });

  test('a debit without a name on a statement of the time that a restore lost can be of any payment sent before it, also of one that '
     + 'the statements had closed', async () => {
    const primary = await copyDatabase('vr_primary');
    const before = await merchantWorld({ database: primary });
    await prefund(before, '5000');
    const [closed, other, taker] = [await sent(before, '100'), await sent(before, '200'), await sent(before, '100')];
    for (const p of [closed, other]) await notExecuted(before, p.provider_execution_id);
    for (let n = 0; n < 2; n++) await period(before, undefined, adminFor(primary));
    const MATCHED = 'NOT_EXECUTED, MATCHED: NEW_PAYMENT';
    assert.deepEqual([await says(before, closed), await says(before, other)], [MATCHED, MATCHED]);
    const database = await copyDatabase('vr_backup', primary);
    await dropDatabase(primary);

    const db = adminFor(database);
    const w = await worldIn(before, database);
    const prov = await provisioner(database);
    const recovery = await prov.call<{ recovery_id: string }>('prov_begin_recovery', ['restore drill']);
    await prov.call('prov_complete_recovery_inventory', [recovery.recovery_id, 0]);
    await resume(w, await financeFor(w.tenant, database));
    const both = () => Promise.all([closed, other].map((p) => says(w, p)));
    assert.deepEqual(await both(), ['NOT_EXECUTED, MATCHED: INVESTIGATE', 'NOT_EXECUTED, MATCHED: INVESTIGATE']);

    // The lost primary may have heard whose debit this was. These books learn it only from evidence.
    const strange = `exec-${uid()}`;
    await period(w, (lines) => [...lines, unnamed(strange, '100')], db);
    await period(w, undefined, db);
    assert.deepEqual(await both(), ['NOT_EXECUTED, PENDING: INVESTIGATE', MATCHED]);
    await executed(w, taker.provider_execution_id, '100', { movementRef: strange });
    assert.deepEqual(await both(), [MATCHED, MATCHED]);
    await assertBookIntegrity(w.book, db);
  });

  test('the answer waits for no recognition, and it is of one moment: a result that comes while it is read is in all of it or in '
     + 'none', async () => {
    const w = await merchantWorld();
    await prefund(w, '1000');
    const p = await sent(w, '100');
    const evidence = () => observe(w, { assertion: 'EXECUTED', amount: '100', providerExecutionId: p.provider_execution_id,
                                        movementRef: `exec-${uid()}` });
    // The recognition holds the book and the payment until it commits.
    const slow = await stopsAtCommit('reconciliation', w.tenant);
    const hurried = await bound('api', w.tenant, null,
      { beforeCommand: async (client) => { await client.query(`SET LOCAL lock_timeout = '2s'`); } });
    const recognised = slow.k.call('recognize_execution', [await evidence()]);
    await slow.atCommit;
    assert.equal(said(await status(w, p, hurried)), 'PROCESSING, PENDING: AWAIT_RESULT');
    slow.release();
    await recognised;
    assert.equal(await says(w, p), 'EXECUTED, PENDING: NONE');

    // The question stops at the statements, after it read the payment; a second debit is recognised meanwhile.
    const second = await evidence();
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await client.query('LOCK TABLE vr.statement IN ACCESS EXCLUSIVE MODE');
      const asked = status(w, p);
      await waitsForLock(w.api);
      await w.recon.call('recognize_execution', [second]);
      await client.query('COMMIT');
      const s = await asked;
      assert.deepEqual([said(s), money(s), s.has_financial_exception, s.exception_refs],
        ['EXECUTED, PENDING: INVESTIGATE', ['100', '0', '0'], false, []]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    const now = await status(w, p);
    assert.deepEqual([said(now), money(now), now.has_financial_exception],
      ['EXECUTED, CONFLICT: INVESTIGATE', ['200', '100', '0'], true]);
  });
});
