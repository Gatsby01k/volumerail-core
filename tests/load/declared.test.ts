// The declared synthetic load of the foundation: "Initial engineering load target is 20 commands/second sustained with a 5x
// short burst in a specified synthetic environment, not a capacity claim", and "internal command API p95 acknowledgement
// <=500 ms at the declared synthetic load". Read strictly here: what merchants ask for are 20 payouts a second, and all that
// follows from each comes on top.
//
//   npm run load                      the environment below, against the running server (npm run db:up)
//   VR_LOAD_RATE=20  VR_LOAD_BURST=5  VR_LOAD_SECONDS=60  VR_LOAD_BURSTSECONDS=10  VR_LOAD_BOOKS=5  … another one: each name of
//                                     an Environment (load.ts) in capitals
//
// It is no capacity claim, and it says nothing of a real processor, a network, or a disk that takes longer.

import assert from 'node:assert/strict';
import { cpus, totalmem } from 'node:os';
import { test } from 'node:test';
import { SESSIONS } from '../../modules/finance/kernel.ts';
import { scalar } from '../postgres/harness.ts';
import { at, load, type Environment } from './load.ts';

const DECLARED: Environment = {
  rate: 20, burst: 5, seconds: 60, burstSeconds: 10, books: 5, hours: 100, neighbours: 300, statementEvery: 10, commit: 5,
  sessions: SESSIONS,
};
const TARGET = 500; // ms, p95 of an acknowledgement
const TUNE = 50; // ms, p95 of the wait for a lock: "Profile locks, keep ordering and rerun concurrency properties"

const e = Object.fromEntries(Object.entries(DECLARED).map(([name, usual]) => {
  const n = Number(process.env[`VR_LOAD_${name.toUpperCase()}`] ?? usual);
  assert.ok(Number.isFinite(n) && n >= 0, `VR_LOAD_${name.toUpperCase()}`);
  return [name, n];
})) as unknown as Environment;
const ms = (n: number): string => n.toFixed(n < 10 ? 1 : 0).padStart(6);
const row = (what: string, t: number[], n = t.length): string =>
  `${what.padEnd(36)} ${String(n).padStart(6)} ${[0.5, 0.95, 0.99, 1].map((p) => ms(at(t, p))).join(' ')}`;

test('the declared synthetic load', { timeout: 15 * 60_000 }, async () => {
  const o = await load(e);
  const [commands, others] = [true, false].map((one) => [...o.times.keys()].filter((k) => k.includes(' ') !== one).sort());
  console.log([
    `${cpus()[0]!.model}, ${cpus().length} processors, ${Math.round(totalmem() / 2 ** 30)} GB; PostgreSQL ${await scalar<string>('SHOW server_version')} `
      + `and all programs on this computer, data in memory, ${e.commit} ms for a commit`,
    `${e.books} books with ${o.history} payouts and ${e.hours} statements behind each, ${e.neighbours} other merchants, ${o.size} MB; `
      + `${e.sessions} sessions at most for each login, ${o.sessions} in all`,
    `${o.payouts} payouts in ${e.seconds} s: ${e.rate} a second, and ${e.rate * e.burst} a second for ${e.burstSeconds} s; ${o.commands} commands, `
      + `${Math.round(o.commands / (o.took / 1000))} a second; ${o.statements} statements; all done ${(o.after / 1000).toFixed(1)} s after the last payout was accepted`,
    `${'milliseconds'.padEnd(36)} number    p50    p95    p99    max`,
    ...others!.map((k) => row(k, o.times.get(k)!)),
    row('a command waits for a lock', o.locks, o.waits),
    row('any command', commands!.flatMap((k) => o.times.get(k)!).sort((a, b) => a - b)),
    ...commands!.map((k) => row(`  ${k}`, o.times.get(k)!)),
    `at most ${o.doubt} minor units in doubt at one time`,
  ].join('\n'));
  for (const phase of ['at the usual rate', 'in the burst']) {
    assert.ok(at(o.times.get(`a payout is accepted, ${phase}`) ?? [], 0.95) <= TARGET, `the target: p95 of an acknowledgement within ${TARGET} ms, ${phase}`);
  }
  assert.ok(at(o.locks, 0.95) <= TUNE, `the trigger for tuning: p95 of the wait for a lock above ${TUNE} ms`);
});
