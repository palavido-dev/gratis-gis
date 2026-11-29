// SPDX-License-Identifier: AGPL-3.0-or-later
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  collectDefaultMetrics,
} from '@prometheus-io/client';

// A value import: Nest reads the constructor's parameter types at
// runtime to inject PrismaService, so `import type` would break DI.
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
import {
  PrismaService,
  type DbPoolStats,
  type DbPoolStatsMulti,
} from '../prisma/prisma.service.js';
import { FAILED_WINDOW_SECONDS, JOB_TYPES, JobMetricsReader } from './job-metrics.js';
import { legacyKeyCounters } from '../storage/object-keys.js';
import { LEDGER_FILLED_SETTING } from '../storage/storage-ledger.service.js';

/**
 * What /metrics reads from the tile cache. A structural subset of
 * TileCacheService.getStats(), so this module depends on the counters
 * it reports and nothing else in that file. A new cache tier can add
 * fields to getStats() without touching this interface.
 */
export interface TileCacheCounters {
  hits: number;
  misses: number;
  evictions: number;
  coalesced: number;
  rejectedOverload: number;
  invalidations: number;
  entries: number;
  bytes: number;
  maxBytes: number;
  inFlight: number;
}

export interface TileCacheStatsSource {
  getStats(): TileCacheCounters;
}

export interface DbPoolStatsSource {
  poolStats(): DbPoolStats | DbPoolStatsMulti;
}

export const TILE_CACHE_STATS = Symbol('TILE_CACHE_STATS');
export const DB_POOL_STATS = Symbol('DB_POOL_STATS');

const HTTP_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60,
];

/**
 * Owns the Prometheus registry for one portal-api process.
 *
 * Nothing is registered and no collector runs until enable() is
 * called, which installMetrics() does only when METRICS_TOKEN is set.
 * An install without the token pays nothing: no event loop monitor,
 * no GC observer, no per-request timing.
 *
 * Label rule for everything here: fixed sets or route templates only.
 * No org, item, layer, user or job identifier is ever a label value.
 */
