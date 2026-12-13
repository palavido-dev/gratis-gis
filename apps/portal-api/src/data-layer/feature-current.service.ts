// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Keeps the feature_current table (migration 20261210100000) for every
// data layer: registers a layer, fills it from the log, checks it against
// a fresh derivation, and applies versions that were dated ahead and have
// come due. The triggers on observation keep a registered layer in step
// from then on; this service does the one-off and the catching up.
//
// Every statement here calls one of the gg_feature_current_* owner-rights
// functions, which refuse a layer the caller may not touch.
// Design: plan/current-features-design.md.

import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { parseIntEnv } from '../common/env.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { readV3Layers } from './read-v3-layers.js';

/**
 * Statement limit for one fill, repair or check, in ms. 0 lifts the limit.
 * A fill is one transaction, and a long one holds back the vacuum horizon
 * and makes the search index build wait, so the default is 30 minutes.
 */
const FILL_TIMEOUT_MS = parseIntEnv('FEATURE_CURRENT_FILL_TIMEOUT_MS', 30 * 60 * 1000, { min: 0 });
/** A layer is given up on after this many failed attempts. */
export const MAX_ATTEMPTS = 8;
/** How many times a failed check is followed by a repair and a new check. */
const REPAIR_ROUNDS = 3;
/**
 * A finished layer is checked against the log again after this long (ms),
 * oldest check first, one layer per worker pass. A mismatch clears the
 * check, so reads fall back to the log and the repair path runs.
 */
const RECHECK_AFTER_MS = parseIntEnv('FEATURE_CURRENT_RECHECK_MS', 4 * 60 * 60 * 1000, { min: 60_000 });
/** How long to wait for transactions that were already writing. */
const WRITER_WAIT_MS = 10 * 60 * 1000;

export type FeatureCurrentScopeResult = {
  scope: string;
  registered: boolean;
  filledRows: number;
  /** True when the table matched the log at the end. */
  verified: boolean;
  /** True when another worker holds the layer; nothing was done. */
  busy?: boolean;
};

export function layerScope(itemId: string, layerId: string): string {
  return `data_layer:${itemId}:${layerId}`;
}

@Injectable()
export class FeatureCurrentService {
  private readonly log = new Logger(FeatureCurrentService.name);

  /** Where the next forgetStale page starts (empty: the top). */
  private staleCursor = '';

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Register one layer (a no-op when it is), and when it has not been
   * filled and checked yet, fill it and check it. Safe to call again at
   * any point, including after a crash in the middle.
   */
  async reconcileScope(scope: string): Promise<FeatureCurrentScopeResult> {
    const reg = await this.prisma.$queryRaw<Array<{ r: boolean }>>`
      SELECT gg_feature_current_register(${scope}) AS r
    `;
    const registered = reg[0]?.r === true;
    const state = await this.prisma.$queryRaw<Array<{ ready: boolean; checked: boolean }>>`
      SELECT ready_at IS NOT NULL AS ready, checked_at IS NOT NULL AS checked
      FROM feature_current_scope WHERE scope = ${scope}
    `;
    const s = state[0];
    if (s?.ready === true && s.checked === true) {
      return { scope, registered, filledRows: 0, verified: true };
    }
    // The trigger saw the registry row only for transactions that began
    // after it was inserted. Wait for the ones that began earlier, then
    // fill, so none of their rows is missed.
    await this.waitForRunningWriters();
    const filledRows = await this.fill(scope);
    if (filledRows < 0) return { scope, registered, filledRows: 0, verified: false, busy: true };
    let same = await this.verify(scope);
    // A write that overlapped the fill (a tombstone whose trigger ran
    // before the fill inserted its feature, say). Wait for everything
    // that was running to end, make the table equal the log, then check
    // again in one snapshot. A repair can itself lose a narrow race with
    // a tombstone, so it gets a few goes.
    for (let i = 0; !same && i < REPAIR_ROUNDS; i++) {
      await this.waitForRunningWriters();
      const repaired = await this.repair(scope);
      if (repaired < 0) return { scope, registered, filledRows, verified: false, busy: true };
      same = await this.verify(scope);
    }
    return { scope, registered, filledRows, verified: same };
  }

  /** Reconcile every layer of one item. */
  async reconcileItem(itemId: string, layerIds: string[]): Promise<FeatureCurrentScopeResult[]> {
    const out: FeatureCurrentScopeResult[] = [];
    for (const id of layerIds) out.push(await this.reconcileScope(layerScope(itemId, id)));
    return out;
  }

