// The signature of a notification (0019). The kernel returns the exact body of each delivery; the worker
// signs the delivery time and that body with HMAC-SHA256 under each key of the channel that it holds,
// after the foundation's webhook contract (system architecture §9): "Sign raw body with scoped HMAC key and
// key ID, include delivery timestamp, support rotation, reject stale/replayed signatures, and treat
// delivery as at least once."
//
//   vr-signature: t=<seconds since the epoch>,<key ID>=<hex HMAC-SHA256 of "<t>.<body>">[,<key ID>=<hex>]
//
// Two key IDs sign during a rotation, so a receiver that knows either key accepts the request. A receiver
// verifies the signature, refuses a time outside its tolerance, and drops an event ID it has already
// processed: a delivery may arrive more than once, and a replay inside the tolerance carries a seen ID.

import { createHmac, timingSafeEqual } from 'node:crypto';

/** Key IDs as the kernel stores them (vr.notification_channel.signing_key_ids). */
export const KEY_ID = /^[A-Za-z0-9_-]{3,64}$/;

export type SigningKey = readonly [id: string, secret: string | Buffer];

function mac(secret: string | Buffer, signedAt: number, body: string): Buffer {
  return createHmac('sha256', secret).update(`${signedAt}.${body}`, 'utf8').digest();
}

/** The `vr-signature` header for one delivery: its time, then one signature per key. */
export function signatureHeader(body: string, signedAt: number, keys: readonly SigningKey[]): string {
  if (!Number.isSafeInteger(signedAt) || signedAt <= 0) throw new Error('a signature needs a time in whole seconds');
  if (keys.length === 0) throw new Error('a signature needs at least one key');
  const parts = [`t=${signedAt}`];
  for (const [id, secret] of keys) {
    if (!KEY_ID.test(id)) throw new Error('a signing key ID has 3-64 letters, digits, hyphens or underscores');
    parts.push(`${id}=${mac(secret, signedAt, body).toString('hex')}`);
  }
  return parts.join(',');
}

export type Verdict =
  | { ok: true; keyId: string; signedAt: number }
  | { ok: false; reason: 'malformed' | 'unknown key' | 'mismatch' | 'stale' };

/**
 * Check a received request. `keys` are the receiver's keys by ID; `now` is the receiver's clock in seconds.
 * The signature is checked before the time, so a stale request with a valid signature reads as stale.
 */
export function verifySignature(header: string, body: string, keys: ReadonlyMap<string, string | Buffer>,
                                now: number, toleranceSeconds = 300): Verdict {
  let signedAt: number | undefined;
  const signatures: [string, string][] = [];
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (eq <= 0 || value === '') return { ok: false, reason: 'malformed' };
    if (name === 't') {
      if (signedAt !== undefined || !/^[1-9][0-9]{0,15}$/.test(value)) return { ok: false, reason: 'malformed' };
      signedAt = Number(value);
    } else {
      if (!KEY_ID.test(name) || !/^[0-9a-f]{64}$/.test(value)) return { ok: false, reason: 'malformed' };
      signatures.push([name, value]);
    }
  }
  if (signedAt === undefined || signatures.length === 0) return { ok: false, reason: 'malformed' };
  const known = signatures.filter(([id]) => keys.has(id));
  if (known.length === 0) return { ok: false, reason: 'unknown key' };
  const match = known.find(([id, hex]) => timingSafeEqual(mac(keys.get(id)!, signedAt!, body), Buffer.from(hex, 'hex')));
  if (!match) return { ok: false, reason: 'mismatch' };
  if (Math.abs(now - signedAt) > toleranceSeconds) return { ok: false, reason: 'stale' };
  return { ok: true, keyId: match[0], signedAt };
}
