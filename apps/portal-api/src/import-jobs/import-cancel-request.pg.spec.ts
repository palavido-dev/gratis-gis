// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Cancelling a running import is a request. The worker sets "cancelled" only once it has really stopped, and
// looks at the request under the job row lock in the copy's own transaction, so a cancel never claims to have
// stopped a replace that committed.

import { join } from 'node:path';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type ImportJob } from '@prisma/client';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { DataLayerFeaturesService } from '../data-layer/features.service.js';
import { DataLayerEngine } from '../engine/data-layer.js';
import { EngineService } from '../engine/engine.service.js';
import { TileCacheService } from '../engine/tile-cache.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { ItemBboxRefreshService } from '../items/item-bbox-refresh.service.js';
import type { DerivedLayerCacheRefreshService } from '../derived-layers/cache-refresh.service.js';
import type { SharingService } from '../items/sharing.service.js';
import type { AuthSyncService } from '../auth/auth-sync.service.js';
import { ImportJobsWorker } from './import-jobs.worker.js';
import { ImportJobsService } from './import-jobs.service.js';
import type { IngestService } from '../ingest/ingest.service.js';
import type { IngestStagingService } from '../ingest/ingest-staging.service.js';
import type { DataLayerTablesService } from '../data-layer/tables.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

jest.setTimeout(180_000);

const ORG = '23000000-0000-4000-8000-000000000001';
const USER = '23000000-0000-4000-8000-000000000002';
const ITEM = '23000000-0000-4000-8000-000000000003';
const LAYER = 'layer-copy';
const RUN = '23000000-0000-4000-8000-0000000000b1';
const STAGING = '23000000-0000-4000-8000-0000000000a1';

