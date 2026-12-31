// SPDX-License-Identifier: AGPL-3.0-or-later
import { Prisma } from '@prisma/client';
import { cleanEntryProperties } from './entry-ids.js';
import { withTextReplaced } from './pick-list-from-values.js';
import {
  MapAnswerError,
  cachedMapRules,
  cleanMapAnswers,
  cleanMapAnswersBatch,
  hasMapRules,
  mapFieldRefusal,
  mapRulesFor,
  type MapRules,
} from './map-answer-write.js';
import { markPickedFeatures, markPickedFeaturesBatch } from './map-pick-check.js';
import { appendPhotoAnswers, PHOTO_APPEND_ATTEMPTS, type PhotoAnswerDescriptor } from './form-photo-append.js';
import { parentClipFingerprint } from './layer-delta.js';
import { isUuidShape } from '../common/uuid-shape.js';
import { DataLayerAttachmentsService } from './attachments.service.js';
import { moveFieldValue } from './field-rename.js';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { applyRulesToWrite, describeRuleRefusal } from './layer-rules-write.js';
import { itemIdsWithSublayerLabel, resolveRuleSourcesDetailed, ruleSourceNames, type ResolvedSource } from './layer-rules-sources.js';
import { pinFor, pinsForLayer, type LayerPins } from './layer-rule-pins.js';

import { isUuid, type GeoJsonGeometry } from '@gratis-gis/engine';
import {
  ExpressionError,
  describeViolations,
  checkExpression,
  evaluateExpressionValue,
  usesDataAccess,
  fieldRefTypeFor,
  parseExpression,
  validateFeatureProperties,
  type FeatureField,
  type FieldDomain,
  type FieldRef,
  type MapLayerFilter,
  type ResolvedPickLists,
  relatedChildLinks,
  relatedLinkOf,
  type RelatedLink,
  type LayerRule,
  type RuleSource,
} from '@gratis-gis/shared-types';
import {
  isBlankKey,
  isParentKey,
  normalizeParentKey,
  parentMissingError,
  parentRequiredError,
  recordsExistError,
  type RelatedCount,
} from './related-records.js';

import {
  assertInsideOwnEditWindow,
  type OwnEditWindow,
} from './own-edit-window.js';
import { rulesSetBy } from './layer-rules-provenance.js';
import { dropGpsReviewFieldsOnPeerRow } from './gps-accuracy-flag.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { expressionTimeZone } from '../expressions/time-zone.js';
import { ExpressionsService } from '../expressions/expressions.service.js';
import { parseIntEnv } from '../common/env.js';
import { AuthSyncService, type AuthUser } from '../auth/auth-sync.service.js';
import {
  SharingService,
  isScopeLimited,
  type FeatureScopeFilter,
} from '../items/sharing.service.js';
import { DerivedLayerCacheRefreshService } from '../derived-layers/cache-refresh.service.js';
import {
  ItemBboxRefreshService,
  type FeatureWriteNotice,
} from '../items/item-bbox-refresh.service.js';
import {
  DataLayerEngine,
  type AggregateBin,
  type AggregateOp,
  type AggregateVia,
  type CreateFeatureArgs,
  type DeltaChange,
  type PageGeometryMode,
  type TileComputed,
  type TileResult,
} from '../engine/data-layer.js';
/**
 * A relate as the engine takes it: the parent layer's identity plus
 * the parent's own scope, already authorized by whichever controller
 * built it.
 *
 * Exported and shared rather than redeclared per controller. The
 * authenticated endpoint and the anonymous mirror have to agree about
 * this shape exactly, and the one time they did not, `via` parsed
 * cleanly on the anonymous side and was then dropped, so the endpoint
 * answered 200 with whole-layer numbers for a request that believed
 * it was scoped.
 *
 * The caller MUST have checked read access on the parent and folded
 * the parent's geo limit into `parentGeoLimit` before handing this
 * over. The engine reads a layer the request never named; skipping
 * that check turns a relate into a side channel.
 */
export interface EngineVia {
  myField: string;
  parentField: string;
  parentItemId: string;
  parentLayerId: string;
  parentBbox?: [number, number, number, number];
  parentWhere?: {
    combinator: 'all' | 'any';
    clauses: Array<{ field: string; op: string; value: string }>;
  };
  parentGeoLimit?: GeoJsonGeometry;
}

/**
 * Per-layer feature CRUD for v3 data_layer items.
 *
 * Post-Phase-2.2 this is a thin wrapper over `DataLayerEngine`. The
 * controller-facing surface (DTOs, response shapes, own-rows-only
 * guard, cache-refresh notifications, error semantics) is preserved
 * byte-for-byte; the SQL that used to hit per-layer `fs_*` tables
 * now flows through the observation log via the engine adapter.
 *
 * Per-layer tables still get provisioned upstream by `ItemsService`
 * but they are no longer written to or read from. They become
 * orphans until sub-phase 2.5/2.6 stops creating them and drops the
 * existing ones.
 *
 * Behaviour deltas to know about:
 *
 * - The `SELECT...FOR UPDATE + UPDATE valid_to + INSERT new`
 *   transaction in updateFeature collapses into a single observation
 *   write. The append-only log is naturally last-writer-wins; no
 *   row-level lock is necessary.
 * - The typed-column projection on per-layer tables is gone.
 *   Features land as JSONB `attrs` only. Attribute lookups go
 *   through `attrs->>'field'` (with type casts when needed) instead
 *   of dedicated typed columns.
 * - The `isTable` flag still skips spatial filters in the read path,
 *   matching the v3 wire contract; geometry is just `null` for
 *   table-shaped sublayers.
 * - `gid` (the per-layer integer auto-increment id) is no longer
 *   returned. Callers that need a stable per-row identifier use
 *   `id` (the entity UUID) which has been the public identifier
 *   anyway.
 */

export interface DataLayerFeatureInsert {
  globalId?: string;
  geometry?: unknown;
  properties?: Record<string, unknown> | undefined;
}

export interface DataLayerFeatureOut {
  type: 'Feature';
  id: string;
  geometry: unknown;
  properties: Record<string, unknown>;
}

/**
 * A guarded PATCH or DELETE lost to a concurrent edit. The body carries
 * the feature as it is now (`null` when it was deleted in between) so
 * the client can show both versions; `code` is stable for clients to
 * switch on, the message is for people. Mirrors the item-level
 * `expectedUpdatedAt` conflict, which carries no body because an item
 * is re-fetched in one call; a queued field edit is hours old and the
 * device may be offline again by the time a person looks at it.
 */
export class FeatureConflictException extends ConflictException {
  constructor(
    current: DataLayerFeatureOut | null,
    extras: {
      losingSide?: DataLayerFeatureOut | null;
      conflictArtifactId?: string;
    } = {},
  ) {
    super({
      statusCode: 409,
      error: 'Conflict',
      code: 'feature-conflict',
      message:
        current === null
          ? 'This feature was deleted by someone else since you last read it.'
          : 'This feature was changed by someone else since you last read it.',
      current,
      ...(extras.losingSide !== undefined
        ? { losingSide: extras.losingSide }
        : {}),
      ...(extras.conflictArtifactId !== undefined
        ? { conflictArtifactId: extras.conflictArtifactId }
        : {}),
    });
  }
}

const MAX_SYNC_CONFLICTS = 50;

/** What `loadLayerSchema` returns and `bulkInsertFeatures` optionally takes. */
export interface LayerSchema {
  fields: FeatureField[];
  pickLists: ResolvedPickLists;
  /**
   * The layer's related-records links: its parent (when it is a
   * related table) and its related tables (when it is a parent).
   * Absent when the item could not be read.
   */
  relations?: LayerRelations;
  /** The layer's rules (see shared-types layer-rules). Absent or empty: none. */
  rules?: LayerRule[];
  /** Owner of the layer item: rule sources are read as the owner would. */
  ownerId?: string | null;
  /** Who last changed the rules; a source must be fully readable to them too. */
  rulesSetBy?: string | null;
  /** The tables the rules read, as recorded when they were saved (#1659). */
  rulePins?: LayerPins;
  /** The org that owns the layer item; its time zone is used by rules. */
  orgId?: string | null;
}

export interface LayerRelations {
  parent: RelatedLink | null;
  children: RelatedLink[];
}

/** Most related records one parent delete will cascade over. */
const MAX_CASCADE_ROWS = 50_000;

/**
 * The caller's write reach on one related table, for a cascading
 * delete: a cascade retires only records the caller could delete one
 * by one. `canWrite: false` (no edit right, or editing off on that
 * table) reaches none.
 */
export interface CascadeScope {
  canWrite: boolean;
  shareScope?: FeatureScopeFilter;
  ownEditWindow?: OwnEditWindow;
}
export type CascadeScopeResolver = (layerId: string) => Promise<CascadeScope>;

/** One `loadLayerSchema` answer plus what it must be checked against. */
interface LayerSchemaMemo {
  schema: LayerSchema;
  /** Item id to `updatedAt` epoch ms: the layer item and each resolved pick list. */
  stamps: Record<string, number>;
  builtAt: number;
}

/**
 * Drop the `_`-prefixed editor-tracking keys (`_global_id`,
 * `_created_by`, ...) that the read path inlines into `properties`.
 * They are derived on read, so writing them back would freeze a
 * stale copy into `attrs` and shadow the live values next time.
 * Applied to every property bag about to be persisted on an update.
 */
/**
 * Read the `at` query value as a Date. An unparseable value used to
 * reach the engine as an Invalid Date and answer 500, or (on the
 * CSV export) a header-only file that read as "empty at that time".
 */
export function parseAsOf(at: string): Date {
  const d = new Date(at);
  if (!Number.isFinite(d.getTime())) {
    throw new BadRequestException(
      'at must be an RFC 3339 timestamp, e.g. 2026-08-01T00:00:00Z.',
    );
  }
  return d;
}

export function stripUnderscoreKeys(
  props: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) {
    if (!k.startsWith('_')) out[k] = v;
  }
  return out;
}

/**
 * Whether a submission stamp column should be treated as unfilled.
 * Mirrors the private `isBlank` in shared-types' submission-stamp.ts so
 * the server and the field runtime agree on what "absent" means.
 */
function isBlankStamp(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
}

@Injectable()
export class DataLayerFeaturesService {
  private readonly log = new Logger(DataLayerFeaturesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cacheRefresh: DerivedLayerCacheRefreshService,
    private readonly dataLayer: DataLayerEngine,
    private readonly bboxRefresh: ItemBboxRefreshService,
    private readonly sharing: SharingService,
    private readonly authSync: AuthSyncService,
    @Optional() private readonly expressions?: ExpressionsService,
    @Optional() private readonly formPhotos?: DataLayerAttachmentsService,
  ) {}

  /**
   * The map rules (path, area, buffer, pick, route questions, also inside repeating groups) of the forms linked to this
   * layer. One containment query (served by the item GIN index), kept a few seconds per layer and emptied when a form
   * is saved. Public so the assistant's writes can use it too.
   */
  mapRulesFor(itemId: string, layerId: string): Promise<MapRules> {
    return cachedMapRules(itemId, layerId, async () => {
      const limit = 200;
      const rows = await this.prisma.$queryRaw<Array<{ data: unknown }>>(
        Prisma.sql`SELECT data_json AS data FROM item WHERE type = 'form' AND deleted_at IS NULL AND data_json @> ${JSON.stringify({ linkedLayerId: itemId })}::jsonb ORDER BY id LIMIT ${limit + 1}`,
      );
      if (rows.length > limit) {
        this.log.warn(`More than ${limit} forms are linked to data_layer:${itemId}; map answers of the rest are not cleaned.`);
      }
      return mapRulesFor(rows.slice(0, limit).map((r) => r.data), layerId);
    });
  }

  /**
   * A calculation or a rename must not write into a map question's field (path, area, buffer, pick, route) or into a
   * repeating group that holds one: a string or a number there would never be a valid answer, and the phones could not
   * read the record. Refused with a message that says why, before anything is read or written.
   */
  private async refuseMapField(itemId: string, layerId: string, names: readonly string[], what: string): Promise<void> {
    const refusal = mapFieldRefusal(await this.mapRulesFor(itemId, layerId), names, what);
    if (refusal !== null) throw new BadRequestException(refusal);
  }

  /**
   * Server-owned map answer keys dropped, coordinates rounded, size budget kept (see map-answer-write.ts). A bad answer
   * is a 400 the phones treat as final.
   */
  cleanMaps(
    rules: MapRules,
    props: Record<string, unknown> | undefined,
    existing?: Record<string, unknown>,
  ): Record<string, unknown> | undefined {
    try {
      // One record written by a person: a changed path or area must be a shape the layer can hold (imports use the batch).
      return cleanMapAnswers(rules, props, existing, true);
    } catch (e) {
      if (e instanceof MapAnswerError) throw new BadRequestException(e.message);
      throw e;
    }
  }

  /**
   * Whether a person may read a picked feature, by the same access every read uses. The features controller sets it when
   * it starts (the access rules live there), so a write that cannot ask (a job with no controller) marks nothing.
   */
  pickReader?: (user: AuthUser, itemId: string, layerKey: string, featureId: string) => Promise<boolean>;

