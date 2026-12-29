// How the PostgreSQL tests are run: every file once, against a copy of the database of its own, and one report of all of them.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { describe, test } from 'node:test';
import { hasPassed, LARGE, oneReport, testFiles } from '../../scripts/pg-tests.ts';
import { VARIANTS } from '../unsafe/variants.ts';

const REPORT = (name: string): string => `<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n\t<testcase name="${name}"/>\n\t<!-- tests 1 -->\n</testsuites>\n`;

/** Where a source that has taken a session `c` out of a pool asks a pool, and not that session, before it gives it back. */
const asksAnother = (source: string): string[] => [...source.matchAll(/const c = await \w+\.connect\(\);([\s\S]*?)\bc\.release\(\);/g)]
  .flatMap(([, held]) => held!.match(/\b(?:scalar|row)\b(?:<[^(]*>)?\([\s\S]*?;|\b(?:db|admin)\.(?:query|connect)\(.*|\bassert[A-Z]\w+\(.*/g) ?? [])
  .filter((asked) => !/, c\)/.test(asked));

describe('the PostgreSQL tests, a copy of the database for each file', () => {
  test('every file is run once, or those whose names begin as asked; a name that fits none is an error', () => {
    const all = readdirSync(new URL('../postgres/', import.meta.url)).filter((f) => f.endsWith('.test.ts'));
    assert.deepEqual(testFiles().sort(), all.sort());
    assert.deepEqual(testFiles(['fee', 'inbox']).sort(), all.filter((f) => /^(fee|inbox)/.test(f)));
    assert.throws(() => testFiles(['inbox', 'nothing-like-it']), /no test file begins with nothing-like-it/);
  });

  test('the files that need much of the disk are known: those of the variants that say so are among them', () => {
    const large = VARIANTS.flatMap((v) => v.probes).filter((p) => p.large).map((p) => basename(p.file));
    assert.ok(large.length > 0);
    for (const file of large) assert.ok(LARGE.includes(file), file);
    for (const file of LARGE) assert.ok(testFiles().includes(file), file);
  });

  test('a check that holds a session asks that one: as many checks as there are sessions would wait for each other for ever (D96)', () => {
    const holds = (asks: string): string => `const c = await db.connect();\n  try {\n    ${asks}\n  } finally {\n    c.release();\n  }`;
    for (const asks of ["await scalar('SELECT 1', [], db);", "await scalar<number>('SELECT 1');", "await row('SELECT 1',\n      [], db);",
                        "await db.query('SELECT 1');", 'await assertBookIntegrity(book, db);']) {
      assert.equal(asksAnother(`${holds("await c.query('SELECT 1');")}\n${holds(asks)}`).length, 1, asks);
    }
    const checks = readFileSync(new URL('../postgres/harness.ts', import.meta.url), 'utf8');
    assert.ok(checks.split('.connect()').length > 8);
    assert.deepEqual(asksAnother(checks), []);
  });

  test('a file has passed only if its tests ran, none failed and its report is whole', () => {
    const said = (pass: number, fail: number, skipped = 0) => `✔ something\nℹ tests ${pass + fail + skipped}\nℹ pass ${pass}\nℹ fail ${fail}\nℹ skipped ${skipped}\n`;
    const whole = REPORT('something');
    const file = 'tests/postgres/some.test.ts';
    const passed = (status: number | null, output: string, report: string) => hasPassed(file, status, output, report);
    assert.equal(passed(0, said(3, 0), whole), true);
    assert.equal(passed(0, said(0, 0, 1), whole), true);
    assert.equal(passed(1, said(3, 0), whole), false); // something outside the tests went wrong
    assert.equal(passed(null, said(3, 0), whole), false); // ended by a signal
    assert.equal(passed(0, said(2, 1), whole), false);
    assert.equal(passed(0, said(0, 0), whole), false);
    assert.equal(passed(0, '', whole), false);
    assert.equal(passed(0, said(3, 0), ''), false);
    assert.equal(passed(0, said(3, 0), whole.slice(0, -20)), false);
    assert.equal(passed(0, said(1, 0), REPORT(file)), false); // no test in it
  });

  test('the reports of all files make one, and one that is not whole adds nothing to it', () => {
    const both = oneReport([REPORT('a'), REPORT('b').slice(0, 60), REPORT('c')]);
    assert.deepEqual([...both.matchAll(/<testcase name="(.)"/g)].map((m) => m[1]), ['a', 'c']);
    assert.equal(both.match(/<testsuites>/g)!.length, 1);
    assert.equal(both.match(/<\?xml/g)!.length, 1);
    assert.ok(both.endsWith('</testsuites>\n'));
  });
});
