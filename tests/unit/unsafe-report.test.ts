// The runner of the unsafe variants: a retained counterexample reads the same whenever and wherever it was
// produced, and copies tested at the same time give the report of a run one by one.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import {
  changedVariants, edited, failure, jobs, misfits, normalise, parseShare, pooled, shareOf, variantsOf,
} from '../../scripts/unsafe-variants.ts';
import { cutShort } from '../postgres/shown.ts';
import { VARIANTS } from '../unsafe/variants.ts';

describe('the text of a counterexample', () => {
  test('a time is replaced, whole or cut short anywhere by the end of the message', () => {
    const shown = (time: string) => `expected VR423, but the command succeeded: {"version":1,"valid_from":"${time}`;
    const at = '2026-12-21T23:59:58.123456Z';
    assert.equal(normalise(`${shown(at)}"}`), `${shown('<time>')}"}`);
    for (let n = '2026-'.length; n <= at.length; n++) {
      assert.equal(normalise(shown(at.slice(0, n))), shown('<time>'), `cut after ${at.slice(0, n)}`);
      assert.equal(normalise(`${shown(at.slice(0, n))}\nnext line`), `${shown('<time>')}\nnext line`);
    }
    // What is no time stays as it is.
    assert.equal(normalise('{"amount":"1200","state":"PAID"}'), '{"amount":"1200","state":"PAID"}');
  });

  test('a name that a test made up for its run is replaced, whatever comes before the random part', () => {
    const shown = (random: string) => `VR409 external movement credit-${random} of bank-account-${random} at Licensed Processor ${random}, `
      + `asked by t_api_${random}`;
    assert.equal(normalise(shown('263a9d54b491')), shown('<id>'));
    // An identity is one as a whole, and what is not random stays as it is.
    assert.equal(normalise('of 0c9d2f5e-6a1b-4c3d-8e7f-263a9d54b491'), 'of <uuid>');
    assert.equal(normalise('the opening-balance of p0-2026-12-27.3'), 'the opening-balance of p0-2026-12-27.3');
  });

  test('a long result is cut at the same place, however many digits PostgreSQL printed of its times', () => {
    const texts = (at: (fraction: string) => string) => ['', '.1', '.12', '.123', '.1234', '.12345', '.123456'].map((fraction) =>
      normalise(cutShort(JSON.stringify({ expires_at: at(fraction), last: at(fraction), rest: 'opqrstuvwxyz'.repeat(60) }))));
    for (const at of [(f: string) => `2026-12-26T18:04:56${f}+00:00`, (f: string) => `2026-12-26 18:04:56${f}-05`]) {
      const [first, ...others] = texts(at);
      assert.match(first!, /^\{"expires_at":"<time>","last":"<time>","rest":"[o-z]{100,}$/);
      for (const other of others) assert.equal(other, first);
    }
    // A short result is shown whole, and what is no time stays as it is.
    const paid = '{"amount":"1200","state":"PAID","at":"2026-12-26T18:04:56.123Z","ref":"10:20:30"}';
    assert.equal(cutShort(paid), paid);
    assert.equal(cutShort('0123456789', 4), '0123');
  });

  test('a test that failed through those within it says what the first of them says, and no line of a source', () => {
    // What `node --test` prints: the test itself is not in the list, and those within it are there in the order of their ends.
    const listed = (name: string, line: number) => `
test at tests/a.test.ts:${line}:9
✖ ${name} (${line}.5ms)
  AssertionError [ERR_ASSERTION]: what ${name} says
${'  '}
  1 !== 2
${'  '}
      at TestContext.<anonymous> (file:///repo/tests/a.test.ts:${line}:45) {
    code: 'ERR_ASSERTION',
  }
`;
    const seeds = [['seed 1', 7], ['seed 2', 8]] as const;
    for (const order of [seeds, seeds.toReversed()]) {
      const output = `▶ weeks\n${order.map(([name]) => `  ✖ ${name} (3ms)\n`).join('')}✖ weeks (4ms)\nℹ fail 3\n\n✖ failing tests:\n`
        + order.map(([name, line]) => listed(name, line)).join('');
      const says = (name: string) => `AssertionError [ERR_ASSERTION]: what ${name} says\n\n1 !== 2`;
      assert.equal(failure(output, 'weeks'), says('seed 1'));
      assert.equal(failure(output, 'seed 2'), says('seed 2'));
    }
    // An error among the values that a message compares brings its own stack.
    const compared = ['+   [', '+     KernelError: accept_payout: VR402 no', '+         at Kernel.once (file:///repo/modules/kernel.ts:164:37)',
      '+         ... 5 lines matching cause stack trace ...', '+         at async Promise.all (index 0)', '+         at async run (node:internal/test:387:3) {', "+       code: 'VR402'"];
    assert.equal(failure(`✖ failing tests:\n\ntest at a.test.ts:1:1\n✖ weeks (1ms)\n${compared.map((l) => `  ${l}\n`).join('')}      at run (a.ts:1:1)`,
      'weeks'), [compared[0], compared[1], compared.at(-1)].join('\n'));
    // A program that ended before it could list anything is shown by its last lines.
    assert.equal(failure('node:internal/x:1\nError: no such file', 'weeks'), 'node:internal/x:1\nError: no such file');
  });
});

describe('the edit of a variant', () => {
  test('a guard is replaced as it is written, and one that is not there exactly once stops the run', () => {
    const e = { find: 'IF a < 0 THEN', replace: "IF false THEN -- UNSAFE: $& $1 $'" };
    assert.equal(edited('vr.f(uuid)', 'BEGIN IF a < 0 THEN RAISE', e), "BEGIN IF false THEN -- UNSAFE: $& $1 $' RAISE");
    assert.throws(() => edited('vr.f(uuid)', 'BEGIN RAISE', e), /vr\.f\(uuid\): .* occurs 0 times, not once; .* against the migration/);
    assert.throws(() => edited('modules/x.ts', `${e.find}${e.find}`, e), /modules\/x\.ts: .* occurs 2 times, not once; .* against the source/);
  });

  test('every variant that changes a file finds its guard there once', async () => {
    assert.deepEqual(await misfits(VARIANTS), []);
  });

  test('each variant that no longer fits is named with its reason, and an edit is looked for in what the one before it left', async () => {
    const variant = (id: string, ...finds: string[]) => ({ ...VARIANTS[0]!, id, edits: finds.map((find) => (
      { kind: 'function' as const, fn: 'vr.f(uuid)', find, replace: '-- UNSAFE' })) });
    const asked: string[] = [];
    const definition = async (fn: string) => { asked.push(fn); return 'BEGIN IF a < 0 THEN RAISE; IF b THEN RAISE; END'; };
    const wrong = await misfits([variant('U1', 'a < 0', 'b THEN'), variant('U2', 'RAISE'), variant('U3', 'c'), variant('U4', 'b', 'b')], definition);
    assert.deepEqual(wrong.map((w) => /^(U\d): vr\.f\(uuid\): .* occurs (\d) times/.exec(w)?.slice(1)), [['U2', '2'], ['U3', '0'], ['U4', '0']]);
    assert.deepEqual(asked, ['vr.f(uuid)']);
    const gone = await misfits([{ ...VARIANTS[0]!, id: 'U5', edits: [{ kind: 'source', file: 'modules/gone.ts', find: 'a', replace: 'b' }] }]);
    assert.match(gone.join(), /^U5: ENOENT: .*modules\/gone\.ts/);
    // 0077 defines this function again. U879 changed the definition of 0060, and a full run said after half an hour that no test notices it.
    const replaced = await misfits([{ ...VARIANTS[0]!, id: 'U6', edits: [{ kind: 'source', file: 'db/migrations/0060_merchant_work.sql',
      find: '(SELECT count(*) FROM vr.send_authorization z WHERE z.instruction_id = w.instruction_id) > 0', replace: 'true' }] }]);
    assert.match(replaced.join(), /^U6: db\/migrations\/0060\w+\.sql: db\/migrations\/\d{4}\w+\.sql defines vr\.waiting_payments again/);
  });
});

describe('variants at the same time', () => {
  test('no more run at once than allowed, of the large ones only one, and the results keep the order of the list', async () => {
    const items = Array.from({ length: 23 }, (_, i) => i);
    for (const large of [() => false, (n: number) => n > 18]) {
      const together = items.length - Math.max(0, items.filter(large).length - 1);
      for (const limit of [1, 4, 50]) {
        const running = new Set<number>();
        const started: number[] = [];
        let most = 0;
        const results = await pooled(items, limit, async (n, index) => {
          assert.equal(index, n);
          started.push(n);
          running.add(n);
          most = Math.max(most, running.size);
          assert.ok([...running].filter(large).length <= 1, `${[...running].join(', ')} at the same time`);
          await new Promise((r) => setTimeout(r, (n * 7) % 5));
          running.delete(n);
          return n * 2;
        }, large);
        assert.deepEqual(results, items.map((n) => n * 2));
        assert.equal(most, Math.min(limit, together));
        assert.equal(started[0], items.find(large) ?? 0);
      }
    }
    assert.deepEqual(await pooled([], 4, async () => 1), []);
  });

  test('a failure stops the rest, but only after the runs under way have finished', async () => {
    const started: number[] = [];
    const finished: number[] = [];
    await assert.rejects(pooled([0, 1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      started.push(n);
      if (n === 1) throw new Error('variant 1 cannot be applied');
      await new Promise((r) => setTimeout(r, 10));
      finished.push(n);
    }), /variant 1 cannot be applied/);
    assert.deepEqual(started, [0, 1, 2]);
    assert.deepEqual(finished, [0, 2]);
  });

  test('half of the processors work, from two to four, unless VR_UNSAFE_JOBS says how many', () => {
    assert.deepEqual([1, 2, 4, 6, 8, 64].map((n) => jobs(undefined, n)), [2, 2, 2, 3, 4, 4]);
    assert.equal(jobs('', 8), 4);
    assert.deepEqual([2, 4, 8].map((n) => jobs(undefined, n, 3)), [2, 2, 3]);
    assert.equal(jobs('6', 8, 3), 6);
    assert.equal(jobs('1', 8), 1);
    assert.equal(jobs('12', 2), 12);
    for (const wrong of ['0', '-1', '2.5', 'all', '100']) assert.throws(() => jobs(wrong, 8), /VR_UNSAFE_JOBS/, wrong);
  });
});

describe('variants on several servers', () => {
  test('every item is in one share, in the order of the list, neighbours together and the large ones dealt out', () => {
    const items = Array.from({ length: 40 }, (_, i) => i);
    const large = (n: number) => n >= 30;
    assert.deepEqual([1, 2, 3].map((nth) => shareOf(items, { nth, of: 3 }, large)), [
      [...items.slice(0, 10), 30, 33, 36, 39], [...items.slice(10, 20), 31, 34, 37], [...items.slice(20, 30), 32, 35, 38]]);
    assert.deepEqual(shareOf(items, { nth: 1, of: 1 }, large), items);
    assert.deepEqual(shareOf([1, 2], { nth: 2, of: 3 }, () => true), [2]);
    assert.deepEqual(shareOf([], { nth: 1, of: 2 }, large), []);
  });

  test('a share has a name, and any other name is refused', () => {
    assert.deepEqual(parseShare('variants-2-of-3'), { nth: 2, of: 3 });
    for (const wrong of ['variants', 'variants-0-of-3', 'variants-4-of-3', 'variants-1-of-10', 'variants-1-of-3 ', 'test', '']) {
      assert.throws(() => parseShare(wrong), /no share of the variants/, wrong);
    }
  });

  test('the jobs of CI are together the tests and every variant once', () => {
    const workflow = readFileSync(new URL('../../.github/workflows/verify.yml', import.meta.url), 'utf8');
    const parts = /^ {8}part: \[(.+)\]$/m.exec(workflow)![1]!.split(', ');
    assert.ok(workflow.includes('run: npm run verify -- --part=${{ matrix.part }}\n'));
    assert.deepEqual(parts.filter((p) => !p.startsWith('variants')), ['tests']);
    const shared = parts.filter((p) => p !== 'tests').flatMap((p) => variantsOf(parseShare(p)).map((v) => v.id));
    assert.deepEqual(shared.sort(), VARIANTS.map((v) => v.id).sort());
    assert.equal(variantsOf(undefined), VARIANTS);
  });
});

describe('the committed document against a new report', () => {
  const doc = (date: string, first: string, ...rest: string[]) => ['# Unsafe variants', '',
    `Generated by \`node scripts/unsafe-variants.ts --write-doc\` on ${date}. \`npm run verify\` runs the same check.`, '',
    `## U01 — one`, '', first, '', ...rest].join('\n');

  test('the date does not count, and every other difference names its variant', () => {
    const committed = doc('2026-12-22', 'a', '## U02 — two', '', 'b', '');
    assert.deepEqual(changedVariants(committed, doc('2026-12-24', 'a', '## U02 — two', '', 'b', '')), []);
    assert.deepEqual(changedVariants(committed, doc('2026-12-24', 'a', '## U02 — two', '', 'c', '')), ['U02']);
    assert.deepEqual(changedVariants(committed, doc('2026-12-24', 'x', '## U03 — three', '', 'b', '')), ['U01', 'U02', 'U03']);
    assert.deepEqual(changedVariants(committed, committed.replace('# Unsafe', '# Safe')), ['summary']);
  });

  test('the last variant of a share reads as it does in the middle of the document', () => {
    const committed = doc('2026-12-22', 'a', '## U02 — two', '', 'b', '');
    assert.deepEqual(changedVariants(committed, doc('2026-12-24', 'a')), ['U02'], 'only what the share does not have');
    assert.deepEqual(changedVariants(committed, doc('2026-12-24', 'x')), ['U01', 'U02']);
  });
});
