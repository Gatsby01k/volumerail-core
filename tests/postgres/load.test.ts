// A few seconds of everything at once (tests/load/load.ts), with far less than the declared load: every program beside the others,
// a processor that also rejects, delays and loses answers, and books that agree afterwards. No clock judges it here: that is what
// `npm run load` is for.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from '../load/load.ts';

test('merchants pay while results, fees, statements, notifications and timers come in: nothing is lost, doubled or left open', async (t) => {
  const o = await load({ rate: 20, burst: 2, seconds: 3, burstSeconds: 1, books: 2, hours: 3, neighbours: 3, statementEvery: 1, commit: 1, sessions: 2 });
  t.diagnostic(`${o.payouts} payouts, ${o.commands} commands, ${o.statements} statements in ${(o.took / 1000).toFixed(1)} s`);
  assert.equal(o.payouts, 80);
  assert.equal(o.history, 75);
  for (const c of ['accept_payout', 'commit_dispatch', 'record_dispatch_outcome', 'record_observation', 'record_observations',
    'recognize_observation of EXECUTED', 'recognize_observation of NO_EXECUTION', 'recognize_observation of FEE', 'open_observations',
    'record_statement', 'compare_statement', 'claim_notifications', 'payment_status', 'payout_headroom', 'merchant_position', 'merchant_work',
    'merchant_fees', 'merchant_payments', 'payment_figures', 'work_queue', 'announce_late_work']) {
    assert.ok(o.times.has(c), `${c} never ran`);
  }
});
