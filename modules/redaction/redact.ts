// Redaction of logs and evidence: the P0 security item "redacted logs/evidence" (VolumeRail Master
// Foundation v1.2.0, P0 table; also "no secret in support logs").
//
// Nothing below reaches a retained log or evidence file:
// * secrets: values registered as known (this run's passwords, the canary) and anything
//   secret-shaped: password literals, SCRAM or MD5 password hashes, credentials in URIs,
//   assigned secrets (`password=…`, `"token": "…"`), bearer tokens, JWTs, well-known API key
//   formats, private keys;
// * personal data: e-mail addresses, phone numbers in international format, card numbers that
//   pass the Luhn check, IBANs that pass the mod-97 check. The kernel itself stores digests of
//   destinations and payloads, never the raw values; this is the second line, for logs;
// * local paths that name the machine's user: the repository, temp and home directories.
//
// Each match becomes a marker such as [REDACTED:email]. Redaction is idempotent, so a redacted
// text is a fixed point: findings() reports where redaction would still change a text, by kind
// and line only, never the value.

import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export type Kind =
  | 'known-secret' | 'canary'
  | 'private-key' | 'scram-verifier' | 'md5-password' | 'api-key' | 'jwt' | 'uri-password'
  | 'sql-password' | 'assigned-secret' | 'bearer-token'
  | 'email' | 'phone' | 'iban' | 'card-number'
  | 'local-path';

export interface Finding {
  file: string;
  line: number;
  kind: Kind;
}

export const marker = (kind: Kind): string => `[REDACTED:${kind}]`;

// A value that only stands for a secret: a template placeholder, a marker or an ellipsis.
const PLACEHOLDER = /^(?:\$\{[^}]*\}|\[REDACTED:[a-z-]+\]|<[^<>]*>|\.\.\.|…|\*+)$/;
const MARKER = String.raw`\[REDACTED:[a-z-]+\]`;

interface Rule {
  kind: Kind;
  /** Precise enough for source code and docs: used by the repository scan too. */
  strict: boolean;
  pattern: RegExp;
  /** The replacement for one match; returning the match keeps it. */
  replace: (match: string, groups: string[]) => string;
}

const keep = (secret: string | undefined): boolean => PLACEHOLDER.test(secret ?? '');

function luhn(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
}

function iban(value: string): boolean {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(value)) return false;
  const digits = (value.slice(4) + value.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rest = 0;
  for (const d of digits) rest = (rest * 10 + Number(d)) % 97;
  return rest === 1;
}

// Order matters: specific formats first, so a verifier inside a password literal or a JWT
// after "Bearer" is named by what it is.
const RULES: readonly Rule[] = [
  {
    kind: 'private-key', strict: true,
    pattern: /-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY-----[\s\S]*?-----END \1PRIVATE KEY-----/g,
    replace: () => marker('private-key'),
  },
  {
    kind: 'scram-verifier', strict: true,
    pattern: /SCRAM-SHA-256\$\d+:[A-Za-z0-9+/]+={0,2}\$[A-Za-z0-9+/]+={0,2}:[A-Za-z0-9+/]+={0,2}/g,
    replace: () => marker('scram-verifier'),
  },
  { kind: 'md5-password', strict: true, pattern: /\bmd5[0-9a-f]{32}\b/g, replace: () => marker('md5-password') },
  {
    kind: 'api-key', strict: true,
    pattern: /\b(?:[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{36,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35})(?![A-Za-z0-9_-])/g,
    replace: () => marker('api-key'),
  },
  {
    kind: 'jwt', strict: true,
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
    replace: () => marker('jwt'),
  },
  {
    kind: 'uri-password', strict: true,
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:@/?#'"]+):([^\s@/?#'"]+)@/gi,
    replace: (m, [head, secret]) => (keep(secret) ? m : `${head}:${marker('uri-password')}@`),
  },
  {
    kind: 'sql-password', strict: false,
    pattern: /\b(PASSWORD\s+)'((?:[^']|'')*)'/gi,
    replace: (m, [head, secret]) => (keep(secret) ? m : `${head}'${marker('sql-password')}'`),
  },
  {
    kind: 'assigned-secret', strict: false,
    pattern: new RegExp(String.raw`\b([A-Za-z0-9_.-]*(?:password|passwd|secret|token|api[_-]?key|private[_-]?key))` +
      String.raw`(["']?\s*[=:]\s*["']?)(${MARKER}|[^\s"',;&)}\]]+)`, 'gi'),
    replace: (m, [key, sep, secret]) => (keep(secret) ? m : `${key}${sep}${marker('assigned-secret')}`),
  },
  {
    kind: 'bearer-token', strict: false,
    pattern: new RegExp(String.raw`\b((?:[Aa]uthorization:\s*Basic|Bearer)\s+)(${MARKER}|[A-Za-z0-9._~+/-]{8,}=*)`, 'g'),
    replace: (m, [head, secret]) => (keep(secret) ? m : `${head}${marker('bearer-token')}`),
  },
  {
    kind: 'email', strict: false,
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}\b/g,
    replace: () => marker('email'),
  },
  {
    kind: 'phone', strict: false,
    pattern: /(?<![\w+])\+[1-9](?:[ -]?\d){7,14}(?!\d)/g,
    replace: () => marker('phone'),
  },
  {
    kind: 'iban', strict: false,
    pattern: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/g,
    replace: (m) => (iban(m.replace(/ /g, '')) ? marker('iban') : m),
  },
  {
    kind: 'card-number', strict: false,
    pattern: /(?<![\w-])\d(?:[ -]?\d){12,18}(?![\w-])/g,
    replace: (m) => (luhn(m.replace(/[ -]/g, '')) ? marker('card-number') : m),
  },
];

