// What a command reads: the rows that every table has given while the command ran, to scans and through its indexes, as
// PostgreSQL counts them in the command's transaction. There is no clock here: a time would say how fast this computer is.

import type pg from 'pg';
import type { Command, KernelOptions } from '../../modules/finance/kernel.ts';

const ROWS = `
  SELECT c.relname AS name,
         (pg_stat_get_xact_tuples_returned(c.oid)
          + coalesce((SELECT sum(pg_stat_get_xact_tuples_returned(i.indexrelid)) FROM pg_index i WHERE i.indrelid = c.oid), 0))::float8 AS rows
    FROM pg_class c WHERE c.relnamespace = 'vr'::regnamespace AND c.relkind = 'r'`;

/** The most rows of each table that each command of a merchant has read at once. */
export class Reads {
  counting = false;
  readonly commands = new Set<Command>();
  readonly most = new Map<string, number>();
  private readonly before = new WeakMap<pg.PoolClient, Map<string, number>>();
  /** For every login of the merchant. */
  readonly options: KernelOptions = {
    beforeCommand: async (c) => { if (this.counting) this.before.set(c, await this.rows(c)); },
    beforeCommit: async (c, command) => {
      if (!this.counting) return;
      await c.query('SET CONSTRAINTS ALL IMMEDIATE'); // what is checked at the end counts too
      this.commands.add(command);
      const before = this.before.get(c)!;
      for (const [table, n] of await this.rows(c)) {
        const read = n - before.get(table)!;
        if (read > (this.most.get(`${command} ${table}`) ?? 0)) this.most.set(`${command} ${table}`, read);
      }
    },
  };
  private async rows(c: pg.PoolClient): Promise<Map<string, number>> {
    return new Map((await c.query<{ name: string; rows: number }>(ROWS)).rows.map((r) => [r.name, r.rows]));
  }
}
