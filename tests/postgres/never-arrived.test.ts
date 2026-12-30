// A payment that never arrived (0079). The kernel has committed it, and from then on it counts as sent. If the processor never got it, the
// processor says nothing of it, so its money stayed held for good. Now four proofs together end it, and each of them is on record:
//
//   1. nobody sends it any more: the gateway has closed it in its notes (close_sends);
//   2. nothing of it is on its way: whatever left was refused at once, or the credentials with which it left are revoked;
//   3. the processor does not know it, and finds everything that it has received;
//   4. the complete statements of its account cover it and show nothing.
//
// First the stories, with the sender, the worker and a processor that has books of its own. Then each proof by itself. What the kernel names to
// a gateway: dispatch-work.test.ts. How the notes are closed: tests/unit/sender.test.ts. With everything else going wrong in between, and with
// a processor whose lookup hides something: processor.test.ts.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { PoolClient } from 'pg';
import { KernelError, type Kernel } from '../../modules/finance/kernel.ts';
import {
  admin, adminFor, anotherAccount, approveReconstruction, approveResume, approveUnfreeze, assertBookIntegrity, behindTheTriggers, collect,
  compareStatement, copyDatabase, dbTime, dropDatabase, executed, exportStatement, fee, financeFor, hoursPass, integrate, INTEGRATION, journalsOf,
  merchantWorld, nonZero, notExecuted, observe, orderFacts, orderState, orderStates, outboxTypes, payout, prefund, proposeReconstruction,
  proposeResume, proposeUnfreeze, provisioner, rejectsWith, row, scalar, settle, sha, STATEMENTS_BEGIN, uid, uuid, waitsForLock,
  type Accepted, type Compared, type ExportInput, type GatewayWork, type MerchantWorld, type OpenQuestions, type StatementLine,
} from './harness.ts';
import { agrees, closes, died, dispatched, hear, link, on, pay, recovers, revoke, statement, type Link } from './link.ts';

type Payments = Record<string, Accepted>;
const nameOf = (made: Payments, provider_execution_id: string): string =>
  Object.keys(made).find((name) => made[name]!.provider_execution_id === provider_execution_id) ?? 'another';
/** What the kernel names to a gateway for this step. */
const named = async (w: MerchantWorld, step: string): Promise<GatewayWork['payments']> => (await w.gateway.call<GatewayWork>('dispatch_work',
  { p_perimeter_id: w.perimeter, p_left_after_seconds: 0 })).payments.filter((p) => p.next_action === step);
/** The gateway closes what the kernel names to it. Says of each whether something of it may still arrive. */
const close = async (c: Link, made: Payments): Promise<Record<string, boolean>> => {
  const said: Record<string, boolean> = {};
  for (const p of await named(c.w, 'CLOSE')) {
    const { refused, state } = await closes(c, p.instruction_id);
    assert.deepEqual([refused, state], [undefined, 'UNKNOWN']);
    said[nameOf(made, p.provider_execution_id)] =
      await scalar<boolean>('SELECT may_arrive FROM vr.execution_instruction WHERE instruction_id = $1', [p.instruction_id], c.db);
  }
  return said;
};
/** The worker asks the processor about everything. Says of each payment that it does not know what came of that. */
const notFound = async (c: Link, made: Payments): Promise<string[]> => (await c.worker.ask(c.adapter)).not_found
  .map((x) => `${nameOf(made, x.provider_execution_id)} ${x.outcome}${x.why === undefined ? '' : `: ${x.why}`}`);
/** Whose turn it is with a payment, in the queue of operations. */
const turn = async (w: MerchantWorld, p: Accepted): Promise<string> => {
  const { books } = await w.ops.call<{ books: { items: { subject_id: string; owner: string; next_action: string }[] }[] }>('work_queue');
  const i = books[0]!.items.find((x) => x.subject_id === p.order_id);
  return i ? `${i.owner} ${i.next_action}` : 'nobody';
};
const merchantHears = async (w: MerchantWorld, p: Accepted): Promise<string> => {
  const s = await w.api.call<Record<string, unknown>>('payment_status', [p.order_id]);
  return `${s.execution_status}, ${s.reconciliation_status}: ${s.next_action}${s.may_pay_again ? ', and may pay again' : ''}`;
};
/** Two hours pass, and the processor's next statement shows everything since the last one. */
const nextStatement = async (c: Link): Promise<void> => {
  await hoursPass(c.w, 2, c.db);
  const until = await scalar<string | null>('SELECT vr.utc_text(max(period_to)) FROM vr.statement WHERE perimeter_id = $1', [c.w.perimeter], c.db);
  assert.equal((await statement(c, until ?? undefined)).compared.state, 'MATCHED');
};
const WAITS = 'WAITS: a request of it may still arrive';
const AGAIN = 'NOT_EXECUTED, PENDING: NEW_PAYMENT, and may pay again';

