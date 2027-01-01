// SPDX-License-Identifier: AGPL-3.0-or-later
//
// feature_current, the table of current features kept by statement
// triggers on observation (migration 20261210100000). Real migrations,
// real roles. Proves:
//
//   1. an unregistered layer is left alone,
//   2. inserts: create, edit, tombstone, a late older version that must
//      not win, a version dated ahead that waits and is promoted when due,
//      creator kept across edits, one statement of many rows,
//   3. deletes: removing the current row restores the previous version
//      (the append-dedupe shape), removing an old version changes nothing
//      (the retention shape), removing everything empties the table,
//   4. fill, verify and a re-fill that is a no-op, with the table checked
//      against a fresh derivation from the log,
//   5. the app login: may register only its own org's layers, reads only
//      its own org's rows, cannot write the tables or read a partition.
//
// Skipped unless TEST_DATABASE_URL is set (see search-index.pg.spec.ts).

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

import { DataLayerEngine } from './data-layer.js';
import { CopyWriter } from './copy-writer.js';
import { EngineService } from './engine.service.js';
import { TileCacheService } from './tile-cache.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';

import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import {
  applyPoolTestPolicies,
  createPoolTestRoles,
  dropPoolTestRoles,
  POOL_TEST_ROLES,
} from '../testing/rls/pool-test-policies.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error('REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the feature_current suite would silently skip.');
}

jest.setTimeout(180_000);

const DB = 'gg_feature_current';
const ROLES = POOL_TEST_ROLES.featureCurrent;

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