d('cancelling a running import', () => {
  const dbName = 'gg_import_cancel_request';
  const url = new URL(TEST_URL ?? 'postgresql://x@localhost/x');
  url.pathname = `/${dbName}`;
  const dbUrl = url.toString();
  const previousDatabaseUrl = process.env.DATABASE_URL;
  const scope = `data_layer:${ITEM}:${LAYER}`;
  const user = { id: USER, orgId: ORG, orgRole: 'admin', username: 'u' } as unknown as AuthUser;
  let pool: Pool;
  let prisma: PrismaClient;
  let jobs: ImportJobsService;
  let features: DataLayerFeaturesService;

  const point = (x: number) => ({ type: 'Point', coordinates: [x, 2] });

  function worker(name: string, afterRows?: () => Promise<void>) {
    const ingest = {
      streamLayerFromPath: async (
        _f: string,
        _l: string | undefined,
        onBatch: (b: Array<{ geometry: unknown; properties: Record<string, unknown> }>, p: { processed: number; total: number }) => Promise<void>,
      ) => {
        await onBatch([{ geometry: point(1), properties: { name } }], { processed: 1, total: 1 });
        if (afterRows) await afterRows();
        return { fields: [], driver: 'GeoJSON', layerName: 'notes', sourceSrs: 'EPSG:4326', total: 1 };
      },
    };
    return new ImportJobsWorker(
      jobs,
      ingest as unknown as IngestService,
      { getStaging: async () => ({ filePath: '/tmp/n.geojson', sizeBytes: 12 }) } as unknown as IngestStagingService,
      features,
      { stampFeatureCounts: async () => undefined, aggregateBbox: async () => null } as unknown as DataLayerTablesService,
      prisma as unknown as PrismaService,
    );
  }

  async function newJob(over: Record<string, unknown> = {}): Promise<ImportJob> {
    return prisma.importJob.create({
      data: {
        itemId: ITEM, layerId: LAYER, stagingId: STAGING, sourceFileName: 'n.geojson', sourceLayerName: 'notes',
        mode: 'replace', createdBy: USER, orgId: ORG, status: 'running', startedAt: new Date(), lastHeartbeatAt: new Date(),
        ...over,
      },
    });
  }

  const live = async () => {
    const r = await pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM (SELECT DISTINCT ON (entity) entity, kind FROM observation WHERE scope = $1
        ORDER BY entity, valid_from DESC, tx_time DESC, id DESC) h WHERE kind <> 'delete'`,
      [scope],
    );
    return Number(r.rows[0]!.n);
  };
  const status = async (id: string) => (await prisma.importJob.findFirstOrThrow({ where: { id } })).status;
  const waitFor = async (cond: () => Promise<boolean>) => {
    for (let i = 0; i < 100; i++) {
      if (await cond()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('timed out');
  };
  const blocked = async (like: string) =>
    Number(
      (
        await pool.query(
          `SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database() AND query LIKE $1`,
          [like],
        )
      ).rows[0].n,
    );

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    applyTestMigrations(dbUrl, join(__dirname, '../../prisma/migrations'));
    process.env.DATABASE_URL = dbUrl;
    pool = new Pool({ connectionString: dbUrl, max: 6 });
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: dbUrl, max: 6 }) });
    const p = prisma as unknown as PrismaService;
    jobs = new ImportJobsService(p);
    features = new DataLayerFeaturesService(
      p,
      { notifySourceWrite: async () => undefined } as unknown as DerivedLayerCacheRefreshService,
      new DataLayerEngine(new EngineService(p), p, new TileCacheService()),
      { noteFeatureWrite: () => undefined } as unknown as ItemBboxRefreshService,
      { visibleWhere: () => ({}) } as unknown as SharingService,
      { principalForUserId: async () => null } as unknown as AuthSyncService,
    );
    await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, 'c-org', 'C Org')`, [ORG]);
    await pool.query(
      `INSERT INTO "user" (id, org_id, username, email, full_name, org_role) VALUES ($1, $2, 'u', 'c@example.test', 'C', 'admin')`,
      [USER, ORG],
    );
    await pool.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at) VALUES ($1, $2, $3, 'data-layer', 'T', $4::jsonb, now())`,
      [ITEM, ORG, USER, JSON.stringify({ version: 3, layers: [{ id: LAYER, syncVersion: 0, fields: [] }] })],
    );
  });

  afterAll(async () => {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    await prisma?.$disconnect();
    await pool?.end();
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM import_job');
  });

  it('a cancel of a running job is only a request; the job says cancelled once the worker has stopped and rolled back', async () => {
    const first = await newJob();
    await worker('old').runJob(first);
    expect(await status(first.id)).toBe('succeeded');
    expect(await live()).toBe(1);

    const j = await newJob();
    const asked = await jobs.cancel(user, j.id);
    expect(asked.status).toBe('running');
    expect(jobs.toWire(asked).cancelRequested).toBe(true);
    await worker('new').runJob(j);
    expect(await status(j.id)).toBe('cancelled');
    expect(await live()).toBe(1); // the earlier copy is untouched
    expect((await prisma.importJob.findFirstOrThrow({ where: { id: j.id } })).insertedFeatures).toBe(0);
  });

  it('a cancel that comes after the last batch but before the commit gate stops the copy and rolls it back', async () => {
    const j = await newJob();
    await worker('late', async () => {
      await jobs.cancel(user, j.id);
    }).runJob(j);
    expect(await status(j.id)).toBe('cancelled');
    expect(await live()).toBe(1);
  });

  it.each([
    ['cancel wins the row lock', true],
    ['the worker wins the row lock', false],
  ])('at the commit gate, %s', async (_name, cancelFirst) => {
    const before = await live();
    const j = await newJob();
    const hold = await pool.connect();
    let held = false;
    try {
      // Once the batches are done, take the job row lock ourselves, so the worker waits at the gate for it.
      const run = worker(cancelFirst ? 'x' : 'winner', async () => {
        await hold.query('BEGIN');
        await hold.query('SELECT 1 FROM import_job WHERE id = $1 FOR UPDATE', [j.id]);
        held = true;
      }).runJob(j);
      await waitFor(async () => held && (await blocked('SELECT cancel_requested_at FROM import_job%FOR UPDATE')) >= 1);
      let cancelCall: Promise<unknown> = Promise.resolve();
      if (cancelFirst) {
        await hold.query('UPDATE import_job SET cancel_requested_at = now() WHERE id = $1', [j.id]);
      } else {
        cancelCall = jobs.cancel(user, j.id); // queues behind the worker for the lock
        await waitFor(async () => (await blocked('UPDATE%"import_job"%cancel_requested_at%')) >= 1);
      }
      await hold.query('COMMIT');
      await Promise.all([run, cancelCall]);
    } finally {
      hold.release();
    }
    const row = await prisma.importJob.findFirstOrThrow({ where: { id: j.id } });
    if (cancelFirst) {
      expect(row.status).toBe('cancelled');
      expect(await live()).toBe(before);
    } else {
      // The copy committed, so the job says succeeded, never cancelled, and no cancel was recorded.
      expect(row.status).toBe('succeeded');
      expect(row.copyCommittedAt).not.toBeNull();
      expect(row.cancelRequestedAt).toBeNull();
    }
  });

  it('a cancel then a retry of the same run queues a new job that can succeed; a cancelled job never flips to succeeded', async () => {
    const a = await newJob({ runId: RUN, status: 'queued', startedAt: null });
    await jobs.cancel(user, a.id);
    expect(await status(a.id)).toBe('cancelled');
    const b = await newJob({ runId: RUN });
    await worker('retry').runJob(b);
    expect(await status(b.id)).toBe('succeeded');
    await jobs.markSucceeded(a.id, 5);
    expect(await status(a.id)).toBe('cancelled');
  });

  it('a worker that died with a cancel pending ends cancelled; one without a cancel ends failed', async () => {
    const old = new Date(Date.now() - 3_600_000);
    const asked = await newJob({ cancelRequestedAt: new Date(), lastHeartbeatAt: old });
    const plain = await newJob({ lastHeartbeatAt: old });
    await jobs.recoverStaleRunning(60_000);
    expect(await status(asked.id)).toBe('cancelled');
    expect(await status(plain.id)).toBe('failed');
  });

  it('rolls back and fails when the job row is gone at the commit gate', async () => {
    const before = await live();
    const j = await newJob();
    await worker('ghost', async () => {
      await pool.query('DELETE FROM import_job WHERE id = $1', [j.id]);
    }).runJob(j);
    expect(await live()).toBe(before);
  });

  it('a worker that dies after the commit is finished as succeeded from the saved record, and a repeat of the run makes no second replace', async () => {
    class Crashy extends ImportJobsService {
      override async markSucceeded(): Promise<void> {
        throw new Error('the worker died here');
      }
    }
    const j = await newJob({ runId: RUN });
    const dying = new ImportJobsWorker(
      new Crashy(prisma as unknown as PrismaService),
      {
        streamLayerFromPath: async (
          _f: string,
          _l: string | undefined,
          onBatch: (b: Array<{ geometry: unknown; properties: Record<string, unknown> }>, p: { processed: number; total: number }) => Promise<void>,
        ) => {
          await onBatch([{ geometry: point(1), properties: { name: 'kept' } }], { processed: 1, total: 1 });
          return { fields: [], driver: 'GeoJSON', layerName: 'notes', sourceSrs: 'EPSG:4326', total: 1 };
        },
      } as unknown as IngestService,
      { getStaging: async () => ({ filePath: '/tmp/n.geojson', sizeBytes: 12 }) } as unknown as IngestStagingService,
      features,
      { stampFeatureCounts: async () => undefined, aggregateBbox: async () => null } as unknown as DataLayerTablesService,
      prisma as unknown as PrismaService,
    );
    await dying.runJob(j);
    const after = await prisma.importJob.findFirstOrThrow({ where: { id: j.id } });
    expect(after.status).toBe('running'); // not called failed: the layer was replaced
    expect(after.copyCommittedAt).not.toBeNull();
    expect(after.insertedFeatures).toBe(1);
    expect(await live()).toBe(1);

    // The same run asked again gets this job, so nothing replaces the layer a second time.
    const again = await jobs.findByRun({ itemId: ITEM, layerId: LAYER, stagingId: STAGING, runId: RUN, userId: USER, orgId: ORG });
    expect(again?.id).toBe(j.id);

    // The sweep finds it once its heartbeat is stale, repeats the steps after the commit and marks it succeeded.
    await pool.query(`UPDATE import_job SET last_heartbeat_at = now() - interval '1 hour' WHERE id = $1`, [j.id]);
    await jobs.recoverStaleRunning(60_000);
    expect(await status(j.id)).toBe('running'); // recoverStaleRunning leaves a committed copy to the worker
    await worker('unused').recoverCommitted();
    const done = await prisma.importJob.findFirstOrThrow({ where: { id: j.id } });
    expect(done.status).toBe('succeeded');
    expect(done.insertedFeatures).toBe(1);
    const stored = (await pool.query(`SELECT data_json FROM item WHERE id = $1`, [ITEM])).rows[0].data_json as { layers: Array<{ id: string; source?: { fileName?: string } }> };
    expect(stored.layers.find((l) => l.id === LAYER)?.source?.fileName).toBe('n.geojson');
    // Running the sweep again changes nothing.
    await worker('unused').recoverCommitted();
    expect(await status(j.id)).toBe('succeeded');
    expect(await live()).toBe(1);
  });

  it('a committed job whose later steps cannot be finished ends as succeeded with a warning, and markFailed cannot touch it', async () => {
    const j = await newJob({
      copyCommittedAt: new Date(),
      insertedFeatures: 7,
      commitInfo: null, // the record of what the copy did is missing, so the steps after the commit cannot run
      lastHeartbeatAt: new Date(Date.now() - 3_600_000),
    });
    await jobs.markFailed(j.id, 'late error');
    expect(await status(j.id)).toBe('running');
    await worker('unused').recoverCommitted();
    const done = await prisma.importJob.findFirstOrThrow({ where: { id: j.id } });
    expect(done.status).toBe('succeeded');
    expect(done.insertedFeatures).toBe(7);
    expect(done.warning).toBe("The data is in. Updating the layer's details didn't finish.");
    expect(jobs.toWire(done).warning).toBe(done.warning);
  });

  it('a late recovery does not put an older file name back over a newer import', async () => {
    const copiedAt = new Date(Date.now() - 3_600_000).toISOString();
    await pool.query(
      `UPDATE item SET data_json = jsonb_set(data_json, '{layers,0,source}', $2::jsonb) WHERE id = $1`,
      [ITEM, JSON.stringify({ fileName: 'newer.geojson', importedAt: new Date().toISOString() })],
    );
    const j = await newJob({
      copyCommittedAt: new Date(),
      lastHeartbeatAt: new Date(Date.now() - 3_600_000),
      commitInfo: { driver: 'GeoJSON', sourceSrs: 'EPSG:4326', sizeBytes: 12, copiedAt, skippedDuplicates: 0 },
    });
    await worker('unused').recoverCommitted();
    expect(await status(j.id)).toBe('succeeded');
    const stored = (await pool.query(`SELECT data_json FROM item WHERE id = $1`, [ITEM])).rows[0].data_json as { layers: Array<{ source?: { fileName?: string } }> };
    expect(stored.layers[0]?.source?.fileName).toBe('newer.geojson');
  });
});