describe('a payment that never arrived', { concurrency: 4 }, () => {
  test('one that the processor refuses goes out again while it takes the same request once, and then ends without anybody: nothing of it is on '
     + 'its way', async () => {
    const c = await link();
    c.processor.deposit(10_000n);
    await hear(c);
    const made = { refused: await pay(c, '1000', { cap: '50' }), both: await pay(c, '700') };
    c.processor.courses.push({ request: 'refused' }, { request: 'refused' }, { request: 'refused' }, { request: 'lost' });
    for (const p of [made.refused, made.refused, made.both, made.both]) assert.equal((await dispatched(c, p)).state, 'UNKNOWN');
    assert.deepEqual([await close(c, made), (await named(c.w, 'SEND_AGAIN')).length], [{}, 2], 'both may go out again');
    assert.deepEqual(await notFound(c, made), [], 'so that they are not found says nothing yet');
    await hoursPass(c.w, 25);
    assert.deepEqual(await close(c, made), { refused: false, both: true });
    await nextStatement(c);
    assert.equal(await turn(c.w, made.both), 'operations QUERY_RESULT', 'maybe the processor knows it');
    assert.deepEqual(await notFound(c, made), ['refused ENDED', `both ${WAITS}`]);
    assert.deepEqual([await merchantHears(c.w, made.refused), await turn(c.w, made.both)],
      [AGAIN, 'provisioning REVOKE']);
    await assertBookIntegrity(c.w.book);
  });

  test('a request without an answer may arrive after days: it is found then and paid once. After the credentials are revoked none arrives', async () => {
    const c = await link();
    c.processor.deposit(10_000n);
    await hear(c);
    c.processor.usual = () => ({ request: 'late' });
    const made = { comes: await pay(c, '1000'), stays: await pay(c, '700') };
    const lateOne = async (p: Accepted, name: string) => {
      await dispatched(c, p);
      await hoursPass(c.w, 25);
      assert.deepEqual(await close(c, made), { [name]: true });
      await nextStatement(c);
      assert.deepEqual(await notFound(c, made), [`${name} ${WAITS}`]);
      assert.equal(await turn(c.w, p), 'provisioning REVOKE');
      await rejectsWith(c.w.recon.call('recognize_not_received', [p.instruction_id]), 'VR412', /a request of it may still arrive/);
    };
    await lateOne(made.comes, 'comes');
    c.processor.later();
    assert.deepEqual(await notFound(c, made), []);
    assert.equal(await orderState(made.comes.order_id), 'EXECUTED');
    await lateOne(made.stays, 'stays');
    await revoke(c, await provisioner());
    c.processor.later();
    await nextStatement(c);
    assert.deepEqual(await notFound(c, made), ['stays ENDED']);
    assert.deepEqual([made.comes, made.stays].map((p) => c.processor.debits(p.provider_execution_id).length), [1, 0]);
    await agrees(c);
  });

  test('whoever has the permission of the kernel already does not send what was closed in the meantime', async () => {
    const c = await link();
    c.processor.deposit(10_000n);
    await hear(c);
    const [first, again] = [await pay(c, '1000'), await pay(c, '700')];
    const made = { first, again };
    c.processor.courses.push({ request: 'refused' });
    await dispatched(c, again);
    // One sender is about to send it once more, and another gateway finds that its time is over.
    const late = await dispatched(c, again, async (s) => {
      if (s !== 'receipt kept') return;
      await hoursPass(c.w, 25);
      assert.deepEqual(await close(c, made), { again: false });
    });
    assert.deepEqual([late.sent, late.state], [false, 'UNKNOWN']);
    // The other one is about to leave for the first time, through an integration that is replaced at that moment.
    const replaced = await dispatched(c, first, async (s) => {
      if (s !== 'receipt kept') return;
      await integrate(await provisioner(), c.w.processorParty, c.w.asset, { integration: 'fake-processor/v2/test-pack' });
      assert.deepEqual(await close(c, made), { first: false });
    });
    assert.deepEqual([replaced.sent, replaced.state, c.processor.arrivals.length, c.processor.payouts.size], [false, 'UNKNOWN', 1, 0]);
    await assertBookIntegrity(c.w.book);
  });

});

/** What the kernel says when a proof is missing. */
const LACKS = {
  closed: 'the gateway has not closed its sends',
  revoked: 'a request of it may still arrive, and no revocation of the credentials with which it left is on record',
  lookup: 'the lookup of the processor is not known to find everything that it has received',
  asked: 'the processor was not asked about it since',
  shown: 'the complete statements of the account do not cover it',
  known: 'something is known of it at the processor',
  debit: 'there is a debit of such an amount that nobody has explained',
};
const HELD = 'recognize_not_received: VR412 this payment stays in doubt and its money held: ';
const ENDS = 'NOT_EXECUTED';
interface NotFoundAnswer { answer_id: string; instruction_id: string; state: string; may_arrive?: boolean; replayed?: boolean; ignored?: boolean }
interface Closed { instruction_id: string; state: string; may_arrive?: boolean; replayed?: boolean; ignored?: boolean }

/** A merchant with 1000 at a processor that takes the same request once for ten minutes, and what its login may do, one command after another. */
class Account {
  readonly w: MerchantWorld;
  readonly db: typeof admin;
  constructor(w: MerchantWorld, db = admin) {
    this.w = w;
    this.db = db;
  }
  static async open(answers: Record<string, string> = {}): Promise<Account> {
    const a = new Account(await merchantWorld());
    await a.known(answers);
    await prefund(a.w, '1000');
    return a;
  }
  /** What is known of the processor from now on. */
  async known(answers: Record<string, string> = {}, integration = INTEGRATION): Promise<void> {
    await integrate(await provisioner(), this.w.processorParty, this.w.asset,
      { integration, answers, resendSeconds: 'SAME_REQUEST_ONCE' in answers ? null : 600 });
  }
  /** A payment that was handed out under these keys. Nobody heard what became of it, and an hour later it is never handed out again. */
  async doubt(amount = '100', o: { cap?: string; keys?: (string | null)[] } = {}): Promise<Accepted> {
    const p = await payout(this.w, { amount, feeCap: o.cap });
    await this.handedOut(p, o.keys);
    await hoursPass(this.w, 1);
    return p;
  }
  async handedOut(p: Accepted, [first, ...others]: (string | null)[] = [`send-${uid()}`]): Promise<void> {
    await this.w.gateway.call('commit_dispatch', [p.instruction_id]);
    for (const key of [first, ...others]) {
      await this.w.gateway.call('authorize_send', [p.instruction_id, key]);
      await this.w.gateway.call('record_dispatch_outcome', [p.instruction_id, 'UNKNOWN']);
    }
  }
  /** The gateway says that a request may still arrive, or that it has closed these keys and nothing can. */
  closes(p: Accepted, keys: string[] | null = null): Promise<Closed> {
    return this.w.gateway.call<Closed>('close_sends', [p.instruction_id, keys ?? [], keys === null]);
  }
  async revoked(before?: string): Promise<void> {
    await (await provisioner()).call('prov_record_revocation', [this.w.perimeter, `ticket-${uid()}`, ...(before === undefined ? [] : [before])]);
  }
  async notFound(p: Accepted, o: { after?: string; integration?: string } = {}): Promise<NotFoundAnswer> {
    return this.w.evidence.call<NotFoundAnswer>('record_not_found',
      [this.w.perimeter, p.provider_execution_id, o.integration ?? INTEGRATION, o.after ?? await dbTime(this.db), sha(uid())]);
  }
  /** Through which integration the kernel wants to know that the processor does not know the payment. */
  async through(p: Accepted): Promise<string | null | undefined> {
    const { questions } = await this.w.recon.call<OpenQuestions>('open_questions', { p_perimeter_id: this.w.perimeter });
    return questions.find((q) => q.subject_id === p.instruction_id)?.not_found_through;
  }
  /** The movements of the books, as a statement that is right shows them, and these lines. */
  async shows(lines: StatementLine[] = [], o: ExportInput = {}): Promise<Compared> {
    const { rows } = await this.db.query<{ l: StatementLine }>(
      `SELECT jsonb_strip_nulls(jsonb_build_object('movement_ref', r.movement_ref, 'event_type', r.event_type, 'direction', r.direction,
                                                   'amount', r.amount::text, 'related_ref', r.related_ref)) AS l
         FROM vr.recorded_movement r WHERE r.perimeter_id = $1 ORDER BY r.received_at`, [this.w.perimeter]);
    return compareStatement(this.w, await exportStatement(this.w, [...rows.map((r) => r.l), ...lines], { ...o, db: this.db }));
  }
  /** What is still missing, or how the payment has ended. */
  async ends(p: Accepted): Promise<string> {
    try {
      return (await this.w.recon.call<{ outcome: string }>('recognize_not_received', [p.instruction_id])).outcome;
    } catch (err) {
      if (!(err instanceof KernelError) || !err.message.startsWith(HELD)) throw err;
      return err.message.slice(HELD.length);
    }
  }
  /** Three of the proofs: closed so that nothing can arrive, not found, and two hours later. */
  async unsent(amount = '100', o: { cap?: string } = {}): Promise<Accepted> {
    const key = `send-${uid()}`;
    const p = await this.doubt(amount, { ...o, keys: [key] });
    assert.equal((await this.closes(p, [key])).may_arrive, false);
    await this.notFound(p);
    await hoursPass(this.w, 2);
    return p;
  }
}
/** The key under which a payment was handed out. */
const keyOf = (p: Accepted) => scalar<string>('SELECT send_key FROM vr.send_exchange WHERE instruction_id = $1', [p.instruction_id]);
const ago = (hours: number, minutes = 0): string => new Date(Date.now() - hours * 3_600_000 - minutes * 60_000).toISOString();
const line = (event_type: string, amount: string, related_ref?: string, direction: StatementLine['direction'] = 'DEBIT'): StatementLine =>
  ({ movement_ref: `line-${uid()}`, event_type, direction, amount, ...(related_ref === undefined ? {} : { related_ref }) });

