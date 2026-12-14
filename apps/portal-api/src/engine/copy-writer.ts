// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync } from 'node:fs';
import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';
import { from as copyFrom } from 'pg-copy-streams';
import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import type { Writable } from 'node:stream';

import { type Observation } from '@gratis-gis/engine';

import { isMultiTenant } from '../common/tenancy.js';
import { runAsOrg } from '../common/tenant-context.js';
import { TenantPool } from '../common/tenant-pool.js';

/** Advisory lock buckets per scope for the append de-dupe. A power of
 *  two so the bucket is a bit mask of the entity hash. */
export const APPEND_LOCK_BUCKETS = 64;

/**
 * COPY-based bulk writer for the observation table (#115 P3 + P9).
 *
 * Why this exists separately from EngineService.writeMany:
 *
 * The streaming-INSERT path through Prisma's $executeRawUnsafe goes
 * through the SQL parser, parameter binder, and protocol round-trip
 * for every batch. For an online write of one or two rows, that
 * overhead is a rounding error. For a million-row import, it's
 * minutes of wall clock spent in the pipe rather than the disk.
 *
 * `COPY ... FROM STDIN` is PostgreSQL's bulk-load wire protocol. We
 * stream rows as TEXT-format CSV-ish lines (tab separators, \\N for
 * null, geometry as EWKT so PostGIS parses on input) and the server
 * applies them with no per-row SQL parsing. Empirically 5-10x
 * faster than batched multi-row INSERTs for large imports.
 *
 * P9 worker-thread split: encoding observations to COPY lines
 * (per-coordinate EWKT, JSON.stringify on attrs, four regex passes
 * in escapeText) is CPU-bound. With everything on one thread the
 * GDAL feature pump and the COPY-stream writer were forced to wait
 * on the encoder. Moving the encoder to a worker_thread lets the
 * main thread keep pumping features and writing bytes while the
 * encoder works on the previous batch in parallel. On real-world
 * county-scale parcel imports (some polygons have 50000+ vertices)
 * this is roughly a 2x throughput win.
 *
 * Caveats:
 *   - We open a separate pg connection (pg-copy-streams needs the
 *     raw client; Prisma doesn't expose its underlying pool). The
 *     connection is short-lived: opened at the start of a job,
 *     closed at the end.
 *   - Geometry is encoded as EWKT (`SRID=4326;POINT (...)`),
 *     skipping ST_GeomFromGeoJSON entirely. PostGIS parses EWKT
 *     considerably faster than GeoJSON.
 *   - The `cell` h3 index is set null in the bulk path; #115 P4
 *     dropped the index that justified per-row computation.
 *   - This class does not touch derived-layer caches itself.
 *     bulkInsertFeatures calls notifySourceWrite once per batch it
 *     hands to the writer.
 */
export class CopyWriter {
  private pool: Pool;
  private client: PoolClient | null = null;
  private stream: Writable | null = null;
  /** First error the COPY stream reported. Kept because a stream
   *  emits 'error' once: a later write or wait would never hear it. */
  private streamError: Error | null = null;
  private rowCount = 0;
  private encoder: Worker | null = null;
  private nextRequestId = 0;
  private pending = new Map<
    number,
    { resolve: (lines: string) => void; reject: (err: Error) => void }
  >();

  /** The org this writer works for. Set in multi mode only. */
  private readonly orgId: string | undefined;

  /**
   * `options.orgId` is the org the import is for. In multi mode it is
   * required: this writer's own connection reads the layer's item row
   * (the append lock), and the item table is locked per org, so the
   * connection must carry the org's stamp (the same one the API's pool
   * writes). In single mode it is ignored and the pool is a plain one,
   * as before.
   */
  constructor(databaseUrl: string, options: { orgId?: string } = {}) {
    // Single-use pool sized to one connection. The worker's
    // job-lifecycle owns this writer and we don't need
    // concurrency. min=0 so the connection closes cleanly when
    // the pool ends.
    const config = {
      connectionString: databaseUrl,
      max: 1,
      min: 0,
    };
    if (isMultiTenant()) {
      if (!options.orgId) {
        throw new Error('CopyWriter needs the org id in multi mode: its connection must be stamped.');
      }
      this.orgId = options.orgId;
      this.pool = new TenantPool(config);
    } else {
      this.pool = new Pool(config);
    }
    // An idle client that loses its connection emits on the pool. An
    // 'error' event with no listener is thrown as an uncaught
    // exception, and the worker process has no handler for that.
    this.pool.on('error', () => {});
  }

