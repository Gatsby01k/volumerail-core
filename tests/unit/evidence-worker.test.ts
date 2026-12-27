// The evidence worker without a database: what it makes of a refusal of the kernel, of a command that failed and of no answer.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Observation, StatementExport } from '../../modules/execution/adapter.ts';
import { EvidenceWorker } from '../../modules/execution/evidence.ts';
import { KernelError, OutcomeUnknownError, type Kernel } from '../../modules/finance/kernel.ts';

const PAID = { source: 'CALLBACK', message_id: 'm-1', assertion: 'EXECUTED', account_ref: 'account', authenticity: 'VERIFIED' } as Observation;
const COMPARED = { state: 'MATCHED', gaps: [], breaks: 0, waiting: 0 };

/** A worker whose recognitions end like this, one after another, and then with an answer; and what the kernel was asked. */
function worker(...ends: Error[]): { w: EvidenceWorker; asked: string[] } {
  const asked: string[] = [];
  const evidence = { call: async (command: string) => (command === 'record_statement' ? { statement_id: 's-1' } : { observation_id: 'o-1' }) };
  const recon = {
    call: async (command: string, args: unknown[]) => {
      asked.push(`${command} ${String(args[0])}`);
      if (command === 'compare_statement') return COMPARED;
      const end = ends.shift();
      if (end) throw end;
      return { outcome: 'RECOGNIZED' };
    },
  };
  return { w: new EvidenceWorker(evidence as unknown as Kernel, recon as unknown as Kernel, { perimeter_id: 'p', account_ref: 'account' }), asked };
}
const PAYMENT = 'recognize_execution o-1';
/** The server ended the session, had no room, gave up five times or could not be reached; or nobody knows what became of the command. */
const FAILURES = [...['57P01', '53100', '40001', 'CONN'].map((code) => new KernelError('recognize_execution', code, 'no')),
  new OutcomeUnknownError('recognize_execution')];

describe('evidence worker', () => {
  test('a command that failed, or got no answer, refuses nothing: the evidence waits and is asked for again', async () => {
    for (const err of FAILURES) {
      const { w, asked } = worker(err);
      assert.deepEqual(await w.take([PAID]), [{ observation_id: 'o-1', assertion: 'EXECUTED', outcome: 'WAITS', failed: err.message }]);
      assert.deepEqual((await w.retry()).map((t) => t.outcome), ['ACTED'], err.message);
      assert.deepEqual([asked, w.waiting.size], [[PAYMENT, PAYMENT], 0]);
    }
  });

  test('what the kernel refuses is refused and not asked for again; what it does not allow yet waits', async () => {
    for (const [code, outcome] of [['VR409', 'REFUSED'], ['VR422', 'REFUSED'], ['VR412', 'WAITS'], ['VR423', 'WAITS']] as const) {
      const { w } = worker(new KernelError('recognize_execution', code, 'no'));
      const [t] = await w.take([PAID]);
      assert.deepEqual([t!.outcome, t!.refused!.code, t!.failed, w.waiting.size], [outcome, code, undefined, outcome === 'WAITS' ? 1 : 0]);
    }
  });

  test('a statement is not compared while a command for one of its lines fails; the same statement again is', async () => {
    const statement = { account_ref: 'account', lines: [], observations: [{ ...PAID, source: 'STATEMENT' }] } as unknown as StatementExport;
    for (const err of FAILURES) {
      const { w, asked } = worker(err, err);
      await assert.rejects(w.statement(statement), (e: Error) => e.message === `the statement is not compared yet: ${err.message}`);
      assert.deepEqual(asked, [PAYMENT, PAYMENT], 'it was asked for again before that');
      assert.equal((await w.statement(statement)).compared.state, 'MATCHED');
      assert.deepEqual(asked.slice(2), [PAYMENT, 'compare_statement s-1']);
    }
  });

  test('a mistake of the program is neither', async () => {
    await assert.rejects(worker(new TypeError('no')).w.take([PAID]), TypeError);
  });
});