  /** A picked feature the saver cannot read is marked `unavailable`; the record is kept (see map-pick-check.ts). */
  private async markPicks(
    user: AuthUser,
    rules: MapRules,
    props: Record<string, unknown> | undefined,
    existing?: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> {
    const reader = this.pickReader;
    if (reader === undefined || props === undefined || !hasMapRules(rules)) return props;
    return markPickedFeatures(rules, props, existing, (i, l, f) => reader(user, i, l, f));
  }

  private async markPicksBatch(
    user: AuthUser,
    rules: MapRules,
    rows: ReadonlyArray<Record<string, unknown> | undefined>,
  ): Promise<Array<Record<string, unknown> | undefined>> {
    const reader = this.pickReader;
    if (reader === undefined || !hasMapRules(rules)) return rows.slice();
    return markPickedFeaturesBatch(rules, rows, (i, l, f) => reader(user, i, l, f));
  }

  /** The same for a batch of rows, a bad one named by its row. */
  cleanMapsBatch(
    rules: MapRules,
    rows: ReadonlyArray<Record<string, unknown> | undefined>,
    rowOffset = 0,
  ): Array<Record<string, unknown> | undefined> {
    try {
      return cleanMapAnswersBatch(rules, rows, rowOffset);
    } catch (e) {
      if (e instanceof MapAnswerError) throw new BadRequestException(e.message);
      throw e;
    }
  }

  /**
   * Fire-and-forget bbox refresh after a feature mutation (#85).
   * The cached `item.bbox` only gets stamped on data_json saves;
   * post-engine-pivot feature writes don't touch data_json, so a
   * data_layer / map / editor that just received feature mutations
   * keeps stale bbox info and silently disappears from the area
   * filter. This hands the service what the write did to geometry so
   * it can update the bbox arithmetically (inserts, and edits that
   * stay inside the current extent) and reserve the observation table
   * collapse for writes that may have shrunk it. Coalesced per item
   * inside the service so a busy field-app sync doesn't write the
   * bbox row on every observation. Errors are swallowed (logged
   * inside the service) because a stamper failure must not break the
   * user's save.
   */
  private scheduleBboxRefresh(itemId: string, notice: FeatureWriteNotice): void {
    this.bboxRefresh.noteFeatureWrite(itemId, notice);
  }

  /** Current syncVersion for a v3 layer, or 0 when absent. */
  async readLayerSyncVersion(
    itemId: string,
    layerId: string,
  ): Promise<number> {
    const row = await this.prisma.item.findFirst({
      where: { id: itemId },
      select: { data: true },
    });
    const data = row?.data as {
      version?: number;
      layers?: Array<{ id?: string; syncVersion?: number }>;
    } | null;
    if (!data || data.version !== 3 || !Array.isArray(data.layers)) return 0;
    const layer = data.layers.find((l) => l.id === layerId);
    const v = layer?.syncVersion;
    return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0;
  }

  /**
   * Undeclared keys already reported, by `itemId:layerId:sortedKeys`.
   * Schema drift is worth one line in the log, not one per row of a
   * 40,000-row import. Bounded by clearing when it grows past a few
   * thousand entries, which a long-lived replica would otherwise reach
   * only after years of distinct drift.
   */
  private readonly reportedUnknownKeys = new Set<string>();

  /**
   * Dangling pick-list references already reported, by
   * `itemId:layerId:pickListItemId`. Same reasoning as above: the
   * schema is loaded per write (or per import batch), so an unfixed
   * reference would otherwise log on every edit to the layer for as
   * long as it stays unfixed.
   */
  private readonly reportedUnresolvedPickLists = new Set<string>();

  /**
   * Resolved schemas by `itemId:layerId`, validated rather than trusted:
   * each entry remembers the `updatedAt` of every item it was built
   * from (the layer item plus each pick list that resolved), and a hit
   * costs one `findMany` of those stamps instead of the item read, the
   * owner's principal (three reads) and the pick-list read. A schema
   * edit or a pick-list edit bumps a stamp and forces a rebuild on the
   * next write. What a stamp cannot see is a sharing change on a pick
   * list, which does not touch the list's `updatedAt` but does change
   * whether the owner may read it; the TTL bounds how long the old
   * answer can stand. Map insertion order is the LRU order.
   */
  private readonly schemaMemo = new Map<string, LayerSchemaMemo>();
  private static readonly SCHEMA_MEMO_MAX = 2_000;
  private static readonly SCHEMA_MEMO_TTL_MS = parseIntEnv(
    'LAYER_SCHEMA_CACHE_TTL_MS',
    60_000,
    { min: 1 },
  );

  /**
   * The layer's declared fields plus any pick lists its domains point
   * at, for `validateFeatureProperties`.
   *
   * Read straight off `item.data` rather than through one of the five
   * `readV3Layers` copies: those narrow a field down to name, type and
   * searchable, and drop `domain`, `storage` and `nullable`, which are
   * three of the five things there is any point in validating.
   *
   * Returns an empty field list for v1/v2 items and for layers that
   * declare no fields, which makes the validator a no-op there. That
   * is deliberate: a layer with no schema has nothing to disagree
   * with, and schema-free v3 layers must stay writable.
   *
   * Public so the async import worker can load the schema once for a
   * whole job and hand it to every `bulkInsertFeatures` batch, rather
   * than paying an item read plus a pick-list read per batch. Per-row
   * writers get the same economy from the memo above.
   */
  async loadLayerSchema(itemId: string, layerId: string): Promise<LayerSchema> {
    const memoKey = `${itemId}:${layerId}`;
    const memo = this.schemaMemo.get(memoKey);
    if (memo) {
      if (Date.now() - memo.builtAt < DataLayerFeaturesService.SCHEMA_MEMO_TTL_MS) {
        const ids = Object.keys(memo.stamps);
        const rows = await this.prisma.item.findMany({
          where: { id: { in: ids } },
          select: { id: true, updatedAt: true },
        });
        // Every item it was built from must still exist with the same
        // stamp. A hard-deleted pick list is a missing row; a soft
        // deleted or edited one is a bumped stamp. Either rebuilds.
        const fresh =
          rows.length === ids.length &&
          rows.every((r) => memo.stamps[r.id] === r.updatedAt.getTime());
        if (fresh) {
          this.schemaMemo.delete(memoKey);
          this.schemaMemo.set(memoKey, memo);
          return memo.schema;
        }
      }
      this.schemaMemo.delete(memoKey);
    }
    const built = await this.buildLayerSchema(itemId, layerId);
    if (built.stamps !== null) {
      this.schemaMemo.set(memoKey, {
        schema: built.schema,
        stamps: built.stamps,
        builtAt: Date.now(),
      });
      while (this.schemaMemo.size > DataLayerFeaturesService.SCHEMA_MEMO_MAX) {
        const oldest = this.schemaMemo.keys().next().value;
        if (oldest === undefined) break;
        this.schemaMemo.delete(oldest);
      }
    }
    return built.schema;
  }

  /**
   * The uncached read behind `loadLayerSchema`. Returns the stamps the
   * memo should validate against, or null when there is nothing worth
   * remembering: a missing item, or one whose schema is empty and so
   * cheap enough to answer from a single read every time.
   */
  private async buildLayerSchema(
    itemId: string,
    layerId: string,
  ): Promise<{ schema: LayerSchema; stamps: Record<string, number> | null }> {
    const empty = { schema: { fields: [], pickLists: {} }, stamps: null };
    // Item ids are UUIDs. Anything else cannot name an item, and is never used as a key below.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(itemId)) return empty;
    const item = await this.prisma.item.findFirst({
      where: { id: itemId },
      select: { data: true, ownerId: true, orgId: true, updatedAt: true },
    });
    const data = item?.data;
    if (!item || !data || typeof data !== 'object') return empty;
    const d = data as { version?: unknown; layers?: unknown };
    if (d.version !== 3 || !Array.isArray(d.layers)) return empty;

    const allLayers = (d.layers as Array<Record<string, unknown>>).filter(
      (l): l is Record<string, unknown> & { id: string } =>
        !!l && typeof l === 'object' && typeof l.id === 'string',
    );
    const layer = allLayers.find((l) => l.id === layerId);
    const relations: LayerRelations = {
      parent: relatedLinkOf(allLayers, layerId),
      children: relatedChildLinks(allLayers, layerId),
    };
    const stamps: Record<string, number> = { [itemId]: item.updatedAt.getTime() };
    const rawFields = layer?.fields;
    const fields = Array.isArray(rawFields)
      ? rawFields.filter(
          (f): f is FeatureField =>
            !!f &&
            typeof f === 'object' &&
            typeof (f as FeatureField).name === 'string' &&
            (f as FeatureField).name.length > 0,
        )
      : [];
    // A layer with no fields still answers its relations (a related
    // table may declare only its key); like any empty schema it is one
    // read, so not memoized.
    if (fields.length === 0) return { schema: { fields: [], pickLists: {}, relations }, stamps: null };
    const rules = Array.isArray(layer?.rules)
      ? (layer!.rules as unknown[]).filter(
          (r): r is LayerRule =>
            !!r &&
            typeof r === 'object' &&
            typeof (r as LayerRule).id === 'string' &&
            ((r as LayerRule).kind === 'calculate' ||
              (r as LayerRule).kind === 'constraint' ||
              (r as LayerRule).kind === 'link'),
        )
      : [];
    const ruled = {
      ...(rules.length > 0 ? { rules } : {}),
      // Rules read their sources as the layer's owner, and only what whoever
      // last changed the rules could also read in full.
      ownerId: item.ownerId ?? null,
      rulesSetBy: rulesSetBy(data),
      ...(typeof layer?.id === 'string' ? { rulePins: pinsForLayer(data, layer.id) } : {}),
      orgId: item.orgId ?? null,
    };

    const refDomains = fields
      .map((f) => f.domain)
      .filter(
        (dom): dom is Extract<FieldDomain, { type: 'coded-value-ref' }> =>
          !!dom && dom.type === 'coded-value-ref',
      );
    // A malformed reference is an authoring bug, not a runtime absence.
    // It degrades the same way (that field's domain goes unchecked) but
    // deserves to be visible, because nothing else will ever say so.
    for (const dom of refDomains) {
      if (!isUuid(dom.pickListItemId)) {
        this.log.warn(
          `data_layer:${itemId}:${layerId} has a coded-value-ref domain whose pickListItemId is not a UUID (${JSON.stringify(dom.pickListItemId)}); that field's domain is not enforced`,
        );
      }
    }
    const refIds = [
      ...new Set(refDomains.map((d) => d.pickListItemId).filter((id) => isUuid(id))),
    ];
    if (refIds.length === 0) return { schema: { fields, pickLists: {}, relations, ...ruled }, stamps };

    // Resolve the referenced lists AS THE LAYER'S OWNER would see them.
    //
    // The domain is part of the layer's schema and the owner wired it
    // in, so the owner's read right on the list is the honest test of
    // whether it belongs there. Resolving with no check, as this used
    // to, let an author point a domain at any pick list by id and then
    // probe its membership one value at a time: the 400 no longer
    // lists codes, but accept-or-reject is still an oracle. A list the
    // owner cannot read is treated exactly like a deleted one: it does
    // not land here, and the validator leaves that field's domain
    // unchecked rather than making the layer read-only by accident.
    //
    // The owner, not the caller: a share recipient writing a row must
    // be judged by the same domain the owner authored, or two people
    // editing the same layer would be held to different rules.
    const owner = item.ownerId
      ? await this.authSync.principalForUserId(item.ownerId)
      : null;
    const lists = owner
      ? await this.prisma.item.findMany({
          where: {
            AND: [
              { id: { in: refIds }, type: 'pick_list', deletedAt: null },
              this.sharing.visibleWhere(owner),
            ],
          },
          select: { id: true, data: true, updatedAt: true },
        })
      : [];
    // Only lists that resolved carry a stamp. Listing an unresolved id
    // would make every validation miss (no row comes back for it) and
    // rebuild on every write for as long as the reference dangles; the
    // TTL is what picks up a list that later becomes readable.
    for (const list of lists) stamps[list.id] = list.updatedAt.getTime();
    const unresolved = refIds.filter((id) => {
      if (lists.some((l) => l.id === id)) return false;
      const key = `${itemId}:${layerId}:${id}`;
      if (this.reportedUnresolvedPickLists.has(key)) return false;
      if (this.reportedUnresolvedPickLists.size > 5000) this.reportedUnresolvedPickLists.clear();
      this.reportedUnresolvedPickLists.add(key);
      return true;
    });
    if (unresolved.length > 0) {
      this.log.warn(
        `data_layer:${itemId}:${layerId} references pick list(s) its owner cannot read or that no longer exist (${unresolved.join(', ')}); those domains are not enforced`,
      );
    }
    const pickLists: ResolvedPickLists = {};
    for (const list of lists) {
      const listData = list.data as { entries?: unknown } | null;
      if (!listData || !Array.isArray(listData.entries)) continue;
      pickLists[list.id] = (listData.entries as Array<Record<string, unknown>>)
        .filter((e) => e && (typeof e.code === 'string' || typeof e.code === 'number'))
        .map((e) => ({ code: e.code as string | number }));
    }
    return { schema: { fields, pickLists, relations, ...ruled }, stamps };
  }

  /**
   * Validate one feature's attributes against the layer schema and
   * return the COERCED properties to persist.
   *
   * Enforced here in the service rather than in the controller so that
   * every writer is covered by one implementation: the REST endpoints,
   * the form runtime, the OSM save-as-layer path, the ArcGIS importer,
   * the sample seeder and the async import worker all land in this
   * class, and several of them never touch a controller at all.
   *
   * Callers must persist the returned object. Discarding it and
   * writing the original input silently drops every coercion, which
   * would leave the validator doing nothing except occasionally
   * saying no.
   */
  private async validateProperties(
    itemId: string,
    layerId: string,
    properties: Record<string, unknown> | undefined,
    mode: 'create' | 'patch',
    user: AuthUser,
    context?: string,
    roundComputed?: readonly string[],
    rulesInput: {
      geometry?: unknown;
      existing?: Record<string, unknown>;
      geometryChanged?: boolean;
    } = {},
  ): Promise<Record<string, unknown> | undefined> {
    if (properties === undefined) return undefined;
    const [out] = await this.validateAll(itemId, layerId, [{ properties, ...rulesInput }], mode, user, {
      ...(context ? { context } : {}),
      ...(roundComputed && roundComputed.length > 0 ? { roundComputed } : {}),
    });
    return out;
  }

  /**
   * Rows that a layer's rules read, by the name the rule uses: pick
   * lists and data layers the layer's OWNER can read (the same test the
   * pick-list domains use, so two editors are held to the same rules).
   * Cached for a few seconds: rows of a lookup table change rarely,
   * and a bulk import loads them once per batch otherwise.
   *
   * A source that cannot be found, or has more than RULE_SOURCE_MAX_ROWS
   * rows, is left out. The rule that reads it is then skipped and logged,
   * never guessed.
   */
  private readonly ruleSourceMemo = new Map<string, { at: number; source: RuleSource | null }>();
  private static readonly RULE_SOURCE_TTL_MS = 15_000;
  private static readonly RULE_SOURCE_MAX_ROWS = 20_000;

  /**
   * For each name a layer's rules read, the id of the pick list the server
   * resolves it to (as the layer's owner), or null when it resolves to a layer
   * or to nothing. Devices fetch the list by this id, so they read the same
   * list the server does instead of guessing by title.
   */
  async ruleListIds(itemId: string, layerId: string): Promise<Record<string, string | null>> {
    const schema = await this.loadLayerSchema(itemId, layerId);
    const names = ruleSourceNames(schema.rules ?? []);
    const sources = await this.loadRuleSources(schema);
    const out: Record<string, string | null> = {};
    for (const name of names) {
      const src = sources.find((x) => x.name === name);
      out[name] = src && !src.features && src.itemId ? src.itemId : null;
    }
    return out;
  }

  /** The org's zone for rules (today() and friends); apps read it from rule-lists. */
  async orgTimeZone(orgId: string | null): Promise<string> {
    return expressionTimeZone(this.prisma, orgId);
  }

  private async loadRuleSources(schema: LayerSchema): Promise<RuleSource[]> {
    const names = ruleSourceNames(schema.rules ?? []);
    if (names.length === 0 || !schema.ownerId) return [];
    // A rule may use a source only when the owner and whoever last changed
    // the rules can both read all of it.
    const setterId = schema.rulesSetBy && schema.rulesSetBy !== schema.ownerId ? schema.rulesSetBy : null;
    const pins = schema.rulePins ?? {};
    const memoKey = (name: string): string =>
      `${schema.ownerId}|${setterId ?? ''}|${name.toLowerCase()}|${pinFor(pins, name)?.itemId ?? ''}`;
    const out: RuleSource[] = [];
    const missing: string[] = [];
    const now = Date.now();
    for (const name of names) {
      const hit = this.ruleSourceMemo.get(memoKey(name));
      if (hit && now - hit.at < DataLayerFeaturesService.RULE_SOURCE_TTL_MS) {
        if (hit.source) out.push(hit.source);
      } else missing.push(name);
    }
    if (missing.length === 0) return out;
    const owner = await this.authSync.principalForUserId(schema.ownerId);
    if (!owner) return out;
    const setter = setterId ? await this.authSync.principalForUserId(setterId) : null;
    const ownerSources = await this.resolveSourcesFor(owner, missing, pins);
    const setterSources = setterId
      ? setter
        ? await this.resolveSourcesFor(setter, missing, pins)
        : new Map<string, ResolvedSource>()
      : null;
    for (const name of missing) {
      const ownerRes = ownerSources.get(name);
      const source = ownerRes?.source ?? null;
      // The same check for both people. A pinned item that is gone is looked
      // up by name only when the name finds one item for each of them, and
      // never a different item for each.
      const setterRes = setterSources?.get(name);
      const allowed =
        source &&
        (!setterSources ||
          (setterRes?.source &&
            (!ownerRes?.pin || !setterRes.pin || ownerRes.pin.itemId === setterRes.pin.itemId)));
      const usable = allowed ? source : null;
      if (this.ruleSourceMemo.size > 500) this.ruleSourceMemo.clear();
      this.ruleSourceMemo.set(memoKey(name), { at: now, source: usable });
      if (usable) {
        out.push(usable);
        if (ownerRes?.note === 'fell-back') {
          this.log.warn(
            `layer rules: the "${name}" table this layer's rules were saved against is gone; the name found one table instead. The layer's owner should open the rules and save them again`,
          );
        }
      } else
        this.log.warn(
          `layer rules: source "${name}" was not found, is too large, or is not fully readable by the layer owner and the person who last changed the rules, or the table the rules were saved against is no longer shared; the rules that read it are skipped. The layer's owner can open the rules and save them again`,
        );
    }
    return out;
  }

  /** Resolve rule sources as `who`, leaving out any layer they read only part of. */
  private resolveSourcesFor(who: AuthUser, names: string[], pins: LayerPins): Promise<Map<string, ResolvedSource>> {
    return resolveRuleSourcesDetailed(
      {
        findItems: (where, take) =>
          this.prisma.item.findMany({
            where,
            select: { id: true, title: true, type: true, data: true, deletedAt: true },
            orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
            take,
          }),
        visibleWhere: (o) => this.sharing.visibleWhere(o),
        itemIdsWithSublayerLabel: (orgId, labels) => itemIdsWithSublayerLabel(this.prisma, orgId, labels),
        readFeatures: (id, layerId) =>
          this.readAllFeatures(id, layerId, DataLayerFeaturesService.RULE_SOURCE_MAX_ROWS),
        readsPartOfLayer: async (principal, id) => {
          const node = await this.prisma.item.findFirst({ where: { id }, include: { shares: true } });
          if (!node) return true;
          const layers = (node.data as { layers?: Array<{ editingPolicy?: string }> } | null)?.layers ?? [];
          const layerPolicy = layers.some((l) => l.editingPolicy === 'own-rows-only')
            ? 'own-rows-only'
            : 'all-rows';
          const scope = await this.sharing.featureScopeFor(principal, node, node.shares, {
            action: 'read',
            layerPolicy,
          });
          return isScopeLimited(scope);
        },
      },
      who,
      names,
      pins,
    );
  }

  /**
   * Batch form of `validateProperties`: loads the layer schema ONCE
   * (or takes one the caller already loaded) and validates every input
   * against it, returning the coerced property bags positionally.
   *
   * The positional contract matters. The caller rebuilds its engine
   * arguments by index, so returning a filtered or reordered list here
   * would attach one feature's attributes to another's geometry.
   *
   * Rejects on the first offending row and names it, because a bulk
   * import that reports "row 41,208: Depth is a number field; 'n/a' is
   * not a number" tells the operator which column to fix, while a
   * partial import leaves them reconciling two datasets.
   *
   * Two things happen here besides validation, both on purpose:
   *
   * - On a create, `submitted_by` is overwritten with the caller's own
   *   id when the layer declares that column. The field runtime sends
   *   it from the client so its offline queue can render the row, but
   *   the server is the only party that knows who is actually holding
   *   the token; trusting the client would let anyone with edit rights
   *   attribute an observation to any user id they liked, and the
   *   responses view renders that id as a person's name. `submitted_at`
   *   is NOT overwritten: capture time is client-authoritative (offline
   *   is the only place that knows it) and is only filled when absent.
   *   On a patch `submitted_by` is dropped, so the stored value stays.
   *
   * - Undeclared keys are logged once per distinct set per layer. The
   *   validator preserves them (rejecting would break the form runtime,
   *   dropping would lose data) but nothing else would ever say the
   *   schema has drifted from what its writers send.
   */
  private async validateAll(
    itemId: string,
    layerId: string,
    inputs: ReadonlyArray<{
      properties?: Record<string, unknown> | undefined;
      /** The shape being written, for rules that read it (parent links). */
      geometry?: unknown;
      /** On an edit: the stored properties the patch merges over. */
      existing?: Record<string, unknown> | undefined;
      /** On an edit: whether the request moved the shape. */
      geometryChanged?: boolean;
    }>,
    mode: 'create' | 'patch',
    user: AuthUser,
    opts: { schema?: LayerSchema; context?: string; roundComputed?: readonly string[]; rowOffset?: number } = {},
  ): Promise<Array<Record<string, unknown> | undefined>> {
    const originals = inputs.map((f) => f.properties);
    const layerSchema = opts.schema ?? (await this.loadLayerSchema(itemId, layerId));
    const { fields, pickLists, relations } = layerSchema;
    if (fields.length === 0) return originals;
    const rules = layerSchema.rules ?? [];
    const ruleSources = rules.length > 0 ? await this.loadRuleSources(layerSchema) : [];
    const ruleZone = rules.length > 0 ? await this.orgTimeZone(layerSchema.orgId ?? null) : undefined;
    // The parent key is not a declared field; it is the relationship.
    const keyColumn = relations?.parent?.fkColumn;
    const requiredFields = new Set<string>([
      ...fields.filter((f) => f.nullable === false).map((f) => f.name),
      ...(keyColumn ? [keyColumn] : []),
    ]);

    const declaresSubmittedBy = fields.some((f) => f.name === 'submitted_by');
    const declaresSubmittedAt = fields.some((f) => f.name === 'submitted_at');
    const rowOffset = opts.rowOffset ?? 0;
    const rowLabel = (i: number) =>
      opts.context ? `${opts.context}: ` : originals.length > 1 || rowOffset > 0 ? `Row ${rowOffset + i + 1}: ` : '';

    return originals.map((original, i) => {
      if (original === undefined) return undefined;
      // Stamp BEFORE validating, not after. Done the other way round,
      // a queued field record captured before the client learned to
      // send submitted_at would fail the required check on every
      // sync attempt forever, and the offline queue retries failed
      // records on each drain.
      let properties = original;
      if (mode === 'create' && (declaresSubmittedBy || declaresSubmittedAt)) {
        properties = { ...original };
        if (declaresSubmittedBy) properties.submitted_by = user.id;
        // Blank means what shared-types' stampSubmissionMetadata means
        // by it (its isBlank is not exported): absent, null, or a
        // string that is only whitespace. A form that renders the
        // column as an input and submits it empty sends '', and the
        // required check would refuse that on every sync.
        if (declaresSubmittedAt && isBlankStamp(properties.submitted_at)) {
          properties.submitted_at = new Date().toISOString();
        }
      }
      // On a patch the submitter never changes. The merge in
      // updateFeature keeps the stored value when the key is absent,
      // so dropping it here stops an editor from naming someone else
      // as the submitter.
      if (mode === 'patch' && declaresSubmittedBy && 'submitted_by' in properties) {
        const { submitted_by: _ignored, ...rest } = properties;
        void _ignored;
        properties = rest;
      }
      // Layer rules run after the stamps and before the schema check, so
      // a value a rule fills is checked like any other and a required
      // field a rule fills is not reported missing. The server's answer
      // is the stored one, whatever the device sent.
      if (rules.length > 0) {
        const input = inputs[i]!;
        properties = applyRulesToWrite({
          rules,
          fields,
          ...(keyColumn ? { parentKeyColumn: keyColumn } : {}),
          sources: ruleSources,
          mode,
          properties,
          existing: input.existing,
          geometry: input.geometry,
          requiredFields,
          ...(input.geometryChanged !== undefined ? { geometryChanged: input.geometryChanged } : {}),
          nowMs: Date.now(),
          ...(ruleZone ? { timeZone: ruleZone } : {}),
          rowLabel: rowLabel(i),
        }).properties;
      }
      const result = validateFeatureProperties(fields, properties, {
        mode,
        pickLists,
        ...(opts.roundComputed ? { roundComputed: opts.roundComputed } : {}),
        // A phone may hold a form copy from before a field became a pick list (see FieldDomain.fromValues).
        ...(user.signedInClient === FIELD_APP_CLIENT || user.offlineReplay === true ? { lenientFromValues: true } : {}),
      });
      if (!result.ok) {
        throw new BadRequestException(
          rowLabel(i) + describeViolations(result.violations),
        );
      }
      // Accepted although off the list: flag the record so its owner can find and fix it (see
      // PickListOutsideService). The flag is a server key; the next write recomputes it.
      if (result.outsideList && Object.keys(result.outsideList).length > 0) {
        result.value[OUTSIDE_LIST_KEY] = { outsideList: result.outsideList };
      }
      const unknownFields = result.unknownFields.filter((k) => k !== keyColumn);
      if (unknownFields.length > 0) {
        const key = `${itemId}:${layerId}:${[...unknownFields].sort().join(',')}`;
        if (!this.reportedUnknownKeys.has(key)) {
          if (this.reportedUnknownKeys.size > 5000) this.reportedUnknownKeys.clear();
          this.reportedUnknownKeys.add(key);
          this.log.warn(
            `data_layer:${itemId}:${layerId} received keys its schema does not declare: ${unknownFields.join(', ')} (preserved, not enforced)`,
          );
        }
      }
      return result.value;
    });
  }

  /**
   * Related tables: every record must carry its parent's global id,
   * and that id must name a live feature of the parent layer. One
   * lookup per batch of keys. Throws 422 with a code the clients
   * branch on (see RELATED_ERROR_CODES), naming the row in a batch.
   *
   * `keys` is positional: one entry per record being created (its key
   * value, possibly absent). `pending` holds ids of parents being
   * created in the same request (FeatureServer applyEdits), which do
   * not exist yet but will in the same transaction.
   *
   * The parent is looked up without the caller's share scope on
   * purpose: whether a site exists does not depend on who is looking,
   * and a collector limited to their own rows still adds visits to a
   * site somebody else mapped.
   */
  private async assertParentKeys(
    itemId: string,
    schema: LayerSchema,
    keys: readonly unknown[],
    opts: { pending?: ReadonlySet<string>; context?: string; rowOffset?: number } = {},
  ): Promise<void> {
    const problem = await this.findParentKeyProblem(itemId, schema, keys, opts.pending);
    if (!problem) return;
    const offset = opts.rowOffset ?? 0;
    const prefix = opts.context
      ? `${opts.context}: `
      : keys.length > 1 || offset > 0
        ? `Row ${offset + problem.index + 1}: `
        : '';
    const link = schema.relations!.parent!;
    throw problem.kind === 'required'
      ? parentRequiredError(prefix, link.recordName)
      : parentMissingError(prefix, keys[problem.index]);
  }

  /** The first bad key in `keys`, or null. See `assertParentKeys`. */
  private async findParentKeyProblem(
    itemId: string,
    schema: LayerSchema,
    keys: readonly unknown[],
    pending?: ReadonlySet<string>,
  ): Promise<{ index: number; kind: 'required' | 'missing' } | null> {
    const link = schema.relations?.parent;
    if (!link) return null;
    const live = await this.liveParentIds(
      itemId,
      link,
      keys.filter((k): k is string => isParentKey(k) && !(pending?.has(k) ?? false)),
    );
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (isBlankKey(k)) return { index: i, kind: 'required' };
      if (!isParentKey(k)) return { index: i, kind: 'missing' };
      if (pending?.has(k)) continue;
      if (!live.has(k.toLowerCase())) return { index: i, kind: 'missing' };
    }
    return null;
  }

