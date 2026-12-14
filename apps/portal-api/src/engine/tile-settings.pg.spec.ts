// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Per-layer tile settings against a real PostGIS: the field selection
// and the feature cap change what ST_AsMVT emits, decoded rather than
// byte-searched so the assertion is about properties, not substrings.
//
// Runs in its OWN schema (search_path set on the connection), so it
// never touches the shared `observation` table other pg suites drop
// and recreate. Skipped unless TEST_DATABASE_URL is set.

import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { uuidv7 } from '@gratis-gis/engine';

import { DataLayerEngine, dataLayerScope } from './data-layer.js';
import { EngineService } from './engine.service.js';
import { TileCacheService } from './tile-cache.service.js';
import { decodeMvt } from '../testing/mvt-decode.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  analyzeExpression,
  compileChecked,
  type DataResolver,
  type DataSource,
} from '@gratis-gis/shared-types';
import { expressionSqlFragment } from './data-layer.js';
import { observationAdapter } from '../expressions/expression-data.js';
import type { PrismaService } from '../prisma/prisma.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the tile settings suite would silently skip.',
  );
}

jest.setTimeout(120_000);

const SCHEMA = 'tile_settings_itest';

/** Slippy-map tile containing a lng/lat at zoom z. */
function tileFor(z: number, lng: number, lat: number): { x: number; y: number } {
  const n = 2 ** z;
  const x = Math.floor(((lng + 180) / 360) * n);
  const latRad = (lat * Math.PI) / 180;
  const y = Math.floor(
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n,
  );
  return { x, y };
}