@Injectable()
export class MetricsService {
  private registry: Registry | null = null;
  private httpDuration: Histogram<'method' | 'route' | 'status_class'> | null =
    null;
  private tileRequests: Counter<'kind' | 'surface' | 'status_class'> | null =
    null;
  private readonly jobs: JobMetricsReader;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(TILE_CACHE_STATS)
    private readonly tileCache: TileCacheStatsSource | null,
    @Optional() @Inject(DB_POOL_STATS)
    private readonly dbPool: DbPoolStatsSource | null,
  ) {
    this.jobs = new JobMetricsReader(prisma);
  }

  get enabled(): boolean {
    return this.registry !== null;
  }

  enable(): void {
    if (this.registry) return;
    const registry = new Registry();
    collectDefaultMetrics({ register: registry });

    this.httpDuration = new Histogram({
      name: 'gratisgis_http_request_duration_seconds',
      help: 'HTTP request duration by method, route template and status class. The _count series is the request count.',
      labelNames: ['method', 'route', 'status_class'],
      buckets: HTTP_BUCKETS,
      registers: [registry],
    });
    this.tileRequests = new Counter({
      name: 'gratisgis_tile_requests_total',
      help: 'Tile requests by tile kind (vector, raster), surface (public is /api/public, portal is everything else) and status class.',
      labelNames: ['kind', 'surface', 'status_class'],
      registers: [registry],
    });

    this.registerTileCache(registry);
    this.registerDbPool(registry);
    this.registerJobs(registry);
    this.registerStorageUsage(registry);
    this.registry = registry;
  }

  observeHttp(
    labels: { method: string; route: string; status_class: string },
    seconds: number,
  ): void {
    this.httpDuration?.observe(labels, seconds);
  }

  countTile(labels: {
    kind: string;
    surface: string;
    status_class: string;
  }): void {
    this.tileRequests?.inc(labels);
  }

  get contentType(): string {
    return this.registry?.contentType ?? 'text/plain';
  }

  async render(): Promise<string> {
    if (!this.registry) throw new Error('metrics are not enabled');
    return this.registry.metrics();
  }

  private registerTileCache(registry: Registry): void {
    const source = this.tileCache;
    if (!source) return;
    // The cache keeps its own monotonic counters; each scrape copies
    // them in. reset() then inc() is how this client sets a counter
    // to an externally owned total.
    const counter = (
      name: string,
      help: string,
      read: (s: TileCacheCounters) => number,
    ) =>
      new Counter({
        name,
        help,
        registers: [registry],
        collect() {
          this.reset();
          this.inc(Math.max(0, read(source.getStats())));
        },
      });
    const gauge = (
      name: string,
      help: string,
      read: (s: TileCacheCounters) => number,
    ) =>
      new Gauge({
        name,
        help,
        registers: [registry],
        collect() {
          this.set(read(source.getStats()));
        },
      });
    counter(
      'gratisgis_tile_cache_hits_total',
      'In-process tile and aggregate cache lookups that found a fresh entry.',
      (s) => s.hits,
    );
    counter(
      'gratisgis_tile_cache_misses_total',
      'In-process tile and aggregate cache lookups that found nothing fresh.',
      (s) => s.misses,
    );
    counter(
      'gratisgis_tile_cache_evictions_total',
      'Entries dropped to stay inside the byte or entry cap.',
      (s) => s.evictions,
    );
    counter(
      'gratisgis_tile_cache_coalesced_total',
      'Requests that waited on another request computing the same tile.',
      (s) => s.coalesced,
    );
    counter(
      'gratisgis_tile_cache_rejected_overload_total',
      'Computes refused because the concurrency cap or a lane queue was full (served as 503).',
      (s) => s.rejectedOverload,
    );
    counter(
      'gratisgis_tile_cache_invalidations_total',
      'Scope invalidations after a write.',
      (s) => s.invalidations,
    );
    gauge(
      'gratisgis_tile_cache_entries',
      'Entries held in the in-process tile cache.',
      (s) => s.entries,
    );
    gauge(
      'gratisgis_tile_cache_bytes',
      'Bytes held in the in-process tile cache.',
      (s) => s.bytes,
    );
    gauge(
      'gratisgis_tile_cache_max_bytes',
      'Configured byte cap of the in-process tile cache.',
      (s) => s.maxBytes,
    );
    gauge(
      'gratisgis_tile_cache_in_flight',
      'Tile computes in progress, leaders and waiting followers.',
      (s) => s.inFlight,
    );
  }

  private registerDbPool(registry: Registry): void {
    const source = this.dbPool;
    if (!source) return;
    new Gauge({
      name: 'gratisgis_db_pool_connections',
      help: 'Connections in the Prisma pool by state (in_use, idle).',
      labelNames: ['state'],
      registers: [registry],
      collect() {
        const s = source.poolStats();
        this.set({ state: 'in_use' }, Math.max(0, s.total - s.idle));
        this.set({ state: 'idle' }, s.idle);
      },
    });
    new Gauge({
      name: 'gratisgis_db_pool_waiting',
      help: 'Queries waiting for a free connection in the Prisma pool.',
      registers: [registry],
      collect() {
        this.set(source.poolStats().waiting);
      },
    });
    new Gauge({
      name: 'gratisgis_db_pool_max',
      help: 'Configured size of the Prisma pool (DB_POOL_MAX; in multi mode, minus the system share).',
      registers: [registry],
      collect() {
        this.set(source.poolStats().max);
      },
    });
    // Multi mode only: the system pool and the stamping pool's counters.
    // The reads return nothing in single mode, so the series are absent.
    const multi = (): DbPoolStatsMulti | undefined => {
      const s = source.poolStats();
      return 'system' in s ? s : undefined;
    };
    new Gauge({
      name: 'gratisgis_db_system_pool_connections',
      help: 'Connections in the system-login pool by state (in_use, idle). Multi mode only.',
      labelNames: ['state'],
      registers: [registry],
      collect() {
        const s = multi()?.system;
        if (!s) return;
        this.set({ state: 'in_use' }, Math.max(0, s.total - s.idle));
        this.set({ state: 'idle' }, s.idle);
      },
    });
    new Gauge({
      name: 'gratisgis_db_system_pool_waiting',
      help: 'Queries waiting for a free connection in the system-login pool. Multi mode only.',
      registers: [registry],
      collect() {
        const s = multi()?.system;
        if (s) this.set(s.waiting);
      },
    });
    new Gauge({
      name: 'gratisgis_db_system_pool_max',
      help: 'Configured size of the system-login pool (DB_SYSTEM_POOL_MAX). Multi mode only.',
      registers: [registry],
      collect() {
        const s = multi()?.system;
        if (s) this.set(s.max);
      },
    });
    new Gauge({
      name: 'gratisgis_db_tenant_checkouts',
      help: 'Connection checkouts since start by outcome: stamped, skipped (same org as last time), system, dirty (destroyed, returned mid-transaction), failed. Multi mode only.',
      labelNames: ['outcome'],
      registers: [registry],
      collect() {
        const c = multi()?.checkouts;
        if (!c) return;
        this.set({ outcome: 'stamped' }, c.stamped);
        this.set({ outcome: 'skipped' }, c.skipped);
        this.set({ outcome: 'system' }, c.system);
        this.set({ outcome: 'dirty' }, c.dirty);
        this.set({ outcome: 'failed' }, c.failed);
      },
    });
  }

  /**
   * The last storage usage reconcile, install-wide. Read from its saved
   * summary; no org is ever a label.
   */
  private registerStorageUsage(registry: Registry): void {
    const prisma = this.prisma;
    let pending: Promise<StorageReconcileSnapshot | null> | null = null;
    const snapshot = () => {
      if (!pending) {
        pending = readStorageReconcile(prisma).finally(() => {
          pending = null;
        });
      }
      return pending;
    };
    new Gauge({
      name: 'gratisgis_storage_usage_reconcile_finished_seconds',
      help: 'Unix time the last storage usage reconcile finished, 0 before the first.',
      registers: [registry],
      async collect() {
        this.set((await snapshot())?.finishedSeconds ?? 0);
      },
    });
    new Gauge({
      name: 'gratisgis_storage_usage_drift_bytes',
      help: 'Bytes the last storage usage reconcile repaired, summed over organizations as absolute values.',
      registers: [registry],
      async collect() {
        this.set((await snapshot())?.driftBytes ?? 0);
      },
    });
    new Gauge({
      name: 'gratisgis_storage_usage_first_fill_pending',
      help: '1 until the storage usage ledger has been filled once on this install, then 0.',
      registers: [registry],
      async collect() {
        this.set((await snapshot())?.filled === false ? 1 : 0);
      },
    });
    // Process-wide totals kept by the owner check; reset() then inc()
    // copies them in on each scrape.
    new Counter({
      name: 'gratisgis_storage_legacy_key_refusals_total',
      help: 'Older file keys refused because the filled usage ledger has no row for them (this process).',
      registers: [registry],
      collect() {
        this.reset();
        this.inc(legacyKeyCounters.refusedNoRow);
      },
    });
    new Counter({
      name: 'gratisgis_storage_legacy_key_unfilled_passes_total',
      help: 'Older file keys served before the usage ledger was filled, with no ledger row (this process).',
      registers: [registry],
      collect() {
        this.reset();
        this.inc(legacyKeyCounters.passedBeforeFill);
      },
    });
    new Gauge({
      name: 'gratisgis_storage_usage_unattributed_objects',
      help: 'Stored objects the last reconcile could not tie to an organization (reported, never deleted).',
      registers: [registry],
      async collect() {
        this.set((await snapshot())?.unattributed ?? 0);
      },
    });
  }

  private registerJobs(registry: Registry): void {
    const jobs = this.jobs;
    // Read once per scrape and shared by the gauges below. The reader
    // caches for 15 s, so several gauges and several replicas do not
    // each run the query.
    let pending: Promise<Awaited<ReturnType<JobMetricsReader['read']>>> | null =
      null;
    const snapshot = () => {
      if (!pending) {
        pending = jobs.read().finally(() => {
          pending = null;
        });
      }
      return pending;
    };
    new Gauge({
      name: 'gratisgis_jobs',
      help: 'Background jobs by type and state (queued, running). Read from the database, so every replica reports the same portal-wide numbers.',
      labelNames: ['type', 'state'],
      registers: [registry],
      async collect() {
        const snap = await snapshot();
        if (!snap) return;
        for (const t of JOB_TYPES) {
          this.set({ type: t, state: 'queued' }, snap.queued[t]);
          this.set({ type: t, state: 'running' }, snap.running[t]);
        }
      },
    });
    new Gauge({
      name: 'gratisgis_jobs_oldest_queued_seconds',
      help: 'Age of the oldest queued job by type, 0 when nothing is queued.',
      labelNames: ['type'],
      registers: [registry],
      async collect() {
        const snap = await snapshot();
        if (!snap) return;
        for (const t of JOB_TYPES) {
          this.set({ type: t }, snap.oldestQueuedSeconds[t]);
        }
      },
    });
    new Gauge({
      name: 'gratisgis_jobs_failed_recent',
      help: `Jobs by type that failed in the last ${FAILED_WINDOW_SECONDS} seconds.`,
      labelNames: ['type'],
      registers: [registry],
      async collect() {
        const snap = await snapshot();
        if (!snap) return;
        for (const t of JOB_TYPES) {
          this.set({ type: t }, snap.failedRecent[t]);
        }
      },
    });
    new Gauge({
      name: 'gratisgis_jobs_query_error',
      help: '1 when the last job queue query failed (the job gauges then hold the last good values), else 0.',
      registers: [registry],
      async collect() {
        await snapshot();
        this.set(jobs.lastError ? 1 : 0);
      },
    });
  }
}

type StorageReconcileSnapshot = {
  finishedSeconds: number;
  driftBytes: number;
  unattributed: number;
  /** Whether the ledger has been filled once (its durable marker exists). */
  filled: boolean;
};

async function readStorageReconcile(prisma: PrismaService): Promise<StorageReconcileSnapshot | null> {
  try {
    const [row, marker] = await Promise.all([
      prisma.systemSetting.findFirst({ where: { key: 'storage_usage.last_reconcile' } }),
      prisma.systemSetting.findFirst({ where: { key: LEDGER_FILLED_SETTING } }),
    ]);
    const v = row?.value as
      | { finishedAt?: string; unattributed?: number; orgs?: Array<{ drift?: number }> }
      | undefined;
    return {
      finishedSeconds: v?.finishedAt ? Math.floor(Date.parse(v.finishedAt) / 1000) || 0 : 0,
      driftBytes: (v?.orgs ?? []).reduce((n, o) => n + Math.abs(o.drift ?? 0), 0),
      unattributed: v?.unattributed ?? 0,
      filled: marker !== null,
    };
  } catch {
    return null;
  }
}
