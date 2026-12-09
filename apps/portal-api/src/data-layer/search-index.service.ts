// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service.js';
import { parseIntEnv } from '../common/env.js';
import { runAsSystem } from '../common/tenant-context.js';
import type { DataLayerLayerShape } from './tables.service.js';
import { readV3Layers } from './read-v3-layers.js';
import { dropObservationIndex } from './observation-ddl.js';

/**
 * Attribute search for data_layer layers: which fields are searchable
 * and the table that makes them fast.
 *
 * Search used to build one partial trigram index per layer and field on
 * the shared, partitioned `observation` table. That does not hold up with
 * many orgs on one database: a build scans every partition and holds a lock
 * that stalls feature writes for every org, and each index lives on every
 * partition for good, so the count of indexes grows with layers x fields x
 * months. Postgres also refuses CREATE INDEX CONCURRENTLY on a partitioned
 * parent, and the owner-rights functions run inside a transaction where it
 * cannot run at all, so the lock could not be avoided there.
 *
 * Search now lives in a plain table (migration 20261209100000):
 *
 *   feature_search_field(scope, field, ready_at)  the fields that are searchable
 *   feature_search(scope, entity, field, value)   the latest value of each
 *
 * with ONE trigram GIN index on (scope, value). An AFTER INSERT trigger on
 * `observation` keeps it in step on every write, so turning a field on or
 * off is rows, not DDL, and never blocks a writer. DataLayerEngine.
 * searchFeatures reads candidates from it once a field's fill has finished
 * (`ready_at`), then re-checks them against the layer's real latest row as
 * before. Until then, or for a field that is not registered, it falls back
 * to scanning the scope, so a layer is never left unsearchable.
 *
 * Filling a field (the only slow step) goes in this order, which is what
 * keeps a match from going missing:
 *
 *   1. insert the registry row (committed), so the trigger starts
 *      maintaining the field for every write that begins after this;
 *   2. wait until every transaction that was already running has ended,
 *      because its trigger did not see the registry row and its rows may
 *      not be visible to the fill yet;
 *   3. fill from the latest version of every feature in one INSERT ...
 *      SELECT (plain MVCC reads and row inserts, no table lock), where an
 *      older version never overwrites a newer one;
 *   4. set `ready_at`.
 *
 * Step 2 assumes writers use READ COMMITTED (the default), where the trigger's
 * lookup takes a fresh snapshot per statement.
 *
 * Legacy: layers indexed before this change have idx_ggs_* partial indexes
 * on `observation`. A reconcile pass drops them, through the owner-rights
 * function gg_drop_observation_index, once the layer's fill is ready. No new
 * ones are ever built (the create function stays for the geocoder).
 *
 * Run-time statements here touch only the two small tables, which the app
 * role may write (default privileges, like feature_oid). Field names are
 * bound parameters, never part of SQL text.
 */

/** Result of one reconcile pass, shaped like the geocoder's
 *  rebuildIndexes result so admin surfaces can render both the
 *  same way. */
export interface SearchIndexReconcileResult {
  created: string[];
  kept: string[];
  dropped: string[];
  /** Broken (invalid) indexes that were dropped before recreate. */
  droppedInvalid: string[];
  /** Fields we refused to index, with the reason (unsafe name). */
  skippedFields: Array<{ scope: string; field: string; reason: string }>;
}

/** Org-wide build result for the housekeeping action. */
export interface SearchIndexBuildResult extends SearchIndexReconcileResult {
  scannedItems: number;
  /** Layers that declare at least one searchable field. */
  indexedLayers: number;
  /** Indexes whose scope no longer maps to any data_layer layer
   *  anywhere in the portal (deleted item / removed layer). */
  orphansDropped: string[];
  durationMs: number;
}

/**
 * Statement timeout for one index build. The app role's 30 s default
 * cancels a build on a layer of about a million rows, and the file
 * header quotes 30 to 60 s per field there. Ten minutes by default;
 * 0 means no limit.
 */
const INDEX_BUILD_TIMEOUT_MS = parseIntEnv(
  'SEARCH_INDEX_BUILD_TIMEOUT_MS',
  10 * 60 * 1000,
);

