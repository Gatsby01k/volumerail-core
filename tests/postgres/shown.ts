// What a failed expectation shows of a long result.
//
// The text is cut short, and where the cut falls must not depend on the run: PostgreSQL prints a time without the
// trailing zeros of its microseconds, so about one time in ten is shorter than the others. The cut would move with
// it, and a retained counterexample would end elsewhere (D42).

const TIME = /(\d{2}:\d{2}:\d{2})(\.\d{1,6})?(?=[+-]\d{2}\b)/g;

export function cutShort(text: string, length = 400): string {
  return text.replace(TIME, (_, second: string, fraction = '.') => second + fraction.padEnd(7, '0')).slice(0, length);
}
