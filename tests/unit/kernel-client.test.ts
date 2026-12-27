// The kernel client without a database: one message for a command, and what it makes of an answer and of none.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import pg from 'pg';
import { Kernel, KernelError, OutcomeUnknownError, SESSIONS } from '../../modules/finance/kernel.ts';

/** A client whose only session ends every message like this, with what it was asked and how it was given back. */
function ending(err: Error): { k: Kernel; asked: string[]; back: unknown[] } {
  const k = new Kernel({ user: 'nobody' });
  const asked: string[] = [];
  const back: unknown[] = [];
  const session = {
    on: () => session,
    removeListener: () => session,
    release: (broken?: unknown) => { back.push(broken); },
    query: async (text: string) => { asked.push(text); throw err; },
  };
  k.pool.connect = (async () => session) as unknown as typeof k.pool.connect;
  return { k, asked, back };
}
const said = (code: string, severity: string): Error => Object.assign(new pg.DatabaseError('no', 2, 'error'), { code, severity });
const STATUS = ['SELECT vr_api.payment_status($1) AS result'];

describe('kernel client', () => {
  test('an error of the network is no answer, whatever its code looks like', async () => {
    for (const code of ['EPIPE', 'ECONNRESET', undefined]) {
      const err = Object.assign(new Error('gone'), code ? { code } : {});
      const { k, asked, back } = ending(err);
      await assert.rejects(k.call('payment_status', ['x']), OutcomeUnknownError, code);
      assert.deepEqual([asked, back], [STATUS, [err]], 'one message, and the session is not used again');
    }
  });

  test('a refusal of the server is an answer, and the session goes on', async () => {
    const { k, asked, back } = ending(said('VR402', 'ERROR'));
    await assert.rejects(k.call('payment_status', ['x']), (e: unknown) => e instanceof KernelError && e.code === 'VR402');
    assert.deepEqual([asked, back], [STATUS, [undefined]]);
  });

  test('a session that ends with its command is not used again', async () => {
    const err = said('57P01', 'FATAL');
    const { k, asked, back } = ending(err);
    await assert.rejects(k.call('payment_status', ['x']), (e: unknown) => e instanceof KernelError && e.code === '57P01');
    assert.deepEqual([asked, back], [STATUS, [err]]);
  });

  test('a server that breaks down may have committed: its last words are no answer', async () => {
    const err = said('58030', 'PANIC');
    const { k, asked, back } = ending(err);
    await assert.rejects(k.call('payment_status', ['x']), OutcomeUnknownError);
    assert.deepEqual([asked, back], [STATUS, [err]]);
  });

  test('a command that found no session was not sent, so it was not committed', async () => {
    for (const [err, code] of [[Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }), 'CONN'], [said('53300', 'FATAL'), '53300']] as const) {
      const k = new Kernel({ user: 'nobody' });
      k.pool.connect = (async () => { throw err; }) as unknown as typeof k.pool.connect;
      await assert.rejects(k.call('payment_status', ['x']), (e: unknown) => e instanceof KernelError && e.code === code && e.cause === err);
    }
  });

  test('a client opens few sessions, unless its configuration says otherwise', () => {
    const clients = [new Kernel({ user: 'nobody' }), new Kernel({ user: 'nobody', max: 7 })];
    assert.deepEqual(clients.map((k) => k.pool.options.max), [SESSIONS, 7]);
    assert.ok(SESSIONS >= 2 && SESSIONS <= 3, 'one that writes and one beside it');
  });
});
