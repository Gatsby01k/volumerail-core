// What a command reads does not grow with what merchants have done before, and does not depend on what others have (0051 to 0054).
//
// There is no clock here: a time would say how fast this computer is. In the transaction of each command the test asks
// PostgreSQL how many rows every table has given, to scans and through its indexes, and compares that with a limit.
//
// One database holds 300 merchants that have done everything once, a big one with more than a thousand payments, and a small one.
// With a hundred some tables are still so small that PostgreSQL reads them whole for every row that refers to them, and the
// numbers would say how small they are.
// What the big one did in an hour is written again and again, as if it had done it before (history.ts). Then the big and the
// small one do all of it once more.
//
// Two more are about statements. In one an account has fifteen hundred periods behind it, and a thousand others have statements of
// the same days, when a statement is compared and when a payment is made. In the other the processor gives the lines of five
// hundred accounts the same names. In one PostgreSQL last looked at the payments when none was open. In one eleven hundred payments
// wait for each step of a gateway, which is told of sixteen of them, behind three hundred that it has to wait for. So do the requests to
// players in another. And in one there are twice as many in doubt that nobody sends any more.

import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import type pg from 'pg';
import { COMMANDS, type Command, type Kernel } from '../../modules/finance/kernel.ts';
import { moment, repeat, type Span } from './history.ts';
import { Reads } from './reads.ts';
import {
  admin, adminFor, askPlayer, approveBatch, approveResume, approveUnfreeze, askAll, assertComparisons, assertProgress, behindTheTriggers, beneficiary,
  bound, collect, collectionFee, commitBatch, compareStatement, copyDatabase, databaseAt, dbTime, dispatch, dropScratch, executed, executedPayout,
  exportStatement,
  fee, financeFor, hoursPass, integrate, INTEGRATION, lowerLimits, merchantWorld, nameless, notExecuted, notificationChannel, observe, openEvidence, payout,
  PAYOUT_LIMITS, person, prefund,
  proposeBatch, proposeCollectionCorrection, proposeCollectionMatch, proposeCorrection, proposeDebitCorrection, proposeDestination,
  proposeFeeCorrection, proposeLimits, proposeMatch, proposePaymentReversal, proposeResume, proposeReturn, proposeUnfreeze, provisioner, recognize,
  recordGroup, releaseEvidence, reportReturn, reportSettlementReturn, resume, saidAgain, scalar, sha, sleep, uid, timeOver, type Accepted, type BookOfWork,
  type Compared, type GatewayWork, type MerchantWorld, type OpenQuestions, type Page, type Proposed, type RequestWork, type StatementLine,
} from './harness.ts';

/** How long the first statement of a merchant is. */
const HOURS = 4;
/** For how many seconds the processor of a merchant that works takes the same request once. The gateway closes what is in doubt for longer. */
const ONCE = 600;
/** Rows of one table that one command may read. The big merchant has more in every table that payments fill. */
const LIMIT = 1_000;
const FILLED = ['beneficiary_version', 'entry', 'execution_instruction', 'external_movement', 'idempotency', 'journal',
  'notification_delivery', 'observation', 'outbox', 'payment_order', 'reservation', 'send_authorization', 'statement_line'];

/** What still grows with the merchant's own history, and in which tables. The queue lists all that is open, a check counts it and all
 *  that has not arrived, and whoever disables a channel is told what it leaves undelivered: next to a big merchant a small one's reads
 *  no more than other commands. */
const GROWS_WITH_ITS_OWN: Partial<Record<Command, readonly string[]>> = {
  check_overdue_work: ['notification_delivery', 'outbox'],
  // As the queue, whose items it tells of.
  announce_late_work: ['notification_delivery', 'outbox', 'login_binding'],
  disable_notification_channel: ['notification_delivery', 'outbox'],
  // Row security asks who the caller is, once for each question about each payment that is open.
  work_queue: ['notification_delivery', 'outbox', 'login_binding'],
};
const grows = (what: string): boolean => {
  const [command, table] = what.split(' ') as [Command, string];
  return GROWS_WITH_ITS_OWN[command]?.includes(table) ?? false;
};

/** What these two do not do: the work of setting up, the platform's own book, and what follows a recovery. */
const NOT_MEASURED: readonly Command[] = [
  ...COMMANDS.filter((c) => c.startsWith('prov_')),
  'record_founder_funding', 'issue_service_invoice', 'record_invoice_payment', 'propose_invoice_reversal',
  'approve_invoice_reversal', 'propose_credit_note', 'approve_credit_note', 'record_credit_refund',
  'reconstruct_dispatch', 'propose_order_reconstruction', 'approve_order_reconstruction',
  'reconstruct_settlement', 'propose_batch_reconstruction', 'approve_batch_reconstruction',
];

interface Merchant {
  db: pg.Pool; reads: Reads; w: MerchantWorld;
  /** Two people of the merchant's, two in finance. */
  payer: Kernel; approver: Kernel; maker: Kernel; checker: Kernel;
  destination: string; channel: string;
  /** The end of the last statement and its closing balance. */
  shown: string; balance: string;
  raises: number;
}

async function open(database: string, resendSeconds?: number): Promise<Merchant> {
  const db = adminFor(database);
  const reads = new Reads();
  // One connection for each login: PostgreSQL keeps a plan after a few calls, and that one is measured as well.
  const w = await merchantWorld({
    database, poolMax: 1, options: reads.options,
    payoutReview: { from: '1000000', newBeneficiaryFrom: '1000000' },
    payoutVelocity: { amount: `1${'0'.repeat(20)}`, count: 1_000_000 },
  });
  if (resendSeconds !== undefined) await integrate(await provisioner(database), w.processorParty, w.asset, { resendSeconds });
  const login = async (purpose: 'api' | 'finance', name: string): Promise<Kernel> =>
    bound(purpose, w.tenant, await person(name, database), reads.options, 1, database);
  const [payer, approver, maker, checker] = await Promise.all(
    [login('api', 'payer'), login('api', 'approver'), login('finance', 'maker'), login('finance', 'checker')]);
  const { channel_id } = await notificationChannel(w.tenant, 'payments', ['order.executed', 'order.reserved'], { database });
  const from = new Date(Date.now() - HOURS * 3_600_000).toISOString();
  const m: Merchant = { db, reads, w, payer, approver, maker, checker, destination: '', channel: channel_id, shown: from,
                        balance: '0', raises: 0 };
  const p = await proposeDestination(maker, w.book);
  m.destination = (await checker.call<{ destination_id: string }>('approve_settlement_destination', [p.proposal_id, p.payload_digest])).destination_id;
  return m;
}

const approve = (m: Merchant, command: Command, p: Proposed) => m.checker.call(command, [p.proposal_id, p.payload_digest]);

/** What PostgreSQL remembers of the payments if it last looked when every one of them was over: the two indexes of the open ones
 *  are empty, and there is no other state. Which of the two a plan prefers then depends on how well the payments are ordered on the
 *  disk by the one or the other, and with random identifiers that is chance. Here it speaks for the wrong one. */
async function quietMoment(db: pg.Pool): Promise<void> {
  const of = `'schemaname', 'vr', 'version', current_setting('server_version_num')::integer, 'relname'`;
  const column = (name: string, ...what: string[]) =>
    db.query(`SELECT pg_restore_attribute_stats(${of}, 'payment_order', 'attname', '${name}', 'inherited', false, ${what.join(', ')})`);
  await db.query('ALTER TABLE vr.payment_order SET (autovacuum_enabled = off)'); // it does not look again meanwhile
  await db.query(`SELECT pg_restore_relation_stats(${of}, i, 'relpages', 2, 'reltuples', 0::real)
                    FROM unnest(ARRAY['payment_order_open', 'payment_order_refund_open']) i`);
  await column('state', `'null_frac', 0::real, 'n_distinct', 1::real, 'most_common_vals', '{EXECUTED}', 'most_common_freqs', '{1}'::real[]`);
  await column('book_id', `'correlation', 1::real`);
  await column('tenant_id', `'correlation', 0::real`);
}