// Home directories of any user, by name (after this user's own home has become "~").
const USER_HOME = /(?<![A-Za-z0-9._~-])\/(Users|home)\/[A-Za-z0-9._-]+/g;

function apply(text: string, rule: Rule): string {
  return text.replace(rule.pattern, (m: string, ...rest: unknown[]) => rule.replace(m, rest.slice(0, -2) as string[]));
}

function* hits(text: string, rule: Rule): Generator<number> {
  for (const m of text.matchAll(rule.pattern)) {
    if (rule.replace(m[0], m.slice(1) as string[]) !== m[0]) yield m.index;
  }
}

function lines(text: string): (index: number) => number {
  const starts = [0];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return (index) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function realpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export class Redactor {
  private readonly secrets = new Map<string, Kind>();
  private readonly paths: { pattern: RegExp; to: string }[] = [];

  constructor(options: { secrets?: Iterable<string>; root?: string } = {}) {
    for (const s of options.secrets ?? []) this.addSecret(s);
    const places = new Map<string, string>();
    const add = (path: string, to: string): void => {
      for (const p of [path, realpath(path)]) if (p.length > 1 && !places.has(p)) places.set(p, to);
    };
    add(options.root ?? REPO_ROOT, '[repo]');
    add(tmpdir(), '[tmp]');
    add('/private/tmp', '[tmp]');
    add('/tmp', '[tmp]');
    add(homedir(), '~');
    for (const [path, to] of [...places].sort((a, b) => b[0].length - a[0].length)) {
      this.paths.push({ pattern: new RegExp(`(?<![A-Za-z0-9._~-])${escapeRegExp(path)}(?![A-Za-z0-9._-])`, 'g'), to });
    }
  }

  /** A value that must never appear: replaced wherever it occurs, also outside any pattern. */
  addSecret(value: string, kind: 'known-secret' | 'canary' = 'known-secret'): void {
    if (value.length < 8) throw new Error('a secret to redact must have at least 8 characters');
    this.secrets.set(value, kind);
  }

  redact(text: string): string {
    let out = text;
    for (const [value, kind] of this.secrets) out = out.split(value).join(marker(kind));
    for (const rule of RULES) out = apply(out, rule);
    for (const { pattern, to } of this.paths) out = out.replace(pattern, to);
    return out.replace(USER_HOME, '/$1/[user]');
  }

  /** Where redaction would still change the text: empty for a redacted text. Never the values. */
  findings(text: string, file: string): Finding[] {
    const lineOf = lines(text);
    const found: Finding[] = [];
    for (const [value, kind] of this.secrets) {
      for (let i = text.indexOf(value); i !== -1; i = text.indexOf(value, i + value.length)) {
        found.push({ file, line: lineOf(i), kind });
      }
    }
    for (const rule of RULES) for (const at of hits(text, rule)) found.push({ file, line: lineOf(at), kind: rule.kind });
    for (const { pattern } of [...this.paths, { pattern: USER_HOME }]) {
      for (const m of text.matchAll(pattern)) found.push({ file, line: lineOf(m.index), kind: 'local-path' });
    }
    return found.sort((a, b) => a.line - b.line || a.kind.localeCompare(b.kind));
  }
}

const shared = new Redactor();

/** Redaction without run-specific secrets: patterns, personal data and local paths. */
export const redact = (text: string): string => shared.redact(text);

/**
 * The repository scan: secret-shaped strings and home-directory paths in source and docs. Only the
 * strict rules apply, so code that builds a secret from a variable is not a finding.
 */
export function strictFindings(text: string, file: string): Finding[] {
  const lineOf = lines(text);
  const found: Finding[] = [];
  for (const rule of RULES) {
    if (rule.strict) for (const at of hits(text, rule)) found.push({ file, line: lineOf(at), kind: rule.kind });
  }
  for (const m of text.matchAll(USER_HOME)) found.push({ file, line: lineOf(m.index), kind: 'local-path' });
  return found;
}
