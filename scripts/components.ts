// What the kernel is built from and runs on. docs/components.json lists every component with its license, and this
// compares the list with what the repository names: package-lock.json, package.json, the workflow and the image of
// scripts/db.ts. It also writes the list as a software bill of materials (CycloneDX 1.6) for the evidence of a verification.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IMAGE } from './db.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

interface Component { version: string; license: string; for: string; commit?: string }
export interface Listed {
  licenses: Record<string, { asks: string; says: string }>;
  runtime: Record<'node' | 'postgres', Component>;
  packages: Record<string, Component>;
  actions: Record<string, Component & { commit: string }>;
}
interface Locked { version: string; resolved?: string; integrity?: string; license?: string; dev?: boolean; hasInstallScript?: boolean }

/** What the repository names. A test changes one of them and sees what is said. */
export interface Named {
  listed: Listed;
  manifest: { dependencies: Record<string, string>; devDependencies: Record<string, string> };
  lock: Record<string, Locked>;
  workflow: string;
  image: string;
}

const read = (path: string): string => readFileSync(resolve(ROOT, path), 'utf8');
const json = <T>(path: string): T => JSON.parse(read(path)) as T;

export function named(): Named {
  const { packages } = json<{ packages: Record<string, Locked> }>('package-lock.json');
  const { '': _, ...lock } = packages;
  return {
    listed: json<Listed>('docs/components.json'),
    manifest: json<Named['manifest']>('package.json'),
    lock,
    workflow: read('.github/workflows/verify.yml'),
    image: IMAGE,
  };
}

const nameOf = (path: string): string => path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);

/** Everything in which the list and the repository differ, and everything that is not pinned. */
export function problems({ listed, manifest, lock, workflow, image }: Named): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const [path, p] of Object.entries(lock)) {
    const name = nameOf(path);
    seen.add(name);
    const known = listed.packages[name];
    if (!known) found.push(`${name} ${p.version} is not on the list`);
    else if (known.version !== p.version) found.push(`${name} is ${p.version}, and the list has ${known.version}`);
    if (known && known.license !== p.license) found.push(`${name} is under ${p.license ?? 'no license'}, and the list has ${known.license}`);
    if (!p.resolved?.startsWith('https://registry.npmjs.org/')) found.push(`${name} does not come from the registry`);
    if (!/^sha512-[A-Za-z0-9+/]{86}==$/.test(p.integrity ?? '')) found.push(`${name} has no digest`);
    if (p.hasInstallScript) found.push(`${name} runs a program when it is installed`);
  }
  for (const name of Object.keys(listed.packages)) if (!seen.has(name)) found.push(`${name} is on the list and not installed`);
  for (const [name, version] of Object.entries({ ...manifest.dependencies, ...manifest.devDependencies })) {
    if (!/^\d+\.\d+\.\d+$/.test(version)) found.push(`${name} may be any version that fits ${version}`);
  }

  const used = new Set<string>();
  for (const [, action, ref] of workflow.matchAll(/^\s*(?:- )?uses: ([^@\s]+)@(\S+)/gm)) {
    used.add(action!);
    const known = listed.actions[action!];
    if (!known) found.push(`${action} is not on the list`);
    else if (known.commit !== ref) found.push(`${action} is taken at ${ref}, and the list has ${known.commit}`);
  }
  for (const action of Object.keys(listed.actions)) if (!used.has(action)) found.push(`${action} is on the list and not used`);
  const node = /node-version: (\S+)/.exec(workflow)?.[1];
  if (node !== listed.runtime.node.version) found.push(`the workflow runs Node ${node}, and the list has ${listed.runtime.node.version}`);
  if (!/@sha256:[0-9a-f]{64}$/.test(image)) found.push(`the image ${image} is not pinned by its digest`);

  for (const [name, c] of Object.entries({ ...listed.runtime, ...listed.packages, ...listed.actions })) {
    if (!listed.licenses[c.license]) found.push(`${name} is under ${c.license}, which nobody has allowed`);
  }
  return found;
}

/** The PostgreSQL that a run used: the image, or local binaries and the digest of the server. */
export interface Server { version: string; image?: string; sha256?: string }

/** In what a run differed from the list. The packages cannot: they are the ones of the lockfile. */
export const otherThanListed = ({ listed: { runtime } }: Named, server?: Server): string[] => [
  ...(process.version === `v${runtime.node.version}` ? [] : [`Node ${process.version}`]),
  ...(!server || server.version === runtime.postgres.version ? [] : [`PostgreSQL ${server.version}`]),
];

/** What a run was made of: the packages that are installed, and the Node and the PostgreSQL that it really had. */
export function billOfMaterials({ listed, lock }: Named, at: string, server?: Server): object {
  const licenses = (id: string) => [{ license: { id } }];
  const packages = Object.entries(lock).map(([path, p]) => {
    const name = nameOf(path);
    const purl = `pkg:npm/${name.replace('@', '%40')}@${p.version}`;
    return {
      type: 'library', 'bom-ref': purl, name, version: p.version, scope: p.dev ? 'excluded' : 'required',
      ...(p.integrity?.startsWith('sha512-')
        ? { hashes: [{ alg: 'SHA-512', content: Buffer.from(p.integrity.slice('sha512-'.length), 'base64').toString('hex') }] } : {}),
      ...(p.license ? { licenses: licenses(p.license) } : {}), purl,
    };
  });
  const node = process.version.slice(1);
  const digest = server?.image?.split('@')[1];
  const postgres = server && {
    type: 'platform', 'bom-ref': 'postgres', name: 'postgres', version: server.version, scope: 'required',
    ...(server.sha256 ? { hashes: [{ alg: 'SHA-256', content: server.sha256 }] } : {}),
    licenses: licenses(listed.runtime.postgres.license),
    purl: digest ? `pkg:oci/postgres@${encodeURIComponent(digest)}` : `pkg:generic/postgresql@${server.version}`,
  };
  return {
    bomFormat: 'CycloneDX', specVersion: '1.6', version: 1,
    metadata: { timestamp: at, component: { type: 'application', 'bom-ref': 'volumerail-core', name: 'volumerail-core' } },
    components: [
      ...(postgres ? [postgres] : []),
      { type: 'platform', 'bom-ref': 'node', name: 'node', version: node, scope: 'required', licenses: licenses(listed.runtime.node.license),
        purl: `pkg:generic/node@${node}` },
      ...packages,
    ],
  };
}
