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

import { parseIntEnv } from '../common/env.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { readV3Layers } from './read-v3-layers.js';

/** Statement limit for one fill or check, in ms. 0 lifts the limit. */
const FILL_TIMEOUT_MS = parseIntEnv('FEATURE_CURRENT_FILL_TIMEOUT_MS', 0, { min: 0 });
/** How long to wait for transactions that were already writing. */
const WRITER_WAIT_MS = 10 * 60 * 1000;

export type FeatureCurrentScopeResult = {
  scope: string;
  registered: boolean;
  filledRows: number;
  /** True when the table matched the log at the end. */
  verified: boolean;
};

export function layerScope(itemId: string, layerId: string): string {
  return `data_layer:${itemId}:${layerId}`;
}

@Injectable()
export class FeatureCurrentService {
  private readonly log = new Logger(FeatureCurrentService.name);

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
    let same = await this.verify(scope);
    if (!same) {
      // One more pass: a write that landed during the fill.
      await this.fill(scope);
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

  /** Every data layer in the install that has no finished table yet, up to a limit. */
  async nextUnfinished(limit: number, skip: ReadonlySet<string> = new Set()): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<Array<{ scope: string }>>`
      SELECT scope FROM feature_current_scope
      WHERE ready_at IS NULL OR checked_at IS NULL
      ORDER BY scope
      LIMIT ${limit + skip.size}
    `;
    return rows.map((r) => r.scope).filter((s) => !skip.has(s)).slice(0, limit);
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

  private async fill(scope: string): Promise<number> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${FILL_TIMEOUT_MS}`);
        const r = await tx.$queryRaw<Array<{ n: bigint }>>`
          SELECT gg_feature_current_fill(${scope}) AS n
        `;
        return Number(r[0]?.n ?? 0);
      },
      { maxWait: 10_000, timeout: FILL_TIMEOUT_MS > 0 ? FILL_TIMEOUT_MS + 10_000 : 24 * 60 * 60 * 1000 },
    );
  }

  private async verify(scope: string): Promise<boolean> {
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
      { maxWait: 10_000, timeout: FILL_TIMEOUT_MS > 0 ? FILL_TIMEOUT_MS + 10_000 : 24 * 60 * 60 * 1000 },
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
