// Money crosses every boundary as a canonical string of integer minor units (financial
// specification §3: no floating point anywhere; JSON amounts are strings). BigInt is used for
// arithmetic in TypeScript; PostgreSQL stores numeric(38,0).

export const MAX_DIGITS = 38;
const CANONICAL = /^(0|[1-9][0-9]{0,37})$/;

export class MoneyFormatError extends Error {
  override name = 'MoneyFormatError';
}

/** Parse a canonical minor-unit string. Rejects signs, decimals, exponents, separators, leading zeros. */
export function parseMinorUnits(value: unknown, opts: { allowZero?: boolean } = {}): bigint {
  if (typeof value !== 'string') {
    throw new MoneyFormatError('amount must be a string of integer minor units');
  }
  if (!CANONICAL.test(value)) {
    throw new MoneyFormatError('amount must be digits only, without sign, decimal point, exponent or leading zero (max 38)');
  }
  const n = BigInt(value);
  if (n === 0n && !opts.allowZero) {
    throw new MoneyFormatError('amount must be positive');
  }
  return n;
}

/** Format a bigint as the canonical string the kernel accepts. */
export function formatMinorUnits(n: bigint): string {
  if (n < 0n) throw new MoneyFormatError('negative amounts are not representable as instructions');
  const s = n.toString();
  if (s.length > MAX_DIGITS) throw new MoneyFormatError('amount exceeds 38 digits');
  return s;
}

export function sum(values: Iterable<bigint>): bigint {
  let total = 0n;
  for (const v of values) total += v;
  return total;
}

export const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
export const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);