/**
 * Caps on how many searchable fields get filled (06-5). Each field
 * stores one row per feature in feature_search and adds to every write
 * to the layer, so an org marking dozens of fields searchable would pay
 * for it on every edit. Fields past a cap are reported as skipped, with
 * the cap as the reason, and keep working through the slower unindexed
 * scan.
 */
export const MAX_INDEXED_FIELDS_PER_LAYER = 8;
export const MAX_INDEXED_FIELDS_PER_ORG = 100;

/** Shared countdown for the per-org cap across one build pass. */
interface FieldBudget {
  remaining: number;
}

@Injectable()
export class DataLayerSearchIndexService {
  private readonly log = new Logger(DataLayerSearchIndexService.name);

  /**
   * Name prefix of the legacy per-layer indexes: idx_ggs_<16 hex md5 of
   * the scope>_<16 hex md5 of the field>. Nothing creates them any more;
   * they are only found and dropped.
   */
  static readonly INDEX_NAME_PREFIX = 'idx_ggs';

  /** Everything we ever create matches this; everything we ever
   *  drop must match it too (same trust-boundary re-validation the
   *  geocoder does before interpolating a name into DDL). */
  static readonly INDEX_NAME_RE = /^idx_ggs_[a-f0-9]{16}_[a-f0-9]{16}$/;

  constructor(private readonly prisma: PrismaService) {}

  // ===============================================================
  // Pure name helpers (unit-tested verbatim)
  // ===============================================================

  static scopeHash(scope: string): string {
    return createHash('md5').update(scope, 'utf8').digest('hex').slice(0, 16);
  }

  static fieldHash(field: string): string {
    return createHash('md5').update(field, 'utf8').digest('hex').slice(0, 16);
  }

  /** Name of the legacy partial index of a layer field (no longer built). */
  static indexName(scope: string, field: string): string {
    return `${this.INDEX_NAME_PREFIX}_${this.scopeHash(scope)}_${this.fieldHash(field)}`;
  }

  /**
   * Field names are bound parameters now, never part of SQL text, so
   * only an empty or oversized name is refused. Returns null when fine,
   * else the human-readable reason (surfaced in the reconcile result).
   */
  static unsafeFieldReason(field: string): string | null {
    if (field.length === 0) return 'empty field name';
    if (field.length > 200) return 'field name longer than 200 characters';
    return null;
  }

  // ===============================================================
  // Reconcile one item's layers
  // ===============================================================

  /**
   * Bring the physical indexes for one data_layer item in line with
   * its declared schema: an index per (layer, searchable field),
   * nothing else under the item's scope prefixes. Idempotent; safe
   * to re-run any time. Drops cover both "field unmarked" and
   * "field removed": anything under a layer's scope hash that the
   * current schema no longer wants goes away.
   */
  async reconcileItem(
    itemId: string,
    layers: DataLayerLayerShape[],
    budget: FieldBudget = { remaining: MAX_INDEXED_FIELDS_PER_ORG },
  ): Promise<SearchIndexReconcileResult> {
    const out: SearchIndexReconcileResult = {
      created: [],
      kept: [],
      dropped: [],
      droppedInvalid: [],
      skippedFields: [],
    };
    for (const layer of layers) {
      const scope = `data_layer:${itemId}:${layer.id}`;
      await this.reconcileScope(scope, layer, out, budget);
    }
    return out;
  }

