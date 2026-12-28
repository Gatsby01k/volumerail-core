// A TCP proxy in front of PostgreSQL that can do one of these to a command, once:
//
//   'lose-command'  it never reaches the server, so nothing is committed;
//   'lose-answer'   the server has done it and committed, but its answer never reaches the client
//                   (the client cannot know the outcome);
//   'keep-answer'   the answer waits here until deliver(), as if the client had stopped.
//
// The kernel client sends a command as one message that commits by itself. The proxy recognises it by its query, in Parse
// ('P', int32 length, no name) or, if the command has no arguments, in a simple query ('Q', int32 length).

import net from 'node:net';

export type ProxyMode = 'pass' | 'lose-command' | 'lose-answer' | 'keep-answer';

const CALL = Buffer.from('SELECT vr_api.', 'latin1');

export function isCommand(chunk: Buffer): boolean {
  for (let i = chunk.indexOf(CALL); i !== -1; i = chunk.indexOf(CALL, i + 1)) {
    if (chunk[i - 5] === 0x51 || (chunk[i - 1] === 0 && chunk[i - 6] === 0x50)) return true;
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
  private kept: { client: net.Socket; answer: Buffer[] } | undefined;
  private answered: (() => void) | undefined;

  constructor(target: { host: string; port: number }) {
    this.target = target;
  }

  /** Arm the proxy for exactly one command. */
  arm(mode: 'lose-command' | 'lose-answer'): void {
    this.mode = mode;
  }

  /** Keep the answer to the next command. The promise ends when the server has given it. */
  keep(): Promise<void> {
    this.mode = 'keep-answer';
    return new Promise((answered) => { this.answered = answered; });
  }

  /** The client hears what was kept, and everything after it. */
  deliver(): void {
    const kept = this.kept;
    this.kept = undefined;
    for (const chunk of kept?.answer ?? []) kept!.client.write(chunk);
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
      if (this.mode !== 'pass' && isCommand(chunk)) {
        const mode = this.mode;
        this.mode = 'pass';
        this.triggered++;
        if (mode === 'keep-answer') {
          this.kept = { client, answer: [] };
        } else {
          cut = true;
          if (mode === 'lose-command') {
            client.destroy();
            upstream.destroy();
            return;
          }
          upstream.once('data', () => {
            client.destroy(); // the server answers when it has committed; the client never hears it
            setTimeout(() => upstream.destroy(), 50);
          });
        }
      }
      upstream.write(chunk);
    });
    upstream.on('data', (chunk: Buffer) => {
      if (cut) return;
      if (this.kept?.client !== client) {
        client.write(chunk);
        return;
      }
      this.kept.answer.push(chunk);
      this.answered?.();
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
