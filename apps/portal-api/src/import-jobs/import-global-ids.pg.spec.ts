// SPDX-License-Identifier: AGPL-3.0-or-later
//
// An import that is asked to keep the source's own ids (a geodatabase GlobalID) against real
// Postgres: the ids become the feature ids, a repeated replace keeps them and their attachments,
// an id that is missing or repeated fails with a message and writes nothing, and the same id may
// live in two layers.

import { ConflictException } from '@nestjs/common';
import { copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type ImportJob } from '@prisma/client';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { DataLayerAttachmentsService } from '../data-layer/attachments.service.js';
import { DataLayerFeaturesService } from '../data-layer/features.service.js';
import { DataLayerEngine } from '../engine/data-layer.js';
import { EngineService } from '../engine/engine.service.js';
import { TileCacheService } from '../engine/tile-cache.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { ItemBboxRefreshService } from '../items/item-bbox-refresh.service.js';
import type { DerivedLayerCacheRefreshService } from '../derived-layers/cache-refresh.service.js';
import type { SharingService } from '../items/sharing.service.js';
import type { AuthSyncService } from '../auth/auth-sync.service.js';
import { endRepeatForMentions, endRepeatForMentionsIn, endRepeatOnExposure, endRepeatOnPhoneRead } from '../data-layer/move-repeat-db.js';
import { ImportJobsWorker } from './import-jobs.worker.js';
import type { ImportJobsService } from './import-jobs.service.js';
import type { IngestStagingService } from '../ingest/ingest-staging.service.js';
import type { DataLayerTablesService } from '../data-layer/tables.service.js';
import { IngestService } from '../ingest/ingest.service.js';
import { ensureImportJobRow } from '../testing/ensure-import-job-row.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the replace race suite would silently skip.',
  );
}

jest.setTimeout(180_000);

const ORG = '22000000-0000-4000-8000-000000000001';
const USER = '22000000-0000-4000-8000-000000000002';
const ITEM = '22000000-0000-4000-8000-000000000003';
const LAYER = 'layer-copy';

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}


const LAYER_B = 'layer-two';
const G1 = '6f9619ff-8b86-d011-b42d-00c04fc964ff';
const G2 = '7a9619ff-8b86-d011-b42d-00c04fc964ff';
const G3 = '8b9619ff-8b86-d011-b42d-00c04fc964ff';
const braces = (g: string) => `{${g.toUpperCase()}}`;