  /** Which of `ids` are live features of the link's parent layer (lowercased). */
  private async liveParentIds(
    itemId: string,
    link: RelatedLink,
    ids: readonly string[],
  ): Promise<Set<string>> {
    const unique = [...new Set(ids.map((id) => id.toLowerCase()))];
    const out = new Set<string>();
    for (let i = 0; i < unique.length; i += 1000) {
      const chunk = unique.slice(i, i + 1000);
      const page = await this.dataLayer.listFeatures({
        itemId,
        layerId: link.parentLayerId,
        entityIds: chunk,
        limit: chunk.length,
      });
      for (const f of page.features) out.add(String(f.id).toLowerCase());
    }
    return out;
  }

  /**
   * What deleting `ids` from `layerId` does to related records: the
   * live related records per table (all rows, whoever created them),
   * and the records a cascade retires, following related tables of
   * related tables by their own rules. A 'keep' table is left alone
   * and its own related tables with it.
   */
  async planRelatedDelete(
    itemId: string,
    layerId: string,
    ids: readonly string[],
    schema?: LayerSchema,
    /**
     * The caller's reach on each related table. Records outside it
     * (another collector's, outside the caller's area, past the edit
     * window, or on a table the caller cannot edit) are counted as
     * `othersCount`, and a delete with any refuses. Absent means
     * unrestricted (internal callers).
     */
    scopeFor?: CascadeScopeResolver,
  ): Promise<{
    counts: RelatedCount[];
    cascade: Array<{ layerId: string; ids: string[]; geometries: unknown[]; isTable: boolean }>;
  }> {
    const counts: RelatedCount[] = [];
    const cascade: Array<{ layerId: string; ids: string[]; geometries: unknown[]; isTable: boolean }> = [];
    let total = 0;
    const visit = async (lid: string, parentIds: readonly string[], s: LayerSchema | undefined) => {
      if (parentIds.length === 0) return;
      const sch = s ?? (await this.loadLayerSchema(itemId, lid));
      for (const link of sch.relations?.children ?? []) {
        if (link.onParentDelete === 'keep') continue;
        const found: Array<{ id: string; geometry: unknown }> = [];
        for (let i = 0; i < parentIds.length; i += 1000) {
          const page = await this.dataLayer.listFeatures({
            itemId,
            layerId: link.childLayerId,
            parentFkAnyFilter: { column: link.fkColumn, parentIds: parentIds.slice(i, i + 1000) },
            limit: MAX_CASCADE_ROWS + 1,
            ...(link.isTable ? { isTable: true } : {}),
          });
          for (const f of page.features) found.push({ id: String(f.id), geometry: f.geometry });
        }
        if (found.length === 0) continue;
        total += found.length;
        if (total > MAX_CASCADE_ROWS) {
          throw new BadRequestException(
            `This feature has more than ${MAX_CASCADE_ROWS.toLocaleString('en-US')} related records. Delete them in smaller groups first.`,
          );
        }
        let others = 0;
        if (link.onParentDelete === 'delete' && scopeFor) {
          others = await this.countOutsideScope(itemId, link, parentIds, found.length, await scopeFor(link.childLayerId));
        }
        const existing = counts.find((c) => c.layerId === link.childLayerId);
        if (existing) {
          existing.count += found.length;
          if (others > 0) existing.othersCount = (existing.othersCount ?? 0) + others;
        } else {
          counts.push({
            layerId: link.childLayerId,
            label: link.label,
            recordName: link.recordName,
            count: found.length,
            onParentDelete: link.onParentDelete === 'block' ? 'block' : 'delete',
            ...(others > 0 ? { othersCount: others } : {}),
          });
        }
        if (link.onParentDelete === 'delete') {
          const ids2 = found.map((f) => f.id);
          cascade.push({
            layerId: link.childLayerId,
            ids: ids2,
            geometries: found.map((f) => f.geometry),
            isTable: link.isTable,
          });
          await visit(link.childLayerId, ids2, undefined);
        }
      }
    };
    await visit(layerId, ids, schema);
    return { counts, cascade };
  }

  /** How many of `total` related records fall outside the caller's reach. */
  private async countOutsideScope(
    itemId: string,
    link: RelatedLink,
    parentIds: readonly string[],
    total: number,
    scope: CascadeScope,
  ): Promise<number> {
    if (!scope.canWrite) return total;
    const filter = scope.shareScope ?? {};
    if (filter.geoLimit === undefined && filter.ownRowsOnly === undefined) return 0;
    let inside = 0;
    for (let i = 0; i < parentIds.length; i += 1000) {
      const page = await this.dataLayer.listFeatures({
        itemId,
        layerId: link.childLayerId,
        parentFkAnyFilter: { column: link.fkColumn, parentIds: parentIds.slice(i, i + 1000) },
        limit: MAX_CASCADE_ROWS + 1,
        ...filter,
        ...(link.isTable ? { isTable: true } : {}),
      });
      for (const f of page.features) {
        if ((filter.ownRowsOnly !== undefined || scope.ownEditWindow?.allRows) && scope.ownEditWindow !== undefined) {
          try {
            assertInsideOwnEditWindow(f.properties, scope.ownEditWindow);
          } catch {
            continue;
          }
        }
        inside += 1;
      }
    }
    return Math.max(0, total - inside);
  }

  /**
   * Store parent keys in one spelling: lowercase, no braces. ArcGIS
   * writes GUIDs as `{ABC...}`; every read (`?parentFk=`, the related
   * summary, the delete cascade) matches the stored text exactly, so a
   * key kept as sent would hide its record from all of them.
   */
  private normalizeKeys(schema: LayerSchema, bags: ReadonlyArray<Record<string, unknown> | undefined>): void {
    const fk = schema.relations?.parent?.fkColumn;
    if (fk === undefined) return;
    for (const bag of bags) {
      if (bag && fk in bag) bag[fk] = normalizeParentKey(bag[fk]);
    }
  }

  /** Current-state feature collection for a layer. Supports bbox
   *  filter + point-in-time (`at`), per-share `geoLimit`, layer
   *  `boundaryClip`, `ownRowsOnly`, and `parentFkFilter`. The
   *  semantics are unchanged from the per-layer-table era; the SQL
   *  underneath now hits the observation log. */
  async listFeatures(
    itemId: string,
    layerId: string,
    opts: {
      bbox?: [number, number, number, number];
      at?: string;
      geoLimit?: unknown;
      boundaryClip?: unknown;
      ownRowsOnly?: { userId: string };
      isTable?: boolean;
      parentFkFilter?: { column: string; parentId: string };
      /** Parents an area-limited reader may see; rows of a table only. */
      parentFkAnyFilter?: { column: string; parentIds: string[] };
      timeFilter?: { column: string; from?: string; to?: string };
      /** #115 P12: single-feature lookup by stable entity UUID.
       *  The map popup path uses this after an MVT click to fetch
       *  full attrs by id; without it the popup would force the
       *  layer to return every feature. */
      entity?: string;
      /** SQL-level row cap, threaded straight into the engine's
       *  LIMIT clause. The OGC API Features controller passes the
       *  query's `limit` here so a 1.4M-row layer doesn't load
       *  every row before the JS pagination slice. Defaults at the
       *  engine to 100 000 to match the historical map-render path
       *  that pre-dates server-side pagination; new callers that
       *  paginate should always supply this. */
      limit?: number;
    } = {},
  ): Promise<{ type: 'FeatureCollection'; features: DataLayerFeatureOut[] }> {
    // The engine casts entity to uuid, so a sequential id such as "4"
    // from a source without stable ids would be a 500, not a 400.
    if (opts.entity !== undefined && !isUuid(opts.entity)) {
      throw new BadRequestException(
        'That selection does not match a saved feature. Reselect the feature on the map and try again.',
      );
    }
    const result = await this.dataLayer.listFeatures({
      itemId,
      layerId,
      ...(opts.at !== undefined ? { asOf: parseAsOf(opts.at) } : {}),
      ...(opts.bbox !== undefined ? { bbox: opts.bbox } : {}),
      ...(opts.geoLimit !== undefined
        ? { geoLimit: opts.geoLimit as GeoJsonGeometry }
        : {}),
      ...(opts.boundaryClip !== undefined
        ? { boundaryClip: opts.boundaryClip as GeoJsonGeometry }
        : {}),
      ...(opts.ownRowsOnly !== undefined
        ? { ownRowsOnly: opts.ownRowsOnly }
        : {}),
      ...(opts.parentFkFilter !== undefined
        ? { parentFkFilter: opts.parentFkFilter }
        : {}),
      ...(opts.parentFkAnyFilter !== undefined
        ? { parentFkAnyFilter: opts.parentFkAnyFilter }
        : {}),
      ...(opts.timeFilter !== undefined
        ? { timeFilter: opts.timeFilter }
        : {}),
      ...(opts.isTable === true ? { isTable: true } : {}),
      ...(opts.entity !== undefined ? { entity: opts.entity } : {}),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    });
    return result;
  }

  /** Keyset-paginated read of EVERY current-state feature in a
   *  layer (#174 GeoParquet export). Same filter semantics as
   *  listFeatures but no result cap: listFeatures buffers and
   *  silently truncates at its 100k default, which would corrupt a
   *  whole-layer export. Pages come from the engine's cursor walk
   *  on the stable entity key; see
   *  `DataLayerEngine.iterateFeatures` for the no-drop /
   *  no-duplicate argument. */
  async *iterateFeatures(
    itemId: string,
    layerId: string,
    opts: {
      bbox?: [number, number, number, number];
      at?: string;
      geoLimit?: unknown;
      boundaryClip?: unknown;
      ownRowsOnly?: { userId: string };
      isTable?: boolean;
      parentFkFilter?: { column: string; parentId: string };
      /** Parents an area-limited reader may see; rows of a table only. */
      parentFkAnyFilter?: { column: string; parentIds: string[] };
      timeFilter?: { column: string; from?: string; to?: string };
    } = {},
    pageSize?: number,
  ): AsyncGenerator<DataLayerFeatureOut[], void, undefined> {
    yield* this.dataLayer.iterateFeatures({
      itemId,
      layerId,
      ...(opts.at !== undefined ? { asOf: parseAsOf(opts.at) } : {}),
      ...(opts.bbox !== undefined ? { bbox: opts.bbox } : {}),
      ...(opts.geoLimit !== undefined
        ? { geoLimit: opts.geoLimit as GeoJsonGeometry }
        : {}),
      ...(opts.boundaryClip !== undefined
        ? { boundaryClip: opts.boundaryClip as GeoJsonGeometry }
        : {}),
      ...(opts.ownRowsOnly !== undefined
        ? { ownRowsOnly: opts.ownRowsOnly }
        : {}),
      ...(opts.parentFkFilter !== undefined
        ? { parentFkFilter: opts.parentFkFilter }
        : {}),
      ...(opts.parentFkAnyFilter !== undefined
        ? { parentFkAnyFilter: opts.parentFkAnyFilter }
        : {}),
      ...(opts.timeFilter !== undefined
        ? { timeFilter: opts.timeFilter }
        : {}),
      ...(opts.isTable === true ? { isTable: true } : {}),
      ...(pageSize !== undefined ? { pageSize } : {}),
    });
  }

  /** One page of the walk above, for callers that cannot hold a
   *  generator open across the read. This is what the HTTP feature
   *  endpoints serve `?cursor=` from, so an external script paging a
   *  1.4M-row layer gets the same no-drop / no-duplicate guarantees
   *  the in-process GeoParquet export gets rather than a second,
   *  weaker pagination. See `DataLayerEngine.readFeaturePage`. */
  async readFeaturePage(
    itemId: string,
    layerId: string,
    opts: {
      bbox?: [number, number, number, number];
      at?: string;
      geoLimit?: unknown;
      boundaryClip?: unknown;
      ownRowsOnly?: { userId: string };
      isTable?: boolean;
      parentFkFilter?: { column: string; parentId: string };
      /** Parents an area-limited reader may see; rows of a table only. */
      parentFkAnyFilter?: { column: string; parentIds: string[] };
      timeFilter?: { column: string; from?: string; to?: string };
    } = {},
    page: { after?: string | null; pageSize?: number } = {},
  ): Promise<{
    features: DataLayerFeatureOut[];
    nextCursor: string | null;
    asOf: Date;
  }> {
    return this.dataLayer.readFeaturePage({
      itemId,
      layerId,
      ...(opts.at !== undefined ? { asOf: parseAsOf(opts.at) } : {}),
      ...(opts.bbox !== undefined ? { bbox: opts.bbox } : {}),
      ...(opts.geoLimit !== undefined
        ? { geoLimit: opts.geoLimit as GeoJsonGeometry }
        : {}),
      ...(opts.boundaryClip !== undefined
        ? { boundaryClip: opts.boundaryClip as GeoJsonGeometry }
        : {}),
      ...(opts.ownRowsOnly !== undefined
        ? { ownRowsOnly: opts.ownRowsOnly }
        : {}),
      ...(opts.parentFkFilter !== undefined
        ? { parentFkFilter: opts.parentFkFilter }
        : {}),
      ...(opts.parentFkAnyFilter !== undefined
        ? { parentFkAnyFilter: opts.parentFkAnyFilter }
        : {}),
      ...(opts.timeFilter !== undefined
        ? { timeFilter: opts.timeFilter }
        : {}),
      ...(opts.isTable === true ? { isTable: true } : {}),
      ...(page.after != null ? { after: page.after } : {}),
      ...(page.pageSize !== undefined ? { pageSize: page.pageSize } : {}),
    });
  }