  private async reconcileScope(
    scope: string,
    layer: DataLayerLayerShape,
    out: SearchIndexReconcileResult,
    budget: FieldBudget,
  ): Promise<void> {
    const desired = new Set<string>();
    let layerCount = 0;
    for (const f of layer.fields ?? []) {
      if (f.searchable !== true) continue;
      if (layerCount >= MAX_INDEXED_FIELDS_PER_LAYER) {
        out.skippedFields.push({
          scope,
          field: f.name,
          reason: `over the limit of ${MAX_INDEXED_FIELDS_PER_LAYER} indexed search fields per layer`,
        });
        continue;
      }
      if (budget.remaining <= 0) {
        out.skippedFields.push({
          scope,
          field: f.name,
          reason: `over the limit of ${MAX_INDEXED_FIELDS_PER_ORG} indexed search fields per organization`,
        });
        continue;
      }
      const reason = DataLayerSearchIndexService.unsafeFieldReason(f.name);
      if (reason !== null) {
        this.log.warn(
          `search-index: not indexing field in scope ${scope}: ${reason}`,
        );
        out.skippedFields.push({ scope, field: f.name, reason });
        continue;
      }
      layerCount += 1;
      budget.remaining -= 1;
      desired.add(f.name);
    }

    const registered = await this.prisma.$queryRaw<
      Array<{ field: string; ready: boolean }>
    >`
      SELECT field, ready_at IS NOT NULL AS ready
      FROM feature_search_field
      WHERE scope = ${scope}
    `;
    const have = new Map(registered.map((r) => [r.field, r.ready]));

    // Fields no longer searchable (or renamed: old name dropped here, new
    // name filled below). The registry row goes first so the trigger stops
    // adding rows before they are cleared.
    for (const field of have.keys()) {
      if (desired.has(field)) continue;
      await this.prisma.$executeRaw`
        DELETE FROM feature_search_field WHERE scope = ${scope} AND field = ${field}
      `;
      await this.prisma.$executeRaw`
        DELETE FROM feature_search WHERE scope = ${scope} AND field = ${field}
      `;
      out.dropped.push(`${scope}:${field}`);
    }

    // Fill what is missing or was interrupted before it finished.
    let allReady = true;
    for (const field of desired) {
      const key = `${scope}:${field}`;
      if (have.get(field) === true) {
        out.kept.push(key);
        continue;
      }
      try {
        await this.fillField(scope, field);
      } catch (err) {
        // One slow or failed fill must not abort the whole pass and leave
        // every later layer unfilled. The registry row stays, so the
        // trigger keeps the field current, and the next pass finishes it.
        const reason = `search fill failed: ${
          err instanceof Error ? err.message : String(err)
        }`;
        this.log.warn(`search-index: ${key}: ${reason}`);
        out.skippedFields.push({ scope, field, reason });
        allReady = false;
        continue;
      }
      out.created.push(key);
      this.log.log(`search-index: filled ${key}`);
    }

    // Retire the old per-layer indexes on the shared table, but only once
    // search no longer depends on them.
    if (allReady) {
      await this.dropLegacyIndexes(scope, out);
    }
  }

