// What the kernel is built from is written down, with its license, and is what the repository installs. The foundation
// asks the CI for "pinned supported runtime/dependencies and lockfiles; license/advisory review for actual
// binary/components; secret scan; SBOM/provenance".

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { billOfMaterials, named, problems, type Named } from '../../scripts/components.ts';

const root = new URL('../../', import.meta.url);

describe('what the kernel is built from', () => {
  test('every package, every action, Node and PostgreSQL are on the list, pinned, under a license that is allowed', () => {
    assert.deepEqual(problems(named()), []);
  });

  test('each installed package is the version on the list and brings its license in its own words', () => {
    const { listed, lock } = named();
    for (const [path, p] of Object.entries(lock)) {
      const dir = new URL(`${path}/`, root);
      const files = readdirSync(dir);
      const text = (name: string): string => readFileSync(new URL(name, dir), 'utf8').replace(/\s+/g, ' ');
      assert.equal((JSON.parse(text('package.json')) as { version: string }).version, p.version, path);
      // Two packages have no file for it and quote it in their README.
      const file = files.find((f) => /^licen[cs]e/i.test(f)) ?? files.find((f) => /^readme/i.test(f))!;
      const { says } = listed.licenses[p.license!]!;
      assert.ok(text(file).includes(says), `${path}/${file} does not say: ${says}`);
    }
  });

  test('a component that nobody has listed, another version, license or source, and whatever is not pinned are noticed', () => {
    const changed = (change: (n: Named) => void): string[] => {
      const n = structuredClone(named());
      change(n);
      return problems(n);
    };
    const split2 = (n: Named) => n.lock['node_modules/split2']!;
    const cases: [change: (n: Named) => void, said: RegExp][] = [
      [(n) => { n.lock['node_modules/pg/node_modules/left-pad'] = { ...split2(n), version: '1.3.0' }; }, /^left-pad 1\.3\.0 is not on the list$/],
      [(n) => { split2(n).version = '4.2.1'; }, /^split2 is 4\.2\.1, and the list has 4\.2\.0$/],
      [(n) => { split2(n).license = 'GPL-3.0-only'; }, /^split2 is under GPL-3\.0-only, and the list has ISC$/],
      [(n) => { delete split2(n).license; }, /^split2 is under no license/],
      [(n) => { split2(n).resolved = 'https://example.com/split2.tgz'; }, /^split2 does not come from the registry$/],
      [(n) => { split2(n).integrity = 'sha1-aaaa'; }, /^split2 has no digest$/],
      [(n) => { split2(n).hasInstallScript = true; }, /^split2 runs a program when it is installed$/],
      [(n) => { delete n.lock['node_modules/split2']; }, /^split2 is on the list and not installed$/],
      [(n) => { n.manifest.dependencies.pg = '^8.23.1'; }, /^pg may be any version that fits \^8\.23\.1$/],
      [(n) => { n.workflow = n.workflow.replace(/checkout@\S+/, 'checkout@v7'); }, /^actions\/checkout is taken at v7, and the list has 3d3c/],
      [(n) => { n.workflow += '      - uses: someone/something@v1\n'; }, /^someone\/something is not on the list$/],
      [(n) => { n.workflow = n.workflow.replaceAll('actions/upload-artifact', 'actions/checkout'); }, /^actions\/checkout is taken at cf43/],
      [(n) => { n.workflow = n.workflow.replace(/node-version: \S+/, 'node-version: 24'); }, /^the workflow runs Node 24, and the list has 24\.\d/],
      [(n) => { n.image = 'postgres:18-alpine'; }, /^the image postgres:18-alpine is not pinned by its digest$/],
      [(n) => { n.listed.packages.xtend!.license = 'WTFPL'; }, /^xtend is under MIT, and the list has WTFPL$/],
      [(n) => { n.listed.runtime.postgres.license = 'SSPL-1.0'; }, /^postgres is under SSPL-1\.0, which nobody has allowed$/],
    ];
    for (const [change, said] of cases) assert.match(changed(change)[0] ?? 'nothing', said);
  });

  test('a verification keeps the list with the PostgreSQL that it ran on: each component once, with its digest', () => {
    const n = named();
    const image = `postgres:18-alpine@sha256:${'0f'.repeat(32)}`;
    type Bom = { specVersion: string; components: { name: string; version: string; purl: string; scope: string; hashes?: { content: string }[] }[] };
    const bom = billOfMaterials(n, '2026-12-28T00:00:00Z', { version: '18.7', image }) as Bom;
    assert.equal(bom.specVersion, '1.6');
    assert.deepEqual(bom.components.map((c) => c.name).sort(), ['node', 'postgres', ...Object.keys(n.listed.packages)].sort());
    const [postgres, node] = bom.components;
    assert.deepEqual([postgres!.purl, node!.version], [`pkg:oci/postgres@sha256%3A${'0f'.repeat(32)}`, process.version.slice(1)]);
    const types = bom.components.find((c) => c.name === '@types/node')!;
    assert.deepEqual([types.purl, types.scope], [`pkg:npm/%40types/node@${types.version}`, 'excluded']);
    assert.ok(bom.components.slice(2).every((c) => /^[0-9a-f]{128}$/.test(c.hashes![0]!.content)));
    const local = billOfMaterials(n, '2026-12-28T00:00:00Z', { version: '18.7', sha256: 'ab'.repeat(32) }) as Bom;
    assert.deepEqual([local.components[0]!.purl, local.components[0]!.hashes![0]!.content], ['pkg:generic/postgresql@18.7', 'ab'.repeat(32)]);
  });
});
