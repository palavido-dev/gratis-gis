// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Checks of the database lock itself (row-level security, RB-06 step
// 5), run against the migrated, seeded database of the multi-mode
// suite:
//
// - catalog coverage: every table is locked or listed here with the
//   reason it is not, so a table added later cannot slip past;
// - behaviour: as the real app login, each locked table shows an org
//   its own rows and nothing else, whatever the connection is stamped
//   with, and refuses a write that moves a row to another org.
//
// The stamp settings are named here, in a test file. Production code
// may not name them (scripts/check-raw-sql.mjs).

import { randomUUID } from 'node:crypto';

import type { Pool } from 'pg';
import { Client } from 'pg';

import { LAYER_ID, type Fixtures } from './seed.js';

/**
 * Tables that read beyond the caller's own org on purpose, with the
 * rule. Another org's rows are visible only when they match the rule
 * and the connection carries a stamp (anything but `none`).
 */
export const PUBLIC_BRANCH: Record<string, { rule: string; where: string }> = {
  item: {
    rule: "another org's public items that are not in the trash",
    where: "access = 'public' AND deleted_at IS NULL",
  },
};

/**
 * Locked tables with no org id column: the policy compares the row's
 * own id to the stamp.
 */
export const LOCKED_BY_OWN_ID: Record<string, string> = {
  organization: 'an org reads and changes its own row; the public fields of another come from gg_org_by_slug',
};

/**
 * Locked tables the app login only reads. Owner-rights functions and
 * triggers write them, so a write by the app login must be refused outright
 * (permission denied) rather than filtered by the policy.
 */
export const READ_ONLY_FOR_APP: Record<string, string> = {
  feature_current: 'current feature rows, written by the observation triggers and gg_feature_current_* functions',
  feature_current_scope: 'which layers have current rows, written by gg_feature_current_register and the fill functions',
};

/** Tables with no org id column, each with the reason the lock does not cover it. */
export const NOT_LOCKED: Record<string, string> = {
  observation: 'feature rows stay outside the lock for reads and writes (Nov 25 decision 12); the nightly feature audit covers them',
  spatial_ref_sys: 'PostGIS reference data, shared by every org',
  system_setting: 'install-wide settings, no org',
  housekeeping_config: 'install-wide settings, no org',
  housekeeping_run: 'install-wide maintenance record, no org',
  backup_config: 'install-wide backup settings, no org',
  backup_run: 'install-wide backup record, no org',
  backup_restore: 'install-wide backup record, no org',
  backup_restore_test: 'install-wide backup record, no org',
  backup_failure_notice: 'install-wide backup record, no org',
  backup_offsite_notice: 'install-wide backup record, no org',
  osm_query_cache: 'public map data cache, shared by every org',
  notification_type_default: 'install-wide defaults, no org',
  feature_oid_scope: 'ArcGIS object id counters keyed by layer scope; child of item, deferred (decision 9)',
  feature_oid: 'ArcGIS object ids keyed by layer scope; child of item, deferred (decision 9)',
  feature_search_field: 'searchable fields keyed by layer scope; child of item, same as feature_oid',
  feature_search: 'latest searchable values keyed by layer scope; child of item, same as feature_oid. Every read is by a scope the caller was already checked for',
  featureserver_layer: 'FeatureServer layer ids; child of item, deferred (decision 9)',
  api_key: 'child of user, deferred (decision 9)',
  comment: 'child of comment_thread, deferred (decision 9)',
  comment_thread: 'child of item, deferred (decision 9)',
  feature_attachment: 'child of item, deferred (decision 9)',
  field_queue_manifest: 'child of item, deferred (decision 9)',
  group_member: 'child of group and user, deferred (decision 9)',
  item_credential: 'child of item, deferred (decision 9). Secrets are encrypted; the rekey runs as the system login',
  item_data_snapshot: 'child of item, deferred (decision 9)',
  item_share: 'child of item, deferred (decision 9)',
  notification: 'child of user, deferred (decision 9)',
  notification_preference: 'child of user, deferred (decision 9)',
  print_render_token: 'short-lived token tied to one print job; child of item, deferred (decision 9)',
  realtime_ticket: 'short-lived single-use ticket for a live connection, found by the hash of the ticket before the person\'s org is known; holds the person and map it was made for (#2472)',
  storage_upload_grant: 'short-lived upload grant keyed by object key, deferred (decision 9)',
  user_capability_override: 'child of user, deferred (decision 9)',
};