d('an import that keeps the source ids', () => {
  let pool: Pool;
  let prismaClient: PrismaClient;
  let service: DataLayerFeaturesService;
  let engine: DataLayerEngine;
  const dbName = 'gg_import_global_ids';
  const dbUrl = databaseUrl(TEST_URL!, dbName);
  const previousDatabaseUrl = process.env.DATABASE_URL;
  const scope = (layer: string) => `data_layer:${ITEM}:${layer}`;
  const failures: string[] = [];

  const row = async (j: ImportJob): Promise<ImportJob> => {
    await ensureImportJobRow(pool, j);
    return j;
  };

  function job(
    mode: 'append' | 'replace',
    layer = LAYER,
    idColumn: string | null = 'GlobalID',
    guardEdits = false,
  ): ImportJob {
    return {
      id: '32000000-0000-4000-8000-000000000010',
      itemId: ITEM,
      layerId: layer,
      stagingId: 'staging',
      sourceFileName: 'parcels.gdb.zip',
      sourceLayerName: 'parcels',
      mode,
      idColumn,
      guardEdits,
      runId: null,
      cancelRequestedAt: null,
      copyCommittedAt: null,
      commitInfo: null,
      warning: null,
      createdBy: USER,
      orgId: ORG,
      status: 'running',
      totalFeatures: 1,
      processedFeatures: 0,
      insertedFeatures: 0,
      errorMessage: null,
      createdAt: new Date(),
      startedAt: new Date(),
      finishedAt: null,
      lastHeartbeatAt: new Date(),
    };
  }

  function worker(rows: Array<Record<string, unknown>>, real?: IngestService, whileCopying?: () => Promise<void>) {
    const ingest =
      real ??
      ({
        streamLayerFromPath: async (
          _file: string,
          _layer: string | undefined,
          onBatch: (
            batch: Array<{ geometry: unknown; properties: Record<string, unknown> }>,
            progress: { processed: number; total: number },
          ) => Promise<void>,
        ) => {
          await whileCopying?.();
          await onBatch(
            rows.map((properties, i) => ({ geometry: { type: 'Point', coordinates: [i + 1, 2] }, properties })),
            { processed: rows.length, total: rows.length },
          );
          return { fields: [], driver: 'OpenFileGDB', layerName: 'parcels', sourceSrs: 'EPSG:4326', total: rows.length };
        },
      } as unknown as IngestService);
    return new ImportJobsWorker(
      {
        isCancelled: async () => false,
        updateProgress: async () => undefined,
        markSucceeded: async () => undefined,
        markFailed: async (_id: string, message: string) => {
          failures.push(message);
        },
        markCancelled: async () => undefined,
        zeroInsertedForCancelled: async () => undefined,
        zeroInsertedForFailed: async () => undefined,
      } as unknown as ImportJobsService,
      ingest,
      {
        getStaging: async () => ({ filePath: '/tmp/parcels.gdb.zip', sizeBytes: 12 }),
      } as unknown as IngestStagingService,
      service,
      {
        stampFeatureCounts: async () => undefined,
        aggregateBbox: async () => null,
      } as unknown as DataLayerTablesService,
      prismaClient as unknown as PrismaService,
    );
  }

  /** A worker whose reader hands over the rows in several batches, as a big file does. */
  function batchedWorker(batches: Array<Array<Record<string, unknown>>>) {
    const ingest = {
      streamLayerFromPath: async (
        _file: string,
        _layer: string | undefined,
        onBatch: (
          batch: Array<{ geometry: unknown; properties: Record<string, unknown> }>,
          progress: { processed: number; total: number },
        ) => Promise<void>,
      ) => {
        let n = 0;
        for (const rows of batches) {
          n += rows.length;
          await onBatch(
            rows.map((properties) => ({ geometry: null, properties })),
            { processed: n, total: batches.flat().length },
          );
        }
        return { fields: [], driver: 'OpenFileGDB', layerName: 'x', sourceSrs: 'EPSG:4326', total: n };
      },
    } as unknown as IngestService;
    return worker([], ingest);
  }

  async function heads(layer = LAYER): Promise<Map<string, string>> {
    const r = await pool.query<{ entity: string; kind: string }>(
      `SELECT DISTINCT ON (entity) entity::text AS entity, kind
       FROM observation WHERE scope = $1
       ORDER BY entity, valid_from DESC, tx_time DESC, id DESC`,
      [scope(layer)],
    );
    return new Map(r.rows.map((row) => [row.entity, row.kind]));
  }
  const live = async (layer = LAYER) =>
    [...(await heads(layer))].filter(([, kind]) => kind !== 'delete').map(([id]) => id).sort();

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    applyTestMigrations(dbUrl, join(__dirname, '../../prisma/migrations'));
    process.env.DATABASE_URL = dbUrl;
    pool = new Pool({ connectionString: dbUrl, max: 4 });
    prismaClient = new PrismaClient({ adapter: new PrismaPg({ connectionString: dbUrl, max: 4 }) });
    await prismaClient.$queryRaw`SELECT 1`;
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
    await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, 'ids-org', 'Ids Org')`, [ORG]);
    await pool.query(
      `INSERT INTO "user" (id, org_id, username, email, full_name, org_role)
       VALUES ($1, $2, 'ids-user', 'ids@example.test', 'Ids User', 'admin')`,
      [USER, ORG],
    );
    await pool.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at)
       VALUES ($1, $2, $3, 'data-layer', 'Ids layer', $4::jsonb, now())`,
      [
        ITEM,
        ORG,
        USER,
        JSON.stringify({
          version: 3,
          layers: [
            { id: LAYER, syncVersion: 0, fields: [] },
            { id: LAYER_B, syncVersion: 0, fields: [] },
            { id: 'layer-g1', syncVersion: 0, fields: [] },
            { id: 'layer-g2', syncVersion: 0, fields: [] },
            { id: 'layer-g3', syncVersion: 0, fields: [] },
            { id: 'layer-g4', syncVersion: 0, fields: [] },
            { id: 'layer-g5', syncVersion: 0, fields: [] },
            { id: 'layer-g10', syncVersion: 0, fields: [] },
            { id: 'layer-g7', syncVersion: 0, fields: [] },
            { id: 'layer-g8', syncVersion: 0, fields: [] },
            { id: 'layer-g9', syncVersion: 0, fields: [] },
            ...['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'm10', 'm11', 'm12'].map((n) => ({ id: `layer-${n}`, syncVersion: 0, fields: [] })),
            { id: 'm-parent', syncVersion: 0, fields: [], geometryType: 'point', childLayerIds: ['m-child'] },
            { id: 'm-child', syncVersion: 0, fields: [], geometryType: null, parentLayerId: 'm-parent', parentFkColumn: 'PARCEL_ID', recordName: 'Visit' },
            { id: 'parent-l', syncVersion: 0, fields: [], geometryType: 'point', childLayerIds: ['child-l'] },
            {
              id: 'child-l',
              syncVersion: 0,
              fields: [],
              geometryType: null,
              parentLayerId: 'parent-l',
              parentFkColumn: 'PARCEL_ID',
              recordName: 'Inspection',
            },
          ],
        }),
      ],
    );
  });

  afterAll(async () => {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    await prismaClient?.$disconnect();
    await pool?.end();
  });

  beforeEach(() => {
    failures.length = 0;
  });

  it('makes the source ids the feature ids, from the braces and capitals a geodatabase gives', async () => {
    await worker([
      { NAME: 'a', GlobalID: braces(G1) },
      { NAME: 'b', GlobalID: braces(G2) },
    ]).runJob(await row(job('replace')));
    expect(failures).toEqual([]);
    expect(await live()).toEqual([G1, G2]);
  });

  it('keeps the same ids, and a feature that is in both files stays live, when the import is run again', async () => {
    await pool.query(
      `INSERT INTO feature_attachment (item_id, layer_id, feature_id, file_name, mime, size_bytes, storage_key, storage_url, created_by)
       VALUES ($1, $2, $3, 'photo.jpg', 'image/jpeg', 1, 'k1', '/k1', $4)`,
      [ITEM, LAYER, G1, USER],
    );
    // The second file keeps G1, drops G2 and adds G3.
    await worker([
      { NAME: 'a2', GlobalID: braces(G1) },
      { NAME: 'c', GlobalID: braces(G3) },
    ]).runJob(await row(job('replace')));
    expect(failures).toEqual([]);
    const after = await heads();
    expect(after.get(G1)).not.toBe('delete');
    expect(after.get(G3)).not.toBe('delete');
    // G2 left the file, so it is deleted, once, for clients that read changes.
    expect(after.get(G2)).toBe('delete');
    const delta = await engine.listDeltaSince({ itemId: ITEM, layerId: LAYER, since: 0 });
    expect(delta.filter((r) => r.entity === G1 && r.kind === 'delete')).toEqual([]);
    expect(delta.filter((r) => r.entity === G2 && r.kind === 'delete')).toHaveLength(1);
    // The attachment row is still there and still points at a live feature.
    const att = await pool.query(`SELECT 1 FROM feature_attachment WHERE item_id = $1 AND layer_id = $2 AND feature_id = $3`, [ITEM, LAYER, G1]);
    expect(att.rowCount).toBe(1);
  });

  it('refuses a row with no usable id, names the row, and writes nothing', async () => {
    const was = await live();
    await worker([
      { NAME: 'a', GlobalID: braces(G1) },
      { NAME: 'b', GlobalID: braces(G2) },
      { NAME: 'c', GlobalID: 'not-an-id' },
    ]).runJob(await row(job('replace')));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/^Row 3: the "GlobalID" column holds "not-an-id", which is not an id\./);
    expect(failures[0]).toContain('Nothing was imported.');
    expect(await live()).toEqual(was);

    failures.length = 0;
    await worker([{ NAME: 'a', GlobalID: '' }]).runJob(await row(job('replace')));
    expect(failures[0]).toMatch(/^Row 1: the "GlobalID" column is empty\./);
    expect(await live()).toEqual(was);
  });

  it('refuses a file that uses one id twice, names it, and writes nothing', async () => {
    const was = await live();
    await worker([
      { NAME: 'a', GlobalID: braces(G1) },
      { NAME: 'b', GlobalID: braces(G1).toLowerCase() },
    ]).runJob(await row(job('replace')));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain(`${braces(G1)}`);
    expect(failures[0]).toContain('more than one row');
    expect(await live()).toEqual(was);
  });

  it('skips an id the layer already holds when appending, and adds the new ones', async () => {
    await worker([
      { NAME: 'again', GlobalID: braces(G1) },
      { NAME: 'new', GlobalID: braces(G2) },
    ]).runJob(await row(job('append')));
    expect(failures).toEqual([]);
    // G1 was live and is not written twice; G2 had been deleted and comes back.
    const creates = await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM observation WHERE scope = $1 AND entity = $2 AND kind = 'create'`,
      [scope(LAYER), G1],
    );
    expect(Number(creates.rows[0]!.n)).toBeLessThanOrEqual(2);
    expect((await heads()).get(G2)).not.toBe('delete');
  });

  it('lets another layer hold the same ids', async () => {
    await worker([
      { NAME: 'a', GlobalID: braces(G1) },
      { NAME: 'b', GlobalID: braces(G3) },
    ]).runJob(await row(job('replace', LAYER_B)));
    expect(failures).toEqual([]);
    expect(await live(LAYER_B)).toEqual([G1, G3]);
    expect((await heads(LAYER)).get(G1)).not.toBe('delete');
  });

  it('keeps ids as before when no column is named', async () => {
    await worker([{ NAME: 'a', GlobalID: braces(G1) }]).runJob(await row(job('replace', LAYER, null)));
    expect(failures).toEqual([]);
    const ids = await live();
    expect(ids).toHaveLength(1);
    expect(ids[0]).not.toBe(G1);
  });

  it('reads the ids out of a real file geodatabase', async () => {
    // A zipped file geodatabase made by GDAL with a GlobalID column of braces and capitals, which is
    // how GDAL hands over a GlobalID. Not made by ArcGIS Pro: the Pro side is still to be checked.
    // The importer only reads files under the temp or staging folder, as a staged upload is.
    const file = join(tmpdir(), `gg-global-ids-${process.pid}.gdb.zip`);
    copyFileSync(join(__dirname, '../ingest/fixtures/globalid.gdb.zip'), file);
    const real = new IngestService();
    const staged = new ImportJobsWorker(
      {
        isCancelled: async () => false,
        updateProgress: async () => undefined,
        markSucceeded: async () => undefined,
        markFailed: async (_id: string, m: string) => {
          failures.push(m);
        },
        markCancelled: async () => undefined,
        zeroInsertedForCancelled: async () => undefined,
        zeroInsertedForFailed: async () => undefined,
      } as unknown as ImportJobsService,
      real,
      { getStaging: async () => ({ filePath: file, sizeBytes: 1 }) } as unknown as IngestStagingService,
      service,
      { stampFeatureCounts: async () => undefined, aggregateBbox: async () => null } as unknown as DataLayerTablesService,
      prismaClient as unknown as PrismaService,
    );
    failures.length = 0;
    try {
      await staged.runJob(await row(job('replace', LAYER_B)));
    } finally {
      rmSync(file, { force: true });
    }
    expect(failures).toEqual([]);
    expect(await live(LAYER_B)).toEqual([G1, G2]);
  });

  describe('a replace that must not overwrite edits', () => {
    const GL = 'layer-g1';
    const syncOf = async (layer: string) => {
      const r = await pool.query<{ v: number | null }>(
        `SELECT (l->>'syncVersion')::int AS v FROM item, jsonb_array_elements(data_json->'layers') l WHERE id = $1 AND l->>'id' = $2`,
        [ITEM, layer],
      );
      return r.rows[0]?.v ?? null;
    };

    it('allows a first copy into an empty layer, and a repeat while nobody has edited it', async () => {
      await worker([{ GlobalID: braces(G1) }, { GlobalID: braces(G2) }]).runJob(await row(job('replace', GL, 'GlobalID', true)));
      expect(failures).toEqual([]);
      await worker([{ GlobalID: braces(G2) }, { GlobalID: braces(G3) }]).runJob(await row(job('replace', GL, 'GlobalID', true)));
      expect(failures).toEqual([]);
      expect(await live(GL)).toEqual([G2, G3]);
    });

    it('refuses once someone has edited the layer, says how many edits and by whom, and changes nothing', async () => {
      await worker([{ GlobalID: braces(G1) }]).runJob(await row(job('append', GL, 'GlobalID')));
      expect(failures).toEqual([]);
      const before = await live(GL);
      const versionBefore = await syncOf(GL);
      await worker([{ GlobalID: braces(G3) }]).runJob(await row(job('replace', GL, 'GlobalID', true)));
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatch(/edited since it was last copied: 1 change by ids-user/);
      expect(failures[0]).toContain('nothing was replaced');
      expect(await live(GL)).toEqual(before);
      expect(await syncOf(GL)).toBe(versionBefore);
    });

    it('lets the same replace through when the guard is not asked for', async () => {
      await worker([{ GlobalID: braces(G3) }]).runJob(await row(job('replace', GL, 'GlobalID', false)));
      expect(failures).toEqual([]);
      expect(await live(GL)).toEqual([G3]);
    });

    it('refuses a layer that holds features no copy made', async () => {
      await worker([{ GlobalID: braces(G1) }]).runJob(await row(job('replace', 'layer-g2', 'GlobalID', false)));
      await pool.query(
        `UPDATE item SET data_json = jsonb_set(data_json, '{layers}', (
           SELECT jsonb_agg(CASE WHEN l->>'id' = 'layer-g2' THEN l - 'source' - 'copyPoint' ELSE l END) FROM jsonb_array_elements(data_json->'layers') l)) WHERE id = $1`,
        [ITEM],
      );
      failures.length = 0;
      await worker([{ GlobalID: braces(G2) }]).runJob(await row(job('replace', 'layer-g2', 'GlobalID', true)));
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatch(/already holds 1 feature and was not made by an earlier copy/);
      expect(await live('layer-g2')).toEqual([G1]);
    });

    const layerJson = async (layer: string) => {
      const r = await pool.query<{ l: Record<string, any> }>(
        `SELECT l FROM item, jsonb_array_elements(data_json->'layers') l WHERE id = $1 AND l->>'id' = $2`,
        [ITEM, layer],
      );
      return r.rows[0]!.l;
    };
    const setLayer = async (layer: string, patch: string) => {
      await pool.query(
        `UPDATE item SET data_json = jsonb_set(data_json, '{layers}', (
           SELECT jsonb_agg(CASE WHEN l->>'id' = $2 THEN ${patch} ELSE l END) FROM jsonb_array_elements(data_json->'layers') l)) WHERE id = $1`,
        [ITEM, layer],
      );
    };
    const addAttachment = (layer: string, feature: string, key: string, copyJobId: string | null) =>
      pool.query(
        `INSERT INTO feature_attachment (item_id, layer_id, feature_id, file_name, mime, size_bytes, storage_key, storage_url, created_by, copy_job_id)
         VALUES ($1, $2, $3, 'photo.jpg', 'image/jpeg', 1, $4, '/' || $4, $5, $6)`,
        [ITEM, layer, feature, key, USER, copyJobId],
      );

    // The attachments service counts a person's change on the layer. It is the real service on the real database,
    // with the parts that only touch storage left out.
    const attachmentsService = () =>
      new DataLayerAttachmentsService(prismaClient as never, {} as never, {} as never) as unknown as {
        attachmentEditCount(itemId: string, layerId: string): PromiseLike<unknown>;
      };
    const COPY_JOB = '32000000-0000-4000-8000-000000000010';

    it('records the copy point in the commit itself, with the job and the layer\'s attachment edits', async () => {
      await worker([{ GlobalID: braces(G1) }]).runJob(await row(job('replace', 'layer-g4', 'GlobalID', true)));
      expect(failures).toEqual([]);
      const l = await layerJson('layer-g4');
      expect(l.copyPoint.syncVersion).toBe(l.syncVersion);
      expect(l.copyPoint.attachmentEdits).toBe(0);
      expect(l.copyPoint.copyJobId).toBe(COPY_JOB);
      expect(typeof l.copyPoint.copiedAt).toBe('string');
    });

    it('treats an attachment a person adds after the copy as an edit', async () => {
      await addAttachment('layer-g4', G1, 'k-person', null);
      await attachmentsService().attachmentEditCount(ITEM, 'layer-g4');
      expect((await layerJson('layer-g4')).attachmentEdits).toBe(1);
      await worker([{ GlobalID: braces(G2) }]).runJob(await row(job('replace', 'layer-g4', 'GlobalID', true)));
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatch(/Attachments were added or removed once on the portal copy/);
      expect(await live('layer-g4')).toEqual([G1]);
    });

    it('treats a person removing a file the copy uploaded as an edit (the copy would upload it again)', async () => {
      failures.length = 0;
      await pool.query(`DELETE FROM feature_attachment WHERE item_id = $1 AND layer_id = 'layer-g7'`, [ITEM]);
      await worker([{ GlobalID: braces(G1) }]).runJob(await row(job('replace', 'layer-g7', 'GlobalID', true)));
      expect(failures).toEqual([]);
      // The copy's own file, uploaded after the copy point and tagged: not an edit.
      await addAttachment('layer-g7', G1, 'k-move-a', COPY_JOB);
      await worker([{ GlobalID: braces(G1) }]).runJob(await row(job('replace', 'layer-g7', 'GlobalID', true)));
      expect(failures).toEqual([]);
      // A person removes it: the row is gone, so only the counter can tell.
      await pool.query(`DELETE FROM feature_attachment WHERE storage_key = 'k-move-a'`);
      await attachmentsService().attachmentEditCount(ITEM, 'layer-g7');
      await worker([{ GlobalID: braces(G2) }]).runJob(await row(job('replace', 'layer-g7', 'GlobalID', true)));
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatch(/Attachments were added or removed once/);
    });

    it('does not count the attachments a copy job uploaded itself, and a later replace goes through', async () => {
      failures.length = 0;
      await pool.query(`DELETE FROM feature_attachment WHERE item_id = $1 AND layer_id = 'layer-g8'`, [ITEM]);
      await worker([{ GlobalID: braces(G1) }]).runJob(await row(job('replace', 'layer-g8', 'GlobalID', true)));
      expect(failures).toEqual([]);
      await addAttachment('layer-g8', G1, 'k-move', COPY_JOB);
      await worker([{ GlobalID: braces(G1) }, { GlobalID: braces(G2) }]).runJob(await row(job('replace', 'layer-g8', 'GlobalID', true)));
      expect(failures).toEqual([]);
      expect(await live('layer-g8')).toEqual([G1, G2]);
    });

    it('does not let a person edit the attachments while the copy runs and slip past the guard', async () => {
      failures.length = 0;
      await worker([{ GlobalID: braces(G1) }]).runJob(await row(job('replace', 'layer-g9', 'GlobalID', true)));
      expect(failures).toEqual([]);
      await worker([{ GlobalID: braces(G2) }], undefined, async () => {
        await attachmentsService().attachmentEditCount(ITEM, 'layer-g9');
      }).runJob(await row(job('replace', 'layer-g9', 'GlobalID', true)));
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatch(/edited while the copy was running/);
      expect(await live('layer-g9')).toEqual([G1]);
    });

    it('cannot tell about attachments on a layer copied before they were counted', async () => {
      failures.length = 0;
      await worker([{ GlobalID: braces(G1) }]).runJob(await row(job('replace', 'layer-g10', 'GlobalID', false)));
      await addAttachment('layer-g10', G1, 'k-old', null);
      await setLayer('layer-g10', `jsonb_set(l, '{copyPoint}', (l->'copyPoint') - 'attachmentEdits')`);
      await worker([{ GlobalID: braces(G2) }]).runJob(await row(job('replace', 'layer-g10', 'GlobalID', true)));
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatch(/copied before the portal counted attachment changes, and it holds 1 attachment/);
    });

    it('says plainly that it cannot tell when a layer was copied before copy points existed', async () => {
      await worker([{ GlobalID: braces(G1) }]).runJob(await row(job('replace', 'layer-g5', 'GlobalID', false)));
      await setLayer('layer-g5', `l - 'copyPoint'`);
      failures.length = 0;
      await worker([{ GlobalID: braces(G2) }]).runJob(await row(job('replace', 'layer-g5', 'GlobalID', true)));
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatch(/cannot tell whether anyone has edited it since/);
      expect(await live('layer-g5')).toEqual([G1]);
    });

    it('still honours the older copy point kept on the source block', async () => {
      const v = (await layerJson('layer-g5')).syncVersion;
      await setLayer(
        'layer-g5',
        `jsonb_set(jsonb_set(l, '{source,copySyncVersion}', to_jsonb(${v}::int)), '{source,copiedAt}', to_jsonb(now()::text))`,
      );
      failures.length = 0;
      await worker([{ GlobalID: braces(G2) }]).runJob(await row(job('replace', 'layer-g5', 'GlobalID', true)));
      expect(failures).toEqual([]);
      expect(await live('layer-g5')).toEqual([G2]);
    });

    it('rolls the whole copy back when an edit lands while the copy is running', async () => {
      const L = 'layer-g3';
      await worker([{ GlobalID: braces(G1) }]).runJob(await row(job('replace', L, 'GlobalID', true)));
      expect(failures).toEqual([]);
      const before = await live(L);
      const edit = async () => {
        await pool.query(
          `UPDATE item SET data_json = jsonb_set(data_json, '{layers}', (
             SELECT jsonb_agg(CASE WHEN l->>'id' = $2 THEN jsonb_set(l, '{syncVersion}', to_jsonb((l->>'syncVersion')::int + 1)) ELSE l END)
             FROM jsonb_array_elements(data_json->'layers') l)) WHERE id = $1`,
          [ITEM, L],
        );
      };
      await worker([{ GlobalID: braces(G2) }], undefined, edit).runJob(await row(job('replace', L, 'GlobalID', true)));
      expect(failures).toHaveLength(1);
      expect(failures[0]).toContain('edited while the copy was running');
      expect(await live(L)).toEqual(before);
    });
  });


  describe('a repeat copy of a move\'s own layer', () => {
    const MOVE = { state: 'copying', runId: 'run-1', history: [] };
    const patchLayer = async (layer: string, patch: Record<string, unknown>): Promise<void> => {
      await pool.query(
        `UPDATE item SET data_json = jsonb_set(data_json, '{layers}', (
           SELECT jsonb_agg(CASE WHEN l->>'id' = $2 THEN l || $3::jsonb ELSE l END) FROM jsonb_array_elements(data_json->'layers') l)) WHERE id = $1`,
        [ITEM, layer, JSON.stringify(patch)],
      );
    };
    const firstThenMove = async (layer: string, repeat: unknown) => {
      await worker([{ GlobalID: braces(G1) }]).runJob(await row(job('replace', layer, 'GlobalID', true)));
      expect(failures).toEqual([]);
      await patchLayer(layer, { moveState: MOVE, ...(repeat === undefined ? {} : { moveRepeat: repeat }) });
    };
    const repeatCopy = async (layer: string, whileCopying?: () => Promise<void>) =>
      worker([{ GlobalID: braces(G2) }], undefined, whileCopying).runJob(await row(job('replace', layer, 'GlobalID', true)));

    it('goes through while the flag is on, the layer is private and nothing related was edited', async () => {
      await firstThenMove('layer-m1', { allowed: true });
      await repeatCopy('layer-m1');
      expect(failures).toEqual([]);
      expect(await live('layer-m1')).toEqual([G2]);
    });

    it('is refused when the layer has no flag, or the flag is off, with the reason, and nothing changes', async () => {
      await firstThenMove('layer-m2', undefined);
      await repeatCopy('layer-m2');
      expect(failures[0]).toContain('not made by this move');
      failures.length = 0;
      await patchLayer('layer-m2', { moveRepeat: { allowed: false, reason: 'A phone has read this layer, so no.' } });
      await repeatCopy('layer-m2');
      expect(failures[0]).toContain('A phone has read this layer, so no.');
      expect(await live('layer-m2')).toEqual([G1]);
    });

    it('is refused when the layer is shared or used by another item, and goes through again once it is private', async () => {
      await firstThenMove('layer-m3', { allowed: true });
      await pool.query(`UPDATE item SET access = 'org' WHERE id = $1`, [ITEM]);
      await repeatCopy('layer-m3');
      expect(failures[0]).toContain('is shared, or a map, app or collection uses it');
      failures.length = 0;
      await pool.query(`UPDATE item SET access = 'private' WHERE id = $1`, [ITEM]);
      const MAP = '20000000-0000-4000-8000-0000000000aa';
      await pool.query(
        `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at) VALUES ($1, $2, $3, 'map', 'A map', $4::jsonb, now())`,
        [MAP, ORG, USER, JSON.stringify({ layers: [{ itemId: ITEM }] })],
      );
      try {
        await repeatCopy('layer-m3');
        expect(failures[0]).toContain('is shared, or a map, app or collection uses it');
        expect(await live('layer-m3')).toEqual([G1]);
      } finally {
        await pool.query(`DELETE FROM item WHERE id = $1`, [MAP]);
      }
      failures.length = 0;
      await repeatCopy('layer-m3');
      expect(failures).toEqual([]);
      expect(await live('layer-m3')).toEqual([G2]);
    });

    it('rolls the copy back when a phone reads the layer while it runs (the flag is read again under the lock)', async () => {
      await firstThenMove('layer-m4', { allowed: true });
      await repeatCopy('layer-m4', () => patchLayer('layer-m4', { moveRepeat: { allowed: false, reason: 'A phone has read this layer.' } }));
      expect(failures[0]).toContain('A phone has read this layer.');
      expect(failures[0]).toContain('Nothing was replaced');
      expect(await live('layer-m4')).toEqual([G1]);
    });

    it('rolls the copy back when the layer is shared while it runs', async () => {
      await firstThenMove('layer-m5', { allowed: true });
      try {
        await repeatCopy('layer-m5', async () => { await pool.query(`UPDATE item SET access = 'public' WHERE id = $1`, [ITEM]); });
        expect(failures[0]).toContain('is shared, or a map, app or collection uses it');
        expect(await live('layer-m5')).toEqual([G1]);
      } finally {
        await pool.query(`UPDATE item SET access = 'private' WHERE id = $1`, [ITEM]);
      }
    });

    it('is refused when a related layer was edited since its own copy, and passes when it equals its copy point', async () => {
      await firstThenMove('m-parent', { allowed: true });
      await patchLayer('m-child', { syncVersion: 4, copyPoint: { syncVersion: 4, attachmentEdits: 0, copiedAt: 'x' } });
      await repeatCopy('m-parent');
      expect(failures).toEqual([]);
      expect(await live('m-parent')).toEqual([G2]);
      await patchLayer('m-child', { syncVersion: 5 }); // a person added a visit in the field
      await worker([{ GlobalID: braces(G3) }]).runJob(await row(job('replace', 'm-parent', 'GlobalID', true)));
      expect(failures[0]).toContain('edited records related to this layer');
      expect(await live('m-parent')).toEqual([G2]);
    });

    it('rolls the copy back when a related layer is edited while it runs', async () => {
      failures.length = 0;
      await patchLayer('m-child', { syncVersion: 6, copyPoint: { syncVersion: 6, attachmentEdits: 0, copiedAt: 'x' } });
      await worker([{ GlobalID: braces(G3) }], undefined, () => patchLayer('m-child', { syncVersion: 7 })).runJob(await row(job('replace', 'm-parent', 'GlobalID', true)));
      expect(failures[0]).toContain('edited records related to this layer');
      expect(await live('m-parent')).toEqual([G2]);
    });

    it('ends the flag for good when the item is shared, so undoing the share does not allow a repeat again', async () => {
      await firstThenMove('layer-m8', { allowed: true });
      await endRepeatOnExposure(prismaClient as never, ITEM);
      await pool.query(`UPDATE item SET access = 'org' WHERE id = $1`, [ITEM]);
      await pool.query(`UPDATE item SET access = 'private' WHERE id = $1`, [ITEM]);
      await repeatCopy('layer-m8');
      expect(failures[0]).toContain('was shared, or a map, app or collection began to use it');
      expect(await live('layer-m8')).toEqual([G1]);
    });

    it('ends the flag for good when another item begins to name the layer, even if the mention is removed again', async () => {
      await firstThenMove('layer-m9', { allowed: true });
      const MAP = '20000000-0000-4000-8000-0000000000ab';
      await endRepeatForMentions(prismaClient as never, ORG, MAP, { layers: [{ itemId: ITEM }] });
      await repeatCopy('layer-m9');
      expect(failures[0]).toContain('was shared, or a map, app or collection began to use it');
      expect(await live('layer-m9')).toEqual([G1]);
      failures.length = 0;
      // data that names nothing else leaves a flag alone
      await firstThenMove('layer-m10', { allowed: true });
      await endRepeatForMentions(prismaClient as never, ORG, MAP, { layers: [{ itemId: '30000000-0000-4000-8000-000000000001' }] });
      await repeatCopy('layer-m10');
      expect(failures).toEqual([]);
    });

    it('ends the flag for good when an imported item names the layer, inside the importer\'s own transaction', async () => {
      await firstThenMove('layer-m12', { allowed: true });
      const MAP = '20000000-0000-4000-8000-0000000000ac';
      await prismaClient.$transaction(async (tx) => {
        await endRepeatForMentionsIn(tx, ORG, MAP, { layers: [{ itemId: ITEM }] });
      });
      await repeatCopy('layer-m12');
      expect(failures[0]).toContain('was shared, or a map, app or collection began to use it');
      expect(await live('layer-m12')).toEqual([G1]);
    });

    it('answers a clear try-again conflict, not a failure, when the layer is held and its flag cannot be ended', async () => {
      await firstThenMove('layer-m11', { allowed: true });
      const held = {
        $queryRaw: (...a: unknown[]) => (prismaClient as unknown as { $queryRaw: (...x: unknown[]) => unknown }).$queryRaw(...a),
        $transaction: async () => { throw new Error('Unable to start a transaction in the given time.'); },
      };
      await expect(endRepeatOnExposure(held as never, ITEM)).rejects.toThrow(/Try again in a moment/);
      await expect(endRepeatForMentions(held as never, ORG, null, { layers: [{ itemId: ITEM }] })).rejects.toBeInstanceOf(ConflictException);
    });

    it('a reader who cannot update the item cannot end the flag, but the replace is refused while the layer is public', async () => {
      await patchLayer('layer-m10', { moveRepeat: { allowed: true } });
      const before = await live('layer-m10');
      // What a reader from another organization, or an anonymous one, gets: the read sees the row, the lock does not.
      const reader = {
        $queryRaw: (...a: unknown[]) => (prismaClient as unknown as { $queryRaw: (...x: unknown[]) => unknown }).$queryRaw(...a),
        $transaction: (fn: (tx: unknown) => unknown) => fn({ $queryRaw: async () => [] }),
      };
      await endRepeatOnPhoneRead(reader as never, ITEM, 'layer-m10');
      const flag = await pool.query<{ on: boolean }>(
        `SELECT jsonb_path_exists(data_json, '$.layers[*] ? (@.id == "layer-m10" && @.moveRepeat.allowed == true)') AS on FROM item WHERE id = $1`,
        [ITEM],
      );
      expect(flag.rows[0]!.on).toBe(true);
      await pool.query(`UPDATE item SET access = 'public' WHERE id = $1`, [ITEM]);
      try {
        failures.length = 0;
        await repeatCopy('layer-m10');
        expect(failures[0]).toContain('is shared, or a map, app or collection uses it');
        expect(await live('layer-m10')).toEqual(before);
      } finally {
        await pool.query(`UPDATE item SET access = 'private' WHERE id = $1`, [ITEM]);
      }
    });

    it('does not touch a layer that was never moved: the older rules alone apply', async () => {
      await worker([{ GlobalID: braces(G1) }]).runJob(await row(job('replace', 'layer-m6', 'GlobalID', true)));
      await pool.query(`UPDATE item SET access = 'org' WHERE id = $1`, [ITEM]);
      try {
        await worker([{ GlobalID: braces(G2) }]).runJob(await row(job('replace', 'layer-m6', 'GlobalID', true)));
        expect(failures).toEqual([]);
        expect(await live('layer-m6')).toEqual([G2]);
      } finally {
        await pool.query(`UPDATE item SET access = 'private' WHERE id = $1`, [ITEM]);
      }
    });
  });

  describe('related records in an import', () => {
    const P1 = G1;
    const P2 = G2;
    it('turns braces and capitals in the parent key into the stored form, and keeps the child with its parent', async () => {
      await worker([{ GlobalID: braces(P1) }, { GlobalID: braces(P2) }]).runJob(await row(job('replace', 'parent-l', 'GlobalID')));
      expect(failures).toEqual([]);
      await worker([{ ID: braces(G3), PARCEL_ID: braces(P1) }]).runJob(await row(job('replace', 'child-l', 'ID')));
      expect(failures).toEqual([]);
      const r = await pool.query<{ key: string }>(
        `SELECT attrs->>'PARCEL_ID' AS key FROM observation WHERE scope = $1 AND kind = 'create'`,
        [scope('child-l')],
      );
      expect(r.rows.map((x) => x.key)).toEqual([P1]);
    });

    it('names the row in the file, not the row in the batch, when a child has no parent', async () => {
      await worker([{ ID: braces(G3), PARCEL_ID: braces(P1) }]).runJob(await row(job('replace', 'child-l', 'ID')));
      failures.length = 0;
      const missing = '9c9619ff-8b86-d011-b42d-00c04fc964ff';
      await batchedWorker([
        [
          { ID: braces(G1), PARCEL_ID: braces(P1) },
          { ID: braces(G2), PARCEL_ID: braces(P2) },
        ],
        [
          { ID: braces(G3), PARCEL_ID: braces(P1) },
          { ID: braces('a19619ff-8b86-d011-b42d-00c04fc964ff'), PARCEL_ID: braces(missing) },
        ],
      ]).runJob(await row(job('replace', 'child-l', 'ID')));
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatch(/^Row 4: /);
      expect(failures[0]).toContain('does not exist');
    });
  });

  it('keeps one attachment for an id that left the file and came back', async () => {
    const L = LAYER_B;
    await worker([{ GlobalID: braces(G1) }, { GlobalID: braces(G2) }]).runJob(await row(job('replace', L)));
    await pool.query(
      `INSERT INTO feature_attachment (item_id, layer_id, feature_id, file_name, mime, size_bytes, storage_key, storage_url, created_by)
       VALUES ($1, $2, $3, 'photo.jpg', 'image/jpeg', 1, 'kb', '/kb', $4)`,
      [ITEM, L, G2, USER],
    );
    await worker([{ GlobalID: braces(G1) }]).runJob(await row(job('replace', L)));
    expect((await heads(L)).get(G2)).toBe('delete');
    await worker([{ GlobalID: braces(G1) }, { GlobalID: braces(G2) }]).runJob(await row(job('replace', L)));
    expect(failures).toEqual([]);
    expect((await heads(L)).get(G2)).not.toBe('delete');
    const att = await pool.query(
      `SELECT count(*)::int AS n FROM feature_attachment WHERE item_id = $1 AND layer_id = $2 AND feature_id = $3`,
      [ITEM, L, G2],
    );
    expect(att.rows[0].n).toBe(1);
  });

  it('names the column that was asked for and lists the ones in the file when it is missing', async () => {
    await worker([{ NAME: 'a', PARCEL: 'x' }]).runJob(await row(job('replace', LAYER, 'GlobalID')));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('no column named "GlobalID"');
    expect(failures[0]).toContain('NAME, PARCEL');
  });
});