/** The longest period that a merchant may ask about. */
const lastYear = () => [new Date(Date.now() - 365 * 86_400_000), new Date()].map((x) => x.toISOString().slice(0, 10));

/** Payouts that go through, one that is cancelled, one that the processor did not make, and a refund. */
async function pay(m: Merchant): Promise<void> {
  const { w } = m;
  const asked = (a: Accepted) => w.api.call('payment_status', [a.order_id]);
  await prefund(w, '100000');
  for (let i = 0; i < 5; i++) {
    const p = await payout(w, { amount: '100', feeCap: '10' });
    await dispatch(w, p.instruction_id);
    await executed(w, p.provider_execution_id, '100');
    await fee(w, p.provider_execution_id, '3');
    await asked(p);
  }
  const cancelled = await payout(w, { amount: '70' });
  await w.api.call('cancel_order', [cancelled.order_id]);
  await asked(cancelled);
  const to = await beneficiary(w);
  const failed = await payout(w, { amount: '60', beneficiary: to });
  await dispatch(w, failed.instruction_id);
  await notExecuted(w, failed.provider_execution_id);
  await asked(failed);
  await w.api.call('payout_headroom', [w.book, to]);
  await w.api.call('merchant_position', []);
  await w.api.call('merchant_work', []);
  await w.api.call('merchant_fees', lastYear());
  await w.api.call('payment_figures', lastYear());
  const c = await collect(w, '1000');
  await collectionFee(w, c, '5');
  const refund = await w.api.call<Accepted>('accept_refund', [`idem-${uid()}`, `refund-${uid()}`, c.collectionId, '300', '0']);
  await dispatch(w, refund.instruction_id);
  await executed(w, refund.provider_execution_id, '300');
  await asked(refund);
  await w.api.call('collection_status', [c.collectionId]);
  for (const name of [refund.provider_execution_id, c.movementRef, refund.order_id]) await w.api.call('find_payments', [name]);
  // Three players are asked: one pays, one does not, and the merchant changes its mind about the third.
  const [pays, refuses, spared] = [await askPlayer(w), await askPlayer(w), await askPlayer(w)];
  await w.api.call('cancel_collection', [spared.intent_id]);
  for (const x of [pays, refuses]) {
    await w.gateway.call('dispatch_collection', [x.intent_id, `send-${uid()}`]);
    await w.gateway.call('record_collection_outcome', [x.intent_id, 'ACKNOWLEDGED']);
  }
  await w.recon.call('recognize_collection', [await observe(w, { assertion: 'COLLECTION_CREDIT', amount: '100', movementRef: `collection-${uid()}`,
                                                                 payerRef: pays.payer, providerExecutionId: pays.provider_execution_id })]);
  await notExecuted(w, refuses.provider_execution_id);
  // The gateway shows what has left last, which it does before every send.
  const left = [failed, refund].map((p) => ({ kind: 'PAYMENT', id: p.instruction_id, epoch: 1 }))
    .concat([pays, refuses].map((x) => ({ kind: 'REQUEST', id: x.intent_id, epoch: 1 })));
  const shown = await w.gateway.call<{ known: boolean; show_earlier: boolean }>('check_sends', [w.perimeter, JSON.stringify(left)]);
  assert.deepEqual([shown.known, shown.show_earlier], [true, false]);
  for (const x of [pays, refuses, spared]) await w.api.call('collection_intent_status', [x.intent_id]);
  for (const name of [pays.provider_execution_id, refuses.intent_id]) await w.api.call('find_payments', [name]);
  await w.api.call('payment_figures', lastYear());
  // The first page, the next one and the last one of each list.
  for (const kind of ['PAYOUT', 'REFUND', 'COLLECTION', 'REQUEST']) await pages(w, kind);
}

/** The pages of a list: three payments a page, and at most three pages. */
async function pages(w: MerchantWorld, kind: string): Promise<void> {
  for (let n = 0, after: unknown = null; n < 3; n++) {
    const { payments, more } = await w.api.call<Page>('merchant_payments', [w.book, kind, after, 3]);
    if (!more) return;
    const last = payments.at(-1)!;
    after = last.order_id ?? last.collection_id ?? last.batch_id ?? last.intent_id;
  }
}

/** A payout that another person approves, and one that this person rejects. */
async function review(m: Merchant): Promise<void> {
  const { w, db } = m;
  await prefund(w, '3000000');
  const decide = async (command: Command, ...reason: string[]): Promise<Accepted> => {
    const p = await payout(w, { amount: '1000000', kernel: m.payer });
    const digest = await scalar<string>('SELECT payload_digest FROM vr.execution_instruction WHERE instruction_id = $1', [p.instruction_id], db);
    await m.approver.call(command, [p.instruction_id, digest, ...reason]);
    return p;
  };
  const approved = await decide('approve_payout');
  await dispatch(w, approved.instruction_id);
  await executed(w, approved.provider_execution_id, '1000000');
  await decide('reject_payout', 'the merchant does not know this player');
}

/** What was recorded wrongly is corrected by two people, and a payment comes back. */
async function correct(m: Merchant): Promise<void> {
  const { w, maker } = m;
  await approve(m, 'approve_prefund_correction', await proposeCorrection(w, maker));
  await approve(m, 'approve_collection_correction', await proposeCollectionCorrection(w, maker));
  await approve(m, 'approve_collection_match', await proposeCollectionMatch(w, maker));
  await approve(m, 'approve_fee_correction', await proposeFeeCorrection(w, maker));
  await approve(m, 'approve_payment_reversal', await proposePaymentReversal(w, maker));
  await approve(m, 'approve_debit_correction', await proposeDebitCorrection(w, maker));
  // The books hold what the corrections were made from, and nobody lifts a stop before the kernel has said so (0057).
  assert.deepEqual(await askAll(w), Array(4).fill('ACTED'));
  await approveUnfreeze(m.checker, await proposeUnfreeze(w));
}

async function settle(m: Merchant): Promise<void> {
  const { w } = m;
  const p = await proposeBatch(m.maker, w.book, m.destination, ['200', '100', '50']);
  await approveBatch(m.checker, p);
  const b = await commitBatch(w.ops, p.proposal_id, p.payload_digest);
  const bank = `bank-${uid()}`;
  const credit = await observe(w, { source: 'BANK', assertion: 'BANK_CREDIT', amount: '200', movementRef: bank });
  const r = await w.recon.call<{ receipt_id: string }>('register_bank_receipt', [credit]);
  await w.recon.call('allocate_receipt', [r.receipt_id, b.lines[0]!.obligation_id, '200', `al-${uid()}`]);
  // One line is on its way, and the bank did not take the last one.
  const { reversal_id } = await reportSettlementReturn(w, b.lines[2]!.obligation_id, '50');
  await approve(m, 'approve_payment_reversal',
    await m.maker.call<Proposed>('propose_payment_reversal', [reversal_id, 'the bank did not take it', 600]));
  await w.api.call('settlement_status', [b.batch_id]);
  for (const name of [bank, b.lines[2]!.obligation_id]) await w.api.call('find_payments', [name]);
  await pages(w, 'SETTLEMENT');
}

/** What the books have and no statement has shown yet, as a processor shows it that takes the money when the request arrives (0066):
 *  an execution is the line that took it, and a payment that failed has two. */
