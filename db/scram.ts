// SCRAM-SHA-256 verifiers as PostgreSQL stores them (RFC 5802, RFC 7677).
//
// Roles get their password as a verifier, so the cleartext never reaches the server: it cannot
// end up in a server log (a failed CREATE ROLE logs its statement), in pg_stat_activity or in any
// statistics. PostgreSQL stores a string that is already a SCRAM verifier as it is.

import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';

export function scramVerifier(password: string, salt: Buffer = randomBytes(16), iterations = 4096): string {
  // SASLprep leaves printable ASCII unchanged; generated passwords are hex.
  if (!/^[\x21-\x7e]+$/.test(password)) throw new Error('only printable ASCII passwords are supported');
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}
