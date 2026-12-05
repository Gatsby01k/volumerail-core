// One-time cluster bootstrap, run by the database superuser before any migration:
//
//   vr_owner            NOLOGIN; owns every kernel object. Nobody logs in as the owner.
//   vr_migrator         LOGIN; may SET ROLE vr_owner (no inherited privileges) to apply migrations.
//   vr_rt_<purpose>     NOLOGIN purpose groups; runtime logins are members of exactly one.
//
// The database belongs to vr_owner, PUBLIC loses every database privilege, and the default
// `public` schema is dropped so nothing can be created outside the kernel schemas.

import pg from 'pg';
import { scramVerifier } from './scram.ts';

export const PURPOSES = ['api', 'gateway', 'evidence', 'reconciliation', 'operations', 'finance', 'provisioning'] as const;
export type Purpose = (typeof PURPOSES)[number];
export const purposeGroup = (p: Purpose): string => `vr_rt_${p}`;

export interface ServerTarget {
  host: string;
  port: number;
  superuser: string;
  superPassword: string;
}

export interface BootstrapTarget extends ServerTarget {
  database: string;
  migratorPassword: string;
}

const HEX = /^[0-9a-f]{32,128}$/;
const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

function identifier(name: string): string {
  if (!IDENT.test(name)) throw new Error('database name must be a simple identifier');
  return name;
}

/** Database-level access: PUBLIC loses every privilege; the migrator and purpose groups may connect.
 *  A database copied with CREATE DATABASE … TEMPLATE does not inherit this, so copies need it too. */
export function databaseAccessSql(database: string): string {
  const db = identifier(database);
  return `REVOKE ALL ON DATABASE ${db} FROM PUBLIC;
          GRANT CONNECT ON DATABASE ${db} TO vr_migrator, ${PURPOSES.map(purposeGroup).join(', ')};`;
}

/** A new, empty kernel database owned by vr_owner. The cluster roles must already exist. */
export async function createKernelDatabase(t: ServerTarget, database: string): Promise<void> {
  const db = identifier(database);
  const server = new pg.Client({ host: t.host, port: t.port, user: t.superuser, password: t.superPassword, database: 'postgres' });
  await server.connect();
  try {
    await server.query(`CREATE DATABASE ${db} OWNER vr_owner TEMPLATE template0 ENCODING 'UTF8' LOCALE 'C'`);
  } finally {
    await server.end();
  }
  const client = new pg.Client({ host: t.host, port: t.port, user: t.superuser, password: t.superPassword, database: db });
  await client.connect();
  try {
    await client.query(`${databaseAccessSql(db)}
      DROP SCHEMA public;`);
  } finally {
    await client.end();
  }
}

export async function bootstrap(t: BootstrapTarget): Promise<void> {
  if (!HEX.test(t.migratorPassword)) throw new Error('migrator password must be generated hex');
  identifier(t.database);
  const groups = PURPOSES.map(purposeGroup);

  const server = new pg.Client({ host: t.host, port: t.port, user: t.superuser, password: t.superPassword, database: 'postgres' });
  await server.connect();
  try {
    await server.query(`
      CREATE ROLE vr_owner NOLOGIN;
      CREATE ROLE vr_migrator LOGIN NOINHERIT PASSWORD '${scramVerifier(t.migratorPassword)}';
      GRANT vr_owner TO vr_migrator WITH INHERIT FALSE, SET TRUE;
      ${groups.map((g) => `CREATE ROLE ${g} NOLOGIN;`).join('\n')}
    `);
  } finally {
    await server.end();
  }
  await createKernelDatabase(t, t.database);
}
