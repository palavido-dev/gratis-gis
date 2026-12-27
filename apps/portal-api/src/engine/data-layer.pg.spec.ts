// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Ghost-feature regression suite: runs the engine's ACTUAL generated
// SQL against a real PostGIS. The observation log stores versions of
// entities; every filtered read must collapse to the latest version
// per entity BEFORE evaluating predicates, or old versions resurrect
// features that are deleted or no longer match. These tests seed the
// concrete scenarios from the 2026-07-26 review and would all fail
// against the pre-fix filter-then-collapse SQL.
//
// Skipped unless TEST_DATABASE_URL is set, because it needs a live
// PostGIS (matching prod: postgis/postgis:17-3.6):
//
//   docker run -d --name ggpg -e POSTGRES_PASSWORD=gg \
//     -p 55432:5432 postgis/postgis:17-3.6
//   TEST_DATABASE_URL=postgres://postgres:gg@localhost:55432/postgres \
//     pnpm -C apps/portal-api test -- data-layer.pg
//
// The `observation` DDL below is copied from the real migrations
// (20260507120000_engine_observation_log column shape, as re-declared
// by 20260508081000_partition_observation_table with the composite PK
// and RANGE partitioning on tx_time). Two deliberate simplifications,
// both faithful to what the engine SQL can observe:
//   - pg_partman only automates partition creation; a single wide
//     partition preserves partitioned-table planner behaviour without
//     needing the extension inside the stock postgis image.
//   - observation_cell_idx and observation_attrs_trgm are absent
//     because later migrations (20260510180000, 20260618120000)
//     dropped them; the live index set is what prod has.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GoneException, ServiceUnavailableException } from '@nestjs/common';
import { Client as PgClient, Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import type { Item } from '@prisma/client';
import { uuidv7, type GeoJsonGeometry } from '@gratis-gis/engine';

import { DataLayerEngine, dataLayerScope } from './data-layer.js';
import { AreaOfInterestService } from '../area-of-interest/area-of-interest.service.js';
import { EngineService } from './engine.service.js';
import { FEATURE_WRITE_LOCK_BUCKETS, featureWriteLocksSql } from './feature-locks.js';
import { TileCacheService } from './tile-cache.service.js';
import { DataLayerFeaturesService } from '../data-layer/features.service.js';
import { DerivedLayersService } from '../derived-layers/derived-layers.service.js';
import { GeocodingService } from '../geocoding/geocoding.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { AuthUser, AuthSyncService } from '../auth/auth-sync.service.js';
import type { ItemBboxRefreshService } from '../items/item-bbox-refresh.service.js';
import type { DerivedLayerCacheRefreshService } from '../derived-layers/cache-refresh.service.js';
import type { SharingService } from '../items/sharing.service.js';

/**
 * A collaborator stub that still fails typecheck when the real method
 * is renamed. `as never` on a bare object literal erases the parameter
 * type entirely, so this suite kept passing a `refreshItemBbox` stub
 * for three commits after the method became `noteFeatureWrite`; the
 * only thing that noticed was CI, where this suite actually runs.
 * Requiring the keys to exist on T means a rename breaks the build on
 * a laptop with no database.
 */
function stub<T>(impl: Partial<Record<keyof T, unknown>>): T {
  return impl as T;
}

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

// CI sets REQUIRE_PG_SPECS=1 so this suite can never silently skip
// there. A describe.skip looks identical to a pass in the job
// summary, which is exactly how the void-column regression (#215)
// shipped: the suite that would have caught it "passed" by not
// running. Failing the module load makes the absence of a database
// loud.
if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the pg-backed '
    + 'engine suite would silently skip. Point TEST_DATABASE_URL at a '
    + 'throwaway PostGIS or unset REQUIRE_PG_SPECS.',
  );
}

jest.setTimeout(180_000);

/**
 * The engine talks to the database through the REAL PrismaClient with
 * the same @prisma/adapter-pg driver adapter prod runs, not through a
 * hand-rolled pg bridge. This is the point of the suite (#215): a
 * bridge that maps $queryRaw onto pg's own query() faithfully renders
 * the SQL but not the adapter's deserialization, and node-postgres
 * happily tolerates result shapes the adapter rejects. The concrete
 * case: pg_advisory_xact_lock() returns void, the adapter throws
 * UnsupportedNativeDataType on a void result column, and the old
 * bridge masked exactly that, so the engine's $queryRaw-on-void bug
 * shipped with this suite green. Same client, same adapter, same
 * failure surface as production.
 */
function adapterClient(url: string): {
  client: PrismaClient;
  prisma: PrismaService;
} {
  const client = new PrismaClient({
    adapter: new PrismaPg({ connectionString: url, max: 8 }),
  });
  // The engine types its handle as the Nest PrismaService, which is
  // PrismaClient plus lifecycle hooks the engine never calls.
  return { client, prisma: client as unknown as PrismaService };
}

/** Slippy-map tile coordinates containing a lng/lat at zoom z. */
function tileFor(z: number, lng: number, lat: number): { x: number; y: number } {
  const n = 2 ** z;
  const x = Math.floor(((lng + 180) / 360) * n);
  const latRad = (lat * Math.PI) / 180;
  const y = Math.floor(
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n,
  );
  return { x, y };
}

/** UUIDs land verbatim in the MVT string table, so raw byte search is
 *  a dependency-free way to assert feature presence in a tile. The
 *  driver adapter returns bytea as Uint8Array rather than Buffer
 *  (the Prisma 7 bytea change), so normalize before searching:
 *  Uint8Array's own toString ignores encodings and would silently
 *  match nothing. */
function tileContains(mvt: Buffer | Uint8Array, entityId: string): boolean {
  return Buffer.from(mvt).toString('latin1').includes(entityId);
}

const PRINCIPAL = { sub: 'itest-user', displayName: 'ITest' };