describe('the four proofs that a payment never arrived', { concurrency: 8 }, () => {
  test('without any of them its money stays held, and the kernel says which one is missing', async () => {
    const a = await Account.open();
    const p = await a.doubt('100', { cap: '5' });
    const held = await nonZero(a.w.book);
    const missing = async (what: keyof typeof LACKS, through: string | null) => {
      assert.deepEqual([await a.ends(p), await a.through(p)], [LACKS[what], through]);
      assert.deepEqual([await nonZero(a.w.book), await orderState(p.order_id)], [held, 'UNKNOWN']);
    };
    await missing('closed', null);
    await a.closes(p);
    await missing('revoked', INTEGRATION);
    assert.equal((await a.notFound(p)).may_arrive, true);
    await missing('revoked', null);
    await a.revoked();
    await missing('asked', null);
    assert.equal((await a.notFound(p)).may_arrive, false);
    await missing('shown', null);
    await hoursPass(a.w, 2);
    await missing('shown', null);
    await a.shows();
    for (const answer of ['NO', 'UNKNOWN']) {
      await a.known({ LOOKUP_IS_CONSISTENT: answer });
      await missing('lookup', null);
    }
    await a.known();
    assert.equal(await a.through(p), INTEGRATION);
    await assertBookIntegrity(a.w.book);
    const first = await a.w.recon.call<Record<string, unknown>>('recognize_not_received', [p.instruction_id]);
    assert.deepEqual([first.outcome, first.replayed, await a.through(p)], [ENDS, false, undefined]);
    assert.deepEqual(await a.w.recon.call('recognize_not_received', [p.instruction_id]),
      { outcome: ENDS, journal_id: first.journal_id, order_id: p.order_id, replayed: true });
    assert.deepEqual(await nonZero(a.w.book), { P100: 1000n, M200: 1000n });
    await assertBookIntegrity(a.w.book);
  });

  test('the statements are complete from an hour before the payment was made to an hour after nothing of it could arrive any more', async () => {
    /** Of a payment that was made six hours ago and closed five hours ago; if something of it could still arrive, it was revoked three hours ago. */
    const covered = async (o: { revoked?: true; statements: [from: string | undefined, to: string, pages?: number][]; complete?: string }) => {
      const a = await Account.open();
      const p = await a.doubt();
      if (o.revoked) {
        await a.closes(p);
        await hoursPass(a.w, 2);
        await a.revoked();
      } else {
        await a.closes(p, [await keyOf(p)]);
      }
      await a.notFound(p);
      await hoursPass(a.w, o.revoked ? 3 : 5);
      let opening = '0';
      for (const [from, to, pageCount = 1] of o.statements) {
        const s = await exportStatement(a.w, [line('PREFUND_RECEIPT', '1', undefined, 'CREDIT')],
          { ...(from === undefined ? {} : { from }), to, opening, pageCount, collectedAt: await dbTime() });
        await compareStatement(a.w, s);
        opening = s.closing;
      }
      if (o.complete) await a.known({ STATEMENT_IS_COMPLETE: o.complete });
      const through = await a.through(p);
      const said = await a.ends(p);
      assert.equal(through, said === ENDS ? INTEGRATION : null, 'the worker is told to ask when the answer can end the payment');
      return said;
    };
    const HALF = ago(6);
    const all = await Promise.all([
      covered({ statements: [[undefined, ago(3, 58)]] }), covered({ statements: [[undefined, ago(4, 2)]] }),
      covered({ revoked: true, statements: [[undefined, ago(1, 58)]] }), covered({ revoked: true, statements: [[undefined, ago(2, 2)]] }),
    ]);
    assert.deepEqual(all, [ENDS, LACKS.shown, ENDS, LACKS.shown], 'until when');
    assert.deepEqual(await Promise.all([covered({ statements: [[ago(7, 2), ago(0)]] }), covered({ statements: [[ago(6, 58), ago(0)]] })]),
      [ENDS, LACKS.shown], 'since when');
    assert.deepEqual(await Promise.all([
      covered({ statements: [[undefined, HALF], [HALF, ago(0)]] }), covered({ statements: [[undefined, HALF], [ago(5, 50), ago(0)]] }),
      covered({ statements: [[undefined, ago(0), 2]] }), covered({ statements: [[undefined, ago(0)]], complete: 'NO' }),
      covered({ statements: [[undefined, ago(0)]], complete: 'UNKNOWN' }), covered({ statements: [] }),
    ]), [ENDS, ...Array<string>(5).fill(LACKS.shown)], 'one after the other, whole, and from a processor that leaves nothing out');
  });

  test('a payment of which the processor has ever said something does not end like that: its answers contradict each other', async () => {
    const a = await Account.open();
    // The gateway has heard once that the request had arrived, and later nothing.
    const once = await payout(a.w, { amount: '10' });
    await a.w.gateway.call('commit_dispatch', [once.instruction_id, 'send-key-1']);
    for (const outcome of ['ACKNOWLEDGED', 'UNKNOWN']) await a.w.gateway.call('record_dispatch_outcome', [once.instruction_id, outcome]);
    await hoursPass(a.w, 1);
    await a.closes(once, ['send-key-1']);
    await a.notFound(once);
    // Another one is found after it was closed.
    const found = await a.unsent('15');
    await a.w.gateway.call('record_dispatch_outcome', [found.instruction_id, 'ACKNOWLEDGED']);
    // A statement shows money that was set aside for one; of another one somebody says that it was paid, and nobody proved who.
    const [aside, claimed, quiet] = [await a.unsent('20'), await a.unsent('30'), await a.unsent('40')];
    await a.shows([line('SET_ASIDE', '20', aside.provider_execution_id), line('SET_ASIDE_RETURNED', '20', aside.provider_execution_id, 'CREDIT')]);
    await observe(a.w, { assertion: 'EXECUTED', amount: '30', movementRef: `said-${uid()}`, providerExecutionId: claimed.provider_execution_id,
                         authenticity: 'UNVERIFIED' });
    assert.deepEqual(await Promise.all([once, aside, claimed, quiet].map((p) => a.ends(p))), [LACKS.known, LACKS.known, LACKS.known, ENDS]);
    await rejectsWith(a.ends(found), 'VR412', /only a payment in doubt ends because it never arrived, and this one is ACKNOWLEDGED/);
    await assertBookIntegrity(a.w.book);
    // One that was reported with another amount than it was sent with stops the book, and is not over either. Nor is one that the processor has
    // refused, if it is not known whether that is its last word.
    const b = await Account.open({ REJECTION_IS_FINAL: 'UNKNOWN' });
    const [refused, other] = [await b.unsent('60'), await b.unsent('50')];
    await rejectsWith(notExecuted(b.w, refused.provider_execution_id), 'VR412');
    assert.equal((await executed(b.w, other.provider_execution_id, '51')).outcome, 'AMOUNT_MISMATCH');
    await b.shows();
    assert.deepEqual([await b.ends(refused), await b.ends(other)], [LACKS.known, LACKS.known]);
    // The processor's own word ends any of them, as before.
    assert.equal((await notExecuted(a.w, once.provider_execution_id)).outcome, 'NOT_EXECUTED');
    assert.equal(await a.ends(once), ENDS);
    await assertBookIntegrity(a.w.book);
  });

  test('a debit of such an amount that names nobody may be of this payment: its money stays held until somebody knows whose it was', async () => {
    const a = await Account.open();
    const [one, same, other] = [await a.unsent('100'), await a.unsent('100'), await a.unsent('200')];
    const debit = line('EXECUTED', '100');
    assert.equal((await a.shows([debit])).state, 'BREAKS');
    assert.deepEqual(await Promise.all([one, same, other].map((p) => a.ends(p))), [LACKS.debit, LACKS.debit, ENDS]);
    // It was the payment that nobody had heard of. The statement of before names it now, and the other one never arrived.
    await executed(a.w, one.provider_execution_id, '100', { movementRef: debit.movement_ref });
    assert.equal((await a.shows()).state, 'MATCHED');
    assert.deepEqual([await a.ends(same), await orderState(one.order_id), await nonZero(a.w.book)], [ENDS, 'EXECUTED', { P100: 900n, M200: 900n }]);
    await assertBookIntegrity(a.w.book);
  });
});

