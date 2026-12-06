// Durability: COMMIT failures (lost before or after the server commits), outbox atomicity,
// serialization retries with the same identity, and terminated backends.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { Kernel, KernelError, OutcomeUnknownError } from '../../modules/finance/kernel.ts';
import { CommitLossProxy, isCommitMessage } from './commit-loss-proxy.ts';
import {
  admin, assertBookIntegrity, beneficiary, conn, createLogin, journals, kernelFor, merchantWorld, nonZero, SERVICE_SCOPES,
  outboxTypes, payout, prefund, provisioner, rejectsWith, scalar, sleep, uid, type Login, type MerchantWorld,
} from './harness.ts';

const proxy = new CommitLossProxy({ host: conn.host, port: conn.port });
before(async () => { await proxy.start(); });
after(async () => { await proxy.stop(); });

async function apiLogin(w: MerchantWorld): Promise<Login> {
  const prov = await provisioner();
  const l = await createLogin('api');
  await prov.call('prov_bind_login', [l.name, w.tenant, 'api', null, SERVICE_SCOPES]);
  return l;
}

const acceptArgs = (w: MerchantWorld, ben: string, key: string, ref: string, amount = '500') =>
  [key, ref, w.book, amount, '5', ben, 900];

describe('durability', () => {
  test('the proxy recognises exactly the COMMIT message', () => {
    const msg = (text: string) => {
      const body = Buffer.from(`${text}\0`, 'latin1');
      const head = Buffer.alloc(5);
      head.write('Q', 0, 'latin1');
      head.writeInt32BE(body.length + 4, 1);
      return Buffer.concat([head, body]);
    };
    assert.equal(isCommitMessage(msg('COMMIT')), true);
    assert.equal(isCommitMessage(msg('BEGIN ISOLATION LEVEL READ COMMITTED')), false);
    assert.equal(isCommitMessage(msg('SELECT 1')), false);
  });

  test('COMMIT lost after the server committed: outcome unknown, the same command replays the result', async () => {
    const w = await merchantWorld();
    await prefund(w, '2000');
    const ben = await beneficiary(w);
    const login = await apiLogin(w);
    const viaProxy = kernelFor(login, { maxAttempts: 1 }, 2, proxy.port);
    const key = `idem-${uid()}`;
    const ref = `ref-${uid()}`;
    proxy.arm('drop-after-commit');
    await assert.rejects(viaProxy.call('accept_payout', acceptArgs(w, ben, key, ref)), OutcomeUnknownError);
    assert.equal(proxy.triggered, 1);
    const direct = kernelFor(login);
    const retry = await direct.call<{ order_id: string; replayed: boolean }>('accept_payout', acceptArgs(w, ben, key, ref));
    assert.equal(retry.replayed, true, 'the first attempt had committed');
    assert.equal((await journals(w.book, 'J05')).length, 1);
    assert.deepEqual(await outboxTypes(w.tenant, retry.order_id), ['order.reserved']);
    await assertBookIntegrity(w.book);
  });

  test('COMMIT lost before reaching the server: nothing committed, the same command applies once', async () => {
    const w = await merchantWorld();
    await prefund(w, '2000');
    const ben = await beneficiary(w);
    const login = await apiLogin(w);
    const viaProxy = kernelFor(login, { maxAttempts: 1 }, 2, proxy.port);
    const key = `idem-${uid()}`;
    const ref = `ref-${uid()}`;
    proxy.arm('drop-before-commit');
    await assert.rejects(viaProxy.call('accept_payout', acceptArgs(w, ben, key, ref)), OutcomeUnknownError);
    assert.equal((await journals(w.book, 'J05')).length, 0, 'the server never received COMMIT');
    const retry = await kernelFor(login).call<{ replayed: boolean }>('accept_payout', acceptArgs(w, ben, key, ref));
    assert.equal(retry.replayed, false);
    assert.equal((await journals(w.book, 'J05')).length, 1);
    await assertBookIntegrity(w.book);
  });

  test('outbox rows commit or roll back together with the fact they report', async () => {
    const w = await merchantWorld();
    await prefund(w, '2000');
    const ben = await beneficiary(w);
    const login = await apiLogin(w);
    const crashing = kernelFor(login, {
      beforeCommit: async () => { throw new Error('process crashed before COMMIT'); },
    });
    const key = `idem-${uid()}`;
    const ref = `ref-${uid()}`;
    const outboxBefore = await scalar<number>('SELECT count(*)::int FROM vr.outbox WHERE tenant_id = $1', [w.tenant]);
    await assert.rejects(crashing.call('accept_payout', acceptArgs(w, ben, key, ref)), /crashed before COMMIT/);
    assert.equal(await scalar<number>('SELECT count(*)::int FROM vr.outbox WHERE tenant_id = $1', [w.tenant]), outboxBefore);
    assert.equal(await scalar<number>('SELECT count(*)::int FROM vr.payment_order WHERE tenant_id = $1', [w.tenant]), 0);
    assert.equal(await scalar<number>('SELECT count(*)::int FROM vr.idempotency WHERE tenant_id = $1', [w.tenant]), 0);

    const ok = await kernelFor(login).call<{ order_id: string }>('accept_payout', acceptArgs(w, ben, key, ref));
    assert.deepEqual(await outboxTypes(w.tenant, ok.order_id), ['order.reserved']);
    await rejectsWith(w.api.call('accept_payout', acceptArgs(w, ben, `idem-${uid()}`, `ref-${uid()}`, '999999')), 'VR402');
    assert.equal(await scalar<number>('SELECT count(*)::int FROM vr.payment_order WHERE tenant_id = $1', [w.tenant]), 1,
      'a refused command leaves no partial rows');
    assert.equal(await scalar<number>('SELECT count(*)::int FROM vr.outbox WHERE tenant_id = $1', [w.tenant]), outboxBefore + 1);
  });

  test('a serialization failure is retried with the same identity and applies once', async () => {
    const w = await merchantWorld();
    await prefund(w, '5000');
    const ben = await beneficiary(w);
    const login = await apiLogin(w);
    let attempts = 0;
    const rr: Kernel = kernelFor(login, {
      isolation: 'REPEATABLE READ',
      beforeCommand: async (client, _command, attempt) => {
        attempts = attempt;
        await client.query('SELECT 1 FROM vr.tenant'); // take the snapshot now
        if (attempt === 1) {
          // Another transaction changes the same balances after our snapshot.
          await payout(w, { amount: '100', beneficiary: ben });
        }
      },
    });
    const key = `idem-${uid()}`;
    const r = await rr.call<{ replayed: boolean }>('accept_payout', acceptArgs(w, ben, key, `ref-${uid()}`));
    assert.equal(r.replayed, false);
    assert.equal(attempts, 2, 'the first attempt failed with 40001 and was retried');
    assert.equal((await journals(w.book, 'J05')).length, 2);
    assert.deepEqual(await nonZero(w.book), { P100: 4395n, P120: 605n, M200: 4395n, M220: 605n });

    const noRetry = kernelFor(login, {
      isolation: 'REPEATABLE READ', maxAttempts: 1,
      beforeCommand: async (client) => {
        await client.query('SELECT 1 FROM vr.tenant');
        await payout(w, { amount: '100', beneficiary: ben });
      },
    });
    const err = await rejectsWith(noRetry.call('accept_payout', acceptArgs(w, ben, `idem-${uid()}`, `ref-${uid()}`)), '40001');
    assert.ok(err instanceof KernelError);
    await assertBookIntegrity(w.book);
  });

  test('a backend terminated mid-command commits nothing; the retry applies once', async () => {
    const w = await merchantWorld();
    await prefund(w, '2000');
    const ben = await beneficiary(w);
    const login = await apiLogin(w);
    const blocker = await admin.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM vr.book WHERE book_id = $1 FOR UPDATE', [w.book]);
      const key = `idem-${uid()}`;
      const ref = `ref-${uid()}`;
      const k = kernelFor(login, { maxAttempts: 1 });
      const pending = k.call('accept_payout', acceptArgs(w, ben, key, ref));
      let pid: number | undefined;
      for (let i = 0; i < 100 && !pid; i++) {
        await sleep(20);
        pid = await scalar<number | undefined>(
          `SELECT pid FROM pg_stat_activity WHERE usename = $1 AND wait_event_type = 'Lock'`, [login.name]);
      }
      assert.ok(pid, 'the command is waiting for the book lock');
      await admin.query('SELECT pg_terminate_backend($1)', [pid]);
      await rejectsWith(pending, '57P01');
      await blocker.query('ROLLBACK');
      assert.equal((await journals(w.book, 'J05')).length, 0);
      const retry = await kernelFor(login).call<{ replayed: boolean }>('accept_payout', acceptArgs(w, ben, key, ref));
      assert.equal(retry.replayed, false);
      assert.equal((await journals(w.book, 'J05')).length, 1);
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
    }
    await assertBookIntegrity(w.book);
  });
});