  /**
   * Convenience for callers that need no pre-COPY work inside the
   * transaction: open it and immediately enter COPY mode. Callers
   * that must run statements in the same transaction first (the
   * replace-mode scoped delete) call `begin()`, then their
   * statements, then `beginCopy()` themselves. Once the COPY
   * starts, the connection can execute nothing else until it ends.
   */
  async start(): Promise<void> {
    await this.begin();
    this.beginCopy();
  }

  /** Open the connection and the transaction WITHOUT starting the
   *  COPY stream yet, leaving room for statements that must share
   *  the transaction (see `deleteScope`). Pair with `beginCopy()`. */
  async begin(): Promise<void> {
    // The checkout reads the tenant context, so ask for it inside the
    // org's context: the stamp then names this writer's org whatever
    // context the caller happens to be in.
    const orgId = this.orgId;
    this.client = orgId
      ? await runAsOrg(orgId, () => this.pool.connect())
      : await this.pool.connect();
    // pg-pool drops its own error listener while a client is checked
    // out, and this one is held for the whole import. Without a
    // listener a Postgres restart or a terminated backend mid-COPY
    // throws "Connection terminated unexpectedly" as an uncaught
    // exception and kills the whole worker process, every other job
    // with it. Record it instead so the job fails on its own.
    this.client.on('error', (err: unknown) => {
      this.streamError ??= err instanceof Error ? err : new Error(String(err));
    });
    // synchronous_commit stays ON. Turning it off let COMMIT return
    // before the WAL flush, so a power loss could drop a load the
    // job row later called succeeded, or leave rows behind a job
    // the reaper marked failed. County imports pay the fsync.
    await this.client.query('BEGIN');
    // The app role carries a 30s statement_timeout (migration
    // 20260518150000) to bound runaway API queries. A bulk import is
    // one COPY statement that runs as long as the whole file takes,
    // so any import over 30s was cancelled mid-load: a 467,947-row
    // shapefile stopped at its first batch (#573). Lift the limit for
    // this transaction only. The import is bounded by its own cancel
    // check and heartbeat, and SET LOCAL ends with the transaction,
    // so the pooled connection goes back with the role default.
    await this.client.query('SET LOCAL statement_timeout = 0');
    // The feature_current triggers take the online write locks unless this
    // flag is on. An import takes the layer item row after its COPY, and
    // online writes take the item row first and those locks second, so an
    // import holding them would deadlock with an edit (and a replace import
    // would hold every one through the whole COPY). Ends with the transaction.
    await this.client.query("SET LOCAL gg.feature_current_bulk = 'on'");
  }

  /**
   * Delete every observation row in `scope` on this writer's own
   * connection, inside the transaction the subsequent COPY joins.
   * Replace-mode imports run their truncate through here so a
   * failed or cancelled import rolls the delete back together with
   * the partial COPY, restoring the exact pre-import state. A
   * truncate committed in a separate transaction (the old shape)
   * left the layer EMPTY on failure: old rows deleted, new rows
   * rolled back.
   *
   * Only valid between `begin()` and `beginCopy()`: once the COPY
   * statement is issued the connection is in copy-in mode and
   * rejects ordinary queries.
   */
  async deleteScope(scope: string): Promise<void> {
    if (!this.client) {
      throw new Error('CopyWriter.deleteScope called before begin().');
    }
    if (this.stream) {
      throw new Error(
        'CopyWriter.deleteScope called after beginCopy(); the COPY stream owns the connection now.',
      );
    }
    await this.client.query('DELETE FROM observation WHERE scope = $1', [
      scope,
    ]);
    // The stored search values of those rows go with them. The write
    // trigger fills the table again as the new rows arrive.
    await this.client.query('DELETE FROM feature_search WHERE scope = $1', [
      scope,
    ]);
  }