  /** Bulk-insert features. Optional client-supplied `globalId` is
   *  passed through as the entity id and makes the create
   *  IDEMPOTENT: when a live (not deleted) entity with that id
   *  already exists in the layer, no duplicate is written and the
   *  input resolves to the existing feature. This is what the
   *  editor / form-runtime retry contract always claimed; before
   *  this fix nothing enforced it and a retried POST after a
   *  network blip appended a second `create` observation (double
   *  rows in reads that join the create observation, double
   *  notifications, phantom "new" features).
   *
   *  Routes through `DataLayerEngine.writeFeaturesCreateIdempotent`:
   *  inputs without a globalId take the plain batched-INSERT path
   *  (fresh entities have nothing to dedupe against), inputs with
   *  one go through the advisory-lock + guarded-INSERT transaction
   *  so two concurrent retries cannot both insert.
   *
   *  Response: `inserted` counts rows actually written (a fully
   *  deduplicated retry reports 0, which also keeps the controller
   *  from re-firing creation notifications), `deduplicated` counts
   *  inputs resolved to an existing live feature, and `globalIds`
   *  is order-aligned with the request so the caller can address
   *  every feature (new or pre-existing) by id.
   *
   *  The `isTable` flag is accepted for signature parity with the
   *  pre-engine v3 service; it is no longer used because the engine
   *  handles non-spatial sublayers naturally (null geom). */
  async insertFeatures(
    itemId: string,
    layerId: string,
    inputs: DataLayerFeatureInsert[],
    user: AuthUser,
    _opts: { isTable?: boolean; roundComputed?: readonly string[] } = {},
  ): Promise<{
    inserted: number;
    deduplicated: number;
    globalIds: string[];
    /** Request indices of the rows actually written (not deduplicated),
     *  for callers that act per new feature. Not part of the HTTP reply. */
    insertedIndices: number[];
  }> {
    if (inputs.length === 0) {
      return { inserted: 0, deduplicated: 0, globalIds: [], insertedIndices: [] };
    }

    // A client-supplied id becomes the feature's entity id, which the
    // engine only accepts in UUID form. Refuse anything else here with
    // a 400 that names the row, instead of letting the engine's
    // validation surface as an unexplained 500 for the whole request.
    inputs.forEach((f, i) => {
      if (f.globalId !== undefined && !isUuid(f.globalId)) {
        throw new BadRequestException(
          `features[${i}].globalId must be a UUID (8-4-4-4-12 hex), got "${String(f.globalId).slice(0, 40)}". Leave it out and the portal will assign one.`,
        );
      }
    });

    // The field apps' entry ids never reach storage (and an entry file key is never a property).
    for (const f of inputs) f.properties = cleanEntryProperties(f.properties);
    const mapRules = await this.mapRulesFor(itemId, layerId);
    if (hasMapRules(mapRules)) {
      const cleaned = await this.markPicksBatch(user, mapRules, this.cleanMapsBatch(mapRules, inputs.map((f) => f.properties)));
      inputs.forEach((f, i) => (f.properties = cleaned[i]));
    }

    const principal = { sub: user.id, displayName: user.username ?? '' };
    // Schema check before anything is written, in 'create' mode so a
    // required field the caller omitted entirely is caught here rather
    // than surfacing later as an empty column nobody can explain.
    const schema = await this.loadLayerSchema(itemId, layerId);
    const validated = await this.validateAll(itemId, layerId, inputs, 'create', user, {
      schema,
      ...(_opts.roundComputed ? { roundComputed: _opts.roundComputed } : {}),
    });
    const fk = schema.relations?.parent?.fkColumn;
    if (fk !== undefined) {
      this.normalizeKeys(schema, validated);
      await this.assertParentKeys(itemId, schema, validated.map((p) => p?.[fk]));
    }
    const committed = await this.dataLayer.commitLayerSync(
      itemId,
      layerId,
      async ({ tx, source }) => {
        const args: CreateFeatureArgs[] = inputs.map((f, i) => ({
          itemId,
          layerId,
          principal,
          source,
          ...(f.globalId !== undefined ? { globalId: f.globalId } : {}),
          ...(validated[i] !== undefined ? { properties: validated[i] } : {}),
          ...(f.geometry !== undefined
            ? { geometry: f.geometry as GeoJsonGeometry | null }
            : {}),
        }));
        const written = await this.dataLayer.writeFeaturesCreateIdempotent(args, tx);
        const inserted = written.filter((w) => !w.deduplicated).length;
        return { wrote: inserted > 0, value: written };
      },
    );
    const written = committed.value;
    const inserted = written.filter((w) => !w.deduplicated).length;
    const deduplicated = written.length - inserted;
    this.log.log(
      `Inserted ${inserted} features into data_layer:${itemId}:${layerId}` +
        (deduplicated > 0
          ? ` (${deduplicated} deduplicated by globalId)`
          : ''),
    );

    // #1135: form photos saved as descriptors in the attributes get
    // their feature_attachment rows.
    await this.formPhotos?.reconcileFormPhotos({
      itemId,
      layerId,
      userId: user.id,
      features: written.flatMap((w, i) =>
        w.deduplicated ? [] : [{ featureId: w.globalId, properties: validated[i] ?? inputs[i]?.properties }],
      ),
    });

    // Lazy-grow buffer-by-field caches on any derived layer that
    // reads from this source. Best-effort: notifySourceWrite swallows
    // its own errors so an insert that goes through here is never
    // rolled back by a downstream cache problem. Skipped entirely on
    // a fully-deduplicated retry: nothing changed.
    if (inserted > 0) {
      void this.cacheRefresh.notifySourceWrite(itemId, layerId, validated);
      // `written` is order aligned with `args`; only rows that were
      // actually inserted can have grown the extent.
      this.scheduleBboxRefresh(itemId, {
        kind: 'insert',
        geometries: inputs
          .filter((_, i) => written[i]?.deduplicated !== true)
          .map((f) => f.geometry ?? null),
      });
    }

    return {
      inserted,
      deduplicated,
      globalIds: written.map((w) => w.globalId),
      insertedIndices: written.flatMap((w, i) => (w.deduplicated ? [] : [i])),
    };
  }

  /**
   * Every live feature of a layer, for a scheduled feed refresh to
   * compare against. Reads on the engine's cursor walk so nothing is
   * dropped or repeated, and stops with `null` when the layer holds
   * more than `limit` features (the refresh refuses such a layer
   * rather than diff a partial read).
   */
  async readAllFeatures(
    itemId: string,
    layerId: string,
    limit: number,
  ): Promise<DataLayerFeatureOut[] | null> {
    const out: DataLayerFeatureOut[] = [];
    for await (const page of this.dataLayer.iterateFeatures({ itemId, layerId })) {
      for (const f of page) {
        out.push({
          type: 'Feature',
          id: f.id,
          geometry: f.geometry,
          properties: f.properties,
        });
        if (out.length > limit) return null;
      }
    }
    return out;
  }

  /**
   * The layer's rules for a feed refresh. A row a block constraint
   * refuses is left out (a feed has nobody to ask) and counted by
   * message. The caller decides what a refusal means for the run: in
   * replace mode a refused row would otherwise be deleted and not
   * re-created, so it must check before anything is written.
   */
  async applyFeedRules(
    itemId: string,
    layerId: string,
    change: {
      creates: Array<{ properties: Record<string, unknown>; geometry: GeoJsonGeometry | null }>;
      updates: Array<{ id: string; properties: Record<string, unknown>; geometry: GeoJsonGeometry | null }>;
    },
  ): Promise<{
    creates: typeof change.creates;
    updates: typeof change.updates;
    refused: number;
    refusals: Array<{ message: string; count: number }>;
  }> {
    const schema = await this.loadLayerSchema(itemId, layerId);
    const rules = schema.rules ?? [];
    if (rules.length === 0) return { ...change, refused: 0, refusals: [] };
    const sources = await this.loadRuleSources(schema);
    const zone = await this.orgTimeZone(schema.orgId ?? null);
    const counts = new Map<string, number>();
    const run = (properties: Record<string, unknown>, geometry: GeoJsonGeometry | null, mode: 'create' | 'patch') => {
      try {
        return applyRulesToWrite({
          rules, fields: schema.fields, sources, mode, properties,
          ...(schema.relations?.parent?.fkColumn ? { parentKeyColumn: schema.relations.parent.fkColumn } : {}),
          geometry, nowMs: Date.now(), timeZone: zone,
        }).properties;
      } catch (err) {
        if (!(err instanceof UnprocessableEntityException)) throw err;
        const m = describeRuleRefusal(err);
        counts.set(m, (counts.get(m) ?? 0) + 1);
        return null;
      }
    };
    const creates = change.creates.flatMap((c) => {
      const properties = run(c.properties, c.geometry, 'create');
      return properties ? [{ ...c, properties }] : [];
    });
    const updates = change.updates.flatMap((u) => {
      const properties = run(u.properties, u.geometry, 'patch');
      return properties ? [{ ...u, properties }] : [];
    });
    const refusals = [...counts].map(([message, count]) => ({ message, count })).sort((a, b) => b.count - a.count);
    return { creates, updates, refused: refusals.reduce((n, r) => n + r.count, 0), refusals };
  }

  /**
   * Apply one feed refresh to a layer: creates, updates and deletes in
   * one transaction under one syncVersion bump, so a failure leaves the
   * layer exactly as it was and clients see the refresh as one change.
   * Properties arrive already checked against the layer's schema.
   * `before` on an update is the stored geometry, for the extent.
   */
  async applyFeedChanges(
    itemId: string,
    layerId: string,
    change: {
      creates: Array<{ properties: Record<string, unknown>; geometry: GeoJsonGeometry | null }>;
      updates: Array<{
        id: string;
        properties: Record<string, unknown>;
        geometry: GeoJsonGeometry | null;
        before: unknown;
      }>;
      deletes: Array<{ id: string; geometry: unknown }>;
    },
    actor: { id: string; username: string },
  ): Promise<{ created: number; updated: number; deleted: number }> {
    const total = change.creates.length + change.updates.length + change.deletes.length;
    if (total === 0) return { created: 0, updated: 0, deleted: 0 };
    const principal = { sub: actor.id, displayName: actor.username };
    await this.dataLayer.commitLayerSync(itemId, layerId, async ({ tx, source }) => {
      // Deletes first, so a replace never has the old and new rows live together.
      await this.dataLayer.writeFeaturesDelete(
        change.deletes.map((d) => ({ itemId, layerId, principal, source, globalId: d.id })),
        tx,
      );
      await this.dataLayer.writeFeaturesUpdate(
        change.updates.map((u) => ({
          itemId,
          layerId,
          principal,
          source,
          globalId: u.id,
          properties: u.properties,
          geometry: u.geometry,
        })),
        tx,
      );
      await this.dataLayer.writeFeaturesCreate(
        change.creates.map((c) => ({
          itemId,
          layerId,
          principal,
          source,
          properties: c.properties,
          geometry: c.geometry,
        })),
        tx,
      );
      return { wrote: true, value: null };
    });
    this.log.log(
      `Feed refresh of data_layer:${itemId}:${layerId}: ${change.creates.length} added, ` +
        `${change.updates.length} updated, ${change.deletes.length} removed`,
    );
    const changed = [...change.creates.map((c) => c.properties), ...change.updates.map((u) => u.properties)];
    if (changed.length > 0) void this.cacheRefresh.notifySourceWrite(itemId, layerId, changed);
    if (change.creates.length > 0) {
      this.scheduleBboxRefresh(itemId, { kind: 'insert', geometries: change.creates.map((c) => c.geometry) });
    }
    if (change.updates.length > 0) {
      this.scheduleBboxRefresh(itemId, {
        kind: 'update',
        before: change.updates.map((u) => u.before),
        after: change.updates.map((u) => u.geometry),
      });
    }
    if (change.deletes.length > 0) {
      this.scheduleBboxRefresh(itemId, { kind: 'delete', geometries: change.deletes.map((d) => d.geometry) });
    }
    return {
      created: change.creates.length,
      updated: change.updates.length,
      deleted: change.deletes.length,
    };
  }

  /**
   * COPY-based bulk-insert. Same input shape as insertFeatures, but
   * routes through `DataLayerEngine.copyFeaturesCreate` which uses
   * PostgreSQL's COPY FROM STDIN protocol instead of multi-row
   * INSERTs. Empirically 5-10x faster on county-scale imports.
   *
   * The caller hands in a started CopyWriter so one transaction
   * spans many batches. Use only from the async-import-job worker.
   * Skips per-batch derived-layer cache invalidation (the worker
   * fires a single bulk invalidation after the import completes
   * for cheaper amortization).
   *
   * `schema` is optional and the worker should pass it: it is called
   * once per COPY batch, so without it a 1.4M-row import at 5k per
   * batch would read the item and its pick lists 280 times inside the
   * import transaction. Load it once with `loadLayerSchema` before the
   * loop. Left optional so a caller that forgets is still validated,
   * just more slowly.
   *
   * The rows are stamped by `commitCopiedLayer` on this same
   * connection after `sealCopy` and before `commit`. This method
   * does not bump the cursor itself: an abort, or a load that
   * leaves no rows, must not move it.
   */
  async bulkInsertFeatures(
    itemId: string,
    layerId: string,
    inputs: DataLayerFeatureInsert[],
    user: AuthUser,
    writer: import('../engine/copy-writer.js').CopyWriter,
    schema?: LayerSchema,
    /** How many rows of the file came before this batch, so an error names the row in the file. */
    rowOffset = 0,
  ): Promise<{ inserted: number }> {
    if (inputs.length === 0) return { inserted: 0 };

    const principal = { sub: user.id, displayName: user.username ?? '' };
    // Same schema gate as the interactive create path. The bulk
    // importer is exactly where bad data has historically entered (the
    // numeric osm_id in a text-declared column came in this way), so
    // exempting it would leave the hole open at the widest point.
    const layerSchema = schema ?? (await this.loadLayerSchema(itemId, layerId));
    // Map answers get the same clean-up as every other write (the rules are cached for a few seconds, so a job's
    // batches load them once). A bad row is named by its row in the file.
    const bulkMapRules = await this.mapRulesFor(itemId, layerId);
    if (hasMapRules(bulkMapRules)) {
      const cleaned = await this.markPicksBatch(user, bulkMapRules, this.cleanMapsBatch(bulkMapRules, inputs.map((f) => f.properties), rowOffset));
      inputs = inputs.map((f, i) => ({ ...f, properties: cleaned[i] }));
    }
    const validated = await this.validateAll(itemId, layerId, inputs, 'create', user, {
      schema: layerSchema,
      rowOffset,
    });
    const fk = layerSchema.relations?.parent?.fkColumn;
    if (fk !== undefined) {
      this.normalizeKeys(layerSchema, validated);
      await this.assertParentKeys(itemId, layerSchema, validated.map((p) => p?.[fk]), { rowOffset });
    }
    const args: CreateFeatureArgs[] = inputs.map((f, i) => ({
      itemId,
      layerId,
      principal,
      ...(f.globalId !== undefined ? { globalId: f.globalId } : {}),
      ...(validated[i] !== undefined ? { properties: validated[i] } : {}),
      ...(f.geometry !== undefined
        ? { geometry: f.geometry as GeoJsonGeometry | null }
        : {}),
    }));

    const written = await this.dataLayer.copyFeaturesCreate(args, writer);
    // Imports are where large distance values usually arrive. A
    // buffer-by-field cap also clamps each row's buffer in SQL, so a
    // stale cap shrinks imported halos. The cap only ever grows, so
    // growing it from a batch that later rolls back is harmless.
    if (written.length > 0) {
      void this.cacheRefresh.notifySourceWrite(itemId, layerId, validated);
    }
    return { inserted: written.length };
  }

  /**
   * Finish a sealed COPY on the writer's connection. See
   * `DataLayerEngine.commitCopiedLayer`. The caller commits.
   */
  commitCopiedLayer(
    writer: import('../engine/copy-writer.js').CopyWriter,
    args: {
      itemId: string;
      layerId: string;
      removedEntityIds: readonly string[];
      authorSub: string;
      replace?: boolean;
      expectSyncVersion?: number;
      recordCopyPoint?: boolean;
      copyJobId?: string;
      expectAttachmentEdits?: number;
    },
  ) {
    return this.dataLayer.commitCopiedLayer(writer, args);
  }

  /**
   * Paged attribute-table read (#115 P13). Bbox-bounded by default
   * with hard cap + truncation flag; sends attrs only, no geometry.
   */
  /** One page of what the row hash route hashes. See DataLayerEngine.readHashPage. */
  readHashPage(
    itemId: string,
    layerId: string,
    args: {
      fieldNames: string[];
      withGeometry: boolean;
      after: string | null;
      pageSize: number;
      asOf: Date;
      maxWkbBytes?: number;
    },
  ) {
    return this.dataLayer.readHashPage({ itemId, layerId, ...args });
  }

  /** The shapes of a few named rows at full precision. See DataLayerEngine.readShapes. */
  readShapes(itemId: string, layerId: string, args: { ids: string[]; asOf: Date }) {
    return this.dataLayer.readShapes({ itemId, layerId, ...args });
  }

  async pageFeatures(
    itemId: string,
    layerId: string,
    args: {
      bbox?: [number, number, number, number];
      q?: string;
      sort?: string;
      dir?: 'asc' | 'desc';
      limit?: number;
      entityIds?: string[];
      geoLimit?: unknown;
      boundaryClip?: unknown;
      isTable?: boolean;
      where?: MapLayerFilter;
      ownRowsOnly?: { userId: string };
      parentFkAnyFilter?: { column: string; parentIds: string[] };
      /**
       * Bitemporal read instant and relate (#25). Same rule as every
       * other key on this wrapper: named in this type AND spread
       * below, or it is silently dropped. Which is exactly what
       * happened on this pair's first deploy: engine correct, both
       * controllers correct, pg specs green, and the live endpoint
       * answered the whole layer because this wrapper was the one
       * hop nobody re-checked. Fourth occurrence of the trap.
       */
      asOf?: Date;
      via?: EngineVia;
      geometry?: PageGeometryMode;
    } = {},
  ) {
    // Key-by-key forwarding. Adding an option means adding it in two
    // places, and the spec below asserts on the object the engine
    // RECEIVED rather than on the rows, because a dropped key here
    // returns a plausible answer to the wrong question.
    return this.dataLayer.pageFeatures({
      itemId,
      layerId,
      ...(args.bbox !== undefined ? { bbox: args.bbox } : {}),
      ...(args.q !== undefined ? { q: args.q } : {}),
      ...(args.sort !== undefined ? { sort: args.sort } : {}),
      ...(args.dir !== undefined ? { dir: args.dir } : {}),
      limit: args.limit ?? 5000,
      ...(args.entityIds !== undefined ? { entityIds: args.entityIds } : {}),
      ...(args.geoLimit !== undefined
        ? { geoLimit: args.geoLimit as GeoJsonGeometry }
        : {}),
      ...(args.boundaryClip !== undefined
        ? { boundaryClip: args.boundaryClip as GeoJsonGeometry }
        : {}),
      ...(args.isTable === true ? { isTable: true } : {}),
      ...(args.where !== undefined ? { where: args.where } : {}),
      ...(args.ownRowsOnly !== undefined
        ? { ownRowsOnly: args.ownRowsOnly }
        : {}),
      ...(args.parentFkAnyFilter !== undefined
        ? { parentFkAnyFilter: args.parentFkAnyFilter }
        : {}),
      ...(args.asOf !== undefined ? { asOf: args.asOf } : {}),
      ...(args.via !== undefined ? { via: args.via } : {}),
      ...(args.geometry !== undefined ? { geometry: args.geometry } : {}),
    });
  }

  /**
   * Grouped aggregate read. Thin wrapper over the engine adapter;
   * every clip the caller resolved (share geo limit, layer boundary,
   * own-rows-only) passes straight through, because an aggregate is
   * a read and must answer with the caller's rows, not the layer's.
   */
  async aggregateFeatures(
    itemId: string,
    layerId: string,
    args: {
      groupBy?: string[];
      groupLoose?: boolean;
      aggs: Array<{
        op: AggregateOp;
        field?: string;
        as: string;
      }>;
      bbox?: [number, number, number, number];
      geoLimit?: unknown;
      boundaryClip?: unknown;
      /**
       * What's Here (#796) area id, already checked by
       * AreaOfInterestService.touch. Same both-places rule as `where`
       * below: named here AND spread into the engine call, or a
       * screen reports the whole layer.
       */
      areaOfInterestId?: string;
      areaOfInterestGeometry?: string;
      ownRowsOnly?: { userId: string };
      /**
       * Attribute predicate. Forwarded, not interpreted: the caller
       * has already checked every field against the layer schema.
       *
       * This wrapper forwards by naming each key, so a key missing
       * from the type above is silently dropped rather than rejected.
       * Excess-property checking does not save you either, because
       * the controllers pass a variable rather than an object
       * literal. That is exactly how `where` shipped once as a filter
       * that validated correctly, returned 200, and answered with
       * unfiltered numbers. Add the key in both places.
       */
      where?: {
        combinator: 'all' | 'any';
        clauses: Array<{ field: string; op: string; value: string }>;
      };
      /**
       * Relate scope. The caller has already checked read access on
       * the parent layer and folded its geo limit in; this only
       * forwards. Listed here for the same reason `where` is: the
       * key has to exist in BOTH this type and the spread below or
       * it is silently dropped.
       */
      via?: EngineVia;
      /**
       * Numeric binning. Same rule as `where` and `via` above: named
       * in this type AND spread below, or it vanishes and the chart
       * draws one bar per distinct reading while reporting success.
       */
      bin?: AggregateBin;
      limit?: number;
      asOf?: Date;
      /**
       * The requesting connection. Forwarded so a client that has hung
       * up stops occupying the aggregate lane; see the engine's
       * `AggregateFeaturesArgs.signal`. Same both-places rule as the
       * keys above.
       */
      signal?: AbortSignal;
    },
  ) {
    return this.dataLayer.aggregateFeatures({
      itemId,
      layerId,
      aggs: args.aggs,
      ...(args.signal !== undefined ? { signal: args.signal } : {}),
      ...(args.asOf !== undefined ? { asOf: args.asOf } : {}),
      ...(args.groupBy !== undefined ? { groupBy: args.groupBy } : {}),
      ...(args.groupLoose ? { groupLoose: true } : {}),
      ...(args.bbox !== undefined ? { bbox: args.bbox } : {}),
      ...(args.where !== undefined ? { where: args.where } : {}),
      ...(args.via !== undefined ? { via: args.via } : {}),
      ...(args.bin !== undefined ? { bin: args.bin } : {}),
      ...(args.geoLimit !== undefined
        ? { geoLimit: args.geoLimit as GeoJsonGeometry }
        : {}),
      ...(args.boundaryClip !== undefined
        ? { boundaryClip: args.boundaryClip as GeoJsonGeometry }
        : {}),
      ...(args.areaOfInterestId !== undefined
        ? { areaOfInterestId: args.areaOfInterestId }
        : {}),
      ...(args.areaOfInterestGeometry !== undefined
        ? { areaOfInterestGeometry: args.areaOfInterestGeometry }
        : {}),
      ...(args.ownRowsOnly !== undefined
        ? { ownRowsOnly: args.ownRowsOnly }
        : {}),
      ...(args.limit !== undefined ? { limit: args.limit } : {}),
    });
  }

