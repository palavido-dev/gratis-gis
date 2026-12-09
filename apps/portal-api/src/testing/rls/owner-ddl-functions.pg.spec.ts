// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The owner-rights index DDL functions (RB-06 step 7, part 1) under the
// real migrations and the real kinds of login: the restricted app login
// (stamped for one org, unstamped, anonymous), the system login
// (BYPASSRLS) and the table owner (what a self-hosted install uses).
// The point of the suite:
//
//   * the app login cannot run the DDL itself, but can through the
//     functions, for its own org's layers only;
//   * nothing the caller passes can become SQL: bad names, fields and
//     scopes are refused and a hostile field stays a string literal;
//   * the function cannot be used against another org's index, another
//     table's index, or an index it did not mint;
//   * the owner, unstamped, gets the same indexes as before (single mode).
//
// Roles are throwaway, in a database of its own.

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { Pool } from 'pg';

import { dropGeocoderIndexes, geocoderIndexName } from '../../geocoding/geocoder-indexes.js';
import { DataLayerSearchIndexService } from '../../data-layer/search-index.service.js';
import { applyTestMigrations } from '../apply-test-migrations.js';
import {
  POOL_TEST_ROLES,
  applyPoolTestPolicies,
  createPoolTestRoles,
  dropPoolTestRoles,
} from './pool-test-policies.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the owner DDL function suite would silently skip.',
  );
}

jest.setTimeout(300_000);

const DB = 'gg_owner_ddl';
const ROLES = POOL_TEST_ROLES.ownerDdl;

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

