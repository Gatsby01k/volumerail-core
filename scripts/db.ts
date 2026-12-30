// Disposable local PostgreSQL 18 for the kernel tests.
//
//   node scripts/db.ts up     fresh server (replaces any previous one), bootstrap, migrate
//   node scripts/db.ts down   stop it and delete its data
//
// Two engines, chosen by the environment:
//   docker (default)            postgres:18-alpine container, pinned by digest; data in tmpfs
//   native (VR_PG_BIN=<dir>)    local PostgreSQL 18 binaries (initdb, pg_ctl, postgres); data on a
//                               macOS RAM disk, detached by `down`
//
// Either way the server listens only on 127.0.0.1, keeps its data in memory and is removed by
// `down` / `verify`. Generated passwords live in .tmp/pg.json (git-ignored, mode 600); they are
// never passed on a command line. The server logs errors and warnings but no statement
// parameters; `verify` keeps that log, redacted, as evidence.
// Nothing here can reach a provider or move money: it is a database for tests.

import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { dirname, join, resolve } from 'node:path';
import pg from 'pg';
import { bootstrap } from '../db/bootstrap.ts';
import { migrate } from '../db/migrate.ts';
import { redact } from '../modules/redaction/redact.ts';
import { STATE_FILE, readState, type DbState, type Engine } from './state.ts';

export const CONTAINER = 'volumerail-core-pg';
// The tag names the release line; the digest (the multi-platform OCI index, resolved 2026-12-05)
// fixes the exact build, and Docker checks the pulled content against it. To move to a newer
// build, resolve the tag's current digest (`docker buildx imagetools inspect postgres:18-alpine`)
// and record the change in docs/EVIDENCE.md.
export const IMAGE = 'postgres:18-alpine@sha256:0115267ab5a509022df9319c77be365cef335adb71556c75f60f5360ee247e71';
export const HOST = '127.0.0.1';
export const PORT = 55432;
export const DATABASE = 'volumerail';
const RAM_DISK_BYTES = 1024 * 1024 * 1024;
// The data lives in memory of that size. PostgreSQL would let its write-ahead log grow to half of it before a
// checkpoint, and copies of a database with a long history need the room.
const WAL_LIMIT = 'max_wal_size=128MB';
/** A session may keep a thousand files open. The sessions of the tests together would use up what the whole computer may open. */
const FILES_LIMIT = 'max_files_per_process=64';
// Errors and warnings only; never statement text with parameters or bind values. Times in UTC,
// so the log does not reveal the machine's time zone.
const LOGGING = ['log_min_messages=warning', 'log_statement=none', 'log_parameter_max_length=0',
  'log_parameter_max_length_on_error=0', 'log_timezone=UTC'];

export { STATE_FILE, readState, type DbState, type Engine } from './state.ts';

function tryReadState(): DbState | undefined {
  try {
    return readState(STATE_FILE);
  } catch {
    return undefined;
  }
}

function writeState(state: DbState): void {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  chmodSync(STATE_FILE, 0o600);
}