d('observation-log read paths against real PostGIS', () => {
  let pool: Pool;
  let client: PrismaClient;
  let prisma: PrismaService;
  let engineSvc: EngineService;

  /** Fresh adapter per call site that needs an empty tile cache
   *  (mvtTile caches by key; tests write between tile reads). */
  const makeEngine = () =>
    new DataLayerEngine(
      engineSvc,
      prisma,
      new TileCacheService(),
    );

  /** Strictly-increasing valid_from per write so latest-picking is
   *  deterministic in tests (prod writes stamp `new Date()`; two
   *  same-millisecond writes tie-break on tx_time and then
   *  arbitrarily, which a regression test must not depend on). */
  let clock = Date.parse('2026-07-01T00:00:00Z');
  const nextTs = () => new Date((clock += 1000));

  async function seed(
    scope: string,
    entity: string,
    kind: 'create' | 'update' | 'delete',
    attrs: Record<string, unknown> | null,
    lngLat: [number, number] | null,
  ): Promise<void> {
    const ts = nextTs();
    await engineSvc.write({
      scope,
      entity,
      kind,
      validFrom: ts,
      validTo: null,
      txTime: ts,
      attrs,
      geom: lngLat ? { type: 'Point', coordinates: lngLat } : null,
      author: PRINCIPAL,
      source: { kind: 'itest' },
      parents: [],
    });
  }

  beforeAll(async () => {
    // The pool is for test-side DDL and raw assertions only; the code
    // under test goes through the real driver adapter.
    pool = new Pool({ connectionString: TEST_URL, max: 8 });
    ({ client, prisma } = adapterClient(TEST_URL!));
    engineSvc = new EngineService(prisma);
    await pool.query(`CREATE EXTENSION IF NOT EXISTS postgis`);
    await pool.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`);
    await pool.query(`CREATE EXTENSION IF NOT EXISTS btree_gin`);
    await pool.query(`DROP TABLE IF EXISTS observation CASCADE`);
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
      CREATE TABLE observation_p_itest PARTITION OF observation
        FOR VALUES FROM ('2020-01-01') TO ('2100-01-01')
    `);
    await pool.query(
      `CREATE INDEX observation_geom_gix ON observation USING GIST (geom)`,
    );
    await pool.query(
      `CREATE INDEX observation_scope_entity_validfrom_idx
         ON observation (scope, entity, valid_from DESC)`,
    );
    // The feature_search tables and write trigger, from the real migration.
    await pool.query('DROP TABLE IF EXISTS feature_search, feature_search_field');
    await pool.query(
      readFileSync(
        join(__dirname, '../../prisma/migrations/20261209100000_feature_search/migration.sql'),
        'utf8',
      ),
    );
    await pool.query(
      `CREATE INDEX observation_attrs_gin
         ON observation USING GIN (attrs jsonb_path_ops)`,
    );
    await pool.query(
      `CREATE INDEX observation_tx_time_idx ON observation (tx_time DESC)`,
    );
    // Mirrors migration 20260903150000_observation_notify_trigger, the
    // write-side half of tile cache invalidation. Scenario 10 proves
    // it fires for every write path; if the migration changes, change
    // this copy too.
    await pool.query(`
      CREATE OR REPLACE FUNCTION observation_notify_written() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_notify('gg_observation_written', NEW.scope);
        RETURN NULL;
      END
      $$
    `);
    await pool.query(`
      CREATE TRIGGER observation_notify_written
        AFTER INSERT ON observation
        FOR EACH ROW EXECUTE FUNCTION observation_notify_written()
    `);
    // The registry the engine asks before reading feature_current. Empty:
    // no layer here is registered, so every read in this suite takes the
    // log path it was written for. The parity of the two paths is proven
    // in feature-current.pg.spec.ts, against the real migrations.
    await pool.query('DROP TABLE IF EXISTS feature_current_scope');
    await pool.query(`
      CREATE TABLE feature_current_scope (
        scope TEXT PRIMARY KEY,
        org_id UUID NOT NULL,
        ready_at TIMESTAMPTZ,
        checked_at TIMESTAMPTZ,
        row_count BIGINT,
        next_due TIMESTAMPTZ
      )
    `);
    await pool.query(`DROP TABLE IF EXISTS item`);
    await pool.query(`
      CREATE TABLE item (
        id uuid PRIMARY KEY,
        data_json jsonb NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
  });

  afterAll(async () => {
    await client.$disconnect();
    await pool.end();
  });

  // Shared geography: features live near (-79.90, 38.90); the "old
  // location" bbox and the "new location" bbox are disjoint.
  const IN_BBOX: [number, number, number, number] = [-80.0, 38.8, -79.8, 39.0];
  const AWAY: [number, number] = [-78.5, 39.5];
  const AWAY_BBOX: [number, number, number, number] = [-78.6, 39.4, -78.4, 39.6];
  const HERE: [number, number] = [-79.9, 38.9];

  describe('scenario 1: attribute edit (Open -> Closed)', () => {
    const itemId = uuidv7();
    const layerId = 'layer-1';
    const scope = dataLayerScope(itemId, layerId);
    const entity = uuidv7();

    beforeAll(async () => {
      await seed(scope, entity, 'create', { STATUS: 'Open' }, HERE);
      await seed(scope, entity, 'update', { STATUS: 'Closed' }, HERE);
    });

    it('pageFeatures q=Open returns NOTHING (old version must not resurrect)', async () => {
      const out = await makeEngine().pageFeatures({
        itemId,
        layerId,
        q: 'Open',
        limit: 100,
      });
      expect(out.features).toHaveLength(0);
      expect(out.truncated).toBe(false);
    });

    it('pageFeatures q=Closed returns the live version', async () => {
      const out = await makeEngine().pageFeatures({
        itemId,
        layerId,
        q: 'Closed',
        limit: 100,
      });
      expect(out.features.map((f) => f.id)).toEqual([entity]);
      expect(out.features[0]!.properties.STATUS).toBe('Closed');
    });

    // The `where` predicate is version dependent, so it has to sit
    // OUTSIDE the DISTINCT ON collapse. Inside it, "latest" would
    // silently mean "latest row that still matches", and editing a
    // feature out of the filter would bring its previous version
    // back rather than removing the row. Same trap the free-text
    // search above pins; this pins it for the attribute predicate the
    // attribute table now sends.
    it('pageFeatures where STATUS=Open returns NOTHING (no ghost)', async () => {
      const out = await makeEngine().pageFeatures({
        itemId,
        layerId,
        limit: 100,
        where: {
          combinator: 'all',
          clauses: [{ field: 'STATUS', op: '==', value: 'Open' }],
        },
      });
      expect(out.features).toHaveLength(0);
    });

    it('pageFeatures where STATUS=Closed returns the live version', async () => {
      const out = await makeEngine().pageFeatures({
        itemId,
        layerId,
        limit: 100,
        where: {
          combinator: 'all',
          clauses: [{ field: 'STATUS', op: '==', value: 'Closed' }],
        },
      });
      expect(out.features.map((f) => f.id)).toEqual([entity]);
    });

    it('pageFeatures where != Closed excludes it, and != Open keeps it', async () => {
      const engine = makeEngine();
      const notClosed = await engine.pageFeatures({
        itemId,
        layerId,
        limit: 100,
        where: {
          combinator: 'all',
          clauses: [{ field: 'STATUS', op: '!=', value: 'Closed' }],
        },
      });
      expect(notClosed.features).toHaveLength(0);
      const notOpen = await engine.pageFeatures({
        itemId,
        layerId,
        limit: 100,
        where: {
          combinator: 'all',
          clauses: [{ field: 'STATUS', op: '!=', value: 'Open' }],
        },
      });
      expect(notOpen.features.map((f) => f.id)).toEqual([entity]);
    });

    it('pageFeatures where on an absent field matches nothing, and its null test matches', async () => {
      // JSONB has no schema, so a filter naming a column this layer
      // does not have has to read as "no value recorded" rather than
      // as an error or as a match.
      const engine = makeEngine();
      const eq = await engine.pageFeatures({
        itemId,
        layerId,
        limit: 100,
        where: {
          combinator: 'all',
          clauses: [{ field: 'NOPE', op: '==', value: 'x' }],
        },
      });
      expect(eq.features).toHaveLength(0);
      const isNull = await engine.pageFeatures({
        itemId,
        layerId,
        limit: 100,
        where: {
          combinator: 'all',
          clauses: [{ field: 'NOPE', op: 'is-null', value: '' }],
        },
      });
      expect(isNull.features.map((f) => f.id)).toEqual([entity]);
    });

    it('searchFeatures q=Open returns NOTHING; q=Closed hits with latest geometry', async () => {
      const engine = makeEngine();
      const miss = await engine.searchFeatures({
        itemId,
        layerId,
        q: 'Open',
        limit: 8,
      });
      expect(miss.results).toHaveLength(0);
      const hit = await engine.searchFeatures({
        itemId,
        layerId,
        q: 'Closed',
        limit: 8,
      });
      expect(hit.results.map((r) => r.id)).toEqual([entity]);
      expect(hit.results[0]!.point).toEqual(HERE);
    });

    it('searchFeatures exact matches a whole value only, ignoring case and end spaces', async () => {
      const engine = makeEngine();
      const whole = await engine.searchFeatures({
        itemId,
        layerId,
        q: '  cLOSED ',
        fields: ['STATUS'],
        limit: 8,
        exact: true,
      });
      expect(whole.results.map((r) => r.id)).toEqual([entity]);
      const part = await engine.searchFeatures({
        itemId,
        layerId,
        q: 'Clos',
        fields: ['STATUS'],
        limit: 8,
        exact: true,
      });
      expect(part.results).toHaveLength(0);
      const old = await engine.searchFeatures({
        itemId,
        layerId,
        q: 'Open',
        fields: ['STATUS'],
        limit: 8,
        exact: true,
      });
      expect(old.results).toHaveLength(0);
      const noFields = await engine.searchFeatures({
        itemId,
        layerId,
        q: 'Closed',
        limit: 8,
        exact: true,
      });
      expect(noFields.results).toHaveLength(0);
    });

    it('unfiltered listFeatures returns exactly the Closed version', async () => {
      const out = await makeEngine().listFeatures({ itemId, layerId });
      expect(out.features).toHaveLength(1);
      expect(out.features[0]!.id).toBe(entity);
      expect(out.features[0]!.properties.STATUS).toBe('Closed');
    });

    it('bbox-filtered listFeatures also returns the Closed version (filter did not hide the live row)', async () => {
      const out = await makeEngine().listFeatures({
        itemId,
        layerId,
        bbox: IN_BBOX,
      });
      expect(out.features).toHaveLength(1);
      expect(out.features[0]!.properties.STATUS).toBe('Closed');
    });
  });

  describe('scenario 2: create then delete', () => {
    const itemId = uuidv7();
    const layerId = 'layer-1';
    const scope = dataLayerScope(itemId, layerId);
    const deleted = uuidv7();
    const alive = uuidv7();

    beforeAll(async () => {
      await seed(scope, deleted, 'create', { NAME: 'Doomed Depot' }, HERE);
      // ~150m from HERE, deliberately inside the SAME z14 tile so
      // the tile assertion can distinguish "ghost gone" from "tile
      // empty".
      await seed(scope, alive, 'create', { NAME: 'Steady Station' }, [
        -79.899, 38.901,
      ]);
      await seed(scope, deleted, 'delete', null, null);
    });

    it('unfiltered listFeatures omits the deleted entity', async () => {
      const out = await makeEngine().listFeatures({ itemId, layerId });
      expect(out.features.map((f) => f.id)).toEqual([alive].sort());
    });

    it('bbox-filtered listFeatures omits it (old geom row must not resurrect)', async () => {
      const out = await makeEngine().listFeatures({
        itemId,
        layerId,
        bbox: IN_BBOX,
      });
      expect(out.features.map((f) => f.id)).toEqual([alive]);
    });

    it('pageFeatures (no filters) and (bbox + q) omit it', async () => {
      const engine = makeEngine();
      const plain = await engine.pageFeatures({ itemId, layerId, limit: 100 });
      expect(plain.features.map((f) => f.id)).toEqual([alive]);
      const filtered = await engine.pageFeatures({
        itemId,
        layerId,
        bbox: IN_BBOX,
        q: 'Doomed',
        limit: 100,
      });
      expect(filtered.features).toHaveLength(0);
    });

    it('searchFeatures omits it', async () => {
      const out = await makeEngine().searchFeatures({
        itemId,
        layerId,
        q: 'Doomed',
        limit: 8,
      });
      expect(out.results).toHaveLength(0);
    });

    it('the MVT tile for its bbox does not contain it but contains the live neighbour', async () => {
      const { x, y } = tileFor(14, HERE[0], HERE[1]);
      const { mvt } = await makeEngine().mvtTile({
        itemId,
        layerId,
        z: 14,
        x,
        y,
      });
      expect(mvt.length).toBeGreaterThan(0);
      expect(tileContains(mvt, alive)).toBe(true);
      expect(tileContains(mvt, deleted)).toBe(false);
    });

    it('selectionExtent ignores the deleted entity', async () => {
      const engine = makeEngine();
      const both = await engine.selectionExtent({
        itemId,
        layerId,
        entityIds: [deleted, alive],
      });
      // Only the live point contributes: a degenerate 1-point box.
      expect(both).toEqual([-79.899, 38.901, -79.899, 38.901]);
      const only = await engine.selectionExtent({
        itemId,
        layerId,
        entityIds: [deleted],
      });
      expect(only).toBeNull();
    });

    it('iterateFeatures (bbox pushdown) never yields it', async () => {
      const ids: string[] = [];
      for await (const batch of makeEngine().iterateFeatures({
        itemId,
        layerId,
        bbox: IN_BBOX,
        pageSize: 1,
      })) {
        ids.push(...batch.map((f) => f.id));
      }
      expect(ids).toEqual([alive]);
    });

    it('derived-layer read SQL (bbox) omits it', async () => {
      const svc = new DerivedLayersService(prisma);
      const recipe = {
        version: 1,
        source: { kind: 'data_layer', itemId },
        pipeline: [{ tool: 'centroid', params: {} }],
        featureLimit: 1000,
        outputSchema: [],
        bbox: [],
      };
      const { sql, params } = svc.buildReadSql(
        { data: recipe } as unknown as Item,
        { id: itemId, data: { version: 2, storageType: 'postgis' } },
        { bbox: IN_BBOX },
      );
      // buildReadSql targets the 'default' sublayer; re-point the
      // embedded scope literal at the seeded sublayer so the exact
      // generated shape runs against real rows.
      const rows = await pool.query(
        sql.replaceAll(
          `data_layer:${itemId}:default`,
          `data_layer:${itemId}:${layerId}`,
        ),
        params,
      );
      const ids = rows.rows.map((r: { global_id: string }) => r.global_id);
      expect(ids).toEqual([alive]);
    });
  });

  /**
   * Share row-scope (#40) across every read path. Four of the eight v3
   * read endpoints used to drop `rowScope` on the floor, so a share
   * configured "own rows only" was enforced on /features and handed
   * the whole layer over through /features-page, /features-search,
   * /selection-extent and the MVT tile. The tile mattered most: it is
   * what the map renders from and it projects every declared field.
   *
   * The subtle half is WHOSE row it is. Ownership is decided by the
   * entity's `create` observation, so a feature stays yours after
   * someone else edits it. Filtering `author_sub` on the raw version
   * rows instead would fail in both directions at once: it would drop
   * your own feature the moment another grantee touched it, and leak
   * theirs the moment you touched it.
   */
  describe('scenario 7: row-scope narrows every read path (#40)', () => {
    const itemId = uuidv7();
    const layerId = 'layer-rowscope';
    const scope = dataLayerScope(itemId, layerId);
    const mine = uuidv7();
    const theirs = uuidv7();
    const ALICE = { sub: 'alice-sub', displayName: 'Alice' };
    const BOB = { sub: 'bob-sub', displayName: 'Bob' };
    const own = { userId: ALICE.sub };
    const NEAR: [number, number] = [HERE[0] + 0.001, HERE[1] + 0.001];

    async function seedAs(
      author: { sub: string; displayName: string },
      entity: string,
      kind: 'create' | 'update' | 'delete',
      attrs: Record<string, unknown> | null,
      lngLat: [number, number] | null,
    ): Promise<void> {
      const ts = nextTs();
      await engineSvc.write({
        scope,
        entity,
        kind,
        validFrom: ts,
        validTo: null,
        txTime: ts,
        attrs,
        geom: lngLat ? { type: 'Point', coordinates: lngLat } : null,
        author,
        source: { kind: 'itest' },
        parents: [],
      });
    }

    beforeAll(async () => {
      await seedAs(ALICE, mine, 'create', { name: 'Alice feature' }, HERE);
      await seedAs(BOB, theirs, 'create', { name: 'Bob feature' }, NEAR);
      // Bob edits Alice's row. The latest observation on `mine` is now
      // authored by Bob, which is exactly the case a naive
      // author_sub-on-latest filter gets wrong.
      await seedAs(BOB, mine, 'update', { name: 'Alice feature v2' }, HERE);
    });

    it('unscoped reads still see both (the guard is opt-in)', async () => {
      const page = await makeEngine().pageFeatures({ itemId, layerId, limit: 100 });
      expect(page.features.map((f) => f.id).sort()).toEqual([mine, theirs].sort());
    });

    it('pageFeatures carries the creation stamp apart from the last edit', async () => {
      // The table's Edit history columns read these; the page used to
      // return only the _edited_* pair, so Created was always blank.
      const page = await makeEngine().pageFeatures({ itemId, layerId, limit: 100 });
      const row = page.features.find((f) => f.id === mine)!;
      expect(row.properties['_created_by']).toBe(ALICE.sub);
      expect(row.properties['_edited_by']).toBe(BOB.sub);
      expect(typeof row.properties['_created_at']).toBe('string');
      expect(
        Date.parse(row.properties['_created_at'] as string),
      ).toBeLessThan(Date.parse(row.properties['_edited_at'] as string));
    });

    it('pageFeatures returns only rows the caller created', async () => {
      const page = await makeEngine().pageFeatures({
        itemId,
        layerId,
        limit: 100,
        ownRowsOnly: own,
      });
      expect(page.features.map((f) => f.id)).toEqual([mine]);
    });

    it('pageFeatures keeps the scope when a content filter is present', async () => {
      // pageFeatures has two query shapes; the content-filter branch
      // takes a different path through the CTE and must scope too.
      const page = await makeEngine().pageFeatures({
        itemId,
        layerId,
        limit: 100,
        bbox: IN_BBOX,
        ownRowsOnly: own,
      });
      expect(page.features.map((f) => f.id)).toEqual([mine]);
    });

    it('searchFeatures reaches the whole layer but only the caller rows', async () => {
      const all = await makeEngine().searchFeatures({
        itemId,
        layerId,
        q: 'feature',
        limit: 8,
      });
      expect(all.results.map((r) => r.id).sort()).toEqual([mine, theirs].sort());
      const scoped = await makeEngine().searchFeatures({
        itemId,
        layerId,
        q: 'feature',
        limit: 8,
        ownRowsOnly: own,
      });
      expect(scoped.results.map((r) => r.id)).toEqual([mine]);
    });

    it('selectionExtent ignores ids the caller does not own', async () => {
      // A bbox over someone else's rows leaks their location even
      // though it carries no attributes.
      const engine = makeEngine();
      const unscoped = await engine.selectionExtent({
        itemId,
        layerId,
        entityIds: [mine, theirs],
      });
      expect(unscoped).toEqual([HERE[0], HERE[1], NEAR[0], NEAR[1]]);
      const scoped = await engine.selectionExtent({
        itemId,
        layerId,
        entityIds: [mine, theirs],
        ownRowsOnly: own,
      });
      expect(scoped).toEqual([HERE[0], HERE[1], HERE[0], HERE[1]]);
      const noneOwned = await engine.selectionExtent({
        itemId,
        layerId,
        entityIds: [theirs],
        ownRowsOnly: own,
      });
      expect(noneOwned).toBeNull();
    });

    it('ownership follows the create observation, not the last editor', async () => {
      // `mine` was last edited by Bob. It must still be Alice's, and
      // must NOT become Bob's.
      const alice = await makeEngine().pageFeatures({
        itemId,
        layerId,
        limit: 100,
        ownRowsOnly: { userId: ALICE.sub },
      });
      expect(alice.features.map((f) => f.id)).toEqual([mine]);
      const bob = await makeEngine().pageFeatures({
        itemId,
        layerId,
        limit: 100,
        ownRowsOnly: { userId: BOB.sub },
      });
      expect(bob.features.map((f) => f.id)).toEqual([theirs]);
    });

    it('the MVT tile omits features the caller does not own', async () => {
      const { x, y } = tileFor(14, HERE[0], HERE[1]);
      const { mvt } = await makeEngine().mvtTile({
        itemId,
        layerId,
        z: 14,
        x,
        y,
        ownRowsOnly: own,
      });
      expect(tileContains(mvt, mine)).toBe(true);
      expect(tileContains(mvt, theirs)).toBe(false);
    });

    it('a warmed unscoped tile is never served to a row-scoped viewer', async () => {
      // The cache-poisoning case, and the reason optsFingerprint()
      // hashes ownRowsOnly. ONE engine, so both reads share a cache:
      // the unscoped request warms the slot first, exactly as an
      // ordinary viewer would before a scoped one arrives.
      const engine = makeEngine();
      const { x, y } = tileFor(14, HERE[0], HERE[1]);
      const { mvt: unscoped } = await engine.mvtTile({
        itemId,
        layerId,
        z: 14,
        x,
        y,
      });
      expect(tileContains(unscoped, theirs)).toBe(true);
      const { mvt: scoped } = await engine.mvtTile({
        itemId,
        layerId,
        z: 14,
        x,
        y,
        ownRowsOnly: own,
      });
      expect(tileContains(scoped, mine)).toBe(true);
      expect(tileContains(scoped, theirs)).toBe(false);
    });
  });

  /**
   * The tile takes a predicate.
   *
   * A relate is the reason. It is a semi-join against the keys
   * surviving on a parent layer, and the browser does not have them,
   * so a map layer drawn from a related source could not narrow when
   * a chart filtered its parent. Every widget reading that source
   * moved and the map did not, with nothing on screen to say so.
   *
   * `where` rides along for pushdown. The cases below care about two
   * things a wrong implementation gets wrong quietly: the predicate
   * must apply to the COLLAPSED latest row (or an edit resurrects an
   * old version into the tile), and two predicates must never share a
   * cache slot.
   */
  describe('scenario 3b: the tile takes where and via', () => {
    const itemId = uuidv7();
    const layerId = 'layer-tile-pred';
    const scope = dataLayerScope(itemId, layerId);
    const parentItemId = uuidv7();
    const parentLayerId = 'layer-tile-parent';
    const parentScope = dataLayerScope(parentItemId, parentLayerId);

    // Two children, each keyed to a parent site. Only site-1 is
    // "over" on the parent, so a relate through it must keep kid1 and
    // drop kid2.
    const kid1 = uuidv7();
    const kid2 = uuidv7();
    const site1 = uuidv7();
    const site2 = uuidv7();
    const NEAR: [number, number] = [HERE[0] + 0.0005, HERE[1] + 0.0005];

    beforeAll(async () => {
      await seed(scope, kid1, 'create', { SITE: 's1', METAL: 'Iron' }, HERE);
      await seed(scope, kid2, 'create', { SITE: 's2', METAL: 'Iron' }, NEAR);
      await seed(parentScope, site1, 'create', { KEY: 's1', OVER: 'yes' }, HERE);
      await seed(parentScope, site2, 'create', { KEY: 's2', OVER: 'no' }, NEAR);
    });

    const viaSite = {
      myField: 'SITE',
      parentField: 'KEY',
      parentItemId,
      parentLayerId,
    };

    it('without a predicate the tile carries both features', async () => {
      // The control. Every assertion below is a difference from this.
      const { x, y } = tileFor(14, HERE[0], HERE[1]);
      const { mvt } = await makeEngine().mvtTile({ itemId, layerId, z: 14, x, y });
      expect(tileContains(mvt, kid1)).toBe(true);
      expect(tileContains(mvt, kid2)).toBe(true);
    });

    it('where narrows the tile', async () => {
      const { x, y } = tileFor(14, HERE[0], HERE[1]);
      const { mvt } = await makeEngine().mvtTile({
        itemId,
        layerId,
        z: 14,
        x,
        y,
        where: {
          combinator: 'all',
          clauses: [{ field: 'SITE', op: '==', value: 's1' }],
        },
      });
      expect(tileContains(mvt, kid1)).toBe(true);
      expect(tileContains(mvt, kid2)).toBe(false);
    });

    // Review 37-4: "Use as filter" writes one `in` clause on the
    // hidden _global_id, which must match exactly the named features
    // in the tile, the table page and the aggregate alike.
    it('an id list on _global_id narrows the tile, the page and the count', async () => {
      const engine = makeEngine();
      const where = {
        combinator: 'all' as const,
        clauses: [{ field: '_global_id', op: 'in', value: `${kid2}` }],
      };
      const { x, y } = tileFor(14, HERE[0], HERE[1]);
      const { mvt } = await engine.mvtTile({ itemId, layerId, z: 14, x, y, where });
      expect(tileContains(mvt, kid1)).toBe(false);
      expect(tileContains(mvt, kid2)).toBe(true);
      const page = await engine.pageFeatures({ itemId, layerId, limit: 100, where });
      expect(page.features.map((f) => f.id)).toEqual([kid2]);
      const both = await engine.aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        where: { ...where, clauses: [{ ...where.clauses[0]!, value: `${kid1},${kid2}` }] },
      });
      expect(both.groups[0]!.values.count).toBe(2);
    });

    it('where applies to the latest version, not to any version', async () => {
      // Move kid2 from s2 to s1, then ask for s2. A predicate applied
      // before the collapse would find the superseded row and put a
      // feature in the tile that no longer matches.
      await seed(scope, kid2, 'update', { SITE: 's1', METAL: 'Iron' }, NEAR);
      const { x, y } = tileFor(14, HERE[0], HERE[1]);
      const { mvt } = await makeEngine().mvtTile({
        itemId,
        layerId,
        z: 14,
        x,
        y,
        where: {
          combinator: 'all',
          clauses: [{ field: 'SITE', op: '==', value: 's2' }],
        },
      });
      expect(tileContains(mvt, kid2)).toBe(false);
      // ...and it is now found under its NEW key.
      const { mvt: moved } = await makeEngine().mvtTile({
        itemId,
        layerId,
        z: 14,
        x,
        y,
        where: {
          combinator: 'all',
          clauses: [{ field: 'SITE', op: '==', value: 's1' }],
        },
      });
      expect(tileContains(moved, kid2)).toBe(true);
    });

    it('via narrows to the rows whose parent survives the parent filter', async () => {
      const { x, y } = tileFor(14, HERE[0], HERE[1]);
      const { mvt } = await makeEngine().mvtTile({
        itemId,
        layerId,
        z: 14,
        x,
        y,
        via: {
          ...viaSite,
          parentWhere: {
            combinator: 'all',
            clauses: [{ field: 'OVER', op: '==', value: 'yes' }],
          },
        },
      });
      // kid1 keys to s1, which is over. kid2 was moved to s1 by the
      // case above, so it comes through too; what matters is that the
      // parent predicate reached the tile at all.
      expect(tileContains(mvt, kid1)).toBe(true);
      const { mvt: none } = await makeEngine().mvtTile({
        itemId,
        layerId,
        z: 14,
        x,
        y,
        via: {
          ...viaSite,
          parentWhere: {
            combinator: 'all',
            clauses: [{ field: 'OVER', op: '==', value: 'never' }],
          },
        },
      });
      // No parent survives, so no child does. An unfiltered tile here
      // is the exact bug this endpoint changed to fix.
      expect(tileContains(none, kid1)).toBe(false);
      expect(tileContains(none, kid2)).toBe(false);
    });

    it('a warmed unfiltered tile is never served to a filtered request', async () => {
      // The cache-poisoning case for predicates, and the reason
      // optsFingerprint hashes every option it is given rather than a
      // hand written list. ONE engine, so both reads share a cache,
      // and the unfiltered request warms the slot first.
      const engine = makeEngine();
      const { x, y } = tileFor(14, HERE[0], HERE[1]);
      const { mvt: all } = await engine.mvtTile({ itemId, layerId, z: 14, x, y });
      expect(tileContains(all, kid1)).toBe(true);
      const { mvt: filtered } = await engine.mvtTile({
        itemId,
        layerId,
        z: 14,
        x,
        y,
        where: {
          combinator: 'all',
          clauses: [{ field: 'METAL', op: '==', value: 'Lead' }],
        },
      });
      expect(tileContains(filtered, kid1)).toBe(false);
    });

    it('two different predicates do not share a slot either', async () => {
      const engine = makeEngine();
      const { x, y } = tileFor(14, HERE[0], HERE[1]);
      const iron = await engine.mvtTile({
        itemId,
        layerId,
        z: 14,
        x,
        y,
        where: {
          combinator: 'all',
          clauses: [{ field: 'METAL', op: '==', value: 'Iron' }],
        },
      });
      const lead = await engine.mvtTile({
        itemId,
        layerId,
        z: 14,
        x,
        y,
        where: {
          combinator: 'all',
          clauses: [{ field: 'METAL', op: '==', value: 'Lead' }],
        },
      });
      expect(tileContains(iron.mvt, kid1)).toBe(true);
      expect(tileContains(lead.mvt, kid1)).toBe(false);
      expect(iron.etag).not.toBe(lead.etag);
    });
  });

  describe('scenario 3d: the cached parent key set follows a parent write', () => {
    // `compileViaFilter` caches the resolved parent keys in the tile
    // cache under the PARENT scope, and a related child tile depends on
    // the parent scope too. Both have to drop when the parent is
    // written, or a child tile keeps showing rows whose parent no
    // longer passes the filter for the whole aggregate TTL.
    const itemId = uuidv7();
    const layerId = 'layer-viakeys-child';
    const scope = dataLayerScope(itemId, layerId);
    const parentItemId = uuidv7();
    const parentLayerId = 'layer-viakeys-parent';
    const parentScope = dataLayerScope(parentItemId, parentLayerId);

    const kid1 = uuidv7();
    const kid2 = uuidv7();
    const site1 = uuidv7();
    const site2 = uuidv7();
    const NEAR: [number, number] = [HERE[0] + 0.0005, HERE[1] + 0.0005];

    const viaOver = {
      myField: 'SITE',
      parentField: 'KEY',
      parentItemId,
      parentLayerId,
      parentWhere: {
        combinator: 'all' as const,
        clauses: [{ field: 'OVER', op: '==', value: 'yes' }],
      },
    };

    beforeAll(async () => {
      await seed(scope, kid1, 'create', { SITE: 's1' }, HERE);
      await seed(scope, kid2, 'create', { SITE: 's2' }, NEAR);
      await seed(parentScope, site1, 'create', { KEY: 's1', OVER: 'yes' }, HERE);
      await seed(parentScope, site2, 'create', { KEY: 's2', OVER: 'no' }, NEAR);
    });

    it('resolves the keys once for two tiles, then again after the parent changes', async () => {
      // ONE engine with a cache we can read the counters of.
      const cache = new TileCacheService();
      const engine = new DataLayerEngine(engineSvc, prisma, cache);
      const { x, y } = tileFor(14, HERE[0], HERE[1]);

      const first = await engine.mvtTile({ itemId, layerId, z: 14, x, y, via: viaOver });
      expect(tileContains(first.mvt, kid1)).toBe(true);
      expect(tileContains(first.mvt, kid2)).toBe(false);

      // A neighbouring tile is a different tile key but the same parent
      // and the same parent filter: the tile misses, the keys hit.
      const hitsBefore = cache.getStats().hits;
      const neighbour = await engine.mvtTile({ itemId, layerId, z: 14, x: x + 1, y, via: viaOver });
      expect(neighbour.mvt).toBeDefined();
      expect(cache.getStats().hits).toBe(hitsBefore + 1);

      // The parent flips: s1 is no longer over. Same engine, so the
      // in-process write hook drops the parent's tiles, the cached key
      // set under the parent prefix, and the child tiles that depend
      // on it, before this read starts.
      await seed(parentScope, site1, 'update', { KEY: 's1', OVER: 'no' }, HERE);
      const after = await engine.mvtTile({ itemId, layerId, z: 14, x, y, via: viaOver });
      expect(tileContains(after.mvt, kid1)).toBe(false);
      expect(tileContains(after.mvt, kid2)).toBe(false);
      expect(after.etag).not.toBe(first.etag);
    });
  });

  describe('scenario 3c: features-page takes via and at (#25)', () => {
    const itemId = uuidv7();
    const layerId = 'layer-page-pred';
    const scope = dataLayerScope(itemId, layerId);
    const parentItemId = uuidv7();
    const parentLayerId = 'layer-page-parent';
    const parentScope = dataLayerScope(parentItemId, parentLayerId);

    const kid1 = uuidv7();
    const kid2 = uuidv7();
    const site1 = uuidv7();
    const site2 = uuidv7();
    // Captured between the first and second seed so the asOf case
    // has an instant at which kid1 exists and kid2 does not yet.
    let betweenSeeds: Date;

    beforeAll(async () => {
      await seed(scope, kid1, 'create', { SITE: 's1', METAL: 'Iron' }, HERE);
      betweenSeeds = new Date(clock + 500);
      await seed(scope, kid2, 'create', { SITE: 's2', METAL: 'Iron' }, HERE);
      await seed(parentScope, site1, 'create', { KEY: 's1', OVER: 'yes' }, HERE);
      await seed(parentScope, site2, 'create', { KEY: 's2', OVER: 'no' }, HERE);
    });

    const viaSite = {
      myField: 'SITE',
      parentField: 'KEY',
      parentItemId,
      parentLayerId,
    };

    it('without a relate the page lists both rows', async () => {
      const out = await makeEngine().pageFeatures({ itemId, layerId, limit: 100 });
      expect(out.features.map((f) => f.id).sort()).toEqual([kid1, kid2].sort());
    });

    it('via narrows to the rows whose parent survives the parent filter', async () => {
      const out = await makeEngine().pageFeatures({
        itemId,
        layerId,
        limit: 100,
        via: {
          ...viaSite,
          parentWhere: {
            combinator: 'all',
            clauses: [{ field: 'OVER', op: '==', value: 'yes' }],
          },
        },
      });
      expect(out.features.map((f) => f.id)).toEqual([kid1]);
    });

    it('via with no surviving parent lists nothing, not everything', async () => {
      // An unfiltered page here is exactly the bug this endpoint
      // changed to fix: the chart beside the table narrows to zero
      // and the table lists the whole layer.
      const out = await makeEngine().pageFeatures({
        itemId,
        layerId,
        limit: 100,
        via: {
          ...viaSite,
          parentWhere: {
            combinator: 'all',
            clauses: [{ field: 'OVER', op: '==', value: 'never' }],
          },
        },
      });
      expect(out.features).toEqual([]);
    });

    it('via composes with where on the child', async () => {
      const out = await makeEngine().pageFeatures({
        itemId,
        layerId,
        limit: 100,
        where: {
          combinator: 'all',
          clauses: [{ field: 'METAL', op: '==', value: 'Lead' }],
        },
        via: { ...viaSite },
      });
      // Both children are Iron; the child predicate must apply on
      // top of the relate rather than being displaced by it.
      expect(out.features).toEqual([]);
    });

    it('filteredExtent answers for the surviving rows and null for none (#77)', async () => {
      const engine = makeEngine();
      const some = await engine.filteredExtent({
        itemId,
        layerId,
        where: {
          combinator: 'all',
          clauses: [{ field: 'SITE', op: '==', value: 's1' }],
        },
      });
      // Both children sit at HERE; a point layer's extent degenerates
      // to the point itself.
      expect(some).not.toBeNull();
      expect(some![0]).toBeCloseTo(HERE[0], 6);
      expect(some![1]).toBeCloseTo(HERE[1], 6);
      const none = await engine.filteredExtent({
        itemId,
        layerId,
        where: {
          combinator: 'all',
          clauses: [{ field: 'SITE', op: '==', value: 'nope' }],
        },
      });
      expect(none).toBeNull();
      // Through the relate: no surviving parent, no extent. A bbox
      // here would fly the map to rows the filter just removed.
      const viaNone = await engine.filteredExtent({
        itemId,
        layerId,
        via: {
          ...viaSite,
          parentWhere: {
            combinator: 'all',
            clauses: [{ field: 'OVER', op: '==', value: 'never' }],
          },
        },
      });
      expect(viaNone).toBeNull();
    });

    it('asOf excludes rows created after the instant, on both query shapes', async () => {
      const engine = makeEngine();
      // No content filter: the DISTINCT ON fast path.
      const plain = await engine.pageFeatures({
        itemId,
        layerId,
        limit: 100,
        asOf: betweenSeeds,
      });
      expect(plain.features.map((f) => f.id)).toEqual([kid1]);
      // With a content filter: the candidate-then-collapse path.
      const filtered = await engine.pageFeatures({
        itemId,
        layerId,
        limit: 100,
        asOf: betweenSeeds,
        where: {
          combinator: 'all',
          clauses: [{ field: 'METAL', op: '==', value: 'Iron' }],
        },
      });
      expect(filtered.features.map((f) => f.id)).toEqual([kid1]);
    });
  });

  describe('scenario 3: MVT budget applies after the collapse', () => {
    const itemId = uuidv7();
    const layerId = 'layer-1';
    const scope = dataLayerScope(itemId, layerId);
    const a = uuidv7();
    const b = uuidv7();

    beforeAll(async () => {
      await seed(scope, a, 'create', { NAME: 'A' }, HERE);
      for (let i = 0; i < 50; i++) {
        await seed(scope, a, 'update', { NAME: 'A', REV: i }, HERE);
      }
      await seed(scope, b, 'create', { NAME: 'B' }, [-79.9001, 38.9001]);
    });

    it('a 2-feature budget still returns BOTH live features despite 51 superseded rows of A', async () => {
      const { x, y } = tileFor(14, HERE[0], HERE[1]);
      // Private-method access on purpose: mvtTile is a thin cache
      // wrapper; computeMvtTileBytes IS the SQL under test, and the
      // tiny budget proves limit-after-collapse without seeding
      // 5000+ rows.
      const engine = makeEngine() as unknown as {
        computeMvtTileBytes(
          args: { z: number; x: number; y: number; maxFeaturesPerTile?: number },
          scope: string,
        ): Promise<Buffer>;
      };
      const mvt = await engine.computeMvtTileBytes(
        { z: 14, x, y, maxFeaturesPerTile: 2 },
        scope,
      );
      expect(tileContains(mvt, a)).toBe(true);
      expect(tileContains(mvt, b)).toBe(true);
    });

    it('the default-budget public tile contains both exactly once each', async () => {
      const { x, y } = tileFor(14, HERE[0], HERE[1]);
      const { mvt } = await makeEngine().mvtTile({
        itemId,
        layerId,
        z: 14,
        x,
        y,
      });
      const text = mvt.toString('latin1');
      // A superseded 51 times must land as ONE feature, not one per
      // version (the string table would carry the uuid once either
      // way, so count features via the REV property staying single).
      expect(text.split(a).length - 1).toBe(1);
      expect(text.split(b).length - 1).toBe(1);
    });
  });

  describe('scenario 4: feature moved out of a bbox by an edit', () => {
    const itemId = uuidv7();
    const layerId = 'layer-1';
    const scope = dataLayerScope(itemId, layerId);
    const mover = uuidv7();
    const stayer = uuidv7();

    beforeAll(async () => {
      await seed(scope, mover, 'create', { NAME: 'Mover' }, HERE);
      await seed(scope, stayer, 'create', { NAME: 'Stayer' }, [
        -79.95, 38.95,
      ]);
      await seed(scope, mover, 'update', { NAME: 'Mover' }, AWAY);
    });

    it('old-location bbox reads exclude it; new-location bbox reads include it', async () => {
      const engine = makeEngine();
      const oldBox = await engine.listFeatures({
        itemId,
        layerId,
        bbox: IN_BBOX,
      });
      expect(oldBox.features.map((f) => f.id)).toEqual([stayer]);
      const newBox = await engine.listFeatures({
        itemId,
        layerId,
        bbox: AWAY_BBOX,
      });
      expect(newBox.features.map((f) => f.id)).toEqual([mover]);
    });

    it('pageFeatures with the old bbox excludes it', async () => {
      const out = await makeEngine().pageFeatures({
        itemId,
        layerId,
        bbox: IN_BBOX,
        limit: 100,
      });
      expect(out.features.map((f) => f.id)).toEqual([stayer]);
    });

    it('the old-location tile excludes it; the new-location tile includes it', async () => {
      const oldTile = tileFor(14, HERE[0], HERE[1]);
      const { mvt: oldMvt } = await makeEngine().mvtTile({
        itemId,
        layerId,
        z: 14,
        x: oldTile.x,
        y: oldTile.y,
      });
      expect(tileContains(oldMvt, mover)).toBe(false);
      const newTile = tileFor(14, AWAY[0], AWAY[1]);
      const { mvt: newMvt } = await makeEngine().mvtTile({
        itemId,
        layerId,
        z: 14,
        x: newTile.x,
        y: newTile.y,
      });
      expect(tileContains(newMvt, mover)).toBe(true);
    });

    it('iterateFeatures over the old bbox yields only the stayer, across page boundaries', async () => {
      const ids: string[] = [];
      for await (const batch of makeEngine().iterateFeatures({
        itemId,
        layerId,
        bbox: IN_BBOX,
        pageSize: 1,
      })) {
        ids.push(...batch.map((f) => f.id));
      }
      expect(ids).toEqual([stayer]);
    });
  });

  // The HTTP feature read resumes a walk from outside the generator
  // (`?cursor=`), so `readFeaturePage` is the contract an external
  // script actually pages on. The trap it has to survive: a page can
  // legitimately contain zero live features and still have data behind
  // it. A client that stopped on an empty page would silently truncate,
  // which is the exact class of bug the un-paged endpoint had.
  describe('review: pageFeatures geometry modes (#1328)', () => {
    const itemId = uuidv7();
    const layerId = 'layer-g';
    const scope = dataLayerScope(itemId, layerId);
    const pt = uuidv7();
    const poly = uuidv7();
    const gone = uuidv7();
    let between: Date;
    const square = {
      type: 'Polygon',
      coordinates: [[[-79.91, 38.89], [-79.89, 38.89], [-79.89, 38.91], [-79.91, 38.91], [-79.91, 38.89]]],
    };
    const write = async (entity: string, kind: 'create' | 'update' | 'delete', attrs: Record<string, unknown> | null, geom: unknown) => {
      const ts = nextTs();
      await engineSvc.write({
        scope, entity, kind, validFrom: ts, validTo: null, txTime: ts, attrs,
        geom: geom as GeoJsonGeometry | null, author: PRINCIPAL, source: { kind: 'itest' }, parents: [],
      });
    };
    beforeAll(async () => {
      await write(pt, 'create', { NAME: 'P' }, { type: 'Point', coordinates: HERE });
      await write(poly, 'create', { NAME: 'Q' }, square);
      await write(gone, 'create', { NAME: 'G' }, { type: 'Point', coordinates: HERE });
      between = nextTs();
      await write(pt, 'update', { NAME: 'P' }, { type: 'Point', coordinates: AWAY });
      await write(gone, 'delete', null, null);
    });

    it('centroid, bbox and full come back for the live version', async () => {
      const e = makeEngine();
      const c = await e.pageFeatures({ itemId, layerId, limit: 10, geometry: 'centroid' });
      const byId = new Map(c.features.map((f) => [f.id, f]));
      expect([...byId.keys()].sort()).toEqual([pt, poly].sort());
      expect(byId.get(pt)!.geometry).toEqual({ type: 'Point', coordinates: AWAY });
      expect((byId.get(poly)!.geometry as { type: string }).type).toBe('Point');
      const b = await e.pageFeatures({ itemId, layerId, limit: 10, geometry: 'bbox' });
      expect((b.features.find((f) => f.id === poly)!.geometry as { type: string }).type).toBe('Polygon');
      const f = await e.pageFeatures({ itemId, layerId, limit: 10, geometry: 'full', where: { combinator: 'all', clauses: [{ field: 'NAME', op: '==', value: 'Q' }] } as never });
      expect(f.features).toHaveLength(1);
      expect(f.features[0]!.geometry).toEqual(square);
    });

    it('at= returns the geometry as of that instant', async () => {
      const out = await makeEngine().pageFeatures({ itemId, layerId, limit: 10, geometry: 'full', asOf: between, entityIds: [pt] });
      expect(out.features[0]!.geometry).toEqual({ type: 'Point', coordinates: HERE });
    });

    it('no geometry key without the option, and table layers skip it', async () => {
      const out = await makeEngine().pageFeatures({ itemId, layerId, limit: 10 });
      expect(out.features.every((f) => !('geometry' in f))).toBe(true);
      const t = await makeEngine().pageFeatures({ itemId, layerId, limit: 10, isTable: true, geometry: 'full' });
      expect(t.features.every((f) => !('geometry' in f))).toBe(true);
    });
  });

  describe('scenario 13: a limited listFeatures skips tombstones before the limit', () => {
    // The limit used to apply before tombstones were dropped, so more
    // than 10 deleted entities early in uuid order made a limited read
    // short or empty. A replace import (old ids sort first) hit it on
    // every layer with more than 10 old features.
    const itemId = uuidv7();
    const layerId = 'layer-tomb';
    const scope = dataLayerScope(itemId, layerId);
    const ids = Array.from({ length: 20 }, () => uuidv7()).sort();
    const gone = ids.slice(0, 12);
    const live = ids.slice(12);

    beforeAll(async () => {
      for (const id of ids) {
        await seed(scope, id, 'create', { NAME: id.slice(0, 8) }, HERE);
      }
      for (const id of gone) await seed(scope, id, 'delete', null, null);
    });

    it.each([1, 3, 8, 50])('limit %d returns live rows, not an empty or short page', async (limit) => {
      const engine = makeEngine();
      const out = await engine.listFeatures({ itemId, layerId, limit });
      expect(out.features.map((f) => f.id)).toEqual(live.slice(0, limit));
    });

    it('the own-rows variant does the same', async () => {
      const engine = makeEngine();
      const out = await engine.listFeatures({
        itemId,
        layerId,
        limit: 2,
        ownRowsOnly: { userId: PRINCIPAL.sub },
      });
      expect(out.features.map((f) => f.id)).toEqual(live.slice(0, 2));
    });
  });

  describe('scenario 14: replace tombstones reach restricted delta clients', () => {
    // A replace import deletes the scope's old rows and then writes
    // bare tombstones. listDeltaSince decided visibility for a
    // restricted caller from those (now gone) earlier rows, so a
    // device with a geo limit or own-rows scope never got the deletes.
    const itemId = uuidv7();
    const layerId = 'layer-replace';
    const scope = dataLayerScope(itemId, layerId);
    const oldEntity = uuidv7();
    const ordinaryGone = uuidv7();
    const CLIP: GeoJsonGeometry = {
      type: 'Polygon',
      coordinates: [[[-80, 38.8], [-79.8, 38.8], [-79.8, 39], [-80, 39], [-80, 38.8]]],
    };

    beforeAll(async () => {
      const write = async (
        entity: string,
        details: Record<string, unknown>,
      ) => {
        const ts = nextTs();
        await engineSvc.write({
          scope,
          entity,
          kind: 'delete',
          validFrom: ts,
          validTo: null,
          txTime: ts,
          attrs: null,
          geom: null,
          author: PRINCIPAL,
          source: { kind: 'data_layer:write', details },
          parents: [],
        });
      };
      // What commitCopiedLayer leaves behind for a replaced entity.
      await write(oldEntity, { syncVersion: 2, replaced: true });
      // An ordinary tombstone with no history is still never sent.
      await write(ordinaryGone, { syncVersion: 2 });
    });

    it('sends it to an own-rows caller', async () => {
      const out = await makeEngine().listDeltaSince({
        itemId,
        layerId,
        since: 1,
        ownRowsOnly: { userId: 'someone-else' },
      });
      expect(out.map((c) => [c.entity, c.kind, c.properties])).toEqual([
        [oldEntity, 'delete', null],
      ]);
    });

    it('sends it to a geo-limited caller', async () => {
      const out = await makeEngine().listDeltaSince({
        itemId,
        layerId,
        since: 1,
        geoLimit: CLIP,
      });
      expect(out.map((c) => [c.entity, c.kind])).toEqual([[oldEntity, 'delete']]);
    });
  });

  describe('scenario 15: online batch writes take bucketed advisory locks', () => {
    it('holds at most one lock per bucket for a 10,000-entity batch', async () => {
      // One lock per entity filled the shared lock table ("out of
      // shared memory") for the largest online batches.
      const scope = dataLayerScope(uuidv7(), 'layer-locks');
      const entities = Array.from({ length: 10_000 }, () => uuidv7());
      const held = await client.$transaction(async (tx) => {
        await tx.$executeRaw(
          featureWriteLocksSql(entities.map(() => scope), entities),
        );
        const rows = await tx.$queryRaw<Array<{ n: bigint }>>`
          SELECT count(*)::bigint AS n FROM pg_locks
          WHERE locktype = 'advisory' AND pid = pg_backend_pid()
        `;
        return Number(rows[0]!.n);
      });
      expect(held).toBeGreaterThan(0);
      expect(held).toBeLessThanOrEqual(FEATURE_WRITE_LOCK_BUCKETS);
    });
  });

  describe('scenario 16: pageFeatures sorts the layer, not the first page', () => {
    // The sort was a JS pass over the first limit+1 rows in entity
    // order, and `_created_at` sorted nothing.
    const itemId = uuidv7();
    const layerId = 'layer-sort';
    const scope = dataLayerScope(itemId, layerId);
    const ids = Array.from({ length: 6 }, () => uuidv7()).sort();
    // The largest acres sit on the LAST entities in uuid order.
    const acres = [1, 2, 3, 4, 50, 60];

    beforeAll(async () => {
      for (let i = 0; i < ids.length; i++) {
        await seed(scope, ids[i]!, 'create', { acres: acres[i] }, HERE);
      }
      // A string in a numeric column must not break the order.
      await seed(scope, uuidv7(), 'create', { acres: 'unknown' }, HERE);
    });

    it('a truncated page sorted by a number column returns the true top rows', async () => {
      const out = await makeEngine().pageFeatures({
        itemId,
        layerId,
        limit: 2,
        sort: 'acres',
        dir: 'desc',
      });
      expect(out.truncated).toBe(true);
      expect(out.features.map((f) => f.properties.acres)).toEqual([60, 50]);
    });

    it('sorts by creation time', async () => {
      const asc = await makeEngine().pageFeatures({
        itemId,
        layerId,
        limit: 3,
        sort: '_created_at',
        dir: 'asc',
      });
      expect(asc.features.map((f) => f.id)).toEqual(ids.slice(0, 3));
      const desc = await makeEngine().pageFeatures({
        itemId,
        layerId,
        limit: 1,
        sort: '_created_at',
        dir: 'desc',
      });
      expect(desc.features[0]!.properties.acres).toBe('unknown');
    });
  });

  describe('scenario 17: a bad date value does not fail the time filter', () => {
    const itemId = uuidv7();
    const layerId = 'layer-time';
    const scope = dataLayerScope(itemId, layerId);
    const good = uuidv7();

    beforeAll(async () => {
      await seed(scope, good, 'create', { seen: '2024-05-02' }, HERE);
      // Each of these used to fail the whole read with a cast error.
      for (const bad of ['0000-00-00', '2024-02-30', '2024-05-01 approx']) {
        await seed(scope, uuidv7(), 'create', { seen: bad }, HERE);
      }
    });

    it('skips rows whose value is not a real date', async () => {
      const out = await makeEngine().listFeatures({
        itemId,
        layerId,
        timeFilter: { column: 'seen', from: '2024-01-01', to: '2024-12-31' },
      });
      expect(out.features.map((f) => f.id)).toEqual([good]);
    });
  });

  describe('scenario 17b: a table is read through the parents an area-limited reader may see', () => {
    const itemId = uuidv7();
    const layerId = 'layer-visits';
    const scope = dataLayerScope(itemId, layerId);
    const parentA = uuidv7();
    const parentB = uuidv7();
    const a1 = uuidv7();
    const a2 = uuidv7();
    const b1 = uuidv7();
    const loose = uuidv7();

    beforeAll(async () => {
      await seed(scope, a1, 'create', { site_id: parentA, n: 1 }, null);
      await seed(scope, a2, 'create', { site_id: parentA, n: 2 }, null);
      await seed(scope, b1, 'create', { site_id: parentB, n: 3 }, null);
      await seed(scope, loose, 'create', { n: 4 }, null);
    });

    it('lists only the rows of the allowed parents, and nothing for an empty list', async () => {
      const engine = makeEngine();
      const only = await engine.listFeatures({
        itemId,
        layerId,
        isTable: true,
        parentFkAnyFilter: { column: 'site_id', parentIds: [parentA] },
      });
      expect(only.features.map((f) => f.id).sort()).toEqual([a1, a2].sort());
      const none = await engine.listFeatures({
        itemId,
        layerId,
        isTable: true,
        parentFkAnyFilter: { column: 'site_id', parentIds: [] },
      });
      expect(none.features).toEqual([]);
    });

    it('features-page narrows the same way', async () => {
      const page = await makeEngine().pageFeatures({
        itemId,
        layerId,
        isTable: true,
        limit: 100,
        parentFkAnyFilter: { column: 'site_id', parentIds: [parentB] },
      });
      expect(page.features.map((f) => f.id)).toEqual([b1]);
      const empty = await makeEngine().pageFeatures({
        itemId,
        layerId,
        isTable: true,
        limit: 100,
        parentFkAnyFilter: { column: 'site_id', parentIds: [] },
      });
      expect(empty.features).toEqual([]);
    });
  });

  describe('scenario 18: a declared field named like a tile column', () => {
    // `geom`, `_global_id` and `_label_point` collided with the tile
    // query's own columns, and every tile of the layer failed.
    const itemId = uuidv7();
    const layerId = 'layer-geomfield';
    const scope = dataLayerScope(itemId, layerId);
    const entity = uuidv7();

    beforeAll(async () => {
      await seed(scope, entity, 'create', { geom: 'POINT(1 2)', name: 'n' }, HERE);
    });

    it.each([false, true])('still renders the tile (labels %s)', async (labelPoints) => {
      const { x, y } = tileFor(14, HERE[0], HERE[1]);
      const { mvt } = await makeEngine().mvtTile({
        itemId,
        layerId,
        z: 14,
        x,
        y,
        fields: [
          { name: 'geom', type: 'string' },
          { name: '_global_id', type: 'string' },
          { name: '_label_point', type: 'string' },
          { name: 'name', type: 'string' },
          { name: 'name', type: 'string' },
        ],
        ...(labelPoints ? { labelPoints: true } : {}),
      });
      expect(tileContains(mvt, entity)).toBe(true);
    });
  });

  describe('scenario 19: free-text search matches values, not column names', () => {
    const itemId = uuidv7();
    const layerId = 'layer-q';
    const scope = dataLayerScope(itemId, layerId);
    const entity = uuidv7();

    beforeAll(async () => {
      await seed(scope, entity, 'create', { status: 'open', owner: 'Smith' }, HERE);
    });

    it('the table search ignores key names', async () => {
      const engine = makeEngine();
      expect((await engine.pageFeatures({ itemId, layerId, limit: 10, q: 'status' })).count).toBe(0);
      expect((await engine.pageFeatures({ itemId, layerId, limit: 10, q: 'smi' })).count).toBe(1);
    });

    it('the search bar without configured fields ignores key names', async () => {
      const engine = makeEngine();
      expect((await engine.searchFeatures({ itemId, layerId, q: 'owner', limit: 10 })).results).toEqual([]);
      expect(
        (await engine.searchFeatures({ itemId, layerId, q: 'open', limit: 10 })).results.map((r) => r.id),
      ).toEqual([entity]);
    });
  });

  describe('scenario 20: guarded batch updates with mixed, duplicate and cross-layer rows', () => {
    const itemId = uuidv7();
    const create = async (layerId: string, globalId?: string) =>
      makeEngine().writeFeatureCreate({
        itemId,
        layerId,
        ...(globalId ? { globalId } : {}),
        geometry: { type: 'Point', coordinates: HERE },
        properties: { STATUS: 'Open' },
        principal: PRINCIPAL,
      });

    it('writes rows without an expected head instead of failing the batch', async () => {
      const a = await create('layer-mix');
      const b = await create('layer-mix');
      const out = await makeEngine().writeFeaturesUpdate([
        { itemId, layerId: 'layer-mix', globalId: a.globalId, properties: { STATUS: 'A' }, principal: PRINCIPAL, expectedHeadObservationId: a.observationId },
        { itemId, layerId: 'layer-mix', globalId: b.globalId, properties: { STATUS: 'B' }, principal: PRINCIPAL },
      ]);
      expect(out.applied.map((r) => r.globalId).sort()).toEqual([a.globalId, b.globalId].sort());
      expect(out.conflicts).toEqual([]);
    });

    it('reports a second row for the same entity as a conflict', async () => {
      const a = await create('layer-dup');
      const out = await makeEngine().writeFeaturesUpdate([
        { itemId, layerId: 'layer-dup', globalId: a.globalId, properties: { STATUS: '1' }, principal: PRINCIPAL, expectedHeadObservationId: a.observationId },
        { itemId, layerId: 'layer-dup', globalId: a.globalId, properties: { STATUS: '2' }, principal: PRINCIPAL, expectedHeadObservationId: a.observationId },
      ]);
      expect(out.applied).toHaveLength(1);
      expect(out.conflicts).toEqual([
        { globalId: a.globalId, headObservationId: out.applied[0]!.observationId },
      ]);
    });

    it('keeps the results of one entity id in two layers apart', async () => {
      const shared = uuidv7();
      const one = await create('layer-x1', shared);
      await create('layer-x2', shared);
      const out = await makeEngine().writeFeaturesUpdate([
        { itemId, layerId: 'layer-x1', globalId: shared, properties: { STATUS: 'ok' }, principal: PRINCIPAL, expectedHeadObservationId: one.observationId },
        // Stale on purpose: layer-x2's head is not layer-x1's create.
        { itemId, layerId: 'layer-x2', globalId: shared, properties: { STATUS: 'no' }, principal: PRINCIPAL, expectedHeadObservationId: one.observationId },
      ]);
      expect(out.applied).toHaveLength(1);
      expect(out.conflicts).toHaveLength(1);
      const x2 = await makeEngine().listFeatures({ itemId, layerId: 'layer-x2', entity: shared });
      expect(out.conflicts[0]!.headObservationId).toBe(x2.features[0]!.properties._observation_id);
    });
  });

  describe('scenario 6: readFeaturePage across tombstones', () => {
    const itemId = uuidv7();
    const layerId = 'layer-1';
    const scope = dataLayerScope(itemId, layerId);
    // Sorted explicitly rather than trusting generation order: uuidv7
    // is time-ordered at millisecond resolution, and these five are
    // minted in the same millisecond, so their relative order comes
    // from the random tail. The keyset walks entity order, so the test
    // has to know it rather than assume it.
    const ids = [uuidv7(), uuidv7(), uuidv7(), uuidv7(), uuidv7()].sort();
    const [first, gone1, gone2, mid, last] = ids as [
      string,
      string,
      string,
      string,
      string,
    ];

    beforeAll(async () => {
      for (const id of ids) {
        await seed(scope, id, 'create', { NAME: id.slice(0, 8) }, HERE);
      }
      // A CONTIGUOUS run of tombstones in the middle: with pageSize 1
      // this guarantees at least one page whose live set is empty but
      // which is not the end of the data.
      await seed(scope, gone1, 'delete', null, null);
      await seed(scope, gone2, 'delete', null, null);
    });

    it('walks every live feature exactly once at pageSize 1', async () => {
      const engine = makeEngine();
      const seen: string[] = [];
      let after: string | null = null;
      let pages = 0;
      for (;;) {
        const page = await engine.readFeaturePage({
          itemId,
          layerId,
          pageSize: 1,
          after,
        });
        pages += 1;
        seen.push(...page.features.map((f) => f.id));
        if (page.nextCursor === null) break;
        after = page.nextCursor;
        // Guard against a cursor that fails to advance.
        expect(pages).toBeLessThan(20);
      }
      expect(seen).toEqual([first, mid, last]);
    });

    it('reports more data behind a page that yielded nothing', async () => {
      const engine = makeEngine();
      // Land exactly on the first tombstone: page size 1 starting just
      // below it.
      const page = await engine.readFeaturePage({
        itemId,
        layerId,
        pageSize: 1,
        after: first,
      });
      expect(page.features).toEqual([]);
      // The whole point: empty page, more to come.
      expect(page.nextCursor).toBe(gone1);
    });

    it('agrees with iterateFeatures, which is built on it', async () => {
      const engine = makeEngine();
      const streamed: string[] = [];
      for await (const batch of engine.iterateFeatures({
        itemId,
        layerId,
        pageSize: 1,
      })) {
        streamed.push(...batch.map((f) => f.id));
      }
      expect(streamed).toEqual([first, mid, last]);
    });

    it('pins the snapshot: asOf is echoed and honoured', async () => {
      const engine = makeEngine();
      // Pinned on the suite's fake clock, not wall time: `seed` stamps
      // valid_from from that clock (2026-07-01 + a second per write),
      // so a real `new Date()` pin would sit far in ITS future and
      // every later write would still be visible. Taking a tick here
      // puts the pin strictly between the setup writes and the one
      // below.
      const pin = nextTs();
      const firstPage = await engine.readFeaturePage({
        itemId,
        layerId,
        pageSize: 2,
        asOf: pin,
      });
      expect(firstPage.asOf).toEqual(pin);

      // A feature created AFTER the pinned instant must not appear in
      // a later page of the same walk.
      const late = uuidv7();
      await seed(scope, late, 'create', { NAME: 'late' }, HERE);

      const seen: string[] = [];
      let after: string | null = null;
      for (;;) {
        const page = await engine.readFeaturePage({
          itemId,
          layerId,
          pageSize: 2,
          asOf: firstPage.asOf,
          after,
        });
        seen.push(...page.features.map((f) => f.id));
        if (page.nextCursor === null) break;
        after = page.nextCursor;
      }
      expect(seen).not.toContain(late);

      // Without the pin, the same walk sees it. This is why the HTTP
      // layer echoes asOf back to the caller.
      const unpinned = await engine.readFeaturePage({
        itemId,
        layerId,
        pageSize: 100,
      });
      expect(unpinned.features.map((f) => f.id)).toContain(late);
    });
  });

  describe('geocoder: internal search reads latest truth only', () => {
    const itemId = uuidv7();
    const geocoderId = uuidv7();
    const layerId = 'layer-1';
    const scope = dataLayerScope(itemId, layerId);
    const renamed = uuidv7();
    const gone = uuidv7();

    const sourceItem = {
      id: itemId,
      type: 'data_layer',
      bbox: null,
      data: {
        version: 3,
        layers: [
          { id: layerId, geometryType: 'point', fields: [{ name: 'NAME' }] },
        ],
      },
    };
    const geocoderItem = {
      id: geocoderId,
      type: 'geocoding_service',
      bbox: null,
      data: {
        version: 1,
        sourceLayerId: itemId,
        sourceSublayerId: layerId,
        searchFields: [{ name: 'NAME' }],
        bboxFilter: 'none',
        minScore: 0.2,
      },
    };
    const itemsStub = {
      get: async (_user: AuthUser, id: string) =>
        id === geocoderId ? geocoderItem : sourceItem,
      // The owner reads every row: no geo limit, no own-rows scope.
      featureReadScope: async () => ({
        geoLimit: null,
        rowScope: 'all' as const,
        userId: 'owner',
      }),
    };

    beforeAll(async () => {
      await seed(scope, renamed, 'create', { NAME: 'Maple Street' }, HERE);
      await seed(scope, renamed, 'update', { NAME: 'Oak Avenue' }, HERE);
      await seed(scope, gone, 'create', { NAME: 'Maple Court' }, HERE);
      await seed(scope, gone, 'delete', null, null);
    });

    const geocoder = () =>
      new GeocodingService(
        prisma,
        itemsStub as never,
        {} as never,
      );

    it('does not return a feature by its superseded attribute value', async () => {
      const out = await geocoder().search(
        {} as AuthUser,
        geocoderId,
        'Maple',
      );
      // Both Maple candidates are stale: one renamed, one deleted.
      expect(out).toHaveLength(0);
    });

    it('finds the feature under its current value', async () => {
      const out = await geocoder().search({} as AuthUser, geocoderId, 'Oak');
      expect(out.map((c) => c.featureId)).toEqual([renamed]);
      expect(out[0]!.label).toBe('Oak Avenue');
    });

    it('finds a typo whose word similarity is under the pg_trgm default', async () => {
      // word_similarity('Avneu', 'Oak Avenue') is about 0.33: above the
      // geocoder's minScore 0.2, below the 0.6 default `%>` uses.
      const out = await geocoder().search({} as AuthUser, geocoderId, 'Avneu');
      expect(out.map((c) => c.featureId)).toEqual([renamed]);
    });
  });

  describe('scenario 8b: averages skip empty values and weight by another field (#853)', () => {
    const itemId = uuidv7();
    const layerId = 'layer-avg';
    const scope = dataLayerScope(itemId, layerId);
    const here: [number, number] = [-118.25, 34.05];

    beforeAll(async () => {
      const rows: Array<Record<string, unknown>> = [
        { PRICE: 100, UNITS: 2 },
        { PRICE: 200, UNITS: 3 },
        { UNITS: 5 },
        { PRICE: 'n/a', UNITS: 1 },
        { PRICE: 300 },
      ];
      for (const attrs of rows) {
        const ts = nextTs();
        await engineSvc.write({
          scope,
          entity: uuidv7(),
          kind: 'create',
          validFrom: ts,
          validTo: null,
          txTime: ts,
          attrs,
          geom: { type: 'Point', coordinates: here },
          author: { sub: 'avg-alice', displayName: 'Alice' },
          source: { kind: 'itest' },
          parents: [],
        });
      }
    });

    it('counts only the features that have a number, and averages those', async () => {
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [
          { op: 'count', as: 'count' },
          { op: 'countValues', field: 'PRICE', as: 'n' },
          { op: 'avg', field: 'PRICE', as: 'avg' },
        ],
      });
      const v = out.groups[0]!.values;
      expect(v.count).toBe(5);
      // 100, 200 and 300: the missing value and the text one do not count.
      expect(v.n).toBe(3);
      expect(v.avg).toBe(200);
    });

    it('counts only features with both a value and a weight beside a weighted average', async () => {
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [
          { op: 'countValues', field: 'PRICE', as: 'plain' },
          { op: 'countValues', field: 'PRICE', weight: 'UNITS', as: 'both' },
        ],
      });
      // Three prices (100, 200, 300), but the 300 has no UNITS.
      expect(out.groups[0]!.values.plain).toBe(3);
      expect(out.groups[0]!.values.both).toBe(2);
    });

    it('weights by another field over the rows that have both', async () => {
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'wavg', field: 'PRICE', weight: 'UNITS', as: 'w' }],
      });
      // (100*2 + 200*3) / (2 + 3) = 160. The rows missing either field
      // leave both the numerator and the denominator.
      expect(out.groups[0]!.values.w).toBeCloseTo(160, 9);
    });

    it('breaks count ties by the group key so a split request agrees on the top groups', async () => {
      const one = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        groupBy: ['UNITS'],
        aggs: [{ op: 'count', as: 'count' }],
        limit: 2,
      });
      const two = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        groupBy: ['UNITS'],
        aggs: [{ op: 'count', as: 'count' }, { op: 'avg', field: 'PRICE', as: 'avg' }],
        limit: 2,
      });
      // Every UNITS value has one feature, so all counts tie: the order
      // falls back to the key, and both requests keep the same two.
      expect(one.groups.map((g) => g.key.UNITS)).toEqual(['1', '2']);
      expect(two.groups.map((g) => g.key.UNITS)).toEqual(['1', '2']);
    });

    it('is empty, not an error, when no weight adds up', async () => {
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'wavg', field: 'PRICE', weight: 'NOPE', as: 'w' }],
      });
      expect(out.groups[0]!.values.w).toBeNull();
    });
  });

  describe('scenario 8d: loose grouping merges case and accents (#1735)', () => {
    const itemId = uuidv7();
    const layerId = 'layer-loose';
    const scope = dataLayerScope(itemId, layerId);
    const here: [number, number] = [-118.25, 34.05];

    beforeAll(async () => {
      const rows: Array<Record<string, unknown>> = [
        { NAME: 'CARREFOUR', SIZE: 1 },
        { NAME: 'Carrefour', SIZE: 2 },
        { NAME: 'Carrefour', SIZE: 3 },
        { NAME: 'C\u00e1rrefour', SIZE: 20 },
        { NAME: 'S\u00e3o Jo\u00e3o', SIZE: 1 },
        { NAME: 'SAO JOAO', SIZE: 30 },
        { SIZE: 4 },
      ];
      for (const attrs of rows) {
        const ts = nextTs();
        await engineSvc.write({
          scope,
          entity: uuidv7(),
          kind: 'create',
          validFrom: ts,
          validTo: null,
          txTime: ts,
          attrs,
          geom: { type: 'Point', coordinates: here },
          author: { sub: 'loose-alice', displayName: 'Alice' },
          source: { kind: 'itest' },
          parents: [],
        });
      }
    });

    it('groups spellings together, labelled with the most common one', async () => {
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        groupBy: ['NAME'],
        groupLoose: true,
        aggs: [{ op: 'count', as: 'count' }],
      });
      const byKey = new Map(out.groups.map((g) => [g.key.NAME, g.values.count]));
      expect(byKey.get('Carrefour')).toBe(4);
      expect(byKey.get(null as never)).toBe(1);
      expect(out.groups).toHaveLength(3);
    });

    it('leaves exact grouping alone without the flag', async () => {
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        groupBy: ['NAME'],
        aggs: [{ op: 'count', as: 'count' }],
      });
      expect(out.groups).toHaveLength(6);
    });

    it('equals-loose finds every spelling', async () => {
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        where: {
          combinator: 'all',
          clauses: [{ field: 'NAME', op: 'equals-loose', value: 'sao joao' }],
        },
      });
      expect(out.groups[0]!.values.count).toBe(2);
    });

    it('groups loosely beside a numeric bin', async () => {
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        groupBy: ['NAME'],
        groupLoose: true,
        bin: { field: 'SIZE', mode: 'edges', edges: [10] },
        aggs: [{ op: 'count', as: 'count' }],
      });
      const total = out.groups.reduce((n, g) => n + (g.values.count ?? 0), 0);
      expect(total).toBe(7);
    });
  });

  /**
   * Typed comparisons from the filter widget (#852), against real rows.
   * The threshold must respect the sharing row scope (it narrows what
   * the caller may see, never widens it), a date compares by calendar
   * day whatever the stored time, and two filters combined (a category
   * and a threshold, which is how the widget publishes them) are ANDed.
   */
  describe('scenario 8c: typed comparisons respect the row scope (#852)', () => {
    const itemId = uuidv7();
    const layerId = 'layer-typed';
    const scope = dataLayerScope(itemId, layerId);
    const here: [number, number] = [-118.25, 34.05];
    const ALICE = { sub: 'typed-alice', displayName: 'Alice' };
    const BOB = { sub: 'typed-bob', displayName: 'Bob' };
    const names = async (args: Record<string, unknown>): Promise<string[]> => {
      const page = await makeEngine().pageFeatures({
        itemId,
        layerId,
        limit: 100,
        ...args,
      });
      return page.features.map((f) => String(f.properties['name'])).sort();
    };

    beforeAll(async () => {
      const rows: Array<[typeof ALICE, Record<string, unknown>]> = [
        [ALICE, { name: 'a1', kind: 'School', income: 12000, opened: '1999-12-31' }],
        [ALICE, { name: 'a2', kind: 'School', income: 18000, opened: '2000-01-01T00:00:00Z' }],
        [ALICE, { name: 'a3', kind: 'Park', income: 25000, opened: '2000-12-31T23:30:00-08:00' }],
        [BOB, { name: 'b1', kind: 'School', income: 30000, opened: '2001-06-15' }],
        [BOB, { name: 'b2', kind: 'School', income: 'n/a', opened: 'not a date' }],
        [BOB, { name: 'b3', kind: 'Park' }],
      ];
      for (const [author, attrs] of rows) {
        const ts = nextTs();
        await engineSvc.write({
          scope,
          entity: uuidv7(),
          kind: 'create',
          validFrom: ts,
          validTo: null,
          txTime: ts,
          attrs,
          geom: { type: 'Point', coordinates: here },
          author,
          source: { kind: 'itest' },
          parents: [],
        });
      }
    });

    const where = (...clauses: Array<{ field: string; op: string; value: string }>) => ({
      combinator: 'all' as const,
      clauses,
    });

    it('a numeric threshold skips rows that are not numbers', async () => {
      expect(await names({ where: where({ field: 'income', op: '>', value: '15000' }) })).toEqual([
        'a2',
        'a3',
        'b1',
      ]);
    });

    it('a threshold respects the sharing row scope', async () => {
      const scoped = await names({
        where: where({ field: 'income', op: '>', value: '15000' }),
        ownRowsOnly: { userId: ALICE.sub },
      });
      // Bob's 30000 is over the threshold and is not Alice's to see.
      expect(scoped).toEqual(['a2', 'a3']);
    });

    it('compares dates by calendar day, including a timestamp stored on the last day', async () => {
      expect(
        await names({
          where: where(
            { field: 'opened', op: '>=', value: '2000-01-01' },
            { field: 'opened', op: '<=', value: '2000-12-31' },
          ),
        }),
      ).toEqual(['a2', 'a3']);
      expect(await names({ where: where({ field: 'opened', op: '<', value: '2000-01-01' }) })).toEqual(['a1']);
      expect(await names({ where: where({ field: 'opened', op: '>=', value: '2000-01-01' }) })).toEqual([
        'a2',
        'a3',
        'b1',
      ]);
    });

    it('a date comparison respects the sharing row scope', async () => {
      expect(
        await names({
          where: where({ field: 'opened', op: '>=', value: '2000-01-01' }),
          ownRowsOnly: { userId: ALICE.sub },
        }),
      ).toEqual(['a2', 'a3']);
    });

    it('a category pick and a threshold are ANDed', async () => {
      // The widget publishes both; the scope sends them as the author
      // filter plus the carried selection (ScopedLayerFilter.and).
      expect(
        await names({
          where: {
            ...where({ field: 'kind', op: '==', value: 'School' }),
            and: where({ field: 'income', op: '>', value: '15000' }),
          },
        }),
      ).toEqual(['a2', 'b1']);
    });

    it('aggregates carry the same predicate', async () => {
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        where: where({ field: 'opened', op: '>=', value: '2000-01-01' }),
        ownRowsOnly: { userId: ALICE.sub },
      });
      expect(out.groups[0]!.values.count).toBe(2);
    });
  });

  describe('scenario 8: aggregates answer from live rows only (#29 f/u)', () => {
    const itemId = uuidv7();
    const layerId = 'layer-agg';
    const scope = dataLayerScope(itemId, layerId);
    const edited = uuidv7();
    const doomed = uuidv7();
    const steady = uuidv7();
    const moved = uuidv7();
    const ALICE = { sub: 'agg-alice', displayName: 'Alice' };
    const BOB = { sub: 'agg-bob', displayName: 'Bob' };

    async function seedAs(
      author: { sub: string; displayName: string },
      entity: string,
      kind: 'create' | 'update' | 'delete',
      attrs: Record<string, unknown> | null,
      lngLat: [number, number] | null,
    ): Promise<void> {
      const ts = nextTs();
      await engineSvc.write({
        scope,
        entity,
        kind,
        validFrom: ts,
        validTo: null,
        txTime: ts,
        attrs,
        geom: lngLat ? { type: 'Point', coordinates: lngLat } : null,
        author,
        source: { kind: 'itest' },
        parents: [],
      });
    }

    beforeAll(async () => {
      // A layer with every shape that breaks a naive aggregate:
      // an edited entity (two versions), a deleted one (tombstone),
      // a plain live one, and one that moved out of the bbox.
      await seedAs(ALICE, edited, 'create', { STATUS: 'Open', ACRES: 10 }, HERE);
      await seedAs(ALICE, edited, 'update', { STATUS: 'Closed', ACRES: 12 }, HERE);
      await seedAs(BOB, doomed, 'create', { STATUS: 'Open', ACRES: 100 }, HERE);
      await seedAs(BOB, doomed, 'delete', null, null);
      await seedAs(BOB, steady, 'create', { STATUS: 'Closed', ACRES: 8 }, HERE);
      await seedAs(ALICE, moved, 'create', { STATUS: 'Closed', ACRES: 5 }, HERE);
      await seedAs(ALICE, moved, 'update', { STATUS: 'Closed', ACRES: 5 }, AWAY);
    });

    it('count is live entities, not observations', async () => {
      // Seven observations, three live entities. Aggregating the raw
      // log would say 7; counting pre-collapse with a tombstone
      // filter would say 4 (the deleted entity resurrects through its
      // surviving create row).
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
      });
      expect(out.groups).toHaveLength(1);
      expect(out.groups[0]!.values.count).toBe(3);
      expect(out.truncated).toBe(false);
    });

    it('group keys come from the latest version, so an edited-away value vanishes', async () => {
      // `edited` was Open and is now Closed. A pre-collapse group-by
      // would report Open: 2 and hand the dashboard a number that
      // exists nowhere in the current data.
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        groupBy: ['STATUS'],
        aggs: [{ op: 'count', as: 'count' }],
      });
      const byStatus = Object.fromEntries(
        out.groups.map((g) => [g.key.STATUS, g.values.count]),
      );
      expect(byStatus).toEqual({ Closed: 3 });
      expect(byStatus.Open).toBeUndefined();
    });

    it('sum and avg read the latest values and skip the tombstoned row', async () => {
      // ACRES: edited 10 -> 12, steady 8, moved 5, doomed 100 deleted.
      // Live sum is 25; counting the old version would give 23 and
      // counting the deleted one would give 125.
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [
          { op: 'sum', field: 'ACRES', as: 'sum' },
          { op: 'avg', field: 'ACRES', as: 'avg' },
          { op: 'min', field: 'ACRES', as: 'min' },
          { op: 'max', field: 'ACRES', as: 'max' },
        ],
      });
      const v = out.groups[0]!.values;
      expect(v.sum).toBe(25);
      expect(v.avg).toBeCloseTo(25 / 3, 6);
      expect(v.min).toBe(5);
      expect(v.max).toBe(12);
    });

    it('bbox filters on the latest geometry, not any historical one', async () => {
      // `moved` was created inside IN_BBOX and edited to AWAY. It must
      // count in AWAY_BBOX and NOT in IN_BBOX; the reverse is the
      // ghost-geometry bug this shape exists to prevent.
      const engine = makeEngine();
      const here = await engine.aggregateFeatures({
        itemId,
        layerId,
        bbox: IN_BBOX,
        aggs: [{ op: 'count', as: 'count' }],
      });
      expect(here.groups[0]!.values.count).toBe(2);
      const away = await engine.aggregateFeatures({
        itemId,
        layerId,
        bbox: AWAY_BBOX,
        aggs: [{ op: 'count', as: 'count' }],
      });
      expect(away.groups[0]!.values.count).toBe(1);
    });

    it('row scope narrows the aggregate the same way it narrows the rows', async () => {
      // The whole reason this endpoint is server-side: a share scoped
      // to own-rows must see its own count. Alice created `edited` and
      // `moved`; Bob created `steady` (and the deleted one).
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        ownRowsOnly: { userId: ALICE.sub },
      });
      expect(out.groups[0]!.values.count).toBe(2);
    });

    it('geo limit clips the aggregate', async () => {
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        geoLimit: {
          type: 'Polygon',
          coordinates: [
            [
              [AWAY_BBOX[0], AWAY_BBOX[1]],
              [AWAY_BBOX[2], AWAY_BBOX[1]],
              [AWAY_BBOX[2], AWAY_BBOX[3]],
              [AWAY_BBOX[0], AWAY_BBOX[3]],
              [AWAY_BBOX[0], AWAY_BBOX[1]],
            ],
          ],
        },
      });
      expect(out.groups[0]!.values.count).toBe(1);
    });

    it('countDistinct counts values, not rows, and skips nulls', async () => {
      // The distinction this aggregate exists for. The seeded layer
      // has four live entities: edited (Closed), steady (Closed),
      // moved (Closed), and doomed (deleted). Three rows survive, and
      // they carry ONE distinct STATUS between them.
      const engine = makeEngine();
      const out = await engine.aggregateFeatures({
        itemId,
        layerId,
        aggs: [
          { op: 'count', as: 'rows' },
          { op: 'countDistinct', field: 'STATUS', as: 'statuses' },
          { op: 'countDistinct', field: 'ACRES', as: 'acreages' },
        ],
      });
      const v = out.groups[0]!.values;
      expect(v.rows).toBe(3);
      // Three rows, one distinct status. A count would say three and
      // mean something else entirely.
      expect(v.statuses).toBe(1);
      // ACRES: 12, 8, 5 on the live rows.
      expect(v.acreages).toBe(3);
    });

    it('countDistinct ignores rows with no value for the field', async () => {
      // "No value recorded" is not a distinct value. Counting it as
      // one would inflate every coverage figure by exactly one.
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'countDistinct', field: 'NOT_A_COLUMN', as: 'n' }],
      });
      expect(out.groups[0]!.values.n).toBe(0);
    });

    it('countDistinct respects the collapse, the bbox and the filter', async () => {
      // It has to obey scope like every other aggregate, or a
      // "distinct sites in view" figure silently counts the whole
      // layer. `moved` is the only live entity inside AWAY_BBOX.
      const engine = makeEngine();
      const away = await engine.aggregateFeatures({
        itemId,
        layerId,
        bbox: AWAY_BBOX,
        aggs: [{ op: 'countDistinct', field: 'ACRES', as: 'n' }],
      });
      expect(away.groups[0]!.values.n).toBe(1);

      const filtered = await engine.aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'countDistinct', field: 'ACRES', as: 'n' }],
        where: {
          combinator: 'all',
          clauses: [{ field: 'ACRES', op: '>', value: '6' }],
        },
      });
      // 12 and 8 clear the filter; 5 does not.
      expect(filtered.groups[0]!.values.n).toBe(2);
    });

    it('an attribute filter matches the latest version, never a ghost', async () => {
      // The single most important property of this filter. `edited`
      // was Open and is now Closed; `doomed` was Open and is deleted.
      // Both still have an Open row in the log, so a predicate applied
      // before the latest-per-entity collapse reports two Open
      // features that do not exist. The answer is zero.
      const engine = makeEngine();
      const open = await engine.aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        where: {
          combinator: 'all',
          clauses: [{ field: 'STATUS', op: '==', value: 'Open' }],
        },
      });
      expect(open.groups[0]?.values.count ?? 0).toBe(0);

      const closed = await engine.aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        where: {
          combinator: 'all',
          clauses: [{ field: 'STATUS', op: '==', value: 'Closed' }],
        },
      });
      expect(closed.groups[0]!.values.count).toBe(3);
    });

    it('filters the measure as well as the count', async () => {
      // ACRES on the live rows: edited 12, steady 8, moved 5.
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'sum', field: 'ACRES', as: 'sum' }],
        where: {
          combinator: 'all',
          clauses: [{ field: 'ACRES', op: '>', value: '6' }],
        },
      });
      expect(out.groups[0]!.values.sum).toBe(20);
    });

    it('combines clauses with all and any', async () => {
      const engine = makeEngine();
      const both = await engine.aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        where: {
          combinator: 'all',
          clauses: [
            { field: 'STATUS', op: '==', value: 'Closed' },
            { field: 'ACRES', op: '<', value: '9' },
          ],
        },
      });
      expect(both.groups[0]!.values.count).toBe(2);

      const either = await engine.aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        where: {
          combinator: 'any',
          clauses: [
            { field: 'ACRES', op: '>=', value: '12' },
            { field: 'ACRES', op: '<=', value: '5' },
          ],
        },
      });
      expect(either.groups[0]!.values.count).toBe(2);
    });

    // Review 64-1: a reader's cross-filter click rides in `and`
    // beside the author's "match any". Flattening it into the
    // author's clauses would ask for ACRES >= 12 AND ACRES <= 5,
    // which nothing satisfies.
    it('ANDs a carried selection beside an "any" filter', async () => {
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        where: {
          combinator: 'any',
          clauses: [
            { field: 'ACRES', op: '>=', value: '12' },
            { field: 'ACRES', op: '<=', value: '5' },
          ],
          and: {
            combinator: 'all',
            clauses: [{ field: 'ACRES', op: '<', value: '10' }],
          },
        },
      });
      expect(out.groups[0]!.values.count).toBe(1);
    });

    it('a numeric comparison skips rows whose value is not a number', async () => {
      // STATUS is text everywhere. Casting it would raise 22P02 and
      // fail the whole request; the guard makes those rows unknown,
      // and unknown does not satisfy a comparison.
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        where: {
          combinator: 'all',
          clauses: [{ field: 'STATUS', op: '>', value: '0' }],
        },
      });
      expect(out.groups[0]?.values.count ?? 0).toBe(0);
    });

    it('!= keeps rows with no value recorded', async () => {
      // A reader asking for "not Open" means every row that is not
      // Open, including the ones with nothing recorded. Plain <> drops
      // them, because NULL <> 'Open' is NULL rather than true.
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        where: {
          combinator: 'all',
          clauses: [{ field: 'MISSING_COL', op: '!=', value: 'Open' }],
        },
      });
      expect(out.groups[0]!.values.count).toBe(3);
    });

    it('contains treats a literal percent as a character, not a wildcard', async () => {
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        where: {
          combinator: 'all',
          clauses: [{ field: 'STATUS', op: 'contains', value: '%' }],
        },
      });
      expect(out.groups[0]?.values.count ?? 0).toBe(0);
    });

    it('not-contains keeps rows with nothing recorded and ignores case', async () => {
      const all = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
      });
      const total = all.groups[0]?.values.count ?? 0;
      const notPercent = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        where: {
          combinator: 'all',
          clauses: [{ field: 'STATUS', op: 'not-contains', value: '%' }],
        },
      });
      expect(notPercent.groups[0]?.values.count ?? 0).toBe(total);
      const hasClosed = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        where: {
          combinator: 'all',
          clauses: [{ field: 'STATUS', op: 'contains', value: 'CLOSED' }],
        },
      });
      const notClosed = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        where: {
          combinator: 'all',
          clauses: [{ field: 'STATUS', op: 'not-contains', value: 'CLOSED' }],
        },
      });
      expect((hasClosed.groups[0]?.values.count ?? 0) + (notClosed.groups[0]?.values.count ?? 0)).toBe(total);
    });

    it('stacks with bbox and row scope rather than replacing them', async () => {
      // A filtered dashboard on a share-limited layer has to apply
      // both. Alice owns `edited` (Closed, HERE) and `moved` (Closed,
      // AWAY); only `edited` is inside IN_BBOX.
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        bbox: IN_BBOX,
        ownRowsOnly: { userId: ALICE.sub },
        where: {
          combinator: 'all',
          clauses: [{ field: 'STATUS', op: '==', value: 'Closed' }],
        },
      });
      expect(out.groups[0]!.values.count).toBe(1);
    });

    it('relate: scopes a child layer through its parent, and the parent\'s bbox', async () => {
      // The point of the relate. Inspections have no geometry of
      // their own; they are in view when the WELL they belong to is.
      const wellsItem = uuidv7();
      const inspItem = uuidv7();
      const wellsScope = dataLayerScope(wellsItem, layerId);
      const inspScope = dataLayerScope(inspItem, layerId);

      const seedRow = async (
        scope: string,
        entity: string,
        kind: 'create' | 'update' | 'delete',
        attrs: Record<string, unknown> | null,
        coords: [number, number] | null,
      ) => {
        const ts = nextTs();
        await engineSvc.write({
          scope,
          entity,
          kind,
          validFrom: ts,
          validTo: null,
          txTime: ts,
          attrs,
          geom: coords ? { type: 'Point', coordinates: coords } : null,
          author: ALICE,
          source: { kind: 'itest' },
          parents: [],
        });
      };

      const wHere = uuidv7();
      const wAway = uuidv7();
      await seedRow(wellsScope, wHere, 'create', { WELL_ID: 'W1' }, HERE);
      await seedRow(wellsScope, wAway, 'create', { WELL_ID: 'W2' }, AWAY);
      // Two inspections on the in-view well, one on the far one, and
      // one orphan whose key matches no well at all.
      for (const [key, n] of [['W1', 2], ['W2', 1], ['W9', 1]] as const) {
        for (let i = 0; i < n; i += 1) {
          await seedRow(
            inspScope,
            uuidv7(),
            'create',
            { WELL_ID: key, RESULT: 'ok' },
            null,
          );
        }
      }

      const engine = makeEngine();
      const viaBase = {
        myField: 'WELL_ID',
        parentField: 'WELL_ID',
        parentItemId: wellsItem,
        parentLayerId: layerId,
      };

      // No parent scope: every inspection whose well exists.
      const all = await engine.aggregateFeatures({
        itemId: inspItem,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        via: viaBase,
      });
      expect(all.groups[0]!.values.count).toBe(3);

      // Parent narrowed to the near bbox: only W1's inspections.
      const near = await engine.aggregateFeatures({
        itemId: inspItem,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        via: { ...viaBase, parentBbox: IN_BBOX },
      });
      expect(near.groups[0]!.values.count).toBe(2);

      const far = await engine.aggregateFeatures({
        itemId: inspItem,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        via: { ...viaBase, parentBbox: AWAY_BBOX },
      });
      expect(far.groups[0]!.values.count).toBe(1);
    });

    it('relate: a parent that moved away stops pulling its children in', async () => {
      // The ghost-parent case, and the reason the parent's bbox is
      // applied AFTER the parent's collapse. Applied before, the
      // well's ORIGINAL position still matches the near bbox and its
      // inspections stay in view forever.
      const wellsItem = uuidv7();
      const inspItem = uuidv7();
      const wellsScope = dataLayerScope(wellsItem, layerId);
      const inspScope = dataLayerScope(inspItem, layerId);
      const well = uuidv7();

      const seedRow = async (
        scope: string,
        entity: string,
        kind: 'create' | 'update' | 'delete',
        attrs: Record<string, unknown> | null,
        coords: [number, number] | null,
      ) => {
        const ts = nextTs();
        await engineSvc.write({
          scope, entity, kind, validFrom: ts, validTo: null, txTime: ts,
          attrs,
          geom: coords ? { type: 'Point', coordinates: coords } : null,
          author: ALICE, source: { kind: 'itest' }, parents: [],
        });
      };

      await seedRow(wellsScope, well, 'create', { WELL_ID: 'W1' }, HERE);
      await seedRow(wellsScope, well, 'update', { WELL_ID: 'W1' }, AWAY);
      await seedRow(inspScope, uuidv7(), 'create', { WELL_ID: 'W1' }, null);

      const engine = makeEngine();
      const via = {
        myField: 'WELL_ID',
        parentField: 'WELL_ID',
        parentItemId: wellsItem,
        parentLayerId: layerId,
      };

      const near = await engine.aggregateFeatures({
        itemId: inspItem, layerId,
        aggs: [{ op: 'count', as: 'count' }],
        via: { ...via, parentBbox: IN_BBOX },
      });
      expect(near.groups[0]?.values.count ?? 0).toBe(0);

      const away = await engine.aggregateFeatures({
        itemId: inspItem, layerId,
        aggs: [{ op: 'count', as: 'count' }],
        via: { ...via, parentBbox: AWAY_BBOX },
      });
      expect(away.groups[0]!.values.count).toBe(1);
    });

    it('relate: a deleted parent takes its children out of scope', async () => {
      const wellsItem = uuidv7();
      const inspItem = uuidv7();
      const wellsScope = dataLayerScope(wellsItem, layerId);
      const inspScope = dataLayerScope(inspItem, layerId);
      const well = uuidv7();
      const seedRow = async (
        scope: string, entity: string,
        kind: 'create' | 'update' | 'delete',
        attrs: Record<string, unknown> | null,
        coords: [number, number] | null,
      ) => {
        const ts = nextTs();
        await engineSvc.write({
          scope, entity, kind, validFrom: ts, validTo: null, txTime: ts,
          attrs,
          geom: coords ? { type: 'Point', coordinates: coords } : null,
          author: ALICE, source: { kind: 'itest' }, parents: [],
        });
      };
      await seedRow(wellsScope, well, 'create', { WELL_ID: 'W1' }, HERE);
      await seedRow(inspScope, uuidv7(), 'create', { WELL_ID: 'W1' }, null);
      const engine = makeEngine();
      const via = {
        myField: 'WELL_ID', parentField: 'WELL_ID',
        parentItemId: wellsItem, parentLayerId: layerId,
      };
      const before = await engine.aggregateFeatures({
        itemId: inspItem, layerId,
        aggs: [{ op: 'count', as: 'count' }], via,
      });
      expect(before.groups[0]!.values.count).toBe(1);

      await seedRow(wellsScope, well, 'delete', null, null);
      const after = await engine.aggregateFeatures({
        itemId: inspItem, layerId,
        aggs: [{ op: 'count', as: 'count' }], via,
      });
      expect(after.groups[0]?.values.count ?? 0).toBe(0);
    });

    it('relate: the parent geo limit narrows the child too', async () => {
      // A share's clip on the PARENT has to reach the child, or the
      // relate becomes a way around it.
      const wellsItem = uuidv7();
      const inspItem = uuidv7();
      const wellsScope = dataLayerScope(wellsItem, layerId);
      const inspScope = dataLayerScope(inspItem, layerId);
      const seedRow = async (
        scope: string, entity: string,
        attrs: Record<string, unknown>,
        coords: [number, number] | null,
      ) => {
        const ts = nextTs();
        await engineSvc.write({
          scope, entity, kind: 'create', validFrom: ts, validTo: null,
          txTime: ts, attrs,
          geom: coords ? { type: 'Point', coordinates: coords } : null,
          author: ALICE, source: { kind: 'itest' }, parents: [],
        });
      };
      await seedRow(wellsScope, uuidv7(), { WELL_ID: 'W1' }, HERE);
      await seedRow(wellsScope, uuidv7(), { WELL_ID: 'W2' }, AWAY);
      await seedRow(inspScope, uuidv7(), { WELL_ID: 'W1' }, null);
      await seedRow(inspScope, uuidv7(), { WELL_ID: 'W2' }, null);

      const out = await makeEngine().aggregateFeatures({
        itemId: inspItem,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        via: {
          myField: 'WELL_ID',
          parentField: 'WELL_ID',
          parentItemId: wellsItem,
          parentLayerId: layerId,
          parentGeoLimit: {
            type: 'Polygon',
            coordinates: [
              [
                [AWAY_BBOX[0], AWAY_BBOX[1]],
                [AWAY_BBOX[2], AWAY_BBOX[1]],
                [AWAY_BBOX[2], AWAY_BBOX[3]],
                [AWAY_BBOX[0], AWAY_BBOX[3]],
                [AWAY_BBOX[0], AWAY_BBOX[1]],
              ],
            ],
          },
        },
      });
      expect(out.groups[0]!.values.count).toBe(1);
    });

    it('relate: a parent predicate binds to the parent, not the child', async () => {
      // Both layers carry a STATUS column with different values. If
      // the parent's predicate compiled against the child's row the
      // answer would be silently wrong rather than an error.
      const wellsItem = uuidv7();
      const inspItem = uuidv7();
      const wellsScope = dataLayerScope(wellsItem, layerId);
      const inspScope = dataLayerScope(inspItem, layerId);
      const seedRow = async (
        scope: string, attrs: Record<string, unknown>,
        coords: [number, number] | null,
      ) => {
        const ts = nextTs();
        await engineSvc.write({
          scope, entity: uuidv7(), kind: 'create', validFrom: ts,
          validTo: null, txTime: ts, attrs,
          geom: coords ? { type: 'Point', coordinates: coords } : null,
          author: ALICE, source: { kind: 'itest' }, parents: [],
        });
      };
      await seedRow(wellsScope, { WELL_ID: 'W1', STATUS: 'Active' }, HERE);
      await seedRow(wellsScope, { WELL_ID: 'W2', STATUS: 'Plugged' }, HERE);
      await seedRow(inspScope, { WELL_ID: 'W1', STATUS: 'Failed' }, null);
      await seedRow(inspScope, { WELL_ID: 'W2', STATUS: 'Failed' }, null);

      const out = await makeEngine().aggregateFeatures({
        itemId: inspItem,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        via: {
          myField: 'WELL_ID',
          parentField: 'WELL_ID',
          parentItemId: wellsItem,
          parentLayerId: layerId,
          parentWhere: {
            combinator: 'all',
            clauses: [{ field: 'STATUS', op: '==', value: 'Active' }],
          },
        },
      });
      // Only W1's inspection. Every child row has STATUS 'Failed', so
      // a predicate that bound to the child would answer zero.
      expect(out.groups[0]!.values.count).toBe(1);
    });

    it('relate: stacks with the child\'s own filter', async () => {
      const wellsItem = uuidv7();
      const inspItem = uuidv7();
      const wellsScope = dataLayerScope(wellsItem, layerId);
      const inspScope = dataLayerScope(inspItem, layerId);
      const seedRow = async (
        scope: string, attrs: Record<string, unknown>,
        coords: [number, number] | null,
      ) => {
        const ts = nextTs();
        await engineSvc.write({
          scope, entity: uuidv7(), kind: 'create', validFrom: ts,
          validTo: null, txTime: ts, attrs,
          geom: coords ? { type: 'Point', coordinates: coords } : null,
          author: ALICE, source: { kind: 'itest' }, parents: [],
        });
      };
      await seedRow(wellsScope, { WELL_ID: 'W1' }, HERE);
      await seedRow(inspScope, { WELL_ID: 'W1', RESULT: 'pass' }, null);
      await seedRow(inspScope, { WELL_ID: 'W1', RESULT: 'fail' }, null);

      const out = await makeEngine().aggregateFeatures({
        itemId: inspItem,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        where: {
          combinator: 'all',
          clauses: [{ field: 'RESULT', op: '==', value: 'fail' }],
        },
        via: {
          myField: 'WELL_ID',
          parentField: 'WELL_ID',
          parentItemId: wellsItem,
          parentLayerId: layerId,
          parentBbox: IN_BBOX,
        },
      });
      expect(out.groups[0]!.values.count).toBe(1);
    });

    it('a non-numeric column aggregates to null instead of failing the request', async () => {
      // STATUS is text. A dashboard asking for sum(STATUS) is a
      // configuration mistake, but a 500 tells the viewer nothing;
      // null renders as "no data" and the widget stays up.
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'sum', field: 'STATUS', as: 'sum' }],
      });
      expect(out.groups[0]!.values.sum).toBeNull();
    });

    it('caps group cardinality and says so, returning the biggest groups', async () => {
      const capItem = uuidv7();
      const capScope = dataLayerScope(capItem, layerId);
      // 5 distinct keys; one of them ("k0") has two features so it is
      // unambiguously the top group under the ORDER BY.
      for (let i = 0; i < 5; i += 1) {
        const ts = nextTs();
        await engineSvc.write({
          scope: capScope,
          entity: uuidv7(),
          kind: 'create',
          validFrom: ts,
          validTo: null,
          txTime: ts,
          attrs: { K: `k${i}` },
          geom: { type: 'Point', coordinates: HERE },
          author: ALICE,
          source: { kind: 'itest' },
          parents: [],
        });
      }
      const extra = nextTs();
      await engineSvc.write({
        scope: capScope,
        entity: uuidv7(),
        kind: 'create',
        validFrom: extra,
        validTo: null,
        txTime: extra,
        attrs: { K: 'k0' },
        geom: { type: 'Point', coordinates: HERE },
        author: ALICE,
        source: { kind: 'itest' },
        parents: [],
      });
      const out = await makeEngine().aggregateFeatures({
        itemId: capItem,
        layerId,
        groupBy: ['K'],
        aggs: [{ op: 'count', as: 'count' }],
        limit: 2,
      });
      expect(out.groups).toHaveLength(2);
      expect(out.truncated).toBe(true);
      // Truncation keeps the TOP groups, which is what makes the cap
      // defensible: "showing top 2" is honest, an arbitrary 2 is not.
      expect(out.groups[0]!.key.K).toBe('k0');
      expect(out.groups[0]!.values.count).toBe(2);
    });

    it('refuses an empty or oversized aggregate list', async () => {
      const engine = makeEngine();
      await expect(
        engine.aggregateFeatures({ itemId, layerId, aggs: [] }),
      ).rejects.toThrow(/between 1 and/);
      await expect(
        engine.aggregateFeatures({
          itemId,
          layerId,
          aggs: Array.from({ length: 9 }, (_, i) => ({
            op: 'count' as const,
            as: `c${i}`,
          })),
        }),
      ).rejects.toThrow(/between 1 and/);
    });
  });

  /**
   * #27 numeric binning. The SQL is `width_bucket` over a bound
   * `double precision[]`, so these run against a real Postgres or not
   * at all: the array parameter, the pg_input_is_valid guard around a
   * non-numeric value, and the recursive bounds pass all behave
   * differently under a mock than they do in the database.
   *
   * The bar that matters throughout: the bars must SUM to the rows
   * the same query would count unbinned. A histogram that quietly
   * dropped its tails would look completely normal.
   */
  describe('scenario 9: numeric binning (#27)', () => {
    const itemId = uuidv7();
    const layerId = 'layer-bin';
    const scope = dataLayerScope(itemId, layerId);
    const ALICE = { sub: 'bin-alice', displayName: 'Alice' };

    const seedRow = async (
      attrs: Record<string, unknown>,
      coords: [number, number] | null = HERE,
    ): Promise<void> => {
      const ts = nextTs();
      await engineSvc.write({
        scope,
        entity: uuidv7(),
        kind: 'create',
        validFrom: ts,
        validTo: null,
        txTime: ts,
        attrs,
        geom: coords ? { type: 'Point', coordinates: coords } : null,
        author: ALICE,
        source: { kind: 'itest' },
        parents: [],
      });
    };

    beforeAll(async () => {
      // 0, 10, 20 ... 90, plus one row whose value is text and one
      // with the field missing entirely. Both of the last two are
      // real shapes in imported data and both must land in the
      // no-value bucket rather than raising 22P02.
      for (let i = 0; i < 10; i += 1) {
        await seedRow({ IRON: i * 10, NAME: `r${i}` });
      }
      await seedRow({ IRON: 'below detection', NAME: 'text' });
      await seedRow({ NAME: 'missing' });
    });

    it('splits the observed range into the requested number of bars', async () => {
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        bin: { field: 'IRON', mode: 'count', count: 5 },
      });
      // Values run 0..90, so five equal bars are 18 wide.
      expect(out.binEdges).toEqual([18, 36, 54, 72]);
      const numbered = out.groups.filter((g) => g.bin?.lower !== null || g.bin?.upper !== null);
      const total = numbered.reduce(
        (sum, g) => sum + (g.values.count ?? 0),
        0,
      );
      expect(total).toBe(10);
    });

    it('reports the ranges rather than making the client re-derive them', async () => {
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        bin: { field: 'IRON', mode: 'edges', edges: [25, 50, 75] },
      });
      const ranges = out.groups
        .filter((g) => g.bin && !(g.bin.lower === null && g.bin.upper === null))
        .map((g) => [g.bin!.lower, g.bin!.upper, g.values.count]);
      // Values are 0,10..90. Both ends open: 0,10,20 fall below 25 and
      // 80,90 sit at or above 75 (nothing is exactly 75).
      expect(ranges).toEqual([
        [null, 25, 3],
        [25, 50, 2],
        [50, 75, 3],
        [75, null, 2],
      ]);
    });

    it('bins ascending, with the no-value bar last', async () => {
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        bin: { field: 'IRON', mode: 'edges', edges: [5, 50] },
      });
      // Sorting a histogram by count would put the middle bar first
      // and destroy the shape that is the whole point.
      const numbered = out.groups.filter(
        (g) => !(g.bin?.lower === null && g.bin?.upper === null),
      );
      const uppers = numbered.map((g) => g.bin?.upper ?? Infinity);
      expect(uppers).toEqual([...uppers].sort((a, b) => a - b));
      // The rows with nothing recorded are a real bar, but they belong
      // at the end of an ordered axis rather than in front of the
      // smallest range, where they would read as its neighbour.
      const last = out.groups[out.groups.length - 1];
      expect(last!.bin).toEqual({ lower: null, upper: null });
    });

    it('a non-numeric value bins to no-value instead of erroring', async () => {
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        bin: { field: 'IRON', mode: 'count', count: 4 },
      });
      const noValue = out.groups.find(
        (g) => g.bin?.lower === null && g.bin?.upper === null,
      );
      // 'below detection' and the row with no IRON at all.
      expect(noValue?.values.count).toBe(2);
    });

    it('crosses a category with the distribution', async () => {
      const catItem = uuidv7();
      const catScope = dataLayerScope(catItem, layerId);
      for (const [county, value] of [
        ['A', 1], ['A', 2], ['A', 90], ['B', 1], ['B', 95],
      ] as const) {
        const ts = nextTs();
        await engineSvc.write({
          scope: catScope, entity: uuidv7(), kind: 'create',
          validFrom: ts, validTo: null, txTime: ts,
          attrs: { COUNTY: county, IRON: value },
          geom: { type: 'Point', coordinates: HERE },
          author: ALICE, source: { kind: 'itest' }, parents: [],
        });
      }
      const out = await makeEngine().aggregateFeatures({
        itemId: catItem,
        layerId,
        groupBy: ['COUNTY'],
        aggs: [{ op: 'count', as: 'count' }],
        bin: { field: 'IRON', mode: 'edges', edges: [50] },
      });
      const seen = out.groups.map((g) => [
        g.key.COUNTY,
        g.bin?.lower,
        g.values.count,
      ]);
      expect(seen).toEqual(
        expect.arrayContaining([
          ['A', null, 2],
          ['A', 50, 1],
          ['B', null, 1],
          ['B', 50, 1],
        ]),
      );
    });

    it('measures its range against the SAME scope the bars come from', async () => {
      // The bounds pass runs through this method recursively, so a
      // bbox on the request has to narrow the axis as well as the
      // bars. If it did not, a zoomed-in histogram would be drawn on
      // the whole layer's axis and read as almost empty.
      const scopedItem = uuidv7();
      const scopedScope = dataLayerScope(scopedItem, layerId);
      const seedAt = async (value: number, coords: [number, number]) => {
        const ts = nextTs();
        await engineSvc.write({
          scope: scopedScope, entity: uuidv7(), kind: 'create',
          validFrom: ts, validTo: null, txTime: ts,
          attrs: { IRON: value },
          geom: { type: 'Point', coordinates: coords },
          author: ALICE, source: { kind: 'itest' }, parents: [],
        });
      };
      await seedAt(0, HERE);
      await seedAt(10, HERE);
      await seedAt(1000, AWAY);

      const out = await makeEngine().aggregateFeatures({
        itemId: scopedItem,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        bbox: IN_BBOX,
        bin: { field: 'IRON', mode: 'count', count: 2 },
      });
      // Range measured over the two in-view rows (0..10), not over
      // the far one at 1000.
      expect(out.binEdges).toEqual([5]);
    });

    it('a filtered histogram bins only the filtered rows', async () => {
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        where: {
          combinator: 'all',
          clauses: [{ field: 'IRON', op: '>=', value: '50' }],
        },
        bin: { field: 'IRON', mode: 'count', count: 5 },
      });
      const total = out.groups.reduce(
        (sum, g) => sum + (g.values.count ?? 0),
        0,
      );
      expect(total).toBe(5);
      // 50..90 measured, so the axis starts at 50 rather than 0.
      expect(out.binEdges![0]!).toBeGreaterThan(50);
    });

    it('reports nothing rather than one bar when there is no range', async () => {
      const flatItem = uuidv7();
      const flatScope = dataLayerScope(flatItem, layerId);
      for (let i = 0; i < 3; i += 1) {
        const ts = nextTs();
        await engineSvc.write({
          scope: flatScope, entity: uuidv7(), kind: 'create',
          validFrom: ts, validTo: null, txTime: ts,
          attrs: { IRON: 7 },
          geom: { type: 'Point', coordinates: HERE },
          author: ALICE, source: { kind: 'itest' }, parents: [],
        });
      }
      const out = await makeEngine().aggregateFeatures({
        itemId: flatItem,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        bin: { field: 'IRON', mode: 'count', count: 10 },
      });
      // Every value identical: a single full-height bar would read as
      // a distribution, and there is none to show.
      expect(out.groups).toEqual([]);
      expect(out.binEdges).toBeUndefined();
    });

    it('the bars sum to the same count the unbinned query gives', async () => {
      const engine = makeEngine();
      const plain = await engine.aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
      });
      const binned = await engine.aggregateFeatures({
        itemId,
        layerId,
        aggs: [{ op: 'count', as: 'count' }],
        bin: { field: 'IRON', mode: 'count', count: 7 },
      });
      const total = binned.groups.reduce(
        (sum, g) => sum + (g.values.count ?? 0),
        0,
      );
      // Including the no-value bucket. A histogram whose bars do not
      // add back up to the layer has dropped rows somewhere, and
      // nothing on screen would say so.
      expect(total).toBe(plain.groups[0]!.values.count);
    });
  });

  describe('scenario 5: globalId create idempotency', () => {
    const itemId = uuidv7();
    const layerId = 'layer-1';

    const makeService = () => {
      // Observation-only throwaway DB: stub the item row so schema
      // validation stays a no-op (no fields) while syncVersion bumps
      // still succeed. Validator rules are covered in
      // packages/shared-types/src/feature-validate.spec.ts.
      let syncVersion = 0;
      let updatedAt = new Date('2026-03-01T00:00:00.000Z');
      const itemRow = () => ({
        data: {
          version: 3 as const,
          layers: [{ id: layerId, syncVersion }],
        },
        updatedAt,
        ownerId: 'itest-user',
      });
      return new DataLayerFeaturesService(
        {
          // No form is linked to the layer, so no map answer rules apply.
          $queryRaw: async () => [],
          item: {
            findFirst: async () => itemRow(),
            findMany: async () => [],
            updateMany: async () => {
              syncVersion += 1;
              updatedAt = new Date(updatedAt.getTime() + 1);
              return { count: 1 };
            },
          },
        } as unknown as PrismaService,
        stub<DerivedLayerCacheRefreshService>({
          notifySourceWrite: async () => undefined,
        }),
        makeEngine(),
        stub<ItemBboxRefreshService>({ noteFeatureWrite: () => undefined }),
        // Pick-list resolution needs an owner principal and the
        // sharing clause; with no item row there is no owner, so
        // neither is ever consulted.
        stub<SharingService>({ visibleWhere: () => ({}) }),
        stub<AuthSyncService>({ principalForUserId: async () => null }),
      );
    };

    const user = { id: 'itest-user', username: 'itest' } as AuthUser;

    beforeAll(async () => {
      await pool.query(
        `INSERT INTO item (id, data_json) VALUES ($1, $2::jsonb)`,
        [
          itemId,
          JSON.stringify({
            version: 3,
            layers: [{ id: layerId, syncVersion: 0 }],
          }),
        ],
      );
    });

    async function createRowCount(scope: string, entity: string) {
      const res = await pool.query(
        `SELECT COUNT(*)::int AS n FROM observation
          WHERE scope = $1 AND entity = $2::uuid AND kind = 'create'`,
        [scope, entity],
      );
      return res.rows[0].n as number;
    }

    it('a retried POST with the same globalId yields ONE entity and reports the dedupe', async () => {
      const svc = makeService();
      const gid = uuidv7();
      const feature = {
        globalId: gid,
        geometry: { type: 'Point', coordinates: HERE },
        properties: { NAME: 'Once Only' },
      };
      const first = await svc.insertFeatures(itemId, layerId, [feature], user);
      expect(first).toEqual({
        inserted: 1,
        deduplicated: 0,
        globalIds: [gid],
        insertedIndices: [0],
      });
      const retry = await svc.insertFeatures(itemId, layerId, [feature], user);
      expect(retry).toEqual({
        inserted: 0,
        deduplicated: 1,
        globalIds: [gid],
        insertedIndices: [],
      });
      expect(
        await createRowCount(dataLayerScope(itemId, layerId), gid),
      ).toBe(1);
      const list = await makeEngine().listFeatures({ itemId, layerId });
      expect(list.features.filter((f) => f.id === gid)).toHaveLength(1);
    });

    it('an UPPERCASE globalId is a real insert, and its retry in any case is the dedupe', async () => {
      const svc = makeService();
      const gid = uuidv7();
      const feature = {
        globalId: gid.toUpperCase(),
        geometry: { type: 'Point', coordinates: HERE },
        properties: { NAME: 'Shouted' },
      };
      const first = await svc.insertFeatures(itemId, layerId, [feature], user);
      expect(first).toEqual({
        inserted: 1,
        deduplicated: 0,
        globalIds: [gid],
        insertedIndices: [0],
      });
      const retry = await svc.insertFeatures(itemId, layerId, [{ ...feature, globalId: gid }], user);
      expect(retry.inserted).toBe(0);
      expect(retry.deduplicated).toBe(1);
      expect(
        await createRowCount(dataLayerScope(itemId, layerId), gid),
      ).toBe(1);
    });

    it('two CONCURRENT retries insert exactly once (advisory-lock race)', async () => {
      const gid = uuidv7();
      const engine = makeEngine();
      const args = {
        itemId,
        layerId,
        principal: PRINCIPAL,
        globalId: gid,
        properties: { NAME: 'Race' },
        geometry: { type: 'Point' as const, coordinates: HERE },
      };
      const [r1, r2] = await Promise.all([
        engine.writeFeaturesCreateIdempotent([args]),
        engine.writeFeaturesCreateIdempotent([args]),
      ]);
      const dedups = [r1[0]!, r2[0]!].filter((r) => r.deduplicated);
      expect(dedups).toHaveLength(1);
      expect(
        await createRowCount(dataLayerScope(itemId, layerId), gid),
      ).toBe(1);
    });

    it('the write lock is the same for an id in upper and lower case', async () => {
      const gid = uuidv7();
      const scope = dataLayerScope(itemId, layerId);
      const upper = featureWriteLocksSql([scope], [gid.toUpperCase()]);
      const lower = featureWriteLocksSql([scope], [gid]);
      const a = await pool.connect();
      const b = await pool.connect();
      try {
        await a.query('BEGIN');
        await a.query(upper.text, upper.values);
        await b.query('BEGIN');
        await b.query("SET LOCAL lock_timeout = '300ms'");
        // Another transaction writing the same record in the other case must wait for the first.
        await expect(b.query(lower.text, lower.values)).rejects.toMatchObject({ code: '55P03' });
      } finally {
        await b.query('ROLLBACK').catch(() => undefined);
        await a.query('ROLLBACK').catch(() => undefined);
        a.release();
        b.release();
      }
    });

    it('a slow first transaction still blocks the second retry (explicit interleaving)', async () => {
      const gid = uuidv7();
      const scope = dataLayerScope(itemId, layerId);
      const clientA = await pool.connect();
      try {
        // Transaction A: lock + guarded insert, then HOLD the
        // transaction open. B must queue on the advisory lock, and
        // after A commits its probe must see A's row.
        await clientA.query('BEGIN');
        // The entity's bucket key, as featureWriteLocksSql builds it.
        await clientA.query(
          `SELECT pg_advisory_xact_lock(hashtextextended(
             'feature-write|' || $1 || '|' || (hashtextextended($2, 0) & $3::bigint)::text, 0))`,
          [scope, gid, FEATURE_WRITE_LOCK_BUCKETS - 1],
        );
        await clientA.query(
          `INSERT INTO observation (
             id, tx_time, valid_from, valid_to, scope, entity, kind,
             attrs, geom, cell, author_sub, source, parents)
           SELECT $1::uuid, now(), now(), NULL, $2, $3::uuid, 'create',
                  '{"NAME":"Held"}'::jsonb, ST_GeomFromGeoJSON($4), NULL,
                  'itest-user', '{"kind":"itest"}'::jsonb, '{}'::uuid[]
           WHERE NOT EXISTS (
             SELECT 1 FROM (
               SELECT kind FROM observation
               WHERE scope = $2 AND entity = $3::uuid
               ORDER BY valid_from DESC, tx_time DESC
               LIMIT 1
             ) latest WHERE latest.kind <> 'delete'
           )`,
          [uuidv7(), scope, gid, JSON.stringify({ type: 'Point', coordinates: HERE })],
        );
        const second = makeEngine().writeFeaturesCreateIdempotent([
          {
            itemId,
            layerId,
            principal: PRINCIPAL,
            globalId: gid,
            properties: { NAME: 'Held Retry' },
            geometry: { type: 'Point', coordinates: HERE },
          },
        ]);
        // Give B time to reach and block on the lock, then commit A.
        await new Promise((r) => setTimeout(r, 300));
        await clientA.query('COMMIT');
        const [res] = await second;
        expect(res!.deduplicated).toBe(true);
      } finally {
        clientA.release();
      }
      expect(await createRowCount(scope, gid)).toBe(1);
    });

    it('re-create after delete is a REAL create, not a dedupe', async () => {
      const svc = makeService();
      const gid = uuidv7();
      const scope = dataLayerScope(itemId, layerId);
      const feature = {
        globalId: gid,
        geometry: { type: 'Point', coordinates: HERE },
        properties: { NAME: 'Phoenix' },
      };
      await svc.insertFeatures(itemId, layerId, [feature], user);
      await makeEngine().writeFeatureDelete({
        itemId,
        layerId,
        globalId: gid,
        principal: PRINCIPAL,
      });
      const again = await svc.insertFeatures(itemId, layerId, [feature], user);
      expect(again.inserted).toBe(1);
      expect(again.deduplicated).toBe(0);
      expect(await createRowCount(scope, gid)).toBe(2);
      // Both create rows used to join, listing the entity twice with
      // two different `_created_at` values. Exactly one row, stamped
      // with the latest create, on every read that joins creates.
      const engine = makeEngine();
      const list = await engine.listFeatures({ itemId, layerId });
      const mine = list.features.filter((f) => f.id === gid);
      expect(mine).toHaveLength(1);
      const creates = await pool.query(
        `SELECT tx_time FROM observation
          WHERE scope = $1 AND entity = $2::uuid AND kind = 'create'
          ORDER BY valid_from DESC, tx_time DESC, id DESC`,
        [scope, gid],
      );
      expect(new Date(mine[0]!.properties._created_at as string).getTime()).toBe(
        (creates.rows[0].tx_time as Date).getTime(),
      );
      const bbox = await engine.listFeatures({
        itemId,
        layerId,
        bbox: [HERE[0] - 1, HERE[1] - 1, HERE[0] + 1, HERE[1] + 1],
      });
      expect(bbox.features.filter((f) => f.id === gid)).toHaveLength(1);
      const paged: string[] = [];
      for await (const page of engine.iterateFeatures({ itemId, layerId })) {
        for (const f of page) if (f.id === gid) paged.push(String(f.id));
      }
      expect(paged).toHaveLength(1);
    });

    it('own rows follow the latest create: a re-created id is not the old creator\'s', async () => {
      const A = { sub: 'own-latest-a', displayName: 'A' };
      const B = { sub: 'own-latest-b', displayName: 'B' };
      const gid = uuidv7();
      const engine = makeEngine();
      const create = (principal: typeof A, name: string) =>
        engine.writeFeaturesCreateIdempotent([
          {
            itemId,
            layerId,
            principal,
            globalId: gid,
            properties: { NAME: name },
            geometry: { type: 'Point', coordinates: HERE },
          },
        ]);
      await create(A, 'OwnLatest First');
      await engine.writeFeatureDelete({ itemId, layerId, globalId: gid, principal: A });
      await create(B, 'OwnLatest Second');

      const near: [number, number, number, number] = [
        HERE[0] - 1,
        HERE[1] - 1,
        HERE[0] + 1,
        HERE[1] + 1,
      ];
      const sees = async (sub: string) => {
        const ownRowsOnly = { userId: sub };
        const list = await engine.listFeatures({ itemId, layerId, ownRowsOnly });
        const page = await engine.pageFeatures({
          itemId,
          layerId,
          limit: 1000,
          entityIds: [gid],
          ownRowsOnly,
        });
        const search = await engine.searchFeatures({
          itemId,
          layerId,
          q: 'OwnLatest',
          limit: 8,
          ownRowsOnly,
        });
        const agg = await engine.aggregateFeatures({
          itemId,
          layerId,
          aggs: [{ op: 'count', as: 'count' }],
          ownRowsOnly,
        });
        const extent = await engine.filteredExtent({ itemId, layerId, ownRowsOnly });
        return {
          list: list.features.some((f) => f.id === gid),
          page: page.features.some((f) => f.id === gid),
          search: search.results.some((r) => r.id === gid),
          count: Number(agg.groups[0]?.values.count ?? 0),
          extent: extent !== null && near[0] <= HERE[0],
        };
      };
      // Before: A matched on either create, so A could still read (and
      // through the same predicate, edit) B's feature.
      expect(await sees(A.sub)).toEqual({
        list: false,
        page: false,
        search: false,
        count: 0,
        extent: false,
      });
      expect(await sees(B.sub)).toEqual({
        list: true,
        page: true,
        search: true,
        count: 1,
        extent: true,
      });

    });

    it('an entity whose create row is missing still lists', async () => {
      const svc = makeService();
      const gid = uuidv7();
      const scope = dataLayerScope(itemId, layerId);
      await svc.insertFeatures(
        itemId,
        layerId,
        [{ globalId: gid, geometry: { type: 'Point', coordinates: HERE }, properties: { NAME: 'Orphan' } }],
        user,
      );
      await makeEngine().writeFeatureUpdate({
        itemId,
        layerId,
        globalId: gid,
        principal: PRINCIPAL,
        properties: { NAME: 'Orphan 2' },
        geometry: { type: 'Point', coordinates: HERE },
      });
      // A replace import that raced an online edit can leave the head
      // live with no create row; tiles and aggregates still show it.
      await pool.query(
        `DELETE FROM observation WHERE scope = $1 AND entity = $2::uuid AND kind = 'create'`,
        [scope, gid],
      );
      const list = await makeEngine().listFeatures({ itemId, layerId });
      const mine = list.features.filter((f) => f.id === gid);
      expect(mine).toHaveLength(1);
      expect(mine[0]!.properties._created_by).toBe(PRINCIPAL.sub);
    });
  });

  describe('scenario 10: every write notifies the tile cache listener', () => {
    // The tile cache is per process and prod runs two replicas, so the
    // only thing that can tell replica B about a write handled by
    // replica A is Postgres itself. This drives real writes through
    // the engine and asserts a plain LISTEN connection hears the scope
    // for each of them, once per transaction, on the partitioned
    // table, which is where a trigger declared on the parent could
    // silently fail to apply.
    const itemId = uuidv7();
    const layerId = 'layer-notify';
    const scope = dataLayerScope(itemId, layerId);
    let listener: PgClient;
    const heard: string[] = [];

    beforeAll(async () => {
      listener = new PgClient({ connectionString: TEST_URL });
      await listener.connect();
      listener.on('notification', (msg) => {
        if (msg.channel === 'gg_observation_written') heard.push(msg.payload ?? '');
      });
      await listener.query('LISTEN gg_observation_written');
    });

    afterAll(async () => {
      await listener.end();
    });

    const waitForNotifications = async (atLeast: number) => {
      const deadline = Date.now() + 2_000;
      while (heard.filter((h) => h === scope).length < atLeast && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      return heard.filter((h) => h === scope).length;
    };

    it('fires for a single create, a batched update and a delete', async () => {
      const { globalId } = await makeEngine().writeFeatureCreate({
        itemId,
        layerId,
        geometry: { type: 'Point', coordinates: HERE },
        properties: { STATUS: 'Open' },
        principal: PRINCIPAL,
      });
      expect(await waitForNotifications(1)).toBe(1);

      // Two rows in one batched INSERT: one transaction, so Postgres
      // collapses the identical (channel, payload) pair to ONE event.
      await makeEngine().writeFeaturesUpdate([
        { itemId, layerId, globalId, properties: { STATUS: 'Closed' }, principal: PRINCIPAL },
        { itemId, layerId, globalId, properties: { STATUS: 'Reopened' }, principal: PRINCIPAL },
      ]);
      expect(await waitForNotifications(2)).toBe(2);

      await makeEngine().writeFeatureDelete({ itemId, layerId, globalId, principal: PRINCIPAL });
      expect(await waitForNotifications(3)).toBe(3);

      // A write to another scope is not this scope's business.
      await makeEngine().writeFeatureCreate({
        itemId: uuidv7(),
        layerId,
        geometry: { type: 'Point', coordinates: HERE },
        properties: {},
        principal: PRINCIPAL,
      });
      await new Promise((r) => setTimeout(r, 100));
      expect(heard.filter((h) => h === scope).length).toBe(3);
    });

    it('drops the cached tiles for exactly that scope when the service hears it', () => {
      const cache = new TileCacheService();
      cache.set(`${scope}|12/1/1|`, Buffer.from('stale'));
      cache.set(`${scope}-other|12/1/1|`, Buffer.from('other'));
      expect(cache.onObservationWritten(scope)).toBe(1);
      expect(cache.get(`${scope}|12/1/1|`)).toBeNull();
      expect(cache.get(`${scope}-other|12/1/1|`)).not.toBeNull();
    });
  });

  describe('scenario 12: disk tiles follow the scope data version', () => {
    // The disk tier files a tile under the scope's data version, read
    // from Postgres. It must move on every change a tile can see,
    // including ones no NOTIFY reports (a raw DELETE) and a delete plus
    // insert of the same row count in one transaction, and it must not
    // move for another scope.
    const itemId = uuidv7();
    const layerId = 'layer-disk-version';
    const scope = dataLayerScope(itemId, layerId);
    let dir: string;
    const prevDir = process.env.TILE_CACHE_DIR;
    const prevSha = process.env.GIT_SHA;

    beforeAll(async () => {
      const { mkdtemp } = await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      dir = await mkdtemp(join(tmpdir(), 'gg-tile-disk-pg-'));
    });

    afterAll(async () => {
      if (prevDir === undefined) delete process.env.TILE_CACHE_DIR;
      else process.env.TILE_CACHE_DIR = prevDir;
      if (prevSha === undefined) delete process.env.GIT_SHA;
      else process.env.GIT_SHA = prevSha;
      const { rm } = await import('node:fs/promises');
      await rm(dir, { recursive: true, force: true });
    });

    it('changes on insert, raw delete and same-count replace, and not for other scopes', async () => {
      const engine = makeEngine();
      const v0 = await engine.scopeDataVersion(scope);
      const a = uuidv7();
      await seed(scope, a, 'create', { N: 1 }, HERE);
      const v1 = await engine.scopeDataVersion(scope);
      expect(v1).not.toBe(v0);

      await seed(dataLayerScope(uuidv7(), layerId), uuidv7(), 'create', {}, HERE);
      expect(await engine.scopeDataVersion(scope)).toBe(v1);

      // Replace one row with another in one transaction: same count.
      const tx = await pool.connect();
      await tx.query('BEGIN');
      await tx.query('DELETE FROM observation WHERE scope = $1', [scope]);
      await tx.query(
        `INSERT INTO observation (id, valid_from, scope, entity, kind, attrs, geom, author_sub, source)
         VALUES ($1, now() - interval '1 day', $2, $3, 'create', '{"N":2}',
                 ST_SetSRID(ST_MakePoint($4, $5), 4326), 'itest', '{}')`,
        [uuidv7(), scope, a, HERE[0], HERE[1]],
      );
      await tx.query('COMMIT');
      tx.release();
      const v2 = await engine.scopeDataVersion(scope);
      expect(v2).not.toBe(v1);

      // A raw delete fires no NOTIFY; the version still moves.
      await pool.query('DELETE FROM observation WHERE scope = $1', [scope]);
      expect(await engine.scopeDataVersion(scope)).not.toBe(v2);
    });

    it('serves a restarted process from disk, and recomputes after a write it never heard', async () => {
      process.env.TILE_CACHE_DIR = dir;
      process.env.GIT_SHA = 'pg-spec';
      const e = uuidv7();
      await seed(scope, e, 'create', { STATUS: 'Open' }, HERE);
      // Tiles under 1 KiB are not persisted; forty more points make
      // this one comfortably larger.
      for (let i = 0; i < 40; i += 1) {
        await seed(scope, uuidv7(), 'create', {}, [HERE[0] + i * 0.00001, HERE[1]]);
      }
      const { x, y } = tileFor(14, HERE[0], HERE[1]);

      const first = new TileCacheService();
      const before = await new DataLayerEngine(engineSvc, prisma, first)
        .mvtTile({ itemId, layerId, z: 14, x, y });
      expect(tileContains(before.mvt, e)).toBe(true);
      await first.onModuleDestroy();

      // "Restart": a fresh cache and engine over the same directory.
      const second = new TileCacheService();
      const again = await new DataLayerEngine(engineSvc, prisma, second)
        .mvtTile({ itemId, layerId, z: 14, x, y });
      expect(second.getStats().diskHits).toBe(1);
      expect(again.etag).toBe(before.etag);
      await second.onModuleDestroy();

      // A delete written while no process was listening.
      await seed(scope, e, 'delete', null, null);
      const third = new TileCacheService();
      const after = await new DataLayerEngine(engineSvc, prisma, third)
        .mvtTile({ itemId, layerId, z: 14, x, y });
      expect(third.getStats().diskHits).toBe(0);
      expect(tileContains(after.mvt, e)).toBe(false);
      await third.onModuleDestroy();
    });

    it('never persists a relate (via) tile', async () => {
      process.env.TILE_CACHE_DIR = dir;
      process.env.GIT_SHA = 'pg-spec';
      const { readdir } = await import('node:fs/promises');
      const { join } = await import('node:path');
      const countFiles = async () => {
        let n = 0;
        for (const shard of await readdir(dir).catch(() => [] as string[])) {
          if (!/^[0-9a-f]{2}$/.test(shard)) continue;
          n += (await readdir(join(dir, shard))).filter((f) => f.endsWith('.tile')).length;
        }
        return n;
      };
      const parentItemId = uuidv7();
      const parentLayerId = 'layer-disk-parent';
      const parentScope = dataLayerScope(parentItemId, parentLayerId);
      await seed(parentScope, uuidv7(), 'create', { KEY: 'k' }, HERE);
      const childItemId = uuidv7();
      const childScope = dataLayerScope(childItemId, layerId);
      for (let i = 0; i < 40; i += 1) {
        await seed(childScope, uuidv7(), 'create', { SITE: 'k' }, [HERE[0] + i * 0.00001, HERE[1]]);
      }
      const { x, y } = tileFor(14, HERE[0], HERE[1]);
      const cache = new TileCacheService();
      const engine = new DataLayerEngine(engineSvc, prisma, cache);
      const before = await countFiles();
      const plain = await engine.mvtTile({ itemId: childItemId, layerId, z: 14, x, y });
      expect(plain.mvt.length).toBeGreaterThan(1024);
      await cache.diskTier()?.flush();
      // The plain tile was written: the tier is on and the tile is big
      // enough, so the next assertion means something.
      expect(await countFiles()).toBe(before + 1);
      const viaTile = await engine.mvtTile({
        itemId: childItemId,
        layerId,
        z: 14,
        x,
        y,
        via: { myField: 'SITE', parentField: 'KEY', parentItemId, parentLayerId },
      });
      expect(viaTile.mvt.length).toBeGreaterThan(1024);
      await cache.diskTier()?.flush();
      expect(await countFiles()).toBe(before + 1);
      await cache.onModuleDestroy();
    });
  });

  describe('scenario 11: guarded writes refuse a stale head (field edit conflicts)', () => {
    // The field client queues an edit against the `_observation_id` it
    // read, possibly hours before it has signal. The guard makes the
    // append conditional on that still being the head, under the
    // per-entity advisory lock, so two devices editing one feature
    // offline cannot both land; the second is told what is there now.
    const itemId = uuidv7();
    const layerId = 'layer-guard';

    it('exposes the head observation id on every read, and it moves with each write', async () => {
      const engine = makeEngine();
      const { globalId, observationId } = await engine.writeFeatureCreate({
        itemId,
        layerId,
        geometry: { type: 'Point', coordinates: HERE },
        properties: { STATUS: 'Open' },
        principal: PRINCIPAL,
      });
      const first = await engine.listFeatures({ itemId, layerId, entity: globalId });
      expect(first.features[0]!.properties._observation_id).toBe(observationId);

      const updated = await engine.writeFeatureUpdate({
        itemId, layerId, globalId, properties: { STATUS: 'Closed' }, principal: PRINCIPAL,
      });
      expect('observationId' in updated).toBe(true);
      const second = await engine.listFeatures({ itemId, layerId, entity: globalId });
      expect(second.features[0]!.properties._observation_id).toBe(
        (updated as { observationId: string }).observationId,
      );
      expect(second.features[0]!.properties._observation_id).not.toBe(observationId);
    });

    it('writes when the expected head is current, refuses when it is stale, and reports the real head', async () => {
      const engine = makeEngine();
      const { globalId, observationId: created } = await engine.writeFeatureCreate({
        itemId, layerId, geometry: { type: 'Point', coordinates: HERE }, properties: { STATUS: 'Open' }, principal: PRINCIPAL,
      });

      // Device A read at `created` and edits: lands.
      const a = await engine.writeFeatureUpdate({
        itemId, layerId, globalId, properties: { STATUS: 'A' }, principal: PRINCIPAL,
        expectedHeadObservationId: created,
      });
      expect('observationId' in a).toBe(true);
      const aId = (a as { observationId: string }).observationId;

      // Device B also read at `created`, hours ago: refused, told about A.
      const b = await engine.writeFeatureUpdate({
        itemId, layerId, globalId, properties: { STATUS: 'B' }, principal: PRINCIPAL,
        expectedHeadObservationId: created,
      });
      expect(b).toEqual({ conflict: true, headObservationId: aId });

      // Nothing was written for B: the read still says A.
      const now = await engine.listFeatures({ itemId, layerId, entity: globalId });
      expect(now.features[0]!.properties.STATUS).toBe('A');
      expect(now.features[0]!.properties._observation_id).toBe(aId);

      // B re-reads and retries against the real head: lands.
      const b2 = await engine.writeFeatureUpdate({
        itemId, layerId, globalId, properties: { STATUS: 'B' }, principal: PRINCIPAL,
        expectedHeadObservationId: aId,
      });
      expect('observationId' in b2).toBe(true);

      // A guarded delete follows the same rule.
      const staleDelete = await engine.writeFeatureDelete({
        itemId, layerId, globalId, principal: PRINCIPAL, expectedHeadObservationId: aId,
      });
      expect(staleDelete).toEqual({
        conflict: true,
        headObservationId: (b2 as { observationId: string }).observationId,
      });
      const freshDelete = await engine.writeFeatureDelete({
        itemId, layerId, globalId, principal: PRINCIPAL,
        expectedHeadObservationId: (b2 as { observationId: string }).observationId,
      });
      expect('observationId' in freshDelete).toBe(true);
      const gone = await engine.listFeatures({ itemId, layerId, entity: globalId });
      expect(gone.features).toHaveLength(0);
    });

    it('lets exactly one of N concurrent guarded writers through', async () => {
      // The check-then-append is one transaction under the entity's
      // advisory lock. Without the lock, every writer would read the
      // same head, all would pass the check, and all would append.
      const engine = makeEngine();
      const { globalId, observationId: created } = await engine.writeFeatureCreate({
        itemId, layerId, geometry: { type: 'Point', coordinates: HERE }, properties: { N: 0 }, principal: PRINCIPAL,
      });
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          engine.writeFeatureUpdate({
            itemId, layerId, globalId, properties: { N: i + 1 }, principal: PRINCIPAL,
            expectedHeadObservationId: created,
          }),
        ),
      );
      const landed = results.filter((r) => 'observationId' in r);
      const refused = results.filter((r) => 'conflict' in r);
      expect(landed).toHaveLength(1);
      expect(refused).toHaveLength(7);
      const winner = (landed[0] as { observationId: string }).observationId;
      for (const r of refused) {
        expect((r as { headObservationId: string | null }).headObservationId).toBe(winner);
      }
      const rows = await pool.query(
        `SELECT count(*)::int AS n FROM observation WHERE scope = $1 AND entity = $2 AND kind = 'update'`,
        [dataLayerScope(itemId, layerId), globalId],
      );
      expect(rows.rows[0].n).toBe(1);
    });
  });
  // What's Here (#796): a site screen measures how much of each layer
  // lies inside an area, cut to the area, grouped by a category. The
  // numbers checked here are the ones a habitat fee or a permit
  // review is computed from, so they have to be the latest live
  // shapes, cut exactly, with invalid stored shapes surviving.
  describe('scenario 21: area of interest measures (#796)', () => {
    const itemId = uuidv7();
    const polyLayer = 'layer-landcover';
    const lineLayer = 'layer-streams';
    const polyScope = dataLayerScope(itemId, polyLayer);
    const lineScope = dataLayerScope(itemId, lineLayer);
    const halfIn = uuidv7();
    const allIn = uuidv7();
    const urbanCut = uuidv7();
    const urbanOut = uuidv7();
    const doomed = uuidv7();
    const moved = uuidv7();
    const bowtie = uuidv7();
    const stream = uuidv7();
    let areas: AreaOfInterestService;
    let areaId: string;

    const box = (w: number, s: number, e: number, n: number): GeoJsonGeometry => ({
      type: 'Polygon',
      coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]],
    });
    const AOI = box(-80.0, 38.9, -79.99, 38.91);

    async function seedShape(
      scope: string,
      entity: string,
      kind: 'create' | 'update' | 'delete',
      attrs: Record<string, unknown> | null,
      geom: GeoJsonGeometry | null,
    ): Promise<void> {
      const ts = nextTs();
      await engineSvc.write({
        scope,
        entity,
        kind,
        validFrom: ts,
        validTo: null,
        txTime: ts,
        attrs,
        geom,
        author: PRINCIPAL,
        source: { kind: 'itest' },
        parents: [],
      });
    }

    /** The cut measured on its own, straight from PostGIS. */
    async function cutArea(g: GeoJsonGeometry): Promise<number> {
      const r = await pool.query<{ m2: number }>(
        `SELECT ST_Area(ST_Intersection(
           ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($1), 4326)),
           ST_SetSRID(ST_GeomFromGeoJSON($2), 4326))::geography) AS m2`,
        [JSON.stringify(g), JSON.stringify(AOI)],
      );
      return Number(r.rows[0]!.m2);
    }

    const HALF_IN = box(-80.005, 38.9, -79.995, 38.91);
    const ALL_IN = box(-79.994, 38.902, -79.992, 38.904);
    const URBAN_CUT = box(-79.995, 38.9, -79.985, 38.91);
    const URBAN_OUT = box(-79.98, 38.9, -79.97, 38.91);
    // A self-crossing ring. ST_Intersection throws on it as stored.
    const BOWTIE: GeoJsonGeometry = {
      type: 'Polygon',
      coordinates: [[[-79.999, 38.905], [-79.997, 38.907], [-79.997, 38.905], [-79.999, 38.907], [-79.999, 38.905]]],
    };

    beforeAll(async () => {
      const ddl = readFileSync(
        join(__dirname, '..', '..', 'prisma', 'migrations', '20261124130000_area_of_interest', 'migration.sql'),
        'utf8',
      );
      await pool.query('DROP TABLE IF EXISTS area_of_interest');
      await pool.query(ddl);
      // The columns the later org migration adds (the lock and its FK
      // are not needed here: this suite runs as the table owner).
      await pool.query('ALTER TABLE area_of_interest ADD COLUMN org_id uuid, ADD COLUMN bytes integer NOT NULL DEFAULT 0');
      areas = new AreaOfInterestService(prisma);
      areaId = (await areas.register({ geometry: AOI })).id;

      await seedShape(polyScope, halfIn, 'create', { CLASS: 'Crop', POP: 1000, DENS: 10 }, HALF_IN);
      await seedShape(polyScope, allIn, 'create', { CLASS: 'Crop', POP: 200, DENS: 20 }, ALL_IN);
      await seedShape(polyScope, urbanCut, 'create', { CLASS: 'Urban' }, URBAN_CUT);
      await seedShape(polyScope, urbanOut, 'create', { CLASS: 'Urban' }, URBAN_OUT);
      await seedShape(polyScope, doomed, 'create', { CLASS: 'Crop' }, ALL_IN);
      await seedShape(polyScope, doomed, 'delete', null, null);
      await seedShape(polyScope, moved, 'create', { CLASS: 'Urban' }, ALL_IN);
      await seedShape(polyScope, moved, 'update', { CLASS: 'Urban' }, URBAN_OUT);
      await seedShape(polyScope, bowtie, 'create', { CLASS: 'Wet' }, BOWTIE);
      await seedShape(lineScope, stream, 'create', { NAME: 'Mill Creek' }, {
        type: 'LineString',
        coordinates: [[-80.01, 38.905], [-79.98, 38.905]],
      });
    });

    it('register resolves the area and is content addressed', async () => {
      const again = await areas.register({ geometry: AOI });
      expect(again.id).toBe(areaId);
      const r = await pool.query<{ m2: number }>(
        `SELECT ST_Area(ST_SetSRID(ST_GeomFromGeoJSON($1), 4326)::geography) AS m2`,
        [JSON.stringify(AOI)],
      );
      expect(again.squareMeters).toBeCloseTo(Number(r.rows[0]!.m2), 0);
      expect(again.bbox).toEqual([-80, 38.9, -79.99, 38.91]);
    });

    it('buffers a point by true meters, and a collection of picked shapes', async () => {
      const pt = await areas.register({
        geometry: { type: 'Point', coordinates: [-79.995, 38.905] },
        distanceMeters: 100,
      });
      // A circle of radius 100 m is about 31,416 m². The buffer is a
      // 64-sided polygon inside that circle, 0.16% smaller.
      expect(pt.squareMeters / (Math.PI * 100 * 100)).toBeGreaterThan(0.998);
      expect(pt.squareMeters / (Math.PI * 100 * 100)).toBeLessThan(1.001);
      const picked = await areas.register({
        geometry: { type: 'GeometryCollection', geometries: [HALF_IN, URBAN_CUT] },
        distanceMeters: 10,
      });
      expect(picked.geometry.type).toBe('Polygon');
    });

    it('unions overlapping picked shapes so shared ground counts once', async () => {
      const one = await areas.register({ geometry: HALF_IN });
      const twice = await areas.register({
        geometry: { type: 'GeometryCollection', geometries: [HALF_IN, HALF_IN] },
      });
      expect(twice.squareMeters).toBeCloseTo(one.squareMeters, 0);
    });

    it('touch refuses an id that was never registered', async () => {
      await expect(areas.touch('ffffffffffffffffffffffffffffffff')).rejects.toBeInstanceOf(
        GoneException,
      );
      await expect(areas.touch(areaId)).resolves.toBe(areaId);
    });

    it('touch writes only the first read and then about once an hour', async () => {
      const fresh = (await areas.register({ geometry: box(20, 20, 20.01, 20.01) })).id;
      const stamp = async () =>
        (await pool.query<{ t: Date }>('SELECT last_used_at AS t FROM area_of_interest WHERE id = $1', [fresh]))
          .rows[0]!.t.getTime();
      await areas.touch(fresh);
      const first = await stamp();
      await areas.touch(fresh);
      expect(await stamp()).toBe(first);
      await pool.query(
        "UPDATE area_of_interest SET last_used_at = now() - interval '2 hours' WHERE id = $1",
        [fresh],
      );
      await areas.touch(fresh);
      expect(await stamp()).toBeGreaterThan(Date.now() - 60_000);
    });

    it('prune drops a shape nobody read back after six hours, and keeps a read one', async () => {
      const unread = (await areas.register({ geometry: box(30, 30, 30.01, 30.01) })).id;
      const read = (await areas.register({ geometry: box(31, 31, 31.01, 31.01) })).id;
      await areas.touch(read);
      await pool.query(
        "UPDATE area_of_interest SET created_at = now() - interval '7 hours' WHERE id = ANY($1)",
        [[unread, read]],
      );
      await pool.query(
        "UPDATE area_of_interest SET last_used_at = created_at WHERE id = $1",
        [unread],
      );
      await areas.prune();
      const left = await pool.query<{ id: string }>(
        'SELECT id FROM area_of_interest WHERE id = ANY($1)',
        [[unread, read]],
      );
      expect(left.rows.map((r) => r.id)).toEqual([read]);
    });

    it('refuses a new shape at the row ceiling but still serves a stored one', async () => {
      const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM area_of_interest');
      process.env.AOI_MAX_ROWS = String(rows[0]!.n);
      try {
        await expect(areas.register({ geometry: box(40, 40, 40.01, 40.01) })).rejects.toBeInstanceOf(
          ServiceUnavailableException,
        );
        await expect(areas.register({ geometry: AOI })).resolves.toMatchObject({ id: areaId });
      } finally {
        delete process.env.AOI_MAX_ROWS;
      }
    });

    it('counts live features touching the area and cuts their area to it', async () => {
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId: polyLayer,
        areaOfInterestId: areaId,
        groupBy: ['CLASS'],
        aggs: [
          { op: 'count', as: 'count' },
          { op: 'area', as: 'area' },
        ],
      });
      const by = Object.fromEntries(out.groups.map((g) => [g.key.CLASS, g.values]));
      // Crop: halfIn + allIn. The deleted one must not resurrect.
      // Urban: urbanCut only. urbanOut never touched the area, and
      // `moved` touched it in an old version only.
      expect(by.Crop!.count).toBe(2);
      expect(by.Urban!.count).toBe(1);
      expect(by.Wet!.count).toBe(1);
      const crop = (await cutArea(HALF_IN)) + (await cutArea(ALL_IN));
      expect(by.Crop!.area).toBeCloseTo(crop, 0);
      expect(by.Urban!.area).toBeCloseTo(await cutArea(URBAN_CUT), 0);
      // The bowtie was made valid rather than failing the request.
      expect(by.Wet!.area).toBeGreaterThan(0);
      expect(by.Wet!.area).toBeCloseTo(await cutArea(BOWTIE), 0);
    });

    /** A shape's whole area on the ground, straight from PostGIS. */
    async function wholeArea(g: GeoJsonGeometry): Promise<number> {
      const r = await pool.query<{ m2: number }>(
        `SELECT ST_Area(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($1), 4326))::geography) AS m2`,
        [JSON.stringify(g)],
      );
      return Number(r.rows[0]!.m2);
    }

    it('scales an amount to the part of each polygon inside, as a manual intersection would (#862)', async () => {
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId: polyLayer,
        areaOfInterestId: areaId,
        where: { combinator: 'all', clauses: [{ field: 'CLASS', op: '==', value: 'Crop' }] },
        aggs: [
          { op: 'sum', field: 'POP', as: 'whole' },
          { op: 'sumInside', field: 'POP', as: 'inside' },
        ],
      });
      const v = out.groups[0]!.values;
      // Counting whole features adds all 1,000 of the half-inside one.
      expect(v.whole).toBe(1200);
      // QGIS check: intersect, area ratio, multiply.
      const expected =
        (1000 * (await cutArea(HALF_IN))) / (await wholeArea(HALF_IN)) +
        (200 * (await cutArea(ALL_IN))) / (await wholeArea(ALL_IN));
      expect(v.inside).toBeCloseTo(expected, 6);
      // A box centred on the edge is about half in.
      expect(v.inside! - 200).toBeGreaterThan(450);
      expect(v.inside! - 200).toBeLessThan(550);
    });

    it('carries a density across the cut as an area weighted average (#862)', async () => {
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId: polyLayer,
        areaOfInterestId: areaId,
        where: { combinator: 'all', clauses: [{ field: 'CLASS', op: '==', value: 'Crop' }] },
        aggs: [
          { op: 'avg', field: 'DENS', as: 'plain' },
          { op: 'avgInside', field: 'DENS', as: 'weighted' },
          { op: 'area', as: 'inside' },
          { op: 'areaWhole', as: 'whole' },
        ],
      });
      const v = out.groups[0]!.values;
      const a = await cutArea(HALF_IN);
      const b = await cutArea(ALL_IN);
      expect(v.plain).toBe(15);
      expect(v.weighted).toBeCloseTo((10 * a + 20 * b) / (a + b), 6);
      expect(v.inside).toBeCloseTo(a + b, 0);
      // The share of the layer's ground that is inside.
      expect(v.whole).toBeCloseTo((await wholeArea(HALF_IN)) + (await wholeArea(ALL_IN)), 0);
      expect(v.inside! / v.whole!).toBeLessThan(1);
    });

    it('several scaled figures in one request match the same figures asked one at a time (#862)', async () => {
      const crop = { combinator: 'all' as const, clauses: [{ field: 'CLASS', op: '==' as const, value: 'Crop' }] };
      const specs = [
        { op: 'sumInside' as const, field: 'POP' },
        { op: 'avgInside' as const, field: 'DENS' },
        { op: 'area' as const },
        { op: 'areaWhole' as const },
        { op: 'count' as const },
      ];
      const together = await makeEngine().aggregateFeatures({
        itemId,
        layerId: polyLayer,
        areaOfInterestId: areaId,
        where: crop,
        aggs: specs.map((s, i) => ({ ...s, as: `a${i}` })),
      });
      for (let i = 0; i < specs.length; i++) {
        const alone = await makeEngine().aggregateFeatures({
          itemId,
          layerId: polyLayer,
          areaOfInterestId: areaId,
          where: crop,
          aggs: [{ ...specs[i]!, as: 'x' }],
        });
        expect(together.groups[0]!.values[`a${i}`]).toBeCloseTo(alone.groups[0]!.values.x!, 6);
      }
    });

    it('without an area, scaled figures equal the plain ones, and a line counts whole (#862)', async () => {
      const crop = { combinator: 'all' as const, clauses: [{ field: 'CLASS', op: '==' as const, value: 'Crop' }] };
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId: polyLayer,
        where: crop,
        aggs: [
          { op: 'sum', field: 'POP', as: 'sum' },
          { op: 'sumInside', field: 'POP', as: 'scaled' },
        ],
      });
      expect(out.groups[0]!.values.scaled).toBeCloseTo(out.groups[0]!.values.sum!, 6);
      const lines = await makeEngine().aggregateFeatures({
        itemId,
        layerId: lineLayer,
        areaOfInterestId: areaId,
        aggs: [{ op: 'sumInside', field: 'POP', as: 'scaled' }, { op: 'count', as: 'count' }],
      });
      // No POP on the line: nothing to add, and no error.
      expect(lines.groups[0]!.values.count).toBe(1);
      expect(lines.groups[0]!.values.scaled).toBeNull();
    });

    it('without an area, area measures each whole feature', async () => {
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId: polyLayer,
        where: { combinator: 'all', clauses: [{ field: 'CLASS', op: '==', value: 'Urban' }] },
        aggs: [{ op: 'area', as: 'area' }],
      });
      const r = await pool.query<{ m2: number }>(
        `SELECT ST_Area(ST_SetSRID(ST_GeomFromGeoJSON($1), 4326)::geography) AS m2`,
        [JSON.stringify(URBAN_OUT)],
      );
      // urbanCut, urbanOut and moved (now the same shape as urbanOut).
      expect(out.groups[0]!.values.area).toBeCloseTo(3 * Number(r.rows[0]!.m2), -1);
    });

    it('length cuts a line to the area, and area of a line is 0', async () => {
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId: lineLayer,
        areaOfInterestId: areaId,
        aggs: [
          { op: 'count', as: 'count' },
          { op: 'length', as: 'length' },
          { op: 'area', as: 'area' },
        ],
      });
      const r = await pool.query<{ m: number }>(
        `SELECT ST_Length(ST_MakeLine(ST_MakePoint(-80.0, 38.905), ST_MakePoint(-79.99, 38.905))::geography) AS m`,
      );
      expect(out.groups[0]!.values.count).toBe(1);
      expect(out.groups[0]!.values.length).toBeCloseTo(Number(r.rows[0]!.m), 0);
      expect(out.groups[0]!.values.area).toBe(0);
    });

    it('an area that touches nothing reports zeros, not missing values', async () => {
      const far = (await areas.register({ geometry: box(10, 10, 10.01, 10.01) })).id;
      const out = await makeEngine().aggregateFeatures({
        itemId,
        layerId: polyLayer,
        areaOfInterestId: far,
        aggs: [
          { op: 'count', as: 'count' },
          { op: 'area', as: 'area' },
        ],
      });
      expect(out.groups[0]!.values).toEqual({ count: 0, area: 0 });
    });
  });
});
