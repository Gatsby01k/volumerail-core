// A TCP proxy in front of PostgreSQL that can lose a COMMIT on purpose, once:
//
//   'drop-before-commit'  the client's COMMIT never reaches the server (the server rolls back);
//   'drop-after-commit'   the COMMIT reaches the server and completes, but its answer never
//                         reaches the client (the client cannot know the outcome).
//
// It recognises the simple-query message: 'Q', int32 length, "COMMIT\0".

import net from 'node:net';

export type ProxyMode = 'pass' | 'drop-before-commit' | 'drop-after-commit';

const COMMIT = Buffer.from('COMMIT\0', 'latin1');

export function isCommitMessage(chunk: Buffer): boolean {
  for (let i = chunk.indexOf(0x51); i !== -1; i = chunk.indexOf(0x51, i + 1)) {
    const start = i + 5;
    if (start + COMMIT.length <= chunk.length && chunk.subarray(start, start + COMMIT.length).equals(COMMIT)) return true;
  }
  return false;
}

export class CommitLossProxy {
  mode: ProxyMode = 'pass';
  triggered = 0;
  port = 0;
  private server: net.Server | undefined;
  private readonly sockets = new Set<net.Socket>();
  private readonly target: { host: string; port: number };

  constructor(target: { host: string; port: number }) {
    this.target = target;
  }

  /** Arm the proxy for exactly one lost COMMIT. */
  arm(mode: Exclude<ProxyMode, 'pass'>): void {
    this.mode = mode;
  }

  async start(): Promise<number> {
    this.server = net.createServer((client) => this.handle(client));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as net.AddressInfo).port;
    return this.port;
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  private handle(client: net.Socket): void {
    const upstream = net.connect(this.target.port, this.target.host);
    this.sockets.add(client).add(upstream);
    let cut = false;
    client.on('data', (chunk: Buffer) => {
      if (cut) return;
      if (this.mode !== 'pass' && isCommitMessage(chunk)) {
        const mode = this.mode;
        this.mode = 'pass';
        this.triggered++;
        cut = true;
        if (mode === 'drop-before-commit') {
          client.destroy();
          upstream.destroy();
          return;
        }
        upstream.write(chunk);
        upstream.once('data', () => {
          client.destroy(); // the server answered COMMIT; the client never hears it
          setTimeout(() => upstream.destroy(), 50);
        });
        return;
      }
      upstream.write(chunk);
    });
    upstream.on('data', (chunk: Buffer) => {
      if (!cut) client.write(chunk);
    });
    const close = () => {
      client.destroy();
      upstream.destroy();
      this.sockets.delete(client);
      this.sockets.delete(upstream);
    };
    client.on('error', close);
    upstream.on('error', close);
    client.on('close', () => { if (!cut) close(); });
    upstream.on('close', close);
  }
}