async function unshown({ w, db }: Merchant): Promise<StatementLine[]> {
  return (await db.query<StatementLine & { related_ref: string | null }>(
    `SELECT r.movement_ref, CASE r.event_type WHEN 'EXECUTED' THEN 'SET_ASIDE' ELSE r.event_type END AS event_type, r.direction,
            r.amount::text, r.related_ref FROM vr.recorded_movement r
      WHERE r.perimeter_id = $1 AND NOT EXISTS (SELECT 1 FROM vr.statement_line l WHERE l.movement_ref = r.movement_ref)
      UNION ALL
     SELECT k.name || i.provider_execution_id, k.event_type, k.direction, i.amount::text, i.provider_execution_id::text
       FROM vr.execution_instruction i, (VALUES ('aside-', 'SET_ASIDE', 'DEBIT'), ('back-', 'SET_ASIDE_RETURNED', 'CREDIT')) k (name, event_type, direction)
      WHERE i.book_id = $2 AND i.state = 'NO_EXECUTION_PROVEN' AND i.sends_closed_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM vr.statement_line l WHERE l.tenant_id = i.tenant_id AND l.related_ref = i.provider_execution_id::text
                                                           AND l.event_type IN ('SET_ASIDE', 'SET_ASIDE_RETURNED'))
      UNION ALL
     SELECT 'sent-' || o.obligation_id, 'SETTLEMENT', 'DEBIT', o.amount::text, o.obligation_id::text FROM vr.obligation o
      WHERE o.book_id = $2 AND NOT EXISTS (SELECT 1 FROM vr.statement_line l
                                            WHERE l.event_type = 'SETTLEMENT' AND l.related_ref = o.obligation_id::text)`,
    [w.perimeter, w.book])).rows.map(({ related_ref, ...l }) => (related_ref === null ? l : { ...l, related_ref }));
}

/** The processor shows everything since the last statement: first with a line that is not in the books, then without it. */
async function show(m: Merchant): Promise<void> {
  const { w, db } = m;
  const lines = await unshown(m);
  const period = { from: m.shown, opening: m.balance, db };
  const stray: StatementLine = { movement_ref: `stray-${uid()}`, event_type: 'EXECUTED', direction: 'DEBIT', amount: '1' };
  const wrong = await exportStatement(w, [...lines, stray], period);
  assert.deepEqual(await compareStatement(w, wrong).then(({ state, breaks }) => [state, breaks]), ['BREAKS', 1]);
  const right = await exportStatement(w, lines, { ...period, to: wrong.to });
  assert.deepEqual(await compareStatement(w, right).then(({ state, breaks }) => [state, breaks]), ['MATCHED', 0]);
  await w.ops.call('work_queue', []); // the book is stopped: the queue also says whether two people could go on
  await approveUnfreeze(m.checker, await proposeUnfreeze(w));
  m.shown = right.to;
  m.balance = right.closing;
}

/** A payment of which nobody hears anything. Its gateway closes it when its time is over, and the processor does not know it. */
async function neverArrived({ w, db }: Merchant): Promise<Accepted> {
  const [p, key] = [await payout(w, { amount: '40', feeCap: '2' }), `send-${uid()}`];
  await w.gateway.call('commit_dispatch', [p.instruction_id, key]);
  await w.gateway.call('record_dispatch_outcome', [p.instruction_id, 'UNKNOWN']);
  await hoursPass(w, 1, db, p.instruction_id);
  await w.gateway.call('close_sends', [p.instruction_id, [key], false]);
  await w.evidence.call('record_not_found', [w.perimeter, p.provider_execution_id, INTEGRATION, await dbTime(db), sha(key)]);
  await hoursPass(w, 2, db, p.instruction_id);
  return p;
}

/** An hour of a merchant. One payout is not sent in time, one player is not asked in time, and of another one nobody hears anything. */
async function work(m: Merchant, payments: number): Promise<void> {
  await prefund(m.w, '50');
  const [late, nobody] = [await payout(m.w, { amount: '50', holdSeconds: 1 }), await askPlayer(m.w, { seconds: 1 })];
  const silent = await askPlayer(m.w);
  await m.w.gateway.call('dispatch_collection', [silent.intent_id, `send-${uid()}`]);
  await timeOver(silent, 1, m.db);
  const expired = sleep(1_100);
  for (let i = 0; i < payments; i++) await pay(m);
  await review(m);
  await correct(m);
  await settle(m);
  await hear(m);
  const never = await neverArrived(m);
  await show(m);
  assert.equal((await m.w.recon.call<{ outcome: string }>('recognize_not_received', [never.instruction_id])).outcome, 'NOT_EXECUTED');
  await expired;
  const waiting = await m.w.gateway.call<GatewayWork>('dispatch_work', [m.w.perimeter]);
  assert.ok(waiting.payments.some((p) => p.next_action === 'RELEASE_HOLD' && p.instruction_id === late.instruction_id));
  await m.w.gateway.call('expire_hold', [late.instruction_id]);
  const players = await m.w.gateway.call<RequestWork>('collection_work', [m.w.perimeter]);
  assert.ok(players.requests.some((x) => x.next_action === 'EXPIRE' && x.intent_id === nobody.intent_id));
  await m.w.gateway.call('expire_collection', [nobody.intent_id]);
  const { books } = await m.w.ops.call<{ books: BookOfWork[] }>('work_queue', []);
  assert.deepEqual(books.map((b) => b.queues.REQUEST?.items), [1]);
  await m.w.ops.call('close_collection', [silent.intent_id, 'the processor knows nothing of it']);
}

/** The worker takes evidence that the kernel can act on or not, asks again about all that is open, and a person ends what stays. */
async function hear(m: Merchant): Promise<void> {
  const { w } = m;
  const says = async (o: Parameters<typeof observe>[1]) => (await recognize(w, await observe(w, o))).outcome;
  const credit = `collection-${uid()}`;
  assert.equal(await says({ assertion: 'COLLECTION_RELEASE', amount: '90', relatedMovementRef: credit }), 'WAITS');
  assert.equal(await says({ assertion: 'COLLECTION_CREDIT', amount: '90', movementRef: credit, payerRef: sha(uid()) }), 'ACTED');
  assert.equal(await says({ assertion: 'PREFUND_RECEIPT', amount: '91', movementRef: credit }), 'REFUSED');
  const paid = await payout(w, { amount: '80', feeCap: '1' });
  await dispatch(w, paid.instruction_id);
  assert.equal(await says({ assertion: 'EXECUTED', amount: '80', movementRef: `exec-${uid()}`, providerExecutionId: paid.provider_execution_id }), 'ACTED');
  assert.equal(await says({ assertion: 'FEE', amount: '1', movementRef: `fee-${uid()}`, providerExecutionId: paid.provider_execution_id }), 'ACTED');
  // The release has its credit now.
  const { observations: open } = await w.recon.call<{ observations: { observation_id: string }[] }>('open_observations', [w.perimeter, true]);
  const wrong = open.pop()!;
  for (const x of open) assert.equal((await recognize(w, x.observation_id)).outcome, 'ACTED');
  await w.ops.call('close_observation', [wrong.observation_id, 'the processor took it back']);
  // A statement says the last three of them again, and then something new.
  const again = (await saidAgain(w, m.db)).filter((f) => f.assertion !== 'COLLECTION_RELEASE').slice(-3);
  const held = Array.from({ length: 21 }, (_, i) => ({ ...again[i % 3]!, message_id: `line-${uid()}` }));
  const lines = await recordGroup(w, [...held, {
    ...held[0]!, message_id: `line-${uid()}`, assertion: 'PREFUND_RECEIPT', amount: '92', movement_ref: `prefund-${uid()}`,
    provider_execution_id: null, related_movement_ref: null, payer_ref: null }]);
  assert.deepEqual(lines.map((x) => x.state), [...held.map(() => 'DONE'), 'OPEN']);
  assert.equal((await recognize(w, lines.at(-1)!.observation_id)).outcome, 'ACTED');
  assert.deepEqual(await openEvidence(w, m.db), []);
}

