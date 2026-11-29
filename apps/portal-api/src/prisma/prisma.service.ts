// SPDX-License-Identifier: AGPL-3.0-or-later
import { createRequire } from 'node:module';

import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';

import { isMultiTenant } from '../common/tenancy.js';

import { assertDbRole, assertDbRoleForUrl } from './db-role-check.js';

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
  /** Configured ceiling (DB_POOL_MAX). */
  max: number;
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
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly pgPool: Pool;
  private readonly poolMax: number;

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
    const pool = new Pool({ connectionString: url, max: poolMax });
    super({
      adapter: new PrismaPg(pool, { disposeExternalPool: true }),
    });
    this.pgPool = pool;
    this.poolMax = poolMax;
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
  poolStats(): DbPoolStats {
    return {
      total: this.pgPool.totalCount,
      idle: this.pgPool.idleCount,
      waiting: this.pgPool.waitingCount,
      max: this.poolMax,
    };
  }

  async onModuleInit() {
    await this.$connect();
    // In multi mode the request login must be one that row-level
    // security applies to. Self-hosted installs keep the owner login
    // and skip this.
    if (isMultiTenant()) {
      await assertDbRole('app', this.pgPool);
      // The system login is checked too when it is configured. It is
      // required once system work moves onto it.
      const system = process.env.SYSTEM_DATABASE_URL?.trim();
      if (system) await assertDbRoleForUrl('system', system);
    }
  }
  async onModuleDestroy() {
    await this.$disconnect();
  }
}