  /**
   * Attribute search for the map / app search bar. Thin wrapper over
   * the engine's searchFeatures: reaches features anywhere in the
   * layer (not just the viewport) and returns a representative point
   * + envelope per hit so the caller can fly to and highlight an
   * off-screen result.
   */
  async searchFeatures(
    itemId: string,
    layerId: string,
    args: {
      q: string;
      fields?: string[];
      limit?: number;
      geoLimit?: unknown;
      boundaryClip?: unknown;
      ownRowsOnly?: { userId: string };
      exact?: boolean;
    },
  ) {
    return this.dataLayer.searchFeatures({
      itemId,
      layerId,
      q: args.q,
      ...(args.exact === true ? { exact: true } : {}),
      ...(args.fields !== undefined ? { fields: args.fields } : {}),
      limit: args.limit ?? 8,
      ...(args.geoLimit !== undefined
        ? { geoLimit: args.geoLimit as GeoJsonGeometry }
        : {}),
      ...(args.boundaryClip !== undefined
        ? { boundaryClip: args.boundaryClip as GeoJsonGeometry }
        : {}),
      ...(args.ownRowsOnly !== undefined
        ? { ownRowsOnly: args.ownRowsOnly }
        : {}),
    });
  }

  /**
   * #30: union bbox of a set of feature ids.  Powers "Zoom to
   * selected" in the attribute table when running against a v3
   * layer in server-paged mode (where /features-page strips
   * geometry so the client cannot compute a bbox locally).
   */
  async selectionExtent(
    itemId: string,
    layerId: string,
    args: {
      entityIds: string[];
      geoLimit?: unknown;
      boundaryClip?: unknown;
      ownRowsOnly?: { userId: string };
    },
  ): Promise<[number, number, number, number] | null> {
    return this.dataLayer.selectionExtent({
      itemId,
      layerId,
      entityIds: args.entityIds,
      ...(args.geoLimit !== undefined
        ? { geoLimit: args.geoLimit as GeoJsonGeometry }
        : {}),
      ...(args.boundaryClip !== undefined
        ? { boundaryClip: args.boundaryClip as GeoJsonGeometry }
        : {}),
      ...(args.ownRowsOnly !== undefined
        ? { ownRowsOnly: args.ownRowsOnly }
        : {}),
    });
  }

  /**
   * #77: predicate-driven union bbox. Same forwarding rule as every
   * wrapper on this class: each key named in this type AND in the
   * spread, and the forwarding spec carries the full-option case.
   */
  async filteredExtent(
    itemId: string,
    layerId: string,
    args: {
      where?: MapLayerFilter;
      via?: EngineVia;
      geoLimit?: unknown;
      boundaryClip?: unknown;
      ownRowsOnly?: { userId: string };
      asOf?: Date;
    } = {},
  ): Promise<[number, number, number, number] | null> {
    return this.dataLayer.filteredExtent({
      itemId,
      layerId,
      ...(args.where !== undefined ? { where: args.where } : {}),
      ...(args.via !== undefined ? { via: args.via } : {}),
      ...(args.geoLimit !== undefined
        ? { geoLimit: args.geoLimit as GeoJsonGeometry }
        : {}),
      ...(args.boundaryClip !== undefined
        ? { boundaryClip: args.boundaryClip as GeoJsonGeometry }
        : {}),
      ...(args.ownRowsOnly !== undefined
        ? { ownRowsOnly: args.ownRowsOnly }
        : {}),
      ...(args.asOf !== undefined ? { asOf: args.asOf } : {}),
    });
  }

