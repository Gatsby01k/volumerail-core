import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { marker, Redactor, redact, REPO_ROOT, strictFindings, type Kind } from '../../modules/redaction/redact.ts';

// Samples are assembled at run time, so this file holds no secret-shaped string of its own: the
// repository scan at the end would report it.
const j = (...parts: string[]): string => parts.join('');

const SECRETS: [Kind, string, string][] = [
  ['sql-password', j('CREATE ROLE x LOGIN PASSWORD ', "'correct-horse-battery'"),
    `CREATE ROLE x LOGIN PASSWORD '${marker('sql-password')}'`],
  ['scram-verifier', j("ALTER ROLE x PASSWORD 'SCRAM-SHA-256", '$4096:c2FsdHNhbHRzYWx0', '$', 'A'.repeat(43), '=:', 'B'.repeat(43), "='"),
    `ALTER ROLE x PASSWORD '${marker('scram-verifier')}'`],
  ['md5-password', j('rolpassword md', '5', 'a'.repeat(32)), `rolpassword ${marker('md5-password')}`],
  ['uri-password', j('postgres://vr_migrator', ':s3cr3t-value@127.0.0.1:55432/volumerail'),
    `postgres://vr_migrator:${marker('uri-password')}@127.0.0.1:55432/volumerail`],
  ['assigned-secret', j('{"superPass', 'word": "0123abcd0123abcd"}'), `{"superPassword": "${marker('assigned-secret')}"}`],
  ['assigned-secret', j('PGPASS', 'WORD=abcdefgh123 psql'), `PGPASSWORD=${marker('assigned-secret')} psql`],
  ['bearer-token', j('Authorization: Bear', 'er abcdefghijklmnop.qrs'), `Authorization: Bearer ${marker('bearer-token')}`],
  ['jwt', j('ey', 'J', 'a'.repeat(10), '.ey', 'J', 'b'.repeat(10), '.', 'c'.repeat(10)), marker('jwt')],
  ['api-key', j('key sk', '_live_', 'a'.repeat(24)), `key ${marker('api-key')}`],
  ['api-key', j('AKI', 'A', 'B'.repeat(16)), marker('api-key')],
  ['api-key', j('gh', 'p_', 'c'.repeat(36)), marker('api-key')],
  ['private-key', j('-----BEGIN RSA PRI', 'VATE KEY-----\nMIIBOgIBAAJBAK\n-----END RSA PRI', 'VATE KEY-----'), marker('private-key')],
];

const PERSONAL: [Kind, string, string][] = [
  ['email', j('contact jane.doe', '@', 'example.com today'), `contact ${marker('email')} today`],
  ['phone', '+233 24 123 4567 called', `${marker('phone')} called`],
  ['phone', 'msisdn=+233241234567', `msisdn=${marker('phone')}`],
  ['card-number', 'card 4111 1111 1111 1111 used', `card ${marker('card-number')} used`],
  ['iban', 'to GB82 WEST 1234 5698 7654 32 now', `to ${marker('iban')} now`],
  ['iban', 'to GB82WEST12345698765432', `to ${marker('iban')}`],
];

// Lines of real evidence: none of them may change.
const ORDINARY = [
  '7c741c18-484a-46b1-9f00-0123456789ab',
  'a3f2'.repeat(16),
  '{"amount":"1500","fee_cap":"20","asset_id":"FIAT:GHS","method":"MTN_MOMO_GH","authorization_epoch":2}',
  'm1: {P100:7580n, P120:20n, M200:8480n, M220:20n, X900:900n}',
  '2026-12-05T08:55:10.031Z',
  '2026-12-05 08:55:10.031 UTC [12345] ERROR:  invalid input syntax for type integer: "abc"',
  '2026-12-05 08:55:11.002 UTC [12346] FATAL:  password authentication failed for user "t_api_0123456789ab"',
  'expected VR423 /paused/, but the command succeeded',
  'seed 20261205, step 23 (accept > dispatch > discharge)',
  '<testcase name="40 concurrent reservations" time="0.140473708" classname="test"/>',
  'idem-0123456789ab ref-0123456789ab t_api_0123456789ab',
  'card 4111111111111112 fails the Luhn check',
  'iban GB82WEST12345698765433 fails mod 97',
  '9'.repeat(38),
  '@embedded-postgres/darwin-arm64@18.7.0-beta.19 on node v24.21.0 at 127.0.0.1:55432',
  'log_parameter_max_length_on_error = 0; password_encryption = scram-sha-256',
  "PASSWORD '${verifier}'",
  '"payload_hash":"<hex>","provider_execution_id":"<uuid>"',
];

