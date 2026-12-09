// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Search-index integration suite: proves on a real PostGIS 17 that
//
//   1. reconcileItem fills feature_search from each layer's latest
//      versions, and a second run is a no-op,
//   2. the REAL DataLayerEngine.searchFeatures SQL is served by the one
//      shared trigram index (no scan of observation),
//   3. results are identical with and without the table (the fallback
//      scan), so the table only accelerates the ghost-safe candidate ->
//      collapse -> recheck pipeline, never changes it,
//   4. the write trigger keeps the table in step: edits, tombstones,
//      emptied fields, and an older version arriving late,
//   5. a transaction that was already writing when a field was registered
//      (its trigger did not see the registry row) is waited for, so its
//      row is not missed,
//   6. unmarking a field clears it, and
//   7. the old idx_ggs partial indexes are dropped once the layer is ready.
//
// Skipped unless TEST_DATABASE_URL is set, because it needs a live
// PostGIS (matching prod: postgis/postgis:17-3.6):
//
//   docker run -d --name ggpg -e POSTGRES_PASSWORD=gg \
//     -p 55432:5432 postgis/postgis:17-3.6
//   TEST_DATABASE_URL=postgres://postgres:gg@localhost:55432/postgres \
//     pnpm -C apps/portal-api test -- --testPathPatterns search-index.pg
//
// Runs in its OWN database (gg_search_idx_test, dropped + recreated
// per run) because jest runs spec files in parallel workers and the
// ghost-feature suite (engine/data-layer.pg.spec.ts) drops and
// reseeds an `observation` table of its own on the default database.
//
// The observation DDL mirrors the real migrations the same way that
// suite's does (20260508081000 column shape, composite PK, RANGE
// partitioning on tx_time), with TWO partitions so index propagation
// and per-partition planning are actually exercised.

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Pool, type PoolClient } from 'pg';
import { Prisma } from '@prisma/client';

import { DataLayerSearchIndexService } from './search-index.service.js';
import { DataLayerEngine } from '../engine/data-layer.js';
import { EngineService } from '../engine/engine.service.js';
import { TileCacheService } from '../engine/tile-cache.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { DataLayerLayerShape } from './tables.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

// Same guard as data-layer.pg.spec.ts: in CI (REQUIRE_PG_SPECS=1) a
// missing database must fail the job, not skip the suite. A skipped
// suite reads as green, which is how the #215 class of bug ships.
if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the pg-backed '
    + 'search-index suite would silently skip.',
  );
}

jest.setTimeout(180_000);

const DB_NAME = 'gg_search_idx_test';

const FEATURE_SEARCH_MIGRATION = '../../prisma/migrations/20261209100000_feature_search/migration.sql';

/**
 * Same Prisma-surface bridge the ghost-feature suite uses, plus a
 * query capture: the EXPLAIN assertions below replay the exact
 * parameterized text + values searchFeatures sent, so the plan we
 * assert on is the plan prod gets, not a hand-transcribed copy.
 */
