// The probes against the fake processor: one that keeps every guarantee passes them all, and each broken
// guarantee is found.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { answers, certify, fakeSandbox } from './certification.ts';
import type { Guarantee } from './fake-processor.ts';

const CONTRACT = JSON.parse(readFileSync(new URL('../../contracts/integration.json', import.meta.url), 'utf8')) as
  { guarantees: Record<string, unknown> };
const ALL = Object.keys(CONTRACT.guarantees) as Guarantee[];

describe('certification', () => {
  for (const setsAside of [false, true]) {
    const takes = setsAside ? 'and takes the money when the request arrives ' : '';
    test(`a processor that keeps every guarantee of the contract ${takes}passes every probe`, async () => {
      const findings = await certify(() => fakeSandbox([], setsAside));
      assert.deepEqual(findings, ALL.map((guarantee) => ({ guarantee, result: 'HELD', against: [] })));
    });

    for (const broken of ALL) {
      test(`a processor that breaks ${broken} ${takes}is found out, and in nothing else`, async () => {
        const findings = await certify(() => fakeSandbox([broken], setsAside));
        assert.deepEqual(findings.filter((f) => f.result !== 'HELD').map((f) => [f.guarantee, f.result]), [[broken, 'REFUTED']],
          JSON.stringify(findings));
      });
    }
  }

  test('an answer is YES only for what was tried, held and is documented', async () => {
    const findings = await certify(() => {
      const { cancel: _, ...s } = fakeSandbox(['FEE_IS_BOUNDED']);
      return s;
    });
    assert.deepEqual(answers(findings, ALL.filter((g) => g !== 'LOOKUP_IS_CONSISTENT')), {
      ...Object.fromEntries(ALL.map((g) => [g, 'YES'])),
      FEE_IS_BOUNDED: 'NO', CANCELLATION_IS_FINAL: 'UNKNOWN', LOOKUP_IS_CONSISTENT: 'UNKNOWN',
    });
  });
});
