// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException, NotFoundException } from '@nestjs/common';

import { AnalysisService } from './analysis.service.js';
import { AnalysisBridgeWorker } from './analysis-bridge.worker.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { ItemsService } from '../items/items.service.js';
import type { ConfigService } from '@nestjs/config';
import type { StorageService } from '../storage/storage.service.js';
import type { IngestStagingService } from '../ingest/ingest-staging.service.js';
import type { ImportJobsService } from '../import-jobs/import-jobs.service.js';
import type { AuthUser } from '../auth/auth-sync.service.js';

/**
 * Lifecycle hardening (cancel + reclaim). The queue mechanics
 * themselves live in SQL and the python worker; what is testable
 * here with stubs is the API's side of the contract: who may
 * cancel, which state flips happen for queued vs running rows,
 * that the pre-created target item gets its failed-husk stamp on
 * the paths where no worker is alive to write it, and that the
 * reclaim sweep issues the right terminal states and messages.
 */

interface JobRow {
  params?: Record<string, unknown>;
  id: string;
  orgId: string;
  userId: string;
  kind: string;
  state: string;
  targetItemId: string | null;
  sourceItemId: string;
  finishedAt: Date | null;
}

interface World {
  job: JobRow | null;
  updateManyCalls: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }>;
  executeRawCalls: Array<{ strings: readonly string[]; values: unknown[] }>;
  importRow?: { status: string; insertedFeatures: number } | null;
  importJobUpdates?: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }>;
}

function makePrisma(world: World): PrismaService {
  return {
    analysisJob: {
      findFirst: jest.fn(async () => world.job),
      updateMany: jest.fn(
        async (args: {
          where: { state?: string | { in: string[] } };
          data: Record<string, unknown>;
        }) => {
          world.updateManyCalls.push(
            args as { where: Record<string, unknown>; data: Record<string, unknown> },
          );
          const st = args.where.state;
          const matches =
            typeof st === 'string'
              ? st === world.job?.state
              : !!world.job && !!st && st.in.includes(world.job.state);
          if (world.job && matches) {
            Object.assign(world.job, args.data);
            return { count: 1 };
          }
          return { count: 0 };
        },
      ),
    },
    importJob: {
      updateMany: jest.fn(
        async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          (world.importJobUpdates ??= []).push(args);
          return { count: 1 };
        },
      ),
      findFirst: jest.fn(async () => world.importRow ?? null),
    },
    $executeRaw: jest.fn(async (strings: readonly string[], ...values: unknown[]) => {
      world.executeRawCalls.push({ strings, values });
      return 1;
    }),
  } as unknown as PrismaService;
}

function makeService(world: World): AnalysisService {
  // cancelJob touches neither ItemsService, Storage, Features, nor
  // ConfigService (on purpose: cancel must work with the analysis
  // tier disabled).
  return new AnalysisService(
    makePrisma(world),
    {} as ItemsService,
    {} as import('../storage/storage.service.js').StorageService,
    {} as import('../data-layer/features.service.js').DataLayerFeaturesService,
    {} as ConfigService,
  );
}

function user(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: 'user-1',
    orgId: 'org-1',
    orgRole: 'contributor',
    ...overrides,
  } as AuthUser;
}

function jobRow(overrides: Partial<JobRow> = {}): JobRow {
  return {
    id: 'job-1',
    orgId: 'org-1',
    userId: 'user-1',
    kind: 'hillshade',
    state: 'queued',
    targetItemId: 'target-1',
    sourceItemId: 'source-1',
    finishedAt: null,
    ...overrides,
  };
}

function freshWorld(overrides: Partial<World> = {}): World {
  return {
    job: jobRow(),
    updateManyCalls: [],
    executeRawCalls: [],
    ...overrides,
  };
}

