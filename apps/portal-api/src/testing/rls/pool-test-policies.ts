// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Test-only database setup for the connection pool tests: two login
// roles and the policies the pool tests need on item and observation
// (step 6 and the feature-row cases). The org-table policy and the three
// helper functions come from the real migration. It is applied by the
// tests to a throwaway database. No migration creates any of this file.

import { randomBytes } from 'node:crypto';

import type { Pool, PoolClient } from 'pg';

/**
 * Role names per suite. Fixed identifiers, never taken from input.
 * Each suite has its own pair so suites running side by side on one
 * server do not drop each other's roles.
 */
export const POOL_TEST_ROLES = {
  tests: { app: 'gg_tp_app', system: 'gg_tp_system' },
  ownerDdl: { app: 'gg_od_app', system: 'gg_od_system' },
  featureCurrent: { app: 'gg_fc_app', system: 'gg_fc_system' },
} as const;

export type PoolTestRoleSet = (typeof POOL_TEST_ROLES)[keyof typeof POOL_TEST_ROLES];

/** Every SQL identifier this file writes into a statement. */
const IDENTIFIER = /^[a-z_]{1,40}$/;

function ident(name: string): string {
  if (!IDENTIFIER.test(name)) throw new Error('unexpected identifier');
  return name;
}

export interface PoolTestLogins {
  appUrl: string;
  systemUrl: string;
}

function loginUrl(base: string, database: string, user: string, password: string): string {
  const url = new URL(base);
  url.username = user;
  url.password = password;
  url.pathname = `/${database}`;
  return url.toString();
}

/**
 * Create (or reset) the two login roles with fresh throwaway
 * passwords. Needs a connection that may create roles with BYPASSRLS
 * (a superuser on a test server).
 *
 * The password goes in as a bound parameter: it is placed in a session
 * setting and read back inside the server, because CREATE ROLE itself
 * cannot take parameters.
 */