function prismaBridge(q: Pool | PoolClient) {
  const captured: Array<{ text: string; values: unknown[] }> = [];
  const bridge = {
    captured,
    async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
      const s = Prisma.sql(strings, ...values);
      captured.push({ text: s.text, values: s.values });
      const res = await q.query({ text: s.text, values: s.values });
      return res.rows;
    },
    async $executeRaw(strings: TemplateStringsArray, ...values: unknown[]) {
      const s = Prisma.sql(strings, ...values);
      const res = await q.query({ text: s.text, values: s.values });
      return res.rowCount ?? 0;
    },
    async $queryRawUnsafe(text: string, ...values: unknown[]) {
      const res = await q.query({ text, values });
      return res.rows;
    },
    async $executeRawUnsafe(text: string, ...values: unknown[]) {
      const res = await q.query({ text, values });
      return res.rowCount ?? 0;
    },
    // Interactive transaction on one connection, so SET LOCAL holds
    // for the statement after it, as it does under Prisma.
    async $transaction(fn: (tx: unknown) => Promise<unknown>) {
      const client = await (q as Pool).connect();
      try {
        await client.query('BEGIN');
        const out = await fn(prismaBridge(client));
        await client.query('COMMIT');
        return out;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  };
  return bridge as unknown as PrismaService & { captured: typeof captured };
}


d('feature_search attribute search against real PostGIS', () => {
  let admin: Pool;
  let pool: Pool;
  let prisma: PrismaService & {
    captured: Array<{ text: string; values: unknown[] }>;
  };
  let svc: DataLayerSearchIndexService;
  let engine: DataLayerEngine;

  const itemId = randomUUID();
  const layerId = 'layer-1';
  const scope = `data_layer:${itemId}:${layerId}`;
  const fieldKey = (f: string) => `${scope}:${f}`;

  const eHit = randomUUID();
  const eGhost = randomUUID();
  const eDeleted = randomUUID();

  const searchableLayer = (searchable: boolean): DataLayerLayerShape[] => [
    {
      id: layerId,
      geometryType: 'point',
      fields: [
        { name: 'OWNER', type: 'string', ...(searchable ? { searchable } : {}) },
        { name: 'APN', type: 'string', ...(searchable ? { searchable } : {}) },
        { name: 'NOTE', type: 'string' },
      ],
    },
  ];

  beforeAll(async () => {
    // Dedicated database per run: see the header comment.
    admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
    const url = new URL(TEST_URL!);
    url.pathname = `/${DB_NAME}`;
    pool = new Pool({ connectionString: url.toString(), max: 8 });
    prisma = prismaBridge(pool);
    svc = new DataLayerSearchIndexService(prisma);
    engine = new DataLayerEngine(
      new EngineService(prisma),
      prisma,
      new TileCacheService(),
    );

    await pool.query(`CREATE EXTENSION IF NOT EXISTS postgis`);
    await pool.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`);
    await pool.query(`CREATE EXTENSION IF NOT EXISTS btree_gin`);
    await pool.query(`
      CREATE TABLE observation (
        id           UUID        NOT NULL,
        tx_time      TIMESTAMPTZ NOT NULL DEFAULT now(),
        valid_from   TIMESTAMPTZ NOT NULL,
        valid_to     TIMESTAMPTZ,
        scope        TEXT        NOT NULL,
        entity       UUID        NOT NULL,
        kind         TEXT        NOT NULL CHECK (
                       kind IN ('create','update','delete','derive','observe')
                     ),
        attrs        JSONB,
        geom         GEOMETRY(Geometry, 4326),
        cell         CHAR(15),
        author_sub   TEXT        NOT NULL,
        source       JSONB       NOT NULL,
        parents      UUID[]      NOT NULL DEFAULT '{}',
        PRIMARY KEY (id, tx_time)
      ) PARTITION BY RANGE (tx_time)
    `);
    await pool.query(`
      CREATE TABLE observation_p_a PARTITION OF observation
        FOR VALUES FROM ('2020-01-01') TO ('2026-07-01')
    `);
    await pool.query(`
      CREATE TABLE observation_p_b PARTITION OF observation
        FOR VALUES FROM ('2026-07-01') TO ('2100-01-01')
    `);
    // Prod's standing index set (post-20260618120000): the plans we
    // assert on must be chosen against the same alternatives.
    await pool.query(
      `CREATE INDEX observation_geom_gix ON observation USING GIST (geom)`,
    );
    await pool.query(
      `CREATE INDEX observation_scope_entity_validfrom_idx
         ON observation (scope, entity, valid_from DESC)`,
    );
    await pool.query(
      `CREATE INDEX observation_attrs_gin
         ON observation USING GIN (attrs jsonb_path_ops)`,
    );
    await pool.query(
      `CREATE INDEX observation_tx_time_idx ON observation (tx_time DESC)`,
    );

    // The index DDL runs inside the owner-rights functions from the
    // real migration (RB-06 step 7). This database is hand-built, so
    // install them from the migration file. The login is a superuser
    // with no stamp, the same shape as a self-hosted owner.
    await pool.query(
      readFileSync(
        join(__dirname, '../../prisma/migrations/20261207100000_owner_rights_observation_index_ddl/migration.sql'),
        'utf8',
      ),
    );

    // The feature_search tables and the write trigger, from the real
    // migration. Nothing is registered yet, so the seed below goes in
    // through the trigger's cheap early exit and the fill has to
    // backfill it, the upgrade path of an existing install.
    await pool.query(readFileSync(join(__dirname, FEATURE_SEARCH_MIGRATION), 'utf8'));

    // 50k live entities split across both partitions, plus 20k rows
    // of another scope as cross-layer noise the partial indexes must
    // exclude. Bulk SQL instead of 50k engine writes purely for
    // seed speed; searchFeatures only reads.
    await pool.query(`
      INSERT INTO observation
        (id, tx_time, valid_from, scope, entity, kind, attrs, geom,
         author_sub, source)
      SELECT
        gen_random_uuid(),
        ts, ts, '${scope}', gen_random_uuid(), 'create',
        jsonb_build_object(
          'OWNER', 'Owner ' || md5(g::text),
          'APN', lpad(g::text, 9, '0'),
          'NOTE', 'lorem ipsum'
        ),
        ST_SetSRID(ST_MakePoint(-80 + (g % 1000) * 0.0001,
                                39 + (g / 1000) * 0.0001), 4326),
        'itest', '{}'::jsonb
      FROM (
        SELECT g,
               CASE WHEN g % 2 = 0
                 THEN TIMESTAMPTZ '2026-06-15 00:00:00Z' + (g || ' seconds')::interval
                 ELSE TIMESTAMPTZ '2026-07-15 00:00:00Z' + (g || ' seconds')::interval
               END AS ts
        FROM generate_series(1, 50000) g
      ) series
    `);
    await pool.query(`
      INSERT INTO observation
        (id, tx_time, valid_from, scope, entity, kind, attrs,
         author_sub, source)
      SELECT
        gen_random_uuid(),
        TIMESTAMPTZ '2026-06-01 00:00:00Z' + (g || ' seconds')::interval,
        TIMESTAMPTZ '2026-06-01 00:00:00Z' + (g || ' seconds')::interval,
        'data_layer:${randomUUID()}:other', gen_random_uuid(), 'create',
        jsonb_build_object('OWNER', 'Palavido Decoy ' || g),
        'itest', '{}'::jsonb
      FROM generate_series(1, 20000) g
    `);

    // Targeted history rows: the query text is 'Palavido'.
    //   eHit:     latest version matches            -> the one hit
    //   eGhost:   OLD version matches, latest not   -> excluded
    //   eDeleted: matched, then tombstoned          -> excluded
    // The fill keeps only each entity's latest value, but the table is
    // allowed to be a superset, so the collapse + recheck still has to
    // keep eGhost and eDeleted out. Identical results with and without
    // the table proves it changed nothing about ghost handling.
    const seedRow = async (
      entity: string,
      kind: 'create' | 'update' | 'delete',
      attrs: Record<string, unknown> | null,
      at: string,
    ) => {
      await pool.query(
        `INSERT INTO observation
           (id, tx_time, valid_from, scope, entity, kind, attrs, geom,
            author_sub, source)
         VALUES ($1, $2, $2, $3, $4, $5, $6,
                 ST_SetSRID(ST_MakePoint(-79.9, 38.9), 4326),
                 'itest', '{}'::jsonb)`,
        [randomUUID(), at, scope, entity, kind, attrs],
      );
    };
    await seedRow(
      eHit,
      'create',
      { OWNER: 'Palavido Farms LLC', APN: '999000111' },
      '2026-07-20 00:00:00Z',
    );
    await seedRow(
      eGhost,
      'create',
      { OWNER: 'Palavido Ghost Ranch', APN: '999000222' },
      '2026-07-20 00:00:00Z',
    );
    await seedRow(
      eGhost,
      'update',
      { OWNER: 'Renamed Holdings', APN: '999000222' },
      '2026-07-21 00:00:00Z',
    );
    await seedRow(
      eDeleted,
      'create',
      { OWNER: 'Palavido Estate (gone)', APN: '999000333' },
      '2026-07-20 00:00:00Z',
    );
    await seedRow(eDeleted, 'delete', null, '2026-07-21 00:00:00Z');

    await pool.query(`ANALYZE observation`);
  });

  afterAll(async () => {
    await pool?.end();
    // Leave the database in place for post-mortem poking; the next
    // run drops it first.
    await admin?.end();
  });

  const search = () =>
    engine.searchFeatures({
      itemId,
      layerId,
      q: 'Palavido',
      fields: ['OWNER', 'APN'],
      limit: 10,
    });

  const count = async (field?: string) =>
    Number(
      (
        await pool.query(
          `SELECT count(*) AS n FROM feature_search WHERE scope = $1 ${field ? 'AND field = $2' : ''}`,
          field ? [scope, field] : [scope],
        )
      ).rows[0].n,
    );

  const planOf = async () => {
    const q = prisma.captured[prisma.captured.length - 1]!;
    const explained = await pool.query({
      text: `EXPLAIN (COSTS OFF) ${q.text}`,
      values: q.values,
    });
    return explained.rows.map((r) => r['QUERY PLAN'] as string).join('\n');
  };

  it('reconcileItem registers and fills each searchable field from the latest versions, once', async () => {
    const res = await svc.reconcileItem(itemId, searchableLayer(true));
    expect(new Set(res.created)).toEqual(new Set([fieldKey('OWNER'), fieldKey('APN')]));
    expect(res.dropped).toEqual([]);
    expect(res.skippedFields).toEqual([]);

    // 50,000 seeded + eHit + eGhost live; eDeleted's latest is a tombstone.
    expect(await count('OWNER')).toBe(50_002);
    expect(await count('APN')).toBe(50_002);
    // Autovacuum would do this soon after a fill; the plan check below
    // needs the statistics now.
    await pool.query(`ANALYZE feature_search`);
    const ghost = await pool.query(
      `SELECT value FROM feature_search WHERE scope = $1 AND entity = $2 AND field = 'OWNER'`,
      [scope, eGhost],
    );
    expect(ghost.rows[0]!.value).toBe('Renamed Holdings');
    const ready = await pool.query(
      `SELECT count(*) AS n FROM feature_search_field WHERE scope = $1 AND ready_at IS NOT NULL`,
      [scope],
    );
    expect(Number(ready.rows[0].n)).toBe(2);

    const again = await svc.reconcileItem(itemId, searchableLayer(true));
    expect(again.created).toEqual([]);
    expect(new Set(again.kept)).toEqual(new Set([fieldKey('OWNER'), fieldKey('APN')]));
    expect(await count('OWNER')).toBe(50_002);
  });

  it('the REAL searchFeatures SQL is served by the shared index, with no scan of observation', async () => {
    const out = await search();
    expect(out.results.map((r) => r.id)).toEqual([eHit]);
    expect(out.results[0]!.properties.OWNER).toBe('Palavido Farms LLC');
    expect(out.truncated).toBe(false);

    const plan = await planOf();
    expect(prisma.captured[prisma.captured.length - 1]!.text).toContain('FROM feature_search');
    expect(plan).toMatch(/feature_search_value_trgm_idx/);
    expect(plan).not.toMatch(/Seq Scan on observation/);
    expect(plan).not.toMatch(/Seq Scan on feature_search/);
  });

  it('results are identical through the fallback scan (fill not finished)', async () => {
    const viaTable = await search();
    await pool.query(`UPDATE feature_search_field SET ready_at = NULL WHERE scope = $1`, [scope]);
    try {
      const viaScan = await search();
      expect(viaScan).toEqual(viaTable);
      expect(prisma.captured[prisma.captured.length - 1]!.text).not.toContain('FROM feature_search\n');
      expect(await planOf()).toMatch(/Seq Scan on observation|Bitmap Heap Scan on observation/);
    } finally {
      await pool.query(`UPDATE feature_search_field SET ready_at = now() WHERE scope = $1`, [scope]);
    }
  });

  it('the exact (barcode) path reads candidates from the table too', async () => {
    const out = await engine.searchFeatures({
      itemId,
      layerId,
      q: '999000111',
      fields: ['APN'],
      limit: 10,
      exact: true,
    });
    expect(out.results.map((r) => r.id)).toEqual([eHit]);
    expect(prisma.captured[prisma.captured.length - 1]!.text).toContain('FROM feature_search');
  });

  it('the write trigger keeps the table in step: edit, late older version, empty field, tombstone', async () => {
    const write = async (
      entity: string,
      kind: 'create' | 'update' | 'delete',
      attrs: Record<string, unknown> | null,
      at: string,
    ) => {
      await pool.query(
        `INSERT INTO observation
           (id, tx_time, valid_from, scope, entity, kind, attrs, author_sub, source)
         VALUES ($1, $2, $2, $3, $4, $5, $6, 'itest', '{}'::jsonb)`,
        [randomUUID(), at, scope, entity, kind, attrs],
      );
    };
    const found = async () => (await search()).results.map((r) => r.id);

    // An edit makes a feature newly match.
    await write(eGhost, 'update', { OWNER: 'Palavido Reborn', APN: '999000222' }, '2026-07-22 00:00:00Z');
    expect(await found()).toEqual(expect.arrayContaining([eHit, eGhost]));

    // An older version arriving late must not win.
    await write(eGhost, 'update', { OWNER: 'Stale Name', APN: '999000222' }, '2026-07-10 00:00:00Z');
    expect(await found()).toEqual(expect.arrayContaining([eGhost]));

    // A field that goes empty drops its value.
    await write(eGhost, 'update', { APN: '999000222' }, '2026-07-23 00:00:00Z');
    expect(await found()).toEqual([eHit]);
    expect(await count('OWNER')).toBe(50_001 + 0); // eGhost's OWNER gone

    // A tombstone removes every field.
    await write(eHit, 'delete', null, '2026-07-24 00:00:00Z');
    expect(await found()).toEqual([]);
    expect(
      Number(
        (
          await pool.query(
            `SELECT count(*) AS n FROM feature_search WHERE scope = $1 AND entity = $2`,
            [scope, eHit],
          )
        ).rows[0].n,
      ),
    ).toBe(0);
  });

  it('a transaction already writing when a field is registered is waited for, so its row is not missed', async () => {
    const lateScope = `data_layer:${randomUUID()}:late`;
    const lateEntity = randomUUID();
    const lateLayer = (searchable: boolean): DataLayerLayerShape[] => [
      {
        id: 'late',
        geometryType: 'point',
        fields: [{ name: 'OWNER', type: 'string', ...(searchable ? { searchable } : {}) }],
      },
    ];
    const lateItem = lateScope.split(':')[1]!;
    const holder = await pool.connect();
    try {
      // Written, not committed: its trigger finds no registry row.
      await holder.query('BEGIN');
      await holder.query(
        `INSERT INTO observation
           (id, tx_time, valid_from, scope, entity, kind, attrs, author_sub, source)
         VALUES ($1, now(), now(), $2, $3, 'create', '{"OWNER":"Concurrent Holdings"}', 'itest', '{}'::jsonb)`,
        [randomUUID(), lateScope, lateEntity],
      );
      let done = false;
      const running = svc
        .reconcileItem(lateItem, lateLayer(true))
        .then((r) => {
          done = true;
          return r;
        });
      await new Promise((resolve) => setTimeout(resolve, 900));
      // Still waiting on the open transaction.
      expect(done).toBe(false);
      await holder.query('COMMIT');
      const res = await running;
      expect(res.created).toEqual([`${lateScope}:OWNER`]);
    } finally {
      holder.release();
    }
    const out = await engine.searchFeatures({
      itemId: lateItem,
      layerId: 'late',
      q: 'Concurrent',
      fields: ['OWNER'],
      limit: 10,
    });
    expect(out.results.map((r) => r.id)).toEqual([lateEntity]);
    expect(prisma.captured[prisma.captured.length - 1]!.text).toContain('FROM feature_search');
  });

  it('unmarking the fields clears the registry and the stored values', async () => {
    const res = await svc.reconcileItem(itemId, searchableLayer(false));
    expect(new Set(res.dropped)).toEqual(new Set([fieldKey('OWNER'), fieldKey('APN')]));
    expect(await count()).toBe(0);
    const reg = await pool.query(`SELECT 1 FROM feature_search_field WHERE scope = $1`, [scope]);
    expect(reg.rows).toEqual([]);
    // Search still works, through the scan.
    const out = await search();
    expect(out.truncated).toBe(false);
  });

  it('drops the old per-layer partial index once the layer is filled', async () => {
    const legacy = `idx_ggs_${DataLayerSearchIndexService.scopeHash(scope)}_0123456789abcdef`;
    await pool.query(
      `CREATE INDEX "${legacy}" ON observation USING gin ((attrs->>'OWNER') gin_trgm_ops)
         WHERE scope = '${scope}'`,
    );
    const res = await svc.reconcileItem(itemId, searchableLayer(true));
    expect(res.dropped).toEqual([legacy]);
    const left = await pool.query(`SELECT 1 FROM pg_indexes WHERE indexname = $1`, [legacy]);
    expect(left.rows).toEqual([]);
  });

  it('the trigger function pins its search_path, so a restore with an empty one still works', async () => {
    const r = await pool.query(
      `SELECT proconfig FROM pg_proc WHERE proname = 'observation_sync_feature_search'`,
    );
    expect(r.rows[0]!.proconfig).toEqual(['search_path=pg_catalog']);
  });

  it('replace-style delete of a scope clears its stored values', async () => {
    await pool.query(`DELETE FROM feature_search WHERE scope = $1`, [scope]);
    expect(await count()).toBe(0);
  });
});
