// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service.js';
import { runAsSystem } from '../common/tenant-context.js';

const PARENT_INDEX = 'observation_scope_syncversion_idx';
/** Same text the migration and the delta query use. */
const INDEX_COLUMNS = `(
  scope,
  (COALESCE((source->'details'->>'syncVersion')::bigint, 0)),
  tx_time,
  id
)`;

type Part = {
  schema: string;
  name: string;
  idx_exists: boolean;
  idx_valid: boolean;
  attached: boolean;
};

type Db = Pick<PrismaService, '$queryRawUnsafe' | '$executeRawUnsafe'>;

function ident(s: string): string {
  return `"${s.replace(/"/g, '""')}"`;
}

/**
 * Build the per-partition delta indexes the migration declared on the
 * parent, one partition at a time and without blocking writes: CREATE
 * INDEX CONCURRENTLY (which cannot run inside a migration), then ATTACH
 * INDEX. The newest partition goes first, since that is where recent
 * layers live. Safe to run again: finished partitions are skipped, and
 * an invalid index left by an interrupted build is dropped and rebuilt
 * unless Postgres says it is still being built.
 *
 * Returns how many partitions it attached.
 */
export async function buildSyncVersionIndexes(
  db: Db,
  log?: { log(m: string): void; warn(m: string): void },
): Promise<number> {
  const parent = await db.$queryRawUnsafe<Array<{ ok: boolean }>>(
    `SELECT to_regclass('public.${PARENT_INDEX}') IS NOT NULL AS ok`,
  );
  if (!parent[0]?.ok) return 0;
  const parts = await db.$queryRawUnsafe<Part[]>(
    `SELECT n.nspname AS schema, c.relname AS name,
            (ix.oid IS NOT NULL) AS idx_exists,
            COALESCE(i.indisvalid, false) AS idx_valid,
            -- Any index of this partition under the parent counts, whatever
            -- its name: a partition made after the migration got its own
            -- from Postgres, under a generated name.
            EXISTS (SELECT 1 FROM pg_inherits h
                    JOIN pg_index hi ON hi.indexrelid = h.inhrelid
                    WHERE hi.indrelid = c.oid
                      AND h.inhparent = 'public.${PARENT_INDEX}'::regclass) AS attached
       FROM pg_inherits ih
       JOIN pg_class c ON c.oid = ih.inhrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_class ix ON ix.relname = left(c.relname, 40) || '_scope_syncversion_idx'
                            AND ix.relnamespace = c.relnamespace
       LEFT JOIN pg_index i ON i.indexrelid = ix.oid
      WHERE ih.inhparent = 'public.observation'::regclass
      ORDER BY c.relname DESC`,
  );
  let attached = 0;
  for (const p of parts) {
    if (p.attached) continue;
    const idx = `${p.name.slice(0, 40)}_scope_syncversion_idx`;
    const qualified = `${ident(p.schema)}.${ident(idx)}`;
    if (p.idx_exists && !p.idx_valid) {
      const building = await db.$queryRawUnsafe<Array<{ n: number }>>(
        `SELECT count(*)::int AS n FROM pg_stat_progress_create_index
          WHERE index_relid = ${qualified}::regclass::oid`,
      );
      if ((building[0]?.n ?? 0) > 0) continue;
      await db.$executeRawUnsafe(`DROP INDEX CONCURRENTLY IF EXISTS ${qualified}`);
    }
    await db.$executeRawUnsafe(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${ident(idx)}
         ON ${ident(p.schema)}.${ident(p.name)} ${INDEX_COLUMNS}`,
    );
    await db.$executeRawUnsafe(
      `ALTER INDEX public.${PARENT_INDEX} ATTACH PARTITION ${qualified}`,
    );
    attached += 1;
    log?.log(`observation delta index: built and attached ${p.name}`);
  }
  return attached;
}

/**
 * Worker-only: a minute after boot, and every six hours after that,
 * finish the delta index on every partition. Nothing to do once all are
 * attached, so a later pass is one cheap query.
 */
@Injectable()
export class ObservationSyncIndexWorker implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(ObservationSyncIndexWorker.name);
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit() {
    this.schedule(60_000);
  }

  onModuleDestroy() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private schedule(ms: number) {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.pass(), ms);
    this.timer.unref?.();
  }

  private async pass() {
    try {
      await runAsSystem('observation-sync-index', () => buildSyncVersionIndexes(this.prisma, this.log));
    } catch (err) {
      // For example a login that does not own the table. The index is an
      // optimisation; the delta read works without it.
      this.log.warn(`observation delta index: pass failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.schedule(6 * 60 * 60 * 1000);
  }
}