d('owner-rights index DDL functions', () => {
  const ownerUrl = TEST_URL ? databaseUrl(TEST_URL, DB) : '';
  let owner: Pool;
  let system: Pool;
  let appUrl = '';
  const pools: Pool[] = [];

  const orgA = randomUUID();
  const orgB = randomUUID();
  const userA = randomUUID();
  const userB = randomUUID();
  const itemA = randomUUID();
  const itemB = randomUUID();
  const scopeA = `data_layer:${itemA}:layer-1`;
  const scopeB = `data_layer:${itemB}:layer-1`;
  const quiet = <T extends Pool>(p: T): T => {
    p.on('error', () => undefined);
    pools.push(p);
    return p;
  };

  /** An app-login pool whose every connection carries one stamp. */
  function appPool(stamp: { org?: string; ctx?: string }): Pool {
    const opts: string[] = [];
    if (stamp.org) opts.push(`-c gratis.org_id=${stamp.org}`);
    if (stamp.ctx) opts.push(`-c gratis.ctx=${stamp.ctx}`);
    return quiet(new Pool({ connectionString: appUrl, max: 2, options: opts.join(' ') || undefined }));
  }

  const create = (pool: Pool, name: string, field: string, scope: string) =>
    pool.query('SELECT gg_create_observation_text_index($1, $2, $3) AS created', [name, field, scope]);
  const drop = (pool: Pool, name: string) =>
    pool.query('SELECT gg_drop_observation_index($1) AS dropped', [name]);

  const nameFor = (scope: string, field: string) => DataLayerSearchIndexService.indexName(scope, field);

  async function indexRow(name: string) {
    const r = await owner.query(
      `SELECT i.indisvalid, pg_get_indexdef(c.oid) AS def
       FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
       WHERE c.relname = $1 AND c.relnamespace = 'public'::regnamespace`,
      [name],
    );
    return r.rows[0] as { indisvalid: boolean; def: string } | undefined;
  }

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DB}`);
    const logins = await createPoolTestRoles(admin, TEST_URL!, DB, ROLES);
    await admin.end();
    applyTestMigrations(ownerUrl, join(__dirname, '../../../prisma/migrations'));
    owner = quiet(new Pool({ connectionString: ownerUrl, max: 2 }));
    await applyPoolTestPolicies(owner, ROLES);
    // What create-db-roles.sh does for every function in the schema.
    await owner.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${ROLES.app}, ${ROLES.system}`);
    appUrl = logins.appUrl;
    system = quiet(new Pool({ connectionString: logins.systemUrl, max: 2 }));
    for (const [id, slug, uid, item] of [
      [orgA, 'a', userA, itemA],
      [orgB, 'b', userB, itemB],
    ] as const) {
      await owner.query(`INSERT INTO organization (id, slug, name) VALUES ($1, $2, $2)`, [id, `od-${slug}`]);
      await owner.query(
        `INSERT INTO "user" (id, org_id, username, email, full_name, org_role)
         VALUES ($1, $2, $3, $3 || '@example.test', $3, 'admin')`,
        [uid, id, `od-user-${slug}`],
      );
      await owner.query(
        `INSERT INTO item (id, org_id, owner_id, type, title, data_json, access, updated_at)
         VALUES ($1, $2, $3, 'data-layer', $4, '{}'::jsonb, 'private'::"ItemAccess", now())`,
        [item, id, uid, `layer ${slug}`],
      );
    }
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end().catch(() => undefined)));
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await dropPoolTestRoles(admin, ROLES);
    await admin.end();
  });

  describe('the app login', () => {
    it('cannot create or drop the index itself', async () => {
      const app = appPool({ org: orgA, ctx: 'org' });
      await expect(
        app.query(`CREATE INDEX idx_direct ON observation USING gin ((attrs->>'f') gin_trgm_ops)`),
      ).rejects.toThrow(/must be owner|permission denied/);
      await expect(app.query(`DROP TABLE observation`)).rejects.toThrow(/must be owner|permission denied/);
    });

    it('builds an index for its own org layer through the function, once', async () => {
      const app = appPool({ org: orgA, ctx: 'org' });
      const name = nameFor(scopeA, 'OWNER');
      expect((await create(app, name, 'OWNER', scopeA)).rows[0].created).toBe(true);
      const row = await indexRow(name);
      expect(row?.indisvalid).toBe(true);
      expect(row?.def).toContain(`gin (((attrs ->> 'OWNER'::text)) gin_trgm_ops)`);
      expect(row?.def).toContain(scopeA);
      // Same call again: nothing new, no error.
      expect((await create(app, name, 'OWNER', scopeA)).rows[0].created).toBe(false);
    });

    it('propagates the index to the partitions', async () => {
      const r = await owner.query(
        `SELECT count(*)::int AS n
         FROM pg_inherits h JOIN pg_class p ON p.oid = h.inhparent
         WHERE p.relname = $1`,
        [nameFor(scopeA, 'OWNER')],
      );
      expect(r.rows[0].n).toBeGreaterThan(0);
    });

    it('refuses another org layer, a missing item, and a bad stamp', async () => {
      const appA = appPool({ org: orgA, ctx: 'org' });
      const name = nameFor(scopeB, 'OWNER');
      await expect(create(appA, name, 'OWNER', scopeB)).rejects.toMatchObject({ code: '42501' });
      expect(await indexRow(name)).toBeUndefined();

      const ghost = `data_layer:${randomUUID()}:layer-1`;
      await expect(create(appA, nameFor(ghost, 'OWNER'), 'OWNER', ghost)).rejects.toMatchObject({
        code: '42501',
      });

      // Stamped org but ctx anonymous, guest, or none: refused.
      for (const ctx of ['anonymous', 'guest', 'none']) {
        const p = appPool({ org: orgA, ctx });
        await expect(create(p, nameFor(scopeA, 'APN'), 'APN', scopeA)).rejects.toMatchObject({
          code: '42501',
        });
      }
      // No stamp at all.
      const unstamped = appPool({});
      await expect(create(unstamped, nameFor(scopeA, 'APN'), 'APN', scopeA)).rejects.toMatchObject({
        code: '42501',
      });
      // org ctx with no org id.
      const noOrg = appPool({ ctx: 'org' });
      await expect(create(noOrg, nameFor(scopeA, 'APN'), 'APN', scopeA)).rejects.toMatchObject({
        code: '42501',
      });
      expect(await indexRow(nameFor(scopeA, 'APN'))).toBeUndefined();
    });

    it('cannot drop another org index, and the index survives', async () => {
      const name = nameFor(scopeB, 'OWNER');
      expect((await create(system, name, 'OWNER', scopeB)).rows[0].created).toBe(true);
      const appA = appPool({ org: orgA, ctx: 'org' });
      await expect(drop(appA, name)).rejects.toMatchObject({ code: '42501' });
      expect((await indexRow(name))?.indisvalid).toBe(true);
      const unstamped = appPool({});
      await expect(drop(unstamped, name)).rejects.toMatchObject({ code: '42501' });
      expect(await indexRow(name)).toBeDefined();
      // Its own org can.
      const appB = appPool({ org: orgB, ctx: 'org' });
      expect((await drop(appB, name)).rows[0].dropped).toBe(true);
      expect(await indexRow(name)).toBeUndefined();
    });

    it('drops its own index, and an unknown name is a quiet false', async () => {
      const appA = appPool({ org: orgA, ctx: 'org' });
      expect((await drop(appA, nameFor(scopeA, 'OWNER'))).rows[0].dropped).toBe(true);
      expect((await drop(appA, nameFor(scopeA, 'OWNER'))).rows[0].dropped).toBe(false);
    });
  });

  describe('the system login and the owner', () => {
    it('the system login (BYPASSRLS, no stamp) can build and drop for any org', async () => {
      const name = nameFor(scopeA, 'APN');
      expect((await create(system, name, 'APN', scopeA)).rows[0].created).toBe(true);
      expect((await drop(system, name)).rows[0].dropped).toBe(true);
    });

    it('the owner with no stamp behaves like a self-hosted install, even for an unknown item', async () => {
      const ghost = `data_layer:${randomUUID()}:layer-1`;
      const name = nameFor(ghost, 'OWNER');
      expect((await create(owner, name, 'OWNER', ghost)).rows[0].created).toBe(true);
      expect((await drop(owner, name)).rows[0].dropped).toBe(true);
    });

    it('only the owner, superusers and BYPASSRLS logins count as unrestricted', async () => {
      const check = async (p: Pool) =>
        (await p.query('SELECT gg_ddl_unrestricted_caller() AS ok')).rows[0].ok as boolean;
      expect(await check(owner)).toBe(true);
      expect(await check(system)).toBe(true);
      expect(await check(appPool({}))).toBe(false);
    });
  });

  describe('input checks (the caller passes values, never SQL)', () => {
    const goodScope = scopeA;
    const goodName = nameFor(scopeA, 'F');

    it.each([
      ['not minted by the app', 'idx_other'],
      ['quote in the name', 'idx_ggs_0123456789abcdef_0123456789abcde"'],
      ['injection in the name', 'idx_geo_abc_x"; DROP TABLE item; --'],
      ['an existing system index', 'item_pkey'],
      ['uppercase hex', 'idx_ggs_0123456789ABCDEF_0123456789abcdef'],
      ['too long', `idx_geo_abc_${'x'.repeat(60)}`],
      ['empty', ''],
    ])('refuses a name that is %s', async (_why, name) => {
      const p = appPool({ org: orgA, ctx: 'org' });
      await expect(create(p, name, 'F', goodScope)).rejects.toMatchObject({ code: '22023' });
      await expect(drop(p, name)).rejects.toMatchObject({ code: '22023' });
      await expect(create(owner, name, 'F', goodScope)).rejects.toMatchObject({ code: '22023' });
    });

    it('refuses a null name, field and scope', async () => {
      await expect(create(owner, null as unknown as string, 'F', goodScope)).rejects.toMatchObject({ code: '22023' });
      await expect(create(owner, goodName, null as unknown as string, goodScope)).rejects.toMatchObject({ code: '22023' });
      await expect(create(owner, goodName, 'F', null as unknown as string)).rejects.toMatchObject({ code: '42501' });
    });

    it.each([
      ['empty', ''],
      ['backslash', 'a\\b'],
      ['control character', 'tab\there'],
      ['newline', 'a\nb'],
      ['delete character', 'a\u007fb'],
      ['too long', 'x'.repeat(201)],
    ])('refuses a field that is %s', async (_why, field) => {
      const p = appPool({ org: orgA, ctx: 'org' });
      await expect(create(p, goodName, field, goodScope)).rejects.toMatchObject({ code: '22023' });
      expect(await indexRow(goodName)).toBeUndefined();
    });

    it.each([
      ['not a layer scope', 'item:abc:def'],
      ['bad uuid', 'data_layer:not-a-uuid:layer-1'],
      ['quote in the layer id', `data_layer:${itemA}:l'x`],
      ['colon in the layer id', `data_layer:${itemA}:a:b`],
      ['empty layer id', `data_layer:${itemA}:`],
    ])('refuses a scope that is %s', async (_why, scope) => {
      const p = appPool({ org: orgA, ctx: 'org' });
      await expect(create(p, goodName, 'F', scope)).rejects.toMatchObject({ code: '42501' });
      // The owner and the system login are not above the format check.
      await expect(create(owner, goodName, 'F', scope)).rejects.toMatchObject({ code: '42501' });
      await expect(create(system, goodName, 'F', scope)).rejects.toMatchObject({ code: '42501' });
    });

    it('keeps a hostile field as a string literal inside the expression', async () => {
      const field = `x') ; DROP TABLE item; --`;
      const name = nameFor(scopeA, field);
      const p = appPool({ org: orgA, ctx: 'org' });
      expect((await create(p, name, field, scopeA)).rows[0].created).toBe(true);
      const row = await indexRow(name);
      expect(row?.def).toContain(`'x'') ; DROP TABLE item; --'`);
      expect((await owner.query('SELECT count(*)::int AS n FROM item')).rows[0].n).toBe(2);
      await drop(p, name);
    });

    it('builds the same index the old inline DDL did for a field with a quote and a space', async () => {
      const field = "Owner's Name";
      const name = nameFor(scopeA, field);
      const p = appPool({ org: orgA, ctx: 'org' });
      await create(p, name, field, scopeA);
      expect((await indexRow(name))?.def).toBe(
        `CREATE INDEX ${name} ON ONLY public.observation USING gin (((attrs ->> 'Owner''s Name'::text)) gin_trgm_ops) WHERE (scope = '${scopeA}'::text)`,
      );
      await drop(p, name);
    });

    it('will not drop an index on another table, or a name of the right shape that is not ours', async () => {
      const name = `idx_geo_abc123_otherthing`;
      await owner.query(`CREATE INDEX ${name} ON item (title)`);
      const p = appPool({ org: orgA, ctx: 'org' });
      expect((await drop(p, name)).rows[0].dropped).toBe(false);
      expect((await drop(owner, name)).rows[0].dropped).toBe(false);
      expect(await indexRow(name)).toBeDefined();
      await owner.query(`DROP INDEX ${name}`);
    });

    it('an index on observation with no scope predicate can only be dropped by an unrestricted login', async () => {
      const name = `idx_geo_abc123_nopredicate`;
      await owner.query(`CREATE INDEX ${name} ON observation USING gin ((attrs->>'f') gin_trgm_ops)`);
      const p = appPool({ org: orgA, ctx: 'org' });
      await expect(drop(p, name)).rejects.toMatchObject({ code: '42501' });
      await expect(drop(appPool({}), name)).rejects.toMatchObject({ code: '42501' });
      expect(await indexRow(name)).toBeDefined();
      expect((await drop(system, name)).rows[0].dropped).toBe(true);
    });

    it('is not callable by a login that was not granted it', async () => {
      const r = await owner.query(
        `SELECT has_function_privilege('public', 'gg_create_observation_text_index(text,text,text)', 'EXECUTE') AS c,
                has_function_privilege('public', 'gg_drop_observation_index(text)', 'EXECUTE') AS d`,
      );
      expect(r.rows[0]).toEqual({ c: false, d: false });
    });
  });

  describe('review fixes', () => {
    it('lets the system login drop a geocoder index after its source item is gone', async () => {
      const gone = randomUUID();
      const scope = `data_layer:${gone}:layer-1`;
      await owner.query(
        `INSERT INTO item (id, org_id, owner_id, type, title, data_json, access, updated_at)
         VALUES ($1, $2, $3, 'data-layer', 'gone', '{}'::jsonb, 'private'::"ItemAccess", now())`,
        [gone, orgA, userA],
      );
      const name = geocoderIndexName(randomUUID(), scope, 'name');
      const appA = appPool({ org: orgA, ctx: 'org' });
      expect((await create(appA, name, 'name', scope)).rows[0].created).toBe(true);
      await owner.query('DELETE FROM item WHERE id = $1', [gone]);
      // The org can no longer be shown to own the layer, so its own login is refused ...
      await expect(drop(appA, name)).rejects.toMatchObject({ code: '42501' });
      expect(await indexRow(name)).toBeDefined();
      // ... and the teardown, which runs as system work, can.
      expect((await drop(system, name)).rows[0].dropped).toBe(true);
    });

    it('treats a member of the table owner role as unrestricted, as CREATE INDEX itself would', async () => {
      const member = 'gg_od_member';
      await owner.query(`DROP ROLE IF EXISTS ${member}`);
      await owner.query(`CREATE ROLE ${member} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD 'x'`);
      const ownerRole = (
        await owner.query(`SELECT pg_get_userbyid(relowner) AS o FROM pg_class WHERE oid = 'public.observation'::regclass`)
      ).rows[0].o as string;
      await owner.query(`GRANT "${ownerRole}" TO ${member}`);
      await owner.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${member}`);
      const url = new URL(ownerUrl);
      url.username = member;
      url.password = 'x';
      const pool = quiet(new Pool({ connectionString: url.toString(), max: 1 }));
      try {
        expect((await pool.query('SELECT gg_ddl_unrestricted_caller() AS ok')).rows[0].ok).toBe(true);
      } finally {
        await pool.end();
        pools.splice(pools.indexOf(pool), 1);
        await owner.query(`REVOKE "${ownerRole}" FROM ${member}`);
        await owner.query(`REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM ${member}`);
        await owner.query(`DROP ROLE ${member}`);
      }
    });

    it('accepts any layer id the app can hold (spaces, unicode) but not quotes, colons or control characters', async () => {
      const appA = appPool({ org: orgA, ctx: 'org' });
      for (const id of ['Layer One', 'couche é', 'a.b-c_d', 'l;x', 'layer-1 OR true']) {
        const scope = `data_layer:${itemA}:${id}`;
        const name = nameFor(scope, 'F');
        expect((await create(appA, name, 'F', scope)).rows[0].created).toBe(true);
        expect((await drop(appA, name)).rows[0].dropped).toBe(true);
      }
      for (const id of ["a'b", 'a:b', 'a\\b', 'a\nb']) {
        const scope = `data_layer:${itemA}:${id}`;
        await expect(create(appA, nameFor(scope, 'F'), 'F', scope)).rejects.toMatchObject({ code: '42501' });
      }
    });

    it('binds a search index name to its own scope and field', async () => {
      const appA = appPool({ org: orgA, ctx: 'org' });
      const other = nameFor(`data_layer:${itemA}:layer-2`, 'OWNER');
      await expect(create(appA, other, 'OWNER', scopeA)).rejects.toMatchObject({ code: '22023' });
      await expect(create(appA, nameFor(scopeA, 'OWNER'), 'APN', scopeA)).rejects.toMatchObject({ code: '22023' });
      expect(await indexRow(other)).toBeUndefined();
    });

    it('the four functions are owned by the owner of observation', async () => {
      const r = await owner.query(
        `SELECT p.proname
         FROM pg_proc p
         WHERE p.pronamespace = 'public'::regnamespace
           AND p.proname IN ('gg_ddl_unrestricted_caller','gg_ddl_scope_allowed','gg_create_observation_text_index','gg_drop_observation_index')
           AND p.proowner <> (SELECT relowner FROM pg_class WHERE oid = 'public.observation'::regclass)`,
      );
      expect(r.rows).toEqual([]);
    });
  });

  describe('geocoder indexes', () => {
    it('builds with the app login under the real geocoder name, and the item purge helper drops them', async () => {
      const geocoderItem = randomUUID();
      const names = ['name', 'Street Name With A Long Header Row Over Twenty Eight'].map((f) =>
        geocoderIndexName(geocoderItem, scopeA, f.replace(/[^a-zA-Z0-9_]/g, '_')),
      );
      expect(new Set(names).size).toBe(2);
      const appA = appPool({ org: orgA, ctx: 'org' });
      for (const n of names) {
        expect((await create(appA, n, 'name', scopeA)).rows[0].created).toBe(true);
      }
      const prisma = {
        $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
          let text = strings[0] ?? '';
          for (let i = 0; i < values.length; i++) text += `$${i + 1}${strings[i + 1] ?? ''}`;
          return (await appA.query(text, values as unknown[])).rows;
        },
      };
      const dropped = await dropGeocoderIndexes(prisma as never, geocoderItem);
      expect(dropped.sort()).toEqual([...names].sort());
      for (const n of names) expect(await indexRow(n)).toBeUndefined();
    });
  });

  describe('the search index service through the app login', () => {
    /** The slice of Prisma the reconciler uses, over one app pool. */
    function bridge(pool: Pool) {
      const self = {
        async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
          let text = strings[0] ?? '';
          for (let i = 0; i < values.length; i++) text += `$${i + 1}${strings[i + 1] ?? ''}`;
          return (await pool.query(text, values as unknown[])).rows;
        },
        async $executeRawUnsafe(text: string) {
          return (await pool.query(text)).rowCount ?? 0;
        },
        async $executeRaw(strings: TemplateStringsArray, ...values: unknown[]) {
          let text = strings[0] ?? '';
          for (let i = 0; i < values.length; i++) text += `$${i + 1}${strings[i + 1] ?? ''}`;
          return (await pool.query(text, values as unknown[])).rowCount ?? 0;
        },
        async $transaction(fn: (tx: unknown) => Promise<unknown>) {
          const c = await pool.connect();
          try {
            await c.query('BEGIN');
            const tx = {
              $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
                let text = strings[0] ?? '';
                for (let i = 0; i < values.length; i++) text += `$${i + 1}${strings[i + 1] ?? ''}`;
                return (await c.query(text, values as unknown[])).rowCount ?? 0;
              },
              $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
                let text = strings[0] ?? '';
                for (let i = 0; i < values.length; i++) text += `$${i + 1}${strings[i + 1] ?? ''}`;
                return (await c.query(text, values as unknown[])).rows;
              },
              $executeRawUnsafe: async (text: string) => (await c.query(text)).rowCount ?? 0,
            };
            const out = await fn(tx);
            await c.query('COMMIT');
            return out;
          } catch (e) {
            await c.query('ROLLBACK');
            throw e;
          } finally {
            c.release();
          }
        },
        item: { findMany: async () => [] },
      };
      return self;
    }

    const layer = (searchable: boolean) => [
      {
        id: 'layer-1',
        geometryType: 'point' as const,
        fields: [
          { name: 'OWNER', type: 'string' as const, ...(searchable ? { searchable } : {}) },
          { name: 'APN', type: 'string' as const, ...(searchable ? { searchable } : {}) },
        ],
      },
    ];

    it('registers, keeps and releases searchable fields for its own layer as the app login', async () => {
      const app = appPool({ org: orgA, ctx: 'org' });
      const svc = new DataLayerSearchIndexService(bridge(app) as never);
      const registered = async () =>
        (
          await owner.query(`SELECT field FROM feature_search_field WHERE scope = $1 ORDER BY field`, [
            `data_layer:${itemA}:layer-1`,
          ])
        ).rows.map((r: { field: string }) => r.field);
      const first = await svc.reconcileItem(itemA, layer(true));
      expect(first.skippedFields).toEqual([]);
      expect(await registered()).toEqual(['APN', 'OWNER']);
      await svc.reconcileItem(itemA, layer(true));
      expect(await registered()).toEqual(['APN', 'OWNER']);
      await svc.reconcileItem(itemA, layer(false));
      expect(await registered()).toEqual([]);
    });
  });
});
