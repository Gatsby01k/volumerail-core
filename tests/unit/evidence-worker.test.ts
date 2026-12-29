// The evidence worker without a database: what it makes of the kernel's answers, of a command that failed and of no answer.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Adapter, Observation, StatementExport } from '../../modules/execution/adapter.ts';
import { EvidenceWorker } from '../../modules/execution/evidence.ts';
import { KernelError, OutcomeUnknownError, type Kernel } from '../../modules/finance/kernel.ts';

const PAID = { source: 'CALLBACK', message_id: 'm-1', assertion: 'EXECUTED', account_ref: 'account', authenticity: 'VERIFIED' } as Observation;
const COMPARED = { state: 'MATCHED', gaps: [], breaks: 0, waiting: 0 };
const ACTED = { outcome: 'ACTED', result: { outcome: 'EXECUTED' } };

/**
 * A worker whose recognitions end like this, one after another, and then with an answer; and what the kernel was asked. What was
 * recorded is open until an answer says that it was acted on, was refused or is closed.
 */
function worker(...ends: (Error | object)[]) {
  const asked: string[] = [];
  const open = new Set<string>();
  /** What the books hold already, and what a person has closed. */
  const known = new Map<string, 'DONE' | 'CLOSED'>();
  const groups: number[] = [];
  /** Messages that the kernel refuses. */
  const malformed = new Set<string>();
  const record = (id: string, authenticity: string): object => {
    if (malformed.has(id)) throw new KernelError('record_observation', 'VR422', `${id} is malformed`);
    const state = authenticity === 'VERIFIED' ? known.get(id) ?? 'OPEN' : null;
    if (state === 'OPEN') open.add(id);
    return { observation_id: id, state };
  };
  const evidence = {
    call: async (command: string, args: { p_message_id: string; p_authenticity: string } | [string, string]) => {
      if (command === 'record_statement') return { statement_id: 's-1' };
      if (!Array.isArray(args)) return record(args.p_message_id, args.p_authenticity);
      const group = JSON.parse(args[1]) as { message_id: string; authenticity: string }[];
      groups.push(group.length);
      const bad = group.findIndex((o) => malformed.has(o.message_id));
      if (bad >= 0) throw new KernelError(command, 'VR422', `observation ${bad + 1} of the group: no`);
      return { observations: group.map((o) => record(o.message_id, o.authenticity)) };
    },
  };
  const recon = {
    call: async (command: string, args: unknown[]) => {
      asked.push([command, ...args].join(' '));
      if (command === 'compare_statement') return COMPARED;
      if (command === 'open_observations') {
        const [, , after] = args;
        const all = [...open].sort().filter((id) => after === null || id > String(after));
        return { observations: all.slice(0, 2).map((observation_id) => ({ observation_id, assertion: 'EXECUTED' })), more: all.length > 2 };
      }
      const end = ends.shift() ?? ACTED;
      if (end instanceof Error) throw end;
      if ((end as typeof ACTED).outcome === 'ACTED') open.delete(String(args[0]));
      return end;
    },
  };
  return { w: new EvidenceWorker(evidence as unknown as Kernel, recon as unknown as Kernel, { perimeter_id: 'p', account_ref: 'account' }), asked, open, known, groups, malformed };
}

/** A worker that is told of so many of these payments in a round, and a processor that knows them all. */
function asking(payments: string[], questions: number) {
  const asked: string[] = [];
  const evidence = {
    call: async (_: string, { p_message_id: id }: { p_message_id: string }) => {
      if (id === 'malformed') throw new KernelError('record_observation', 'VR422', 'no');
      return { observation_id: id, state: 'DONE' };
    },
  };
  const recon = {
    call: async (_: string, { p_result_after: after }: { p_result_after: string | null }) => {
      if (after !== null && !payments.includes(after)) throw new KernelError('open_questions', 'VR403', 'no');
      const rest = payments.slice(after === null ? 0 : payments.indexOf(after) + 1);
      return { questions: rest.slice(0, questions).map((id) => ({ about: 'RESULT', subject_id: id, provider_execution_id: id, movement_ref: null })),
               more: rest.length > questions ? ['RESULT'] : [] };
    },
  };
  const adapter = {
    query: async (id: string) => {
      asked.push(id);
      return { found: true, observations: [{ ...PAID, message_id: id }] };
    },
  };
  const w = new EvidenceWorker(evidence as unknown as Kernel, recon as unknown as Kernel, { perimeter_id: 'p', account_ref: 'account' }, { questions });
  return { ask: () => w.ask(adapter as unknown as Adapter), asked };
}
const PAYMENT = 'recognize_observation m-1';
const DUE = 'open_observations p false ';
const ALL = 'open_observations p true ';
/** The server ended the session, had no room, gave up five times or could not be reached, or an invariant was violated; or nobody
 *  knows what became of the command. */
