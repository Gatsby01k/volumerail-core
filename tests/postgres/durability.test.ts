// Durability: a command or its answer is lost, a client that has stopped, a refusal at COMMIT, outbox atomicity,
// serialization retries with the same identity, and terminated backends.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { Kernel, KernelError, OutcomeUnknownError } from '../../modules/finance/kernel.ts';
import { CommitLossProxy, isCommand } from './commit-loss-proxy.ts';
import {
  admin, adminFor, assertBookIntegrity, beneficiary, bound, conn, copyDatabase, createLogin, journals, kernelFor, merchantWorld, nonZero,
  outboxTypes, payout, prefund, provisioner, rejectsWith, scalar, SERVICE_SCOPES, sleep, stopsAtCommit, uid, type Login,
  type MerchantWorld,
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
  test('the proxy recognises exactly a command of the kernel', () => {
    const msg = (type: 'P' | 'Q', text: string) => {
      const body = Buffer.from(type === 'P' ? `\0${text}\0\0\0` : `${text}\0`, 'latin1');
      const head = Buffer.alloc(5);
      head.write(type, 0, 'latin1');
      head.writeInt32BE(body.length + 4, 1);
      return Buffer.concat([head, body]);
    };
    assert.equal(isCommand(msg('P', 'SELECT vr_api.cancel_order($1) AS result')), true);
    assert.equal(isCommand(msg('Q', 'SELECT vr_api.check_overdue_work() AS result')), true);
    for (const text of ['BEGIN', 'COMMIT', 'SELECT 1', `SELECT 'SELECT vr_api.'`]) {
      for (const type of ['P', 'Q'] as const) assert.equal(isCommand(msg(type, text)), false, `${type} ${text}`);
    }
  });

  test('a command whose answer was lost after the commit: outcome unknown, and the same command replays the result', async () => {
    const w = await merchantWorld();
    await prefund(w, '2000');
    const ben = await beneficiary(w);
    const login = await apiLogin(w);
    const viaProxy = kernelFor(login, { maxAttempts: 1 }, 2, proxy.port);
    const key = `idem-${uid()}`;
    const ref = `ref-${uid()}`;
    proxy.arm('lose-answer');
    await assert.rejects(viaProxy.call('accept_payout', acceptArgs(w, ben, key, ref)), OutcomeUnknownError);
    assert.equal(proxy.triggered, 1);
    const direct = kernelFor(login);
    const retry = await direct.call<{ order_id: string; replayed: boolean }>('accept_payout', acceptArgs(w, ben, key, ref));
    assert.equal(retry.replayed, true, 'the first attempt had committed');
    assert.equal((await journals(w.book, 'J05')).length, 1);
    assert.deepEqual(await outboxTypes(w.tenant, retry.order_id), ['order.reserved']);
    await assertBookIntegrity(w.book);
  });

  test('a command lost before it reached the server: outcome unknown, nothing is committed, and the same command applies once', async () => {
    const w = await merchantWorld();
    await prefund(w, '2000');
    const ben = await beneficiary(w);
    const login = await apiLogin(w);
    const viaProxy = kernelFor(login, { maxAttempts: 1 }, 2, proxy.port);
    const key = `idem-${uid()}`;
    const ref = `ref-${uid()}`;
    proxy.arm('lose-command');
    await assert.rejects(viaProxy.call('accept_payout', acceptArgs(w, ben, key, ref)), OutcomeUnknownError);
    assert.equal((await journals(w.book, 'J05')).length, 0, 'the server never received it');
    const retry = await kernelFor(login).call<{ replayed: boolean }>('accept_payout', acceptArgs(w, ben, key, ref));
    assert.equal(retry.replayed, false);
    assert.equal((await journals(w.book, 'J05')).length, 1);
    await assertBookIntegrity(w.book);
  });

  test('a client that has stopped holds nobody up: what it asked for is done, and others go on with its book', async () => {
    const w = await merchantWorld();
    await prefund(w, '2000');
    const ben = await beneficiary(w);
    const stopped = kernelFor(await apiLogin(w), { maxAttempts: 1 }, 1, proxy.port);
    const others = await bound('api', w.tenant, null,
      { maxAttempts: 1, beforeCommand: async (c) => { await c.query(`SET LOCAL lock_timeout = '500ms'`); } });
    const answered = proxy.keep();
    const first = stopped.call<{ replayed: boolean }>('accept_payout', acceptArgs(w, ben, `idem-${uid()}`, `ref-${uid()}`));
    try {
      await answered;
      await payout({ ...w, api: others }, { amount: '300', beneficiary: ben });
      assert.equal((await journals(w.book, 'J05')).length, 2, 'the first payout is committed, and its client has not heard of it');
    } finally {
      proxy.deliver();
      await first.catch(() => undefined);
    }
    assert.equal((await first).replayed, false);
    await assertBookIntegrity(w.book);
  });

  test('what is refused at the commit is refused, although the command had its result', async () => {
    const database = await copyDatabase('vr_commit');
    const db = adminFor(database);
    await db.query(`CREATE FUNCTION vr.refuse() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'not at the end' USING ERRCODE = 'VR409'; END $$`);
    await db.query(`CREATE CONSTRAINT TRIGGER at_the_end AFTER INSERT ON vr.payment_order DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION vr.refuse()`);
    const w = await merchantWorld({ database });
    await prefund(w, '2000');
    await rejectsWith(payout(w, { amount: '100' }), 'VR409', /not at the end/);
    assert.equal(await scalar<number>('SELECT count(*)::int FROM vr.payment_order WHERE tenant_id = $1', [w.tenant], db), 0);
    await payout(w, { amount: '100' }).catch(() => undefined);
    assert.equal(w.api.pool.totalCount, 1, 'a refusal does not cost the session');
  });

  test('a value that cannot be written is a mistake of the program: the command does not run, and the next one does', async () => {
    const w = await merchantWorld();
    await prefund(w, '2000');
    const ben = await beneficiary(w);
    const k = kernelFor(await apiLogin(w), {}, 1);
    const wrong: unknown[] = [...acceptArgs(w, ben, `idem-${uid()}`, `ref-${uid()}`)];
    wrong[3] = { amount: 1700n };
    await assert.rejects(k.call('accept_payout', wrong), TypeError);
    assert.equal((await journals(w.book, 'J05')).length, 0);
    await k.call('accept_payout', acceptArgs(w, ben, `idem-${uid()}`, `ref-${uid()}`));
    assert.equal((await journals(w.book, 'J05')).length, 1);
  });

  test('a command runs READ COMMITTED, whatever level is set for its login', async () => {
    const w = await merchantWorld();
    await prefund(w, '2000');
    const ben = await beneficiary(w);
    const login = await apiLogin(w);
    await admin.query(`ALTER ROLE ${login.name} SET default_transaction_isolation = 'serializable'`);
    const slow = await stopsAtCommit('api', w.tenant);
    const first = payout({ ...w, api: slow.k }, { amount: '100', beneficiary: ben });
    await slow.atCommit;
    // It waits for the book, and then sees what the first one has changed. A snapshot from before that would be refused with 40001.
    const second = payout({ ...w, api: kernelFor(login, { maxAttempts: 1 }) }, { amount: '200', beneficiary: ben });
    while (await scalar<number>(`SELECT count(*)::int FROM pg_stat_activity WHERE usename = $1 AND wait_event_type = 'Lock'`,
      [login.name]) === 0) await sleep(10);
    slow.release();
    await first;
    await second;
    assert.deepEqual(await nonZero(w.book), { P100: 1700n, P120: 300n, M200: 1700n, M220: 300n });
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
      pending.catch(() => undefined); // its error can be here before the answer to the one who ended it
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
