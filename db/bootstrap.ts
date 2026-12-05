// One-time cluster bootstrap, run by the database superuser before any migration:
//
//   vr_owner            NOLOGIN; owns every kernel object. Nobody logs in as the owner.
//   vr_migrator         LOGIN; may SET ROLE vr_owner (no inherited privileges) to apply migrations.
//   vr_rt_<purpose>     NOLOGIN purpose groups; runtime logins are members of exactly one.
//
// The database belongs to vr_owner, PUBLIC loses every database privilege, and the default
// `public` schema is dropped so nothing can be created outside the kernel schemas.

import pg from 'pg';

export const PURPOSES = ['api', 'gateway', 'evidence', 'reconciliation', 'operations', 'finance', 'provisioning'] as const;
export type Purpose = (typeof PURPOSES)[number];
export const purposeGroup = (p: Purpose): string => `vr_rt_${p}`;

export interface BootstrapTarget {
  host: string;
  port: number;
  database: string;
  superuser: string;
  superPassword: string;
  migratorPassword: string;
}

const HEX = /^[0-9a-f]{32,128}$/;
const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

export async function bootstrap(t: BootstrapTarget): Promise<void> {
  if (!HEX.test(t.migratorPassword)) throw new Error('migrator password must be generated hex');
  if (!IDENT.test(t.database)) throw new Error('database name must be a simple identifier');
  const groups = PURPOSES.map(purposeGroup);

  const server = new pg.Client({ host: t.host, port: t.port, user: t.superuser, password: t.superPassword, database: 'postgres' });
  await server.connect();
  try {
    await server.query(`
      CREATE ROLE vr_owner NOLOGIN;
      CREATE ROLE vr_migrator LOGIN NOINHERIT PASSWORD '${t.migratorPassword}';
      GRANT vr_owner TO vr_migrator WITH INHERIT FALSE, SET TRUE;
      ${groups.map((g) => `CREATE ROLE ${g} NOLOGIN;`).join('\n')}
    `);
    await server.query(`CREATE DATABASE ${t.database} OWNER vr_owner TEMPLATE template0 ENCODING 'UTF8' LOCALE 'C'`);
  } finally {
    await server.end();
  }

  const db = new pg.Client({ host: t.host, port: t.port, user: t.superuser, password: t.superPassword, database: t.database });
  await db.connect();
  try {
    await db.query(`
      REVOKE ALL ON DATABASE ${t.database} FROM PUBLIC;
      GRANT CONNECT ON DATABASE ${t.database} TO vr_migrator, ${groups.join(', ')};
      DROP SCHEMA public;
    `);
  } finally {
    await db.end();
  }
}