describe('redaction', () => {
  test('secrets become markers: password literals and hashes, URIs, assignments, tokens, keys', () => {
    for (const [kind, input, expected] of SECRETS) assert.equal(redact(input), expected, kind);
  });

  test('known secrets and the canary are replaced wherever they appear', () => {
    const r = new Redactor();
    const password = 'f3a9'.repeat(12);
    const canary = 'vr-canary-0011223344';
    r.addSecret(password);
    r.addSecret(canary, 'canary');
    assert.equal(r.redact(`a${password}b ${canary}`), `a${marker('known-secret')}b ${marker('canary')}`);
    assert.throws(() => r.addSecret('short'), /at least 8/);
  });

  test('personal data is masked: e-mail, international phone numbers, card numbers, IBANs', () => {
    for (const [kind, input, expected] of PERSONAL) assert.equal(redact(input), expected, kind);
  });

  test('ordinary evidence is left alone: ids, digests, amounts, times, codes, durations', () => {
    for (const line of ORDINARY) assert.equal(redact(line), line);
  });

  test('local paths do not name the user', () => {
    assert.equal(redact(join(REPO_ROOT, 'tests/postgres/payout.test.ts')), '[repo]/tests/postgres/payout.test.ts');
    assert.equal(redact(`file="${join(tmpdir(), 'x.log')}"`), 'file="[tmp]/x.log"');
    assert.equal(redact(`at ${join(homedir(), 'notes.txt')}:3`), 'at ~/notes.txt:3');
    assert.equal(redact(j('/Us', 'ers/someone-else/Documents')), '/Users/[user]/Documents');
    assert.equal(redact(j('/ho', 'me/ci/work')), '/home/[user]/work');
  });

  test('redaction is idempotent; findings give kind and line, never the value', () => {
    const r = new Redactor();
    const password = 'c0ffee'.repeat(8);
    r.addSecret(password);
    const text = [...SECRETS, ...PERSONAL].map(([, input]) => input).join('\n') + `\nleaked ${password}\n` +
      j('/Us', 'ers/someone-else/x');
    const once = r.redact(text);
    assert.equal(r.redact(once), once);
    assert.deepEqual(r.findings(once, 'sample.log'), []);
    const found = r.findings(text, 'sample.log');
    const kinds = new Set(found.map((f) => f.kind));
    for (const [kind] of [...SECRETS, ...PERSONAL]) assert.ok(kinds.has(kind), kind);
    assert.ok(kinds.has('known-secret') && kinds.has('local-path'));
    assert.ok(found.every((f) => f.file === 'sample.log' && f.line >= 1));
    assert.equal(found.find((f) => f.kind === 'known-secret')?.line, text.split('\n').findIndex((l) => l.includes(password)) + 1);
    assert.ok(!JSON.stringify(found).includes(password));
  });

  test('the repository holds no secret-shaped string and no home-directory path', (t) => {
    let files: string[];
    try {
      files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
        { cwd: REPO_ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
    } catch {
      t.skip('not a git checkout');
      return;
    }
    assert.ok(files.length > 20, 'the scan sees the repository');
    // The scan finds what it must, and code that builds a secret from a variable is no finding.
    assert.deepEqual(strictFindings(j('token ', 'gh', 'p_', 'c'.repeat(36), '\n', '/Us', 'ers/x/y'), 'f')
      .map((f) => [f.kind, f.line]), [['api-key', 1], ['local-path', 2]]);
    assert.deepEqual(strictFindings("password: state.superPassword; `PASSWORD '${verifier}'`", 'f'), []);
    const found = files.flatMap((f) => {
      const path = resolve(REPO_ROOT, f);
      if (!existsSync(path)) return [];
      const bytes = readFileSync(path);
      return bytes.includes(0) ? [] : strictFindings(bytes.toString('utf8'), f);
    });
    assert.deepEqual(found, []);
  });

  const canary = process.env.VR_REDACTION_CANARY;
  test(`the redaction canary passes through the unit report: ${canary ?? 'not set'}`,
    { skip: canary ? false : 'planted by npm run verify' }, () => {
      assert.ok(canary!.length >= 8);
    });
});