/** What operations, finance and the workers do besides: checks, notifications, limits, stops, and proposals that come to nothing. */
async function attend(m: Merchant): Promise<void> {
  const { w, maker, checker } = m;
  const because = 'not this time';
  await w.recon.call('check_statement_coverage', []);
  await w.recon.call('check_overdue_work', []);
  await w.recon.call('announce_late_work', [1, 1]);
  await w.recon.call('open_questions', [w.perimeter]);
  await w.ops.call('work_queue', []);
  const due = await w.recon.call<{ delivery_id: string; lease_token: string }[]>('claim_notifications', [10, 60]);
  assert.equal(due.length, 10);
  for (const d of due) await w.recon.call('report_notification', [d.delivery_id, d.lease_token, true, 200, null]);

  const limits = () => ({ ...PAYOUT_LIMITS, payout_velocity_amount: `${++m.raises}${'0'.repeat(30)}`, payout_velocity_count: 9_000_000 });
  await approve(m, 'approve_payout_limits', await proposeLimits(w.ops, w.book, limits()));
  const raise = await proposeLimits(w.ops, w.book, limits());
  await w.ops.call('withdraw_operations_proposal', [raise.proposal_id, raise.payload_digest, because]);
  await lowerLimits(w.ops, w.book, { ...PAYOUT_LIMITS, payout_velocity_amount: '1000000', payout_velocity_count: 1_000 });
  await w.ops.call('pause_tenant', ['maintenance']);
  await approveResume(checker, await proposeResume(w));
  await w.ops.call('apply_freeze', [`freeze-${uid()}`, w.book, '1', 'court order']);

  const batch = () => proposeBatch(maker, w.book, m.destination, ['100']);
  const rejected = await batch();
  await checker.call('reject_settlement_batch', [rejected.proposal_id, rejected.payload_digest, because]);
  const cancelled = await batch();
  await approveBatch(checker, cancelled);
  await checker.call('cancel_settlement_batch', [cancelled.proposal_id, cancelled.payload_digest, because]);
  await prefund(w, '80');
  const back = await reportReturn(w, await executedPayout(w, '80'), { source: 'STATEMENT' });
  await maker.call('reject_reversal_evidence', [back.reversal_id, because]);
  const withdrawn = await proposeFeeCorrection(w, maker);
  await maker.call('withdraw_finance_proposal', [withdrawn.proposal_id, withdrawn.payload_digest, because]);
  const refused = await proposeFeeCorrection(w, maker);
  await checker.call('reject_proposal', [refused.proposal_id, refused.payload_digest, because]);
  await w.ops.call('revoke_settlement_destination', [w.book, because]);
  await approve(m, 'approve_settlement_destination', await proposeDestination(maker, w.book));
  // Nobody listens any more: what the channel was to get stays where it is, and the next claim finds nothing.
  await w.ops.call('disable_notification_channel', [m.channel, because]);
  assert.deepEqual(await w.recon.call('claim_notifications', [10, 60]), []);
}

/** The tables that many periods or merchants have filled. PostgreSQL reads a small one whole, and a small index too, whatever else
 *  there is. */
const longTables = async (m: Merchant): Promise<Set<string>> => new Set((await m.db.query<{ name: string }>(
  `SELECT relname AS name FROM pg_class WHERE relnamespace = 'vr'::regnamespace AND relkind = 'r' AND reltuples >= 1000`)).rows.map((r) => r.name));

/** Those of them of which the command read more than so many rows at once. */
async function readTooMuch(m: Merchant, command: Command, t: { diagnostic: (message: string) => void }, most = 200): Promise<string[]> {
  const filled = await longTables(m);
  const read = [...m.reads.most].filter(([what]) => what.startsWith(`${command} `)).map(([what, n]) => [what.split(' ')[1]!, n] as const)
    .filter(([table]) => filled.has(table)).sort((a, b) => b[1] - a[1]);
  t.diagnostic(`${command}: ${read.slice(0, 5).map(([table, n]) => `${table} ${n}`).join(', ')}`);
  return read.filter(([, n]) => n > most).map(([table]) => table).sort();
}

/** What counts here is how much is read, and not how long that takes: on a computer that has other work it took more than five minutes. */
const LONG = { timeout: 900_000 };