  /** Latest live entity ids in `scope`. Call before `deleteScope` on
   *  a replace so the commit can write tombstones for entities the
   *  new file does not contain. Invalid once COPY has started. */
  async liveEntityIds(scope: string): Promise<string[]> {
    const result = await this.query<{ entity: string }>(
      `SELECT entity::text AS entity
       FROM (
         SELECT DISTINCT ON (entity) entity, kind
         FROM observation
         WHERE scope = $1
         ORDER BY entity, valid_from DESC, tx_time DESC, id DESC
       ) latest
       WHERE kind <> 'delete'`,
      [scope],
    );
    return result.rows.map((row) => row.entity);
  }

  /** Ordinary SQL on this writer's connection. Only between `begin`
   *  and `beginCopy`, and again after `sealCopy` until `commit`.
   *  The COPY stream owns the connection in between. */
  async query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params: unknown[] = [],
  ): Promise<QueryResult<T>> {
    if (!this.client) {
      throw new Error('CopyWriter.query called without a connection.');
    }
    if (this.stream) {
      throw new Error('CopyWriter.query called while COPY is open.');
    }
    return this.client.query<T>(sql, params);
  }

  /** Issue the COPY statement and spawn the encoder worker. After
   *  this the connection is dedicated to the COPY until `end()` or
   *  `abort()`. */
  beginCopy(): void {
    if (!this.client) {
      throw new Error('CopyWriter.beginCopy called before begin().');
    }
    const sql =
      'COPY observation (' +
      [
        'id',
        'tx_time',
        'valid_from',
        'valid_to',
        'scope',
        'entity',
        'kind',
        'attrs',
        'geom',
        'cell',
        'author_sub',
        'source',
        'parents',
      ].join(', ') +
      ') FROM STDIN WITH (FORMAT text)';
    this.stream = this.client.query(copyFrom(sql)) as unknown as Writable;
    // Listen for the whole life of the stream. Postgres refusing a row
    // (a value too long, bad geometry text) destroys the stream with an
    // error, often while nothing is waiting on it. Without this the
    // next write returned false and writeBatch waited for a drain that
    // never came: an import sat at its first batch forever (#573).
    this.stream.on('error', (err: unknown) => {
      this.streamError ??= err instanceof Error ? err : new Error(String(err));
    });
    // The compiled image has copy-encoder.worker.js beside this file.
    // A test run from the TypeScript source does not, so it loads the
    // .ts file with the type stripper. The worker has no other imports.
    const compiled = join(__dirname, 'copy-encoder.worker.js');
    const script = existsSync(compiled)
      ? compiled
      : join(__dirname, 'copy-encoder.worker.ts');
    this.encoder = new Worker(script, {
      execArgv: script.endsWith('.ts') ? ['--experimental-strip-types'] : [],
    });
    this.encoder.on('message', (msg: EncoderMessage) => {
      const slot = this.pending.get(msg.id);
      if (!slot) return;
      this.pending.delete(msg.id);
      if (msg.type === 'encoded') slot.resolve(msg.lines);
      else slot.reject(new Error(msg.message));
    });
    this.encoder.on('error', (err: unknown) => {
      // Fail every in-flight request; the worker is unrecoverable.
      // @types/node 25 tightened Worker.on('error') to typed-unknown;
      // wrap non-Error rejections so each slot resolves with the
      // shape its Promise consumers expect.
      const reason =
        err instanceof Error ? err : new Error(String(err));
      for (const [id, slot] of this.pending) {
        slot.reject(reason);
        this.pending.delete(id);
      }
    });
  }

  /**
   * Encode a batch of observations on the worker_thread and stream
   * the resulting COPY lines to the server. Backpressure-aware: if
   * the COPY stream's outgoing buffer is full we await the drain
   * event before resolving so the caller pauses GDAL until Postgres
   * has consumed enough bytes.
   *
   * Use this instead of calling write() per-row when you have a
   * batch in hand (every bulk import path does). One postMessage()
   * to encode 2000 rows beats 2000 round-trips.
   */
  async writeBatch(batch: Observation[]): Promise<void> {
    if (!this.stream || !this.encoder) {
      throw new Error('CopyWriter.writeBatch called before start().');
    }
    if (batch.length === 0) return;
    const id = this.nextRequestId;
    this.nextRequestId += 1;
    const lines = await new Promise<string>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      // postMessage clones the batch. Date objects survive the
      // structured clone; nested attrs/source/geom are plain JSON
      // shapes. Send the batch in a single message so the worker
      // does only one parse/encode loop.
      this.encoder!.postMessage({
        type: 'encode',
        id,
        batch: batch.map((obs) => ({
          id: obs.id,
          txTime: obs.txTime,
          validFrom: obs.validFrom,
          validTo: obs.validTo,
          scope: obs.scope,
          entity: obs.entity,
          kind: obs.kind,
          attrs: obs.attrs,
          geom: obs.geom,
          cell: obs.cell ?? null,
          author: { sub: obs.author.sub, displayName: obs.author.displayName },
          source: obs.source,
          parents: obs.parents,
        })),
      });
    });
    const stream = this.stream;
    this.throwIfBroken(stream);
    this.rowCount += batch.length;
    const ok = stream.write(lines);
    if (!ok) {
      // The COPY stream's buffer is full -- wait for the consumer
      // (the pg socket) to drain before we let the caller queue
      // more. Without this, large bursts grow the in-process
      // buffer unboundedly. A stream that errors or closes instead
      // never drains, so those end the wait too.
      await this.settle(stream, 'drain');
    }
    this.throwIfBroken(stream);
  }

  /** Throw the stream's error, or a plain one if it closed without. */
  private throwIfBroken(stream: Writable): void {
    if (this.streamError) throw this.streamError;
    if (stream.destroyed) {
      throw new Error('The COPY stream closed before the import finished.');
    }
  }

  /** Wait for `event`, or reject when the stream errors or closes. */
  private settle(stream: Writable, event: 'drain' | 'finish'): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        stream.off(event, onEvent);
        stream.off('error', onFail);
        stream.off('close', onFail);
      };
      const onEvent = () => {
        cleanup();
        resolve();
      };
      const onFail = () => {
        cleanup();
        reject(
          this.streamError ??
            new Error('The COPY stream closed before the import finished.'),
        );
      };
      stream.on(event, onEvent);
      stream.on('error', onFail);
      stream.on('close', onFail);
      // It may already have failed before we started listening.
      if (this.streamError || stream.destroyed) onFail();
    });
  }

  /**
   * Per-row write kept for compatibility with code paths that
   * stream observations one at a time (single-row online writes
   * never use this writer in practice, but the signature stays so
   * a future caller can add a row without batching). Internally
   * just a one-element batch.
   */
  async write(obs: Observation): Promise<void> {
    await this.writeBatch([obs]);
  }

  /**
   * Finish the COPY stream and leave the transaction open so the
   * caller can delete duplicate appends before commit. A partial
   * stream that throws never reaches here; abort() destroys the
   * connection and Postgres rolls the transaction back.
   */
  async sealCopy(): Promise<void> {
    if (!this.stream || !this.client) {
      throw new Error('CopyWriter.sealCopy called before start().');
    }
    const stream = this.stream;
    this.throwIfBroken(stream);
    const finished = this.settle(stream, 'finish');
    stream.end();
    await finished;
    this.stream = null;
    if (this.encoder) {
      await this.encoder.terminate();
      this.encoder = null;
    }
  }

  /**
   * Remove create rows this transaction just inserted when they are
   * not the first live observation for that entity.
   *
   * Only rows whose xmin is this transaction's xid are eligible.
   * `pg_current_xact_id()::xid` stays equal to xmin after the
   * 32-bit xid counter wraps. `xmin::text::bigint = txid_current()`
   * does not: txid_current() keeps the epoch. Committed
   * history, updates, deletes, other scopes, and duplicates that
   * were already stored are left alone. A create after a committed
   * delete is kept. Two creates for a new entity in this load keep
   * the earliest. Advisory locks on the entity buckets we just wrote
   * make a concurrent append of the same entity wait, then see the
   * winner's commit. At most APPEND_LOCK_BUCKETS locks are taken.
   *
   * Lock order: the layer's item row (FOR UPDATE) first, then the
   * bucket locks in ascending key order. API edits that go through
   * the item row lock take it first too, then their own per-entity
   * advisory keys, so both sides queue on the item row before any
   * advisory lock and cannot wait on each other in a cycle. The
   * bucket keys use their own namespace, so they never collide with
   * the API's per-entity keys. Pass `itemId` whenever the scope
   * belongs to an item; leaving it out skips the row lock.
   */
  async dropDuplicateAppendCreates(
    scope: string,
    itemId?: string,
  ): Promise<number> {
    if (!this.client) {
      throw new Error(
        'CopyWriter.dropDuplicateAppendCreates called without a connection.',
      );
    }
    if (this.stream) {
      throw new Error(
        'CopyWriter.dropDuplicateAppendCreates called while COPY is open.',
      );
    }
    if (itemId) {
      const locked = await this.client.query(
        'SELECT 1 FROM item WHERE id = $1::uuid FOR UPDATE',
        [itemId],
      );
      // The row is the org's own, so it is always visible to a stamped
      // connection. Seeing none means the lock was not taken (an
      // unstamped connection reads no item under the row-level lock);
      // going on would run the append without it.
      if (this.orgId && locked.rowCount === 0) {
        throw new Error('CopyWriter could not lock the layer item for the append.');
      }
    }
    // One advisory lock per entity bucket, not per entity. Postgres
    // keeps advisory locks in the shared lock table, which holds about
    // max_locks_per_transaction x max_connections entries (6,400 by
    // default) for the whole server. A per-entity lock made a 20k
    // feature append fail with "out of shared memory". Two appends
    // that write the same entity share its bucket in this scope, so
    // the later one still waits and then sees the first one's commit;
    // unrelated entities in one bucket just wait too. Keys are taken
    // in ascending order so two appends cannot deadlock on each other.
    await this.client.query(
      `SELECT pg_advisory_xact_lock(k)
       FROM (
         SELECT DISTINCT hashtextextended(
           'append-dedupe|' || $1::text || '|' ||
             (hashtextextended(entity::text, 0) & $2::bigint)::text,
           0
         ) AS k
         FROM observation
         WHERE scope = $1
           AND kind = 'create'
           AND xmin = pg_current_xact_id()::xid
         ORDER BY 1
       ) locks`,
      [scope, APPEND_LOCK_BUCKETS - 1],
    );
    const result = await this.client.query(
      `DELETE FROM observation AS fresh
       WHERE fresh.scope = $1
         AND fresh.kind = 'create'
         AND fresh.xmin = pg_current_xact_id()::xid
         AND (
           EXISTS (
             SELECT 1
             FROM (
               SELECT prev.kind
               FROM observation AS prev
               WHERE prev.scope = fresh.scope
                 AND prev.entity = fresh.entity
                 AND prev.xmin IS DISTINCT FROM pg_current_xact_id()::xid
               ORDER BY prev.valid_from DESC, prev.tx_time DESC, prev.id DESC
               LIMIT 1
             ) prior
             WHERE prior.kind <> 'delete'
           )
           OR EXISTS (
             SELECT 1
             FROM observation AS sibling
             WHERE sibling.scope = fresh.scope
               AND sibling.entity = fresh.entity
               AND sibling.kind = 'create'
               AND sibling.xmin = pg_current_xact_id()::xid
               AND sibling.id <> fresh.id
               AND (sibling.tx_time, sibling.id) < (fresh.tx_time, fresh.id)
           )
         )
       RETURNING fresh.entity`,
      [scope],
    );
    const removed = result.rowCount ?? 0;
    if (removed > 0) {
      // The insert trigger already ran for the rows just removed, so a
      // feature that kept an older version may now hold the removed row's
      // search values. Re-derive them from what is left. A correction, so
      // no version guard.
      const entities = [...new Set(result.rows.map((r: { entity: string }) => r.entity))];
      await this.client.query(
        `DELETE FROM public.feature_search WHERE scope = $1 AND entity = ANY($2::uuid[])`,
        [scope, entities],
      );
      await this.client.query(
        `INSERT INTO public.feature_search (scope, entity, field, value, valid_from, tx_time, obs_id)
         SELECT l.scope, l.entity, f.field, l.attrs ->> f.field, l.valid_from, l.tx_time, l.id
         FROM (
           SELECT DISTINCT ON (entity) id, scope, entity, kind, attrs, valid_from, tx_time
           FROM observation
           WHERE scope = $1 AND entity = ANY($2::uuid[])
           ORDER BY entity, valid_from DESC, tx_time DESC, id DESC
         ) l
         JOIN (SELECT field FROM public.feature_search_field WHERE scope = $1 GROUP BY field) f ON true
         WHERE l.kind <> 'delete' AND l.attrs ->> f.field IS NOT NULL
         ON CONFLICT (scope, entity, field) DO UPDATE
           SET value = EXCLUDED.value,
               valid_from = EXCLUDED.valid_from,
               tx_time = EXCLUDED.tx_time,
               obs_id = EXCLUDED.obs_id
           WHERE (feature_search.valid_from, feature_search.tx_time, feature_search.obs_id)
                 <= (EXCLUDED.valid_from, EXCLUDED.tx_time, EXCLUDED.obs_id)`,
        [scope, entities],
      );
    }
    return removed;
  }

  async commit(): Promise<number> {
    if (!this.client) {
      throw new Error('CopyWriter.commit called without a connection.');
    }
    if (this.stream) {
      throw new Error('CopyWriter.commit called while COPY is open.');
    }
    await this.client.query('COMMIT');
    this.client.release();
    this.client = null;
    return this.rowCount;
  }

  /** Seal the stream and commit. Callers that must run SQL after
   *  the stream use `sealCopy` and `commit` themselves. */
  async end(): Promise<number> {
    await this.sealCopy();
    return this.commit();
  }

  /** Abort the in-flight COPY and roll back. Call from a finally
   *  branch when the caller throws mid-write so the connection
   *  isn't leaked back to the pool with an open transaction.
   *
   *  Does NOT issue a ROLLBACK on this connection. Once `beginCopy`
   *  has run the connection is in copy-in mode, and a plain query
   *  (ROLLBACK) hangs forever: the server is waiting for COPY data or
   *  a copy-end, not SQL. A bad-file replace import (streamLayerFromPath
   *  throws immediately after beginCopy, with zero rows written) hit
   *  exactly this and left an uncommitted scope-delete transaction
   *  open on the server. Instead we destroy the connection; Postgres
   *  rolls the open transaction back on the disconnect, which can
   *  never hang. Connection reuse does not matter on an abort. */
  async abort(): Promise<void> {
    // Tear the COPY stream down first (best-effort) so nothing keeps
    // writing into a socket we are about to drop.
    if (this.stream) {
      // Destroying the socket emits 'error' on the next tick. Without
      // a listener that becomes an unhandled error and can take the
      // worker down after a cancel that already rolled back.
      this.stream.on('error', () => {});
      try {
        this.stream.destroy();
      } catch {
        /* already torn down */
      }
      this.stream = null;
    }
    if (this.client) {
      this.client.on('error', () => {});
      try {
        // Passing a truthy value destroys the client instead of
        // returning it to the pool; the disconnect rolls back the
        // transaction server-side.
        this.client.release(true);
      } catch {
        /* best effort */
      }
      this.client = null;
    }
    this.stream = null;
    if (this.encoder) {
      try {
        await this.encoder.terminate();
      } catch {
        /* best effort */
      }
      this.encoder = null;
    }
  }

  /** Tear down the pool when the worker is done with this writer.
   *  Important so process shutdown doesn't hang on an open pool. */
  async close(): Promise<void> {
    await this.pool.end();
  }
}

type EncoderMessage =
  | { type: 'encoded'; id: number; lines: string }
  | { type: 'error'; id: number; message: string };
