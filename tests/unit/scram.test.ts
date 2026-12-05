import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import { scramVerifier } from '../../db/scram.ts';

const hmac = (key: Buffer, data: string): Buffer => createHmac('sha256', key).update(data).digest();

describe('scram', () => {
  // RFC 7677 §3: user "user", password "pencil". The stored verifier must let a server check the
  // client's proof and produce the server signature of that exchange.
  test('a verifier reproduces the RFC 7677 example exchange', () => {
    const salt = 'W22ZaJ0SNY7soEsUEjb6gQ==';
    const parts = /^SCRAM-SHA-256\$4096:([^$]+)\$([^:]+):(.+)$/.exec(scramVerifier('pencil', Buffer.from(salt, 'base64')));
    assert.ok(parts);
    const [, s, storedKey, serverKey] = parts;
    assert.equal(s, salt);
    const nonce = 'rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0';
    const auth = `n=user,r=rOprNGfwEbeRWgbNEkqO,r=${nonce},s=${salt},i=4096,c=biws,r=${nonce}`;
    assert.equal(hmac(Buffer.from(serverKey!, 'base64'), auth).toString('base64'), '6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=');
    const proof = Buffer.from('dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=', 'base64');
    const signature = hmac(Buffer.from(storedKey!, 'base64'), auth);
    const clientKey = Buffer.from(proof.map((b, i) => b ^ signature[i]!));
    assert.equal(createHash('sha256').update(clientKey).digest('base64'), storedKey);
  });

  test('each verifier has a fresh salt and never contains the password', () => {
    const password = randomBytes(16).toString('hex');
    const a = scramVerifier(password);
    const b = scramVerifier(password);
    assert.notEqual(a, b);
    for (const v of [a, b]) {
      assert.match(v, /^SCRAM-SHA-256\$4096:/);
      assert.ok(!v.includes(password));
    }
    assert.throws(() => scramVerifier('pässwort'), /printable ASCII/);
  });
});