describe('what a command reads', () => {
  // Each measurement has databases of its own, and all of them together would not find room beside those of other tests.
  afterEach(dropScratch);

  test('does not grow with what the merchant has done before, nor with what others have: at most a thousand rows of a table, '
     + 'next to one merchant with many thousands', LONG, async (t) => {
    const name = await copyDatabase('vr_reads');
    const db = adminFor(name);

    // Three hundred merchants that have done everything once.
    const begun = await moment(db);
    const other = await open(name, ONCE);
    await work(other, 1);
    const theirs: Span = [begun, await moment(db)];
    const [big, small] = await Promise.all([open(name, ONCE), open(name, ONCE), repeat(db, [theirs], 300)]);

    // One statement of the big one, five times as busy, and five such statements before it. Meanwhile the small one has its first.
    const [since, begins] = [await moment(db), big.shown];
    await work(big, 5);
    const span: Span = [since, await moment(db)];
    await Promise.all([work(small, 5), (async () => {
      const busier = await repeat(db, [span], 4, { keep: ['statement', 'statement_comparison'] });
      // Each of these begins where the one before it ended, so they are complete, as in an account that somebody attends to.
      const hours = await scalar<number>('SELECT (extract(epoch FROM $1::timestamptz - $2) / 3600)::float8', [big.shown, begins], db);
      await repeat(db, [span, busier], 5, { hours });
    })()]);
    await db.query('VACUUM ANALYZE'); // as autovacuum would
    for (const table of FILLED) {
      const n = await scalar<number>(`SELECT count(*)::int FROM vr.${table} WHERE tenant_id = $1`, [big.w.tenant], db);
      assert.ok(n > LIMIT, `the big merchant has ${n} rows in ${table}`);
    }

    // Each command several times, so that the plans that PostgreSQL keeps are measured too.
    await Promise.all([big, small].map(async (m) => {
      m.reads.counting = true;
      await work(m, 2);
      await attend(m);
      m.reads.counting = false;
    }));
    for (const m of [big, small]) {
      const measured = new Set([...m.reads.commands, ...NOT_MEASURED]);
      assert.deepEqual(COMMANDS.filter((c) => !measured.has(c)), [], 'commands that nobody measures');
      const most = [...m.reads.most].filter(([what]) => m !== big || !grows(what)).sort((a, b) => b[1] - a[1]);
      const over = most.filter(([, n]) => n > LIMIT);
      t.diagnostic(`${m === big ? 'big' : 'small'} merchant: ${
        most.slice(0, Math.max(4, over.length)).map(([what, n]) => `${what} ${n}`).join(', ')}`);
      // Which commands these are follows from the plans that PostgreSQL happens to choose. The tables are the same in every run.
      assert.deepEqual([...new Set(over.map(([what]) => what.split(' ')[1]))].sort(), [],
        `the ${m === big ? 'big' : 'small'} merchant's commands read more than ${LIMIT} rows of these tables`);
    }
  });

  test('a comparison reads its own period, and a payment the statements around it, after fifteen hundred others', LONG, async (t) => {
    const name = await copyDatabase('vr_reads');
    const db = adminFor(name);
    const outcome = (r: Compared) => [r.state, r.gaps, r.breaks];
    /** The next statement of a merchant is compared, and matches. */
    const compare = async (m: Merchant, lines: StatementLine[], period: { from: string; to: string }) => {
      const s = await exportStatement(m.w, lines, { ...period, opening: m.balance, db });
      assert.deepEqual(outcome(await compareStatement(m.w, s)), ['MATCHED', [], 0]);
      m.shown = s.to;
      m.balance = s.closing;
      return s;
    };
    /** An hour in which everything goes out again that came in, so that the hours before it can be just like it. */
    const hour = async (m: Merchant, period?: { from: string; to: string }) => {
      const { w } = m;
      await prefund(w, '103');
      const failed = await payout(w, { amount: '100' });
      await dispatch(w, failed.instruction_id);
      await notExecuted(w, failed.provider_execution_id);
      const p = await payout(w, { amount: '100', feeCap: '3' });
      await dispatch(w, p.instruction_id);
      await executed(w, p.provider_execution_id, '100');
      await fee(w, p.provider_execution_id, '3');
      const to = period?.to ?? await dbTime(db);
      const from = period?.from ?? await scalar<string>(
        `SELECT to_char($1::timestamptz AT TIME ZONE 'UTC' - interval '1 hour', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`, [to], db);
      return compare(m, await unshown(m), { from, to });
    };

    // A thousand others have one hour behind them, and a statement of the time after it, all of the same two periods. A plan for
    // one of these days would expect hundreds of statements, although a merchant has one.
    const begun = await moment(db);
    const other = await open(name);
    const first = await hour(other);
    const second = await compare(other, [], { from: first.to, to: await dbTime(db) });
    await repeat(db, [[begun, await moment(db)]], 1_000);
    // Of the big one these are the last of fifteen hundred hours, and of the small one the only one.
    const [m, small] = await Promise.all([open(name), open(name)]);
    const since = await moment(db);
    await hour(m, first);
    await repeat(db, [[since, await moment(db)]], 1_500, { hours: 1, otherPeople: true });
    await hour(small, first);
    await db.query('VACUUM ANALYZE');

    const { w } = m;
    const both = [m, small];
    for (const x of both) x.reads.counting = true;
    await Promise.all(both.map((x) => compare(x, [], second)));
    await prefund(w, '7');
    const next = { from: m.shown, opening: m.balance, to: await dbTime(db), db };
    const lines = await unshown(m);
    const without = await exportStatement(w, [], next);
    assert.deepEqual(outcome(await compareStatement(w, without)), ['BREAKS', [], 1]);
    const s = await exportStatement(w, lines, next);
    for (const replayed of [false, true]) {
      const r = await compareStatement(w, s);
      assert.deepEqual([...outcome(r), r.replayed], ['MATCHED', [], 0, replayed]);
    }
    m.shown = s.to;
    m.balance = s.closing;
    await approveUnfreeze(m.checker, await proposeUnfreeze(w));

    // Another comparison and payments of every kind. Two that failed long ago are asked for and paid again: one with hundreds of
    // statements after it, and one with hundreds before it. Eight times, because after five calls in a session PostgreSQL may keep
    // a plan for all values, and that one has to be as good. It ends with the first round that shows a command to read too much:
    // such a one is slow, and seven more rounds of it say nothing new.
    const long = await longTables(m);
    const enough = () => both.some((x) => [...x.reads.most].some(
      ([what, n]) => n > LIMIT && long.has(what.split(' ')[1]!) && !what.includes('unfreeze ')));
    for (let round = 0; round < 8 && !enough(); round++) {
      await Promise.all(both.map(async (x) => {
        await compare(x, await unshown(x), { from: x.shown, to: await dbTime(db) });
        await pay(x);
        await x.w.recon.call('check_statement_coverage', []);
      }));
      await small.w.recon.call('check_overdue_work', []);
      await small.w.recon.call('announce_late_work', [1, 1]);
      await Promise.all(both.flatMap((x) => [x.w.ops.call('work_queue', []), x.w.api.call('payment_figures', lastYear())]));
      for (const hours of [1_400, 100]) {
        const { rows: [old] } = await db.query<{ order_id: string; beneficiary: string }>(
          `SELECT o.order_id, o.beneficiary_version_id AS beneficiary FROM vr.payment_order o
            WHERE o.book_id = $1 AND o.state = 'NOT_EXECUTED' AND o.created_at < now() - $2 * interval '1 hour'
            ORDER BY o.created_at DESC LIMIT 1`, [w.book, hours + round]);
        const said = await w.api.call<{ execution_status: string; reconciliation_status: string; may_pay_again: boolean }>(
          'payment_status', [old!.order_id]);
        assert.deepEqual([said.execution_status, said.reconciliation_status, said.may_pay_again], ['NOT_EXECUTED', 'MATCHED', true]);
        const again = await w.api.call<Accepted>('accept_payout', [
          `idem-${uid()}`, `again-${uid()}`, w.book, '100', '0', old!.beneficiary, 900, old!.order_id]);
        assert.equal(again.review, null);
        await dispatch(w, again.instruction_id);
        await notExecuted(w, again.provider_execution_id); // or a person would have to look at the next one
      }
    }
    for (const x of both) x.reads.counting = false;
    const over = async (x: Merchant) => {
      const found = [];
      for (const command of x.reads.commands) found.push(...(await readTooMuch(x, command, t, LIMIT)).map((table) => `${command} ${table}`));
      return found.sort();
    };
    // Whoever lifts a stop is shown every statement that is not complete, and that is looked for among all of them.
    assert.deepEqual((await over(m)).filter((what) => !grows(what)), [
      'approve_unfreeze statement', 'approve_unfreeze statement_comparison', 'propose_unfreeze statement', 'propose_unfreeze statement_comparison',
    ], 'these commands of the big merchant read more than a thousand rows of these tables');
    assert.deepEqual(await over(small), [], 'these commands of the small merchant read more than a thousand rows of these tables');
    for (const x of both) {
      await assertComparisons(x.w.book, db, 3);
      await assertProgress(x.w.book, db);
    }
  });

  test('a line is looked up among those of its merchant, also if five hundred others have one of the same name', LONG, async (t) => {
    const name = await copyDatabase('vr_reads');
    const db = adminFor(name);
    const begun = await moment(db);
    const m = await open(name);
    const { w } = m;
    // A payment with a fee, of which a part comes back. The line that brings it back names the debit.
    await prefund(w, '1000');
    const p = await payout(w, { amount: '100', feeCap: '10' });
    await dispatch(w, p.instruction_id);
    const debit = `exec-${uid()}`;
    await executed(w, p.provider_execution_id, '100', { movementRef: debit });
    await fee(w, p.provider_execution_id, '3');
    await approve(m, 'approve_payment_reversal', await proposeReturn(w, m.maker, { ...p, debit, amount: '40' }));
    // The processor shows the debit wrongly first, so that a break names it as well.
    const right = await unshown(m);
    const wrong = right.map((l) => (l.movement_ref === debit ? { ...l, amount: '101' } : l));
    const outcome = async (lines: StatementLine[], to?: string) => {
      const s = await exportStatement(w, lines, { from: m.shown, to, db });
      const r = await compareStatement(w, s);
      return { to: s.to, found: [r.state, r.breaks, r.new_breaks] };
    };
    const { to, found } = await outcome(wrong);
    assert.deepEqual(found, ['BREAKS', 1, 1]);
    assert.deepEqual((await outcome(right, to)).found, ['MATCHED', 0, 0]);
    // Five hundred others have the same names. Another five hundred have names of their own, so that a name seems to be rare.
    const world: Span = [begun, await moment(db)];
    await repeat(db, [world], 500, { sameNames: true });
    await repeat(db, [world], 500);
    await db.query('VACUUM ANALYZE');
    const shared = await scalar<number>(`
      SELECT min(n)::int FROM (SELECT count(DISTINCT l.tenant_id) AS n FROM vr.statement_line l GROUP BY l.movement_ref
                               HAVING bool_or(l.tenant_id = $1)) x`, [w.tenant], db);
    assert.ok(shared > 500, `${shared} merchants have a line of the same name`);

    m.reads.counting = true;
    assert.deepEqual((await outcome(wrong, to)).found, ['BREAKS', 1, 1]);
    await w.api.call('payment_status', [p.order_id]);
    m.reads.counting = false;
    for (const command of ['compare_statement', 'payment_status'] as const) {
      assert.deepEqual(await readTooMuch(m, command, t), [], `${command} reads more than 200 rows of these tables`);
    }
  });

  test('nor in a new database, for a session that made its plans when the tables were empty', LONG, async (t) => {
    const name = await databaseAt('vr_new');
    const db = adminFor(name);
    // Nobody looks at the tables in the meantime, as in the first minute of a database.
    await db.query(`DO $$ DECLARE t regclass; BEGIN
      FOR t IN SELECT c.oid FROM pg_class c WHERE c.relnamespace = 'vr'::regnamespace AND c.relkind = 'r' LOOP
        EXECUTE format('ALTER TABLE %s SET (autovacuum_enabled = off)', t);
      END LOOP; END $$`);
    const m = await open(name, ONCE);
    const since = await moment(db);
    // One player is paid in every hour and nobody hears what became of it, so an acceptance looks at each of these payments.
    const player = await beneficiary(m.w);
    await prefund(m.w, '201');
    await dispatch(m.w, (await payout(m.w, { amount: '100', beneficiary: player })).instruction_id);
    await work(m, 1);
    await repeat(db, [[since, await moment(db)]], 200, { hours: 1, keep: ['statement', 'statement_comparison'] });
    m.reads.counting = true;
    await payout(m.w, { amount: '101', beneficiary: player });
    await work(m, 1);
    await attend(m);
    m.reads.counting = false;
    // Nobody has heard of most payments here, and nobody listens to the channel. Whoever lists or counts that may read a few rows for
    // each, and not all of them for each.
    const waiting = await scalar<number>(`
      SELECT ((SELECT count(*) FROM vr.payment_order o WHERE o.tenant_id = $1 AND o.state NOT IN ('EXECUTED', 'NOT_EXECUTED', 'CANCELLED'))
              + (SELECT count(*) FROM vr.notification_delivery d WHERE d.tenant_id = $1 AND d.state = 'PENDING'))::int`, [m.w.tenant], db);
    const most = [...m.reads.most].sort((x, y) => y[1] - x[1]);
    const over = most.filter(([what, n]) => n > LIMIT + (what.split(' ')[0]! in GROWS_WITH_ITS_OWN ? 10 * waiting : 0));
    t.diagnostic(`${waiting} wait: ${[...new Set([...over, ...most.slice(0, 4)])].map(([what, n]) => `${what} ${n}`).join(', ')}`);
    // Every table that was empty counts as one that nobody has looked at, and what a plan has to expect there is said.
    const unsaid = (await adminFor(await databaseAt('vr_new')).query<{ name: string }>(`
      SELECT c.relname || '.' || a.attname AS name FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
       WHERE c.relnamespace = 'vr'::regnamespace AND c.relkind = 'r' AND a.attoptions::text[] @> ARRAY['n_distinct=1']
         AND NOT (c.reltuples = -1 AND EXISTS (SELECT 1 FROM pg_statistic s
                   WHERE s.starelid = c.oid AND s.staattnum = a.attnum AND s.stadistinct = 1)) ORDER BY 1`)).rows;
    assert.deepEqual(unsaid.map((x) => x.name), [], 'a migration that analyzes an empty table has to say this again, as 0054 does');
    // The diagnostic names the tables: with bad plans some are close to the limit, and not the same ones are above it in every run.
    assert.ok(over.length === 0, `commands read more than ${LIMIT} rows of a table until PostgreSQL has looked at it`);
  });

  test('an acceptance reads no payment of others, also if PostgreSQL last looked when none was open', async (t) => {
    const name = await copyDatabase('vr_reads');
    const db = adminFor(name);
    const begun = await moment(db);
    const other = await open(name);
    await prefund(other.w, '100');
    await payout(other.w, { amount: '100' });
    await repeat(db, [[begun, await moment(db)]], LIMIT + 100);
    const m = await open(name);
    await prefund(m.w, '100');
    await quietMoment(db);

    m.reads.counting = true;
    await payout(m.w, { amount: '100' });
    m.reads.counting = false;
    const most = [...m.reads.most].filter(([what]) => what.startsWith('accept_payout ')).sort((x, y) => y[1] - x[1]);
    t.diagnostic(most.slice(0, 5).map(([what, n]) => `${what} ${n}`).join(', '));
    assert.deepEqual(most.filter(([, n]) => n > LIMIT).map(([what]) => what), [], 'an acceptance reads more than a thousand rows');
  });

  test('a gateway is told what ends first, and not by looking at all that waits', async (t) => {
    const name = await copyDatabase('vr_reads');
    const db = adminFor(name);
    const m = await open(name);
    await prefund(m.w, '1000100');
    // Before the others there are three hundred that wait for a person, and three hundred that are in doubt although the processor says that
    // they were executed. Each of them is passed over with a look, and not with all the questions that its command would ask.
    const first = await moment(db);
    await payout(m.w, { amount: '1000000', holdSeconds: 600 });
    const reported = await payout(m.w, { amount: '10' });
    await dispatch(m.w, reported.instruction_id, 'UNKNOWN');
    await observe(m.w, { assertion: 'EXECUTED', amount: '10', providerExecutionId: reported.provider_execution_id, movementRef: `exec-${uid()}` });
    await repeat(db, [[first, await moment(db)]], 300);
    const since = await moment(db);
    const [, late, doubt] = [await payout(m.w, { amount: '10' }), await payout(m.w, { amount: '10' }), await payout(m.w, { amount: '10' })];
    await behindTheTriggers('UPDATE vr.reservation SET expires_at = clock_timestamp() WHERE order_id = $1', [late.order_id], db);
    await dispatch(m.w, doubt.instruction_id, 'UNKNOWN');
    await repeat(db, [[since, await moment(db)]], LIMIT + 100);
    await db.query('VACUUM ANALYZE');
    const { rows: [asked] } = await db.query<{ id: string }>(
      `SELECT instruction_id AS id FROM vr.execution_instruction WHERE book_id = $1 AND state = 'UNKNOWN'
        ORDER BY dispatch_committed_at DESC, instruction_id DESC OFFSET 5 LIMIT 1`, [m.w.book]);

    m.reads.counting = true;
    for (let i = 0; i < 6; i++) {
      const { payments, more } = await m.w.gateway.call<GatewayWork>('dispatch_work', [m.w.perimeter]);
      assert.deepEqual([payments.length, more], [48, ['RELEASE_HOLD', 'SEND', 'SEND_AGAIN']]);
      // One that has asked about nearly all of those in doubt goes on behind them.
      const last = await m.w.gateway.call<GatewayWork>('dispatch_work', { p_perimeter_id: m.w.perimeter, p_again_after: asked!.id });
      assert.deepEqual([last.payments.length, last.more], [37, ['RELEASE_HOLD', 'SEND']]);
    }
    m.reads.counting = false;
    // Another integration is put in force, and later a restore begins another epoch: nobody sends any of those in doubt any more.
    const closes = async (more: string[]): Promise<void> => {
      m.reads.counting = true;
      for (let i = 0; i < 6; i++) {
        const a = await m.w.gateway.call<GatewayWork>('dispatch_work', [m.w.perimeter]);
        assert.deepEqual([a.payments.filter((p) => p.next_action === 'CLOSE').length, a.more], [16, more]);
      }
      m.reads.counting = false;
    };
    // The merchant is stopped, so what was not sent yet is not looked at.
    const prov = await provisioner(name);
    await m.w.ops.call('pause_tenant', ['the processor is changed']);
    await integrate(prov, m.w.processorParty, m.w.asset, { integration: 'another-processor/v1/test-pack' });
    await closes(['CLOSE', 'RELEASE_HOLD']);
    const { recovery_id } = await prov.call<{ recovery_id: string }>('prov_begin_recovery', ['the primary was lost']);
    await prov.call('prov_complete_recovery_inventory', [recovery_id, 0]);
    await closes(['CLOSE', 'RELEASE_HOLD']);
    const most = [...m.reads.most].sort((x, y) => y[1] - x[1]);
    t.diagnostic(most.slice(0, 5).map(([what, n]) => `${what} ${n}`).join(', '));
    assert.deepEqual(most.filter(([, n]) => n > LIMIT).map(([what]) => what).sort(), [], 'a gateway that is told of sixteen reads them all');
  });

  test('a gateway does not look at what nobody sends any more: neither at what it has closed, nor at what was in doubt before a restore', async (t) => {
    const name = await copyDatabase('vr_reads');
    const db = adminFor(name);
    const m = await open(name);
    await prefund(m.w, '100');
    const since = await moment(db);
    const [closed, doubt] = [await payout(m.w, { amount: '10' }), await payout(m.w, { amount: '10' })];
    for (const p of [closed, doubt]) await dispatch(m.w, p.instruction_id, 'UNKNOWN');
    await hoursPass(m.w, 25, db, closed.instruction_id);
    await m.w.gateway.call('close_sends', [closed.instruction_id, [], true]);
    await repeat(db, [[since, await moment(db)]], LIMIT + 100);
    const prov = await provisioner(name);
    const { recovery_id } = await prov.call<{ recovery_id: string }>('prov_begin_recovery', ['the primary was lost']);
    await prov.call('prov_complete_recovery_inventory', [recovery_id, 0]);
    // The merchant goes on. Of what is in doubt only this one may go out once more.
    await resume(m.w, await financeFor(m.w.tenant, name));
    const again = await payout(m.w, { amount: '10' });
    await dispatch(m.w, again.instruction_id, 'UNKNOWN');
    await db.query('VACUUM ANALYZE');

    m.reads.counting = true;
    for (let i = 0; i < 6; i++) {
      const { payments, more, closed_by } = await m.w.gateway.call<GatewayWork>('dispatch_work', [m.w.perimeter]);
      assert.deepEqual([closed_by, payments.length, more], [[], 17, ['CLOSE']]);
      assert.deepEqual(payments.filter((p) => p.next_action !== 'CLOSE').map((p) => [p.next_action, p.instruction_id]), [['SEND_AGAIN', again.instruction_id]]);
    }
    m.reads.counting = false;
    const most = [...m.reads.most].sort((x, y) => y[1] - x[1]);
    t.diagnostic(most.slice(0, 5).map(([what, n]) => `${what} ${n}`).join(', '));
    assert.deepEqual(most.filter(([, n]) => n > LIMIT).map(([what]) => what).sort(), [], 'a gateway looks at everything that nobody sends any more');
  });

  test('a worker is told of the oldest questions, and not by looking at all that are open', async (t) => {
    const name = await copyDatabase('vr_reads');
    const db = adminFor(name);
    const m = await open(name);
    await prefund(m.w, '100');
    // Before them came as many that have an end and a known fee, and as many credits whose money can be used.
    const first = await moment(db);
    const known = await payout(m.w, { amount: '10', feeCap: '5' });
    await dispatch(m.w, known.instruction_id);
    await executed(m.w, known.provider_execution_id, '10');
    await fee(m.w, known.provider_execution_id, '2');
    await collect(m.w, '10');
    await repeat(db, [[first, await moment(db)]], LIMIT + 100);
    const since = await moment(db);
    const [doubt, paid] = [await payout(m.w, { amount: '10' }), await payout(m.w, { amount: '10', feeCap: '5' })];
    // Of those in doubt it is worth knowing that the processor does not know them: everything else that ends them is on record.
    await dispatch(m.w, doubt.instruction_id, 'UNKNOWN');
    await hoursPass(m.w, 25, db, doubt.instruction_id);
    await m.w.gateway.call('close_sends', [doubt.instruction_id, [], true]);
    await (await provisioner(name)).call('prov_record_revocation', [m.w.perimeter, 'the token was revoked']);
    await dispatch(m.w, paid.instruction_id);
    await executed(m.w, paid.provider_execution_id, '10');
    await collect(m.w, '10', false);
    await hoursPass(m.w, 2, db, doubt.instruction_id);
    await compareStatement(m.w, await exportStatement(m.w, [], { from: new Date(Date.now() - 5 * 86_400_000).toISOString(), db }));
    await repeat(db, [[since, await moment(db)]], LIMIT + 100, { keep: ['statement', 'statement_comparison', 'revocation'] });
    await db.query('VACUUM ANALYZE');
    const ask = async (o: Record<string, unknown> = {}): Promise<OpenQuestions> =>
      m.w.recon.call('open_questions', { p_perimeter_id: m.w.perimeter, ...o });
    const { questions } = await ask({ p_limit: 1000 });
    const last = (about: string) => questions.findLast((q) => q.about === about)!.subject_id;
    const behind = { p_result_after: last('RESULT'), p_fee_after: last('FEE'), p_release_after: last('RELEASE') };

    m.reads.counting = true;
    for (let i = 0; i < 6; i++) {
      for (const o of [{}, behind]) {
        const a = await ask(o);
        assert.deepEqual([a.questions.length, a.more], [300, ['FEE', 'RELEASE', 'RESULT']]);
        assert.ok(a.questions.every((q) => q.not_found_through === (q.about === 'RESULT' ? INTEGRATION : null)));
      }
    }
    m.reads.counting = false;
    const most = [...m.reads.most].sort((x, y) => y[1] - x[1]);
    t.diagnostic(most.slice(0, 5).map(([what, n]) => `${what} ${n}`).join(', '));
    assert.deepEqual(most.filter(([, n]) => n > LIMIT).map(([what]) => what).sort(), [], 'a worker that is told of a hundred reads them all');
  });

  test('of the requests to players too a gateway and a worker are told of the first ones, and not by looking at all that are open', async (t) => {
    const name = await copyDatabase('vr_reads');
    const db = adminFor(name);
    const m = await open(name);
    const { w } = m;
    const since = await moment(db);
    // Those that have an end are older than all that wait, so whoever looks for these by time alone reads them. The time of the second one is over.
    // It is not made any older: a request of before the last recovery is asked about as well (0072).
    const [ended, , , left, doubt] = [await askPlayer(w), await askPlayer(w, { seconds: 1 }), await askPlayer(w), await askPlayer(w), await askPlayer(w)];
    await sleep(1_100);
    for (const x of [ended, left, doubt]) await w.gateway.call('dispatch_collection', [x.intent_id, `send-${uid()}`]);
    await w.gateway.call('record_collection_outcome', [doubt.intent_id, 'UNKNOWN']);
    await notExecuted(w, ended.provider_execution_id);
    await repeat(db, [[since, await moment(db)]], LIMIT + 100);
    await db.query('VACUUM ANALYZE');
    const work = (o: Record<string, unknown> = {}): Promise<RequestWork> =>
      w.gateway.call('collection_work', { p_perimeter_id: w.perimeter, p_left_after_seconds: 0, ...o });
    const ask = (o: Record<string, unknown> = {}): Promise<OpenQuestions> => w.recon.call('open_questions', { p_perimeter_id: w.perimeter, ...o });
    const behind = (await work({ p_limit: 1000 })).requests.findLast((x) => x.next_action === 'SEND_AGAIN')!.intent_id;
    /** Asks for the first questions again and again, and for those behind one in the middle. */
    const askOften = async () => {
      const { subject_id } = (await ask({ p_limit: 1000 })).questions.at(-1)!;
      m.reads.counting = true;
      for (let i = 0; i < 6; i++) for (const o of [{}, { p_request_after: subject_id }]) {
        const { questions, more } = await ask(o);
        assert.deepEqual([questions.length, more], [100, ['REQUEST']]);
      }
      m.reads.counting = false;
    };

    m.reads.counting = true;
    for (let i = 0; i < 6; i++) {
      const first = await work();
      assert.deepEqual([first.requests.length, first.more], [64, ['EXPIRE', 'REPORT', 'SEND', 'SEND_AGAIN']]);
      const last = await work({ p_again_after: behind });
      assert.deepEqual([last.requests.filter((x) => x.next_action === 'SEND_AGAIN').length, last.more],
                       [16, ['EXPIRE', 'REPORT', 'SEND', 'SEND_AGAIN']]);
    }
    m.reads.counting = false;
    await askOften();
    // After a recovery the lost books may have sent what these take for unsent, so the processor is asked about all of that as well.
    await (await provisioner(name)).call('prov_advance_epoch');
    await askOften();
    const most = [...m.reads.most].sort((x, y) => y[1] - x[1]);
    t.diagnostic(most.slice(0, 5).map(([what, n]) => `${what} ${n}`).join(', '));
    assert.deepEqual(most.filter(([, n]) => n > LIMIT).map(([what]) => what).sort(), [], 'whoever is told of the first requests reads them all');
  });

  test('a name of the bank is looked up, and not compared with the credits that have paid other settlements', async (t) => {
    const name = await copyDatabase('vr_reads');
    const db = adminFor(name);
    const m = await open(name);
    await prefund(m.w, '1000');
    const since = await moment(db);
    await settle(m);
    await repeat(db, [[since, await moment(db)]], LIMIT + 100);
    await db.query('VACUUM ANALYZE');

    m.reads.counting = true;
    await settle(m);
    m.reads.counting = false;
    const most = [...m.reads.most].filter(([what]) => what.startsWith('find_payments ')).sort((x, y) => y[1] - x[1]);
    t.diagnostic(most.slice(0, 5).map(([what, n]) => `${what} ${n}`).join(', '));
    assert.deepEqual(most.filter(([, n]) => n > LIMIT).map(([what]) => what), [], 'whoever looks for one name reads what every other one has');
  });

  test('what came for one request is looked up, and not among everything that other players have paid; so is a page of the requests', async (t) => {
    const name = await copyDatabase('vr_reads');
    const db = adminFor(name);
    const m = await open(name);
    const { w } = m;
    const paid = async (): Promise<string> => {
      const x = await askPlayer(w);
      await w.gateway.call('dispatch_collection', [x.intent_id, `send-${uid()}`]);
      await w.recon.call('recognize_collection', [await observe(w, { assertion: 'COLLECTION_CREDIT', amount: '100', movementRef: `credit-${uid()}`,
                                                                     payerRef: x.payer, providerExecutionId: x.provider_execution_id })]);
      return x.intent_id;
    };
    const since = await moment(db);
    await paid();
    await repeat(db, [[since, await moment(db)]], LIMIT + 100);
    await db.query('VACUUM ANALYZE');

    m.reads.counting = true;
    const { received } = await w.api.call<{ received: string }>('collection_intent_status', [await paid()]);
    const { payments } = await w.api.call<Page>('merchant_payments', [w.book, 'REQUEST', null, 3]);
    m.reads.counting = false;
    const most = [...m.reads.most].sort((x, y) => y[1] - x[1]);
    t.diagnostic(most.slice(0, 5).map(([what, n]) => `${what} ${n}`).join(', '));
    // Whoever records a payment looks for it among those of its request (0075) and stops there. Without an index it is met early or late, by chance.
    const much = most.filter(([, n]) => n > LIMIT).map(([what]) => what);
    assert.deepEqual([received, payments.length, much.filter((what) => !what.startsWith('recognize_collection'))], ['100', 3, []],
                     'whoever asks about one request, or about the newest, reads what every player was asked for or has paid');
    assert.deepEqual(much, [], 'whoever records the payment for one request reads what every player has paid');
  });

  test('which request a payment answers is looked up by its payer, and what waits for two people not among all payments', async (t) => {
    const name = await copyDatabase('vr_reads');
    const db = adminFor(name);
    const m = await open(name);
    const { w } = m;
    const asks = async () => {
      const x = await askPlayer(w);
      await w.gateway.call('dispatch_collection', [x.intent_id, `send-${uid()}`]);
      return x;
    };
    const [since, first, movementRef] = [await moment(db), await asks(), `credit-${uid()}`];
    const paid = await nameless(w, first, '100', movementRef);
    await w.recon.call('release_collection', [await releaseEvidence(w, movementRef, '100')]);
    // The queue reads a proposal until its time is over, also if it has been decided. So those of before had a minute, and the last of them is over.
    await approve(m, 'approve_collection_match', await proposeMatch(m.maker, paid, first.intent_id, { ttl: 60 }));
    await repeat(db, [[since, await moment(db)]], LIMIT + 100, { hours: 0.02 });
    await db.query('VACUUM ANALYZE');

    m.reads.counting = true;
    const x = await asks();
    const c = await nameless(w, x);
    const { books } = await w.ops.call<{ books: BookOfWork[] }>('work_queue', []);
    await approve(m, 'approve_collection_match', await proposeMatch(m.maker, c, x.intent_id));
    await approve(m, 'approve_collection_match', await proposeMatch(m.maker, c, null));
    m.reads.counting = false;
    const most = [...m.reads.most].sort((a, b) => b[1] - a[1]);
    t.diagnostic(most.slice(0, 5).map(([what, n]) => `${what} ${n}`).join(', '));
    assert.deepEqual(books[0]!.items.filter((i) => i.queue === 'UNMATCHED').map((i) => i.subject_id), [c]);
    assert.deepEqual(most.filter(([, n]) => n > LIMIT).map(([what]) => what), [],
                     'whoever matches one payment reads what every player was asked for or has paid');
  });

  test('has one plan for all values, through one index at a time, in every command and in what is checked at COMMIT, and no server '
     + 'compiles it', async () => {
    const functions = async (where: string) => (await admin.query<{ name: string }>(
      `SELECT p.oid::regprocedure::text AS name FROM pg_proc p WHERE ${where} ORDER BY 1`)).rows.map((x) => x.name);
    const without = (settings: string) => functions(`(p.pronamespace = 'vr_api'::regnamespace
        OR p.oid IN (SELECT t.tgfoid FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                      WHERE c.relnamespace = 'vr'::regnamespace AND t.tgdeferrable AND NOT t.tgisinternal))
       AND (p.proconfig @> ARRAY[${settings}]) IS NOT TRUE`);
    assert.deepEqual(await without(`'plan_cache_mode=force_generic_plan', 'enable_seqscan=off', 'enable_bitmapscan=off'`), [],
      'a migration that writes one of these again has to say it again, as 0054 does');
    assert.deepEqual(await without(`'jit=off'`), [],
      'a server with LLVM would compile this one each time, if it expects a high cost: a migration that writes it again has to say it, as 0067 does');
    assert.deepEqual(await functions(`p.proconfig @> ARRAY['plan_cache_mode=force_custom_plan']`),
      ['vr.payout_velocity_used(uuid,timestamp with time zone)'], 'only the window of the payouts is planned for its own beginning');
  });

  test('is planned as if the merchant alone excluded nothing, in every table that holds what merchants do; the tables that say '
     + 'who a merchant is and what it may do are read by merchant', async () => {
    const tables = (await admin.query<{ name: string; expected: boolean }>(
      `SELECT c.relname AS name, coalesce(a.attoptions::text[] @> ARRAY['n_distinct=1'], false) AS expected
         FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
        WHERE c.relnamespace = 'vr'::regnamespace AND c.relkind = 'r' ORDER BY c.relname`)).rows;
    assert.deepEqual(tables.filter((x) => !x.expected).map((x) => x.name), [
      'account', 'account_balance', 'book', 'channel_backlog_change', 'control_change', 'fee_day', 'funding_perimeter', 'intent_day', 'login_binding',
      'lost_send', 'notification_channel', 'order_day', 'payout_limit_change', 'payout_total', 'settlement_destination', 'statement_coverage_change',
      'statement_progress', 'tenant',
    ]);
    // The indexes hold the deliveries of a channel, and the statements, the evidence and the requests to players of an account, in the order in
    // which they are looked for.
    const others = (await admin.query<{ name: string }>(
      `SELECT c.relname || '.' || a.attname AS name FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
        WHERE c.relnamespace = 'vr'::regnamespace AND a.attname <> 'tenant_id' AND a.attoptions::text[] @> ARRAY['n_distinct=1'] ORDER BY 1`)).rows;
    assert.deepEqual(others.map((x) => x.name),
      ['collection_intent.perimeter_id', 'inbox.perimeter_id', 'journal.book_id', 'notification_delivery.channel_id', 'statement.perimeter_id']);
  });
});
