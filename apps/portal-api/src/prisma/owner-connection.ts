// SPDX-License-Identifier: AGPL-3.0-or-later
import { Client } from 'pg';

import { isMultiTenant } from '../common/tenancy.js';

/**
 * The table owner's connection, for the few jobs that change tables or
 * need the owner's rights: partition maintenance, pg_dump and
 * pg_restore, and the collation refresh at upgrade. Neither restricted
 * login (app, system) can do these. Run-time index DDL does not need this
 * connection: it runs in owner-rights functions (RB-06 step 7), and the old
 * per-item feature tables are off in multi mode.
 *
 * Self-hosted installs have one login, so `MIGRATE_DATABASE_URL` is
 * optional there and `DATABASE_URL` is used. In `multi` mode
 * `DATABASE_URL` is the app login, so falling back to it would run the
 * job as a login that fails on the first statement; the variable is
 * required and its absence is named.
 */
export function ownerDatabaseUrl(
  multi: boolean,
  get: (name: string) => string | undefined = (name) => process.env[name],
): string {
  const owner = get('MIGRATE_DATABASE_URL')?.trim();
  if (owner) return owner;
  if (multi) {
    throw new Error(
      'MIGRATE_DATABASE_URL must be set in multi mode. This job needs the table owner login; ' +
        'DATABASE_URL is the restricted app login there.',
    );
  }
  const fallback = get('DATABASE_URL')?.trim();
  if (!fallback) throw new Error('DATABASE_URL is not set.');
  return fallback;
}

/** `ownerDatabaseUrl` for the running process's mode and environment. */
export function currentOwnerDatabaseUrl(
  get?: (name: string) => string | undefined,
): string {
  return ownerDatabaseUrl(isMultiTenant(), get);
}

/** Remove Prisma's `?schema=` parameter, which libpq-style clients reject. */
export function libpqUrl(url: string): string {
  const u = new URL(url);
  u.searchParams.delete('schema');
  return u.toString();
}

/**
 * Open a one-off connection as the table owner, run `fn`, close it.
 * For work that cannot go through the Prisma pool: partition
 * maintenance (`CALL` commits between steps, so it needs its own
 * connection and no transaction) and table changes.
 */
export async function withOwnerClient<T>(
  fn: (client: Client) => Promise<T>,
  url: string = currentOwnerDatabaseUrl(),
): Promise<T> {
  const client = new Client({ connectionString: libpqUrl(url) });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}
