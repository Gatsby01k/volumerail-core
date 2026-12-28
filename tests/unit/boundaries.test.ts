// Who may know whom. The foundation: "apps → application services → owned domains; adapters implement core interfaces. Finance
// cannot call network". A module that is not named here fails, so that a new one has to say what it needs. Nothing in modules/
// or adapters/ opens a connection of its own: an adapter is given its transport, and P0 has none that leaves this machine.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { describe, test } from 'node:test';

const ROOT = join(import.meta.dirname, '../..');

const MAY_IMPORT: Record<string, string[]> = {
  'modules/finance': ['modules/finance/', 'pg'],
  'modules/execution': ['modules/execution/', 'modules/finance/kernel.ts', 'node:crypto'],
  'modules/notifications': ['modules/notifications/', 'modules/finance/kernel.ts', 'node:crypto'],
  'modules/month-check': ['modules/month-check/', 'modules/redaction/redact.ts'],
  'modules/redaction': ['modules/redaction/', 'node:fs', 'node:os', 'node:path', 'node:url'],
  'adapters/fake-processor': ['adapters/fake-processor/', 'modules/execution/adapter.ts', 'modules/notifications/signature.ts', 'node:crypto'],
};
const NETWORK = /\bnode:(?:https?|http2|net|tls|dgram|dns|child_process|worker_threads)\b|\bfetch\s*\(|\bWebSocket\b|\bEventSource\b/;

/** What a source file imports: paths from the root of the repository, or names of packages. */
function imports(file: string, text: string): string[] {
  return [...text.matchAll(/\b(?:from|import|require)\s*\(?\s*(['"`])([^'"`\s]+)\1/g)]
    .map((m) => m[2]!.startsWith('.') ? normalize(join(dirname(file), m[2]!)) : m[2]!);
}

/** What is wrong with a file, by the table above. */
function wrong(file: string, text: string): string[] {
  const allowed = MAY_IMPORT[file.split('/').slice(0, 2).join('/')];
  if (!allowed) return [`${file} belongs to a module that is not in the table`];
  return [
    ...imports(file, text).filter((i) => !allowed.some((a) => a.endsWith('/') ? i.startsWith(a) : i === a)).map((i) => `${file} imports ${i}`),
    ...(/\b(?:import|require)\s*\(\s*(?!['"\s])/.test(text) ? [`${file} imports what it computes`] : []),
    ...(NETWORK.test(text) ? [`${file} opens a connection`] : []),
  ];
}

describe('boundaries between modules', () => {
  const files = ['modules', 'adapters'].flatMap((d) => readdirSync(join(ROOT, d), { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.[cm]?[jt]s$/.test(f)).map((f) => `${d}/${f}`));

  test('every module imports only what it is allowed to, and none opens a connection', () => {
    assert.ok(files.length >= 9, 'the modules were not found');
    assert.deepEqual(files.flatMap((f) => wrong(f, readFileSync(join(ROOT, f), 'utf8'))), []);
    assert.deepEqual(Object.keys(MAY_IMPORT).filter((m) => !files.some((f) => f.startsWith(`${m}/`))), [], 'a module in the table that does not exist');
  });

  test('the check sees what it is for', () => {
    const cases: [string, string, RegExp][] = [
      ['modules/finance/a.ts', `import { x } from '../execution/sender.ts';`, /imports modules\/execution\/sender\.ts/],
      ['modules/execution/a.ts', `import type { X } from '../../adapters/fake-processor/v1.ts';`, /imports adapters\/fake-processor\/v1\.ts/],
      ['adapters/fake-processor/a.ts', `import {\n  x,\n} from '../../modules/finance/kernel.ts';`, /imports modules\/finance\/kernel\.ts/],
      ['adapters/fake-processor/a.ts', `export * from "pg";`, /imports pg/],
      ['modules/finance/a.ts', `const m = await import('../../adapters/x/v1.ts');`, /imports adapters\/x\/v1\.ts/],
      ['modules/finance/a.ts', `const m = await import(name);`, /imports what it computes/],
      ['modules/execution/a.ts', `import https from 'node:https';`, /opens a connection/],
      ['adapters/fake-processor/a.ts', `await fetch (url);`, /opens a connection/],
      ['modules/routing/a.ts', '', /not in the table/],
    ];
    for (const [file, text, says] of cases) assert.match(wrong(file, text).join('\n'), says, text);
    assert.deepEqual(wrong('modules/execution/a.ts', `import { KernelError } from '../finance/kernel.ts';`), []);
  });
});