  /**
   * Vector-tile bytes for one layer at z/x/y (#115 P12).
   *
   * Pure read-through to DataLayerEngine.mvtTile. Kept here so the
   * controller can stay engine-unaware -- the controller already
   * speaks to this service for every other read, and the auth /
   * sharing guards on the route are unchanged.
   */
  async mvtTile(
    itemId: string,
    layerId: string,
    z: number,
    x: number,
    y: number,
    opts: {
      geoLimit?: unknown;
      boundaryClip?: unknown;
      isTable?: boolean;
      /** Share row-scope (#40). The tile is what the map renders
       *  from, so a scoped /features response is cosmetic without
       *  this. */
      ownRowsOnly?: { userId: string };
      /**
       * Layer's declared field schema. Passed through to the engine
       * so each declared field is projected as an MVT feature
       * property, which is what makes label / popup / filter
       * expressions resolve client-side (#147). Omitted only when
       * the caller can't get the schema (table-mode layers don't
       * have it anyway; they short-circuit to an empty tile).
       */
      fields?: Array<{ name: string; type?: string }>;
      /**
       * Attribute predicate and relate, applied server side.
       *
       * These reached the controllers before they reached here, and
       * the tile came back byte-identical to the unfiltered one: this
       * method rebuilds the engine's arguments key by key, so an
       * option missing from the list below is dropped in silence.
       * TypeScript does not catch it, because `opts` arrives as a
       * variable rather than a fresh object literal and excess
       * property checking does not apply.
       */
      where?: MapLayerFilter;
      via?: AggregateVia;
      /** From the layer's tile settings; see data-layer/tile-settings.ts. */
      maxFeaturesPerTile?: number;
      /** From the layer's tile settings: emit the `labels` layer. */
      labelPoints?: boolean;
      /**
       * From the layer's tile settings. A tile outside the range is
       * answered empty without touching the database or the cache, the
       * same empty body a table sublayer gets.
       */
      zoomRange?: { min: number; max: number };
      /** Expression fields; see DataLayerEngine.mvtTile. */
      computed?: TileComputed;
      /** Aborts when the client hangs up, so a tile waiting for a compute slot gives up. */
      signal?: AbortSignal;
    } = {},
  ): Promise<TileResult> {
    if (
      opts.zoomRange !== undefined &&
      (z < opts.zoomRange.min || z > opts.zoomRange.max)
    ) {
      return { mvt: Buffer.alloc(0), etag: '"empty-zoom"' };
    }
    return this.dataLayer.mvtTile({
      itemId,
      layerId,
      z,
      x,
      y,
      ...(opts.geoLimit !== undefined
        ? { geoLimit: opts.geoLimit as GeoJsonGeometry }
        : {}),
      ...(opts.boundaryClip !== undefined
        ? { boundaryClip: opts.boundaryClip as GeoJsonGeometry }
        : {}),
      ...(opts.isTable === true ? { isTable: true } : {}),
      ...(opts.ownRowsOnly !== undefined
        ? { ownRowsOnly: opts.ownRowsOnly }
        : {}),
      ...(opts.fields ? { fields: opts.fields } : {}),
      ...(opts.where !== undefined ? { where: opts.where } : {}),
      ...(opts.via !== undefined ? { via: opts.via } : {}),
      ...(opts.maxFeaturesPerTile !== undefined
        ? { maxFeaturesPerTile: opts.maxFeaturesPerTile }
        : {}),
      ...(opts.labelPoints === true ? { labelPoints: true } : {}),
      ...(opts.computed ? { computed: opts.computed } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  }

  /** Update a feature. Reads the current state through the adapter
   *  (which doubles as the existence + ownership check), merges the
   *  patch with the current values, writes a `kind: 'update'`
   *  observation, and reads the result back. The pre-engine
   *  SELECT-FOR-UPDATE transaction is gone; the append-only log is
   *  naturally last-writer-wins.
   *
   *  Unless the caller opts in: `opts.baseObservationId` is the
   *  `_observation_id` it last read, and when it is no longer the
   *  head the write is refused with a 409 carrying the current
   *  feature, so an offline client can show both versions instead of
   *  silently clobbering somebody else's edit. The check runs twice:
   *  once here against the read (cheap, and before validation), and
   *  again inside the engine write under the entity's advisory lock,
   *  which is the one that closes the race. */
  async updateFeature(
    itemId: string,
    layerId: string,
    featureId: string,
    patch: { geometry?: unknown; properties?: Record<string, unknown> },
    user: AuthUser,
    opts: {
      /** The caller's write scope from SharingService.featureScopeFor.
       *  A feature outside it (another user's row under own-rows, or
       *  a row outside the geo limit) reads as not found. */
      shareScope?: FeatureScopeFilter;
      isTable?: boolean;
      baseObservationId?: string;
      checkOnly?: boolean;
      /** The data collection's own-edit window (#973). Applies only
       *  when `shareScope` limits the caller to their own rows. */
      ownEditWindow?: OwnEditWindow;
      /** GPS review columns the caller may change only on rows they
       *  created. Set for everyone but the layer owner and admins; on
       *  another person's row these keys are dropped from the patch. */
      ownRowOnlyFields?: ReadonlySet<string>;
      /** Fields the bound form computes: a number written to a scaled
       *  decimal is rounded to the scale, not refused (#1263). */
      roundComputed?: readonly string[];
    } = {},
  ): Promise<
    | DataLayerFeatureOut
    | { ok: true; headObservationId: string | null; syncVersion: number }
  > {
    const isTable = opts.isTable === true;
    // The field apps' entry ids never reach storage (and an entry file key is never a property).
    if (patch.properties !== undefined) {
      const cleaned = cleanEntryProperties(patch.properties);
      patch = cleaned === undefined ? { ...patch } : { ...patch, properties: cleaned };
    }
    const mapRules = patch.properties !== undefined ? await this.mapRulesFor(itemId, layerId) : undefined;

    const implicitBase = opts.baseObservationId === undefined;
    for (let attempt = 1; ; attempt += 1) {
      // Look up the current state. The candidate-entities CTE inside
      // listFeatures filters by created_by when ownRowsOnly is set, so
      // a feature that exists but was created by someone else will
      // come back empty here; we surface that as NotFound to match the
      // pre-engine "don't leak existence" pattern.
      const current = await this.dataLayer.listFeatures({
        itemId,
        layerId,
        entity: featureId,
        ...(opts.shareScope ?? {}),
        ...(isTable ? { isTable: true } : {}),
      });
      if (current.features.length === 0) {
        throw new NotFoundException('Feature not found');
      }
      const existing = current.features[0]!;
      if (opts.shareScope?.ownRowsOnly !== undefined || opts.ownEditWindow?.allRows) {
        assertInsideOwnEditWindow(existing.properties, opts.ownEditWindow);
      }

      // MERGE the patch over the current values. This is what the
      // docblock above has always promised and what every caller
      // assumed; the code used to replace the whole bag instead, so a
      // client that sent only the keys it changed silently cleared every
      // other column. The field runtime's edit path sends only the
      // form's own keys, which on a paired submissions layer meant an
      // edit wiped `submitted_at` and `submitted_by`.
      //
      // Merging is also what makes 'patch' mode validation exact: a key
      // the caller did not mention keeps its value, so "not mentioned"
      // and "cleared" are different things, and only the second can
      // violate a required field. Under replace semantics they were the
      // same write and the validator had to pick a side.
      //
      // Underscore keys are stripped from BOTH sides: the read path
      // inlines them and a client that echoes them back would otherwise
      // freeze a stale `_created_at` into attrs.
      const nextGeometry: GeoJsonGeometry | null = isTable
        ? null
        : patch.geometry !== undefined
          ? (patch.geometry as GeoJsonGeometry | null)
          : existing.geometry;

      const base = stripUnderscoreKeys(existing.properties);
      const mapCleaned =
        patch.properties !== undefined && mapRules !== undefined && hasMapRules(mapRules)
          ? await this.markPicks(user, mapRules, this.cleanMaps(mapRules, patch.properties, base), base)
          : patch.properties;
      const patchProps =
        mapCleaned !== undefined
          ? dropGpsReviewFieldsOnPeerRow(
              opts.ownRowOnlyFields,
              mapCleaned,
              existing.properties['_created_by'],
              user.id,
            )
          : undefined;
      // A move with no attribute change still reruns the rules that read
      // the shape (a parent link), so it is validated as an empty patch.
      const ruleSchema = patch.geometry !== undefined ? await this.loadLayerSchema(itemId, layerId) : null;
      const rulesOnMove = ruleSchema?.rules !== undefined && ruleSchema.rules.length > 0;
      const patchPropsForRules = patchProps ?? (rulesOnMove ? {} : undefined);
      const validatedPatch =
        patchPropsForRules !== undefined
          ? stripUnderscoreKeys(
              (await this.validateProperties(
                itemId,
                layerId,
                patchPropsForRules,
                'patch',
                user,
                undefined,
                opts.roundComputed,
                {
                  existing: base,
                  geometry: nextGeometry,
                  geometryChanged: patch.geometry !== undefined,
                },
              )) ?? patchPropsForRules,
            )
          : undefined;
      const nextProps = validatedPatch !== undefined ? { ...base, ...validatedPatch } : base;
      // Changing a related record's parent key (or clearing it) is
      // checked like a create. An edit that leaves the key alone is
      // never refused, so a record saved before keys were checked
      // stays editable.
      if (validatedPatch !== undefined) {
        const schema = await this.loadLayerSchema(itemId, layerId);
        const fk = schema.relations?.parent?.fkColumn;
        if (fk !== undefined && fk in validatedPatch) {
          this.normalizeKeys(schema, [nextProps]);
          if (nextProps[fk] !== base[fk]) await this.assertParentKeys(itemId, schema, [nextProps[fk]]);
        }
      }

      const losingSide: DataLayerFeatureOut = {
        type: 'Feature',
        id: featureId,
        geometry: nextGeometry,
        properties: nextProps,
      };

      if (
        opts.baseObservationId !== undefined &&
        !(await this.dataLayer.headIsOrOnlyRouteFillsSince(itemId, layerId, featureId, opts.baseObservationId, existing.properties._observation_id))
      ) {
        throw await this.raiseFeatureConflict({
          itemId,
          layerId,
          featureId,
          op: 'update',
          current: existing,
          losingSide,
          baseObservationId: opts.baseObservationId,
        });
      }

      if (opts.checkOnly === true) {
        const syncVersion = await this.readLayerSyncVersion(itemId, layerId);
        const head = existing.properties._observation_id;
        return {
          ok: true,
          headObservationId: typeof head === 'string' ? head : null,
          syncVersion,
        };
      }

      // Without a base from the caller, the head we merged onto is the
      // expected head. The write runs under the entity lock, so a
      // concurrent edit to another field is caught there instead of
      // being reverted by this write's whole property bag.
      const head = existing.properties._observation_id;
      const expectedHead =
        opts.baseObservationId ?? (typeof head === 'string' ? head : undefined);
      const principal = { sub: user.id, displayName: user.username ?? '' };
      const committed = await this.dataLayer.commitLayerSync(
        itemId,
        layerId,
        async ({ tx, source }) => {
          const written = await this.dataLayer.writeFeatureUpdate(
            {
              itemId,
              layerId,
              globalId: featureId,
              principal,
              source,
              properties: nextProps,
              geometry: nextGeometry,
              ...(expectedHead !== undefined
                ? { expectedHeadObservationId: expectedHead }
                : {}),
            },
            tx,
          );
          return { wrote: !('conflict' in written), value: written };
        },
      );
      const written = committed.value;

      const refreshed = await this.dataLayer.listFeatures({
        itemId,
        layerId,
        entity: featureId,
        ...(opts.shareScope ?? {}),
        ...(isTable ? { isTable: true } : {}),
      });
      if ('conflict' in written && implicitBase && attempt < 2) {
        // Another edit landed between our read and our write. The caller
        // did not claim a base, so this is not their conflict to see:
        // read again and merge their patch over the new head.
        continue;
      }
      if ('conflict' in written) {
        // Somebody landed between our read and our write. Report what is
        // there now; the read-back is the head the guard refused against.
        throw await this.raiseFeatureConflict({
          itemId,
          layerId,
          featureId,
          op: 'update',
          current: refreshed.features[0] ?? null,
          losingSide,
          ...(opts.baseObservationId !== undefined
            ? { baseObservationId: opts.baseObservationId }
            : {}),
        });
      }
      const result = refreshed.features[0];
      if (result === undefined) {
        // Defensive: writeFeatureUpdate succeeded but the read came
        // back empty. Treat as 500-equivalent rather than masquerading
        // as 404; this should not happen.
        throw new Error('Feature update succeeded but read-back returned no rows');
      }

      await this.formPhotos?.reconcileFormPhotos({
        itemId,
        layerId,
        userId: user.id,
        features: [{ featureId, properties: nextProps, previous: existing.properties }],
      });
      void this.cacheRefresh.notifySourceWrite(itemId, layerId, [nextProps]);
      this.scheduleBboxRefresh(itemId, {
        kind: 'update',
        before: [existing.geometry],
        after: [nextGeometry],
      });
      return result;
    }
  }

  /**
   * Add photos to a record the caller created: the descriptors are appended to
   * the photo questions and nothing else on the record changes. The write is an
   * ordinary update of those questions, under the caller's own-rows scope, and
   * it is not held to the own-edit window (see the route). Appending twice with
   * the same keys adds nothing twice.
   */
  async addPhotoAnswers(
    itemId: string,
    layerId: string,
    featureId: string,
    added: ReadonlyMap<string, readonly PhotoAnswerDescriptor[]>,
    user: AuthUser,
    opts: { shareScope: FeatureScopeFilter; isTable?: boolean },
  ): Promise<DataLayerFeatureOut | { ok: true; headObservationId: string | null; syncVersion: number }> {
    // The merged list is guarded by the head it was merged onto: two appends at once must not each write over the
    // other (the one that lost would drop its descriptors, and its file would then be open to the orphan purge).
    // On a conflict, read again and merge again.
    for (let attempt = 1; ; attempt += 1) {
      const current = await this.dataLayer.listFeatures({
        itemId,
        layerId,
        entity: featureId,
        ...opts.shareScope,
        ...(opts.isTable === true ? { isTable: true } : {}),
      });
      const existing = current.features[0];
      if (existing === undefined) throw new NotFoundException('Feature not found');
      const head = existing.properties['_observation_id'];
      const merged = appendPhotoAnswers(existing.properties, added);
      try {
        return await this.updateFeature(
          itemId,
          layerId,
          featureId,
          { properties: merged },
          user,
          {
            shareScope: opts.shareScope,
            ...(opts.isTable === true ? { isTable: true } : {}),
            ...(typeof head === 'string' ? { baseObservationId: head } : {}),
          },
        );
      } catch (err) {
        if (!(err instanceof FeatureConflictException) || attempt >= PHOTO_APPEND_ATTEMPTS) throw err;
      }
    }
  }

  /**
   * Check a batch of creates, updates and deletes on one sublayer (the
   * Esri FeatureServer `applyEdits`), the way the single-feature routes
   * check them: the caller's write scope must reach every updated or
   * deleted feature, and attributes go through the same validation.
   * Writes nothing; commitEditPlans writes the plans of one item in one
   * transaction.
   */
  async prepareEditBatch(
    itemId: string,
    layerId: string,
    user: AuthUser,
    batch: EditBatch,
    opts: {
      shareScope?: FeatureScopeFilter;
      isTable?: boolean;
      ownRowOnlyFields?: ReadonlySet<string>;
      /** Global ids of features every layer of the request adds, so a
       *  related record may name a parent added in the same call. */
      pendingParentIds?: ReadonlySet<string>;
      /** The caller's reach on related tables; see planRelatedDelete. */
      cascadeScopeFor?: CascadeScopeResolver;
    },
  ): Promise<EditPlan> {
    const isTable = opts.isTable === true;
    const adds: EditOutcome[] = batch.adds.map(() => ({ ok: true }));
    const updates: EditOutcome[] = batch.updates.map((u) => ({ ok: true, globalId: u.globalId }));
    const deletes: EditOutcome[] = batch.deletes.map((id) => ({ ok: true, globalId: id }));
    const messageOf = (err: unknown): string =>
      err instanceof BadRequestException || err instanceof NotFoundException
        ? String((err.getResponse() as { message?: unknown }).message ?? err.message)
        : err instanceof Error
          ? err.message
          : String(err);

    const schema = await this.loadLayerSchema(itemId, layerId);
    const mapRules = await this.mapRulesFor(itemId, layerId);

    const addProps: Array<Record<string, unknown> | undefined> = [];
    for (let i = 0; i < batch.adds.length; i++) {
      const a = batch.adds[i]!;
      if (a.globalId !== undefined && !isUuid(a.globalId)) {
        failEdit(adds, i, 1000, 'The GlobalID is not a valid id.');
        addProps.push(undefined);
        continue;
      }
      try {
        const [v] = await this.validateAll(itemId, layerId, [{ properties: await this.markPicks(user, mapRules, this.cleanMaps(mapRules, a.properties)), geometry: a.geometry }], 'create', user, { schema });
        addProps.push(v);
      } catch (err) {
        failEdit(adds, i, 1000, messageOf(err));
        addProps.push(undefined);
      }
    }
    const parentLink = schema.relations?.parent;
    const pending = opts.pendingParentIds
      ? new Set([...opts.pendingParentIds].map((id) => id.toLowerCase()))
      : undefined;
    const keyFailure = async (key: unknown): Promise<string | null> => {
      const problem = await this.findParentKeyProblem(itemId, schema, [
        typeof key === 'string' ? key.toLowerCase() : key,
      ], pending);
      if (!problem) return null;
      return problem.kind === 'required'
        ? `A record in ${parentLink!.recordName.trim()} has to belong to a feature.`
        : 'The feature this record belongs to does not exist, or was deleted.';
    };
    if (parentLink) {
      this.normalizeKeys(schema, addProps);
      for (let i = 0; i < batch.adds.length; i++) {
        if (!adds[i]!.ok) continue;
        const msg = await keyFailure(addProps[i]?.[parentLink.fkColumn]);
        if (msg) failEdit(adds, i, 1000, msg);
      }
    }

    // Every update and delete target, read once, inside the write scope.
    // Ids are compared in lower case: the database hands back lower-case uuids, and a client may write them in upper case
    // (iOS did until 2.4.1), which must find the same record.
    const targetIds = [...new Set([...batch.updates.map((u) => u.globalId), ...batch.deletes])]
      .filter((id) => isUuid(id))
      .map((id) => id.toLowerCase());
    const existing = new Map<string, DataLayerFeatureOut>();
    for (let i = 0; i < targetIds.length; i += 1000) {
      const page = await this.dataLayer.listFeatures({
        itemId,
        layerId,
        entityIds: targetIds.slice(i, i + 1000),
        limit: 1000,
        ...(opts.shareScope ?? {}),
        ...(isTable ? { isTable: true } : {}),
      });
      for (const f of page.features) existing.set(String(f.id).toLowerCase(), f as DataLayerFeatureOut);
    }

    const touched = new Set<string>();
    const updateWrites: EditPlan['updateWrites'] = [];
    for (let i = 0; i < batch.updates.length; i++) {
      const u = batch.updates[i]!;
      const key = u.globalId.toLowerCase();
      const cur = existing.get(key);
      if (!cur) {
        failEdit(updates, i, 1019, 'The feature does not exist, or you cannot edit it.');
        continue;
      }
      if (touched.has(key)) {
        failEdit(updates, i, 1000, 'The same feature is edited twice in one request.');
        continue;
      }
      touched.add(key);
      try {
        const given =
          u.properties !== undefined
            ? dropGpsReviewFieldsOnPeerRow(
                opts.ownRowOnlyFields,
                (await this.markPicks(user, mapRules, this.cleanMaps(mapRules, u.properties, stripUnderscoreKeys(cur.properties)), stripUnderscoreKeys(cur.properties))) ?? u.properties,
                cur.properties._created_by,
                user.id,
              )
            : undefined;
        // A move with no attribute change still reruns the rules that read the shape.
        const forRules = given ?? (u.geometry !== undefined && (schema.rules?.length ?? 0) > 0 ? {} : undefined);
        const patch =
          forRules !== undefined
            ? ((
                await this.validateAll(
                  itemId,
                  layerId,
                  [
                    {
                      properties: forRules,
                      existing: stripUnderscoreKeys(cur.properties),
                      geometry: u.geometry !== undefined ? u.geometry : cur.geometry,
                      geometryChanged: u.geometry !== undefined,
                    },
                  ],
                  'patch',
                  user,
                  { schema },
                )
              )[0] ?? forRules)
            : {};
        if (parentLink && parentLink.fkColumn in patch) {
          this.normalizeKeys(schema, [patch as Record<string, unknown>]);
          const before = cur.properties[parentLink.fkColumn];
          const after = (patch as Record<string, unknown>)[parentLink.fkColumn];
          if (after !== before) {
            const msg = await keyFailure(after);
            if (msg) {
              failEdit(updates, i, 1000, msg);
              continue;
            }
          }
        }
        const head = cur.properties._observation_id;
        updateWrites.push({
          i,
          properties: { ...stripUnderscoreKeys(cur.properties), ...stripUnderscoreKeys(patch) },
          geometry: isTable ? null : u.geometry !== undefined ? u.geometry : (cur.geometry as GeoJsonGeometry | null),
          before: cur.geometry,
          previousProperties: cur.properties,
          ...(typeof head === 'string' ? { head } : {}),
        });
      } catch (err) {
        failEdit(updates, i, 1000, messageOf(err));
      }
    }

    const deleteWrites: EditPlan['deleteWrites'] = [];
    for (let i = 0; i < batch.deletes.length; i++) {
      const id = batch.deletes[i]!.toLowerCase();
      const cur = existing.get(id);
      if (!cur) {
        failEdit(deletes, i, 1019, 'The feature does not exist, or you cannot edit it.');
        continue;
      }
      if (touched.has(id)) {
        failEdit(deletes, i, 1000, 'The same feature is edited twice in one request.');
        continue;
      }
      touched.add(id);
      // ArcGIS Pro and QGIS warn on their own, so a 'delete' table
      // cascades here like an Esri composite relationship; a 'block'
      // table refuses the delete.
      let cascade: EditPlan['deleteWrites'][number]['cascade'];
      if ((schema.relations?.children.length ?? 0) > 0) {
        try {
          const plan = await this.planRelatedDelete(itemId, layerId, [id], schema, opts.cascadeScopeFor);
          if (plan.counts.some((c) => c.onParentDelete === 'block' || (c.othersCount ?? 0) > 0)) {
            failEdit(deletes, i, 1000, String((recordsExistError(plan.counts).getResponse() as { message: string }).message));
            continue;
          }
          if (plan.cascade.length > 0) cascade = plan.cascade;
        } catch (err) {
          failEdit(deletes, i, 1000, messageOf(err));
          continue;
        }
      }
      const head = cur.properties._observation_id;
      deleteWrites.push({
        i,
        before: cur.geometry,
        ...(typeof head === 'string' ? { head } : {}),
        ...(cascade ? { cascade } : {}),
      });
    }

    return { layerId, isTable, batch, addProps, updateWrites, deleteWrites, adds, updates, deletes };
  }

  /**
   * Write prepared plans of one item in one transaction. With
   * `rollbackOnFailure` a failed check or a feature changed by someone
   * else since it was read means nothing is written, and every edit
   * that would have passed reports that it was not applied. Without
   * it, what passes is written and the rest report their own error.
   */
  async commitEditPlans(
    itemId: string,
    user: AuthUser,
    plans: EditPlan[],
    rollbackOnFailure: boolean,
  ): Promise<EditBatchResult[]> {
    const result = (p: EditPlan, applied: boolean): EditBatchResult => ({
      layerId: p.layerId,
      adds: p.adds,
      updates: p.updates,
      deletes: p.deletes,
      applied,
    });
    const notApplied = (): EditBatchResult[] =>
      plans.map((p) => {
        const mark = (list: EditOutcome[]): EditOutcome[] =>
          list.map((o) =>
            o.ok
              ? {
                  ok: false,
                  code: 1000,
                  message: 'Not applied: another edit in this request failed.',
                  ...(o.globalId ? { globalId: o.globalId } : {}),
                }
              : o,
          );
        return { layerId: p.layerId, adds: mark(p.adds), updates: mark(p.updates), deletes: mark(p.deletes), applied: false };
      });
    const anyFailed = plans.some((p) => [...p.adds, ...p.updates, ...p.deletes].some((o) => !o.ok));
    if (rollbackOnFailure && anyFailed) return notApplied();

    const principal = { sub: user.id, displayName: user.username ?? '' };
    const conflict = new Error('applyEdits conflict');
    const layerIds = [
      ...new Set([
        ...plans.map((p) => p.layerId),
        ...plans.flatMap((p) => p.deleteWrites.flatMap((d) => (d.cascade ?? []).map((c) => c.layerId))),
      ]),
    ];
    try {
      await this.dataLayer.commitLayersSync(itemId, layerIds, async ({ tx, sourceFor }) => {
        const wroteLayers = new Set<string>();
        for (const p of plans) {
          const source = sourceFor(p.layerId);
          const layerId = p.layerId;
          const addIdx = p.batch.adds.map((_, i) => i).filter((i) => p.adds[i]!.ok);
          if (addIdx.length > 0) {
            const args: CreateFeatureArgs[] = addIdx.map((i) => {
              const a = p.batch.adds[i]!;
              return {
                itemId,
                layerId,
                principal,
                source,
                ...(a.globalId !== undefined ? { globalId: a.globalId } : {}),
                ...(p.addProps[i] !== undefined ? { properties: p.addProps[i] } : {}),
                geometry: p.isTable ? null : a.geometry,
              };
            });
            const written = await this.dataLayer.writeFeaturesCreateIdempotent(args, tx);
            written.forEach((w, k) => {
              p.adds[addIdx[k]!] = { ok: true, globalId: w.globalId };
              if (!w.deduplicated) wroteLayers.add(layerId);
            });
          }
          for (const u of p.updateWrites) {
            if (!p.updates[u.i]!.ok) continue;
            const r = await this.dataLayer.writeFeatureUpdate(
              {
                itemId,
                layerId,
                globalId: p.batch.updates[u.i]!.globalId,
                principal,
                source,
                properties: u.properties,
                geometry: u.geometry,
                ...(u.head !== undefined ? { expectedHeadObservationId: u.head } : {}),
              },
              tx,
            );
            if ('conflict' in r) {
              if (rollbackOnFailure) throw conflict;
              failEdit(p.updates, u.i, 1000, 'Someone else changed this feature since it was read. Refresh and try again.');
            } else {
              wroteLayers.add(layerId);
            }
          }
          for (const d of p.deleteWrites) {
            if (!p.deletes[d.i]!.ok) continue;
            const r = await this.dataLayer.writeFeatureDelete(
              {
                itemId,
                layerId,
                globalId: p.batch.deletes[d.i]!,
                principal,
                source,
                ...(d.head !== undefined ? { expectedHeadObservationId: d.head } : {}),
              },
              tx,
            );
            if ('conflict' in r) {
              if (rollbackOnFailure) throw conflict;
              failEdit(p.deletes, d.i, 1000, 'Someone else changed this feature since it was read. Refresh and try again.');
            } else {
              wroteLayers.add(layerId);
              for (const c of d.cascade ?? []) {
                await this.dataLayer.writeFeaturesDelete(
                  c.ids.map((id) => ({ itemId, layerId: c.layerId, globalId: id, principal, source: sourceFor(c.layerId) })),
                  tx,
                );
                wroteLayers.add(c.layerId);
              }
            }
          }
        }
        return { wroteLayers, value: null };
      });
    } catch (err) {
      if (err !== conflict) throw err;
      return notApplied().map((r) => ({
        ...r,
        updates: r.updates.map((o) =>
          !o.ok && o.message.startsWith('Not applied')
            ? { ...o, message: 'Not applied: a feature in this request was changed by someone else since it was read.' }
            : o,
        ),
      }));
    }

    for (const p of plans) {
      const writtenAdds = p.batch.adds.map((_, i) => i).filter((i) => p.adds[i]!.ok);
      const writtenUpdates = p.updateWrites.filter((u) => p.updates[u.i]!.ok);
      const writtenDeletes = p.deleteWrites.filter((d) => p.deletes[d.i]!.ok);
      if (this.formPhotos && writtenAdds.length + writtenUpdates.length > 0) {
        await this.formPhotos.reconcileFormPhotos({
          itemId,
          layerId: p.layerId,
          userId: user.id,
          features: [
            ...writtenAdds.flatMap((i) => {
              const out = p.adds[i]!;
              return out.ok && out.globalId ? [{ featureId: out.globalId, properties: p.addProps[i] }] : [];
            }),
            ...writtenUpdates.map((u) => ({
              featureId: p.batch.updates[u.i]!.globalId,
              properties: u.properties,
              previous: u.previousProperties,
            })),
          ],
        });
      }
      if (writtenAdds.length + writtenUpdates.length > 0) {
        void this.cacheRefresh.notifySourceWrite(itemId, p.layerId, [
          ...writtenAdds.map((i) => p.addProps[i]),
          ...writtenUpdates.map((u) => u.properties),
        ]);
      }
      if (p.isTable) continue;
      if (writtenAdds.length > 0) {
        this.scheduleBboxRefresh(itemId, { kind: 'insert', geometries: writtenAdds.map((i) => p.batch.adds[i]!.geometry) });
      }
      if (writtenUpdates.length > 0) {
        this.scheduleBboxRefresh(itemId, {
          kind: 'update',
          before: writtenUpdates.map((u) => u.before),
          after: writtenUpdates.map((u) => u.geometry),
        });
      }
      if (writtenDeletes.length > 0) {
        this.scheduleBboxRefresh(itemId, {
          kind: 'delete',
          geometries: [
            ...writtenDeletes.map((d) => d.before),
            ...writtenDeletes.flatMap((d) => this.cascadeGeometries(d.cascade ?? [])),
          ],
        });
      }
    }
    return plans.map((p) => result(p, true));
  }

  /** Soft-delete a feature by appending a `kind: 'delete'`
   *  observation. The read path filters tombstones out, so the
   *  entity disappears from feature collections; nothing is
   *  physically removed from the log. */
  async deleteFeature(
    itemId: string,
    layerId: string,
    featureId: string,
    user: AuthUser,
    opts: {
      /** Same contract as updateFeature's `shareScope`. */
      shareScope?: FeatureScopeFilter;
      /** Table sublayer: the geo limit has no geometry to clip. */
      isTable?: boolean;
      baseObservationId?: string;
      checkOnly?: boolean;
      /** Same contract as updateFeature's `ownEditWindow`. */
      ownEditWindow?: OwnEditWindow;
      /**
       * The caller confirmed that related records go with this feature
       * (the person saw the count). Without it a delete that would
       * cascade answers 409 RELATED_RECORDS_EXIST with the counts.
       */
      deleteRelated?: boolean;
      /** The caller's reach on related tables; see planRelatedDelete. */
      cascadeScopeFor?: CascadeScopeResolver;
    } = {},
  ): Promise<
    | void
    | {
        ok: true;
        headObservationId: string | null;
        syncVersion: number;
        /** Related records the delete would take with it, when any. */
        related?: RelatedCount[];
      }
  > {
    const current = await this.dataLayer.listFeatures({
      itemId,
      layerId,
      entity: featureId,
      ...(opts.shareScope ?? {}),
      ...(opts.isTable === true ? { isTable: true } : {}),
    });
    if (current.features.length === 0) {
      throw new NotFoundException('Feature not found');
    }
    const existing = current.features[0]!;
    if (opts.shareScope?.ownRowsOnly !== undefined || opts.ownEditWindow?.allRows) {
      assertInsideOwnEditWindow(existing.properties, opts.ownEditWindow);
    }
    if (
      opts.baseObservationId !== undefined &&
      !(await this.dataLayer.headIsOrOnlyRouteFillsSince(itemId, layerId, featureId, opts.baseObservationId, existing.properties._observation_id))
    ) {
      throw await this.raiseFeatureConflict({
        itemId,
        layerId,
        featureId,
        op: 'delete',
        current: existing,
        losingSide: null,
        baseObservationId: opts.baseObservationId,
      });
    }

    // Related records. A dry run reports them so the client can warn
    // before the real delete; a 'block' table, or a cascade nobody
    // confirmed, refuses the delete with the counts.
    const plan = await this.planRelatedDelete(itemId, layerId, [featureId], undefined, opts.cascadeScopeFor);
    if (opts.checkOnly === true) {
      const syncVersion = await this.readLayerSyncVersion(itemId, layerId);
      const head = existing.properties._observation_id;
      return {
        ok: true,
        headObservationId: typeof head === 'string' ? head : null,
        syncVersion,
        ...(plan.counts.length > 0 ? { related: plan.counts } : {}),
      };
    }
    if (
      plan.counts.some((c) => c.onParentDelete === 'block' || (c.othersCount ?? 0) > 0) ||
      (plan.cascade.length > 0 && opts.deleteRelated !== true)
    ) {
      throw recordsExistError(plan.counts);
    }

    const principal = { sub: user.id, displayName: user.username ?? '' };
    const deleteParent = (
      tx: Parameters<Parameters<DataLayerEngine['commitLayerSync']>[2]>[0]['tx'],
      source: Parameters<Parameters<DataLayerEngine['commitLayerSync']>[2]>[0]['source'],
    ) =>
      this.dataLayer.writeFeatureDelete(
        {
          itemId,
          layerId,
          globalId: featureId,
          principal,
          source,
          ...(opts.baseObservationId !== undefined
            ? { expectedHeadObservationId: opts.baseObservationId }
            : {}),
        },
        tx,
      );
    const cascadeLayers = [...new Set(plan.cascade.map((c) => c.layerId))];
    const committed =
      cascadeLayers.length === 0
        ? await this.dataLayer.commitLayerSync(itemId, layerId, async ({ tx, source }) => {
            const written = await deleteParent(tx, source);
            return { wrote: !('conflict' in written), value: written };
          })
        : // The parent and every cascaded record go in one transaction,
          // each layer's cursor bumped once.
          await this.dataLayer.commitLayersSync<
            Awaited<ReturnType<DataLayerEngine['writeFeatureDelete']>>
          >(itemId, [layerId, ...cascadeLayers], async ({ tx, sourceFor }) => {
            const written = await deleteParent(tx, sourceFor(layerId));
            if ('conflict' in written) return { wroteLayers: new Set<string>(), value: written };
            for (const c of plan.cascade) {
              await this.dataLayer.writeFeaturesDelete(
                c.ids.map((id) => ({
                  itemId,
                  layerId: c.layerId,
                  globalId: id,
                  principal,
                  source: sourceFor(c.layerId),
                })),
                tx,
              );
            }
            return { wroteLayers: new Set([layerId, ...cascadeLayers]), value: written };
          });
    const written = committed.value;
    if ('conflict' in written) {
      const now = await this.dataLayer.listFeatures({
        itemId,
        layerId,
        entity: featureId,
        ...(opts.shareScope ?? {}),
        ...(opts.isTable === true ? { isTable: true } : {}),
      });
      throw await this.raiseFeatureConflict({
        itemId,
        layerId,
        featureId,
        op: 'delete',
        current: now.features[0] ?? null,
        losingSide: null,
        ...(opts.baseObservationId !== undefined
          ? { baseObservationId: opts.baseObservationId }
          : {}),
      });
    }
    this.scheduleBboxRefresh(itemId, {
      kind: 'delete',
      geometries: [current.features[0]!.geometry, ...this.cascadeGeometries(plan.cascade)],
    });
  }

  /** Geometries of cascaded spatial records, for the extent refresh. */
  private cascadeGeometries(
    cascade: ReadonlyArray<{ geometries: unknown[]; isTable: boolean }>,
  ): unknown[] {
    return cascade.filter((c) => !c.isTable).flatMap((c) => c.geometries);
  }

  /**
   * Persist a losing-side conflict on the layer (capped ring buffer)
   * and throw FeatureConflictException with losingSide + artifact id.
   */
  private async raiseFeatureConflict(args: {
    itemId: string;
    layerId: string;
    featureId: string;
    op: 'update' | 'delete';
    current: DataLayerFeatureOut | null;
    losingSide: DataLayerFeatureOut | null;
    baseObservationId?: string;
  }): Promise<FeatureConflictException> {
    const artifactId = await this.recordSyncConflict(args);
    return new FeatureConflictException(args.current, {
      losingSide: args.losingSide,
      ...(artifactId !== undefined ? { conflictArtifactId: artifactId } : {}),
    });
  }

  /** Append one sync-conflict artifact onto the layer JSON. Best-effort:
   *  a failed stamp must not mask the 409 the client needs. */
  private async recordSyncConflict(args: {
    itemId: string;
    layerId: string;
    featureId: string;
    op: 'update' | 'delete';
    current: DataLayerFeatureOut | null;
    losingSide: DataLayerFeatureOut | null;
    baseObservationId?: string;
  }): Promise<string | undefined> {
    const id = randomUUID();
    const entry = {
      id,
      at: new Date().toISOString(),
      featureId: args.featureId,
      op: args.op,
      ...(args.baseObservationId !== undefined
        ? { baseObservationId: args.baseObservationId }
        : {}),
      losingSide: boundConflictSide(args.losingSide),
      current: boundConflictSide(args.current),
    };
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        const row = await this.prisma.item.findFirst({
          where: { id: args.itemId },
          select: { data: true, updatedAt: true },
        });
        if (!row) return undefined;
        const data = row.data as {
          version?: number;
          layers?: Array<Record<string, unknown>>;
        } | null;
        if (!data || data.version !== 3 || !Array.isArray(data.layers)) {
          return undefined;
        }
        const idx = data.layers.findIndex((l) => l.id === args.layerId);
        if (idx < 0) return undefined;
        const layer = data.layers[idx]!;
        const prev = Array.isArray(layer.syncConflicts)
          ? (layer.syncConflicts as unknown[])
          : [];
        const nextConflicts = trimConflictRing([...prev, entry].slice(-MAX_SYNC_CONFLICTS));
        const nextLayers = data.layers.slice();
        nextLayers[idx] = { ...layer, syncConflicts: nextConflicts };
        const updated = await this.prisma.item.updateMany({
          where: { id: args.itemId, updatedAt: row.updatedAt },
          data: {
            data: { ...(data as object), layers: nextLayers } as never,
          },
        });
        if (updated.count === 1) return id;
      }
    } catch (err) {
      this.log.warn(
        `recordSyncConflict failed for ${args.itemId}/${args.layerId}: ${
          err instanceof Error ? err.message : err
        }`,
      );
    }
    return undefined;
  }

  /**
   * Drop one sync-conflict artifact by id from the layer JSON
   * (R6-sync-conflict-dismiss). Caller must already have asserted
   * edit permission. Clears a reviewed / re-applied card without
   * rewriting other artifacts.
   */
  async dismissSyncConflict(args: {
    itemId: string;
    layerId: string;
    conflictId: string;
  }): Promise<{ dismissed: boolean }> {
    const conflictId = args.conflictId.trim();
    if (!conflictId) {
      throw new BadRequestException('conflictId is required');
    }

    for (let attempt = 0; attempt < 5; attempt++) {
      const row = await this.prisma.item.findFirst({
        where: { id: args.itemId },
        select: { data: true, updatedAt: true, type: true },
      });
      if (!row) {
        throw new NotFoundException('Item not found');
      }
      if (row.type !== 'data_layer') {
        throw new BadRequestException('Sync conflicts only exist on data layers');
      }
      const data = row.data as {
        version?: number;
        layers?: Array<Record<string, unknown>>;
      } | null;
      if (!data || data.version !== 3 || !Array.isArray(data.layers)) {
        throw new BadRequestException('Sync conflicts require a v3 data layer');
      }
      const idx = data.layers.findIndex((l) => l.id === args.layerId);
      if (idx < 0) {
        throw new NotFoundException('Layer not found');
      }
      const layer = data.layers[idx]!;
      const prev = Array.isArray(layer.syncConflicts)
        ? (layer.syncConflicts as Array<{ id?: unknown }>)
        : [];
      const nextConflicts = prev.filter((c) => c?.id !== conflictId);
      if (nextConflicts.length === prev.length) {
        throw new NotFoundException('Sync conflict not found');
      }
      const nextLayers = data.layers.slice();
      nextLayers[idx] = { ...layer, syncConflicts: nextConflicts };
      const updated = await this.prisma.item.updateMany({
        where: { id: args.itemId, updatedAt: row.updatedAt },
        data: {
          data: { ...(data as object), layers: nextLayers } as never,
        },
      });
      if (updated.count === 1) return { dismissed: true };
    }
    throw new ConflictException(
      'Could not dismiss that sync conflict; try again.',
    );
  }

  /**
   * Bulk attribute calculation across a scope of features (#83).
   * Parses + validates the expression once, evaluates it per row
   * against current property values, and either returns a preview
   * (dryRun) or emits one update observation per affected row via
   * the engine's bulk write path.
   *
   * Hard server cap (MAX_CALC_FIELD_ROWS) so a runaway client can't
   * queue a 5M-row job synchronously.  Callers that genuinely need
   * to recalc tens of thousands of rows should keep the cap in mind
   * and split into smaller scope batches.
   *
   * Output coercion follows outputType: 'number' casts the JS
   * evaluator's result through Number() and rejects NaN; 'string'
   * casts to String(); 'boolean' to Boolean().  null values pass
   * through (the column on that row is cleared).
   */
  async calculateField(args: {
    itemId: string;
    /** The org that owns the item; its time zone is used for today(). */
    orgId: string;
    layerId: string;
    expression: string;
    outputName: string;
    outputType: 'number' | 'string' | 'boolean';
    scope: 'all' | 'selection';
    selectedIds?: string[];
    dryRun: boolean;
    user: AuthUser;
    /** The caller's write scope. Rows outside it are neither
     *  counted, previewed nor written. */
    shareScope?: FeatureScopeFilter;
    isTable?: boolean;
    /**
     * A field the layer does not declare yet. The calculation is
     * checked and previewed as if it existed, so a new destination
     * field can be tried before the schema is touched. The caller adds
     * it to the schema before the real run.
     */
    virtualField?: FeatureField;
  }): Promise<{
    totalRows: number;
    appliedRows: number;
    sample: Array<{
      id: string;
      oldValue: unknown;
      newValue: unknown;
      /** Why this row was left as it was, when it was. */
      reason?: string;
    }>;
    errors: number;
    conflicts: number;
  }> {
    if (!FIELD_NAME_RE.test(args.outputName)) {
      throw new BadRequestException(
        'outputName must match [a-z_][a-z0-9_]* (letters, digits, underscores; not starting with a digit)',
      );
    }
    await this.refuseMapField(args.itemId, args.layerId, [args.outputName], 'A calculation cannot write');
    let ast;
    try {
      ast = parseExpression(args.expression);
    } catch (err) {
      if (err instanceof ExpressionError) {
        throw new BadRequestException(
          `expression: ${err.message} (at character ${err.pos + 1})`,
        );
      }
      throw err;
    }

    // 'selection' scope must never fall through to the whole layer:
    // an empty or malformed selection here would silently widen the
    // write to every row (the exact failure mode #selection-scope
    // shipped with, when entityIds was dropped on the engine floor).
    // Validate the ids up front so the engine's ::uuid casts can't
    // 500 and so the documented row cap applies to the selection
    // itself, not just the rows it happens to match.
    let selectionIds: string[] | undefined;
    if (args.scope === 'selection') {
      const ids = args.selectedIds ?? [];
      if (ids.length === 0) {
        throw new BadRequestException(
          "scope 'selection' requires a non-empty selectedIds list",
        );
      }
      if (ids.length > MAX_CALC_FIELD_ROWS) {
        throw new BadRequestException(
          `Calculate Field is capped at ${MAX_CALC_FIELD_ROWS} rows per call; narrow the scope or split into smaller batches`,
        );
      }
      if (ids.some((id) => !isUuid(id))) {
        throw new BadRequestException(
          'selectedIds must be feature ids (UUIDs)',
        );
      }
      selectionIds = ids;
    }

    // Fetch the affected entities.  In 'selection' mode we limit
    // to selectedIds; otherwise we pull every entity in the
    // sublayer.  The scope (own rows and geo limit) + isTable mirror
    // the regular update path so share limits are respected.
    const features = await this.dataLayer.listFeatures({
      itemId: args.itemId,
      layerId: args.layerId,
      ...(selectionIds !== undefined ? { entityIds: selectionIds } : {}),
      ...(args.shareScope ?? {}),
      ...(args.isTable === true ? { isTable: true } : {}),
      // Enforce the cap in SQL. Without a limit the engine default of
      // 100,000 full features (geometry included) was loaded before
      // the cap below was checked, enough to exhaust a replica.
      limit: MAX_CALC_FIELD_ROWS + 1,
    });

    const total = features.features.length;
    if (total > MAX_CALC_FIELD_ROWS) {
      throw new BadRequestException(
        `Calculate Field is capped at ${MAX_CALC_FIELD_ROWS} rows per call; narrow the scope or split into smaller batches`,
      );
    }

    // Check the expression against the layer's DECLARED schema.
    //
    // This used to seed the field list from the first row's property
    // keys, which meant the type of every reference was 'unknown' (so
    // `acres + owner` type-checked) and a field absent from row one
    // read as a typo. The declared schema is now available, so use it.
    // Layers with no schema keep the old row-sampled behaviour,
    // because there is nothing better to check against.
    const loadedSchema = await this.loadLayerSchema(args.itemId, args.layerId);
    const { pickLists } = loadedSchema;
    const layerFields: FeatureField[] = args.virtualField
      ? [...loadedSchema.fields, args.virtualField]
      : loadedSchema.fields;
    const schemaRefs: FieldRef[] =
      layerFields.length > 0
        ? layerFields.map((f) => ({ name: f.name, type: fieldRefTypeFor(f.type) }))
        : Object.keys(features.features[0]?.properties ?? {}).map((name) => ({
            name,
            type: 'unknown' as const,
          }));
    const checkOpts = {
      fields: schemaRefs,
      allowUnknownFields: layerFields.length === 0,
    };
    const timeZone = await expressionTimeZone(this.prisma, args.orgId);
    // An expression that reads other rows (related tables, other
    // layers, nearby features) runs in SQL, where those rows are; the
    // values are computed up front for every affected row and the
    // per-row loop below uses them.
    let sqlValues: Map<string, unknown> | null = null;
    if (usesDataAccess(ast)) {
      const item = await this.prisma.item.findFirst({
        where: { id: args.itemId },
        include: { shares: true },
      });
      if (!item) throw new NotFoundException('Item not found');
      if (!this.expressions) {
        throw new BadRequestException('Expressions that read other rows are not available here');
      }
      sqlValues = await this.expressions.valuesForFeatures({
        viewer: args.user,
        item,
        layerId: args.layerId,
        expression: args.expression,
        ids: features.features.map((f) => String(f.id)),
        as: args.outputType,
      });
    }
    const analysis = sqlValues
      ? { issues: [] as Array<{ message: string; pos: number }> }
      : checkExpression(ast, checkOpts);
    if (analysis.issues.length > 0) {
      throw new BadRequestException(
        `expression: ${analysis.issues
          .map((i) => `${i.message} (at character ${i.pos + 1})`)
          .join('; ')}`,
      );
    }

    // The output has to be a field the layer actually declares.
    // Without this, Calculate Field invents a column: the value lands
    // in the JSONB attributes, the attribute table (which renders
    // declared fields) never shows it, and the author concludes the
    // calculation silently did nothing.
    const outputField = layerFields.find((f) => f.name === args.outputName);
    if (layerFields.length > 0 && !outputField) {
      throw new BadRequestException(
        `This layer has no field called "${args.outputName}". Add it to the layer first, then run the calculation.`,
      );
    }

    // Compute (oldValue, newValue) per row.  Eval failures (e.g. a
    // row missing a referenced field) collapse to null + count
    // toward `errors`; the operation continues so a few bad rows
    // don't abort a 5000-row recalc.
    let errors = 0;
    // The layer's rules run on every write, this one included: rules
    // that read the calculated field are recomputed and constraints are
    // checked. A row the rules refuse is left as it was and counted.
    const calcRules = loadedSchema.rules ?? [];
    const alwaysRule = calcRules.find(
      (r) => r.enabled !== false && r.kind === 'calculate' && r.field === args.outputName && r.overwrite === 'always',
    );
    if (alwaysRule) {
      throw new BadRequestException(
        `A rule on this layer always recalculates "${args.outputName}" (${alwaysRule.name ?? alwaysRule.id}). Change or turn off that rule first.`,
      );
    }
    const calcRuleSources = calcRules.length > 0 ? await this.loadRuleSources(loadedSchema) : [];
    const sample: Array<{ id: string; oldValue: unknown; newValue: unknown; reason?: string }> = [];
    const updates: Array<{
      id: string;
      newProperties: Record<string, unknown>;
      geometry: GeoJsonGeometry | null;
    }> = [];
    for (const f of features.features) {
      const oldValue = (f.properties as Record<string, unknown>)[args.outputName];
      let raw: unknown;
      try {
        raw = sqlValues ? (sqlValues.get(String(f.id)) ?? null) : evaluateExpressionValue(ast, {
          ...checkOpts,
          properties: f.properties as Record<string, unknown>,
          geometry: f.geometry ?? null,
          as: args.outputType,
          timeZone,
        });
      } catch {
        errors += 1;
        raw = null;
      }
      let coerced = coerceOutputValue(raw, args.outputType);

      // The computed value still has to satisfy the target field:
      // outputType is what the AUTHOR asked the expression to produce,
      // which is not necessarily what the column declares, and it says
      // nothing at all about domains, ranges or field length. A row
      // whose result the field cannot hold counts as an error and is
      // left untouched rather than written as a value that would fail
      // the same check on the way back in.
      if (outputField) {
        const check = validateFeatureProperties(
          [outputField],
          { [args.outputName]: coerced },
          { mode: 'patch', pickLists, roundComputed: [args.outputName] },
        );
        if (!check.ok) {
          errors += 1;
          if (sample.length < 5) {
            sample.push({
              id: String(f.id),
              oldValue,
              newValue: oldValue,
              reason: check.violations[0]?.message ?? 'The field cannot hold this value.',
            });
          }
          continue;
        }
        coerced = check.value[args.outputName];
      }

      if (sample.length < 5) {
        sample.push({ id: String(f.id), oldValue, newValue: coerced });
      }
      const cleanedProps = stripUnderscoreKeys(
        f.properties as Record<string, unknown>,
      );
      let ruleFilled: Record<string, unknown> = {};
      if (calcRules.length > 0) {
        try {
          const written = applyRulesToWrite({
            rules: calcRules,
            fields: layerFields,
            ...(loadedSchema.relations?.parent?.fkColumn ? { parentKeyColumn: loadedSchema.relations.parent.fkColumn } : {}),
            sources: calcRuleSources,
            mode: 'patch',
            properties: { [args.outputName]: coerced },
            existing: cleanedProps,
            geometry: f.geometry ?? null,
            nowMs: Date.now(),
            timeZone,
          });
          ruleFilled = written.properties;
          // What a rule filled is checked like any other value.
          const filledNames = Object.keys(ruleFilled).filter((k) => k !== args.outputName);
          const filledFields = layerFields.filter((fl) => filledNames.includes(fl.name));
          if (filledFields.length > 0) {
            const filled = Object.fromEntries(filledNames.map((k) => [k, ruleFilled[k]]));
            const chk = validateFeatureProperties(filledFields, filled, { mode: 'patch', pickLists });
            if (!chk.ok) throw new UnprocessableEntityException({ message: describeViolations(chk.violations) });
          }
        } catch (err) {
          if (!(err instanceof UnprocessableEntityException)) throw err;
          errors += 1;
          const shown = sample.findIndex((x) => x.id === String(f.id));
          const entry = { id: String(f.id), oldValue, newValue: oldValue, reason: describeRuleRefusal(err) };
          if (shown >= 0) sample[shown] = entry;
          continue;
        }
      }
      updates.push({
        id: String(f.id),
        newProperties: { ...cleanedProps, ...ruleFilled, [args.outputName]: coerced },
        geometry: (f.geometry ?? null) as GeoJsonGeometry | null,
      });
    }

    if (args.dryRun || updates.length === 0) {
      return { totalRows: total, appliedRows: 0, sample, errors, conflicts: 0 };
    }

    const principal = {
      sub: args.user.id,
      displayName: args.user.username ?? '',
    };
    // One lookup table instead of a scan of every feature per update,
    // which was quadratic (about 10^8 comparisons at the row cap) on
    // the event loop.
    const headById = new Map<string, unknown>();
    for (const f of features.features) {
      headById.set(String(f.id), f.properties._observation_id);
    }
    const missingHead = updates.filter((u) => {
      const head = headById.get(u.id);
      return typeof head !== 'string';
    });
    const fenced = updates.flatMap((u) => {
      const head = headById.get(u.id);
      if (typeof head !== 'string') return [];
      return [{
        itemId: args.itemId,
        layerId: args.layerId,
        globalId: u.id,
        principal,
        source: { kind: 'data_layer:write', details: { syncVersion: 0 } },
        properties: u.newProperties,
        geometry: u.geometry,
        expectedHeadObservationId: head,
      }];
    });
    const committed = await this.dataLayer.commitLayerSync(
      args.itemId,
      args.layerId,
      async ({ tx, source }) => {
        const written = await this.dataLayer.writeFeaturesUpdate(
          fenced.map((row) => ({ ...row, source })),
          tx,
        );
        return { wrote: written.applied.length > 0, value: written };
      },
    );
    for (const conflict of committed.value.conflicts) {
      const current = features.features.find((f) => String(f.id) === conflict.globalId);
      await this.recordSyncConflict({
        itemId: args.itemId,
        layerId: args.layerId,
        featureId: conflict.globalId,
        op: 'update',
        current: current ?? null,
        losingSide: null,
        ...(conflict.headObservationId
          ? { baseObservationId: conflict.headObservationId }
          : {}),
      });
    }
    const appliedRows = committed.value.applied.length;
    const conflictIds = new Set([
      ...missingHead.map((u) => u.id),
      ...committed.value.conflicts.map((c) => c.globalId),
    ]);

    if (appliedRows > 0) {
      void this.cacheRefresh.notifySourceWrite(
        args.itemId,
        args.layerId,
        updates
          .filter((u) => !conflictIds.has(u.id))
          .map((u) => u.newProperties),
      );
      const geometries = updates
        .filter((u) => !conflictIds.has(u.id))
        .map((u) => u.geometry);
      this.scheduleBboxRefresh(args.itemId, {
        kind: 'update',
        before: geometries,
        after: geometries,
      });
    }

    return {
      totalRows: total,
      appliedRows,
      sample,
      errors,
      conflicts: conflictIds.size,
    };
  }

  /**
   * Move every row's value from one attribute name to another, as one
   * new `update` observation per row that holds the old name (history
   * keeps the old name, current reads see the new one). Used by the
   * field rename: the schema changes name in the item data, and this
   * carries the stored values along so nothing is left under a name
   * the layer no longer declares.
   *
   * Rows that changed between the read and the write are re-read and
   * tried again; a row still in conflict after that fails the call.
   */
  async renameFieldValues(args: {
    itemId: string;
    layerId: string;
    from: string;
    to: string;
    user: AuthUser;
    isTable?: boolean;
    /** Resuming a stopped rename: a row already holding the new name keeps it. */
    keepExisting?: boolean;
  }): Promise<{ rewritten: number }> {
    let moved = 0;
    try {
      return await this.renameFieldValuesOnce(args, (n) => { moved = n; });
    } catch (err) {
      if (moved > 0) throw new PartialRenameException(moved, err);
      throw err;
    }
  }

  private async renameFieldValuesOnce(
    args: {
      itemId: string;
      layerId: string;
      from: string;
      to: string;
      user: AuthUser;
      isTable?: boolean;
      keepExisting?: boolean;
    },
    progress: (rewritten: number) => void,
  ): Promise<{ rewritten: number }> {
    if (!FIELD_NAME_RE.test(args.to) || !FIELD_NAME_RE.test(args.from)) {
      throw new BadRequestException(
        'Field names use letters, digits and underscores, and do not start with a digit.',
      );
    }
    await this.refuseMapField(args.itemId, args.layerId, [args.from, args.to], 'Values cannot be moved from or into');
    const principal = { sub: args.user.id, displayName: args.user.username ?? '' };
    let rewritten = 0;

    // Moves the value in one batch of rows and returns the entities whose
    // row changed since it was read (they are read again and retried).
    const moveBatch = async (batch: DataLayerFeatureOut[]): Promise<string[]> => {
      const rows = batch.map((f) => {
        const props = stripUnderscoreKeys(f.properties as Record<string, unknown>);
        const moved = moveFieldValue(props, args.from, args.to, args.keepExisting === true);
        return {
          itemId: args.itemId,
          layerId: args.layerId,
          globalId: String(f.id),
          principal,
          source: { kind: 'data_layer:write', details: { syncVersion: 0 } },
          properties: moved,
          geometry: (f.geometry ?? null) as GeoJsonGeometry | null,
          expectedHeadObservationId: (f.properties as Record<string, unknown>)
            ._observation_id as string,
        };
      });
      const committed = await this.dataLayer.commitLayerSync(
        args.itemId,
        args.layerId,
        async ({ tx, source }) => {
          const written = await this.dataLayer.writeFeaturesUpdate(
            rows.map((row) => ({ ...row, source })),
            tx,
          );
          return { wrote: written.applied.length > 0, value: written };
        },
      );
      rewritten += committed.value.applied.length;
      progress(rewritten);
      if (committed.value.applied.length > 0) {
        void this.cacheRefresh.notifySourceWrite(
          args.itemId,
          args.layerId,
          rows.map((r) => r.properties),
        );
      }
      return committed.value.conflicts.map((c) => String((c as { globalId?: unknown }).globalId ?? ''));
    };
    const holdsOldName = (f: DataLayerFeatureOut) => {
      const props = f.properties as Record<string, unknown>;
      return (
        Object.prototype.hasOwnProperty.call(props, args.from) &&
        typeof props._observation_id === 'string'
      );
    };

    // One walk over the layer in pages, so a layer of any size is read a
    // page at a time and only the rows that hold the old name are written.
    let conflicted: string[] = [];
    for await (const page of this.dataLayer.iterateFeatures({
      itemId: args.itemId,
      layerId: args.layerId,
      ...(args.isTable === true ? { isTable: true } : {}),
    })) {
      const todo = page.filter(holdsOldName);
      for (let i = 0; i < todo.length; i += RENAME_FIELD_BATCH) {
        conflicted.push(...(await moveBatch(todo.slice(i, i + RENAME_FIELD_BATCH))));
      }
    }

    // Rows that changed under the walk are read again, a few at a time.
    for (let attempt = 0; attempt < 3 && conflicted.length > 0; attempt += 1) {
      const again = conflicted.filter((id) => isUuidShape(id));
      conflicted = [];
      for (let i = 0; i < again.length; i += RENAME_FIELD_BATCH) {
        const fresh = await this.dataLayer.listFeatures({
          itemId: args.itemId,
          layerId: args.layerId,
          ...(args.isTable === true ? { isTable: true } : {}),
          entityIds: again.slice(i, i + RENAME_FIELD_BATCH),
        });
        const todo = fresh.features.filter(holdsOldName);
        if (todo.length > 0) conflicted.push(...(await moveBatch(todo)));
      }
    }
    if (conflicted.length === 0) return { rewritten };
    throw new ConflictException(
      'Some features kept changing while the field was renamed. Try again in a moment.',
    );
  }

  /**
   * Rewrite the text of one field row by row, as one new `update` observation per row whose value is in
   * `mapping` (old text to new text). Used when a field becomes a pick list and near-duplicates are merged:
   * history keeps the old spelling, sync carries the change to phones, and restore to a time works.
   * Rows that changed between the read and the write are read again; one still in conflict after three
   * tries fails the call (rows already written stay written, and a second run finishes the rest).
   */
  async rewriteFieldText(args: {
    itemId: string;
    layerId: string;
    field: string;
    mapping: ReadonlyMap<string, string>;
    user: AuthUser;
    isTable?: boolean;
  }): Promise<{ rewritten: number }> {
    if (!FIELD_NAME_RE.test(args.field)) {
      throw new BadRequestException('Field names use letters, digits and underscores, and do not start with a digit.');
    }
    await this.refuseMapField(args.itemId, args.layerId, [args.field], 'Values cannot be rewritten in');
    const principal = { sub: args.user.id, displayName: args.user.username ?? '' };
    let rewritten = 0;
    const needsChange = (f: DataLayerFeatureOut) => {
      const props = f.properties as Record<string, unknown>;
      const v = props[args.field];
      return typeof v === 'string' && args.mapping.has(v) && typeof props._observation_id === 'string';
    };
    const writeBatch = async (batch: DataLayerFeatureOut[]): Promise<string[]> => {
      const rows = batch.map((f) => {
        const props = stripUnderscoreKeys(f.properties as Record<string, unknown>);
        return {
          itemId: args.itemId,
          layerId: args.layerId,
          globalId: String(f.id),
          principal,
          source: { kind: 'data_layer:write', details: { syncVersion: 0 } },
          properties: withTextReplaced(props, args.field, args.mapping.get(props[args.field] as string) as string),
          geometry: (f.geometry ?? null) as GeoJsonGeometry | null,
          expectedHeadObservationId: (f.properties as Record<string, unknown>)._observation_id as string,
        };
      });
      const committed = await this.dataLayer.commitLayerSync(args.itemId, args.layerId, async ({ tx, source }) => {
        const written = await this.dataLayer.writeFeaturesUpdate(rows.map((row) => ({ ...row, source })), tx);
        return { wrote: written.applied.length > 0, value: written };
      });
      rewritten += committed.value.applied.length;
      if (committed.value.applied.length > 0) {
        void this.cacheRefresh.notifySourceWrite(args.itemId, args.layerId, rows.map((r) => r.properties));
      }
      return committed.value.conflicts.map((c) => String((c as { globalId?: unknown }).globalId ?? ''));
    };
    let conflicted: string[] = [];
    for await (const page of this.dataLayer.iterateFeatures({
      itemId: args.itemId,
      layerId: args.layerId,
      ...(args.isTable === true ? { isTable: true } : {}),
    })) {
      const todo = page.filter(needsChange);
      for (let i = 0; i < todo.length; i += RENAME_FIELD_BATCH) {
        conflicted.push(...(await writeBatch(todo.slice(i, i + RENAME_FIELD_BATCH))));
      }
    }
    for (let attempt = 0; attempt < 3 && conflicted.length > 0; attempt += 1) {
      const again = conflicted.filter((id) => isUuidShape(id));
      conflicted = [];
      for (let i = 0; i < again.length; i += RENAME_FIELD_BATCH) {
        const fresh = await this.dataLayer.listFeatures({
          itemId: args.itemId,
          layerId: args.layerId,
          ...(args.isTable === true ? { isTable: true } : {}),
          entityIds: again.slice(i, i + RENAME_FIELD_BATCH),
        });
        const todo = fresh.features.filter(needsChange);
        if (todo.length > 0) conflicted.push(...(await writeBatch(todo)));
      }
    }
    if (conflicted.length === 0) return { rewritten };
    throw new ConflictException(
      `Some features kept changing while values were merged (${rewritten} already merged). Run it again to finish.`,
    );
  }

  /**
   * Delta pull for field / QGIS sync. Returns observation rows after
   * the cursor `(since, after)`, under the same geo / own-rows clips
   * the caller already resolved. `syncVersion` in the response is the
   * layer's current counter (what the client should store once a walk
   * finishes). When `truncated` is true, `nextSince` and `nextAfter`
   * name the last row returned; send them back as `since` and `after`
   * to get the next page. See docs/sync-protocol.md.
   */
  async listDelta(
    itemId: string,
    layerId: string,
    since: number,
    opts: {
      limit?: number;
      after?: string;
      geoLimit?: GeoJsonGeometry;
      /** WGS84 [w, s, e, n] area the client caches; see listDeltaSince. */
      bbox?: [number, number, number, number];
      ownRowsOnly?: boolean;
      isTable?: boolean;
      userId?: string;
      /** Parents an area-limited reader may see; rows of a table only. */
      parentFkAnyFilter?: { column: string; parentIds: string[] };
      /** What this person may read of the layer, when the client asked for it (see accessFingerprint). */
      accessFingerprint?: string;
    } = {},
  ): Promise<{
    syncVersion: number;
    since: number;
    changes: DeltaChange[];
    truncated: boolean;
    nextSince?: number;
    nextAfter?: string;
    /** Set for a table read through its parents under an area limit; see parentClipFingerprint. */
    clipFingerprint?: string;
    /** Set when the client asked for it: a change of it means rows may have left this person's reach. */
    accessFingerprint?: string;
  }> {
    const limit = opts.limit ?? 1000;
    const fp = {
      ...(opts.parentFkAnyFilter !== undefined
        ? { clipFingerprint: parentClipFingerprint(opts.parentFkAnyFilter.parentIds) }
        : {}),
      ...(opts.accessFingerprint !== undefined ? { accessFingerprint: opts.accessFingerprint } : {}),
    };
    // Read the cursor before the changes. Read after, a write that
    // commits between the two statements would advance syncVersion
    // without appearing in `changes`, and the client would skip it for
    // good. Read before, that write is sent again next time, which is
    // harmless because applying a change is idempotent.
    const syncVersion = await this.readLayerSyncVersion(itemId, layerId);
    // Nothing changed since the client's cursor. The delta query has
    // no index on the stamped version and reads the whole scope, so
    // a device polling an idle large layer paid a full scan per poll.
    if (opts.after === undefined && since >= syncVersion) {
      return { syncVersion, since, changes: [], truncated: false, ...fp };
    }
    const changes = await this.dataLayer.listDeltaSince({
      itemId,
      layerId,
      since,
      ...(opts.after !== undefined ? { after: opts.after } : {}),
      limit: limit + 1, // probe one past so we can set truncated
      ...(opts.geoLimit !== undefined ? { geoLimit: opts.geoLimit } : {}),
      ...(opts.bbox !== undefined ? { bbox: opts.bbox } : {}),
      ...(opts.ownRowsOnly === true && opts.userId
        ? { ownRowsOnly: { userId: opts.userId } }
        : {}),
      ...(opts.isTable === true ? { isTable: true } : {}),
      ...(opts.parentFkAnyFilter !== undefined
        ? { parentFkAnyFilter: opts.parentFkAnyFilter }
        : {}),
    });
    const truncated = changes.length > limit;
    const page = truncated ? changes.slice(0, limit) : changes;
    if (!truncated) return { syncVersion, since, changes: page, truncated, ...fp };
    // The page can end inside one syncVersion (a 25k-row import is one
    // version). The next page resumes strictly after this row.
    const last = page[page.length - 1]!;
    return {
      syncVersion,
      since,
      changes: page,
      truncated,
      nextSince: last.syncVersion,
      nextAfter: last.observationId,
      ...fp,
    };
  }
}

const FIELD_NAME_RE = /^[a-z_][a-z0-9_]*$/i;
/** The Keycloak client the Android and iPhone apps sign in with. */
const FIELD_APP_CLIENT = 'field-app';
/** Where a record accepted off its pick list says so: `{ outsideList: { field: value } }`. */
export const OUTSIDE_LIST_KEY = '__review';
/** A rename moved some rows and then stopped; the new schema stays so a second save can finish. */
export class PartialRenameException extends ConflictException {
  constructor(
    readonly rewritten: number,
    cause: unknown,
  ) {
    super(
      `The rename moved ${rewritten} feature(s) and then stopped (${cause instanceof Error ? cause.message : 'unknown error'}). The new name is kept; save again to finish moving the rest.`,
    );
  }
}

const MAX_CALC_FIELD_ROWS = 10_000;
const RENAME_FIELD_BATCH = 2_000;

export function coerceOutputValue(
  raw: unknown,
  outputType: 'number' | 'string' | 'boolean',
): unknown {
  if (raw === null || raw === undefined) return null;
  if (outputType === 'number') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }
  if (outputType === 'boolean') {
    return Boolean(raw);
  }
  return String(raw);
}

