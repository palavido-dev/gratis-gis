// SPDX-License-Identifier: AGPL-3.0-or-later
import { Client } from 'pg';

/**
 * Which database login a connection string is for.
 *
 * - `app`: serves requests. Row-level security applies to it, so it
 *   must not own the tables, be a superuser, or bypass the policies.
 * - `system`: work with no single organization. It bypasses
 *   row-level security on purpose, but it must still not own the
 *   tables or be a superuser, so it cannot change the schema.
 */
export type DbRoleKind = 'app' | 'system';

export interface DbRoleFacts {
  role: string;
  superuser: boolean;
  bypassRls: boolean;
  /** Number of tables in the public schema this role owns. */
  ownedTables: number;
}

export interface QueryableDb {
  query(sql: string): Promise<{ rows: Array<Record<string, unknown>> }>;
}

const FACTS_SQL = `
SELECT r.rolname AS role,
       r.rolsuper AS superuser,
       r.rolbypassrls AS bypass_rls,
       (SELECT count(*)::int
          FROM pg_class c
         WHERE c.relnamespace = 'public'::regnamespace
           AND c.relkind IN ('r', 'p')
           AND c.relowner = r.oid) AS owned_tables
  FROM pg_roles r
 WHERE r.rolname = current_user`;

/** What the connected login is, read from the server. */
export async function readDbRoleFacts(db: QueryableDb): Promise<DbRoleFacts> {
  const { rows } = await db.query(FACTS_SQL);
  const row = rows[0];
  if (!row) throw new Error('Could not read the database role of this connection.');
  return {
    role: String(row.role),
    superuser: row.superuser === true,
    bypassRls: row.bypass_rls === true,
    ownedTables: Number(row.owned_tables ?? 0),
  };
}

/** Problems with a login for its kind, as plain sentences. Empty when it is fine. */
export function dbRoleProblems(kind: DbRoleKind, facts: DbRoleFacts): string[] {
  const problems: string[] = [];
  if (facts.superuser) problems.push('it is a superuser, which skips every row-level check');
  if (facts.ownedTables > 0) {
    problems.push(
      `it owns ${facts.ownedTables} table(s), and table owners skip row-level security`,
    );
  }
  if (kind === 'app' && facts.bypassRls) problems.push('it has BYPASSRLS');
  if (kind === 'system' && !facts.bypassRls) {
    problems.push('it lacks BYPASSRLS, so system work would see no rows once policies are on');
  }
  return problems;
}

/** Name of the variable that holds the login, for the error text. */
const URL_VARIABLE: Record<DbRoleKind, string> = {
  app: 'DATABASE_URL',
  system: 'SYSTEM_DATABASE_URL',
};

/**
 * Throw when the connected login is wrong for its kind. The message
 * says what to change. Used at boot in `multi` mode only.
 */
export async function assertDbRole(kind: DbRoleKind, db: QueryableDb): Promise<DbRoleFacts> {
  const facts = await readDbRoleFacts(db);
  const problems = dbRoleProblems(kind, facts);
  if (problems.length > 0) {
    throw new Error(
      `Refusing to start: ${URL_VARIABLE[kind]} connects as "${facts.role}", ` +
        `the ${kind} login must not be used like this because ${problems.join('; and ')}. ` +
        'Create the restricted logins with infra/postgres/create-db-roles.sh and point ' +
        `${URL_VARIABLE[kind]} at the ${kind} login. The owner login is for migrations and backups only.`,
    );
  }
  return facts;
}

/**
 * The connection string for system work.
 *
 * In `single` mode there is one login and it is used for everything,
 * so this is `DATABASE_URL`. In `multi` mode it must be set apart in
 * `SYSTEM_DATABASE_URL`; falling back to the app login would hand the
 * work an empty view of every table once policies are on.
 */
export function systemDatabaseUrl(
  multi: boolean,
  env: Record<string, string | undefined> = process.env,
): string {
  const system = env.SYSTEM_DATABASE_URL?.trim();
  if (multi) {
    if (!system) {
      throw new Error(
        'SYSTEM_DATABASE_URL must be set in multi mode. System work (sign-in lookups, ' +
          'job claims, credential rekeying) cannot run as the app login.',
      );
    }
    return system;
  }
  const fallback = system || env.DATABASE_URL?.trim();
  if (!fallback) throw new Error('DATABASE_URL must be set.');
  return fallback;
}

/**
 * Open a one-off connection from a URL, check the login is right for
 * its kind, and close it. For offline scripts that open their own
 * connection (for example the credential rekey).
 */
export async function assertDbRoleForUrl(kind: DbRoleKind, url: string): Promise<DbRoleFacts> {
  // libpq-style clients reject Prisma's ?schema= parameter.
  const u = new URL(url);
  u.searchParams.delete('schema');
  const client = new Client({ connectionString: u.toString() });
  await client.connect();
  try {
    return await assertDbRole(kind, client);
  } finally {
    await client.end();
  }
}