/**
 * SECURITY DEFINER functions allowed in the public schema, with the
 * reason. A function that runs with its owner's rights skips the lock
 * for whatever it reads, so each one is a hole someone chose.
 */
export const OWNER_RIGHTS_FUNCTIONS: Record<string, string> = {
  gg_org_by_id:
    'the public fields of one org by id (the state check of a public list): one id in, at most one row out, named columns only, nothing for an unstamped connection',
  gg_public_item_credits:
    'the owner name and org name of public items, for public pages that cross orgs: item ids in, rows only for public items that are not in the trash, named columns only (no email, no role), nothing for an unstamped connection',
  gg_org_by_slug:
    'the one way to read another org\'s public fields (landing page, public catalog): one slug in, at most one row out, named columns only, nothing for an unstamped connection',
  gg_memberships_for_subject:
    'which organizations one login belongs to (switcher, shared address): one token subject in, the slug and display name of each organization with a working member row out. No role, e-mail or member id; nothing for an unstamped connection or an empty subject',
  gg_org_for_custom_host:
    'which org answers at one custom hostname (request router, certificate check): one hostname in, at most one row out (org id, slug, org state), only for a domain that passed its DNS check; nothing for an unstamped connection',
  gg_org_primary_host:
    "the primary custom hostname of one org (canonical links, sitemap, robots): one org id in, at most one hostname out, only a verified or active domain that is not failing its DNS check; nothing for an unstamped connection",
  gg_custom_login_redeem:
    'opens a session at one custom host from a one-time code: code, state and host in, org id and member id out only when the code is unused, unexpired, made for that host, the domain is still verified for its org and the member is enabled; marks the code used and inserts the session in the same statement; nothing for an unstamped connection',
  gg_custom_session_member:
    'who a session cookie belongs to at one custom host: session hash, host and host org in, one member id out only when all match, the domain is still verified and the member is enabled; nothing for an unstamped connection',
  gg_custom_session_touch:
    'pushes one live session sliding expiry forward, never past its absolute limit, only when host and org match the stored session; returns true or false; nothing for an unstamped connection',
  gg_ddl_unrestricted_caller:
    'answers one yes or no for the connected login (owner, superuser or BYPASSRLS), reads no org data; helper of the two index functions',
  gg_ddl_scope_allowed:
    'answers one yes or no: may this caller change indexes for this layer scope. Reads one item row to compare its org with the stamp, returns nothing else; helper of the two index functions',
  gg_create_observation_text_index:
    'builds one trigram index on observation, which the app login cannot do itself. Takes a name, field and scope, builds the statement from checked pieces, and refuses a layer of another org and any unstamped app login. Returns only true or false',
  observation_sync_feature_current_ins:
    'trigger function: keeps feature_current in step with inserts into observation. Writes only the table the registry row names, org id read from the registry (set from the item row), never from the stamp. Takes no arguments and returns nothing',
  observation_sync_feature_current_del:
    'trigger function: after rows are deleted from observation, derives again the features whose current row was one of them. Same org rule as the insert trigger. Takes no arguments and returns nothing',
  gg_feature_current_register:
    'starts keeping one layer\'s current table: scope in, registry row out, org read from the item row, only for a layer the caller may touch (gg_ddl_scope_allowed). Returns true or false',
  gg_feature_current_fill:
    'fills one registered layer of feature_current from the log, as the owner because the app login cannot write that table. Scope in, a row count out, only for a layer the caller may touch',
  gg_feature_current_verify:
    'compares one layer of feature_current with a fresh derivation from the log and records the check. Scope in, two counts and a boolean out, only for a layer the caller may touch',
  gg_feature_current_promote_due:
    'applies versions of one layer that were dated ahead and have come due. Scope in, a row count out, only for a layer the caller may touch',
  gg_feature_current_repair:
    'makes one layer of feature_current equal the log: deletes rows whose feature is not live, corrects older versions. Scope in, a row count out, only for a layer the caller may touch',
  gg_feature_current_note_attempt:
    'records the outcome of one worker attempt (attempt count, time, error text) on one layer\'s registry row. Scope and error text in, nothing out, only for a layer the caller may touch',
  gg_feature_current_reset:
    'gives a layer the worker gave up on another go: clears its attempt count, back-off and error text on the registry row. Scope in, true or false out, only for a layer the caller may touch',
  gg_feature_current_forget:
    'removes one layer from feature_current and its registry row. Scope in, true or false out, only for a layer the caller may touch',
  gg_drop_observation_index:
    'drops one such index. Takes a name only, reads the layer scope back from the index and applies the same org check, and refuses an index on any other table. Returns only true or false',
};