function run(cmd: string, args: string[], input?: string, env?: NodeJS.ProcessEnv): string {
  try {
    return execFileSync(cmd, args, {
      encoding: 'utf8', input, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    // The command's own output only: the error's message would repeat the whole argument list.
    const e = err as { stderr?: string; stdout?: string; status?: number | null };
    throw new Error(redact(`${cmd} ${args[0] ?? ''} failed: ${(e.stderr || e.stdout || `exit ${e.status ?? '?'}`).trim()}`));
  }
}

// ---------------------------------------------------------------------------------------------
// docker engine

function docker(args: string[], env?: NodeJS.ProcessEnv): string {
  return run('docker', args, undefined, env);
}

export function containerExists(): boolean {
  try {
    return docker(['ps', '-a', '--filter', `name=^/${CONTAINER}$`, '--format', '{{.Names}}']) === CONTAINER;
  } catch {
    return false;
  }
}

function upDocker(state: DbState): void {
  state.image = IMAGE;
  docker([
    'run', '-d', '--name', CONTAINER,
    '-p', `${HOST}:${PORT}:5432`,
    '--tmpfs', '/var/lib/postgresql:rw,size=1g',
    '--shm-size', '256m',
    // The value comes from this process's environment, not from the command line.
    '-e', 'POSTGRES_PASSWORD',
    // The same cluster settings as the native engine's initdb.
    '-e', 'POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 --auth-local=scram-sha-256 --encoding=UTF8 --locale=C',
    IMAGE,
    '-c', 'max_connections=300',
    '-c', FILES_LIMIT,
    '-c', WAL_LIMIT,
    ...LOGGING.flatMap((setting) => ['-c', setting]),
    '-c', 'lock_timeout=0',
  ], { POSTGRES_PASSWORD: state.superPassword });
}

// ---------------------------------------------------------------------------------------------
// native engine (macOS)

interface DiskInfo {
  BusProtocol?: string;
  VirtualOrPhysical?: string;
  TotalSize?: number;
  Content?: string;
  WholeDisk?: boolean;
  VolumeName?: string;
}

function diskInfo(device: string): DiskInfo {
  const xml = run('diskutil', ['info', '-plist', device]);
  return JSON.parse(run('plutil', ['-convert', 'json', '-o', '-', '-'], xml)) as DiskInfo;
}

function isDevice(device: string): boolean {
  return /^\/dev\/disk\d+$/.test(device);
}

// A RAM disk this run may format or detach: a virtual disk image of exactly our size that is
// either still blank or carries this run's volume name. Anything else is left alone.
function isOurRamDisk(info: DiskInfo, volume: string | undefined): boolean {
  return (
    info.BusProtocol === 'Disk Image' &&
    info.VirtualOrPhysical === 'Virtual' &&
    info.TotalSize === RAM_DISK_BYTES &&
    (info.Content === '' || (volume !== undefined && info.VolumeName === volume))
  );
}

function detachRamDisk(device: string, volume: string | undefined): void {
  if (!isDevice(device)) return;
  let info: DiskInfo;
  try {
    info = diskInfo(device);
  } catch {
    return; // already gone
  }
  if (!isOurRamDisk(info, volume)) {
    console.warn(`left ${device} attached: it is not this run's RAM disk`);
    return;
  }
  try {
    run('hdiutil', ['detach', device]);
  } catch {
    run('hdiutil', ['detach', '-force', device]);
  }
}

function nativeBin(binDir: string, name: 'initdb' | 'pg_ctl' | 'postgres'): string {
  const path = join(binDir, name);
  if (!existsSync(path)) throw new Error(`${path} not found: VR_PG_BIN must name a PostgreSQL 18 bin directory`);
  return path;
}

function assertPortFree(host: string, port: number): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const server = net.createServer();
    server.once('error', (err: NodeJS.ErrnoException) => reject(new Error(`${host}:${port} is not free (${err.code})`)));
    server.listen(port, host, () => server.close(() => resolvePromise()));
  });
}

async function upNative(state: DbState): Promise<void> {
  const binDir = resolve(process.env.VR_PG_BIN!);
  const initdb = nativeBin(binDir, 'initdb');
  const pgCtl = nativeBin(binDir, 'pg_ctl');
  const version = run(nativeBin(binDir, 'postgres'), ['--version']);
  if (!/\(PostgreSQL\) 18\./.test(version)) throw new Error(`PostgreSQL 18 required, found: ${version}`);
  await assertPortFree(state.host, state.port);

  const volume = `vrpg${randomBytes(4).toString('hex')}`;
  const device = run('hdiutil', ['attach', '-nomount', `ram://${RAM_DISK_BYTES / 512}`]);
  if (!isDevice(device)) throw new Error(`unexpected hdiutil output: ${JSON.stringify(device)}`);
  Object.assign(state, { binDir, ramDisk: device, ramVolume: volume });
  writeState(state); // from here on `down` can clean up, whatever fails next
  if (!isOurRamDisk(diskInfo(device), undefined)) throw new Error(`refusing to format ${device}: not a blank RAM disk`);
  run('diskutil', ['erasevolume', 'HFS+', volume, device]);
  const mount = `/Volumes/${volume}`;
  if (!existsSync(mount)) throw new Error(`RAM disk is not mounted at ${mount}`);

  state.dataDir = join(mount, 'data');
  writeState(state);
  const pwfile = join(mount, 'superuser.pw');
  writeFileSync(pwfile, `${state.superPassword}\n`, { mode: 0o600 });
  try {
    run(initdb, ['-D', state.dataDir, '-U', state.superuser, `--pwfile=${pwfile}`, '-A', 'scram-sha-256',
      '-E', 'UTF8', '--locale=C', '--no-instructions']);
  } finally {
    rmSync(pwfile, { force: true });
  }
  const options = [
    `-c listen_addresses=${state.host}`,
    `-c port=${state.port}`,
    `-c unix_socket_directories=${mount}`,
    '-c max_connections=300',
    `-c ${FILES_LIMIT}`,
    `-c ${WAL_LIMIT}`,
    ...LOGGING.map((setting) => `-c ${setting}`),
    '-c lock_timeout=0',
  ].join(' ');
  run(pgCtl, ['-D', state.dataDir, '-l', join(mount, 'server.log'), '-w', '-t', '60', '-o', options, 'start']);
}