  /**
   * Register one field and fill it from the layer's latest versions. Safe
   * to re-run; see the file header for why the steps run in this order.
   */
  private async fillField(scope: string, field: string): Promise<void> {
    await this.prisma.$executeRaw`
      INSERT INTO feature_search_field (scope, field)
      VALUES (${scope}, ${field})
      ON CONFLICT (scope, field) DO NOTHING
    `;
    await this.waitForRunningWriters();
    await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(
          `SET LOCAL statement_timeout = ${INDEX_BUILD_TIMEOUT_MS}`,
        );
        await tx.$executeRaw`
          INSERT INTO feature_search AS fs (scope, entity, field, value, valid_from, tx_time, obs_id)
          SELECT l.scope, l.entity, ${field}, l.attrs ->> ${field}, l.valid_from, l.tx_time, l.id
          FROM (
            SELECT DISTINCT ON (entity) id, scope, entity, kind, attrs, valid_from, tx_time
            FROM observation
            WHERE scope = ${scope}
            ORDER BY entity, valid_from DESC, tx_time DESC, id DESC
          ) l
          WHERE l.kind <> 'delete' AND l.attrs ->> ${field} IS NOT NULL
          ON CONFLICT (scope, entity, field) DO UPDATE
            SET value = EXCLUDED.value,
                valid_from = EXCLUDED.valid_from,
                tx_time = EXCLUDED.tx_time,
                obs_id = EXCLUDED.obs_id
            WHERE (fs.valid_from, fs.tx_time, fs.obs_id) <= (EXCLUDED.valid_from, EXCLUDED.tx_time, EXCLUDED.obs_id)
        `;
        await tx.$executeRaw`
          UPDATE feature_search_field SET ready_at = now()
          WHERE scope = ${scope} AND field = ${field}
        `;
      },
      {
        maxWait: 10_000,
        timeout:
          INDEX_BUILD_TIMEOUT_MS > 0
            ? INDEX_BUILD_TIMEOUT_MS + 10_000
            : 24 * 60 * 60 * 1000,
      },
    );
  }

  /**
   * Wait for every transaction that was running when this was called to
   * end. A transaction that wrote an observation row before the registry
   * row committed did not run the trigger for it, and its row may commit
   * after the fill's snapshot; the fill has to start after it ends. The
   * snapshot's xmin is the oldest transaction still running anywhere in
   * the cluster, so this needs no privileges. Gives up after the build
   * timeout (a long-open transaction elsewhere); the caller then leaves
   * the field unfinished for the next pass.
   */
  private async waitForRunningWriters(): Promise<void> {
    const xmaxRows = await this.prisma.$queryRaw<Array<{ x: string }>>`
      SELECT pg_snapshot_xmax(pg_current_snapshot())::text AS x
    `;
    const x = xmaxRows[0]?.x;
    if (x === undefined) throw new Error('could not read the transaction snapshot');
    const limit = INDEX_BUILD_TIMEOUT_MS > 0 ? INDEX_BUILD_TIMEOUT_MS : 10 * 60 * 1000;
    const deadline = Date.now() + limit;
    for (;;) {
      const okRows = await this.prisma.$queryRaw<Array<{ ok: boolean }>>`
        SELECT pg_snapshot_xmin(pg_current_snapshot())::text::bigint >= ${x}::bigint AS ok
      `;
      if (okRows[0]?.ok === true) return;
      if (Date.now() > deadline) {
        throw new Error('timed out waiting for running transactions to end');
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  /**
   * DROP INDEX on the partitioned observation table takes an exclusive
   * lock and cannot be concurrent. If a long query or import holds the
   * table, the drop would wait and every read and write from every org
   * would queue behind it. Give up after a few seconds instead; the next
   * pass tries again.
   */
  private async dropIndexWithTimeout(name: string): Promise<void> {
    await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '5s'`);
        await dropObservationIndex(tx, name);
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
  }

  /** Drop the idx_ggs_* partial indexes an earlier version built for this layer. */
  private async dropLegacyIndexes(
    scope: string,
    out: SearchIndexReconcileResult,
  ): Promise<void> {
    const prefix = `${DataLayerSearchIndexService.INDEX_NAME_PREFIX}_${DataLayerSearchIndexService.scopeHash(scope)}_`;
    const rows = await this.prisma.$queryRaw<Array<{ indexname: string }>>`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname LIKE ${`${prefix}%`}
    `;
    for (const { indexname } of rows) {
      if (!DataLayerSearchIndexService.INDEX_NAME_RE.test(indexname)) {
        this.log.warn(
          `search-index: refusing to drop unexpected index '${indexname}'`,
        );
        continue;
      }
      try {
        await this.dropIndexWithTimeout(indexname);
      } catch (err) {
        this.log.warn(
          `search-index: could not drop legacy ${indexname}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        continue;
      }
      out.dropped.push(indexname);
    }
  }

  // ===============================================================
  // Org-wide build (housekeeping "Build search indexes" action)
  // ===============================================================

  /**
   * Walk every data_layer item in the org and reconcile its search
   * indexes; then sweep indexes whose scope hash matches NO layer of
   * ANY item portal-wide (the layer or item is gone). The orphan
   * sweep deliberately looks across all orgs and includes trashed
   * items as owners: indexes are global DB objects, and a restore
   * from the recycle bin should not come back slow because a
   * different org's build pass swept its indexes.
   */
  async buildForOrg(orgId: string): Promise<SearchIndexBuildResult> {
    const start = Date.now();
    const out: SearchIndexBuildResult = {
      created: [],
      kept: [],
      dropped: [],
      droppedInvalid: [],
      skippedFields: [],
      orphansDropped: [],
      scannedItems: 0,
      indexedLayers: 0,
      durationMs: 0,
    };

    const items = await this.prisma.item.findMany({
      where: { orgId, type: 'data_layer', deletedAt: null },
      select: { id: true, data: true },
      // Stable order, so the per-org cap keeps the same fields indexed
      // from one pass to the next.
      orderBy: { createdAt: 'asc' },
    });
    out.scannedItems = items.length;
    const budget: FieldBudget = { remaining: MAX_INDEXED_FIELDS_PER_ORG };
    for (const item of items) {
      const layers = readV3Layers(item.data);
      if (layers === null || layers.length === 0) continue;
      out.indexedLayers += layers.filter((l) =>
        (l.fields ?? []).some((f) => f.searchable === true),
      ).length;
      let r: SearchIndexReconcileResult;
      try {
        r = await this.reconcileItem(item.id, layers, budget);
      } catch (err) {
        // Keep going: one item's failure must not leave every later
        // item in the org unreconciled.
        const reason = `reconcile failed: ${
          err instanceof Error ? err.message : String(err)
        }`;
        this.log.warn(`search-index: item ${item.id}: ${reason}`);
        out.skippedFields.push({ scope: `data_layer:${item.id}`, field: '', reason });
        continue;
      }
      out.created.push(...r.created);
      out.kept.push(...r.kept);
      out.dropped.push(...r.dropped);
      out.droppedInvalid.push(...r.droppedInvalid);
      out.skippedFields.push(...r.skippedFields);
    }

    // The sweep is install-wide: it must read every org's layers and may
    // drop any org's stale index. buildForOrg itself runs as the org, so
    // under a hosted install's row-level security the sweep would see
    // only that org's layers, take every other org's indexes for orphans
    // and be refused by the index functions. Run it as system work.
    out.orphansDropped = await runAsSystem('search-index:orphan-sweep', () =>
      this.dropOrphanIndexes(),
    );
    out.durationMs = Date.now() - start;
    return out;
  }

  /**
   * Drop idx_ggs indexes whose scope-hash segment doesn't belong to
   * any (item, layer) pair currently stored on any data_layer item,
   * trashed or not. Hashes are one-way, so membership is decided by
   * hashing every known scope and set-testing the segment.
   */
  private async dropOrphanIndexes(): Promise<string[]> {
    const all = await this.prisma.$queryRaw<Array<{ indexname: string }>>`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname LIKE ${`${DataLayerSearchIndexService.INDEX_NAME_PREFIX}_%`}
    `;
    const registered = await this.prisma.$queryRaw<Array<{ scope: string }>>`
      SELECT DISTINCT scope FROM feature_search_field
    `;
    if (all.length === 0 && registered.length === 0) return [];

    const owners = await this.prisma.item.findMany({
      where: { type: 'data_layer' },
      select: { id: true, data: true },
    });
    const knownScopeHashes = new Set<string>();
    const knownScopes = new Set<string>();
    for (const item of owners) {
      const layers = readV3Layers(item.data);
      for (const l of layers ?? []) {
        const scope = `data_layer:${item.id}:${l.id}`;
        knownScopes.add(scope);
        knownScopeHashes.add(DataLayerSearchIndexService.scopeHash(scope));
      }
    }

    // Registered fields of a layer or item that no longer exists.
    for (const { scope } of registered) {
      if (knownScopes.has(scope)) continue;
      await this.prisma.$executeRaw`DELETE FROM feature_search_field WHERE scope = ${scope}`;
      await this.prisma.$executeRaw`DELETE FROM feature_search WHERE scope = ${scope}`;
      this.log.log(`search-index: dropped orphan search data for ${scope}`);
    }

    const dropped: string[] = [];
    for (const r of all) {
      if (!DataLayerSearchIndexService.INDEX_NAME_RE.test(r.indexname)) {
        continue;
      }
      const scopeHash = r.indexname.slice(
        DataLayerSearchIndexService.INDEX_NAME_PREFIX.length + 1,
        DataLayerSearchIndexService.INDEX_NAME_PREFIX.length + 17,
      );
      if (knownScopeHashes.has(scopeHash)) continue;
      try {
        await this.dropIndexWithTimeout(r.indexname);
      } catch (err) {
        // One refused or failed drop must not end the sweep.
        this.log.warn(
          `search-index: could not drop orphan ${r.indexname}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        continue;
      }
      dropped.push(r.indexname);
      this.log.log(`search-index: dropped orphan ${r.indexname}`);
    }
    return dropped;
  }
}