describe('AnalysisService.cancelJob', () => {
  it('queued job flips to cancelled immediately and stamps the husk item', async () => {
    const world = freshWorld();
    const svc = makeService(world);
    const out = (await svc.cancelJob(user(), 'job-1')) as JobRow;

    expect(out.state).toBe('cancelled');
    expect(world.updateManyCalls[0]?.where).toMatchObject({ state: 'queued' });
    expect(world.updateManyCalls[0]?.data).toMatchObject({ state: 'cancelled' });
    // Husk stamp: one jsonb merge onto the pre-created target item.
    expect(world.executeRawCalls).toHaveLength(1);
    const patch = JSON.parse(world.executeRawCalls[0]!.values[0] as string) as {
      processingState: string;
      processingError: string;
    };
    expect(patch.processingState).toBe('failed');
    expect(patch.processingError).toContain('cancelled');
    expect(world.executeRawCalls[0]!.values[1]).toBe('target-1');
  });

  it('running job flips to cancel_requested and leaves the item to the worker', async () => {
    const world = freshWorld({ job: jobRow({ state: 'running' }) });
    const svc = makeService(world);
    const out = (await svc.cancelJob(user(), 'job-1')) as JobRow;

    expect(out.state).toBe('cancel_requested');
    // First attempt targets queued (misses), second targets running.
    expect(world.updateManyCalls).toHaveLength(2);
    expect(world.updateManyCalls[1]?.where).toMatchObject({ state: 'running' });
    expect(world.updateManyCalls[1]?.data).toEqual({ state: 'cancel_requested' });
    // The worker owns the mid-run husk stamp; nothing here.
    expect(world.executeRawCalls).toHaveLength(0);
  });

  it('cancels a job whose result is waiting to be imported', async () => {
    const world = freshWorld({ job: jobRow({ state: 'ingest' }) });
    const out = (await makeService(world).cancelJob(user(), 'job-1')) as JobRow;
    expect(out.state).toBe('cancelled');
    expect(world.executeRawCalls).toHaveLength(1);
  });

  it('cancels a job in its import step, and the import with it', async () => {
    const world = freshWorld({
      job: jobRow({ state: 'importing', params: { importJobId: 'imp-1' } }),
    });
    const out = (await makeService(world).cancelJob(user(), 'job-1')) as JobRow;
    expect(out.state).toBe('cancelled');
    // A queued import is cancelled at once; a running one only gets a cancel request.
    expect(world.importJobUpdates).toHaveLength(2);
    expect(world.importJobUpdates![0]!.where).toEqual({ id: 'imp-1', status: 'queued' });
    expect(world.importJobUpdates![0]!.data).toMatchObject({ status: 'cancelled' });
    expect(world.importJobUpdates![1]!.where).toMatchObject({ id: 'imp-1', status: 'running' });
    expect(world.importJobUpdates![1]!.data).toHaveProperty('cancelRequestedAt');
  });

  it('cancels an import recorded between the first read and the flip', async () => {
    const world = freshWorld({ job: jobRow({ state: 'importing', params: {} }) });
    const prisma = makePrisma(world);
    const findFirst = (prisma as unknown as { analysisJob: { findFirst: jest.Mock } }).analysisJob
      .findFirst;
    // The first read sees no import id; the bridge records one right after.
    findFirst.mockImplementationOnce(async () => {
      const snapshot = { ...world.job!, params: {} };
      world.job!.params = { importJobId: 'imp-late' };
      return snapshot;
    });
    const svc = new AnalysisService(prisma, {} as never, {} as never, {} as never, {} as never);
    await svc.cancelJob(user(), 'job-1');
    expect(world.importJobUpdates?.[0]?.where).toMatchObject({ id: 'imp-late' });
  });

  it('terminal job is a no-op (idempotent cancel)', async () => {
    const world = freshWorld({ job: jobRow({ state: 'done' }) });
    const svc = makeService(world);
    const out = (await svc.cancelJob(user(), 'job-1')) as JobRow;

    expect(out.state).toBe('done');
    expect(world.executeRawCalls).toHaveLength(0);
  });

  it('refuses a caller who is neither creator nor org admin', async () => {
    const world = freshWorld();
    const svc = makeService(world);
    await expect(
      svc.cancelJob(user({ id: 'someone-else', orgRole: 'contributor' }), 'job-1'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(world.updateManyCalls).toHaveLength(0);
  });

  it('lets an org admin cancel another user\'s job', async () => {
    const world = freshWorld();
    const svc = makeService(world);
    const out = (await svc.cancelJob(
      user({ id: 'admin-user', orgRole: 'admin' }),
      'job-1',
    )) as JobRow;
    expect(out.state).toBe('cancelled');
  });

  it('does not flag a layer failed when the import already landed before the cancel', async () => {
    const world = freshWorld({
      job: jobRow({ state: 'importing', params: { importJobId: 'imp-1' } }),
    });
    world.importRow = { status: 'succeeded', insertedFeatures: 659 };
    const svc = makeService(world);
    await svc.cancelJob(user(), 'job-1');
    const stamps = world.executeRawCalls.filter((c) =>
      c.strings.join('?').includes('data_json'),
    );
    expect(stamps).toHaveLength(0);
  });

  it('answers not found for a job of another org, the same as an unknown job', async () => {
    const world = freshWorld();
    const svc = makeService(world);
    await expect(
      svc.cancelJob(user({ orgId: 'other-org' }), 'job-1'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(world.updateManyCalls).toHaveLength(0);

    const empty = freshWorld({ job: null });
    const svc2 = makeService(empty);
    await expect(svc2.cancelJob(user(), 'nope')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

interface ReclaimedRow {
  id: string;
  kind: string;
  state: string;
  target_item_id: string | null;
  source_item_id: string;
}

function makeBridge(
  rows: ReclaimedRow[],
  world: World,
  importingRows: ReclaimedRow[] = [],
): AnalysisBridgeWorker {
  const prisma = {
    $queryRaw: jest.fn(async (strings: readonly string[], ...values: unknown[]) => {
      world.executeRawCalls.push({ strings, values });
      // reclaimStaleJobs runs two sweeps: the running/cancel_requested
      // one returns `rows`; the second, stranded-'importing' sweep
      // returns `importingRows`.
      if (strings.join('?').includes("state = 'importing'")) return importingRows;
      return rows;
    }),
    importJob: {
      updateMany: jest.fn(
        async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          (world.importJobUpdates ??= []).push(args);
          return { count: 1 };
        },
      ),
    },
    $executeRaw: jest.fn(async (strings: readonly string[], ...values: unknown[]) => {
      world.executeRawCalls.push({ strings, values });
      return 1;
    }),
  } as unknown as PrismaService;
  return new AnalysisBridgeWorker(
    prisma,
    {} as StorageService,
    {} as IngestStagingService,
    {} as ImportJobsService,
  );
}

describe('AnalysisBridgeWorker.reclaimStaleJobs', () => {
  it('sweeps stale rows to terminal states and stamps items that need it', async () => {
    const world = freshWorld();
    const bridge = makeBridge(
      [
        {
          id: 'a',
          kind: 'hillshade',
          state: 'failed',
          target_item_id: 't-hs',
          source_item_id: 's-hs',
        },
        {
          id: 'b',
          kind: 'copc-build',
          state: 'failed',
          target_item_id: null,
          source_item_id: 's-pc',
        },
        {
          id: 'c',
          kind: 'contours',
          state: 'failed',
          target_item_id: 't-dl',
          source_item_id: 's-dl',
        },
        {
          id: 'd',
          kind: 'viewshed',
          state: 'cancelled',
          target_item_id: 't-vs',
          source_item_id: 's-vs',
        },
        {
          // #186: colorize pre-creates a point_cloud stub; reclaim
          // must stamp that target the same way raster kinds do.
          id: 'e',
          kind: 'colorize',
          state: 'failed',
          target_item_id: 't-cz',
          source_item_id: 's-cz',
        },
      ],
      world,
    );
    await bridge.reclaimStaleJobs();

    // Call 0 is the sweep UPDATE itself; it must carry the exact
    // job error and the stale-heartbeat predicate.
    const sweepSql = world.executeRawCalls[0]!.strings.join('?');
    expect(sweepSql).toContain("'worker stopped responding'");
    expect(sweepSql).toContain("state IN ('running', 'cancel_requested')");
    expect(sweepSql).toContain('COALESCE(heartbeat_at, started_at, created_at)');

    // Stamps: hillshade target, copc-build (falls back to the source
    // item, which IS the point cloud being merged), viewshed target,
    // contours target (its data_layer shows the failure instead of
    // sitting empty), colorize target. Filter to the item stamps (the
    // analysis_job sweeps also land in executeRawCalls; there are
    // now two of them).
    const stamps = world.executeRawCalls.filter((c) =>
      c.strings.join('?').includes('data_json'),
    );
    expect(stamps).toHaveLength(5);
    const stampedItems = stamps.map((c) => c.values[1]);
    expect(stampedItems).toEqual(['t-hs', 's-pc', 't-dl', 't-vs', 't-cz']);
    const messages = stamps.map(
      (c) =>
        (JSON.parse(c.values[0] as string) as { processingError: string })
          .processingError,
    );
    expect(messages[0]).toContain('stopped responding');
    expect(messages[1]).toContain('merge');
    // The cancel_requested row was the user's own stop, so its item
    // note says cancelled, not crashed.
    expect(messages[2]).toContain('stopped responding');
    expect(messages[3]).toContain('cancelled');
    expect(messages[4]).toContain('stopped responding');
  });

  it('reclaims rows stranded in importing with no import ever queued', async () => {
    const world = freshWorld();
    const bridge = makeBridge(
      [], // nothing stale in running / cancel_requested
      world,
      [
        {
          id: 'imp-1',
          kind: 'contours',
          state: 'importing',
          target_item_id: 't-dl',
          source_item_id: 's-dl',
        },
      ],
    );
    await bridge.reclaimStaleJobs();

    const importingSweep = world.executeRawCalls
      .map((c) => c.strings.join('?'))
      .find((s) => s.includes("state = 'importing'"));
    expect(importingSweep).toBeDefined();
    // Only rows that never got an import queued, and only once stale.
    expect(importingSweep).toContain("(params->>'importJobId') IS NULL");
    expect(importingSweep).toContain(
      'COALESCE(heartbeat_at, started_at, created_at)',
    );
    // The job stops hanging AND its data_layer says why it is empty.
    const stamps = world.executeRawCalls.filter((c) =>
      c.strings.join('?').includes('data_json'),
    );
    expect(stamps).toHaveLength(1);
    expect(stamps[0]!.values[1]).toBe('t-dl');
  });

  it('throttles: a second sweep within the minute issues no query', async () => {
    const world = freshWorld();
    const bridge = makeBridge([], world);
    await bridge.reclaimStaleJobs();
    const callsAfterFirst = world.executeRawCalls.length;
    await bridge.reclaimStaleJobs();
    expect(world.executeRawCalls.length).toBe(callsAfterFirst);
  });
});

describe('AnalysisBridgeWorker.settleImportingJobs', () => {
  function bridgeWithImport(imp: Record<string, unknown> | null) {
    const stamps: unknown[][] = [];
    const jobUpdates: Array<{ data: Record<string, unknown> }> = [];
    const prisma = {
      analysisJob: {
        findMany: jest.fn(async () => [
          {
            id: 'job-1',
            kind: 'contours',
            targetItemId: 't-dl',
            sourceItemId: 's-dem',
            params: { importJobId: 'imp-1' },
          },
        ]),
        updateMany: jest.fn(async (args: { data: Record<string, unknown> }) => {
          jobUpdates.push(args);
          return { count: 1 };
        }),
      },
      importJob: { findFirst: jest.fn(async () => imp) },
      $executeRaw: jest.fn(async (_s: readonly string[], ...values: unknown[]) => {
        stamps.push(values);
        return 1;
      }),
    } as unknown as PrismaService;
    const bridge = new AnalysisBridgeWorker(
      prisma,
      {} as StorageService,
      {} as IngestStagingService,
      {} as ImportJobsService,
    );
    return { bridge, stamps, jobUpdates };
  }

  it('finishes a job whose import saved features', async () => {
    const { bridge, stamps, jobUpdates } = bridgeWithImport({
      id: 'imp-1',
      status: 'succeeded',
      insertedFeatures: 659,
    });
    await bridge.settleImportingJobs();
    expect(jobUpdates[0]!.data.state).toBe('done');
    expect(stamps).toHaveLength(0);
  });

  it('fails a job whose import succeeded with zero features and tells the layer', async () => {
    const { bridge, stamps, jobUpdates } = bridgeWithImport({
      id: 'imp-1',
      status: 'succeeded',
      insertedFeatures: 0,
    });
    await bridge.settleImportingJobs();
    expect(jobUpdates[0]!.data.state).toBe('failed');
    expect(String(jobUpdates[0]!.data.error)).toContain('No contour lines');
    expect(stamps).toHaveLength(1);
    expect(stamps[0]![1]).toBe('t-dl');
    expect(JSON.parse(stamps[0]![0] as string)).toMatchObject({
      processingState: 'failed',
    });
  });

  it('stamps the layer when the import itself fails', async () => {
    const { bridge, stamps, jobUpdates } = bridgeWithImport({
      id: 'imp-1',
      status: 'failed',
      errorMessage: 'disk full',
      insertedFeatures: 0,
    });
    await bridge.settleImportingJobs();
    expect(jobUpdates[0]!.data.error).toBe('disk full');
    expect(stamps).toHaveLength(1);
  });
});
