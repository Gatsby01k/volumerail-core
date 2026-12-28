// The evidence worker without a database: what it makes of the kernel's answers, of a command that failed and of no answer.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Observation, StatementExport } from '../../modules/execution/adapter.ts';
import { EvidenceWorker } from '../../modules/execution/evidence.ts';
import { KernelError, OutcomeUnknownError, type Kernel } from '../../modules/finance/kernel.ts';

const PAID = { source: 'CALLBACK', message_id: 'm-1', assertion: 'EXECUTED', account_ref: 'account', authenticity: 'VERIFIED' } as Observation;
const COMPARED = { state: 'MATCHED', gaps: [], breaks: 0, waiting: 0 };
const ACTED = { outcome: 'ACTED', result: { outcome: 'EXECUTED' } };

/**
 * A worker whose recognitions end like this, one after another, and then with an answer; and what the kernel was asked. What was
 * recorded is open until an answer says that it was acted on, was refused or is closed.
 */
function worker(...ends: (Error | object)[]): { w: EvidenceWorker; asked: string[]; open: Set<string> } {
  const asked: string[] = [];
  const open = new Set<string>();
  const evidence = {
    call: async (command: string, args: { p_message_id: string }) => {
      if (command === 'record_statement') return { statement_id: 's-1' };
      open.add(args.p_message_id);
      return { observation_id: args.p_message_id };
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
  return { w: new EvidenceWorker(evidence as unknown as Kernel, recon as unknown as Kernel, { perimeter_id: 'p', account_ref: 'account' }), asked, open };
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

  test('a mistake of the program is neither', async () => {
    await assert.rejects(worker(new TypeError('no')).w.take([PAID]), TypeError);
  });
});