const FAILURES = [...['57P01', '53100', '40001', 'CONN', 'VR500'].map((code) => new KernelError('recognize_observation', code, 'no')),
  new OutcomeUnknownError('recognize_observation')];

describe('evidence worker', () => {
  test('a command that failed, or got no answer, says nothing about the evidence: it stays open and is asked for again', async () => {
    for (const err of FAILURES) {
      const { w, asked, open } = worker(err);
      assert.deepEqual(await w.take([PAID]), [{ observation_id: 'm-1', assertion: 'EXECUTED', outcome: 'WAITS', failed: err.message }]);
      assert.deepEqual(await w.retry(), [{ observation_id: 'm-1', assertion: 'EXECUTED', ...ACTED }], err.message);
      assert.deepEqual([asked, open.size], [[PAYMENT, DUE, PAYMENT], 0]);
    }
  });

  test('whether evidence is refused is what the kernel answers, and the worker passes it on', async () => {
    const refused = { code: 'VR409', message: 'no' };
    for (const answer of [{ outcome: 'REFUSED', refused }, { outcome: 'WAITS', refused }, { outcome: 'CLOSED', refused },
                          { outcome: 'WAITS', result: { outcome: 'PENDING_RECONSTRUCTION' } }]) {
      assert.deepEqual(await worker(answer).w.take([PAID]), [{ observation_id: 'm-1', assertion: 'EXECUTED', ...answer }]);
    }
  });

  test('what nobody has proved is recorded, and the kernel is not asked about it', async () => {
    const { w, asked } = worker();
    assert.deepEqual(await w.take([{ ...PAID, authenticity: 'UNVERIFIED' }]), [{ observation_id: 'm-1', assertion: 'EXECUTED', outcome: 'KEPT' }]);
    assert.deepEqual(asked, []);
  });

  test('it asks again about all that is open, whoever has recorded it, and what fails does not hold up the rest', async () => {
    const failed = new KernelError('recognize_observation', '57P01', 'no');
    const { w, asked, open } = worker(ACTED, failed, ACTED, ACTED, ACTED);
    for (const id of ['m-1', 'm-2', 'm-3', 'm-4', 'm-5']) open.add(id);
    assert.deepEqual((await w.retry({ all: true })).map((t) => [t.observation_id, t.outcome]),
      [['m-1', 'ACTED'], ['m-2', 'WAITS'], ['m-3', 'ACTED'], ['m-4', 'ACTED'], ['m-5', 'ACTED']]);
    assert.deepEqual(asked.filter((x) => x.startsWith('open')), [ALL, `${ALL}m-2`, `${ALL}m-4`], 'page by page');
    assert.deepEqual([...open], ['m-2']);
  });

  test('a statement is not compared while a command for one of its lines fails; the same statement again is', async () => {
    const statement = { account_ref: 'account', lines: [], observations: [{ ...PAID, source: 'STATEMENT' }] } as unknown as StatementExport;
    for (const err of FAILURES) {
      const { w, asked } = worker(err, err);
      await assert.rejects(w.statement(statement), (e: Error) => e.message === `the statement is not compared yet: ${err.message}`);
      assert.deepEqual(asked, [PAYMENT, ALL, PAYMENT], 'it was asked for again before that');
      assert.equal((await w.statement(statement)).compared.state, 'MATCHED');
      assert.deepEqual(asked.slice(3), [PAYMENT, ALL, 'compare_statement s-1']);
    }
  });

  test('the lines of a statement go in groups, and the kernel is asked only about what its books do not hold', async () => {
    const { w, asked, known, groups } = worker();
    const id = (i: number): string => `m-${String(i).padStart(4, '0')}`;
    const observations = Array.from({ length: 1201 }, (_, i) => ({ ...PAID, source: 'STATEMENT', message_id: id(i) }) as Observation);
    for (const o of observations) known.set(o.message_id, 'DONE');
    for (const i of [3, 500, 1200]) known.delete(id(i));
    known.set(id(7), 'CLOSED');
    const { taken, compared } = await w.statement({ account_ref: 'account', lines: [], observations } as unknown as StatementExport);
    assert.deepEqual([groups, compared.state], [[500, 500, 201], 'MATCHED']);
    assert.deepEqual(asked, [3, 500, 1200].map((i) => `recognize_observation ${id(i)}`).concat(ALL, 'compare_statement s-1'));
    assert.deepEqual(taken.map((t) => t.observation_id), observations.map((o) => o.message_id), 'each line has its answer, in its place');
    assert.deepEqual(Map.groupBy(taken, (t) => t.outcome).get('CLOSED')?.map((t) => t.observation_id), [id(7)]);
    assert.equal(taken.filter((t) => t.outcome === 'ACTED').length, 1200);
  });

  test('if one line of a group is refused, those before it are recorded and acted on, and the statement is not compared', async () => {
    const { w, asked, open, groups, malformed } = worker();
    const observations = ['m-1', 'm-2', 'm-3'].map((message_id) => ({ ...PAID, source: 'STATEMENT', message_id }) as Observation);
    malformed.add('m-2');
    const statement = { account_ref: 'account', lines: [], observations } as unknown as StatementExport;
    await assert.rejects(w.statement(statement), (e: Error) => e instanceof KernelError && /^record_observation: VR422 m-2 is malformed$/.test(e.message));
    assert.deepEqual([groups, asked, open.size], [[3], [PAYMENT], 0]);
  });

  test('a message that comes again is not asked about if the kernel has acted on it', async () => {
    const { w, asked, known } = worker();
    known.set('m-1', 'DONE');
    assert.deepEqual([await w.take([PAID]), asked], [[{ observation_id: 'm-1', assertion: 'EXECUTED', outcome: 'ACTED' }], []]);
  });

  test('evidence about another account is not recorded, nor is anything that came with it', async () => {
    const { w, open, groups } = worker();
    const foreign = [PAID, { ...PAID, message_id: 'm-2', account_ref: 'another' }];
    await assert.rejects(w.take(foreign), /another account/);
    await assert.rejects(w.statement({ account_ref: 'account', lines: [], observations: foreign } as unknown as StatementExport), /another account/);
    assert.deepEqual([open.size, groups], [0, []]);
  });

  test('an answer of the processor that the kernel does not take holds up no question behind it', async () => {
    const { ask, asked } = asking(['m-1', 'malformed', 'm-3'], 10);
    const { taken, unanswered } = await ask();
    assert.deepEqual([asked, taken.map((t) => t.observation_id)], [['m-1', 'malformed', 'm-3'], ['m-1', 'm-3']]);
    assert.deepEqual(unanswered, [{ provider_execution_id: 'malformed', why: 'record_observation: VR422 no' }]);
  });

  test('each question goes to the processor under the name that it knows, and each kind goes on behind its own last one', async () => {
    const asked: string[] = [];
    const rounds: Record<string, unknown>[] = [];
    const about = ['RESULT', 'FEE', 'RELEASE', 'REQUEST'];
    const questions = about.map((kind) => ({ about: kind, subject_id: `${kind} subject`, provider_execution_id: kind === 'RELEASE' ? null : `${kind} name`,
                                             movement_ref: kind === 'RELEASE' ? `${kind} name` : null, not_found_through: null }));
    const recon = { call: async (_: string, args: Record<string, unknown>) => { rounds.push(args); return { questions, more: about }; } };
    const answers = (method: string) => async (name: string) => { asked.push(`${method} ${name}`); return { found: false, raw_hash: 'no' }; };
    const adapter = { query: answers('query'), queryCollection: answers('queryCollection'), queryRequest: answers('queryRequest') };
    const w = new EvidenceWorker({} as Kernel, recon as unknown as Kernel, { perimeter_id: 'p', account_ref: 'account' }, { questions: 1 });
    for (let i = 0; i < 2; i++) await w.ask(adapter as unknown as Adapter);
    assert.deepEqual(asked.slice(0, 4), ['query RESULT name', 'query FEE name', 'queryCollection RELEASE name', 'queryRequest REQUEST name']);
    const behind = (x: (kind: string) => string | null) => ({
      p_perimeter_id: 'p', p_result_after: x('RESULT'), p_fee_after: x('FEE'), p_release_after: x('RELEASE'), p_request_after: x('REQUEST'), p_limit: 1 });
    assert.deepEqual(rounds, [behind(() => null), behind((kind) => `${kind} subject`)]);
  });

  test('that the processor does not know a payment goes to the kernel if it asked for that, and whether the payment ends is what the kernel says', async () => {
    const asked: unknown[][] = [];
    const early = new KernelError('record_not_found', 'VR412', 'too early');
    const doubt = new OutcomeUnknownError('recognize_not_received');
    const through = (integration: string | null) => (name: string) =>
      ({ about: 'RESULT', subject_id: name, provider_execution_id: name, movement_ref: null, not_found_through: integration });
    const questions = [...['lost', 'on its way', 'early', 'in doubt'].map(through('p/v1/t')), through('p/v2/t')('of another'), through(null)('not asked for'),
      { about: 'FEE', subject_id: 'fee', provider_execution_id: 'fee', movement_ref: null, not_found_through: null }];
    const recon = {
      call: async (command: string, args: unknown[]) => {
        if (command === 'open_questions') return { questions, more: [], as_of: 'before' };
        asked.push([command, ...args]);
        if (args[0] === 'i in doubt') throw doubt;
      },
    };
    const evidence = {
      call: async (command: string, args: unknown[]) => {
        asked.push([command, ...args]);
        if (args[1] === 'early') throw early;
        return { instruction_id: `i ${args[1]}`, may_arrive: args[1] === 'on its way' };
      },
    };
    const adapter = { integration: 'p/v1/t', query: async (id: string) => ({ found: false, raw_hash: `hash of ${id}` }) } as unknown as Adapter;
    const w = new EvidenceWorker(evidence as unknown as Kernel, recon as unknown as Kernel, { perimeter_id: 'p', account_ref: 'account' });
    const { taken, unanswered, not_found } = await w.ask(adapter);
    const recorded = (name: string) => ['record_not_found', 'p', name, 'p/v1/t', 'before', `hash of ${name}`];
    assert.deepEqual(asked, [recorded('lost'), ['recognize_not_received', 'i lost'], recorded('on its way'), recorded('early'), recorded('in doubt'),
      ['recognize_not_received', 'i in doubt']]);
    assert.deepEqual([taken, unanswered], [[], []]);
    assert.deepEqual(not_found, [{ provider_execution_id: 'lost', outcome: 'ENDED' },
      { provider_execution_id: 'on its way', outcome: 'WAITS', why: 'a request of it may still arrive' },
      { provider_execution_id: 'early', outcome: 'WAITS', why: early.message }, { provider_execution_id: 'in doubt', outcome: 'WAITS', why: doubt.message }]);

    const wrong = { call: async () => { throw new TypeError('no'); } } as unknown as Kernel;
    const again = new EvidenceWorker(wrong, recon as unknown as Kernel, { perimeter_id: 'p', account_ref: 'account' });
    await assert.rejects(again.ask(adapter), TypeError, 'a mistake of the program is no answer of the kernel');
  });

  test('after a round that failed it begins with the oldest again: a restored database may not know the payment that it goes on behind', async () => {
    const payments = ['m-1', 'm-2', 'm-3'];
    const { ask, asked } = asking(payments, 1);
    await ask();
    await ask();
    payments.splice(1, 1); // the database was restored from before the second payment
    await assert.rejects(ask(), (e: Error) => e instanceof KernelError && e.code === 'VR403');
    await ask();
    assert.deepEqual(asked, ['m-1', 'm-2', 'm-1']);
  });

  test('a mistake of the program is neither', async () => {
    await assert.rejects(worker(new TypeError('no')).w.take([PAID]), TypeError);
  });
});