/** Views allowed in the public schema (PostGIS creates two). */
export const ALLOWED_VIEWS: Record<string, string> = {
  geometry_columns: 'PostGIS catalog view; reads no org data',
  geography_columns: 'PostGIS catalog view; reads no org data',
};

type TableRow = {
  table: string;
  has_org_id: boolean;
  org_id_nullable: boolean;
  rls: boolean;
  forced: boolean;
  policies: number;
};

async function readTables(owner: Pool): Promise<TableRow[]> {
  const { rows } = await owner.query<TableRow>(`
    SELECT c.relname AS "table",
           EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid
                    AND a.attname = 'org_id' AND NOT a.attisdropped) AS has_org_id,
           COALESCE((SELECT NOT a.attnotnull FROM pg_attribute a WHERE a.attrelid = c.oid
                      AND a.attname = 'org_id' AND NOT a.attisdropped), false) AS org_id_nullable,
           c.relrowsecurity AS rls,
           c.relforcerowsecurity AS forced,
           (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
      FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace
       AND c.relkind IN ('r', 'p')
       AND NOT c.relispartition
     ORDER BY 1`);
  return rows;
}

/** Tables the lock covers, from the database: RLS on and an org id column. */
export async function lockedTables(owner: Pool): Promise<TableRow[]> {
  return (await readTables(owner)).filter((t) => t.rls && t.has_org_id);
}

/** Problems with what is locked and what is not. Empty when every table is accounted for. */
export async function catalogProblems(owner: Pool): Promise<string[]> {
  const problems: string[] = [];
  const tables = await readTables(owner);
  const names = new Set(tables.map((t) => t.table));
  for (const t of tables) {
    if (t.forced) {
      problems.push(`${t.table}: FORCE ROW LEVEL SECURITY is on. The owner must skip the lock (decision 6)`);
    }
    if (t.has_org_id) {
      if (!t.rls) {
        problems.push(`${t.table}: has an org id and no row-level security. Lock it, or list it in NOT_LOCKED with the reason`);
      } else if (t.policies === 0) {
        problems.push(`${t.table}: row-level security is on with no policy, so the app login sees nothing`);
      }
    } else if (t.table in LOCKED_BY_OWN_ID) {
      if (!t.rls || t.policies === 0) {
        problems.push(`${t.table}: must be locked by its own id (${LOCKED_BY_OWN_ID[t.table]}) and is not`);
      }
    } else if (!(t.table in NOT_LOCKED)) {
      problems.push(`${t.table}: not locked and not in NOT_LOCKED. Give it an org id and a policy, or list it with the reason`);
    } else if (t.rls) {
      problems.push(`${t.table}: locked now, remove it from NOT_LOCKED (${NOT_LOCKED[t.table]})`);
    }
  }
  for (const name of [...Object.keys(NOT_LOCKED), ...Object.keys(LOCKED_BY_OWN_ID), ...Object.keys(PUBLIC_BRANCH)]) {
    if (!names.has(name)) problems.push(`${name}: listed here but the table does not exist; remove it`);
  }
  for (const name of Object.keys(PUBLIC_BRANCH)) {
    const t = tables.find((x) => x.table === name);
    if (t && !t.has_org_id) problems.push(`${name}: listed in PUBLIC_BRANCH but has no org id`);
  }

  // Every policy on a locked table reads the stamp, and every write
  // policy has a WITH CHECK, so a row cannot be moved to another org.
  const { rows: policies } = await owner.query<{
    table: string;
    name: string;
    cmd: string;
    qual: string | null;
    check: string | null;
    roles: string[];
  }>(`
    SELECT tablename AS "table", policyname AS name, cmd, qual, with_check AS "check", roles
      FROM pg_policies WHERE schemaname = 'public'`);
  for (const p of policies) {
    const text = `${p.qual ?? ''} ${p.check ?? ''}`;
    if (!text.includes('gg_org_id()')) {
      problems.push(`${p.table}.${p.name}: policy does not compare to gg_org_id(), so it is not an org rule`);
    }
    // A public branch must not open for a connection that was never stamped.
    if (p.table in PUBLIC_BRANCH && /access/.test(text) && !text.includes('gg_ctx()')) {
      problems.push(`${p.table}.${p.name}: a public branch without the gg_ctx() gate shows public rows to an unstamped connection`);
    }
    if ((p.cmd === 'ALL' || p.cmd === 'INSERT' || p.cmd === 'UPDATE') && !p.check) {
      problems.push(`${p.table}.${p.name}: ${p.cmd} policy has no WITH CHECK, so a row could be written into another org`);
    }
  }

  // Nothing that bypasses the policies by another way.
  const { rows: views } = await owner.query<{ name: string }>(
    `SELECT c.relname AS name FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('v', 'm')`,
  );
  for (const v of views) {
    if (!(v.name in ALLOWED_VIEWS)) {
      problems.push(`view ${v.name}: a view reads as its owner and skips the lock unless it sets security_invoker. List it in ALLOWED_VIEWS or drop it`);
    }
  }
  const { rows: definers } = await owner.query<{ name: string }>(
    `SELECT p.proname AS name FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef`,
  );
  for (const f of definers) {
    if (!(f.name in OWNER_RIGHTS_FUNCTIONS)) {
      problems.push(`function ${f.name}: SECURITY DEFINER runs as its owner and skips the lock. List it in OWNER_RIGHTS_FUNCTIONS with the reason`);
    }
  }
  const { rows: parts } = await owner.query<{ child: string; parent: string }>(
    `SELECT c.relname AS child, p.relname AS parent
       FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')`,
  );
  for (const x of parts) {
    // feature_current's hash partitions: the app and system logins hold no
    // rights on them (migration 20261210100000), so the policy on the
    // parent cannot be stepped around. Checked in the migration's own spec.
    if (x.parent !== 'observation' && x.parent !== 'feature_current') {
      problems.push(`${x.child} is a partition or child of ${x.parent}. Policies on a parent do not apply when a partition is read directly; lock the partitions or list the table`);
    }
  }
  return problems;
}

