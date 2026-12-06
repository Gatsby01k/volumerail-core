// The signature of a notification (0019): HMAC-SHA256 of the delivery time and the exact body, under the
// channel's key IDs; two keys sign during a rotation; a receiver refuses a changed body, an unknown key and
// a time outside its tolerance. The keys are generated here at run time.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import { signatureHeader, verifySignature } from '../../modules/notifications/signature.ts';

const secret = (): Buffer => randomBytes(32);
const BODY = JSON.stringify({ event_id: '6f0c1f7e-6d7c-4a39-9a51-2a4b0f6b7c11', event_type: 'order.reserved' });
const T = 1_765_000_000;

describe('notification signature', () => {
  test('a receiver holding the key accepts the exact body; a changed body, time or key is refused', () => {
    const a = secret();
    const header = signatureHeader(BODY, T, [['key-a', a]]);
    assert.match(header, /^t=1765000000,key-a=[0-9a-f]{64}$/);
    assert.deepEqual(verifySignature(header, BODY, new Map([['key-a', a]]), T), { ok: true, keyId: 'key-a', signedAt: T });
    assert.deepEqual(verifySignature(header, BODY.replace('reserved', 'executed'), new Map([['key-a', a]]), T),
      { ok: false, reason: 'mismatch' });
    assert.deepEqual(verifySignature(header.replace(`t=${T}`, `t=${T + 1}`), BODY, new Map([['key-a', a]]), T),
      { ok: false, reason: 'mismatch' });
    assert.deepEqual(verifySignature(header, BODY, new Map([['key-a', secret()]]), T), { ok: false, reason: 'mismatch' });
    assert.deepEqual(verifySignature(header, BODY, new Map([['key-b', a]]), T), { ok: false, reason: 'unknown key' });
  });

  test('a request outside the receiver\'s tolerance is stale, also with a valid signature', () => {
    const a = secret();
    const keys = new Map([['key-a', a]]);
    const header = signatureHeader(BODY, T, [['key-a', a]]);
    assert.equal(verifySignature(header, BODY, keys, T + 300).ok, true);
    assert.equal(verifySignature(header, BODY, keys, T - 300).ok, true);
    assert.deepEqual(verifySignature(header, BODY, keys, T + 301), { ok: false, reason: 'stale' });
    assert.deepEqual(verifySignature(header, BODY, keys, T - 301), { ok: false, reason: 'stale' });
    assert.deepEqual(verifySignature(header, BODY, keys, T + 3600, 7200), { ok: true, keyId: 'key-a', signedAt: T });
  });

  test('during a rotation two keys sign, and a receiver that knows either one accepts', () => {
    const [before, after] = [secret(), secret()];
    const header = signatureHeader(BODY, T, [['key-2026-06', before], ['key-2026-12', after]]);
    assert.deepEqual(verifySignature(header, BODY, new Map([['key-2026-06', before]]), T),
      { ok: true, keyId: 'key-2026-06', signedAt: T });
    assert.deepEqual(verifySignature(header, BODY, new Map([['key-2026-12', after]]), T),
      { ok: true, keyId: 'key-2026-12', signedAt: T });
    // A receiver that holds the new ID with the wrong key, or neither ID, accepts nothing.
    assert.deepEqual(verifySignature(header, BODY, new Map([['key-2026-12', before]]), T), { ok: false, reason: 'mismatch' });
    assert.deepEqual(verifySignature(header, BODY, new Map([['key-2027-06', after]]), T), { ok: false, reason: 'unknown key' });
  });

  test('a malformed header is refused, and nothing is signed without a key, a key ID or a whole-second time', () => {
    const a = secret();
    const keys = new Map([['key-a', a]]);
    const sig = signatureHeader(BODY, T, [['key-a', a]]).split(',')[1]!;
    for (const header of ['', `t=${T}`, sig, `t=abc,${sig}`, `t=${T},t=${T},${sig}`, `t=0${T},${sig}`,
                          `t=${T},${sig.slice(0, -2)}`, `t=${T},${sig.toUpperCase()}`, `t=${T},ab=${'0'.repeat(64)}`,
                          `t=${T},${sig},`, `t=${T};${sig}`]) {
      assert.deepEqual(verifySignature(header, BODY, keys, T), { ok: false, reason: 'malformed' }, header);
    }
    assert.throws(() => signatureHeader(BODY, T, []), /at least one key/);
    assert.throws(() => signatureHeader(BODY, T, [['k', a]]), /key ID/);
    assert.throws(() => signatureHeader(BODY, T, [['key a', a]]), /key ID/);
    assert.throws(() => signatureHeader(BODY, T + 0.5, [['key-a', a]]), /whole seconds/);
  });
});
