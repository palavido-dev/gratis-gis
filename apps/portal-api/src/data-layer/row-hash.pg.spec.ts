// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Row hashes against a real database: the page reader's jsonb round trip (a number past 2^53 stays whole),
// what the import really stores for text, blank text and dates (the two open questions of the spec), and a
// replace-then-hash that sees only live rows.

import { join } from 'node:path';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type ImportJob } from '@prisma/client';

import { DataLayerFeaturesService } from './features.service.js';
import { DataLayerEngine } from '../engine/data-layer.js';
import { EngineService } from '../engine/engine.service.js';
import { TileCacheService } from '../engine/tile-cache.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { ItemBboxRefreshService } from '../items/item-bbox-refresh.service.js';
import type { DerivedLayerCacheRefreshService } from '../derived-layers/cache-refresh.service.js';
import type { SharingService } from '../items/sharing.service.js';
import type { AuthSyncService } from '../auth/auth-sync.service.js';
import { ImportJobsWorker } from '../import-jobs/import-jobs.worker.js';
import type { ImportJobsService } from '../import-jobs/import-jobs.service.js';
import type { IngestService } from '../ingest/ingest.service.js';
import type { IngestStagingService } from '../ingest/ingest-staging.service.js';
import type { DataLayerTablesService } from './tables.service.js';
import { ensureImportJobRow } from '../testing/ensure-import-job-row.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import { normalizeGdalProps } from '../ingest/gdal-values.js';
import { answerHashPage, parseHashRequest } from './row-hash-page.js';
import { hashAttributes, type RawCell } from './row-hash.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error('REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the row hash suite would silently skip.');
}

jest.setTimeout(180_000);

const ORG = '21000000-0000-4000-8000-000000000001';
const USER = '21000000-0000-4000-8000-000000000002';
const ITEM = '21000000-0000-4000-8000-000000000003';
const LAYER = 'layer-hash';
const SCOPE = `data_layer:${ITEM}:${LAYER}`;

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

const FIELDS = [
  { name: 'name', type: 'string', label: 'Name', nullable: true },
  { name: 'qty', type: 'number', label: 'Qty', nullable: true },
  { name: 'seen', type: 'date', label: 'Seen', nullable: true, storage: { withTime: true } },
  { name: 'day', type: 'date', label: 'Day', nullable: true },
];