const STAMP =
  "SELECT set_config('gratis.org_id', $1, false), set_config('gratis.ctx', $2, false), set_config('gratis.user_id', '', false)";

async function stamped(url: string, org: string | null, ctx: string): Promise<Client> {
  const c = new Client({ connectionString: url });
  await c.connect();
  await c.query(STAMP, [org ?? '', ctx]);
  return c;
}

async function count(c: Client, sql: string, params: unknown[] = []): Promise<number> {
  const { rows } = await c.query<{ n: number }>(sql, params);
  return rows[0]?.n ?? 0;
}

/**
 * Each locked table, read by the real app login under every stamp that
 * matters: an org sees exactly its own rows (plus, for a table that
 * allows it, the shared rows with no org), an empty third org sees
 * none, no stamp and anonymous see none, and the system login sees all.
 * A write that moves a row to another org is refused, and a delete of
 * another org's rows removes nothing.
 */
export async function behaviourProblems(
  owner: Pool,
  logins: { appUrl: string; systemUrl: string },
  fx: Fixtures,
): Promise<string[]> {
  const problems: string[] = [];
  const A = fx.A.orgId;
  const B = fx.B.orgId;
  const C = randomUUID();
  // The tables with an org id, plus the ones locked by their own id.
  const targets = [
    ...(await lockedTables(owner)).map((t) => ({
      table: t.table,
      col: 'org_id',
      nullable: t.org_id_nullable,
    })),
    ...Object.keys(LOCKED_BY_OWN_ID).map((table) => ({ table, col: 'id', nullable: false })),
  ];
  // Pool and Client both answer query(); this file only reads counts.
  const ownerQ = owner as unknown as Client;
  const asA = await stamped(logins.appUrl, A, 'org');
  const asB = await stamped(logins.appUrl, B, 'org');
  const asC = await stamped(logins.appUrl, C, 'org');
  const none = await stamped(logins.appUrl, null, 'none');
  const anon = await stamped(logins.appUrl, null, 'anonymous');
  const system = new Client({ connectionString: logins.systemUrl });
  await system.connect();
  try {
    // The read-only tables hold nothing until a layer is registered: do it
    // for each org's seeded layer, as the owner.
    if (targets.some((t) => t.table in READ_ONLY_FOR_APP)) {
      for (const org of [fx.A, fx.B]) {
        const item = org.items['data_layer:private'];
        if (!item) continue;
        const scope = `data_layer:${item}:${LAYER_ID}`;
        await owner.query('SELECT gg_feature_current_register($1)', [scope]);
        await owner.query('SELECT gg_feature_current_fill($1)', [scope]);
      }
    }
    for (const t of targets) {
      const q = `"${t.table}"`;
      const branch = PUBLIC_BRANCH[t.table]?.where;
      const total = await count(ownerQ, `SELECT count(*)::int AS n FROM ${q}`);
      const ownRows = async (org: string): Promise<number> =>
        count(ownerQ, `SELECT count(*)::int AS n FROM ${q} WHERE ${t.col} = $1`, [org]);
      // Rows another org shows to every stamped connection: shared rows
      // with no org, or a public branch.
      const sharedWhere =
        t.nullable && t.table === 'ago_oauth_connection' ? `${t.col} IS NULL` : branch;
      const visibleTo = async (org: string | null): Promise<number> => {
        if (!sharedWhere) return org ? ownRows(org) : 0;
        return count(
          ownerQ,
          `SELECT count(*)::int AS n FROM ${q} WHERE ${org ? `${t.col} = $1 OR ` : ''}(${sharedWhere})`,
          org ? [org] : [],
        );
      };
      const expectA = await visibleTo(A);
      const expectB = await visibleTo(B);
      const expectStrangerOrAnon = await visibleTo(null);
      const seen = async (c: Client): Promise<number> =>
        count(c, `SELECT count(*)::int AS n FROM ${q}`);
      const check = (who: string, got: number, want: number): void => {
        if (got !== want) problems.push(`${t.table}: ${who} sees ${got} row(s), expected ${want}`);
      };
      if ((await ownRows(A)) === 0 || (await ownRows(B)) === 0) {
        problems.push(`${t.table}: the seed holds no rows for org A or B, so this proves nothing`);
      }
      if (branch && expectStrangerOrAnon === 0) {
        problems.push(`${t.table}: the seed holds no public rows, so the public branch proves nothing`);
      }
      check('org A', await seen(asA), expectA);
      check('org B', await seen(asB), expectB);
      check('an empty third org', await seen(asC), expectStrangerOrAnon);
      check('a connection stamped none', await seen(none), 0);
      check('an anonymous connection', await seen(anon), expectStrangerOrAnon);
      check('the system login', await seen(system), total);

      if (t.table in READ_ONLY_FOR_APP) {
        // No write at all: refused by privilege, not filtered by the policy.
        for (const [who, c, org] of [['A', asA, A], ['B', asB, B]] as const) {
          for (const stmt of [
            `UPDATE ${q} SET ${t.col} = ${t.col}`,
            `DELETE FROM ${q} WHERE ${t.col} = $1`,
          ]) {
            await c.query('BEGIN');
            try {
              await c.query(stmt, stmt.includes('$1') ? [org] : []);
              problems.push(`${t.table}: org ${who} wrote the table without an error (${stmt.split(' ')[0]})`);
            } catch (err) {
              if ((err as { code?: string }).code !== '42501') {
                problems.push(`${t.table}: org ${who}'s ${stmt.split(' ')[0]} failed with ${(err as Error).message}, expected permission denied`);
              }
            } finally {
              await c.query('ROLLBACK');
            }
          }
        }
        continue;
      }
      // A write may not move a row to another org.
      await asA.query('BEGIN');
      try {
        await asA.query(`UPDATE ${q} SET ${t.col} = $2 WHERE ${t.col} = $1`, [A, B]);
        problems.push(`${t.table}: org A moved its rows to org B without an error`);
      } catch (err) {
        if ((err as { code?: string }).code !== '42501') {
          problems.push(`${t.table}: moving rows to another org failed with ${(err as Error).message}, expected a row-level security error`);
        }
      } finally {
        await asA.query('ROLLBACK');
      }
      // A delete aimed at another org's rows removes nothing.
      await asB.query('BEGIN');
      try {
        const res = await asB.query(`DELETE FROM ${q} WHERE ${t.col} = $1`, [A]);
        if ((res.rowCount ?? 0) !== 0) {
          problems.push(`${t.table}: org B deleted ${res.rowCount} of org A's rows`);
        }
      } catch (err) {
        problems.push(`${t.table}: org B's delete of org A's rows raised ${(err as Error).message}`);
      } finally {
        await asB.query('ROLLBACK');
      }
    }
  } finally {
    for (const c of [asA, asB, asC, none, anon, system]) await c.end();
  }
  return problems;
}
