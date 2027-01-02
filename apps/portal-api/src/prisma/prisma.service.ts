// SPDX-License-Identifier: AGPL-3.0-or-later
import { createRequire } from 'node:module';

import {
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';

import { isMultiTenant } from '../common/tenancy.js';
import { TenantPool, type TenantPoolCounters } from '../common/tenant-pool.js';

import { assertDbRole, assertDbRoleForUrl, assertLockOn, systemDatabaseUrl } from './db-role-check.js';

/**
 * Throw unless `ours` is the Pool class @prisma/adapter-pg checks
 * against. The adapter treats its argument as a pool only when
 * `instanceof pg.Pool` holds for ITS copy of pg; with two resolved
 * copies it would read our Pool object as a config, silently connect
 * with default settings and ignore DB_POOL_MAX. The adapter exposes no
 * public flag for which branch it took, so this compares the classes
 * the same way, before the adapter is built.
 */
export function assertAdapterUsesPool(
  ours: unknown,
  adapters: unknown = adapterPgPoolClass(),
): void {
  if (ours !== adapters) {
    throw new Error(
      '@prisma/adapter-pg resolves a different copy of `pg` than portal-api, so it would not use the configured pool. Deduplicate `pg` in the lockfile (pnpm dedupe).',
    );
  }
}

function adapterPgPoolClass(): unknown {
  const fromAdapter = createRequire(require.resolve('@prisma/adapter-pg'));
  return (fromAdapter('pg') as { Pool: unknown }).Pool;
}

/**
 * Throw when `$transaction` gets an array in `multi` mode. Prisma holds
 * the array form (and every findUnique) for one tick and runs the batch
 * on the first caller's connection, so one request's queries can run
 * under another request's organization. The CI guards ban the form in
 * source; this refuses it at run time, where a type or a variable the
 * text check cannot see would slip through. `single` mode is unchanged.
 */
export function assertNotArrayTransaction(first: unknown): void {
  if (Array.isArray(first) && isMultiTenant()) {
    throw new Error(
      'The array form of $transaction is not allowed when GRATIS_TENANCY=multi: Prisma batches it across requests. Use $transaction(async (tx) => { ... }).',
    );
  }
}

/** Connection counts of the pool behind Prisma, for /metrics. */
export interface DbPoolStats {
  /** Open connections, idle or checked out. */
  total: number;
  /** Open connections not checked out. */
  idle: number;
  /** Queries waiting for a connection. */
  waiting: number;
  /** Configured ceiling of this pool. In multi mode DB_POOL_MAX minus the system share. */
  max: number;
}

/** Multi mode only: the system pool and what the stamping pool has done. */
export interface DbPoolStatsMulti extends DbPoolStats {
  system: DbPoolStats;
  /** Checkouts since start, by what happened to them. */
  checkouts: TenantPoolCounters;
}

/**
 * How the connections of one process are split in multi mode. The
 * process keeps its DB_POOL_MAX total: the system pool takes
 * DB_SYSTEM_POOL_MAX of it (default a fifth, at least 1) and requests
 * get the rest, so a hosted install opens no more connections than a
 * self-hosted one did. Sizes from today's totals: API 20 + 5, worker
 * 5 + 3, script runner 3 + 1.
 */
export function splitPoolSizes(
  total: number,
  systemRaw: string | undefined,
): { app: number; system: number } {
  if (total < 2) {
    throw new Error('DB_POOL_MAX must be at least 2 in multi mode (one app and one system connection).');
  }
  const wanted =
    systemRaw === undefined || systemRaw === '' ? Math.max(1, Math.round(total / 5)) : Number(systemRaw);
  if (!Number.isInteger(wanted) || wanted < 1) {
    throw new Error('DB_SYSTEM_POOL_MAX must be a whole number of at least 1.');
  }
  const system = Math.min(wanted, total - 1);
  return { app: total - system, system };
}

/**
 * Prisma 7 moved connection management out of schema.prisma and
 * into a Driver Adapter that the application wires into the
 * PrismaClient constructor explicitly. We use @prisma/adapter-pg
 * (node-postgres under the hood, the same driver pg-copy-streams
 * + the engine's COPY writer already speak) so the rest of the
 * stack keeps one connection-management story.
 *
 * `DATABASE_URL` must be present in the environment at module
 * init; the constructor throws loudly if it isn't, matching the
 * pre-7 behaviour where a missing URL surfaced as a Prisma
 * validation error on first query.
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnApplicationShutdown {
  private readonly shutdownLog = new Logger('PrismaShutdown');
  private readonly drains = new Map<string, () => Promise<void>>();
  private readonly abandons = new Map<string, () => void>();
  private readonly pgPool: Pool;
  private readonly poolMax: number;
  private readonly systemPool: Pool | undefined;
  private readonly systemPoolMax: number;

  constructor() {
    const url = process.env.DATABASE_URL;
    if (!url) {
      throw new Error(
        'DATABASE_URL must be set before PrismaService can construct its adapter.',
      );
    }
    // Pool sizing. The Prisma 7 driver adapter delegates to
    // `pg.Pool`, whose default `max` is 10. That worked for the
    // pre-MVT request pattern (1-2 queries per /items/* request),
    // but every MVT tile request runs assertV3Layer (item lookup
    // + share check + auth upsert -- 5-8 queries) and MapLibre
    // fires 20-40 tile requests at once on a pan/zoom. With max=10
    // per replica that queues 100+ queries on 20 connections and
    // each tile waits ~half a second just for a pool slot, before
    // any actual compute starts. Bumping to 25 cuts the queue
    // depth to ~2x. The prod DB budget against max_connections=100:
    // portal-api runs 2 replicas at 25 (=50), and the worker
    // processes are capped lower via DB_POOL_MAX in
    // docker-compose.prod.yml (portal-worker 8, script-runner 4) so
    // that plus Keycloak (which shares this Postgres) and the nightly
    // pg_dump stays inside 100. Override via DB_POOL_MAX per service.
    const poolMax = Number(process.env.DB_POOL_MAX ?? 25);
    // The pool is built here rather than inside the adapter so its
    // counters can be read for /metrics. Same options the adapter used
    // to pass to `new pg.Pool`, and `disposeExternalPool` keeps the old
    // shutdown: $disconnect() still ends the pool.
    assertAdapterUsesPool(Pool);
    // Multi mode: requests go through a pool that tells the database
    // which organization each connection works for (row-level security
    // reads it), and system work goes to a second pool on the system
    // login. Single mode keeps the one plain pool.
    let pool: Pool;
    let systemPool: Pool | undefined;
    let appMax = poolMax;
    let systemMax = 0;
    if (isMultiTenant()) {
      const split = splitPoolSizes(poolMax, process.env.DB_SYSTEM_POOL_MAX?.trim());
      appMax = split.app;
      systemMax = split.system;
      systemPool = new Pool({ connectionString: systemDatabaseUrl(true), max: systemMax });
      pool = new TenantPool(
        { connectionString: url, max: appMax },
        // The trace switch is for the test suites only.
        { systemPool, traceNoContext: process.env.GRATIS_TENANCY_TRACE === '1' },
      );
    } else {
      pool = new Pool({ connectionString: url, max: poolMax });
    }
    super({
      adapter: new PrismaPg(pool, { disposeExternalPool: true }),
    });
    this.pgPool = pool;
    this.poolMax = appMax;
    this.systemPool = systemPool;
    this.systemPoolMax = systemMax;
    // Same signature and overloads as Prisma's own method, with the
    // array form refused in multi mode. Patched on the instance so the
    // type stays Prisma's.
    const transaction = this.$transaction.bind(this) as (...args: unknown[]) => unknown;
    Object.defineProperty(this, '$transaction', {
      configurable: true,
      writable: true,
      value: (...args: unknown[]) => {
        assertNotArrayTransaction(args[0]);
        return transaction(...args);
      },
    });
  }

  /** Counters only; reading them does not touch the database. */
  /** Multi mode with GRATIS_TENANCY_TRACE=1 (the test suites): where no-context checkouts came from. */
  noContextSites(): ReadonlyMap<string, number> {
    return this.pgPool instanceof TenantPool ? this.pgPool.noContextSites : new Map();
  }

  /** Multi mode only: the pool that stamps each checkout. For the test suites. */
  tenantPoolForTests(): TenantPool | undefined {
    return this.pgPool instanceof TenantPool ? this.pgPool : undefined;
  }

  poolStats(): DbPoolStats | DbPoolStatsMulti {
    const app: DbPoolStats = {
      total: this.pgPool.totalCount,
      idle: this.pgPool.idleCount,
      waiting: this.pgPool.waitingCount,
      max: this.poolMax,
    };
    if (!this.systemPool || !(this.pgPool instanceof TenantPool)) return app;
    return {
      ...app,
      system: {
        total: this.systemPool.totalCount,
        idle: this.systemPool.idleCount,
        waiting: this.systemPool.waitingCount,
        max: this.systemPoolMax,
      },
      checkouts: { ...this.pgPool.counters },
    };
  }

  async onModuleInit() {
    await this.$connect();
    // In multi mode the request login must be one that row-level
    // security applies to. Self-hosted installs keep the owner login
    // and skip this.
    if (isMultiTenant()) {
      await assertDbRole('app', this.pgPool);
      await assertLockOn(this.pgPool);
      // The system login must be the other kind: it bypasses the
      // policies, owns nothing and is no superuser.
      await assertDbRoleForUrl('system', systemDatabaseUrl(true));
    }
  }

  /**
   * Register work that still needs the database while the app shuts
   * down. It runs, together with every other drain, before the pool is
   * ended. Nest gives no order between providers in one shutdown hook,
   * so this list is what makes "database closes last" true.
   */
  registerShutdownDrain(name: string, drain: () => Promise<void>, abandon?: () => void): void {
    this.drains.set(name, drain);
    if (abandon) this.abandons.set(name, abandon);
  }

  /**
   * The database is closed last. Nest runs destroy hooks first, then
   * closes the HTTP server and waits for running requests, then runs
   * the shutdown hooks, so by now no request is left. The pool used to
   * be ended in a module destroy hook, before all of that. Prisma
   * reconnects on the next query after a disconnect, so requests did not
   * fail; a pool was reconnected that nothing closed afterwards, and
   * connections stayed open past close.
   * Drains get SHUTDOWN_DRAIN_MS in total so a stuck one cannot push a
   * stop past Docker's 10 second limit.
   */
  async onApplicationShutdown(): Promise<void> {
    await this.runShutdownDrains(SHUTDOWN_DRAIN_MS);
    await this.$disconnect();
  }

  async runShutdownDrains(capMs: number): Promise<void> {
    if (this.drains.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), capMs);
    });
    const all = Promise.all(
      Array.from(this.drains, async ([name, drain]) => {
        try {
          await drain();
        } catch (err) {
          this.shutdownLog.warn(
            `shutdown drain ${name} failed: ${err instanceof Error ? err.message : err}`,
          );
        }
      }),
    ).then(() => 'done' as const);
    const outcome = await Promise.race([all, timedOut]);
    if (timer) clearTimeout(timer);
    if (outcome === 'timeout') {
      // Tell each drain to stop starting new database work: the pool is about to close.
      for (const [name, abandon] of this.abandons) {
        try { abandon(); } catch (err) { this.shutdownLog.warn(`abandon ${name} failed: ${err instanceof Error ? err.message : err}`); }
      }
      this.shutdownLog.warn(
        `shutdown drains did not finish in ${capMs} ms (${Array.from(this.drains.keys()).join(', ')}); closing the database anyway`,
      );
    }
  }
}

/** Total time the drains get before the pool is closed anyway. */
export const SHUTDOWN_DRAIN_MS = 5000;