d('row hashes on a real layer', () => {
  let pool: Pool;
  let prismaClient: PrismaClient;
  let service: DataLayerFeaturesService;
  let engine: DataLayerEngine;
  const dbUrl = databaseUrl(TEST_URL!, 'gg_row_hash');
  const previousDatabaseUrl = process.env.DATABASE_URL;

  const point = (x: number) => ({ type: 'Point', coordinates: [x, 2] });

  const row = async (j: ImportJob): Promise<ImportJob> => {
    await ensureImportJobRow(pool, j);
    return j;
  };

  function job(mode: 'append' | 'replace'): ImportJob {
    return {
      id: '31000000-0000-4000-8000-000000000010',
      itemId: ITEM,
      layerId: LAYER,
      stagingId: 'staging',
      sourceFileName: 'notes.geojson',
      sourceLayerName: 'notes',
      mode,
      idColumn: null,
      guardEdits: false,
      runId: null,
      cancelRequestedAt: null,
      copyCommittedAt: null,
      commitInfo: null,
      warning: null,
      createdBy: USER,
      orgId: ORG,
      status: 'running',
      totalFeatures: 2,
      processedFeatures: 0,
      insertedFeatures: 0,
      errorMessage: null,
      createdAt: new Date(),
      startedAt: new Date(),
      finishedAt: null,
      lastHeartbeatAt: new Date(),
    };
  }

  /** The import worker, fed rows the way GDAL hands them (date objects normalized by the ingest). */
  function worker(rows: Array<Record<string, unknown>>) {
    const ingest = {
      streamLayerFromPath: async (
        _file: string,
        _layer: string | undefined,
        onBatch: (
          batch: Array<{ geometry: unknown; properties: Record<string, unknown> }>,
          progress: { processed: number; total: number },
        ) => Promise<void>,
      ) => {
        await onBatch(
          rows.map((props, i) => ({ geometry: point(i + 1), properties: normalizeGdalProps(props) })),
          { processed: rows.length, total: rows.length },
        );
        return { fields: [], driver: 'GeoJSON', layerName: 'notes', sourceSrs: 'EPSG:4326', total: rows.length };
      },
    };
    return new ImportJobsWorker(
      {
        isCancelled: async () => false,
        updateProgress: async () => undefined,
        markSucceeded: async () => undefined,
        markFailed: async () => undefined,
        markCancelled: async () => undefined,
        zeroInsertedForCancelled: async () => undefined,
        zeroInsertedForFailed: async () => undefined,
      } as unknown as ImportJobsService,
      ingest as unknown as IngestService,
      { getStaging: async () => ({ filePath: '/tmp/notes.geojson', sizeBytes: 12 }) } as unknown as IngestStagingService,
      service,
      { stampFeatureCounts: async () => undefined, aggregateBbox: async () => null } as unknown as DataLayerTablesService,
      prismaClient as unknown as PrismaService,
    );
  }

  async function hashPage() {
    const request = parseHashRequest(
      { fields: FIELDS, geometryType: 'point' },
      { xmin: '-400', ymin: '-400', resolution: '0.000001', kinds: 'qty:double' },
      () => true,
    );
    const asOf = new Date();
    const page = await engine.readHashPage({
      itemId: ITEM,
      layerId: LAYER,
      fieldNames: request.hashed.map((f) => f.name),
      withGeometry: true,
      after: null,
      pageSize: 100,
      asOf,
    });
    return { request, page, answer: answerHashPage({ request, hasGeometry: true, syncVersion: 0, asOf, page }) };
  }

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query('DROP DATABASE IF EXISTS gg_row_hash');
    await admin.query('CREATE DATABASE gg_row_hash');
    await admin.end();
    applyTestMigrations(dbUrl, join(__dirname, '../../prisma/migrations'));
    process.env.DATABASE_URL = dbUrl;
    pool = new Pool({ connectionString: dbUrl, max: 4 });
    prismaClient = new PrismaClient({ adapter: new PrismaPg({ connectionString: dbUrl, max: 4 }) });
    const prisma = prismaClient as unknown as PrismaService;
    engine = new DataLayerEngine(new EngineService(prisma), prisma, new TileCacheService());
    service = new DataLayerFeaturesService(
      prisma,
      { notifySourceWrite: async () => undefined } as unknown as DerivedLayerCacheRefreshService,
      engine,
      { noteFeatureWrite: () => undefined } as unknown as ItemBboxRefreshService,
      { visibleWhere: () => ({}) } as unknown as SharingService,
      { principalForUserId: async () => null } as unknown as AuthSyncService,
    );
    await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, 'hash-org', 'Hash Org')`, [ORG]);
    await pool.query(
      `INSERT INTO "user" (id, org_id, username, email, full_name, org_role)
       VALUES ($1, $2, 'hash-user', 'hash@example.test', 'Hash User', 'viewer')`,
      [USER, ORG],
    );
    await pool.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at)
       VALUES ($1, $2, $3, 'data-layer', 'Hash layer', $4::jsonb, now())`,
      [ITEM, ORG, USER, JSON.stringify({ version: 3, layers: [{ id: LAYER, syncVersion: 0, geometryType: 'point', fields: FIELDS }] })],
    );
  });

  afterAll(async () => {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    await prismaClient?.$disconnect();
    await pool?.end();
  });

  it('stores what the spec assumes about text, blank text and dates after a real import', async () => {
    await worker([
      {
        name: 'ab   ',
        qty: 5,
        seen: { year: 2026, month: 6, day: 1, hour: 12, minute: 0, second: 0.007, timezone: 100 },
        day: { year: 2026, month: 12, day: 24 },
      },
      { name: '   ', qty: 1.5, seen: { year: 1969, month: 12, day: 31, hour: 23, minute: 59, second: 59.9967, timezone: 100 }, day: null },
    ]).runJob(await row(job('replace')));
    const { page } = await hashPage();
    expect(page.rows).toHaveLength(2);
    const byName = (n: string) => page.rows.find((r) => r.cells.name?.[1] === n)!;
    const padded = byName('ab   ');
    // Trailing spaces are kept, not trimmed.
    expect(padded.cells.name).toEqual(['string', 'ab   ']);
    // The date is a bare day and the date and time keeps its zone and rounds to the millisecond.
    expect(padded.cells.day).toEqual(['string', '2026-12-24']);
    expect(padded.cells.seen).toEqual(['string', '2026-06-01T12:00:00.007Z']);
    const other = page.rows.find((r) => r !== padded)!;
    // Blank text is stored as null; the key may be absent or a json null.
    expect(other.cells.name === undefined || other.cells.name[0] === 'null').toBe(true);
    expect(other.cells.seen).toEqual(['string', '1969-12-31T23:59:59.997Z']);
    expect(other.cells.qty).toEqual(['number', '1.5']);
  });

  it('hashes what it stored, with the same bytes as the unit path, and leaves out the portal columns', async () => {
    const { answer, page, request } = await hashPage();
    expect(answer.rows).toHaveLength(2);
    for (const row of page.rows) {
      const h = hashAttributes(request.hashed, row.cells as Record<string, RawCell>);
      expect(answer.rows.find((r) => r.id === row.id)!.attr).toBe(h.attr);
    }
    expect(answer.fields.map((f) => f.name)).toEqual(['day', 'name', 'qty', 'seen']);
    expect(answer.fields.find((f) => f.name === 'qty')!.tag).toBe(0x03);
    // Points at x = 1 and 2 on a grid of 1e-6 from -400 sit on grid points.
    expect(answer.rows.every((r) => /^[0-9a-f]{64}$/.test(r.geom))).toBe(true);
  });

  it('reads a whole number past 2^53 out of jsonb without rounding it', async () => {
    const id = '31000000-0000-4000-8000-0000000000aa';
    await pool.query(
      `INSERT INTO observation (id, tx_time, valid_from, scope, entity, kind, attrs, geom, author_sub, source)
       VALUES (gen_random_uuid(), now() - interval '1 second', now() - interval '1 second', $1, $2, 'create',
               '{"qty": 9007199254740993}'::jsonb, ST_SetSRID(ST_MakePoint(3, 2), 4326), 'test', '{}'::jsonb)`,
      [SCOPE, id],
    );
    const { page } = await hashPage();
    const row = page.rows.find((r) => r.id === id)!;
    expect(row.cells.qty).toEqual(['number', '9007199254740993']);
    const asInt = hashAttributes([{ name: 'qty', kind: 'int' }], row.cells as Record<string, RawCell>);
    expect(asInt.stream.toString('hex')).toBe('020020000000000001');
  });

  it('cuts a page by shape bytes, always lets one row through, and walks on with the cursor', async () => {
    const seen: string[] = [];
    let after: string | null = null;
    let pages = 0;
    for (let i = 0; i < 10; i++) {
      const p = await engine.readHashPage({
        itemId: ITEM, layerId: LAYER, fieldNames: ['name'], withGeometry: true, after, pageSize: 100, asOf: new Date(),
        // A point is 21 bytes of well known binary. A row stays while the rows before it are under the cap, so 21 keeps one.
        maxWkbBytes: 21,
      });
      pages += 1;
      expect(p.rows.length).toBeLessThanOrEqual(1);
      seen.push(...p.rows.map((r) => r.id));
      if (p.nextCursor === null) break;
      after = p.nextCursor;
    }
    expect(seen).toHaveLength(3);
    expect(new Set(seen).size).toBe(3);
    expect(pages).toBe(3);
    const tiny = await engine.readHashPage({
      itemId: ITEM, layerId: LAYER, fieldNames: ['name'], withGeometry: true, after: null, pageSize: 100, asOf: new Date(), maxWkbBytes: 1,
    });
    expect(tiny.rows).toHaveLength(1);
  });

  it('drops a deleted feature and walks pages by id', async () => {
    const first = await engine.readHashPage({
      itemId: ITEM,
      layerId: LAYER,
      fieldNames: ['name'],
      withGeometry: false,
      after: null,
      pageSize: 1,
      asOf: new Date(),
    });
    expect(first.rows).toHaveLength(1);
    expect(first.nextCursor).toBe(first.rows[0]!.id);
    const all: string[] = [];
    let after: string | null = null;
    for (let i = 0; i < 10; i++) {
      const p = await engine.readHashPage({
        itemId: ITEM, layerId: LAYER, fieldNames: ['name'], withGeometry: false, after, pageSize: 1, asOf: new Date(),
      });
      all.push(...p.rows.map((r) => r.id));
      if (p.nextCursor === null) break;
      after = p.nextCursor;
    }
    expect(all).toHaveLength(3);
    expect(new Set(all).size).toBe(3);
    // A replace with fewer rows leaves only live ones.
    await worker([{ name: 'only', qty: 2, seen: null, day: null }]).runJob(await row(job('replace')));
    const { page } = await hashPage();
    expect(page.rows).toHaveLength(1);
  });

  it('reads the shapes of named rows at full precision, tells Z and M, and leaves out rows that are not live', async () => {
    const exact = '41000000-0000-4000-8000-000000000001';
    const withZ = '41000000-0000-4000-8000-000000000002';
    const gone = '41000000-0000-4000-8000-000000000003';
    const noShape = '41000000-0000-4000-8000-000000000004';
    const ins = (id: string, kind: string, geomSql: string) =>
      pool.query(
        `INSERT INTO observation (id, tx_time, valid_from, scope, entity, kind, attrs, geom, author_sub, source)
         VALUES (gen_random_uuid(), now() - interval '5 second', now() - interval '5 second', $1, $2, $3, '{}'::jsonb, ${geomSql}, 'test', '{}'::jsonb)`,
        [SCOPE, id, kind],
      );
    // A coordinate with nine decimals: a 6 decimal read would move it by about a decimetre.
    await ins(exact, 'create', `ST_SetSRID(ST_MakePoint(-122.123456789, 37.987654321), 4326)`);
    await ins(withZ, 'create', `ST_SetSRID(ST_MakePoint(1, 2, 3), 4326)`);
    await ins(gone, 'create', `ST_SetSRID(ST_MakePoint(5, 5), 4326)`);
    await pool.query(
      `INSERT INTO observation (id, tx_time, valid_from, scope, entity, kind, attrs, geom, author_sub, source)
       VALUES (gen_random_uuid(), now() - interval '2 second', now() - interval '2 second', $1, $2, 'delete', '{}'::jsonb, NULL, 'test', '{}'::jsonb)`,
      [SCOPE, gone],
    );
    await ins(noShape, 'create', 'NULL');
    const rows = await engine.readShapes({ itemId: ITEM, layerId: LAYER, ids: [exact, withZ, gone, noShape, '41000000-0000-4000-8000-0000000000ff'], asOf: new Date() });
    const by = new Map(rows.map((r) => [r.id, r] as const));
    expect(by.has(gone)).toBe(false);                       // deleted
    expect(by.has('41000000-0000-4000-8000-0000000000ff')).toBe(false);   // never existed
    const g = JSON.parse(by.get(exact)!.geometry!) as { type: string; coordinates: number[] };
    expect(g.type).toBe('Point');
    expect(g.coordinates[0]).toBeCloseTo(-122.123456789, 12);
    expect(g.coordinates[1]).toBeCloseTo(37.987654321, 12);
    expect(by.get(exact)!.zmFlag).toBe(0);
    // The shape with a height comes back in two dimensions, flagged.
    expect((JSON.parse(by.get(withZ)!.geometry!) as { coordinates: number[] }).coordinates).toHaveLength(2);
    expect(by.get(withZ)!.zmFlag).toBe(2);
    expect(by.get(noShape)).toMatchObject({ geometry: null, zmFlag: null });
    expect(rows.every((r) => !r.tooLarge && !r.notSent)).toBe(true);
  });

  it('bounds the shapes it answers: a shape over the cap is too large, and a full call leaves the rest to be asked again', async () => {
    const ids = [1, 2, 3, 4].map((n) => `42000000-0000-4000-8000-00000000000${n}`);
    const poly = (n: number) =>
      `ST_SetSRID(ST_GeomFromText('POLYGON((' || (SELECT string_agg(cos(g/${n}.0)::text || ' ' || sin(g/${n}.0)::text, ',') FROM generate_series(0, ${n}) g) || ',1 0))'), 4326)`;
    // Three small shapes (about 20 points) and one with 20,000 points.
    const small = `ST_SetSRID(ST_GeomFromText('POLYGON((0 0,1 0,1 1,0 1,0 0))'), 4326)`;
    for (const [i, g] of [small, small, small, poly(20000)].entries()) {
      await pool.query(
        `INSERT INTO observation (id, tx_time, valid_from, scope, entity, kind, attrs, geom, author_sub, source)
         VALUES (gen_random_uuid(), now() - interval '5 second', now() - interval '5 second', $1, $2, 'create', '{}'::jsonb, ${g}, 'test', '{}'::jsonb)`,
        [SCOPE, ids[i]],
      );
    }
    // The 20,000 point shape is about 320 KB; a shape cap of 100 KB makes it too large. Each small one is 93 bytes; a batch cap of 200 sends two.
    const rows = await engine.readShapes({ itemId: ITEM, layerId: LAYER, ids, asOf: new Date(), maxShapeBytes: 100_000, maxBatchBytes: 200 });
    const by = new Map(rows.map((r) => [r.id, r] as const));
    expect(by.get(ids[3]!)).toMatchObject({ tooLarge: true, notSent: false, geometry: null });
    expect(by.get(ids[0]!)).toMatchObject({ tooLarge: false, notSent: false });
    expect(by.get(ids[0]!)!.geometry).not.toBeNull();
    expect(by.get(ids[1]!)!.geometry).not.toBeNull();
    expect(by.get(ids[2]!)).toMatchObject({ tooLarge: false, notSent: true, geometry: null });
    // Asking again for what was not sent makes progress, even with a cap smaller than one shape.
    const again = await engine.readShapes({ itemId: ITEM, layerId: LAYER, ids: [ids[2]!], asOf: new Date(), maxShapeBytes: 100_000, maxBatchBytes: 1 });
    expect(again[0]!.geometry).not.toBeNull();
  });
});