function downNative(state: DbState): void {
  if (state.binDir && state.dataDir && existsSync(join(state.dataDir, 'postmaster.pid'))) {
    try {
      run(join(state.binDir, 'pg_ctl'), ['-D', state.dataDir, '-m', 'immediate', '-w', '-t', '30', 'stop']);
    } catch (err) {
      console.warn(String(err));
    }
  }
  if (state.ramDisk) detachRamDisk(state.ramDisk, state.ramVolume);
  console.log(`stopped PostgreSQL and removed RAM disk ${state.ramDisk ?? ''}`.trim());
}

// ---------------------------------------------------------------------------------------------

export function serverRunning(): boolean {
  const state = tryReadState();
  if (!state) return false;
  if (state.engine === 'native') return Boolean(state.dataDir && existsSync(join(state.dataDir, 'postmaster.pid')));
  return containerExists();
}

/** The server's log so far (errors and warnings), or undefined if it cannot be read. */
export function serverLog(state: DbState): string | undefined {
  try {
    if (state.engine === 'native') {
      return state.dataDir ? readFileSync(join(dirname(state.dataDir), 'server.log'), 'utf8') : undefined;
    }
    const r = spawnSync('docker', ['logs', CONTAINER], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    return r.status === 0 ? `${r.stdout}${r.stderr}` : undefined;
  } catch {
    return undefined;
  }
}

export function down(): void {
  const state = tryReadState();
  if (state?.engine === 'native') {
    downNative(state);
  } else if (containerExists()) {
    docker(['rm', '-f', '-v', CONTAINER]);
    console.log(`removed container ${CONTAINER}`);
  }
  rmSync(STATE_FILE, { force: true });
}

async function waitForServer(state: DbState, timeoutMs = 90_000): Promise<Pick<DbState, 'serverVersion' | 'compiles'>> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    const client = new pg.Client({
      host: state.host, port: state.port, user: state.superuser, password: state.superPassword,
      database: 'postgres', connectionTimeoutMillis: 2_000,
    });
    try {
      await client.connect();
      const r = await client.query<{ v: string; jit: boolean }>("SELECT current_setting('server_version') AS v, pg_jit_available() AS jit");
      await client.end();
      return { serverVersion: r.rows[0]?.v ?? 'unknown', compiles: r.rows[0]?.jit };
    } catch (err) {
      last = err;
      await client.end().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  throw new Error(`PostgreSQL did not become ready: ${String(last)}`);
}

export async function up(): Promise<DbState> {
  down();
  const engine: Engine = process.env.VR_PG_BIN ? 'native' : 'docker';
  const state: DbState = {
    host: HOST,
    port: PORT,
    database: DATABASE,
    superuser: 'postgres',
    superPassword: randomBytes(24).toString('hex'),
    migratorPassword: randomBytes(24).toString('hex'),
    engine,
  };
  try {
    if (engine === 'native') await upNative(state);
    else upDocker(state);
    Object.assign(state, await waitForServer(state));
    writeState(state);
    await bootstrap(state);
    const applied = await migrate({
      host: state.host, port: state.port, database: state.database, user: 'vr_migrator', password: state.migratorPassword,
    });
    console.log(`PostgreSQL ${state.serverVersion} on ${HOST}:${PORT} (${engine === 'native' ? 'RAM disk' : 'tmpfs'}), `
      + `${state.compiles ? 'which compiles costly queries' : 'without a compiler for queries'}; applied ${applied.applied.length} migrations`);
    return state;
  } catch (err) {
    down();
    throw err;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cmd = process.argv[2];
  if (cmd === 'up') {
    await up();
  } else if (cmd === 'down') {
    down();
  } else {
    console.error('usage: node scripts/db.ts up|down');
    process.exit(2);
  }
}
