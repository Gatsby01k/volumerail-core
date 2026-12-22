// The report of the unsafe variants: a retained counterexample reads the same whenever and wherever it was produced.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { normalise } from '../../scripts/unsafe-variants.ts';

describe('the text of a counterexample', () => {
  test('a time is replaced, whole or cut short anywhere by the end of the message', () => {
    const shown = (time: string) => `expected VR423, but the command succeeded: {"version":1,"valid_from":"${time}`;
    const at = '2026-12-21T23:59:58.123456Z';
    assert.equal(normalise(`${shown(at)}"}`), `${shown('<time>')}"}`);
    for (let n = '2026-'.length; n <= at.length; n++) {
      assert.equal(normalise(shown(at.slice(0, n))), shown('<time>'), `cut after ${at.slice(0, n)}`);
      assert.equal(normalise(`${shown(at.slice(0, n))}\nnext line`), `${shown('<time>')}\nnext line`);
    }
    // What is no time stays as it is.
    assert.equal(normalise('{"amount":"1200","state":"PAID"}'), '{"amount":"1200","state":"PAID"}');
  });
});