/** Largest copy of one side of a sync conflict kept on the item. */
export const SYNC_CONFLICT_SIDE_MAX_BYTES = 16 * 1024;
/** Largest the whole conflict list of one layer may grow. */
export const SYNC_CONFLICT_RING_MAX_BYTES = 512 * 1024;

/**
 * The conflict list lives inside item.data, which every item read
 * loads. Each entry copied both versions of the feature whole, and an
 * editor controls one of them: about twenty 9 MB edits left a 170 MB
 * item row and took the API past its heap. A side larger than
 * SYNC_CONFLICT_SIDE_MAX_BYTES keeps its id and attributes when they
 * fit, or only a note that it was too large; the feature history still
 * holds every version.
 */
export function boundConflictSide<T>(side: T): T | { truncated: true; bytes: number; id?: unknown; properties?: unknown } {
  if (side === null || side === undefined) return side;
  const bytes = Buffer.byteLength(JSON.stringify(side), 'utf8');
  if (bytes <= SYNC_CONFLICT_SIDE_MAX_BYTES) return side;
  const s = side as { id?: unknown; properties?: unknown };
  const props = s.properties;
  const propsBytes = props === undefined ? 0 : Buffer.byteLength(JSON.stringify(props), 'utf8');
  return {
    truncated: true,
    bytes,
    ...(s.id !== undefined ? { id: s.id } : {}),
    ...(props !== undefined && propsBytes <= SYNC_CONFLICT_SIDE_MAX_BYTES ? { properties: props } : {}),
  };
}

