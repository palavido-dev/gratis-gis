// SPDX-License-Identifier: AGPL-3.0-or-later
import { Client } from 'pg';

import { libpqUrl } from './owner-connection.js';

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
  /**
   * Number of tables in the public schema this role owns, directly or
   * through membership of the owner role. PostgreSQL skips row-level
   * security for a member of the owner role, not only for the owner.
   */
  ownedTables: number;
  /** Member of a superuser role (even with INHERIT FALSE, it can SET ROLE to it). */
  memberOfSuperuser: boolean;
  /** Member of a role that has BYPASSRLS. */
  memberOfBypassRls: boolean;
}

export interface QueryableDb {
  query(sql: string): Promise<{ rows: Array<Record<string, unknown>> }>;
}

// Membership is tested with pg_has_role(..., 'MEMBER'), which is true
// for a granted role whether or not it is inherited, because a member
// can SET ROLE to it. Comparing relowner to the login alone misses that.
const FACTS_SQL = `
SELECT r.rolname AS role,
       r.rolsuper AS superuser,
       r.rolbypassrls AS bypass_rls,
       (SELECT count(*)::int
          FROM pg_class c
         WHERE c.relnamespace = 'public'::regnamespace
           AND c.relkind IN ('r', 'p')
           AND pg_has_role(r.oid, c.relowner, 'MEMBER')) AS owned_tables,
       EXISTS (SELECT 1 FROM pg_roles s
                WHERE s.oid <> r.oid AND s.rolsuper
                  AND pg_has_role(r.oid, s.oid, 'MEMBER')) AS member_of_superuser,
       EXISTS (SELECT 1 FROM pg_roles s
                WHERE s.oid <> r.oid AND s.rolbypassrls
                  AND pg_has_role(r.oid, s.oid, 'MEMBER')) AS member_of_bypass_rls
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
    memberOfSuperuser: row.member_of_superuser === true,
    memberOfBypassRls: row.member_of_bypass_rls === true,
  };
}

/** Problems with a login for its kind, as plain sentences. Empty when it is fine. */
export function dbRoleProblems(kind: DbRoleKind, facts: DbRoleFacts): string[] {
  const problems: string[] = [];
  if (facts.superuser) problems.push('it is a superuser, which skips every row-level check');
  if (facts.memberOfSuperuser) {
    problems.push('it is a member of a superuser role, and can SET ROLE to it');
  }
  if (facts.ownedTables > 0) {
    problems.push(
      `it owns, or is a member of the role that owns, ${facts.ownedTables} table(s), and table owners skip row-level security`,
    );
  }
  if (kind === 'app' && facts.bypassRls) problems.push('it has BYPASSRLS');
  if (kind === 'app' && facts.memberOfBypassRls) {
    problems.push('it is a member of a role that has BYPASSRLS');
  }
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
 * Problems with the lock itself, as plain sentences. Empty when it is
 * on. The lock is off after infra/postgres/rls-rollback.sh, and a
 * stack left in multi mode would then serve every org's rows to the
 * app login with nothing to stop it. So multi mode refuses to start
 * unless every table that has a policy has row-level security on, and
 * at least one table is locked.
 */
export async function lockProblems(db: QueryableDb): Promise<string[]> {
  const { rows } = await db.query(`
    SELECT c.relname AS name, c.relrowsecurity AS on_,
           EXISTS (SELECT 1 FROM pg_policies p
                    WHERE p.schemaname = 'public' AND p.tablename = c.relname) AS has_policy
      FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')`);
  const problems: string[] = [];
  const locked = rows.filter((r) => r.on_ === true).length;
  if (locked === 0) problems.push('no table in the public schema has row-level security on');
  const off = rows.filter((r) => r.has_policy === true && r.on_ !== true).map((r) => String(r.name));
  if (off.length > 0) {
    problems.push(`row-level security is off on ${off.length} table(s) that have a policy: ${off.slice(0, 5).join(', ')}${off.length > 5 ? ', ...' : ''}`);
  }
  return problems;
}

/** Throw when the lock is off. Used at boot in `multi` mode only. */
export async function assertLockOn(db: QueryableDb): Promise<void> {
  const problems = await lockProblems(db);
  if (problems.length > 0) {
    throw new Error(
      `Refusing to start in multi mode: the row-level security lock is off (${problems.join('; and ')}). ` +
        'Another organization\'s rows would be readable. Switch the lock back on with ' +
        'infra/postgres/rls-rollback.sh on --yes, or set GRATIS_TENANCY back to single. ' +
        'There is no setting that skips this check.',
    );
  }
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
  const client = new Client({ connectionString: libpqUrl(url) });
  await client.connect();
  try {
    return await assertDbRole(kind, client);
  } finally {
    await client.end();
  }
}