  /**
   * Layers that have no finished table yet, up to a limit. Skips layers of
   * trashed or deleted items, layers still backing off after a failure
   * (a minute, doubling per failed attempt) and layers given up on.
   */
  async nextUnfinished(limit: number): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<Array<{ scope: string }>>`
      SELECT s.scope
      FROM feature_current_scope s
      JOIN item i ON i.id = substring(s.scope FROM 12 FOR 36)::uuid AND i.deleted_at IS NULL
      WHERE (s.ready_at IS NULL OR s.checked_at IS NULL)
        AND s.attempts < ${MAX_ATTEMPTS}
        AND (s.last_attempt_at IS NULL
             OR s.last_attempt_at + interval '1 minute' * power(2, s.attempts) <= now())
      ORDER BY s.scope
      LIMIT ${limit}
    `;
    return rows.map((r) => r.scope);
  }

  /** The finished layer whose last check is oldest and older than the recheck interval, if any. */
  async nextToRecheck(): Promise<string | null> {
    const rows = await this.prisma.$queryRaw<Array<{ scope: string }>>`
      SELECT s.scope
      FROM feature_current_scope s
      JOIN item i ON i.id = substring(s.scope FROM 12 FOR 36)::uuid AND i.deleted_at IS NULL
      WHERE s.ready_at IS NOT NULL
        AND s.checked_at IS NOT NULL
        AND s.checked_at <= now() - ${RECHECK_AFTER_MS} * interval '1 millisecond'
      ORDER BY s.checked_at
      LIMIT 1
    `;
    return rows[0]?.scope ?? null;
  }

  /**
   * Check one finished layer against the log again. A mismatch clears its
   * checked stamp (in the verify function), which sends dashboards back to
   * the log and puts the layer in the worker's unfinished list for repair.
   * Returns false on a mismatch.
   */
  async recheck(scope: string): Promise<boolean> {
    return this.verify(scope);
  }

  /** Layers the worker gave up on, with the last error, for the operator. */
  async givenUp(limit = 50): Promise<Array<{ scope: string; attempts: number; lastError: string | null }>> {
    const rows = await this.prisma.$queryRaw<Array<{ scope: string; attempts: number; last_error: string | null }>>`
      SELECT scope, attempts, last_error FROM feature_current_scope
      WHERE (ready_at IS NULL OR checked_at IS NULL) AND attempts >= ${MAX_ATTEMPTS}
      ORDER BY scope LIMIT ${limit}
    `;
    return rows.map((r) => ({ scope: r.scope, attempts: r.attempts, lastError: r.last_error }));
  }

  /** Give a layer the worker gave up on another go. True when it exists. */
  async reset(scope: string): Promise<boolean> {
    const r = await this.prisma.$queryRaw<Array<{ r: boolean }>>`SELECT gg_feature_current_reset(${scope}) AS r`;
    return r[0]?.r === true;
  }

  /** Remember how an attempt on a layer went (error null means it worked). */
  async noteAttempt(scope: string, error: string | null): Promise<void> {
    // The function returns void, which a query cannot read back, so it runs as a statement.
    await this.prisma.$executeRaw`SELECT gg_feature_current_note_attempt(${scope}, ${error})`;
  }

  /**
   * Forget layers whose item is gone or no longer lists them. Items in the
   * trash keep theirs (a restore needs them); purge removes them.
   */
  async forgetStale(limit = 500): Promise<string[]> {
    // Each call checks the next page of layers after the last one it saw,
    // and starts over from the top once it reaches the end, so a pass
    // covers every layer however many there are.
    const after = this.staleCursor;
    const rows = await this.prisma.$queryRaw<Array<{ scope: string; item_id: string | null; data: unknown }>>`
      SELECT s.scope, i.id::text AS item_id, i.data_json AS data
      FROM feature_current_scope s
      LEFT JOIN item i ON i.id = substring(s.scope FROM 12 FOR 36)::uuid
      WHERE s.scope > ${after}
      ORDER BY s.scope
      LIMIT ${limit}
    `;
    this.staleCursor = rows.length < limit ? '' : rows[rows.length - 1]!.scope;
    const gone: string[] = [];
    for (const r of rows) {
      let stale = r.item_id === null;
      if (!stale) {
        const layers = readV3Layers(r.data);
        const layerId = r.scope.slice(11 + 36 + 1);
        stale = layers !== null && !layers.some((l) => l.id === layerId);
      }
      if (!stale) continue;
      await this.prisma.$queryRaw`SELECT gg_feature_current_forget(${r.scope})`;
      gone.push(r.scope);
    }
    return gone;
  }

  /**
   * Register every layer of every live data-layer item that is not yet
   * registered, up to a limit. Returns the scopes registered; the fill
   * happens in reconcileScope on a later pass.
   */
  async registerMissing(limit: number): Promise<string[]> {
    const done = new Set(
      (await this.prisma.$queryRaw<Array<{ scope: string }>>`SELECT scope FROM feature_current_scope`).map(
        (r) => r.scope,
      ),
    );
    const added: string[] = [];
    const pageSize = 200;
    let after: string | undefined;
    for (;;) {
      const items = await this.prisma.item.findMany({
        where: { type: 'data_layer', deletedAt: null },
        select: { id: true, data: true },
        orderBy: { id: 'asc' },
        take: pageSize,
        ...(after ? { cursor: { id: after }, skip: 1 } : {}),
      });
      if (items.length === 0) break;
      for (const item of items) {
        for (const layer of readV3Layers(item.data) ?? []) {
          const scope = layerScope(item.id, layer.id);
          if (done.has(scope)) continue;
          await this.prisma.$queryRaw`SELECT gg_feature_current_register(${scope})`;
          added.push(scope);
          if (added.length >= limit) return added;
        }
      }
      after = items[items.length - 1]!.id;
    }
    return added;
  }

  /** Apply versions dated ahead that have come due, for every layer with any. */
  async promoteDue(limit = 50): Promise<number> {
    const due = await this.prisma.$queryRaw<Array<{ scope: string }>>`
      SELECT scope FROM feature_current_scope
      WHERE ready_at IS NOT NULL AND next_due IS NOT NULL AND next_due <= now()
      ORDER BY next_due
      LIMIT ${limit}
    `;
    let rows = 0;
    for (const { scope } of due) {
      const n = await this.prisma.$queryRaw<Array<{ n: bigint }>>`
        SELECT gg_feature_current_promote_due(${scope}) AS n
      `;
      rows += Number(n[0]?.n ?? 0);
    }
    return rows;
  }

  private txOptions(extra: object = {}) {
    return {
      maxWait: 10_000,
      timeout: FILL_TIMEOUT_MS > 0 ? FILL_TIMEOUT_MS + 10_000 : 24 * 60 * 60 * 1000,
      ...extra,
    };
  }

  private async fill(scope: string): Promise<number> {
    const t0 = Date.now();
    const n = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${FILL_TIMEOUT_MS}`);
      const r = await tx.$queryRaw<Array<{ n: bigint }>>`
        SELECT gg_feature_current_fill(${scope}) AS n
      `;
      return Number(r[0]?.n ?? 0);
    }, this.txOptions());
    if (Date.now() - t0 > 5 * 60 * 1000) {
      this.log.warn(`feature-current: ${scope} took ${Math.round((Date.now() - t0) / 1000)}s to fill`);
    }
    return n;
  }

  private async repair(scope: string): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${FILL_TIMEOUT_MS}`);
      const r = await tx.$queryRaw<Array<{ n: bigint }>>`
        SELECT gg_feature_current_repair(${scope}) AS n
      `;
      return Number(r[0]?.n ?? 0);
    }, this.txOptions());
  }

  /**
   * Compare the table with the log in one REPEATABLE READ snapshot, so the
   * derivation and the table read see the same moment and a write in
   * between cannot fail a table that is right. Retried once on a
   * serialization failure (the check updates the registry row).
   */
  private async verify(scope: string): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.verifyOnce(scope);
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (attempt === 0 && (code === 'P2034' || code === '40001')) continue;
        throw err;
      }
    }
  }

  private async verifyOnce(scope: string): Promise<boolean> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${FILL_TIMEOUT_MS}`);
        const r = await tx.$queryRaw<Array<{ same: boolean; log_rows: bigint; table_rows: bigint }>>`
          SELECT same, log_rows, table_rows FROM gg_feature_current_verify(${scope})
        `;
        const row = r[0];
        if (row?.same !== true) {
          this.log.warn(
            `feature-current: ${scope} differs from the log (log ${String(row?.log_rows)}, table ${String(row?.table_rows)})`,
          );
        }
        return row?.same === true;
      },
      this.txOptions({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }),
    );
  }

  /**
   * Wait for every transaction that was running when this was called to
   * end (assumes READ COMMITTED writers, as the search fill does).
   */
  private async waitForRunningWriters(): Promise<void> {
    const xmaxRows = await this.prisma.$queryRaw<Array<{ x: string }>>`
      SELECT pg_snapshot_xmax(pg_current_snapshot())::text AS x
    `;
    const x = xmaxRows[0]?.x;
    if (x === undefined) throw new Error('could not read the transaction snapshot');
    const deadline = Date.now() + WRITER_WAIT_MS;
    for (;;) {
      const okRows = await this.prisma.$queryRaw<Array<{ ok: boolean }>>`
        SELECT pg_snapshot_xmin(pg_current_snapshot())::text::bigint >= ${x}::bigint AS ok
      `;
      if (okRows[0]?.ok === true) return;
      if (Date.now() > deadline) throw new Error('timed out waiting for running transactions to end');
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}