d('tile settings reach the tile bytes', () => {
  let pool: Pool;
  let client: PrismaClient;
  let prisma: PrismaService;
  let engineSvc: EngineService;
  const makeEngine = () =>
    new DataLayerEngine(
      engineSvc,
      prisma,
      new TileCacheService(),
    );

  const itemId = uuidv7();
  const layerId = 'parcels';
  const scope = dataLayerScope(itemId, layerId);
  const HERE: [number, number] = [-79.9, 38.9];
  const FIELDS = [
    { name: 'name', type: 'string' },
    { name: 'pop', type: 'number' },
    { name: 'zone', type: 'string' },
  ];
  const ids: string[] = [];

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL, max: 2 });
    await pool.query(`CREATE EXTENSION IF NOT EXISTS postgis`);
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.query(`CREATE SCHEMA ${SCHEMA}`);
    await pool.query(`
      CREATE TABLE ${SCHEMA}.observation (
        id           UUID        NOT NULL,
        tx_time      TIMESTAMPTZ NOT NULL DEFAULT now(),
        valid_from   TIMESTAMPTZ NOT NULL,
        valid_to     TIMESTAMPTZ,
        scope        TEXT        NOT NULL,
        entity       UUID        NOT NULL,
        kind         TEXT        NOT NULL,
        attrs        JSONB,
        geom         public.GEOMETRY(Geometry, 4326),
        cell         CHAR(15),
        author_sub   TEXT        NOT NULL,
        source       JSONB       NOT NULL,
        parents      UUID[]      NOT NULL DEFAULT '{}',
        PRIMARY KEY (id, tx_time)
      )
    `);
    client = new PrismaClient({
      adapter: new PrismaPg({
        connectionString: TEST_URL!,
        max: 4,
        options: `-c search_path=${SCHEMA},public`,
      }),
    });
    prisma = client as unknown as PrismaService;
    engineSvc = new EngineService(prisma);
    for (let i = 0; i < 5; i++) {
      const id = uuidv7();
      ids.push(id);
      await pool.query(
        `INSERT INTO ${SCHEMA}.observation
           (id, valid_from, scope, entity, kind, attrs, geom, author_sub, source)
         VALUES ($1, now(), $2, $3, 'create', $4,
                 ST_SetSRID(ST_MakePoint($5, $6), 4326), 'itest', '{}')`,
        [
          uuidv7(),
          scope,
          id,
          JSON.stringify({ name: `n${i}`, pop: String(i * 10), zone: 'R1' }),
          HERE[0] + i * 0.0001,
          HERE[1],
        ],
      );
    }
  });

  afterAll(async () => {
    await client?.$disconnect();
    await pool?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool?.end();
  });

  const at = () => ({ itemId, layerId, z: 14, ...tileFor(14, HERE[0], HERE[1]) });

  it('carries every declared field by default', async () => {
    const { mvt } = await makeEngine().mvtTile({ ...at(), fields: FIELDS });
    const [layer] = decodeMvt(mvt);
    expect(layer!.name).toBe('features');
    expect(layer!.features).toHaveLength(5);
    expect(Object.keys(layer!.features[0]!.properties).sort()).toEqual([
      '_global_id',
      'name',
      'pop',
      'zone',
    ]);
  });

  it('carries only the selected fields', async () => {
    const { mvt } = await makeEngine().mvtTile({
      ...at(),
      fields: [FIELDS[0]!],
    });
    const [layer] = decodeMvt(mvt);
    for (const f of layer!.features) {
      expect(Object.keys(f.properties).sort()).toEqual(['_global_id', 'name']);
    }
  });

  it('honours a lowered feature cap and clamps a raised one', async () => {
    const engine = makeEngine();
    const capped = decodeMvt((await engine.mvtTile({ ...at(), maxFeaturesPerTile: 2 })).mvt);
    expect(capped[0]!.features).toHaveLength(2);
    // Above the ceiling is clamped, not refused: all five come back.
    const raised = decodeMvt((await engine.mvtTile({ ...at(), maxFeaturesPerTile: 1e9 })).mvt);
    expect(raised[0]!.features).toHaveLength(5);
  });

  describe('a tile over its cap keeps the biggest polygons', () => {
    const polyLayer = 'polys';
    const polyScope = dataLayerScope(itemId, polyLayer);
    const bigId = uuidv7();
    const midIds: string[] = [];
    const tinyIds: string[] = [];
    const Z = 8;

    async function polygon(entity: string, size: number, i: number): Promise<void> {
      const x0 = HERE[0] + i * 0.02;
      await pool.query(
        `INSERT INTO ${SCHEMA}.observation
           (id, valid_from, scope, entity, kind, attrs, geom, author_sub, source)
         VALUES ($1, now(), $2, $3, 'create', '{}',
                 ST_MakeEnvelope($4, $5, $6, $7, 4326), 'itest', '{}')`,
        [uuidv7(), polyScope, entity, x0, HERE[1], x0 + size, HERE[1] + size],
      );
    }

    beforeAll(async () => {
      await polygon(bigId, 0.05, 0);
      for (let i = 0; i < 4; i++) {
        const id = uuidv7();
        midIds.push(id);
        await polygon(id, 0.01, i + 1);
      }
      // Under one unit of the 4096 grid at zoom 8 (about 0.00034 degrees).
      for (let i = 0; i < 5; i++) {
        const id = uuidv7();
        tinyIds.push(id);
        await polygon(id, 0.0001, i + 6);
      }
    });

    const polyTile = (maxFeaturesPerTile?: number) =>
      makeEngine().mvtTile({
        itemId,
        layerId: polyLayer,
        z: Z,
        ...tileFor(Z, HERE[0], HERE[1]),
        ...(maxFeaturesPerTile === undefined ? {} : { maxFeaturesPerTile }),
      });
    const idsIn = (mvt: Buffer) =>
      decodeMvt(mvt)[0]!.features.map((f) => String(f.properties['_global_id']));

    it('keeps the largest ones when the cap cuts, and never the specks', async () => {
      const kept = idsIn((await polyTile(3)).mvt);
      expect(kept).toHaveLength(3);
      expect(kept).toContain(bigId);
      for (const id of tinyIds) expect(kept).not.toContain(id);
    });

    it('a tile that fits comes back whole, without the specks', async () => {
      const kept = idsIn((await polyTile()).mvt);
      expect(kept.sort()).toEqual([bigId, ...midIds].sort());
    });
  });

  it('marks a tile that hit its cap with a meta layer, and no other', async () => {
    const engine = makeEngine();
    const capped = decodeMvt((await engine.mvtTile({ ...at(), maxFeaturesPerTile: 2 })).mvt);
    const meta = capped.find((l) => l.name === 'meta');
    expect(meta?.features).toHaveLength(1);
    expect(meta!.features[0]!.properties['capped']).toBe(true);
    const whole = decodeMvt((await engine.mvtTile({ ...at(), maxFeaturesPerTile: 1e9 })).mvt);
    expect(whole.map((l) => l.name)).not.toContain('meta');
  });

  it('stores tiles with different settings under different cache keys', async () => {
    const engine = makeEngine();
    const all = await engine.mvtTile({ ...at(), fields: FIELDS });
    const some = await engine.mvtTile({ ...at(), fields: [FIELDS[0]!] });
    expect(some.etag).not.toBe(all.etag);
    expect(Buffer.compare(all.mvt, some.mvt)).not.toBe(0);
  });

  it('carries expression fields, including ones that read another layer', async () => {
    // The expression helpers live in this schema for the test.
    await pool.query(`SET search_path TO ${SCHEMA}, public`);
    const fnSql = readFileSync(
      join(__dirname, '../../prisma/migrations/20261124090000_expression_functions/migration.sql'),
      'utf8',
    );
    const c = await pool.connect();
    try {
      await c.query(`SET search_path TO ${SCHEMA}, public`);
      await c.query(fnSql);
      // A second layer: two hydrants beside the parcels.
      const hydrantScope = dataLayerScope(itemId, 'hydrants');
      for (const [k, dx] of [[0, 0.00005], [1, 0.5]] as const) {
        await c.query(
          `INSERT INTO observation (id, valid_from, scope, entity, kind, attrs, geom, author_sub, source)
           VALUES ($1, now(), $2, $3, 'create', $4, ST_SetSRID(ST_MakePoint($5, $6), 4326), 'itest', '{}')`,
          [uuidv7(), hydrantScope, uuidv7(), JSON.stringify({ hid: `H${k}` }), HERE[0] + dx, HERE[1]],
        );
      }
    } finally {
      c.release();
    }
    const hydrants: DataSource = {
      key: 'h',
      label: 'Hydrants',
      fields: [{ name: 'hid', type: 'string' }],
      hasGeometry: true,
      itemId,
      layerId: 'hydrants',
    };
    const data: DataResolver = {
      related: () => ({ error: 'none' }),
      layer: () => hydrants,
    };
    const adapter = observationAdapter(
      new Map([['h', { scope: dataLayerScope(itemId, 'hydrants'), geoLimit: null, ownRowsUserId: null }]]),
    );
    const fields = FIELDS.map((f) => ({ name: f.name, type: f.type as 'string' | 'number' }));
    const column = (name: string, src: string) => {
      const a = analyzeExpression(src, { fields, data });
      expect(a.issues).toEqual([]);
      const compiled = compileChecked(a.ast!, a.checked!, {
        row: { propertiesSql: 'currents.attrs', geomSql: 'currents.geom', idSql: 'currents.entity' },
        paramOffset: 0,
        dataAdapter: adapter,
      });
      return { name, sql: expressionSqlFragment(compiled.sql, compiled.params) };
    };
    const { mvt } = await makeEngine().mvtTile({
      ...at(),
      fields: FIELDS,
      computed: {
        key: 't1',
        bypassCache: true,
        columns: [
          column('expr.big', "upper({{name}}) + '!'"),
          column('expr.near', "count(within_distance(layer('Hydrants'), 50, 'meters'))"),
        ],
      },
    });
    const [layer] = decodeMvt(mvt);
    expect(layer!.features).toHaveLength(5);
    for (const f of layer!.features) {
      expect(String(f.properties['expr.big'])).toMatch(/^N\d!$/);
      expect(f.properties['expr.near']).toBe(1);
    }
  });
});