export async function createPoolTestRoles(
  admin: Pool,
  baseUrl: string,
  database: string,
  roles: PoolTestRoleSet,
): Promise<PoolTestLogins> {
  const app = ident(roles.app);
  const system = ident(roles.system);
  const appPassword = randomBytes(18).toString('hex');
  const systemPassword = randomBytes(18).toString('hex');
  const client = await admin.connect();
  try {
    await client.query(`DROP ROLE IF EXISTS ${app}`);
    await client.query(`DROP ROLE IF EXISTS ${system}`);
    await client.query(`CREATE ROLE ${app} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
    await client.query(`CREATE ROLE ${system} LOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE`);
    await setPassword(client, app, appPassword);
    await setPassword(client, system, systemPassword);
  } finally {
    client.release();
  }
  return {
    appUrl: loginUrl(baseUrl, database, app, appPassword),
    systemUrl: loginUrl(baseUrl, database, system, systemPassword),
  };
}

async function setPassword(client: PoolClient, role: string, password: string): Promise<void> {
  await client.query("SELECT set_config('gg_pooltest.pw', $1, false)", [password]);
  await client.query(
    `DO $$ BEGIN
       EXECUTE format('ALTER ROLE ${ident(role)} PASSWORD %L', current_setting('gg_pooltest.pw'));
     END $$`,
  );
  await client.query("SELECT set_config('gg_pooltest.pw', '', false)");
}

export async function dropPoolTestRoles(admin: Pool, roles: PoolTestRoleSet): Promise<void> {
  await admin.query(`DROP ROLE IF EXISTS ${ident(roles.app)}`);
  await admin.query(`DROP ROLE IF EXISTS ${ident(roles.system)}`);
}

/**
 * Helper functions, as the design states them. A missing or empty
 * setting gives NULL (org and user) or 'none' (ctx), which no policy
 * branch matches.
 */
export const HELPER_FUNCTIONS_SQL = `
CREATE OR REPLACE FUNCTION gg_org_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('gratis.org_id', true), '')::uuid $$;

CREATE OR REPLACE FUNCTION gg_ctx() RETURNS text
  LANGUAGE sql STABLE
  AS $$ SELECT coalesce(nullif(current_setting('gratis.ctx', true), ''), 'none') $$;

CREATE OR REPLACE FUNCTION gg_user_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('gratis.user_id', true), '')::uuid $$;

-- Guest slot. Returns false until guest access is designed.
CREATE OR REPLACE FUNCTION gg_guest_can_read_item(item_id uuid) RETURNS boolean
  LANGUAGE sql STABLE
  AS $$ SELECT false $$;

-- The item id inside an observation scope ('data_layer:<uuid>:<layer>'),
-- or NULL for any other shape. Never raises, so a policy that calls it
-- cannot turn a bad scope into an error that names a value.
CREATE OR REPLACE FUNCTION gg_scope_item_id(scope text) RETURNS uuid
  LANGUAGE sql IMMUTABLE
  AS $$
    SELECT CASE
      WHEN substring(scope FROM 1 FOR 11) = 'data_layer:'
       AND substring(scope FROM 12 FOR 36) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN substring(scope FROM 12 FOR 36)::uuid
    END
  $$;
`;

/**
 * observation, writes only: every read is allowed (reads keep their
 * indexes), but a row can only be written, changed or deleted in a
 * layer whose item belongs to the stamped org. No new column: the
 * item is found from the scope. The item lookup itself runs under the
 * item policy, so another org's private item is not found at all.
 */
export const OBSERVATION_WRITES_ONLY_SQL = `
ALTER TABLE observation ENABLE ROW LEVEL SECURITY;
CREATE POLICY observation_read_all ON observation FOR SELECT USING (true);
CREATE POLICY observation_insert_own ON observation FOR INSERT
  WITH CHECK (EXISTS (
    SELECT 1 FROM item i
    WHERE i.id = gg_scope_item_id(scope) AND i.org_id = (SELECT gg_org_id())
  ));
CREATE POLICY observation_update_own ON observation FOR UPDATE
  USING (EXISTS (
    SELECT 1 FROM item i
    WHERE i.id = gg_scope_item_id(scope) AND i.org_id = (SELECT gg_org_id())
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM item i
    WHERE i.id = gg_scope_item_id(scope) AND i.org_id = (SELECT gg_org_id())
  ));
CREATE POLICY observation_delete_own ON observation FOR DELETE
  USING (EXISTS (
    SELECT 1 FROM item i
    WHERE i.id = gg_scope_item_id(scope) AND i.org_id = (SELECT gg_org_id())
  ));
`;

/** Remove the observation policies. */
export const OBSERVATION_NO_POLICY_SQL = `
DROP POLICY IF EXISTS observation_read_all ON observation;
DROP POLICY IF EXISTS observation_insert_own ON observation;
DROP POLICY IF EXISTS observation_update_own ON observation;
DROP POLICY IF EXISTS observation_delete_own ON observation;
DROP TRIGGER IF EXISTS observation_fill_org ON observation;
ALTER TABLE observation DISABLE ROW LEVEL SECURITY;
`;

/** Grants both roles need on the tables the pool tests touch. */
export function grantsSql(roles: PoolTestRoleSet): string {
  const both = `${ident(roles.app)}, ${ident(roles.system)}`;
  return `
GRANT USAGE ON SCHEMA public TO ${both};
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${both};
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${both};
GRANT EXECUTE ON FUNCTION gg_org_id(), gg_ctx(), gg_user_id(),
  gg_guest_can_read_item(uuid), gg_scope_item_id(text) TO ${both};
-- What create-db-roles.sh revokes again after its blanket grant: only the
-- feature_current functions write those tables, and the partitions cannot
-- be read at all. Skipped where the migrations were not applied.
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT c.relname FROM pg_class c
            WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
              AND c.relname IN ('feature_current', 'feature_current_scope') LOOP
    EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.%I FROM ${ident(roles.app)}, ${ident(roles.system)}', t);
  END LOOP;
  FOR t IN SELECT c.relname FROM pg_class c
            WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
              AND starts_with(c.relname, 'feature_current_p') LOOP
    EXECUTE format('REVOKE ALL ON public.%I FROM ${ident(roles.app)}, ${ident(roles.system)}', t);
  END LOOP;
END
$$;
`;
}

/**
 * Functions, grants and the observation example policies. Run as the
 * owner. The item policy is the real one, from the step 6 migration.
 */
export async function applyPoolTestPolicies(owner: Pool, roles: PoolTestRoleSet): Promise<void> {
  // The migrations already hold the three helper functions and the real
  // policies, item's among them; this adds the guest and scope helpers only.
  await owner.query(HELPER_FUNCTIONS_SQL);
  await owner.query(grantsSql(roles));
  await owner.query(OBSERVATION_WRITES_ONLY_SQL);
}