describe('what each of the commands takes', { concurrency: 8 }, () => {
  test('a gateway closes what was committed and is never handed out again, and nothing else; then it is not handed out under any key', async () => {
    const a = await Account.open();
    const { gateway } = a.w;
    const NOT_YET = /only a payment that was committed and is never handed out again is closed, and this one is (\w+)/;
    const refuses = async (p: Accepted, state: string) => {
      const { message } = await rejectsWith(a.closes(p), 'VR412', NOT_YET);
      assert.equal(NOT_YET.exec(message)![1], state);
    };
    const p = await payout(a.w, { amount: '100' });
    await refuses(p, 'PREPARED');
    await gateway.call('commit_dispatch', [p.instruction_id]);
    await refuses(p, 'DISPATCH_COMMITTED');
    await gateway.call('authorize_send', [p.instruction_id, 'send-key-1']);
    await refuses(p, 'DISPATCH_COMMITTED');
    await gateway.call('record_dispatch_outcome', [p.instruction_id, 'UNKNOWN']);
    await refuses(p, 'UNKNOWN');
    await hoursPass(a.w, 1);
    assert.deepEqual(await a.closes(p, ['send-key-1']), { instruction_id: p.instruction_id, state: 'UNKNOWN', may_arrive: false, replayed: false });
    // What was said once stays, whatever is said later.
    assert.deepEqual(await a.closes(p), { instruction_id: p.instruction_id, state: 'UNKNOWN', may_arrive: false, replayed: true });
    await a.known({}, 'fake-processor/v2/test-pack');
    await a.known();
    await behindTheTriggers('UPDATE vr.send_authorization SET authorized_at = now() WHERE instruction_id = $1', [p.instruction_id]);
    for (const [key, why] of [['send-key-1', /not UNKNOWN/], ['send-key-2', /has closed the sends of this payment: it is never handed/]] as const) {
      await rejectsWith(gateway.call('authorize_send', [p.instruction_id, key]), 'VR412', why);
    }
    assert.deepEqual(await outboxTypes(a.w.tenant, p.order_id),
      ['order.reserved', 'order.dispatch_committed', 'order.send_authorized', 'order.unknown', 'order.sends_closed']);
    assert.deepEqual(await scalar(`SELECT payload FROM vr.outbox WHERE aggregate_id = $1 AND event_type = 'order.sends_closed'`, [p.order_id]),
      { order_id: p.order_id, instruction_id: p.instruction_id, may_arrive: false });

    // It has arrived: the processor will say what became of it. And what has ended is not closed any more.
    const [arrived, done, failed, cancelled] = [await a.doubt('10'), await a.doubt('10'), await a.doubt('10'), await payout(a.w, { amount: '10' })];
    await gateway.call('record_dispatch_outcome', [arrived.instruction_id, 'ACKNOWLEDGED']);
    await refuses(arrived, 'ACKNOWLEDGED');
    await executed(a.w, done.provider_execution_id, '10');
    await notExecuted(a.w, failed.provider_execution_id);
    for (const [p, state] of [[done, 'EXECUTED'], [failed, 'NO_EXECUTION_PROVEN']] as const) {
      assert.deepEqual(await a.closes(p), { instruction_id: p.instruction_id, state, ignored: true });
    }
    await a.w.api.call('cancel_order', [cancelled.order_id]);
    await refuses(cancelled, 'CANCELLED_BEFORE_DISPATCH');
    await assertBookIntegrity(a.w.book);
  });

  test('a payment whose integration was replaced is closed also before anybody has said what became of it, and is in doubt from then on', async () => {
    const a = await Account.open();
    const [unsent, taken] = [await payout(a.w, { amount: '100' }), await payout(a.w, { amount: '200' })];
    await a.w.gateway.call('commit_dispatch', [unsent.instruction_id]);
    await a.w.gateway.call('commit_dispatch', [taken.instruction_id, 'send-key-1']);
    await a.known({ LOOKUP_IS_CONSISTENT: 'NO' }, 'fake-processor/v2/test-pack');
    // Of one that was never handed out the gateway has no key. It cannot tell that from lost notes.
    assert.deepEqual([(await a.closes(unsent, [])).may_arrive, (await a.closes(taken, ['send-key-1'])).may_arrive], [true, false]);
    for (const p of [unsent, taken]) {
      assert.deepEqual([(await orderStates(admin, p.order_id)).order, (await outboxTypes(a.w.tenant, p.order_id)).slice(-2)],
        ['UNKNOWN', ['order.unknown', 'order.sends_closed']]);
    }
    // The one in force now cannot say anything of a payment that was written for the other one.
    await rejectsWith(a.notFound(taken, { integration: 'fake-processor/v2/test-pack' }), 'VR412', /was written for the integration fake-processor\/v1/);
    assert.equal((await a.notFound(taken)).may_arrive, false);
    await hoursPass(a.w, 2);
    await a.shows();
    assert.equal(await a.through(taken), INTEGRATION, 'what is known of the new integration says nothing of the old one');
    assert.deepEqual([await a.ends(taken), await a.ends(unsent)], [ENDS, LACKS.revoked]);
    await assertBookIntegrity(a.w.book);
  });

  test('a key that the kernel handed out and the gateway does not name counts as one that has left, and so does a payment without any', async () => {
    const a = await Account.open();
    const says = async (keys: (string | null)[], closed: string[], arrives = false) => {
      const p = await a.doubt('1', { keys });
      return (await a.w.gateway.call<Closed>('close_sends', [p.instruction_id, closed, arrives])).may_arrive;
    };
    const [one, two] = ['send-key-1', 'send-key-2'];
    const all: [keys: (string | null)[], closed: string[], may_arrive: boolean][] = [
      [[one, two], [one, two], false], [[one, two], [two, one, 'never handed out'], false], [[one, two], [one], true], [[one, two], [two], true],
      [[one], [], true], [[null], [one], true], [[one, null], [one], true],
    ];
    for (const [keys, closed, may_arrive] of all) assert.equal(await says(keys, closed), may_arrive, JSON.stringify([keys, closed]));
    assert.equal(await says([one], [one], true), true, 'the gateway knows better');
    const p = await a.doubt();
    for (const said of [[null, true], [['a', null], true], [[], null], [Array.from({ length: 1001 }, (_, i) => `k-${i}`), false]]) {
      await rejectsWith(a.w.gateway.call('close_sends', [p.instruction_id, ...said] as never), 'VR422', /names the keys that it has closed, at most/);
    }
    await assertBookIntegrity(a.w.book);
  });

  test('a revocation counts for what was handed out before it, for this account, and once it is on record', async () => {
    const a = await Account.open();
    const second = await anotherAccount(a.w, { asset: 'FIAT:PEN' });
    const prov = await provisioner();
    const p = await a.doubt();
    await a.revoked(); // before the gateway had closed it: until then it may have sent it with other credentials
    await a.closes(p);
    await prov.call('prov_record_revocation', [second.perimeter, 'the token of another account']);
    await a.revoked(ago(1));
    assert.equal(await a.ends(p), LACKS.revoked);
    const closed = await dbTime();
    const told = await prov.call<Record<string, string>>('prov_record_revocation', [a.w.perimeter, 'the token of this account', closed]);
    assert.ok(told.handed_out_before === `${closed.slice(0, 23)}Z` && told.recorded_at! >= told.handed_out_before, JSON.stringify([closed, told]));
    assert.deepEqual([Object.keys(told).sort(), told.perimeter_id], [['handed_out_before', 'perimeter_id', 'recorded_at', 'revocation_id'], a.w.perimeter]);
    // An answer from before it was on record says only what was missing. The processor has to be asked again.
    assert.equal((await a.notFound(p, { after: closed })).may_arrive, true);
    assert.equal(await a.ends(p), LACKS.asked);
    assert.equal((await a.notFound(p)).may_arrive, false);

    for (const [ref, before] of [['no', null], [null, null], ['x'.repeat(301), null]]) {
      await rejectsWith(prov.call('prov_record_revocation', [a.w.perimeter, ref!, before!]), 'VR422', /evidence reference of 3-300 characters/);
    }
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    await rejectsWith(prov.call('prov_record_revocation', [a.w.perimeter, 'ticket', tomorrow]), 'VR422', /not in the future/);
    await rejectsWith(prov.call('prov_record_revocation', [uuid(), 'ticket']), 'VR422', /unknown funding perimeter/);
    await assertBookIntegrity(a.w.book);
  });

  test('that a payment was not found is taken from whoever asked after its close, about a payment of this account that has not ended', async () => {
    const [a, b] = [await Account.open(), await Account.open()];
    const second = await anotherAccount(a.w, { asset: 'FIAT:PEN' });
    const p = await a.doubt();
    const early = await dbTime();
    const TOO_EARLY = /when the processor was asked, this payment could still be sent/;
    await rejectsWith(a.notFound(p), 'VR412', TOO_EARLY);
    await a.closes(p, [await keyOf(p)]);
    await rejectsWith(a.notFound(p, { after: early }), 'VR412', TOO_EARLY);
    await rejectsWith(a.notFound(p, { after: new Date(Date.now() + 60_000).toISOString() }), 'VR422', /was asked in the past/);
    await rejectsWith(a.notFound(p, { integration: 'fake-processor/v2/test-pack' }), 'VR412', /was written for the integration fake-processor\/v1\/test-pack/);
    const says = (perimeter: string, name: string, ...rest: (string | null)[]) =>
      a.w.evidence.call('record_not_found', [perimeter, name, ...rest] as never);
    for (const rest of [[null, early, sha('x')], [INTEGRATION, null, sha('x')], [INTEGRATION, early, null], [INTEGRATION, early, 'no digest']]) {
      await rejectsWith(says(a.w.perimeter, p.provider_execution_id, ...rest), 'VR422', /the SHA-256 of what it said/);
    }
    const theirs = await b.doubt();
    for (const [perimeter, name] of [[a.w.perimeter, uuid()], [second.perimeter, p.provider_execution_id], [b.w.perimeter, theirs.provider_execution_id],
                                     [a.w.perimeter, theirs.provider_execution_id]]) {
      await rejectsWith(says(perimeter!, name!, INTEGRATION, early, sha('x')), 'VR403', /no payment of this account in the caller's scope has that name/);
    }
    const first = await a.notFound(p);
    const again = await a.notFound(p);
    assert.deepEqual([first.replayed, again], [false, { ...first, replayed: true }]);
    await hoursPass(a.w, 2);
    await a.shows();
    assert.equal(await a.ends(p), ENDS);
    assert.deepEqual(await a.notFound(p), { instruction_id: p.instruction_id, state: 'NO_EXECUTION_PROVEN', ignored: true });
    assert.equal(await scalar('SELECT count(*)::int FROM vr.not_found WHERE instruction_id = $1', [p.instruction_id]), 1);
    await assertBookIntegrity(a.w.book);
  });
});

describe('the end of a payment that never arrived', { concurrency: 8 }, () => {
  test('gives back the money, all that was held for the fee, and what a refund had taken of its collection', async () => {
    const a = await Account.open();
    const c = await collect(a.w, '300');
    const [capped, free] = [await a.unsent('100', { cap: '7' }), await a.unsent('200')];
    const refund = await a.w.api.call<Accepted>('accept_refund', [`idem-${uid()}`, `refund-${uid()}`, c.collectionId, '250', '3']);
    await a.handedOut(refund, ['send-key-1']);
    await hoursPass(a.w, 1);
    await a.closes(refund, ['send-key-1']);
    await a.notFound(refund);
    await hoursPass(a.w, 2);
    await a.shows();
    const allocated = () => scalar<string>('SELECT refund_allocated::text FROM vr.collection WHERE collection_id = $1', [c.collectionId]);
    assert.equal(await allocated(), '250');
    assert.deepEqual(await Promise.all([capped, free, refund].map((p) => a.ends(p))), [ENDS, ENDS, ENDS]);
    assert.deepEqual([await nonZero(a.w.book), await allocated()], [{ P100: 1300n, M200: 1300n }, '0']);
    for (const [p, cap] of [[capped, '7'], [free, '0'], [refund, '3']] as const) {
      assert.deepEqual((await journalsOf(admin, p.order_id)).map((j) => j.slice(0, 3)), ['J05', 'J06', 'J10', ...(cap === '0' ? [] : ['J09'])]);
      const held = await row<Record<string, unknown>>(`
        SELECT principal_state, fee_state, fee_consumed::text, fee_released::text, fee_excess::text, i.state, i.terminal_at IS NOT NULL AS ended,
               o.state AS "order", (SELECT count(*)::int FROM vr.journal j JOIN vr.not_found n ON n.answer_id::text = j.evidence_ref
                                     WHERE j.order_id = o.order_id AND n.instruction_id = i.instruction_id AND NOT n.may_arrive) AS by_the_answer
          FROM vr.payment_order o JOIN vr.reservation r USING (order_id) JOIN vr.execution_instruction i USING (order_id) WHERE o.order_id = $1`, [p.order_id]);
      assert.deepEqual(held, { principal_state: 'RELEASED', fee_state: 'RESOLVED', fee_consumed: '0', fee_released: cap, fee_excess: '0',
                               state: 'NO_EXECUTION_PROVEN', ended: true, order: 'NOT_EXECUTED', by_the_answer: cap === '0' ? 1 : 2 });
      assert.deepEqual((await outboxTypes(a.w.tenant, p.order_id)).slice(-2), ['order.not_executed', 'fee.resolved']);
      assert.equal(await merchantHears(a.w, p), AGAIN);
    }
    assert.deepEqual(await scalar(`SELECT payload FROM vr.outbox WHERE aggregate_id = $1 AND event_type = 'fee.resolved'`, [capped.order_id]),
      { order_id: capped.order_id, consumed: '0', released: '7', excess: '0' });
    await assertBookIntegrity(a.w.book);
  });

  for (const answer of ['YES', 'UNKNOWN']) {
    test(`a debit that is heard of later contradicts it, as after any other end (EXECUTION_IS_FINAL: ${answer})`, async () => {
      const a = await Account.open({ EXECUTION_IS_FINAL: answer });
      const p = await a.unsent('100', { cap: '5' });
      await a.shows();
      assert.equal(await a.ends(p), ENDS);
      const late = await executed(a.w, p.provider_execution_id, '100', { source: answer === 'YES' ? 'CALLBACK' : 'STATEMENT' });
      assert.deepEqual([late.outcome, late.book_frozen], ['CONTRADICTS_NO_EXECUTION', true]);
      assert.deepEqual([await orderState(p.order_id), await merchantHears(a.w, p)], ['NOT_EXECUTED', 'NOT_EXECUTED, CONFLICT: INVESTIGATE']);
      await rejectsWith(payout(a.w, { amount: '1' }), 'VR423');
      await assertBookIntegrity(a.w.book);
    });
  }

  test('its fee is resolved: one that is charged later is an exception, and evidence of the processor that it failed changes nothing', async () => {
    const a = await Account.open();
    const [charged, failed] = [await a.unsent('100', { cap: '5' }), await a.unsent('200', { cap: '5' })];
    await a.shows();
    assert.deepEqual([await a.ends(charged), await a.ends(failed)], [ENDS, ENDS]);
    const { journal_id } = await a.w.recon.call<{ journal_id: string }>('recognize_not_received', [failed.instruction_id]);
    assert.deepEqual(await notExecuted(a.w, failed.provider_execution_id),
      { outcome: 'NOT_EXECUTED', journal_id, order_id: failed.order_id, replayed: true });
    assert.equal((await fee(a.w, failed.provider_execution_id, '0')).book_frozen ?? false, false);
    assert.equal((await fee(a.w, charged.provider_execution_id, '5')).book_frozen, true);
    await assertBookIntegrity(a.w.book);
  });

  test('two workers at the same moment, or evidence that comes then: it ends once, and in one way', async () => {
    const a = await Account.open();
    const [twice, raced] = [await a.unsent('100', { cap: '5' }), await a.unsent('200')];
    await a.shows();
    const ends = (p: Accepted) => a.w.recon.call<{ journal_id: string; replayed: boolean }>('recognize_not_received', [p.instruction_id]);
    const both = await Promise.all([ends(twice), ends(twice), ends(twice)]);
    assert.deepEqual([new Set(both.map((x) => x.journal_id)).size, both.filter((x) => !x.replayed).length], [1, 1]);
    const { ok, errors } = await settle([ends(raced) as Promise<unknown>, executed(a.w, raced.provider_execution_id, '200')]);
    const state = await orderState(raced.order_id);
    assert.ok(state === 'EXECUTED' ? errors.length <= 1 : state === 'NOT_EXECUTED' && errors.length === 0,
      `${state}: ${JSON.stringify([ok, errors.map(String)])}`);
    await assertBookIntegrity(a.w.book);
  });

  test('whoever closes a payment or ends it waits for whoever is at work with it, and sees what came of that', async () => {
    const a = await Account.open();
    const meanwhile = async <T>(p: Accepted, k: Kernel, call: () => Promise<T>, happens: (holder: PoolClient) => Promise<unknown>): Promise<T> => {
      const holder = await admin.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM vr.payment_order WHERE order_id = $1 FOR UPDATE', [p.order_id]);
        const called = call();
        called.catch(() => undefined);
        await waitsForLock(k);
        await happens(holder);
        await holder.query('COMMIT');
        return await called;
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
    };
    const sent = await a.doubt('100', { keys: ['send-key-1'] });
    const { may_arrive } = await meanwhile(sent, a.w.gateway, () => a.closes(sent, ['send-key-1']), (holder) => holder.query(
      `INSERT INTO vr.send_exchange (instruction_id, exchange_no, tenant_id, send_key, integration_version_id)
       SELECT instruction_id, 2, tenant_id, 'send-key-2', integration_version_id FROM vr.send_exchange WHERE instruction_id = $1`, [sent.instruction_id]));
    assert.equal(may_arrive, true, 'the kernel had handed it out once more');
    const heard = await a.unsent();
    await a.shows();
    assert.equal(await meanwhile(heard, a.w.recon, () => a.ends(heard), () => observe(a.w,
      { assertion: 'EXECUTED', amount: '100', movementRef: `exec-${uid()}`, providerExecutionId: heard.provider_execution_id })), LACKS.known);
    await assertBookIntegrity(a.w.book);
  });

  test('each command belongs to one login, and to payments of its own merchant', async () => {
    const [a, b] = [await Account.open(), await Account.open()];
    const p = await a.doubt();
    for (const call of [() => b.closes(p), () => b.notFound(p), () => b.ends(p)]) await rejectsWith(call(), 'VR403', /scope/);
    const args = { close_sends: [p.instruction_id, [], true], record_not_found: [a.w.perimeter, p.provider_execution_id, INTEGRATION, ago(0), sha('x')],
                   recognize_not_received: [p.instruction_id], prov_record_revocation: [a.w.perimeter, 'ticket'] } as const;
    const prov = await provisioner();
    for (const [command, own] of [['close_sends', a.w.gateway], ['record_not_found', a.w.evidence], ['recognize_not_received', a.w.recon],
                                  ['prov_record_revocation', prov]] as const) {
      for (const k of [a.w.api, a.w.gateway, a.w.evidence, a.w.recon, a.w.ops, prov].filter((x) => x !== own)) {
        await rejectsWith(k.call(command, args[command] as never), '42501');
      }
    }
    // Nobody else reads what is on record of it, and nobody takes it away.
    await a.closes(p, []);
    await a.revoked();
    assert.equal((await a.notFound(p)).replayed, false);
    for (const table of ['vr.revocation', 'vr.not_found']) {
      const seen = async (k: Kernel) => (await k.pool.query(`SELECT 1 FROM ${table}`)).rowCount;
      for (const purpose of ['api', 'gateway', 'evidence', 'recon', 'ops'] as const) {
        assert.deepEqual([await seen(a.w[purpose]), await seen(b.w[purpose])], [1, 0], `${table} ${purpose}`);
      }
      for (const sql of [`UPDATE ${table} SET recorded_at = now()`, `DELETE FROM ${table}`, `TRUNCATE ${table}`]) await rejectsWith(admin.query(sql), 'VR500');
    }
  });
});

describe('a payment that never arrived, and books that were restored', () => {
  test('books that were restored: one that never left ends once the statements cover it, and one that was lost on its way also needs revoked '
     + 'credentials, which the queue says', async () => {
    const primary = await copyDatabase('vr_primary');
    const c = await link({ database: primary });
    c.processor.deposit(10_000n);
    await hear(c);
    const [held, lost, paid] = [await pay(c, '1000', { cap: '50' }), await pay(c, '700', { cap: '50' }), await pay(c, '400')];
    // The kernel hands out one of them, and its gateway ends before it leaves.
    await dispatched(c, held, (s) => { if (s === 'receipt kept') throw new Error('died'); }).catch(died);
    const backup = await copyDatabase('vr_backup', primary);
    // Two more leave after the backup, and one more is accepted then. The processor gets one of the three.
    c.processor.courses.push({ request: 'lost' }, {}, { request: 'lost' });
    for (const p of [lost, paid]) await dispatched(c, p);
    const after = await pay(c, '300');
    await dispatched(c, after);
    const facts = await orderFacts(adminFor(primary), after.order_id); // the merchant's own record of it
    await dropDatabase(primary);

    const r = await on(c, backup);
    const { w } = r;
    const [prov, f] = [await provisioner(backup), await financeFor(w.tenant, backup)];
    assert.deepEqual((await recovers(prov, w, ...c.notes.receipts.values())).outcomes,
      ['ALREADY_RECORDED', 'RECONSTRUCTED', 'RECONSTRUCTED', 'MISSING_IDENTITY']);
    await approveResume(f.checkerB, await proposeResume(w));
    const receipt = await scalar(`SELECT receipt_id FROM vr.recovery_receipt WHERE outcome = 'MISSING_IDENTITY' AND tenant_id = $1`, [w.tenant], r.db);
    await approveReconstruction(f.checkerB, await proposeReconstruction(f.makerA, receipt, facts));
    await approveUnfreeze(f.checkerB, await proposeUnfreeze(w));

    const made = { held, lost, paid, after };
    assert.deepEqual(await close(r, made), { held: false, lost: true, paid: true, after: true });
    assert.equal((await dispatched(r, held)).refused?.message, 'the sends of this payment are closed: nothing of it leaves');
    // The processor knows one of them. Of the other two that may have left it is worth knowing at once that it does not.
    assert.deepEqual((await notFound(r, made)).sort(), [`after ${WAITS}`, `lost ${WAITS}`]);
    assert.equal(await orderState(paid.order_id, r.db), 'EXECUTED');
    assert.deepEqual([await turn(w, held), await turn(w, lost), await turn(w, after)],
      ['reconciliation AWAIT_RESULT', 'provisioning REVOKE', 'provisioning REVOKE']);
    await nextStatement(r);
    assert.deepEqual(await notFound(r, made), ['held ENDED']);
    // What the lost books had heard of a payment nobody knows. The merchant may pay again once a statement begins after the restore (0046).
    assert.deepEqual([await turn(w, held), await merchantHears(w, held)], ['nobody', 'NOT_EXECUTED, PENDING: INVESTIGATE']);
    assert.deepEqual([await merchantHears(w, lost), await orderState(lost.order_id, r.db)], ['UNKNOWN, PENDING: AWAIT_RESULT', 'UNKNOWN']);

    await revoke(r, prov);
    assert.deepEqual([await turn(w, lost), await notFound(r, made)], ['operations QUERY_RESULT', []], 'the statements do not cover the revocation yet');
    await nextStatement(r);
    assert.equal(await merchantHears(w, held), 'NOT_EXECUTED, MATCHED: NEW_PAYMENT, and may pay again');
    // When the lost books had accepted the last one these cannot say. It was not before the account was there, and the statements have to begin before that.
    const opened = (at: string) => behindTheTriggers('UPDATE vr.funding_perimeter SET created_at = $2 WHERE perimeter_id = $1', [w.perimeter, at], r.db);
    const since = await scalar<string>('SELECT created_at::text FROM vr.funding_perimeter WHERE perimeter_id = $1', [w.perimeter], r.db);
    await opened(STATEMENTS_BEGIN);
    assert.deepEqual(await notFound(r, made), ['lost ENDED']);
    await opened(since);
    assert.deepEqual(await notFound(r, made), ['after ENDED']);
    assert.deepEqual([held, lost, paid, after].map((p) => c.processor.debits(p.provider_execution_id).length), [0, 0, 1, 0]);
    assert.deepEqual([await merchantHears(w, lost), await merchantHears(w, after)], [AGAIN, AGAIN]);
    assert.equal(c.processor.balance, 9_600n);
    await agrees(r);
  });

  test('what was closed stays closed on the books of before: the notes say the same of it again', async () => {
    const primary = await copyDatabase('vr_primary');
    const c = await link({ database: primary });
    c.processor.deposit(10_000n);
    await hear(c);
    const made = { left: await pay(c, '1000'), held: await pay(c, '700'), next: await pay(c, '100'), handed: await pay(c, '30') };
    const dies = (p: Accepted) => dispatched(c, p, (s) => { if (s === 'receipt kept') throw new Error('died'); }).catch(died);
    await dies(made.handed);
    const backup = await copyDatabase('vr_backup', primary);
    c.processor.courses.push({ request: 'late' });
    await dispatched(c, made.left);
    await dies(made.held);
    const other = (integration: string, database: string) =>
      provisioner(database).then((prov) => integrate(prov, c.w.processorParty, c.w.asset, { integration }));
    await other('fake-processor/v2/test-pack', primary);
    assert.deepEqual(await close(c, made), { left: true, held: false, handed: false });
    await dropDatabase(primary);

    // The restored books know nothing of all that, and through the integration in force there both could be sent.
    const r = await on(c, backup);
    const closed = { code: 'VR412', message: 'the sends of this payment are closed: nothing of it leaves' };
    c.notes.sends = []; // notes that do not say in which order things left, so nobody notices the restore
    assert.deepEqual((await named(r.w, 'SEND')).length, 3);
    assert.deepEqual([(await dispatched(r, made.held)).refused, (await dispatched(r, made.left)).refused?.code], [closed, 'VR412']);
    // Of the one that they had handed out they would ask for good what became of it. So they hear that nobody knows, and one day it is closed.
    assert.deepEqual((await named(r.w, 'REPORT')).map((p) => nameOf(made, p.provider_execution_id)), ['handed']);
    assert.deepEqual([(await dispatched(r, made.handed)).refused, await orderState(made.handed.order_id, r.db)], [closed, 'UNKNOWN']);
    assert.equal(c.processor.arrivals.length, 0);
    assert.equal((await dispatched(r, made.next)).state, 'ACKNOWLEDGED');
    // Its hold ends the one that these books take for unsent. The other one is closed again after a recovery, with the same words.
    const prov = await provisioner(backup);
    await recovers(prov, r.w, ...c.notes.receipts.values());
    assert.deepEqual(await close(r, made), { left: true, held: false, handed: false });
    await revoke(r, prov);
    await nextStatement(r);
    assert.deepEqual((await notFound(r, made)).sort(), ['handed ENDED', 'held ENDED', 'left ENDED']);
    assert.deepEqual([...c.processor.payouts.keys()], [made.next.provider_execution_id]);
    await agrees(r);
  });

  test('after a restore nothing of before was handed out any more, but maybe after what the books know: a revocation counts from the recovery on, also '
     + 'if the gateway closes the payment only then', async () => {
    const database = await copyDatabase('vr_revoked');
    const db = adminFor(database);
    const [w, prov] = [await merchantWorld({ database }), await provisioner(database)];
    await prefund(w, '1000');
    const a = new Account(w, db);
    const [one, two] = [await payout(w, { amount: '100' }), await payout(w, { amount: '100' })];
    for (const p of [one, two]) await a.handedOut(p);
    const last = await scalar<string>('SELECT vr.utc_text(clock_timestamp())', [], db);
    await prov.call('prov_begin_recovery', ['the primary was lost']);
    const revoked = (...before: string[]) => prov.call('prov_record_revocation', [w.perimeter, 'the token of before', ...before]);
    await revoked(last);
    await a.closes(one);
    assert.equal(await a.ends(one), LACKS.revoked, 'the lost books may have handed it out once more');
    await revoked();
    await a.closes(two);
    assert.deepEqual([await a.ends(one), await a.ends(two)], [LACKS.asked, LACKS.asked]);
    await assertBookIntegrity(w.book, db);
  });
});
