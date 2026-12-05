// Redacted logs and evidence, on the database side: passwords never reach the server in
// cleartext, the server logs no statement parameters, and a canary sent into the server log by
// `npm run verify` must come out redacted (verify checks the retained log).

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import pg from 'pg';
import { admin, conn, createLogin, scalar } from './harness.ts';

describe('redaction', () => {
  test('logins are created from SCRAM verifiers: the server stores the verifier and never receives the password', async () => {
    const login = await createLogin('api');
    assert.equal(await scalar('SELECT rolpassword FROM pg_authid WHERE rolname = $1', [login.name]), login.verifier);
    assert.ok(!login.verifier.includes(login.password));
    const client = new pg.Client({ ...conn, user: login.name, password: login.password });
    await client.connect();
    try {
      assert.equal((await client.query<{ u: string }>('SELECT session_user AS u')).rows[0]!.u, login.name);
    } finally {
      await client.end();
    }
  });

  test('the server logs neither statement text nor bind parameters, in UTC', async () => {
    const r = await admin.query<{ name: string; setting: string }>(`
      SELECT name, setting FROM pg_settings
       WHERE name IN ('log_statement', 'log_parameter_max_length', 'log_parameter_max_length_on_error', 'log_timezone')`);
    assert.deepEqual(Object.fromEntries(r.rows.map((s) => [s.name, s.setting])), {
      log_statement: 'none', log_parameter_max_length: '0', log_parameter_max_length_on_error: '0', log_timezone: 'UTC',
    });
  });

  const canary = process.env.VR_REDACTION_CANARY;
  test(`the redaction canary reaches the server log and this report: ${canary ?? 'not set'}`,
    { skip: canary ? false : 'planted by npm run verify' }, async () => {
      // The rejected value is quoted in the error message, and the server logs the error.
      await assert.rejects(admin.query('SELECT $1::integer', [canary]), (err: { code?: string }) => err.code === '22P02');
    });
});