d('feature_current', () => {
  const ownerUrl = TEST_URL ? databaseUrl(TEST_URL, DB) : '';
  let owner: Pool;
  let appUrl = '';
  const pools: Pool[] = [];
  const quiet = <T extends Pool>(p: T): T => {
    p.on('error', () => undefined);
    pools.push(p);
    return p;
  };
  const appPool = (org: string | null): Pool => {
    const opts = org ? `-c gratis.org_id=${org} -c gratis.ctx=org` : undefined;
    return quiet(new Pool({ connectionString: appUrl, max: 2, options: opts }));
  };

  const orgA = randomUUID();
  const orgB = randomUUID();
  const userA = randomUUID();
  const userB = randomUUID();
  const itemA = randomUUID();
  const itemB = randomUUID();
  const scopeA = `data_layer:${itemA}:layer-1`;
  const scopeB = `data_layer:${itemB}:layer-1`;

  /** One observation row. valid_from and tx_time are offsets in seconds from now. */
  async function obs(
    scope: string,
    entity: string,
    kind: 'create' | 'update' | 'delete',
    opts: { attrs?: Record<string, unknown>; vf?: number; author?: string; id?: string } = {},
  ): Promise<string> {
    const id = opts.id ?? randomUUID();
    await owner.query(
      `INSERT INTO observation (id, tx_time, valid_from, scope, entity, kind, attrs, geom, author_sub, source)
       VALUES ($1, now(), now() + ($2 || ' seconds')::interval, $3, $4, $5, $6::jsonb,
               ST_SetSRID(ST_MakePoint(-82, 37), 4326), $7, '{}'::jsonb)`,
      [id, String(opts.vf ?? 0), scope, entity, kind, JSON.stringify(opts.attrs ?? {}), opts.author ?? 'author-1'],
    );
    return id;
  }

  async function row(scope: string, entity: string) {
    const r = await owner.query(
      `SELECT attrs->>'v' AS v, obs_id::text, creator_sub, author_sub FROM feature_current WHERE scope = $1 AND entity = $2`,
      [scope, entity],
    );
    return r.rows[0] as { v: string; obs_id: string; creator_sub: string; author_sub: string } | undefined;
  }

  const count = async (scope: string) =>
    Number((await owner.query(`SELECT count(*) AS n FROM feature_current WHERE scope = $1`, [scope])).rows[0].n);

  const register = (scope: string) => owner.query('SELECT gg_feature_current_register($1) AS r', [scope]);
  const verify = async (scope: string) =>
    (await owner.query('SELECT * FROM gg_feature_current_verify($1)', [scope])).rows[0] as {
      log_rows: string;
      table_rows: string;
      same: boolean;
    };

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DB}`);
    const logins = await createPoolTestRoles(admin, TEST_URL!, DB, ROLES);
    await admin.end();
    applyTestMigrations(ownerUrl, join(__dirname, '../../prisma/migrations'));
    owner = quiet(new Pool({ connectionString: ownerUrl, max: 4 }));
    await applyPoolTestPolicies(owner, ROLES);
    await owner.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${ROLES.app}, ${ROLES.system}`);
    appUrl = logins.appUrl;
    for (const [id, slug, uid, item] of [
      [orgA, 'a', userA, itemA],
      [orgB, 'b', userB, itemB],
    ] as const) {
      await owner.query(`INSERT INTO organization (id, slug, name) VALUES ($1, $2, $2)`, [id, `fc-${slug}`]);
      await owner.query(
        `INSERT INTO "user" (id, org_id, username, email, full_name, org_role)
         VALUES ($1, $2, $3, $3 || '@example.test', $3, 'admin')`,
        [uid, id, `fc-user-${slug}`],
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

  it('leaves a layer that is not registered alone', async () => {
    await obs(scopeA, randomUUID(), 'create', { attrs: { v: 'x' } });
    expect(await count(scopeA)).toBe(0);
  });

  describe('keeping the table in step with the log', () => {
    const e = Array.from({ length: 8 }, () => randomUUID());

    beforeAll(async () => {
      await owner.query(`DELETE FROM observation WHERE scope = $1`, [scopeA]);
      expect((await register(scopeA)).rows[0].r).toBe(true);
      expect((await register(scopeA)).rows[0].r).toBe(false);
    });

    it('takes the newest version of each feature from one statement of many rows', async () => {
      await owner.query(
        `INSERT INTO observation (id, tx_time, valid_from, scope, entity, kind, attrs, author_sub, source)
         VALUES (gen_random_uuid(), now(), now() - interval '2 seconds', $1, $2, 'create', '{"v":"first"}', 'maker', '{}'),
                (gen_random_uuid(), now(), now() - interval '1 second', $1, $2, 'update', '{"v":"second"}', 'editor', '{}'),
                (gen_random_uuid(), now(), now(), $1, $3, 'create', '{"v":"other"}', 'maker', '{}')`,
        [scopeA, e[0], e[1]],
      );
      expect(await row(scopeA, e[0]!)).toMatchObject({ v: 'second', creator_sub: 'maker', author_sub: 'editor' });
      expect((await row(scopeA, e[1]!))?.v).toBe('other');
    });

    it('keeps the creator across later edits and follows the head for author', async () => {
      await obs(scopeA, e[0]!, 'update', { attrs: { v: 'third' }, author: 'someone-else' });
      expect(await row(scopeA, e[0]!)).toMatchObject({ v: 'third', creator_sub: 'maker', author_sub: 'someone-else' });
    });

    it('removes a feature when a tombstone is the newest version', async () => {
      await obs(scopeA, e[1]!, 'delete');
      expect(await row(scopeA, e[1]!)).toBeUndefined();
    });

    it('lets a late older version arrive without winning', async () => {
      await obs(scopeA, e[0]!, 'update', { attrs: { v: 'ancient' }, vf: -3600 });
      expect((await row(scopeA, e[0]!))?.v).toBe('third');
    });

    it('does not promote a version dated ahead, then promotes it when due', async () => {
      await obs(scopeA, e[2]!, 'create', { attrs: { v: 'now' } });
      await obs(scopeA, e[2]!, 'update', { attrs: { v: 'later' }, vf: 2 });
      expect((await row(scopeA, e[2]!))?.v).toBe('now');
      const due = await owner.query(`SELECT next_due FROM feature_current_scope WHERE scope = $1`, [scopeA]);
      expect(due.rows[0].next_due).not.toBeNull();
      expect((await owner.query(`SELECT gg_feature_current_promote_due($1) AS n`, [scopeA])).rows[0].n).toBe('0');
      await new Promise((r) => setTimeout(r, 2500));
      expect(Number((await owner.query(`SELECT gg_feature_current_promote_due($1) AS n`, [scopeA])).rows[0].n)).toBe(1);
      expect((await row(scopeA, e[2]!))?.v).toBe('later');
      const after = await owner.query(`SELECT next_due FROM feature_current_scope WHERE scope = $1`, [scopeA]);
      expect(after.rows[0].next_due).toBeNull();
    });

    it('restores the previous version when the current row is deleted (append dedupe)', async () => {
      await obs(scopeA, e[3]!, 'create', { attrs: { v: 'kept' }, vf: -10 });
      const dupe = await obs(scopeA, e[3]!, 'update', { attrs: { v: 'dupe' } });
      expect((await row(scopeA, e[3]!))?.v).toBe('dupe');
      await owner.query(`DELETE FROM observation WHERE id = $1`, [dupe]);
      expect((await row(scopeA, e[3]!))?.v).toBe('kept');
    });

    it('removes the feature when the only version is deleted', async () => {
      const only = await obs(scopeA, e[4]!, 'create', { attrs: { v: 'solo' } });
      expect((await row(scopeA, e[4]!))?.v).toBe('solo');
      await owner.query(`DELETE FROM observation WHERE id = $1`, [only]);
      expect(await row(scopeA, e[4]!)).toBeUndefined();
    });

    it('leaves the current row alone when an old version is deleted (retention)', async () => {
      await obs(scopeA, e[5]!, 'create', { attrs: { v: 'now' } });
      const old = await obs(scopeA, e[5]!, 'update', { attrs: { v: 'old' }, vf: -100 });
      const before = (await row(scopeA, e[5]!))!.obs_id;
      await owner.query(`DELETE FROM observation WHERE id = $1`, [old]);
      expect((await row(scopeA, e[5]!))!.obs_id).toBe(before);
    });

    it('does not bring a deleted feature back when an older version arrives late', async () => {
      await obs(scopeA, e[6]!, 'create', { attrs: { v: 'made' }, vf: -100 });
      await obs(scopeA, e[6]!, 'delete', { vf: -50 });
      expect(await row(scopeA, e[6]!)).toBeUndefined();
      // An offline update dated between the create and the delete, syncing late.
      await obs(scopeA, e[6]!, 'update', { attrs: { v: 'offline' }, vf: -75 });
      expect(await row(scopeA, e[6]!)).toBeUndefined();
      expect((await verify(scopeA)).same).toBe(true);
    });

    it('brings a feature back when its tombstone is deleted from the log', async () => {
      await obs(scopeA, e[7]!, 'create', { attrs: { v: 'alive' }, vf: -20 });
      const tomb = await obs(scopeA, e[7]!, 'delete', { vf: -10 });
      expect(await row(scopeA, e[7]!)).toBeUndefined();
      await owner.query(`DELETE FROM observation WHERE id = $1`, [tomb]);
      expect((await row(scopeA, e[7]!))?.v).toBe('alive');
      expect((await verify(scopeA)).same).toBe(true);
    });

    it('matches a fresh derivation from the log', async () => {
      const v = await verify(scopeA);
      expect(v.same).toBe(true);
      expect(v.log_rows).toBe(v.table_rows);
      const s = await owner.query(`SELECT checked_at, row_count FROM feature_current_scope WHERE scope = $1`, [scopeA]);
      expect(s.rows[0].checked_at).not.toBeNull();
    });

    it('empties the table when the layer history is deleted (replace import)', async () => {
      await owner.query(`DELETE FROM observation WHERE scope = $1`, [scopeA]);
      expect(await count(scopeA)).toBe(0);
    });
  });

  describe('fill, verify and forget', () => {
    it('fills from history written before registration, then agrees with the log', async () => {
      const scope = `data_layer:${randomUUID()}:layer-1`;
      // A second item in org A, written before anything is registered.
      const item = scope.split(':')[1]!;
      await owner.query(
        `INSERT INTO item (id, org_id, owner_id, type, title, data_json, access, updated_at)
         VALUES ($1, $2, $3, 'data-layer', 'filled', '{}'::jsonb, 'private'::"ItemAccess", now())`,
        [item, orgA, userA],
      );
      const ids = Array.from({ length: 50 }, () => randomUUID());
      for (const id of ids) await obs(scope, id, 'create', { attrs: { v: 'a' }, vf: -20 });
      for (const id of ids.slice(0, 20)) await obs(scope, id, 'update', { attrs: { v: 'b' }, vf: -10 });
      for (const id of ids.slice(40)) await obs(scope, id, 'delete', { vf: -5 });
      await register(scope);
      expect(await count(scope)).toBe(0);
      const filled = Number((await owner.query(`SELECT gg_feature_current_fill($1) AS n`, [scope])).rows[0].n);
      expect(filled).toBeGreaterThanOrEqual(40);
      expect(await count(scope)).toBe(40);
      const v = await verify(scope);
      expect(v).toMatchObject({ same: true });
      expect(v.table_rows).toBe('40');
      const before = (await owner.query(`SELECT count(*) FILTER (WHERE attrs->>'v' = 'b') AS b FROM feature_current WHERE scope = $1`, [scope])).rows[0].b;
      expect(before).toBe('20');
      // A second fill changes nothing.
      await owner.query(`SELECT gg_feature_current_fill($1)`, [scope]);
      expect((await verify(scope)).same).toBe(true);
      const meta = await owner.query(`SELECT ready_at, checked_at, row_count FROM feature_current_scope WHERE scope = $1`, [scope]);
      expect(meta.rows[0].ready_at).not.toBeNull();
      expect(meta.rows[0].row_count).toBe('40');
      // The check notices a table that has drifted.
      await owner.query(`DELETE FROM feature_current WHERE scope = $1 AND entity = $2`, [scope, ids[0]]);
      expect((await verify(scope)).same).toBe(false);
      await owner.query(`SELECT gg_feature_current_fill($1)`, [scope]);
      expect((await verify(scope)).same).toBe(true);
      // Forget removes the rows and the registry row.
      expect((await owner.query(`SELECT gg_feature_current_forget($1) AS r`, [scope])).rows[0].r).toBe(true);
      expect(await count(scope)).toBe(0);
      expect((await owner.query(`SELECT count(*) AS n FROM feature_current_scope WHERE scope = $1`, [scope])).rows[0].n).toBe('0');
    });
  });

  describe('the app login', () => {
    beforeAll(async () => {
      await owner.query(`DELETE FROM observation WHERE scope IN ($1, $2)`, [scopeA, scopeB]);
      await owner.query(`DELETE FROM feature_current_scope WHERE scope IN ($1, $2)`, [scopeA, scopeB]);
      await register(scopeA);
      await register(scopeB);
      await obs(scopeA, randomUUID(), 'create', { attrs: { v: 'mine' } });
      await obs(scopeB, randomUUID(), 'create', { attrs: { v: 'theirs' } });
    });

    it('fills each org\'s rows under that org', async () => {
      const r = await owner.query(`SELECT scope, org_id FROM feature_current ORDER BY scope`);
      const byScope = Object.fromEntries(r.rows.map((x: { scope: string; org_id: string }) => [x.scope, x.org_id]));
      expect(byScope[scopeA]).toBe(orgA);
      expect(byScope[scopeB]).toBe(orgB);
    });

    it('lets an org read its own rows and nothing of another org', async () => {
      const app = appPool(orgA);
      const r = await app.query(`SELECT DISTINCT org_id FROM feature_current`);
      expect(r.rows.map((x: { org_id: string }) => x.org_id)).toEqual([orgA]);
      const reg = await app.query(`SELECT DISTINCT org_id FROM feature_current_scope`);
      expect(reg.rows.map((x: { org_id: string }) => x.org_id)).toEqual([orgA]);
    });

    it('shows an unstamped app login nothing', async () => {
      const app = appPool(null);
      expect((await app.query(`SELECT count(*) AS n FROM feature_current`)).rows[0].n).toBe('0');
    });

    it('refuses to register, fill or forget another org\'s layer', async () => {
      const app = appPool(orgA);
      for (const fn of ['register', 'fill', 'verify', 'promote_due', 'forget']) {
        await expect(app.query(`SELECT gg_feature_current_${fn}($1)`, [scopeB])).rejects.toMatchObject({ code: '42501' });
      }
    });

    it('lets an org register and fill its own layer', async () => {
      const app = appPool(orgA);
      await expect(app.query(`SELECT gg_feature_current_fill($1)`, [scopeA])).resolves.toBeDefined();
      const v = await app.query(`SELECT * FROM gg_feature_current_verify($1)`, [scopeA]);
      expect(v.rows[0].same).toBe(true);
    });

    it('cannot write the tables or read a partition', async () => {
      const app = appPool(orgA);
      await expect(app.query(`DELETE FROM feature_current`)).rejects.toMatchObject({ code: '42501' });
      await expect(
        app.query(`INSERT INTO feature_current_scope (scope, org_id) VALUES ('data_layer:x:y', $1)`, [orgA]),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(app.query(`SELECT count(*) FROM feature_current_p0`)).rejects.toMatchObject({ code: '42501' });
    });
  });
  describe('a delete racing an older edit of the same feature (#1519)', () => {
    const scope = `data_layer:${randomUUID()}:layer-race`;

    beforeAll(async () => {
      await owner.query(
        `INSERT INTO item (id, org_id, owner_id, type, title, data_json, access, updated_at)
         VALUES ($1, $2, $3, 'data-layer', 'race', '{}'::jsonb, 'private'::"ItemAccess", now())`,
        [scope.split(':')[1], orgA, userA],
      );
      await register(scope);
    });

    it('does not bring the deleted feature back', async () => {
      const e = randomUUID();
      await obs(scope, e, 'create', { attrs: { v: 'live' }, vf: -100 });
      expect((await row(scope, e))?.v).toBe('live');
      const b = await owner.connect();
      const a = await owner.connect();
      try {
        // B: the tombstone, left open.
        await b.query('BEGIN');
        await b.query(
          `INSERT INTO observation (id, tx_time, valid_from, scope, entity, kind, attrs, geom, author_sub, source)
           VALUES ($1, now(), now() - interval '10 seconds', $2, $3, 'delete', '{}'::jsonb, NULL, 'x', '{}'::jsonb)`,
          [randomUUID(), scope, e],
        );
        // A: an older update, started while B is open. It must wait for B.
        await a.query('BEGIN');
        const aDone = a
          .query(
            `INSERT INTO observation (id, tx_time, valid_from, scope, entity, kind, attrs, geom, author_sub, source)
             VALUES ($1, now(), now() - interval '50 seconds', $2, $3, 'update', '{"v":"old"}'::jsonb, NULL, 'x', '{}'::jsonb)`,
            [randomUUID(), scope, e],
          )
          .then(() => 'done');
        const first = await Promise.race([aDone, new Promise((r) => setTimeout(() => r('waiting'), 1500))]);
        expect(first).toBe('waiting');
        await b.query('COMMIT');
        await aDone;
        await a.query('COMMIT');
      } finally {
        b.release();
        a.release();
      }
      expect(await row(scope, e)).toBeUndefined();
      const v = await verify(scope);
      expect(v.same).toBe(true);
    });
  });

  describe('a replace import in progress (the COPY writer skips the trigger locks)', () => {
    const itemId = randomUUID();
    const scope = `data_layer:${itemId}:layer-imp`;

    it('does not make an online edit wait, and the table agrees afterwards', async () => {
      await owner.query(
        `INSERT INTO item (id, org_id, owner_id, type, title, data_json, access, updated_at)
         VALUES ($1, $2, $3, 'data-layer', 'imp', '{}'::jsonb, 'private'::"ItemAccess", now())`,
        [itemId, orgA, userA],
      );
      await register(scope);
      // Enough entities to cover every lock bucket.
      await owner.query(
        `INSERT INTO observation (id, tx_time, valid_from, scope, entity, kind, attrs, geom, author_sub, source)
         SELECT gen_random_uuid(), now(), now() - interval '100 seconds', $1, gen_random_uuid(), 'create',
                '{"v":"old"}'::jsonb, NULL, 'x', '{}'::jsonb
         FROM generate_series(1, 400)`,
        [scope],
      );
      expect(await count(scope)).toBe(400);

      const w = new CopyWriter(ownerUrl);
      try {
        await w.begin();
        // Replace import: the layer's rows go, inside the import's transaction.
        await w.deleteScope(scope);
        const wc = (w as unknown as { client: { query: (q: string, v?: unknown[]) => Promise<unknown> } }).client;
        const fresh = randomUUID();
        await wc.query(
          `INSERT INTO observation (id, tx_time, valid_from, scope, entity, kind, attrs, geom, author_sub, source)
           VALUES (gen_random_uuid(), now(), now(), $1, $2, 'create', '{"v":"imported"}'::jsonb, NULL, 'imp', '{}'::jsonb)`,
          [scope, fresh],
        );
        // An online write of another entity, taking the item row and then
        // the online buckets, as every online path does, while the import is open.
        const edited = randomUUID();
        const online = await owner.connect();
        try {
          await online.query('BEGIN');
          await online.query("SET LOCAL lock_timeout = '3s'");
          await online.query('SELECT id FROM item WHERE id = $1 FOR UPDATE', [itemId]);
          await online.query(
            `INSERT INTO observation (id, tx_time, valid_from, scope, entity, kind, attrs, geom, author_sub, source)
             VALUES (gen_random_uuid(), now(), now(), $1, $2, 'create', '{"v":"online"}'::jsonb, NULL, 'u', '{}'::jsonb)`,
            [scope, edited],
          );
          await online.query('COMMIT');
        } catch (e) {
          await online.query('ROLLBACK').catch(() => undefined);
          throw e;
        } finally {
          online.release();
        }
        await wc.query('COMMIT');
        (w as unknown as { client: { release: () => void } }).client.release();
        expect((await row(scope, edited))?.v).toBe('online');
        expect((await row(scope, fresh))?.v).toBe('imported');
      } finally {
        await w.abort().catch(() => undefined);
      }
      expect(await count(scope)).toBe(2);
      expect((await verify(scope)).same).toBe(true);
    });
  });

  describe('dashboard aggregates read the table once a layer is filled and checked', () => {
    const scope = `data_layer:${itemA}:layer-agg`;
    const ids = Array.from({ length: 6 }, () => randomUUID());
    let client: PrismaClient;

    // The engine reads as an app login of org A, under the real policies,
    // exactly as a signed-in request does.
    const engine = () =>
      new DataLayerEngine(
        new EngineService(client as unknown as PrismaService),
        client as unknown as PrismaService,
        new TileCacheService(),
      );
    const agg = (extra: Record<string, unknown> = {}) =>
      engine().aggregateFeatures({
        itemId: itemA,
        layerId: 'layer-agg',
        groupBy: ['STATUS'],
        aggs: [
          { op: 'count', as: 'count' },
          { op: 'sum', field: 'N', as: 'sum' },
        ],
        ...extra,
      });
    const byStatus = (r: Awaited<ReturnType<typeof agg>>) =>
      Object.fromEntries(r.groups.map((g) => [g.key.STATUS, g.values]));

    beforeAll(async () => {
      client = new PrismaClient({
        adapter: new PrismaPg({
          connectionString: appUrl,
          max: 2,
          options: `-c gratis.org_id=${orgA} -c gratis.ctx=org`,
        }),
      });
      await owner.query(`DELETE FROM observation WHERE scope = $1`, [scope]);
      // Several versions each: an edit that moves a feature to another
      // group, a delete, one that was deleted and made again.
      const t = (n: number) => -100 + n;
      await obs(scope, ids[0]!, 'create', { attrs: { STATUS: 'open', N: 1 }, vf: t(1) });
      await obs(scope, ids[0]!, 'update', { attrs: { STATUS: 'closed', N: 10 }, vf: t(2) });
      await obs(scope, ids[1]!, 'create', { attrs: { STATUS: 'open', N: 2 }, vf: t(3) });
      await obs(scope, ids[1]!, 'update', { attrs: { STATUS: 'open', N: 20 }, vf: t(4) });
      await obs(scope, ids[2]!, 'create', { attrs: { STATUS: 'open', N: 3 }, vf: t(5) });
      await obs(scope, ids[2]!, 'delete', { vf: t(6) });
      await obs(scope, ids[3]!, 'create', { attrs: { STATUS: 'closed', N: 4 }, vf: t(7) });
      await obs(scope, ids[4]!, 'create', { attrs: { STATUS: 'open', N: 5 }, vf: t(8) });
      await obs(scope, ids[5]!, 'create', { attrs: { STATUS: 'open', N: 6 }, vf: t(9) });
      await obs(scope, ids[5]!, 'delete', { vf: t(10) });
      await obs(scope, ids[5]!, 'create', { attrs: { STATUS: 'closed', N: 60 }, vf: t(11) });
    });

    afterAll(async () => {
      await client.$disconnect();
    });

    it('answers the same from the table as from the log', async () => {
      const fromLog = byStatus(await agg());
      expect(fromLog).toEqual({
        open: { count: 2, sum: 25 },
        closed: { count: 3, sum: 74 },
      });

      expect((await register(scope)).rows[0].r).toBe(true);
      await owner.query(`SELECT gg_feature_current_fill($1)`, [scope]);
      expect((await verify(scope)).same).toBe(true);

      expect(byStatus(await agg())).toEqual(fromLog);
      expect((await agg({ groupBy: undefined })).groups[0]!.values.count).toBe(5);
    });

    it('applies a filter and a bounding box the same on the table', async () => {
      const where = { combinator: 'all', clauses: [{ field: 'STATUS', op: '==', value: 'open' }] };
      const inside: [number, number, number, number] = [-83, 36, -81, 38];
      const outside: [number, number, number, number] = [10, 10, 11, 11];
      const f = await agg({ where, bbox: inside, groupBy: undefined, aggs: [{ op: 'count', as: 'n' }, { op: 'sum', field: 'N', as: 's' }] });
      expect(f.groups[0]!.values).toEqual({ n: 2, s: 25 });
      const none = await agg({ where, bbox: outside, groupBy: undefined, aggs: [{ op: 'count', as: 'n' }] });
      expect(none.groups[0]?.values.n ?? 0).toBe(0);
    });

    it('really reads the table: a change made only there shows up', async () => {
      await owner.query(
        `UPDATE feature_current SET attrs = jsonb_set(attrs, '{N}', '1000') WHERE scope = $1 AND entity = $2`,
        [scope, ids[1]],
      );
      // A request not seen before, so the cache does not answer it.
      const r = await agg({ groupBy: undefined, aggs: [{ op: 'sum', field: 'N', as: 'total' }] });
      expect(r.groups[0]!.values.total).toBe(1000 + 10 + 4 + 5 + 60);
      await owner.query(
        `UPDATE feature_current SET attrs = jsonb_set(attrs, '{N}', '20') WHERE scope = $1 AND entity = $2`,
        [scope, ids[1]],
      );
    });

    it('reads the log for a read at an earlier instant', async () => {
      const r = await agg({
        asOf: new Date(Date.now() - 3_600_000),
        groupBy: undefined,
        aggs: [{ op: 'count', as: 'n' }],
      });
      // An hour before any version existed: the table would say five.
      expect(r.groups[0]?.values.n ?? 0).toBe(0);
    });

    it('follows later writes through the triggers', async () => {
      await obs(scope, ids[3]!, 'update', { attrs: { STATUS: 'open', N: 4 } });
      const r = byStatus(
        await agg({ aggs: [{ op: 'count', as: 'count' }, { op: 'sum', field: 'N', as: 'sum' }], limit: 10 }),
      );
      expect(r.open).toEqual({ count: 3, sum: 29 });
      expect(r.closed).toEqual({ count: 2, sum: 70 });
    });

    it('goes back to the log when the check is not recorded', async () => {
      await owner.query(`UPDATE feature_current_scope SET checked_at = NULL WHERE scope = $1`, [scope]);
      await owner.query(
        `UPDATE feature_current SET attrs = jsonb_set(attrs, '{N}', '999') WHERE scope = $1 AND entity = $2`,
        [scope, ids[4]],
      );
      const r = await agg({ groupBy: undefined, aggs: [{ op: 'sum', field: 'N', as: 'sum2' }] });
      expect(r.groups[0]!.values.sum2).toBe(10 + 20 + 4 + 5 + 60);
    });

    it('goes back to the log while a version dated ahead is waiting to come due', async () => {
      await owner.query(`UPDATE feature_current_scope SET checked_at = now() WHERE scope = $1`, [scope]);
      await obs(scope, ids[4]!, 'update', { attrs: { STATUS: 'open', N: 7 }, vf: -1 });
      await owner.query(`UPDATE feature_current_scope SET next_due = now() - interval '1 second' WHERE scope = $1`, [scope]);
      await owner.query(`UPDATE feature_current SET attrs = jsonb_set(attrs, '{N}', '555') WHERE scope = $1 AND entity = $2`, [scope, ids[3]]);
      const r = await agg({ groupBy: undefined, aggs: [{ op: 'sum', field: 'N', as: 'sum3' }] });
      expect(r.groups[0]!.values.sum3).toBe(10 + 20 + 4 + 7 + 60);
    });
  });
  describe('a shape with a height or a measure', () => {
    // The log takes Z and M (migration 20260510140000). The table was 2D only, so one such row made the
    // write fail and the rebuild fail. It now cuts the extra ordinates on the way in and leaves the log alone.
    const scope = `data_layer:${itemA}:flat-shapes`;
    const legacy = randomUUID();
    const wkt = (e: string) =>
      owner.query(`SELECT ST_AsText(geom) AS t, ST_Zmflag(geom)::int AS zm FROM feature_current WHERE scope = $1 AND entity = $2`, [scope, e]);
    const log = (e: string, ewkt: string, kind = 'create') =>
      owner.query(
        `INSERT INTO observation (id, tx_time, valid_from, scope, entity, kind, attrs, geom, author_sub, source)
         VALUES (gen_random_uuid(), now(), now() - interval '1 second', $1, $2, $3, '{}'::jsonb, $4::geometry, 'a', '{}'::jsonb)`,
        [scope, e, kind, ewkt],
      );

    beforeAll(async () => {
      // Written before the layer is registered, as every layer's first rows were before Dec 10.
      await log(legacy, 'SRID=4326;LINESTRING Z (0 0 5, 1 1 6)');
      expect((await register(scope)).rows[0].r).toBe(true);
      await owner.query('SELECT gg_feature_current_fill($1)', [scope]);
    });

    it('rebuilds from a log that already holds a shape with heights', async () => {
      expect((await wkt(legacy)).rows[0]).toEqual({ t: 'LINESTRING(0 0,1 1)', zm: 0 });
      expect((await verify(scope)).same).toBe(true);
    });

    it.each([
      ['a height', 'SRID=4326;POINT Z (1 2 3)', 'POINT(1 2)'],
      ['a height on every vertex', 'SRID=4326;POLYGON Z ((0 0 1, 1 0 1, 1 1 1, 0 0 1))', 'POLYGON((0 0,1 0,1 1,0 0))'],
      ['a measure', 'SRID=4326;POINTM (1 2 9)', 'POINT(1 2)'],
      ['both', 'SRID=4326;LINESTRING ZM (0 0 5 7, 1 1 6 8)', 'LINESTRING(0 0,1 1)'],
    ])('keeps a write with %s as a flat shape and does not fail it', async (_name, ewkt, flat) => {
      const e = randomUUID();
      await log(e, ewkt);
      expect((await wkt(e)).rows[0]).toEqual({ t: flat, zm: 0 });
    });

    it('cuts them on an edit too, and leaves the log as it was written', async () => {
      const e = randomUUID();
      await log(e, 'SRID=4326;POINT(1 1)');
      await log(e, 'SRID=4326;POINT Z (2 2 20)', 'update');
      expect((await wkt(e)).rows[0]).toEqual({ t: 'POINT(2 2)', zm: 0 });
      const inLog = await owner.query(`SELECT count(*)::int AS n FROM observation WHERE scope = $1 AND ST_Zmflag(geom) <> 0`, [scope]);
      expect(inLog.rows[0].n).toBe(6);
    });

    it('still refuses a shape that is not in WGS 84', async () => {
      await expect(
        owner.query(
          `INSERT INTO feature_current (org_id, scope, entity, attrs, geom, valid_from, tx_time, obs_id, creator_sub, created_at, author_sub)
           VALUES ($1, $2, gen_random_uuid(), '{}'::jsonb, 'SRID=3857;POINT(1 1)'::geometry, now(), now(), gen_random_uuid(), 'a', now(), 'a')`,
          [orgA, scope],
        ),
      ).rejects.toThrow(/feature_current_geom_srid_4326_check/);
    });
  });
});