/** Drop the oldest conflicts until the list fits its byte budget. */
export function trimConflictRing<T>(ring: T[]): T[] {
  const out = ring.slice();
  let total = Buffer.byteLength(JSON.stringify(out), 'utf8');
  while (out.length > 1 && total > SYNC_CONFLICT_RING_MAX_BYTES) {
    const dropped = out.shift();
    total -= Buffer.byteLength(JSON.stringify(dropped), 'utf8') + 1;
  }
  return out;
}

/** One `applyEdits` batch on a sublayer, already in GeoJSON. */
export interface EditBatch {
  adds: Array<{ globalId?: string; properties: Record<string, unknown>; geometry: GeoJsonGeometry | null }>;
  updates: Array<{ globalId: string; properties?: Record<string, unknown>; geometry?: GeoJsonGeometry | null }>;
  deletes: string[];
}

export type EditOutcome =
  | { ok: true; globalId?: string }
  | { ok: false; globalId?: string; code: number; message: string };

/** A checked batch, ready for commitEditPlans. */
export interface EditPlan {
  layerId: string;
  isTable: boolean;
  batch: EditBatch;
  addProps: Array<Record<string, unknown> | undefined>;
  updateWrites: Array<{
    i: number;
    properties: Record<string, unknown>;
    geometry: GeoJsonGeometry | null;
    before: unknown;
    /** The feature's attributes before this edit. */
    previousProperties?: Record<string, unknown>;
    head?: string;
  }>;
  deleteWrites: Array<{
    i: number;
    before: unknown;
    head?: string;
    /** Related records retired with this delete (rule 'delete'). */
    cascade?: Array<{ layerId: string; ids: string[]; geometries: unknown[]; isTable: boolean }>;
  }>;
  adds: EditOutcome[];
  updates: EditOutcome[];
  deletes: EditOutcome[];
}

export interface EditBatchResult {
  layerId: string;
  adds: EditOutcome[];
  updates: EditOutcome[];
  deletes: EditOutcome[];
  /** False when rollbackOnFailure stopped the batch. */
  applied: boolean;
}

function failEdit(list: EditOutcome[], i: number, code: number, message: string): void {
  const id = list[i]!.globalId;
  list[i] = { ok: false, code, message, ...(id ? { globalId: id } : {}) };
}
