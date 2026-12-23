// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Client } from 'pg';

import { currentOwnerDatabaseUrl, libpqUrl } from '../prisma/owner-connection.js';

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

type Db = { query(sql: string): Promise<{ rows: any[] }> }; // eslint-disable-line @typescript-eslint/no-explicit-any

/** One lock for the whole job, so two workers never build or attach at once. */
export const ADVISORY_LOCK_KEY = 7_204_001_155; // arbitrary, unique in this code base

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
 * `db` must be ONE dedicated connection of the table owner (not the
 * Prisma pool): a session advisory lock keeps two workers from building
 * at once, and the app roles carry a 30 s statement_timeout that would
 * cancel a long build. This function sets the timeout off on that
 * connection itself. Returns how many partitions it attached, or null
 * when another worker holds the lock.
 */
export async function buildSyncVersionIndexes(
  db: Db,
  log?: { log(m: string): void; warn(m: string): void },
): Promise<number | null> {
  // A long build must not be cancelled by the role's statement_timeout,
  // and a build waits as long as it needs for older transactions. Set
  // first, so even the lock query below runs without the role's limit.
  await db.query('SET statement_timeout = 0');
  await db.query('SET lock_timeout = 0');
  const locked = await db.query(`SELECT pg_try_advisory_lock(${ADVISORY_LOCK_KEY}) AS got`);
  if (!locked.rows[0]?.got) return null;
  try {
    return await buildAll(db, log);
  } finally {
    await db.query(`SELECT pg_advisory_unlock(${ADVISORY_LOCK_KEY})`).catch(() => undefined);
  }
}

async function buildAll(
  db: Db,
  log?: { log(m: string): void; warn(m: string): void },
): Promise<number> {
  const parent = await db.query(
    `SELECT to_regclass('public.${PARENT_INDEX}') IS NOT NULL AS ok`,
  );
  if (!parent.rows[0]?.ok) return 0;
  const { rows: parts } = (await db.query(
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
  )) as { rows: Part[] };
  let attached = 0;
  for (const p of parts) {
    if (p.attached) continue;
    const idx = `${p.name.slice(0, 40)}_scope_syncversion_idx`;
    const qualified = `${ident(p.schema)}.${ident(idx)}`;
    try {
      if (p.idx_exists && !p.idx_valid) {
        const building = await db.query(
          `SELECT count(*)::int AS n FROM pg_stat_progress_create_index
            WHERE index_relid = ${qualified}::regclass::oid`,
        );
        if ((building.rows[0]?.n ?? 0) > 0) continue;
        await withShortLockWait(db, () => db.query(`DROP INDEX CONCURRENTLY IF EXISTS ${qualified}`));
      }
      await db.query(
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${ident(idx)}
           ON ${ident(p.schema)}.${ident(p.name)} ${INDEX_COLUMNS}`,
      );
      // ATTACH and DROP queue behind maintenance if they wait long, and
      // everything behind them queues too. Give up after a few seconds
      // and try again on the next pass.
      await withShortLockWait(db, () =>
        db.query(`ALTER INDEX public.${PARENT_INDEX} ATTACH PARTITION ${qualified}`),
      );
      attached += 1;
      log?.log(`observation delta index: built and attached ${p.name}`);
    } catch (err) {
      log?.warn(
        `observation delta index: ${p.name} not finished, will retry: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return attached;
}

async function withShortLockWait<T>(db: Db, fn: () => Promise<T>): Promise<T> {
  await db.query("SET lock_timeout = '5s'");
  try {
    return await fn();
  } finally {
    await db.query('SET lock_timeout = 0');
  }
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
      // A dedicated connection as the table owner (CREATE INDEX needs it;
      // in multi mode DATABASE_URL is the restricted app login), with no
      // statement timeout. A session advisory lock needs one connection.
      const client = new Client({
        connectionString: libpqUrl(currentOwnerDatabaseUrl()),
        options: '-c statement_timeout=0 -c lock_timeout=0',
      });
      await client.connect();
      try {
        await buildSyncVersionIndexes(client, this.log);
      } finally {
        await client.end().catch(() => undefined);
      }
    } catch (err) {
      // For example a login that does not own the table. The index is an
      // optimisation; the delta read works without it.
      this.log.warn(`observation delta index: pass failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.schedule(6 * 60 * 60 * 1000);
  }
}
