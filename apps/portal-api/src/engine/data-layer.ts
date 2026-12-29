// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Data-layer adapter for the observation-log engine.
//
// The data_layer item type sits on top of the engine substrate but
// preserves the v3-era output shape: a GeoJSON Feature whose `id` is
// the entity's stable UUID and whose `properties` carry both the
// caller-supplied attributes and a small set of underscore-prefixed
// editor-tracking fields (`_created_by`, `_created_at`, `_edited_by`,
// `_edited_at`, `_global_id`). Maps, popups, attribute tables, and
// derived layers all read this shape today; preserving it lets the
// portal-web side keep working unchanged through Phase 2 cutover.
//
// Phase 2.1 introduces this adapter as additive surface. The legacy
// `DataLayerFeaturesService` is unchanged. Phase 2.2 swaps the v3 service's
// internals to call into this adapter.

import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import {
  type GeoJsonGeometry,
  type Observation,
  type PrincipalRef,
  type SourceRef,
  cellForGeometry,
  uuidv7,
  validateObservation,
} from '@gratis-gis/engine';
import {
  LOOSE_COMBINING_MARKS,
  LOOSE_FROM,
  LOOSE_TO,
  MAX_FEATURES_PER_TILE as SERVER_MAX_FEATURES_PER_TILE,
  filterDateDay,
  looseText,
} from '@gratis-gis/shared-types';

import { childRefusal, exposureRefusal, repeatRefusal } from '../data-layer/move-repeat.js';
import { syncVersionSource } from '../data-layer/layer-delta.js';
import { effectiveTileCeiling } from './tile-ceiling.js';
import {
  geoLimitIntersectsSql,
  geoLimitSql,
  isClosedGeoLimit,
} from '../common/closed-geo-limit.js';
import { EngineService } from './engine.service.js';
import { featureWriteLocksSql } from './feature-locks.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  TileCacheService,
  aggregateCacheKey,
  optsFingerprint,
  parseIntEnv,
  tileCacheKey,
  viaKeysCacheKey,
} from './tile-cache.service.js';
import { runServingOrg } from './aggregate-lane-turns.js';
import { validateGeoJson } from '../common/geometry-validation.js';
import { currentTenant } from '../common/tenant-context.js';
import { isMultiTenant } from '../common/tenancy.js';
import { isUuidShape } from '../common/uuid-shape.js';
import { codeVariants } from './code-variants.js';

/** Expression columns for a tile; see mvtTile. */
export interface TileComputed {
  columns: Array<{ name: string; sql: Prisma.Sql }>;
  /** Stable text that identifies the expressions, for the cache key. */
  key: string;
  bypassCache: boolean;
}

/**
 * A compiled expression (`$n::type` placeholders numbered from 1 over
 * `params`) as a Prisma fragment, so it can join a tagged query.
 */
export function expressionSqlFragment(sql: string, params: unknown[]): Prisma.Sql {
  const parts = sql.split(/\$(\d+)/);
  const pieces: Prisma.Sql[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    if (i % 2 === 0) {
      if (parts[i]) pieces.push(Prisma.raw(parts[i]!));
    } else {
      const k = Number(parts[i]) - 1;
      if (k < 0 || k >= params.length) throw new Error('Expression parameter out of range');
      pieces.push(Prisma.sql`${params[k]}`);
    }
  }
  return pieces.length === 0 ? Prisma.empty : Prisma.join(pieces, '');
}

/** Argument bag shared by every write helper. */
interface WriteCommon {
  itemId: string;
  layerId: string;
  principal: PrincipalRef;
  /** Optional override for the source bookkeeping. Defaults to a
   *  generic `data_layer:write` tag. */
  source?: SourceRef;
}

export interface CreateFeatureArgs extends WriteCommon {
  /** Caller-supplied attribute payload. Spread into `attrs`. */
  properties?: Record<string, unknown>;
  /** Optional geometry. Cell is computed downstream by `EngineService`. */
  geometry?: GeoJsonGeometry | null;
  /**
   * Optional client-supplied entity id. When present, used as the
   * observation's `entity` instead of generating a fresh UUIDv7.
   * Editors and form runtimes pass this through so a retried POST
   * after a network blip can be recognised as the same feature.
   *
   * IMPORTANT: `globalId` alone does NOT make a write idempotent.
   * Every observation row gets a fresh `id` (the table PK is
   * `(id, tx_time)`), so a retried create with the same `globalId`
   * appends a second `kind='create'` row for the same entity: no
   * constraint fires. Callers that need retry-safe creates must go
   * through `writeFeaturesCreateIdempotent`, which checks for an
   * existing live entity under an advisory lock before inserting.
   *
   * Must be a valid UUID. Validation happens inside the engine.
   */
  globalId?: string;
}

export interface UpdateFeatureArgs extends WriteCommon {
  /** Existing entity id (the v3-era `global_id`). */
  globalId: string;
  /** Replacement attributes. Engine takes the value as-is; partial
   *  updates are the caller's job (read-merge-write pattern lives
   *  in the v3 wrapper). */
  properties?: Record<string, unknown>;
  /** Replacement geometry, or `null` to drop. */
  geometry?: GeoJsonGeometry | null;
  /**
   * Optimistic concurrency: the `_observation_id` the caller last
   * read. When set, the write lands only if that is still the
   * entity's head; otherwise nothing is written and the result
   * reports the conflict. Absent means last-writer-wins, which is
   * what every caller did before the field client needed better.
   */
  expectedHeadObservationId?: string;
}

export interface DeleteFeatureArgs extends WriteCommon {
  globalId: string;
  /** See UpdateFeatureArgs. */
  expectedHeadObservationId?: string;
}

/** Outcome of a guarded update or delete. */
export type GuardedWriteResult =
  | { observationId: string }
  | { conflict: true; headObservationId: string | null };

/** One observation row from `listDeltaSince` for field / QGIS sync. */
export interface DeltaChange {
  observationId: string;
  entity: string;
  kind: 'create' | 'update' | 'delete' | 'derive' | 'observe';
  syncVersion: number;
  txTime: string;
  authorSub: string;
  /** Author of the entity's `create` observation, null when the log
   *  holds no create for it. Lets clients rebuild `_created_by`. */
  createdBy: string | null;
  /** Time of the entity's `create` observation (`_created_at`). */
  createdAt: string | null;
  geometry: GeoJsonGeometry | null;
  properties: Record<string, unknown> | null;
}

export interface ListFeaturesArgs {
  itemId: string;
  layerId: string;
  /** As-of timestamp for bitemporal reads. Defaults to `now`. */
  asOf?: Date;
  /** Hard cap on the result set. Defaults to 100,000 to keep
   *  Prisma's napi bridge happy on large layers (matches the v3
   *  service's HARD_CAP). */
  limit?: number;
  /** Single-entity lookup. When set, only the named entity is
   *  returned. Used by callers that want one feature back rather
   *  than the whole collection (e.g. update path read-back). */
  entity?: string;
  /**
   * Explicit multi-entity filter: restricts the result to the named
   * entities. Same caller contract as `pageFeatures`: ids must be
   * validated as UUIDs upstream (they are cast through `::uuid` in
   * the SQL). Powers selection-scoped operations, e.g. Calculate
   * Field with scope='selection', where silently ignoring the set
   * would widen a write to the whole layer.
   */
  entityIds?: string[];
  /** Viewport filter as `[minLng, minLat, maxLng, maxLat]` in EPSG:4326. */
  bbox?: [number, number, number, number];
  /**
   * Per-share access scope: rows must intersect this polygon (or
   * have null geometry). GeoJSON Polygon, MultiPolygon, or
   * GeometryCollection. Used to enforce share-level geographic
   * restrictions.
   */
  geoLimit?: GeoJsonGeometry;
  /**
   * Layer-level boundary clip: rows must intersect this polygon AND
   * have non-null geometry. Distinct from `geoLimit`; this is the
   * map author's content scope, not a security filter.
   */
  boundaryClip?: GeoJsonGeometry;
  /**
   * When set, restricts the result to features the named user
   * created. Pairs with the share-level rowScope='own' and the
   * layer-level editingPolicy 'own-rows-only'.
   */
  ownRowsOnly?: { userId: string };
  /**
   * Parent-FK filter: narrows to rows whose `attrs->>{column}`
   * equals `parentId`. Used by the field runtime to list children
   * of a given parent feature.
   *
   * The column name is interpolated into the SQL but the caller is
   * responsible for validating it against the layer schema first
   * (the v3 controller does this today).
   */
  parentFkFilter?: { column: string; parentId: string };
  /**
   * Like `parentFkFilter`, for several parents at once: rows whose
   * `attrs->>{column}` is any of `parentIds`. Used to find the related
   * records of features about to be deleted. Same caller contract on
   * the column name.
   */
  parentFkAnyFilter?: { column: string; parentIds: string[] };
  /**
   * Time-attribute window filter (#58). Restricts the result to
   * features whose `attrs->>{field}` falls inside [from, to]. Either
   * bound is optional for open-ended windows. The field is expected
   * to hold ISO-8601 timestamps; non-ISO-shaped values are skipped
   * via a regex guard before the timestamptz cast so a single
   * malformed row can't 500 the whole query.
   *
   * Caller is responsible for validating that `column` is a real
   * date / datetime field on the layer schema (the v3 controller
   * does this).
   */
  timeFilter?: { column: string; from?: string; to?: string };
  /**
   * Set when the layer was provisioned without a geometry column
   * (the related-records pattern). Skips every spatial filter so
   * non-spatial layers pass through cleanly.
   */
  isTable?: boolean;
}

/**
 * Argument bag for `iterateFeatures`, the keyset-paginated sibling of
 * `listFeatures`. Same filters, no result cap: iteration walks the
 * whole (filtered) layer in pages, so the 100k `limit` default that
 * protects the buffering read path does not apply. Two members are
 * deliberately absent:
 *
 *   - `entity`: a single-entity lookup has nothing to iterate;
 *     callers that want one feature use `listFeatures`.
 */
export type IterateFeaturesArgs = Omit<
  ListFeaturesArgs,
  'limit' | 'entity'
> & {
  /** Entities fetched per page. Exposed for tests; the default keeps
   *  per-query memory modest while bounding round-trips on big
   *  layers. */
  pageSize?: number;
  /**
   * Start strictly after this entity id instead of at the beginning,
   * so a walk that stopped part way through a layer can resume.
   */
  startAfter?: string | null;
  /**
   * Leave the geometry out (every feature comes back with a null
   * geometry). For walks that only read attributes, which on a big
   * polygon layer would otherwise hold most of the memory.
   */
  omitGeometry?: boolean;
};

/**
 * Argument bag for `readFeaturePage`: one page of `iterateFeatures`,
 * for callers that resume a walk from the outside (the HTTP feature
 * read with `?cursor=`) instead of holding a generator open.
 */
export type ReadFeaturePageArgs = IterateFeaturesArgs & {
  /**
   * Keyset cursor: return entities strictly greater than this one.
   * Null or absent starts at the beginning. This is an entity id, not
   * an offset, so concurrent writes cannot shift rows between pages.
   */
  after?: string | null;
};

export interface FeaturePage {
  features: DataLayerFeature[];
  /**
   * Pass as `after` to get the next page. Null means end of data, and
   * ONLY that: see the note on `readFeaturePage` about why an empty
   * `features` array does not imply the walk is finished.
   */
  nextCursor: string | null;
  /**
   * The instant this page was read at, resolved from `asOf` or
   * defaulted to now. A caller paging across separate requests must
   * send it back on every subsequent page to keep snapshot semantics.
   */
  asOf: Date;
}

export interface DataLayerFeature {
  type: 'Feature';
  /** Stable entity id. Identical to v3's `global_id`. */
  id: string;
  geometry: GeoJsonGeometry | null;
  properties: Record<string, unknown> & {
    _global_id: string;
    _created_by: string;
    _created_at: string;
    _edited_by: string;
    _edited_at: string;
    /**
     * Id of the observation this state was read from: the entity's
     * head at read time. A client echoes it back as
     * `baseObservationId` on PATCH / DELETE to be told, with a 409,
     * when somebody else's edit landed in between. Opaque; only
     * equality means anything.
     */
    _observation_id: string;
  };
}

/**
 * Row shape both current-state read paths (`listFeatures`,
 * `iterateFeatures`) select from the observation log. Hoisted to
 * module scope so the two paths cannot drift apart.
 */
interface FeatureRow {
  entity: string;
  observation_id: string;
  attrs: Record<string, unknown> | null;
  geom_geojson: GeoJsonGeometry | null;
  edited_by: string;
  edited_at: Date;
  created_by: string;
  created_at: Date;
}

/** Map a log row to the v3 wire shape. Shared by both read paths. */
function rowToFeature(row: FeatureRow): DataLayerFeature {
  return {
    type: 'Feature',
    id: row.entity,
    geometry: row.geom_geojson,
    properties: {
      ...(row.attrs ?? {}),
      _global_id: row.entity,
      _created_by: row.created_by,
      _created_at: row.created_at.toISOString(),
      _edited_by: row.edited_by,
      _edited_at: row.edited_at.toISOString(),
      _observation_id: row.observation_id,
    },
  };
}

/**
 * Tile output: the MVT bytes + a content-derived ETag. The cache
 * mints the ETag during set(); cached returns echo whatever ETag
 * was stored. Controllers turn the ETag into the `ETag` response
 * header and handle `If-None-Match` -> 304.
 */
export interface TileResult {
  mvt: Buffer;
  etag: string;
}

/**
 * Relate: narrow to the rows whose `myField` appears among the parent
 * layer's in-scope rows.
 *
 * The CALLER must have already checked read access on the parent
 * layer and folded the parent's own geo limit and row scope in. This
 * reads a layer the request never named, so skipping that turns it
 * into a side channel. `FeaturesController.resolveVia` is the one
 * place that does it; do not build this shape by hand.
 *
 * Named rather than inlined because two reads take it now, the
 * aggregate and the tile, and they have to mean the same thing.
 */
/** Which geometry `pageFeatures` attaches to each row, when asked. */
export type PageGeometryMode = 'centroid' | 'bbox' | 'full';

export interface AggregateVia {
  myField: string;
  parentField: string;
  parentItemId: string;
  parentLayerId: string;
  parentBbox?: [number, number, number, number];
  parentWhere?: AttrFilterGroup & { and?: AttrFilterGroup };
  parentGeoLimit?: GeoJsonGeometry;
}

const DEFAULT_SOURCE: SourceRef = { kind: 'data_layer:write' };

/**
 * Caps for `aggregateFeatures`. The group cap is what stops a
 * groupBy on a near-unique column from becoming a whole-layer
 * download: over it, the response is truncated (top-N by the first
 * aggregate) and flagged. The key and agg counts mirror the derived
 * layer aggregate tool's limits so the two surfaces agree on what a
 * reasonable grouping is.
 */
const AGG_GROUP_CAP = 1000;
const AGG_MAX_GROUP_KEYS = 4;
const AGG_MAX_AGGS = 8;

/**
 * Ceiling on histogram bars (#27). Mirrors MAX_BINS in
 * aggregate-params so the HTTP surface and the engine agree; the
 * engine re-clamps because a caller that is not the controller (a
 * derived-layer tool, a future MCP surface) still must not be able to
 * ask for fifty thousand buckets.
 */
const AGG_MAX_BINS = 200;

/**
 * Numeric binning for `aggregateFeatures`. See ParsedBin in
 * aggregate-params for what each mode is for.
 */
export type AggregateBin =
  | { field: string; mode: 'count'; count: number }
  | { field: string; mode: 'width'; width: number }
  | { field: string; mode: 'edges'; edges: number[] };

/**
 * One bucket of a binned axis, half-open `[lower, upper)`.
 *
 * The outermost buckets are unbounded and report null on their open
 * side, which is not the same as "no data": `{lower: null, upper: 0.3}`
 * means everything below the first threshold, and on a censored
 * measurement column that bucket is usually the biggest one. A client
 * that renders null as an empty label rather than "under 0.3" throws
 * away the most populated bar.
 */
export interface AggregateBinRange {
  lower: number | null;
  upper: number | null;
}

/**
 * Turn a bin spec into the ascending threshold list the SQL uses.
 *
 * `edges` is already that list. `count` and `width` are relative to
 * the data, so they need the field's observed range, which the caller
 * supplies by measuring it through the same scoped, ghost-safe read
 * the aggregate itself uses. Deriving the range any other way would
 * let a histogram's axis disagree with its own bars.
 *
 * Returns null when the range cannot support bins at all: no numeric
 * values, or every value identical. A single-valued column has no
 * distribution to show, and inventing one bucket around it says less
 * than reporting nothing.
 */
export function resolveBinEdges(
  bin: AggregateBin,
  bounds: { min: number | null; max: number | null },
): number[] | null {
  if (bin.mode === 'edges') return bin.edges;
  const { min, max } = bounds;
  if (min === null || max === null || !Number.isFinite(min) || !Number.isFinite(max)) {
    return null;
  }
  if (max <= min) return null;
  if (bin.mode === 'count') {
    const n = Math.min(Math.max(Math.floor(bin.count), 2), AGG_MAX_BINS);
    const width = (max - min) / n;
    // n buckets need n-1 interior thresholds: bucket 0 is everything
    // below the first, bucket n-1 everything from the last up. The
    // outer two absorb min and max without a separate clamp, which is
    // why this builds edges rather than calling width_bucket's
    // four-argument form (that form emits n+2 buckets and puts the
    // maximum value alone in the overflow one).
    return Array.from({ length: n - 1 }, (_, i) => min + width * (i + 1));
  }
  // width mode: round edges in the field's own unit, anchored at a
  // multiple of the width rather than at the observed minimum, so two
  // charts of the same field over different filters line up.
  const start = Math.floor(min / bin.width) * bin.width;
  const span = max - start;
  const needed = Math.ceil(span / bin.width);
  if (!Number.isFinite(needed) || needed < 1) return null;
  const n = Math.min(needed, AGG_MAX_BINS);
  return Array.from({ length: n }, (_, i) => start + bin.width * (i + 1));
}

/**
 * Bucket index to its half-open range, given the thresholds.
 *
 * width_bucket returns 0 for "below the first threshold" and
 * `edges.length` for "at or above the last", so both ends are
 * unbounded by construction.
 */
export function binRangeFor(
  index: number,
  edges: readonly number[],
): AggregateBinRange {
  return {
    lower: index === 0 ? null : (edges[index - 1] ?? null),
    upper: index >= edges.length ? null : (edges[index] ?? null),
  };
}

/**
 * Attribute names are bound as JSONB path PARAMETERS
 * (`attrs->>$1`), never interpolated as identifiers, so this shape
 * check is for error legibility rather than injection safety. Keep
 * it permissive enough for real-world column names (imported
 * shapefiles carry dots and spaces) while excluding control
 * characters and anything absurdly long.
 */
// eslint-disable-next-line no-control-regex
const ATTR_NAME_RE = /^[^\x00-\x1f]{1,128}$/;
/** An id in the shape Postgres accepts for a uuid column. */
const UUID_SHAPE_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Compile an attribute predicate into content-filter SQL.
 *
 * Returns a single parenthesised fragment (or null when the filter
 * says nothing), which the caller pushes into `contentFilters`. It
 * belongs there and nowhere else: a predicate on row CONTENT applied
 * before the latest-per-entity collapse resurrects ghosts, because an
 * old version that matches can win the collapse for an entity whose
 * real latest version is deleted or no longer matches.
 *
 * Field names are bound as JSONB path PARAMETERS, never interpolated
 * as identifiers, so a hostile name is a lookup miss rather than an
 * injection point.
 *
 * Two coercion decisions worth naming, both inherited from how the
 * aggregates already behave:
 *
 *   - Numeric comparisons guard the cast with `pg_input_is_valid`.
 *     Without it one non-numeric row in a mostly-numeric column
 *     raises 22P02 and fails the whole query, which reads as an
 *     outage rather than as one bad row.
 *   - A row whose value does not parse as a number simply does not
 *     match a numeric comparison. It is not zero and it is not an
 *     error; it is unknown, and unknown does not satisfy "> 5".
 */
/**
 * Scope one layer to the rows whose key appears among another
 * layer's in-scope rows: the relate, as a semi-join.
 *
 * The obvious alternative is to fetch the parent's key values and
 * send them back as `IN (...)`. It does not survive real data: the
 * filter vocabulary caps at 20 clauses, the aggregate that would
 * harvest the keys caps at 1000 groups and returns top-N by count,
 * and a short key set is a quietly wrong answer rather than an error.
 * Both layers are rows in this same table keyed by `scope`, so the
 * predicate pushes down instead and stays exact at any size.
 *
 * The parent's own content filters (its viewport, its author
 * predicate, its share's geo limit) are applied AFTER the parent's
 * collapse, for the same reason they are everywhere else: applied
 * before, an old version of a parent that has since moved or been
 * deleted wins the collapse, and a ghost parent drags real children
 * into scope.
 *
 * Authorization is the caller's job and it is not optional. This
 * reads a layer the child's widget never named, so without a read
 * check on the parent it is a side channel: point a widget at a layer
 * you may read, relate it through one you may not, and the counts
 * describe the parent.
 */
/** Name of the CTE the relate puts the parent's surviving keys in. */
const VIA_KEYS_CTE = 'via_parent_keys';

/**
 * Above this many surviving parent keys the relate falls back to the
 * CTE shape instead of shipping the keys as a bind parameter. A key
 * set this large is a relate between two big layers with no parent
 * predicate; the array would be megabytes per request.
 */
const VIA_KEYS_AS_PARAM_MAX = 200_000;

/**
 * A relate, as a predicate on the child plus an optional CTE.
 *
 * Three shapes have been tried against the water quality layers,
 * 285,788 children against 1,175 parents.
 *
 * 1. `IN (SELECT ...)` inline: Postgres cannot estimate selectivity
 *    through `attrs->>'field'` on JSONB, guessed two parent rows, and
 *    chose a `Nested Loop Semi Join` that re-scanned the parent set
 *    once per child row. 28.7 s, then a 500 at the statement timeout.
 * 2. The parent set in a `MATERIALIZED` CTE (#44). The fence gives
 *    the planner a real row count and it flips to a `Hash Semi Join`,
 *    0.68 s. Load-bearing for two months, and still wrong on one
 *    input: when the PARENT carries a bbox, the planner estimates the
 *    fenced CTE at ONE row, and one row makes the nested loop look
 *    cheapest again. `Rows Removed by Join Filter: 81,622,603`, 27 s.
 *    Every "widgets follow the map" dashboard sends exactly that
 *    input on every pan, which is how the water quality KPIs died.
 * 3. Two statements. Resolve the surviving parent keys first (cheap:
 *    it is the parent's own collapse, index-driven), then pass them
 *    to the child query as ONE text[] bind parameter and filter with
 *    `= ANY($keys)`. Postgres 14+ evaluates `= ANY` against a
 *    parameter array of nine or more elements with a hash table
 *    (hashed ScalarArrayOp), so it is one probe per child row and
 *    there is no join for the planner to get wrong. 0.6 s on the
 *    bbox input that took 27 s, whether the array is a literal or a
 *    prepared-statement parameter; both were measured.
 *
 * So this is async now and takes the client. `cte` is null on the
 * normal path; callers keep the `WITH` plumbing for the fallback,
 * which is shape 2 and only runs past VIA_KEYS_AS_PARAM_MAX.
 *
 * The resolved key set is cached in the tile cache under the PARENT
 * scope (`viaKeysCacheKey`), so a parent write drops it through the
 * same LISTEN path that drops the parent's tiles. Every tile, aggregate,
 * list and extent call on a related child used to re-run the parent's
 * DISTINCT ON collapse; a dashboard pan is eight to fifteen of those
 * against the same parent within a second. What is cached is either
 * the key array or a marker meaning "too many, use the CTE", so the
 * fallback decision is not re-measured per call either. The asOf
 * bucket is part of the key: a defaulted asOf is the word "now" (the
 * keys are current until the parent is written), an explicit one is
 * its instant.
 */
async function compileViaFilter(
  prisma: PrismaService,
  tileCache: TileCacheService,
  args: {
    /** Field on the CHILD holding the shared key. */
    myField: string;
    /** Field on the PARENT holding the shared key. */
    parentField: string;
    /** Engine scope key of the parent layer. */
    parentScope: string;
    asOf: Date;
    /**
     * Cache bucket for `asOf`: 'now' when the caller defaulted it,
     * else the explicit instant's ISO string. Two "now" requests
     * seconds apart must share the cached keys or the cache is useless.
     */
    asOfKey: string;
    /** The parent's own content predicates, already compiled. */
    parentContentFilters: Prisma.Sql[];
  },
): Promise<{ cte: Prisma.Sql | null; predicate: Prisma.Sql }> {
  for (const name of [args.myField, args.parentField]) {
    if (!ATTR_NAME_RE.test(name)) {
      throw new Error(`Invalid attribute name: ${name}`);
    }
  }
  const parentExtras =
    args.parentContentFilters.length > 0
      ? Prisma.join(args.parentContentFilters, ' ')
      : Prisma.empty;
  const parentKeys = Prisma.sql`
      SELECT DISTINCT p.attrs->>${args.parentField} AS k
      FROM (
        SELECT DISTINCT ON (entity) entity, attrs, geom, kind
        FROM observation
        WHERE scope = ${args.parentScope}
          AND valid_from <= ${args.asOf}
        ORDER BY entity, valid_from DESC, tx_time DESC, id DESC
      ) p
      WHERE p.kind <> 'delete'
        AND p.attrs->>${args.parentField} IS NOT NULL
        ${parentExtras}`;
  // The compiled predicates, not the via options they came from: the
  // SQL text plus bound values is exactly what decides the key set, so
  // a new kind of parent filter can never be left out of the key.
  const cacheKey = viaKeysCacheKey(args.parentScope, {
    parentField: args.parentField,
    asOf: args.asOfKey,
    filters: args.parentContentFilters.map((f) => ({
      strings: f.strings,
      values: f.values,
    })),
  });
  const hit = await tileCache.getOrCompute(
    cacheKey,
    async () => {
      // One more than the cap, so "over the cap" is observable without
      // pulling an unbounded set into memory first.
      const rows = await prisma.$queryRaw<Array<{ k: string }>>`
          ${parentKeys}
          LIMIT ${VIA_KEYS_AS_PARAM_MAX + 1}`;
      const cached: CachedViaKeys =
        rows.length <= VIA_KEYS_AS_PARAM_MAX
          ? { keys: rows.map((r) => r.k) }
          : { tooMany: true };
      return Buffer.from(JSON.stringify(cached));
    },
    {
      ttlMs: AGGREGATE_CACHE_TTL_MS,
      // Neither laned nor counted against the tile cap. This runs
      // INSIDE a compute that already holds a slot (an aggregate in
      // its lane, a tile under the cap) or ahead of a plain read that
      // has no slot to hold. Taking a lane slot here would deadlock
      // once every slot is held by an aggregate waiting for its keys;
      // counting it under the tile cap would 503 a tile, or an
      // aggregate, because tiles were busy. The caller's own slot is
      // the bound on this work.
      exemptFromCap: true,
    },
  );
  const resolved = JSON.parse(hit.buf.toString()) as CachedViaKeys;
  if ('keys' in resolved) {
    // A NULL key on the child can never match a parent, and the
    // child side is guarded explicitly rather than left to
    // three-valued logic.
    return {
      cte: null,
      predicate: Prisma.sql`AND attrs->>${args.myField} IS NOT NULL
    AND attrs->>${args.myField} = ANY(${resolved.keys}::text[])`,
    };
  }
  const cte = Prisma.sql`${Prisma.raw(VIA_KEYS_CTE)} AS MATERIALIZED (${parentKeys}
    )`;
  const predicate = Prisma.sql`AND attrs->>${args.myField} IS NOT NULL
    AND attrs->>${args.myField} IN (SELECT k FROM ${Prisma.raw(VIA_KEYS_CTE)})`;
  return { cte, predicate };
}

/** What `compileViaFilter` stores in the tile cache, as JSON. */
type CachedViaKeys = { keys: string[] } | { tooMany: true };

type AttrFilterGroup = {
  combinator: 'all' | 'any';
  clauses: Array<{ field: string; op: string; value: string }>;
};

/**
 * Compiles a filter to `AND (...)`, or null when nothing applies. A
 * filter may carry a reader's cross-filter selection in `and`
 * (ScopedLayerFilter in shared-types); that compiles to a second
 * `AND (...)`, so the author's "match any" stays an OR.
 */
function compileAttrFilter(
  filter: AttrFilterGroup & { and?: AttrFilterGroup },
  alias?: 'p',
): Prisma.Sql | null {
  const own = compileAttrGroup(filter, alias);
  const extra = filter.and ? compileAttrGroup(filter.and, alias) : null;
  if (own && extra) return Prisma.sql`${own} ${extra}`;
  return own ?? extra;
}

/**
 * Lower case with accents folded away, the SQL twin of looseText in
 * shared-types (same two strings). Used to group chart categories and to
 * answer the "equals-loose" filter, so CARREFOUR, Carrefour and
 * Carrefour with an accent are one value (#1735).
 */
function looseSql(expr: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`lower(regexp_replace(replace(replace(translate(${expr}, ${LOOSE_FROM}, ${LOOSE_TO}), ${'\u00c6'}::text, ${'AE'}::text), ${'\u00e6'}::text, ${'ae'}::text), ${LOOSE_COMBINING_MARKS}::text, ${''}::text, ${'g'}::text))`;
}

/**
 * `lhs op rhs` for the four ordering operators. One template each, not
 * the operator spliced into the text, so no raw SQL is built here.
 */
function orderingSql(
  op: string,
  lhs: Prisma.Sql,
  rhs: string | number,
): Prisma.Sql {
  switch (op) {
    case '>':
      return Prisma.sql`(${lhs} > ${rhs})`;
    case '>=':
      return Prisma.sql`(${lhs} >= ${rhs})`;
    case '<':
      return Prisma.sql`(${lhs} < ${rhs})`;
    default:
      return Prisma.sql`(${lhs} <= ${rhs})`;
  }
}

function compileAttrGroup(
  filter: AttrFilterGroup,
  /**
   * Table alias to read `attrs` from. Defaults to unqualified, which
   * is what every caller but the relate's semi-join wants; that one
   * needs the parent's alias so its predicates do not silently bind
   * to the child's row.
   */
  alias?: 'p',
): Prisma.Sql | null {
  const attrs = alias === 'p' ? Prisma.raw('p.attrs') : Prisma.raw('attrs');
  const parts: Prisma.Sql[] = [];
  for (const c of filter.clauses) {
    // A clause with no field yet (the author is mid-edit) is skipped,
    // as the map and the in-memory matcher skip it; it used to fail
    // the whole read.
    if (!c.field) continue;
    if (!ATTR_NAME_RE.test(c.field)) {
      throw new Error(`Invalid attribute name: ${c.field}`);
    }
    const text = Prisma.sql`${attrs}->>${c.field}`;
    // A numeric comparison needs the raw JSON value twice: once to
    // ask whether it is a number at all, once to compare it.
    const num = Prisma.sql`CASE WHEN pg_input_is_valid(${attrs}->>${c.field}, 'double precision') THEN (${attrs}->>${c.field})::double precision END`;
    switch (c.op) {
      case '==':
        parts.push(Prisma.sql`(${text} = ${c.value})`);
        break;
      case '!=':
        // A missing value is not equal to "open", and readers expect
        // "not open" to include the rows with nothing recorded.
        // IS DISTINCT FROM says that; `<>` would drop them silently.
        parts.push(Prisma.sql`(${text} IS DISTINCT FROM ${c.value})`);
        break;
      case '>':
      case '>=':
      case '<':
      case '<=': {
        // A value that starts with a calendar day compares days: the
        // first ten characters of the stored text, only where the
        // stored text starts like a day too (shared-types
        // filter-date.ts, #852). Anything else is the numeric
        // comparison it always was.
        const day = filterDateDay(c.value);
        if (day !== null) {
          const stored = Prisma.sql`(CASE WHEN ${text} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN left(${text}, 10) END)`;
          parts.push(orderingSql(c.op, stored, day));
        } else {
          parts.push(orderingSql(c.op, num, Number(c.value)));
        }
        break;
      }
      case 'contains': {
        // Escape the LIKE metacharacters so a literal % in the
        // value matches a percent sign rather than everything.
        const escaped = c.value
          .replace(/\\/g, '\\\\')
          .replace(/%/g, '\\%')
          .replace(/_/g, '\\_');
        parts.push(Prisma.sql`(${text} ILIKE ${`%${escaped}%`})`);
        break;
      }
      case 'equals-loose':
        parts.push(Prisma.sql`(${looseSql(text)} = ${looseText(c.value)})`);
        break;
      case 'not-contains': {
        // Rows with nothing recorded do not contain it, so they stay
        // in, the same way "!=" keeps them.
        const escaped = c.value
          .replace(/\\/g, '\\\\')
          .replace(/%/g, '\\%')
          .replace(/_/g, '\\_');
        parts.push(
          Prisma.sql`(${text} IS NULL OR ${text} NOT ILIKE ${`%${escaped}%`})`,
        );
        break;
      }
      case 'is-null':
        // Absent and JSON null are the same thing to a reader asking
        // for "no value recorded", and ->> flattens both to SQL NULL.
        parts.push(Prisma.sql`(${text} IS NULL)`);
        break;
      case 'is-not-null':
        parts.push(Prisma.sql`(${text} IS NOT NULL)`);
        break;
      case 'in': {
        // A list of feature ids ("Use as filter" in the attribute
        // table). `_global_id` is the row's entity id, not an
        // attribute, so it matches the entity column. parseWhere has
        // already checked the field and that every id is a uuid; the
        // checks here keep a direct engine caller just as safe. The
        // reads that join a candidate list name its column
        // cand_entity, so a bare "entity" here is never ambiguous.
        if (c.field !== '_global_id') {
          throw new Error(`"in" applies only to _global_id, not ${c.field}`);
        }
        const ids = c.value
          .split(',')
          .map((v) => v.trim())
          .filter((v) => v.length > 0);
        if (ids.length === 0 || !ids.every((v) => UUID_SHAPE_RE.test(v))) {
          throw new Error('"in" needs feature ids separated by commas');
        }
        const entity = alias === 'p' ? Prisma.raw('p.entity') : Prisma.raw('entity');
        parts.push(
          Prisma.sql`(${entity} = ANY(ARRAY[${Prisma.join(
            ids.map((id) => Prisma.sql`${id}::uuid`),
          )}]))`,
        );
        break;
      }
      default:
        throw new Error(`Unsupported filter op: ${c.op}`);
    }
  }
  if (parts.length === 0) return null;
  const joined = Prisma.join(
    parts,
    filter.combinator === 'any' ? ' OR ' : ' AND ',
  );
  return Prisma.sql`AND (${joined})`;
}

/**
 * Encode a `(itemId, layerId)` pair as the canonical engine scope
 * for a data_layer sublayer. Every adapter call uses this; no other
 * surface should construct scopes by hand.
 */
/**
 * Appended to an own-rows predicate on a `create` row selected from
 * an unaliased `observation`: keeps it only when it is the entity's
 * latest create. An id deleted and then re-created by someone else
 * has two creates, and the caller owns it only if they made the
 * latest one. Same ordering as the per-entity collapse.
 */
export const LATEST_CREATE_ONLY = Prisma.sql`AND NOT EXISTS (
              SELECT 1 FROM observation later_create
              WHERE later_create.scope = observation.scope
                AND later_create.entity = observation.entity
                AND later_create.kind = 'create'
                AND (later_create.valid_from, later_create.tx_time, later_create.id)
                  > (observation.valid_from, observation.tx_time, observation.id)
            )`;

export function dataLayerScope(itemId: string, layerId: string): string {
  return `data_layer:${itemId}:${layerId}`;
}

/**
 * Build a SQL `SELECT` that materialises the data_layer's current
 * truth from the observation log, exposing the same column shape
 * that the legacy v3 per-layer table did: `global_id`, `geom`,
 * `properties`. Used by callers that compose raw SQL pipelines
 * around a data_layer source (DerivedLayersService is the main
 * one).
 *
 * The scope is embedded as a single-quoted literal because it's
 * built from internal item/layer ids (UUID + identifier shape, no
 * user-supplied content) and the consumers use positional params
 * for their own filters; embedding keeps the param numbering clean
 * for them. We still escape any single quotes defensively.
 *
 * Conditions come in two buckets because the observation log is a
 * version history, not a row-per-feature table, and applying a
 * content predicate BEFORE the latest-per-entity collapse is the
 * ghost-feature bug: an old version that matches the predicate
 * "wins" the DISTINCT ON for an entity whose real latest version is
 * deleted or no longer matches, resurrecting it.
 *
 *   - `collapseConditions` participate in latest-picking. Only
 *     version-independent clauses belong here: bitemporal window
 *     bounds (`valid_from <= $1`, `valid_to IS NULL`) and entity-id
 *     restrictions (`entity = ANY($1)`). They narrow WHICH history
 *     is visible, never which version of an entity is current.
 *   - `contentConditions` are predicates on row content (geometry,
 *     attrs). They are used twice: once to discover candidate
 *     entities (any version matching keeps index pushdown), and
 *     once re-applied to the collapsed latest row, which is the
 *     semantically correct place for them.
 *
 * Each entry must already be a complete `column op value` clause.
 * Positional `$n` placeholders may appear in either bucket;
 * duplicating a `contentConditions` clause reuses the same `$n`
 * parameters (PostgreSQL allows repeated references).
 *
 * Returns the SELECT body without surrounding parens or alias.
 * Callers wrap as appropriate:
 *   - As a CTE:           `source AS (${fragment})`
 *   - As a FROM source:   `FROM (${fragment}) AS s`
 */
export function dataLayerSourceSqlFragment(
  scope: string,
  opts: {
    collapseConditions?: string[];
    contentConditions?: string[];
  } = {},
): string {
  const escapedScope = scope.replace(/'/g, "''");
  const collapse =
    opts.collapseConditions && opts.collapseConditions.length > 0
      ? ` AND ${opts.collapseConditions.join(' AND ')}`
      : '';
  const content = opts.contentConditions ?? [];
  // Stage 1 (only when content predicates exist): candidate entities
  // are those with ANY observation matching the predicate. The inner
  // select keeps the collapse window so partition-invisible rows
  // cannot nominate candidates; that stays a superset of the correct
  // result because the latest row itself is one of the rows probed.
  const candidateSemiJoin =
    content.length > 0
      ? `
        AND entity IN (
          SELECT entity
          FROM observation
          WHERE scope = '${escapedScope}'${collapse}
            AND ${content.join(' AND ')}
        )`
      : '';
  // Stage 3: the same predicates re-checked against the collapsed
  // latest row, next to the tombstone filter.
  const latestRecheck =
    content.length > 0 ? ` AND ${content.join(' AND ')}` : '';
  // DISTINCT ON entity + ORDER BY valid_from DESC, tx_time DESC
  // gives us the most recent observation per entity within the
  // collapse window (stage 2; full content history per candidate).
  // Outer WHERE drops entities whose latest is a tombstone
  // (kind = 'delete'), so deleted features fall out.
  return `
    SELECT
      entity AS global_id,
      geom,
      attrs AS properties
    FROM (
      SELECT DISTINCT ON (entity)
        entity, geom, attrs, kind, valid_from, valid_to
      FROM observation
      WHERE scope = '${escapedScope}'${collapse}${candidateSemiJoin}
      ORDER BY entity, valid_from DESC, tx_time DESC, id DESC
    ) latest
    WHERE kind <> 'delete'${latestRecheck}
  `;
}

/**
 * Aggregate ops. `area` and `length` are ground measures in square
 * meters and meters, taken on the geography: of each feature, or with
 * an area of interest, of the part of each feature inside it. They are
 * what a site screen reports ("148 acres of row crop in this parcel"),
 * which no stored attribute can answer once the shape is cut.
 */
export type AggregateOp =
  | 'count'
  | 'countDistinct'
  | 'sum'
  | 'avg'
  | 'min'
  | 'max'
  | 'area'
  | 'length'
  | 'countValues'
  | 'wavg'
  | 'areaWhole'
  | 'sumInside'
  | 'avgInside';

export interface AggregateFeaturesArgs {
    itemId: string;
    layerId: string;
    /**
     * Bitemporal read instant. Defaults to now. The time-slider
     * widget drives this, so a chart scrubbed back in time must
     * aggregate the snapshot as of that instant rather than today's
     * rows: without it, moving the slider would change the map and
     * the table while the numbers beside them silently stayed
     * current, which is a wrong answer of exactly the kind this
     * endpoint exists to avoid.
     */
    asOf?: Date;
    /** Attribute names to group by. Empty = one row over the layer. */
    groupBy?: string[];
    /**
     * Group the text keys without regard to case or accents. Each group
     * is labelled with its most common spelling. Charts turn this on.
     */
    groupLoose?: boolean;
    /** Requested aggregates. `count`, `area` and `length` need no
     *  field. */
    aggs: Array<{
      op: AggregateOp;
      field?: string;
      /** The weight field of `wavg`. */
      weight?: string;
      /** Result key. Caller-supplied so the widget can address it. */
      as: string;
    }>;
    bbox?: [number, number, number, number];
    geoLimit?: GeoJsonGeometry;
    boundaryClip?: GeoJsonGeometry;
    /**
     * What's Here (#796): the id of an `area_of_interest` row. Only
     * features that touch the area count, and `area` / `length`
     * measure just the part inside it. The caller has checked the row
     * exists (AreaOfInterestService.touch); a missing one would match
     * nothing and report zeros.
     */
    areaOfInterestId?: string;
    /**
     * The area's shape as GeoJSON text, for a signed-out reader on a
     * many-org install. The row is locked to its own org, which a
     * signed-out reader is not, so the caller reads the shape once
     * (AreaOfInterestService.resolve) and hands it here, and this
     * method never reads the table for it. Left out of the cache key:
     * `areaOfInterestId` already names it.
     */
    areaOfInterestGeometry?: string;
    ownRowsOnly?: { userId: string };
    /**
     * Attribute predicate. The caller has already checked every field
     * against the layer schema; this applies it as a content filter,
     * which is the only place a predicate on row content is safe.
     */
    where?: AttrFilterGroup & { and?: AttrFilterGroup };
    via?: AggregateVia;
    /**
     * Bin a numeric attribute into ranges and add it as the LAST group
     * level, turning the result into a distribution. `count` and
     * `width` modes measure the field's range first, through this same
     * method, so the axis can never disagree with the bars it labels.
     */
    bin?: AggregateBin;
    /** Max groups returned. Server clamps to AGG_GROUP_CAP. */
    limit?: number;
    /**
     * The requesting client's lifetime. When it aborts while the
     * request is queued behind other aggregates, the call rejects with
     * `TileCacheAbortedError` and, if nobody else wants the same
     * answer, the query never runs. Not part of the cache key.
     */
    signal?: AbortSignal;
}

export interface AggregateFeaturesResult {
    groups: Array<{
      key: Record<string, string | null>;
      values: Record<string, number | null>;
      /** Present only on a binned request. Half-open [lower, upper). */
      bin?: AggregateBinRange;
    }>;
    truncated: boolean;
    /**
     * The thresholds actually used, ascending. Present on a binned
     * request so a client can label an axis, place a reference line, or
     * build a cross-filter without re-deriving edges the server already
     * computed from the data. Absent when the range could not support
     * bins; `groups` is then empty and the widget should say why rather
     * than draw an empty chart.
     */
    binEdges?: number[];
}

/**
 * Revision of the bytes `computeMvtTileBytes` produces for the same
 * rows and options. Part of every disk tile's name (with the image
 * version), so bump it in any change to the MVT query, its layer name,
 * extent, buffer or feature cap: tiles a previous build wrote to
 * `TILE_CACHE_DIR` must not be served by this one.
 */
export const TILE_BYTES_REVISION = 3;

/** Statement timeout for `scopeDataVersion`, in milliseconds. */
const SCOPE_VERSION_TIMEOUT_MS = 3_000;

/**
 * Aggregate results live until the layer (or a via parent) is written,
 * which the tile cache's LISTEN connection reports; the TTL only bounds
 * staleness while that listener is down. Ten minutes, not the tile
 * cache's one, because a dashboard number is a much cheaper thing to
 * hold than a tile and a much more expensive one to recompute.
 */
const AGGREGATE_CACHE_TTL_MS = parseIntEnv('AGGREGATE_CACHE_TTL_MS', 600_000, {
  min: 1,
});
/**
 * Concurrent aggregate queries per replica. Each one can spawn two
 * parallel workers and spill a 110 MB sort to disk; with two replicas
 * this keeps Postgres at six such queries at most while the rest wait
 * in order, which on a 4-core box finishes sooner than letting all of
 * them thrash. A zero here would be a lane nothing ever leaves, hence
 * the floor of one; the tile knobs accept zero because for them it
 * means "off", not "stuck".
 */
const AGGREGATE_MAX_CONCURRENT = parseIntEnv('AGGREGATE_MAX_CONCURRENT', 3, {
  min: 1,
});
/**
 * Aggregates allowed to WAIT for a lane slot, per replica, beyond the
 * running ones. Past this the request fails fast with a 503 and
 * Retry-After rather than queueing. Sized for the demo's dashboards:
 * a pan fires 8 to 15 aggregates, so 32 waiting is two to four panning
 * dashboards per replica; at about a second per slot the last waiter
 * runs within 11 s, inside the 30 s statement timeout and the widget's
 * patience. Deeper than that and the queue holds work whose requester
 * has long since panned again, which is what the abort signal drains
 * and what this cap stops from piling up in the first place.
 */
const AGGREGATE_MAX_QUEUED = parseIntEnv('AGGREGATE_MAX_QUEUED', 32, {
  min: 1,
});

/**
 * Whether whole-layer reads that want "the features now" may read the
 * trigger-maintained `feature_current` table instead of collapsing the
 * whole history of the layer from the log. Per layer the table is used
 * only once its fill and its check are both done; this is the switch that
 * turns every layer back to the log at once. Set FEATURE_CURRENT_READS=0
 * and restart to roll back; nothing else changes, the table is derived.
 */
/** The most shape bytes one row hash page carries before it stops and hands back a cursor. */
const HASH_PAGE_WKB_BYTES = 32 * 1024 * 1024;
/** The row shapes read: the shapes of one call, and one shape, in bytes of two dimensional binary (GeoJSON at 15 places is about 3 times as large). */
const SHAPES_BATCH_WKB_BYTES = 8 * 1024 * 1024;
const SHAPES_ONE_WKB_BYTES = 8 * 1024 * 1024;

const FEATURE_CURRENT_READS = process.env.FEATURE_CURRENT_READS !== '0';

/**
 * The layer as a replace import leaves it, for the edit guard of the next one: its syncVersion, the time, how
 * many attachment edits it has seen, and the job that made the copy. Built from the layer row read under the
 * item lock in the import's own transaction.
 */
function copyPointOf(
  layer: Record<string, unknown>,
  syncVersion: number,
  copyJobId: string | undefined,
): { syncVersion: number; copiedAt: string; attachmentEdits: number; copyJobId?: string } {
  const edits = typeof layer.attachmentEdits === 'number' ? layer.attachmentEdits : 0;
  return {
    syncVersion,
    copiedAt: new Date().toISOString(),
    attachmentEdits: edits,
    ...(copyJobId !== undefined ? { copyJobId } : {}),
  };
}

function asItemData(value: unknown): {
  version?: number;
  layers?: Array<Record<string, unknown>>;
} | null {
  const parsed =
    typeof value === 'string'
      ? (() => {
          try {
            return JSON.parse(value) as unknown;
          } catch {
            return null;
          }
        })()
      : value;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed as { version?: number; layers?: Array<Record<string, unknown>> };
}

/** Item organizations remembered before the memo is simply cleared. */
const ITEM_ORG_MEMO_MAX = 10_000;

@Injectable()
export class DataLayerEngine {
  constructor(
    private readonly engine: EngineService,
    private readonly prisma: PrismaService,
    private readonly tileCache: TileCacheService,
  ) {
    this.engine.onWrite((scopes) => this.wrote(scopes));
    // The disk tile tier files each tile under the data version of
    // every scope it reads; this is where that version comes from.
    this.tileCache.setScopeVersionSource(
      (scope) => this.scopeDataVersion(scope),
      `r${TILE_BYTES_REVISION}`,
    );
  }

  /** Item id to its organization, for signed-out aggregate lane turns. */
  private readonly itemOrgs = new Map<string, string | null>();

  /**
   * The organization that owns `itemId`, when signed-out work on an
   * install that serves many organizations needs it: its aggregate
   * computes then take their turn in the aggregate lane as that
   * organization (aggregate-lane-turns.ts), not as one bucket that
   * every signed-out viewer shares. Undefined otherwise, without a query.
   * An item never changes organization, so the answer is remembered.
   */
  private async servingOrgOf(itemId: string): Promise<string | undefined> {
    if (!isMultiTenant() || currentTenant()?.kind !== 'anonymous') return undefined;
    if (!isUuidShape(itemId)) return undefined;
    if (this.itemOrgs.has(itemId)) return this.itemOrgs.get(itemId) ?? undefined;
    const row = await this.prisma.item.findFirst({
      where: { id: itemId },
      select: { orgId: true },
    });
    if (this.itemOrgs.size >= ITEM_ORG_MEMO_MAX) this.itemOrgs.clear();
    this.itemOrgs.set(itemId, row?.orgId ?? null);
    return row?.orgId ?? undefined;
  }

  /**
   * A string that changes whenever the rows of `scope` change, read
   * from Postgres so it also sees writes this process never heard
   * about (made while it was down, or deletes, which fire no NOTIFY).
   * Persisted disk tiles are keyed by it.
   *
   *   - row count catches any insert-only or delete-only change;
   *   - the sum of a hash of every row id catches a delete and an
   *     insert of the same number of rows in one transaction (a
   *     replace import), since every inserted row has a fresh id;
   *   - the count of rows whose valid_from is still ahead catches a
   *     future-dated row coming into effect with no write at all.
   *
   * One indexed pass over the scope's rows, about 100 ms per 300k
   * rows and 0.35 to 0.55 s per 1.4M, capped by a statement timeout. The cache memoizes it per scope until the next write or the
   * memory TTL, so it runs at most about once a minute per scope that
   * is being viewed, and only when memory missed.
   */
  async scopeDataVersion(scope: string): Promise<string> {
    // Bounded well below the 30 s default: a probe that slow costs more
    // than computing the tile, and a failure only skips the disk (the
    // cache remembers it for the TTL rather than retrying every miss).
    const rows = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `SET LOCAL statement_timeout = ${SCOPE_VERSION_TIMEOUT_MS}`,
      );
      return tx.$queryRaw<Array<{ n: bigint; h: string; f: bigint }>>`
        SELECT count(*) AS n,
               COALESCE(sum(hashtextextended(id::text, 0)), 0)::text AS h,
               count(*) FILTER (WHERE valid_from > now()) AS f
        FROM observation
        WHERE scope = ${scope}`;
    });
    const row = rows[0];
    if (!row) return '0:0:0';
    return `${String(row.n)}:${row.h}:${String(row.f)}`;
  }

  scope(itemId: string, layerId: string): string {
    return dataLayerScope(itemId, layerId);
  }

  /**
   * Run `write` and the layer syncVersion bump in one transaction.
   * The item row is locked first. `write` stamps observations with
   * the next version. The item JSON is updated only when `wrote` is
   * true. A throw rolls both back, so a failed insert cannot leave
   * the cursor ahead of the log. A conflict that writes nothing
   * leaves the cursor where it was.
   */
  async commitLayerSync<T>(
    itemId: string,
    layerId: string,
    write: (ctx: {
      tx: Prisma.TransactionClient;
      source: SourceRef;
      syncVersion: number;
    }) => Promise<{ wrote: boolean; value: T }>,
    /**
     * A transaction longer than Prisma's 5 s default (a bulk chunk).
     * Also bounds each statement in it, so a stuck one cannot hold the
     * item lock for longer than this.
     */
    opts: { timeoutMs?: number } = {},
  ): Promise<{ syncVersion: number; wrote: boolean; value: T }> {
    const outcome = await this.prisma.$transaction(async (tx) => {
      if (opts.timeoutMs !== undefined) {
        await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${Math.floor(opts.timeoutMs)}`);
      }
      const rows = await tx.$queryRaw<Array<{ data_json: unknown }>>`
        SELECT data_json FROM item WHERE id = ${itemId}::uuid FOR UPDATE
      `;
      if (rows.length === 0) throw new NotFoundException('Item not found');
      const data = asItemData(rows[0]!.data_json);
      if (!data || data.version !== 3 || !Array.isArray(data.layers)) {
        throw new BadRequestException(
          'syncVersion is only defined on v3 data_layer items.',
        );
      }
      const idx = data.layers.findIndex((l) => l.id === layerId);
      if (idx < 0) throw new NotFoundException('Layer not found');
      const current = data.layers[idx]!;
      const prev =
        typeof current.syncVersion === 'number' &&
        Number.isFinite(current.syncVersion)
          ? Math.max(0, Math.floor(current.syncVersion))
          : 0;
      const next = prev + 1;
      const executed = await write({
        tx,
        source: syncVersionSource(next),
        syncVersion: next,
      });
      if (!executed.wrote) {
        return { syncVersion: prev, wrote: false, value: executed.value };
      }
      const nextLayers = data.layers.slice();
      nextLayers[idx] = { ...current, syncVersion: next };
      const nextData = { ...data, layers: nextLayers };
      await tx.$executeRaw`
        UPDATE item
        SET data_json = ${JSON.stringify(nextData)}::jsonb,
            updated_at = now()
        WHERE id = ${itemId}::uuid
      `;
      return { syncVersion: next, wrote: true, value: executed.value };
    }, opts.timeoutMs !== undefined ? { timeout: opts.timeoutMs, maxWait: 10_000 } : undefined);
    if (outcome.wrote) this.wrote([this.scope(itemId, layerId)]);
    return outcome;
  }

  /**
   * commitLayerSync for several sublayers of one item in one
   * transaction: the item row is locked once, `write` gets each
   * layer's source stamp, and every layer it reports as written has
   * its syncVersion bumped. A throw rolls all of it back. Used by the
   * FeatureServer's applyEdits, where one save in ArcGIS Pro can touch
   * several layers and must land whole or not at all.
   */
  async commitLayersSync<T>(
    itemId: string,
    layerIds: readonly string[],
    write: (ctx: {
      tx: Prisma.TransactionClient;
      sourceFor: (layerId: string) => SourceRef;
    }) => Promise<{ wroteLayers: ReadonlySet<string>; value: T }>,
  ): Promise<{ wroteLayers: ReadonlySet<string>; value: T }> {
    const outcome = await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ data_json: unknown }>>`
        SELECT data_json FROM item WHERE id = ${itemId}::uuid FOR UPDATE
      `;
      if (rows.length === 0) throw new NotFoundException('Item not found');
      const data = asItemData(rows[0]!.data_json);
      if (!data || data.version !== 3 || !Array.isArray(data.layers)) {
        throw new BadRequestException('syncVersion is only defined on v3 data_layer items.');
      }
      const layers = data.layers;
      const next = new Map<string, number>();
      for (const id of layerIds) {
        const current = layers.find((l) => l.id === id);
        if (!current) throw new NotFoundException('Layer not found');
        const prev =
          typeof current.syncVersion === 'number' && Number.isFinite(current.syncVersion)
            ? Math.max(0, Math.floor(current.syncVersion))
            : 0;
        next.set(id, prev + 1);
      }
      const executed = await write({
        tx,
        sourceFor: (layerId) => {
          const v = next.get(layerId);
          if (v === undefined) throw new Error(`Layer ${layerId} was not locked for this write.`);
          return syncVersionSource(v);
        },
      });
      if (executed.wroteLayers.size === 0) return executed;
      const nextLayers = layers.map((l) =>
        executed.wroteLayers.has(String(l.id)) ? { ...l, syncVersion: next.get(String(l.id))! } : l,
      );
      await tx.$executeRaw`
        UPDATE item
        SET data_json = ${JSON.stringify({ ...data, layers: nextLayers })}::jsonb,
            updated_at = now()
        WHERE id = ${itemId}::uuid
      `;
      return executed;
    });
    if (outcome.wroteLayers.size > 0) {
      this.wrote([...outcome.wroteLayers].map((l) => this.scope(itemId, l)));
    }
    return outcome;
  }

  /**
   * Stamp a COPY import that is already sealed on `writer` and not
   * yet committed. Rows this transaction inserted get the next
   * syncVersion. Entities that a replace removed, and that the new
   * file did not write back, become delete observations with that
   * same version so a delta client drops them. The item cursor moves
   * only when at least one of those rows exists. The caller commits.
   * An abort before that commit leaves the cursor where it was.
   *
   * For a replace, the item row is locked FIRST and the set of live
   * entities is recomputed under that lock. The replace deleted the
   * scope at the start of a transaction that can run for minutes, and
   * online edits are not blocked meanwhile: an edit committed during
   * the COPY survives the delete. Online writes take the same item lock
   * (commitLayerSync), so under it the scope is stable. Every entity
   * still live that this import did not write is tombstoned, and
   * tombstones are dated with clock_timestamp(), not the transaction's
   * start time, so they sort after any edit they supersede.
   */
  async commitCopiedLayer(
    writer: import('./copy-writer.js').CopyWriter,
    args: {
      itemId: string;
      layerId: string;
      removedEntityIds: readonly string[];
      authorSub: string;
      /** True for a replace import. */
      replace?: boolean;
      /**
       * A replace that must not overwrite edits: the layer's syncVersion the import saw when it began. If the
       * layer has moved on by the time the item row is locked, someone edited it during the copy, and the
       * whole copy is rolled back.
       */
      expectSyncVersion?: number;
      /**
       * A replace import: record where it left the layer (syncVersion, time, attachments) in the same
       * transaction, so a guarded replace later has a copy point to compare with.
       */
      recordCopyPoint?: boolean;
      /** The import job doing this replace; recorded in the copy point so only it may tag attachments. */
      copyJobId?: string;
      /** The layer's attachmentEdits when the guard looked; checked again under the lock. */
      expectAttachmentEdits?: number;
    },
  ): Promise<{ wrote: boolean; syncVersion: number }> {
    const scope = this.scope(args.itemId, args.layerId);
    let locked: { rows: Array<{ data_json: unknown }> } | null = null;
    if (args.replace) {
      locked = await writer.query<{ data_json: unknown }>(
        'SELECT data_json FROM item WHERE id = $1::uuid FOR UPDATE',
        [args.itemId],
      );
      if (args.expectSyncVersion !== undefined) {
        const now = asItemData(locked.rows[0]?.data_json);
        const layerNow = now?.layers?.find((l) => l.id === args.layerId);
        const seen = typeof layerNow?.syncVersion === 'number' ? layerNow.syncVersion : 0;
        const seenAttachments = typeof layerNow?.attachmentEdits === 'number' ? layerNow.attachmentEdits : 0;
        if (
          seen !== args.expectSyncVersion ||
          (args.expectAttachmentEdits !== undefined && seenAttachments !== args.expectAttachmentEdits)
        ) {
          throw new ConflictException(
            'The portal copy of this layer was edited while the copy was running. Nothing was replaced. Run the copy again to see the edits.',
          );
        }
      }
      // A repeat copy of a move's layer: the flag and the related layers are checked again under the same lock,
      // so a phone read, a switch, or an edit to related records made while the copy ran rolls it back.
      const dataNow = asItemData(locked.rows[0]?.data_json);
      const layerRepeat = dataNow?.layers?.find((l) => l.id === args.layerId);
      if (layerRepeat && layerRepeat.moveState !== undefined && layerRepeat.copyPoint !== undefined) {
        const refused =
          repeatRefusal(layerRepeat as never) ??
          (await exposureRefusal((sql, params) => writer.query(sql, params) as never, args.itemId)) ??
          (await childRefusal((sql, params) => writer.query(sql, params) as never, dataNow, args.layerId));
        if (refused) throw new ConflictException(`${refused} Nothing was replaced.`);
      }
    }
    // The ids this load wrote are needed only to tell a replace which old
    // entities the new file left out. A plain create load needs to know
    // whether it wrote anything, and asking for every id would hold one
    // string per feature in memory (about 800 MB for five million).
    const needsWrittenIds =
      args.replace === true || args.removedEntityIds.length > 0;
    const fresh = await writer.query<{ entity: string }>(
      `SELECT entity::text AS entity
       FROM observation
       WHERE scope = $1
         AND xmin = pg_current_xact_id()::xid
         AND kind <> 'delete'${needsWrittenIds ? '' : '\n       LIMIT 1'}`,
      [scope],
    );
    const written = needsWrittenIds
      ? new Set(fresh.rows.map((row) => row.entity))
      : new Set<string>();
    const wroteAny = fresh.rows.length > 0;
    const removedSet = new Set(
      args.removedEntityIds.filter((id) => !written.has(id)),
    );
    if (args.replace) {
      // Entities edited online while the COPY ran: their rows were
      // committed after the replace's delete, so they are still live.
      const stragglers = await writer.query<{ entity: string }>(
        `SELECT entity::text AS entity
         FROM (
           SELECT DISTINCT ON (entity) entity, kind, xmin
           FROM observation
           WHERE scope = $1
           ORDER BY entity, valid_from DESC, tx_time DESC, id DESC
         ) latest
         WHERE kind <> 'delete'
           AND xmin <> pg_current_xact_id()::xid`,
        [scope],
      );
      for (const row of stragglers.rows) {
        if (!written.has(row.entity)) removedSet.add(row.entity);
      }
    }
    const removed = [...removedSet];
    if (!wroteAny && removed.length === 0) {
      const current = await writer.query<{ data_json: unknown }>(
        'SELECT data_json FROM item WHERE id = $1::uuid',
        [args.itemId],
      );
      const data = asItemData(current.rows[0]?.data_json);
      const layer = data?.layers?.find((l) => l.id === args.layerId);
      const prev =
        layer && typeof layer.syncVersion === 'number' ? layer.syncVersion : 0;
      if (args.replace && args.recordCopyPoint && data && Array.isArray(data.layers)) {
        // A replace that changed nothing still defines the layer as an untouched copy.
        const lockedNow = await writer.query<{ data_json: unknown }>(
          'SELECT data_json FROM item WHERE id = $1::uuid FOR UPDATE',
          [args.itemId],
        );
        const nowData = asItemData(lockedNow.rows[0]?.data_json);
        const at = nowData?.layers?.findIndex((l) => l.id === args.layerId) ?? -1;
        if (nowData && Array.isArray(nowData.layers) && at >= 0) {
          const layersNow = nowData.layers.slice();
          const was = layersNow[at]!;
          const syncNow = typeof was.syncVersion === 'number' ? was.syncVersion : 0;
          layersNow[at] = { ...was, copyPoint: copyPointOf(was, syncNow, args.copyJobId) };
          await writer.query(
            `UPDATE item SET data_json = $2::jsonb, updated_at = now() WHERE id = $1::uuid`,
            [args.itemId, JSON.stringify({ ...nowData, layers: layersNow })],
          );
          return { wrote: false, syncVersion: syncNow };
        }
      }
      return { wrote: false, syncVersion: prev };
    }
    locked ??= await writer.query<{ data_json: unknown }>(
      'SELECT data_json FROM item WHERE id = $1::uuid FOR UPDATE',
      [args.itemId],
    );
    if (locked.rows.length === 0) throw new NotFoundException('Item not found');
    const data = asItemData(locked.rows[0]!.data_json);
    if (!data || data.version !== 3 || !Array.isArray(data.layers)) {
      throw new BadRequestException(
        'syncVersion is only defined on v3 data_layer items.',
      );
    }
    const idx = data.layers.findIndex((l) => l.id === args.layerId);
    if (idx < 0) throw new NotFoundException('Layer not found');
    const current = data.layers[idx]!;
    const prev =
      typeof current.syncVersion === 'number' &&
      Number.isFinite(current.syncVersion)
        ? Math.max(0, Math.floor(current.syncVersion))
        : 0;
    const next = prev + 1;
    await writer.query(
      `UPDATE observation
       SET source = jsonb_set(
         jsonb_set(
           COALESCE(source, '{"kind":"data_layer:write"}'::jsonb),
           '{details}',
           COALESCE(source->'details', '{}'::jsonb),
           true
         ),
         '{details,syncVersion}',
         to_jsonb($2::int),
         true
       )
       WHERE scope = $1
         AND xmin = pg_current_xact_id()::xid`,
      [scope, next],
    );
    if (removed.length > 0) {
      // A replace physically deleted every earlier row of these
      // entities, so a restricted delta client (own rows or a geo
      // limit) has nothing left to prove it ever saw them, and the
      // tombstone would be filtered out: its device would keep the old
      // features forever. Mark replace tombstones so listDeltaSince
      // sends them to every client as payload-free deletes.
      const tombstoneSource = args.replace
        ? {
            ...syncVersionSource(next),
            details: { syncVersion: next, replaced: true },
          }
        : syncVersionSource(next);
      const ids = removed.map(() => uuidv7());
      await writer.query(
        `INSERT INTO observation (
           id, tx_time, valid_from, scope, entity, kind,
           author_sub, source, parents
         )
         SELECT u.id, now(), clock_timestamp(), $1, u.entity, 'delete',
                $2, $3::jsonb, '{}'::uuid[]
         FROM unnest($4::uuid[], $5::uuid[]) AS u(id, entity)`,
        [
          scope,
          args.authorSub,
          JSON.stringify(tombstoneSource),
          ids,
          removed,
        ],
      );
    }
    const nextLayers = data.layers.slice();
    nextLayers[idx] = {
      ...current,
      syncVersion: next,
      ...(args.replace && args.recordCopyPoint
        ? { copyPoint: copyPointOf(current, next, args.copyJobId) }
        : {}),
    };
    await writer.query(
      `UPDATE item
       SET data_json = $2::jsonb, updated_at = now()
       WHERE id = $1::uuid`,
      [args.itemId, JSON.stringify({ ...data, layers: nextLayers })],
    );
    return { wrote: true, syncVersion: next };
  }

  /**
   * Drop this process's cached tiles and aggregates for the scopes a
   * write just touched. Called by EngineService for every write it
   * makes, and directly by the one raw INSERT path below that bypasses
   * it. The observation trigger's NOTIFY does the same for every
   * replica, this one included, but it arrives a network hop later; a
   * caller that writes and immediately reads through the same replica
   * must not see the pre-write answer in that gap. The pg suite is
   * exactly such a caller.
   */
  private wrote(scopes: Iterable<string>): void {
    for (const scope of new Set(scopes)) this.tileCache.invalidatePrefix(`${scope}|`);
  }

  /**
   * Create a new feature. Generates a fresh entity id (UUIDv7) and
   * writes a single `kind: 'create'` observation. The entity id is
   * surfaced as `globalId` for v3 callers that store it on the
   * client side.
   */
  async writeFeatureCreate(
    args: CreateFeatureArgs,
  ): Promise<{ globalId: string; observationId: string }> {
    const entity = args.globalId ?? uuidv7();
    const obs = await this.engine.write({
      scope: this.scope(args.itemId, args.layerId),
      entity,
      kind: 'create',
      validFrom: new Date(),
      validTo: null,
      attrs: args.properties ?? null,
      geom: args.geometry ?? null,
      author: args.principal,
      source: args.source ?? DEFAULT_SOURCE,
      parents: [],
    });
    return { globalId: entity, observationId: requireId(obs.id) };
  }

  /**
   * Bulk variant of `writeFeatureCreate`. Used by the v3 ingest path
   * and by anything else that produces many features at once. Routes
   * through `EngineService.writeMany`, so all rows land in batched
   * INSERTs (WRITE_BATCH_SIZE, 2000 per statement) and a 100k-row
   * import stays under the BFF timeout.
   *
   * Each input gets a fresh UUIDv7 entity id. The returned array is
   * order-aligned with the input array.
   */
  async writeFeaturesCreate(
    inputs: CreateFeatureArgs[],
    db?: Prisma.TransactionClient,
  ): Promise<Array<{ globalId: string; observationId: string }>> {
    if (inputs.length === 0) return [];

    const observations: Observation[] = inputs.map((args) => ({
      scope: this.scope(args.itemId, args.layerId),
      entity: args.globalId ?? uuidv7(),
      kind: 'create',
      validFrom: new Date(),
      validTo: null,
      attrs: args.properties ?? null,
      geom: args.geometry ?? null,
      author: args.principal,
      source: args.source ?? DEFAULT_SOURCE,
      parents: [],
    }));

    const written = await this.engine.writeMany(observations, db);
    return written.map((obs) => ({
      globalId: obs.entity,
      observationId: requireId(obs.id),
    }));
  }

  /**
   * Retry-safe variant of `writeFeaturesCreate` for the online POST
   * path. Inputs WITHOUT a `globalId` behave exactly like
   * `writeFeaturesCreate` (fresh entity, plain batched insert: a
   * caller who didn't supply an id has nothing to be idempotent
   * against). Inputs WITH a `globalId` are treated as "create if no
   * live entity with this id exists": when the layer already holds a
   * live (latest observation not a tombstone) entity under that id,
   * no row is written and the input is reported as `deduplicated` so
   * the caller can return the existing feature instead of minting a
   * duplicate. A deleted entity does NOT dedupe: re-creating under
   * the same id after a delete is a legitimate new `create`
   * observation (resurrection), matching how the read path treats
   * the log.
   *
   * Concurrency: the observation log is append-only and deliberately
   * has NO unique constraint we could ride with ON CONFLICT:
   *   - uniqueness on (scope, entity, kind='create') would forbid
   *     the legitimate re-create-after-delete case above, and
   *   - the table is partitioned by tx_time, so any unique index
   *     must include tx_time, which cannot express cross-partition
   *     entity uniqueness at all.
   * A bare INSERT ... WHERE NOT EXISTS is also insufficient on its
   * own: under READ COMMITTED two concurrent retries each take a
   * snapshot before the other commits, both pass the NOT EXISTS, and
   * both insert. So we serialise per (scope, entity) with a
   * transaction-scoped advisory lock (per entity bucket, see
   * featureWriteLocksSql): the second retry blocks on
   * `pg_advisory_xact_lock` until the first commits, then its
   * NOT EXISTS probe (a fresh statement snapshot) sees the committed
   * row and skips the insert. The guarded INSERT is kept as well so
   * the check-and-insert is atomic within one statement even if a
   * future caller reaches this SQL without the lock. Lock keys are
   * taken in sorted order inside one statement so two overlapping
   * multi-row batches cannot deadlock.
   *
   * Everything (locks, probe, insert) runs inside one transaction;
   * releasing the lock before the insert committed would reopen the
   * race.
   */
  async writeFeaturesCreateIdempotent(
    inputs: CreateFeatureArgs[],
    db?: Prisma.TransactionClient,
  ): Promise<
    Array<{ globalId: string; observationId: string | null; deduplicated: boolean }>
  > {
    if (inputs.length === 0) return [];

    // Split by dedupe eligibility, remembering original positions so
    // the result array stays order-aligned with the input array.
    const withId: Array<{ index: number; args: CreateFeatureArgs; entity: string }> = [];
    const withoutId: Array<{ index: number; args: CreateFeatureArgs }> = [];
    inputs.forEach((args, index) => {
      if (args.globalId !== undefined) {
        // A uuid has one stored form, lowercase. A caller's uppercase id (an iOS UUID prints that way) must name the
        // same entity, or the row Postgres hands back, in lowercase, would not match it and a real insert would be
        // reported as a dedupe, skipping everything the service does for an inserted feature.
        withId.push({ index, args, entity: args.globalId.toLowerCase() });
      } else {
        withoutId.push({ index, args });
      }
    });

    const results = new Array<{
      globalId: string;
      observationId: string | null;
      deduplicated: boolean;
    }>(inputs.length);

    if (withoutId.length > 0) {
      const written = await this.writeFeaturesCreate(
        withoutId.map((w) => w.args),
        db,
      );
      withoutId.forEach((w, i) => {
        results[w.index] = { ...written[i]!, deduplicated: false };
      });
    }

    if (withId.length > 0) {
      // Duplicate globalIds inside ONE batch dedupe in JS: the SQL
      // guard's NOT EXISTS probes a pre-statement snapshot, so two
      // rows for the same entity in one INSERT would both pass it.
      // First occurrence wins; later ones report deduplicated.
      const firstByEntity = new Map<string, number>();
      // Input position of each key's first occurrence, so the result
      // pass below is one lookup per row instead of a rescan of the
      // batch (quadratic: seconds of blocked event loop at 5,000 rows,
      // inside the transaction that holds the item row lock).
      const firstInputIndex = new Map<string, number>();
      const uniqueRows: Array<{ args: CreateFeatureArgs; obs: Observation }> = [];
      for (const w of withId) {
        const scope = this.scope(w.args.itemId, w.args.layerId);
        const key = `${scope}|${w.entity}`;
        if (firstByEntity.has(key)) continue;
        firstByEntity.set(key, uniqueRows.length);
        firstInputIndex.set(key, w.index);
        // Fill bookkeeping and validate exactly like EngineService
        // .write() would, so this path rejects the same malformed
        // input the plain path rejects.
        const obs: Observation = {
          scope,
          entity: w.entity,
          kind: 'create',
          validFrom: new Date(),
          validTo: null,
          attrs: w.args.properties ?? null,
          geom: w.args.geometry ?? null,
          author: w.args.principal,
          source: w.args.source ?? DEFAULT_SOURCE,
          parents: [],
          id: uuidv7(),
          txTime: new Date(),
          cell: cellForGeometry(w.args.geometry ?? null),
        };
        validateObservation(obs);
        uniqueRows.push({ args: w.args, obs });
      }

      const ids = uniqueRows.map(({ obs }) => requireId(obs.id));
      const txTimes = uniqueRows.map(({ obs }) => obs.txTime as Date);
      const validFroms = uniqueRows.map(({ obs }) => obs.validFrom);
      const scopes = uniqueRows.map(({ obs }) => obs.scope);
      const entities = uniqueRows.map(({ obs }) => obs.entity);
      const attrsJson = uniqueRows.map(({ obs }) =>
        obs.attrs !== null ? JSON.stringify(obs.attrs) : null,
      );
      const geomJson = uniqueRows.map(({ obs }) =>
        obs.geom !== null ? JSON.stringify(obs.geom) : null,
      );
      const cells = uniqueRows.map(({ obs }) => obs.cell ?? null);
      const authors = uniqueRows.map(({ obs }) => obs.author.sub);
      const sourceJson = uniqueRows.map(({ obs }) => JSON.stringify(obs.source));

      const insertGuarded = async (tx: Prisma.TransactionClient) => {
        // One statement takes every lock in sorted order. The ORDER
        // BY subquery pins evaluation order; xact locks release at
        // commit/rollback automatically.
        //
        // $executeRaw, not $queryRaw: pg_advisory_xact_lock() returns
        // `void`, and the Prisma pg driver adapter cannot deserialize
        // a void result column: it throws UnsupportedNativeDataType
        // / "Failed to deserialize column of type 'void'" and takes
        // the whole transaction with it. That
        // broke every feature-insert path (form submissions, ingest,
        // OSM save-as-layer, AGO import, sample seeding) on Prisma 7.8.
        // We discard the result anyway, so ask for a row count instead
        // of rows. Do not "simplify" this back to $queryRaw.
        await tx.$executeRaw(featureWriteLocksSql(scopes, entities));
        // Set-based guarded insert: one row per unnest element,
        // skipped when the entity's latest observation is live.
        // `parents` is the constant empty array on the create path
        // (see writeFeaturesCreate), inlined because uuid[][] does
        // not unnest per-row.
        const rows = await tx.$queryRaw<
          Array<{ scope: string; entity: string }>
        >`
          INSERT INTO observation (
            id, tx_time, valid_from, valid_to, scope, entity, kind,
            attrs, geom, cell, author_sub, source, parents
          )
          SELECT
            t.id, t.tx_time, t.valid_from, NULL, t.scope, t.entity, 'create',
            t.attrs::jsonb,
            CASE WHEN t.geom_json IS NULL THEN NULL
                 ELSE ST_Force2D(ST_GeomFromGeoJSON(t.geom_json)) END,
            t.cell, t.author_sub, t.source::jsonb, '{}'::uuid[]
          FROM unnest(
            ${ids}::uuid[],
            ${txTimes}::timestamptz[],
            ${validFroms}::timestamptz[],
            ${scopes}::text[],
            ${entities}::uuid[],
            ${attrsJson}::text[],
            ${geomJson}::text[],
            ${cells}::text[],
            ${authors}::text[],
            ${sourceJson}::text[]
          ) AS t(id, tx_time, valid_from, scope, entity, attrs,
                 geom_json, cell, author_sub, source)
          WHERE NOT EXISTS (
            SELECT 1
            FROM (
              SELECT kind
              FROM observation
              WHERE scope = t.scope
                AND entity = t.entity
              ORDER BY valid_from DESC, tx_time DESC, id DESC
              LIMIT 1
            ) latest
            WHERE latest.kind <> 'delete'
          )
          RETURNING scope, entity
        `;
        // Keyed by scope AND entity: a batch may span scopes, and the
        // same entity id deduping in one scope must not mask a real
        // insert of that id in another.
        const keys = new Set(rows.map((r) => `${r.scope}|${r.entity}`));
        // A route answer waiting for its road line is queued in the same transaction as the row.
        await this.engine.queueRouteJobs(
          tx,
          uniqueRows.map(({ obs }) => obs).filter((o) => keys.has(`${o.scope}|${o.entity}`)),
        );
        return keys;
      };
      const insertedKeys = db
        ? await insertGuarded(db)
        : await this.prisma.$transaction(insertGuarded);

      for (const w of withId) {
        const scope = this.scope(w.args.itemId, w.args.layerId);
        const key = `${scope}|${w.entity}`;
        const uniqueIndex = firstByEntity.get(key)!;
        const row = uniqueRows[uniqueIndex]!;
        const inserted =
          insertedKeys.has(key) &&
          // A same-batch duplicate is a dedupe even though its first
          // occurrence inserted.
          firstInputIndex.get(key) === w.index;
        results[w.index] = {
          globalId: w.entity,
          observationId: inserted ? requireId(row.obs.id) : null,
          deduplicated: !inserted,
        };
      }
    }

    if (!db) this.wrote(inputs.map((a) => this.scope(a.itemId, a.layerId)));
    return results;
  }

  /**
   * COPY-based bulk variant of writeFeaturesCreate. Same input
   * shape, same output shape; the difference is the path the
   * observations take to the database.
   *
   * The caller hands in a started CopyWriter so one transaction
   * can span many batches (cheaper than one transaction per
   * batch). Use only for the async-import-job worker -- online
   * single-row writes still go through writeFeaturesCreate so
   * they pick up validation, derived-layer cache invalidation,
   * and the regular insert path.
   */
  async copyFeaturesCreate(
    inputs: CreateFeatureArgs[],
    writer: import('./copy-writer.js').CopyWriter,
  ): Promise<Array<{ globalId: string; observationId: string }>> {
    if (inputs.length === 0) return [];

    const observations: Observation[] = inputs.map((args) => ({
      scope: this.scope(args.itemId, args.layerId),
      entity: args.globalId ?? uuidv7(),
      kind: 'create',
      validFrom: new Date(),
      validTo: null,
      attrs: args.properties ?? null,
      geom: args.geometry ?? null,
      author: args.principal,
      source: args.source ?? DEFAULT_SOURCE,
      parents: [],
    }));

    const written = await this.engine.copyMany(observations, writer);
    return written.map((obs) => ({
      globalId: obs.entity,
      observationId: requireId(obs.id),
    }));
  }

  /**
   * Append a `kind: 'update'` observation for an existing entity.
   * The latest observation per entity is what the read path returns,
   * so writing a new observation is enough; we never mutate prior
   * rows.
   */
  async writeFeatureUpdate(
    args: UpdateFeatureArgs,
    db?: Prisma.TransactionClient,
  ): Promise<GuardedWriteResult> {
    return this.writeGuarded(
      {
        scope: this.scope(args.itemId, args.layerId),
        entity: args.globalId,
        kind: 'update',
        validFrom: new Date(),
        validTo: null,
        attrs: args.properties ?? null,
        geom: args.geometry ?? null,
        author: args.principal,
        source: args.source ?? DEFAULT_SOURCE,
        parents: [],
      },
      args.expectedHeadObservationId,
      db,
    );
  }

  /**
   * True when the feature's head is `base`, or only route lines the portal filled in have been written since `base`. A
   * client's edit made against `base` is then the same edit it always was (see EngineService.onlyRouteFillsSince).
   */
  async headIsOrOnlyRouteFillsSince(
    itemId: string,
    layerId: string,
    entity: string,
    base: string,
    head: unknown,
  ): Promise<boolean> {
    if (head === base) return true;
    return this.engine.onlyRouteFillsSince(this.prisma, this.scope(itemId, layerId), entity, base);
  }

  /**
   * Rewrite the head of one feature without it being anyone's edit: the new observation has the same author, the same
   * valid time and the same transaction time as the head it follows, so the feature's "last edited" and "last editor"
   * stay as they were, and is marked `routeFill` so a client edit made before it is not a conflict. It still sorts as
   * the newest (its id is the later one) and carries the layer's next syncVersion, so a phone's next change-only
   * download brings it. Meant for the route line fill only; `source` comes from `commitLayerSync`, never from a client.
   *
   * `transform` gets the head's attributes and returns the new ones, or null to write nothing. Runs under the same
   * per-entity lock every guarded write takes, so what it read is still the head when it writes.
   */
  async rewriteHeadQuietly(
    tx: Prisma.TransactionClient,
    args: {
      itemId: string;
      layerId: string;
      entity: string;
      source: SourceRef;
      transform: (attrs: Record<string, unknown>) => Record<string, unknown> | null;
    },
  ): Promise<'gone' | 'unchanged' | 'written'> {
    const scope = this.scope(args.itemId, args.layerId);
    await tx.$executeRaw(featureWriteLocksSql([scope], [args.entity]));
    const rows = await tx.$queryRaw<
      Array<{
        id: string;
        kind: string;
        valid_from: Date;
        valid_to: Date | null;
        tx_time: Date;
        author_sub: string;
        attrs: unknown;
        geom: string | null;
      }>
    >`
      SELECT id, kind, valid_from, valid_to, tx_time, author_sub, attrs, ST_AsGeoJSON(geom) AS geom
      FROM observation
      WHERE scope = ${scope} AND entity = ${args.entity}::uuid
      ORDER BY valid_from DESC, tx_time DESC, id DESC
      LIMIT 1
    `;
    const head = rows[0];
    if (!head || head.kind === 'delete' || head.attrs === null || typeof head.attrs !== 'object' || Array.isArray(head.attrs)) return 'gone';
    const next = args.transform(head.attrs as Record<string, unknown>);
    if (next === null) return 'unchanged';
    await this.engine.write(
      {
        scope,
        entity: args.entity,
        kind: 'update',
        validFrom: head.valid_from,
        validTo: head.valid_to,
        txTime: head.tx_time,
        attrs: next,
        geom: head.geom === null ? null : (JSON.parse(head.geom) as GeoJsonGeometry),
        author: { sub: head.author_sub, displayName: '' },
        source: { ...args.source, details: { ...(args.source.details ?? {}), routeFill: true } },
        parents: [],
      },
      tx,
    );
    return 'written';
  }

  /** One observation, unguarded or guarded by the expected head. */
  private async writeGuarded(
    observation: Observation,
    expectedHeadObservationId: string | undefined,
    db?: Prisma.TransactionClient,
  ): Promise<GuardedWriteResult> {
    if (expectedHeadObservationId === undefined) {
      const obs = await this.engine.write(observation, db);
      return { observationId: requireId(obs.id) };
    }
    const result = await this.engine.writeIfHead(
      observation,
      expectedHeadObservationId,
      db,
    );
    if ('written' in result) {
      return { observationId: requireId(result.written.id) };
    }
    return { conflict: true, headObservationId: result.headId };
  }

  /**
   * Bulk variant of `writeFeatureUpdate` (#83 attribute-table Calculate
   * Field).  Same input shape per row, batched through
   * `EngineService.writeMany` so a single calculate-field-on-N-rows
   * call lands in batched INSERTs rather than N round-trips.
   */
  async writeFeaturesUpdate(
    inputs: UpdateFeatureArgs[],
    db?: Prisma.TransactionClient,
  ): Promise<{
    applied: Array<{ globalId: string; observationId: string }>;
    conflicts: Array<{ globalId: string; headObservationId: string | null }>;
  }> {
    if (inputs.length === 0) return { applied: [], conflicts: [] };
    const guarded = inputs.some((i) => i.expectedHeadObservationId !== undefined);
    if (!guarded) {
      const observations: Observation[] = inputs.map((args) => ({
        scope: this.scope(args.itemId, args.layerId),
        entity: args.globalId,
        kind: 'update',
        validFrom: new Date(),
        validTo: null,
        attrs: args.properties ?? null,
        geom: args.geometry ?? null,
        author: args.principal,
        source: args.source ?? DEFAULT_SOURCE,
        parents: [],
      }));
      const written = await this.engine.writeMany(observations, db);
      if (!db) this.wrote(inputs.map((a) => this.scope(a.itemId, a.layerId)));
      return {
        applied: written.map((obs) => ({
          globalId: obs.entity,
          observationId: requireId(obs.id),
        })),
        conflicts: [],
      };
    }
    const run = (tx: Prisma.TransactionClient) => this.insertUpdatesIfHead(tx, inputs);
    const result = db ? await run(db) : await this.prisma.$transaction(run);
    if (!db && result.applied.length > 0) {
      this.wrote(inputs.map((a) => this.scope(a.itemId, a.layerId)));
    }
    return result;
  }

  /**
   * Insert update rows whose expected head is still the head, under
   * one advisory lock per entity. Rows that lost the race are not
   * inserted. The check and the insert are one statement, so a
   * commit that lands between them cannot be missed.
   */
  private async insertUpdatesIfHead(
    tx: Prisma.TransactionClient,
    inputs: UpdateFeatureArgs[],
  ): Promise<{
    applied: Array<{ globalId: string; observationId: string }>;
    conflicts: Array<{ globalId: string; headObservationId: string | null }>;
  }> {
    // One row per (scope, entity). A later row for the same entity is
    // not written; it is reported as a conflict below rather than
    // vanishing from both lists.
    const firstByEntity = new Map<string, UpdateFeatureArgs>();
    const duplicates: UpdateFeatureArgs[] = [];
    for (const args of inputs) {
      const key = `${this.scope(args.itemId, args.layerId)}|${args.globalId}`;
      if (!firstByEntity.has(key)) firstByEntity.set(key, args);
      else duplicates.push(args);
    }
    const rows = [...firstByEntity.values()];
    const prepared = rows.map((args) => {
      const obs: Observation = {
        scope: this.scope(args.itemId, args.layerId),
        entity: args.globalId,
        kind: 'update',
        validFrom: new Date(),
        validTo: null,
        attrs: args.properties ?? null,
        geom: args.geometry ?? null,
        author: args.principal,
        source: args.source ?? DEFAULT_SOURCE,
        parents: [],
        id: uuidv7(),
        txTime: new Date(),
        cell: cellForGeometry(args.geometry ?? null),
      };
      validateObservation(obs);
      // No expected head means last writer wins for that row (the
      // UpdateFeatureArgs contract). It used to be sent as '' and the
      // ::uuid cast failed the whole statement in a mixed batch.
      return { args, obs, expected: args.expectedHeadObservationId ?? null };
    });
    await tx.$executeRaw(
      featureWriteLocksSql(
        prepared.map(({ obs }) => obs.scope),
        prepared.map(({ obs }) => obs.entity),
      ),
    );
    const inserted = await tx.$queryRaw<Array<{ id: string; scope: string; entity: string }>>`
      INSERT INTO observation (
        id, tx_time, valid_from, valid_to, scope, entity, kind,
        attrs, geom, cell, author_sub, source, parents
      )
      SELECT
        t.id, t.tx_time, t.valid_from, NULL, t.scope, t.entity, 'update',
        t.attrs::jsonb,
        CASE WHEN t.geom_json IS NULL THEN NULL
             ELSE ST_Force2D(ST_GeomFromGeoJSON(t.geom_json)) END,
        t.cell, t.author_sub, t.source::jsonb, '{}'::uuid[]
      FROM unnest(
        ${prepared.map((p) => requireId(p.obs.id))}::uuid[],
        ${prepared.map((p) => p.obs.txTime as Date)}::timestamptz[],
        ${prepared.map((p) => p.obs.validFrom)}::timestamptz[],
        ${prepared.map((p) => p.obs.scope)}::text[],
        ${prepared.map((p) => p.obs.entity)}::uuid[],
        ${prepared.map((p) => (p.obs.attrs !== null ? JSON.stringify(p.obs.attrs) : null))}::text[],
        ${prepared.map((p) => (p.obs.geom !== null ? JSON.stringify(p.obs.geom) : null))}::text[],
        ${prepared.map((p) => p.obs.cell ?? null)}::text[],
        ${prepared.map((p) => p.obs.author.sub)}::text[],
        ${prepared.map((p) => JSON.stringify(p.obs.source))}::text[],
        ${prepared.map((p) => p.expected)}::uuid[]
      ) AS t(id, tx_time, valid_from, scope, entity, attrs,
             geom_json, cell, author_sub, source, expected_head)
      WHERE t.expected_head IS NULL
         OR (
        SELECT o.id
        FROM observation o
        WHERE o.scope = t.scope AND o.entity = t.entity
        ORDER BY o.valid_from DESC, o.tx_time DESC, o.id DESC
        LIMIT 1
      ) = t.expected_head
      RETURNING id, scope, entity
    `;
    // Keyed by scope AND entity: the same entity id in two layers of
    // one batch must not read the other layer's result.
    const keyOf = (scope: string, entity: string) => `${scope}|${entity}`;
    const insertedIds = new Map(inserted.map((r) => [keyOf(r.scope, r.entity), r.id]));
    // A route answer waiting for its road line is queued in the same transaction as the row.
    await this.engine.queueRouteJobs(
      tx,
      prepared.map((p) => p.obs).filter((o) => insertedIds.has(keyOf(o.scope, o.entity))),
    );
    const missed = prepared.filter((p) => !insertedIds.has(keyOf(p.obs.scope, p.obs.entity)));
    let heads = new Map<string, string>();
    if (missed.length > 0) {
      const headRows = await tx.$queryRaw<Array<{ scope: string; entity: string; id: string }>>`
        SELECT DISTINCT ON (o.scope, o.entity)
          o.scope, o.entity::text AS entity, o.id::text AS id
        FROM unnest(
          ${missed.map((p) => p.obs.scope)}::text[],
          ${missed.map((p) => p.obs.entity)}::uuid[]
        ) AS m(scope, entity)
        JOIN observation o ON o.scope = m.scope AND o.entity = m.entity
        ORDER BY o.scope, o.entity, o.valid_from DESC, o.tx_time DESC, o.id DESC
      `;
      heads = new Map(headRows.map((r) => [keyOf(r.scope, r.entity), r.id]));
    }
    return {
      applied: prepared
        .filter((p) => insertedIds.has(keyOf(p.obs.scope, p.obs.entity)))
        .map((p) => ({
          globalId: p.obs.entity,
          observationId: insertedIds.get(keyOf(p.obs.scope, p.obs.entity))!,
        })),
      conflicts: [
        ...missed.map((p) => ({
          globalId: p.obs.entity,
          headObservationId: heads.get(keyOf(p.obs.scope, p.obs.entity)) ?? null,
        })),
        ...duplicates.map((args) => {
          const key = keyOf(this.scope(args.itemId, args.layerId), args.globalId);
          return {
            globalId: args.globalId,
            headObservationId: insertedIds.get(key) ?? heads.get(key) ?? null,
          };
        }),
      ],
    };
  }

  /**
   * Tombstone an entity by appending a `kind: 'delete'` observation.
   * The read path filters tombstones out, so the entity disappears
   * from feature collections without anything being physically
   * removed from the log.
   */
  async writeFeatureDelete(
    args: DeleteFeatureArgs,
    db?: Prisma.TransactionClient,
  ): Promise<GuardedWriteResult> {
    return this.writeGuarded(
      {
        scope: this.scope(args.itemId, args.layerId),
        entity: args.globalId,
        kind: 'delete',
        validFrom: new Date(),
        validTo: null,
        attrs: null,
        geom: null,
        author: args.principal,
        source: args.source ?? DEFAULT_SOURCE,
        parents: [],
      },
      args.expectedHeadObservationId,
      db,
    );
  }

  /**
   * Observation-log delta since a layer `syncVersion` cursor.
   *
   * Returns every observation in this scope whose
   * `source.details.syncVersion` is strictly greater than `since`,
   * including tombstones (`kind='delete'`), ordered by the total
   * order `(syncVersion, tx_time, id)`. One write batch stamps one
   * syncVersion on every row it writes, so a page can end in the
   * middle of a version. `after` resumes inside that version: pass
   * the last row's `observationId` with `since` set to that row's
   * syncVersion, and the scan continues strictly after that row.
   * The cursor predicate and ORDER BY use the same tuple, so pages
   * neither overlap nor skip. See docs/sync-protocol.md.
   *
   * Row scope and geo limit are decided per entity, the same way
   * listFeatures decides them:
   * - own rows: the entity's `create` observation must be the
   *   caller's. Every later observation of that entity is returned,
   *   whoever wrote it, so a supervisor's edit or delete reaches the
   *   field worker who created the row.
   * - geo limit: a non-delete observation inside the clip (or with
   *   no geometry, as on reads) is returned as is. A delete, or an
   *   observation outside the clip, is returned as a delete with no
   *   payload only when an earlier observation of the entity was
   *   visible, so a feature moved out of the share's area leaves the
   *   device. Entities never visible are never returned, tombstones
   *   included.
   *
   * Each row carries the entity's creation author and time, so a
   * client can rebuild the same `_created_*` / `_edited_*` /
   * `_observation_id` properties a full read inlines.
   *
   * Observations written before syncVersion stamping (pre-delta
   * rollout) have no stamp and never appear here; clients that
   * still hold `since=0` after upgrading should fall back to a
   * full GeoJSON pull once, then track the integer cursor.
   */
  async listDeltaSince(args: {
    itemId: string;
    layerId: string;
    since: number;
    /** Observation id of the last row already applied. Must belong
     *  to this layer and carry syncVersion `since`. */
    after?: string;
    limit?: number;
    geoLimit?: GeoJsonGeometry;
    /**
     * WGS84 [w, s, e, n] area the client caches. Applied like the geo
     * limit (both when both are set): a row outside it is sent only as
     * a delete for a feature the client held inside it.
     */
    bbox?: [number, number, number, number];
    ownRowsOnly?: { userId: string };
    isTable?: boolean;
    /**
     * A table under an area-limited share: only rows whose `attrs->>column`
     * is one of `parentIds` (the parent features inside the area). Applied
     * like the geo limit: a row that points elsewhere, or a delete, is sent
     * only as a delete for a row the client held under an earlier version
     * that did point inside.
     */
    parentFkAnyFilter?: { column: string; parentIds: string[] };
  }): Promise<DeltaChange[]> {
    const scope = this.scope(args.itemId, args.layerId);
    // 10001, not 10000: listDelta probes one row past the client's page
    // (clients ask for 10000) to set `truncated`. Capping at 10000 hid
    // that probe row, so a delta over 10000 rows never reported more.
    const limit = Math.min(Math.max(args.limit ?? 1000, 1), 10001);
    validateGeoJson(args.geoLimit);

    const sv = Prisma.sql`COALESCE((o.source->'details'->>'syncVersion')::bigint, 0)`;
    const filters: Prisma.Sql[] = [Prisma.sql`o.scope = ${scope}`];
    if (args.after !== undefined) {
      const anchor = await this.prisma.$queryRaw<Array<{ sync_version: number | bigint }>>`
        SELECT COALESCE((source->'details'->>'syncVersion')::bigint, 0) AS sync_version
        FROM observation
        WHERE scope = ${scope} AND id = ${args.after}::uuid
        LIMIT 1
      `;
      if (anchor.length === 0 || Number(anchor[0]!.sync_version) !== args.since) {
        throw new BadRequestException(
          'after must be the observationId of a change at syncVersion since on this layer. Restart the delta from your stored syncVersion.',
        );
      }
      // tx_time is read in SQL, not round-tripped through a JS Date,
      // so microsecond timestamps from COPY imports compare exactly.
      filters.push(Prisma.sql`(${sv}, o.tx_time, o.id) > (
        ${args.since}::bigint,
        (SELECT a.tx_time FROM observation a
          WHERE a.scope = ${scope} AND a.id = ${args.after}::uuid LIMIT 1),
        ${args.after}::uuid
      )`);
    } else {
      filters.push(Prisma.sql`${sv} > ${args.since}`);
    }
    // Tombstones written by a replace import (see commitCopiedLayer).
    // Nothing earlier of the entity survives, so the own-rows and
    // geo-limit checks below cannot see that the caller held it. They
    // go to every caller as bare deletes; that reveals only an id.
    const replacedTombstone = Prisma.sql`(o.kind = 'delete' AND (o.source->'details'->>'replaced') = 'true')`;
    if (args.ownRowsOnly !== undefined) {
      filters.push(
        Prisma.sql`(cr.author_sub = ${args.ownRowsOnly.userId} OR ${replacedTombstone})`,
      );
    }
    let insideSql: Prisma.Sql = Prisma.sql`true`;
    if (args.isTable !== true && args.geoLimit !== undefined && isClosedGeoLimit(args.geoLimit)) {
      // A closed clip matches nothing, tombstones included.
      filters.push(Prisma.sql`false`);
    } else if (args.isTable !== true && (args.geoLimit !== undefined || args.bbox !== undefined)) {
      const clips: Prisma.Sql[] = [];
      if (args.geoLimit !== undefined) {
        clips.push(
          Prisma.sql`ST_SetSRID(ST_GeomFromGeoJSON(${JSON.stringify(args.geoLimit)}::text), 4326)`,
        );
      }
      if (args.bbox !== undefined) {
        const [w, s, e, n] = args.bbox;
        clips.push(
          Prisma.sql`ST_MakeEnvelope(${w}::float8, ${s}::float8, ${e}::float8, ${n}::float8, 4326)`,
        );
      }
      const inClips = (geom: Prisma.Sql) =>
        Prisma.join(
          clips.map((c) => Prisma.sql`ST_Intersects(${geom}, ${c})`),
          ' AND ',
        );
      // A row is visible when it is not a delete and its geometry is
      // null (unlocated, same rule as reads) or inside the clip. A
      // delete, or a row outside the clip, is sent only when an
      // earlier non-delete observation of the entity was visible:
      // the caller then holds the feature and must drop it. Anything
      // else (a feature created and deleted outside the clip) is
      // never sent, so neither its id nor its creator leaks.
      insideSql = Prisma.sql`(o.kind <> 'delete' AND (o.geom IS NULL OR (${inClips(Prisma.sql`o.geom`)})))`;
      filters.push(Prisma.sql`(${insideSql} OR ${replacedTombstone} OR EXISTS (
        SELECT 1 FROM observation p
        WHERE p.scope = o.scope
          AND p.entity = o.entity
          AND p.kind <> 'delete'
          AND (p.tx_time, p.id) < (o.tx_time, o.id)
          AND (p.geom IS NULL OR (${inClips(Prisma.sql`p.geom`)}))
      ))`);
    }

    if (args.parentFkAnyFilter !== undefined) {
      const col = sanitizeJsonbKey(args.parentFkAnyFilter.column);
      const ids = args.parentFkAnyFilter.parentIds;
      if (ids.length === 0) {
        // No parent in the area: nothing is visible, tombstones included.
        filters.push(Prisma.sql`false`);
      } else {
        const inAreaO = Prisma.sql`o.attrs->>${col} = ANY(${ids}::text[])`;
        const inAreaP = Prisma.sql`p.attrs->>${col} = ANY(${ids}::text[])`;
        insideSql = Prisma.sql`(o.kind <> 'delete' AND ${inAreaO})`;
        filters.push(Prisma.sql`(${insideSql} OR ${replacedTombstone} OR EXISTS (
          SELECT 1 FROM observation p
          WHERE p.scope = o.scope
            AND p.entity = o.entity
            AND p.kind <> 'delete'
            AND (p.tx_time, p.id) < (o.tx_time, o.id)
            AND ${inAreaP}
        ))`);
      }
    }

    const where = Prisma.join(filters, ' AND ');
    // Always a LEFT join: a replace tombstone has no create row left.
    const createJoin = Prisma.sql`LEFT JOIN LATERAL`;
    const rows = await this.prisma.$queryRaw<
      Array<{
        id: string;
        entity: string;
        kind: string;
        tx_time: Date;
        attrs: Record<string, unknown> | null;
        geom_json: string | null;
        author_sub: string;
        sync_version: number | bigint | null;
        inside: boolean;
        created_by: string | null;
        created_at: Date | null;
      }>
    >(Prisma.sql`
      SELECT
        o.id::text AS id,
        o.entity::text AS entity,
        o.kind,
        o.tx_time,
        o.attrs,
        CASE WHEN o.geom IS NULL THEN NULL
             ELSE ST_AsGeoJSON(o.geom)::text END AS geom_json,
        o.author_sub,
        ${sv} AS sync_version,
        ${insideSql} AS inside,
        cr.author_sub AS created_by,
        cr.tx_time AS created_at
      FROM observation o
      ${createJoin} (
        SELECT c.author_sub, c.tx_time
        FROM observation c
        WHERE c.scope = o.scope AND c.entity = o.entity AND c.kind = 'create'
          -- The create this observation belongs to: the latest one at
          -- or before it. A re-created id (deleted, then created again
          -- by someone else) belongs to its new creator from then on.
          AND (c.tx_time, c.id) <= (o.tx_time, o.id)
        ORDER BY c.tx_time DESC, c.id DESC
        LIMIT 1
      ) cr ON true
      WHERE ${where}
      ORDER BY ${sv} ASC, o.tx_time ASC, o.id ASC
      LIMIT ${limit}
    `);

    return rows.map((r) => {
      const outside = r.inside === false;
      let geometry: GeoJsonGeometry | null = null;
      if (r.geom_json && !outside) {
        try {
          geometry = JSON.parse(r.geom_json) as GeoJsonGeometry;
        } catch {
          geometry = null;
        }
      }
      return {
        observationId: r.id,
        entity: r.entity,
        kind: outside ? 'delete' : (r.kind as DeltaChange['kind']),
        syncVersion: Number(r.sync_version ?? 0),
        txTime: r.tx_time.toISOString(),
        authorSub: r.author_sub,
        createdBy: r.created_by,
        createdAt: r.created_at ? r.created_at.toISOString() : null,
        geometry,
        properties: outside ? null : (r.attrs ?? null),
      };
    });
  }

  /**
   * Read the features in a data_layer sublayer at `asOf` (default
   * `now`). The output preserves v3's wire shape so existing
   * controllers, the layer detail page, and the map renderer keep
   * working without changes.
   *
   * Single SQL query that joins the latest-observation-per-entity
   * (DISTINCT ON) against the creation row for the same entity, so
   * the editor-tracking metadata lands without a second round-trip.
   * All v3-era filters (bbox, geoLimit, boundaryClip, ownRowsOnly,
   * parentFkFilter, isTable) are pushed into the WHERE clause.
   *
   * Tombstones (`kind = 'delete'`) are filtered out: deleted
   * entities never appear in the result.
   *
   * Underscore-prefixed properties match the v3 wire shape:
   * `_global_id`, `_created_by`, `_created_at`, `_edited_by`,
   * `_edited_at`.
   */
  async listFeatures(
    args: ListFeaturesArgs,
  ): Promise<{ type: 'FeatureCollection'; features: DataLayerFeature[] }> {
    const scope = this.scope(args.itemId, args.layerId);
    const asOf = args.asOf ?? new Date();
    const limit = args.limit ?? 100000;

    const { candidateFilters, currentFilters, contentFilters } =
      this.buildReadFilters(args);

    // Prisma.join() rejects an empty array, so collapse to Prisma.empty
    // when no extra filter fragments were collected. Each fragment
    // already begins with `AND` so concatenation is just space-joining.
    const candidateExtras =
      candidateFilters.length > 0
        ? Prisma.join(candidateFilters, ' ')
        : Prisma.empty;
    const currentExtras =
      currentFilters.length > 0
        ? Prisma.join(currentFilters, ' ')
        : Prisma.empty;

    // Per EXPLAIN ANALYZE on a 1.4M-row scope (2026-05-21): the
    // outer LIMIT alone wasn't enough. With the `entity IN
    // candidate_entities` semi-join, Postgres hash-aggregated
    // all 1.4M scope-entities into a driver set and nested-loop
    // bbox-checked every one, blowing past the 30s timeout for
    // even a county-sized bbox.
    //
    // Two-shape strategy:
    //
    //  - When there are NO candidate filters (ownRowsOnly /
    //    entity= unset, the common /items?bbox= path), the
    //    semi-join against candidate_entities is doing nothing
    //    useful -- every entity in scope has a `create`
    //    observation by construction (an entity exists iff it
    //    was created). Drop the candidate_entities CTE and the
    //    IN check.
    //
    //  - When candidate filters ARE present (ownRowsOnly,
    //    entity=), they semantically must be applied to the
    //    `create` row, not the current state (someone else can
    //    edit an entity I created, leaving its current author
    //    different from its creator). Keep candidate_entities
    //    and the IN; the entity sets here are small (a single
    //    user's items, or a single entity), so the slow path is
    //    fine.
    //
    // ALSO always limit `currents` -- it's referenced twice
    // (by creates + the outer SELECT) so Postgres materializes
    // the full DISTINCT ON otherwise.
    const usesCandidateCte = candidateFilters.length > 0;
    // Inner LIMIT must be >= the outer LIMIT to satisfy the user's
    // request, plus a small buffer so the kind='delete' filter in the
    // outer SELECT doesn't leave us short. The previous floor of 100
    // tanked the QGIS OAPIF schema probe: QGIS opens a layer by
    // hitting `/items?limit=1`, the engine then dragged in 100
    // current-state polygons (avg 114 KB of ST_AsGeoJSON each on the
    // WV Parcels layer = 11 MB shipped from Postgres for a 2 KB
    // response), and the trip took ~9s. A small additive buffer
    // (10 extra rows) absorbs typical tombstone churn without
    // ballooning small probes.
    const innerLimit = limit + 10;

    let rows: FeatureRow[];
    if (contentFilters.length === 0) {
      // No content predicates: the DISTINCT ON collapse over the
      // scope IS the correct read (the canonical unfiltered shape).
      //
      // Tombstones are dropped BELOW the limit. The limit used to sit
      // on the collapse and the `kind <> 'delete'` filter only in the
      // outer SELECT, so more than 10 deleted entities early in uuid
      // order made a limited read come back short or empty (after a
      // replace import, `limit=1` returned nothing). The collapse
      // still streams in entity order, so the limit still stops the
      // scan early. For the same reason the candidate set is not
      // limited either: its first rows may all be deleted entities.
      const candidateCte = usesCandidateCte
        ? Prisma.sql`
        candidate_entities AS (
          SELECT entity
          FROM observation
          WHERE scope = ${scope}
            AND kind = 'create'
            ${candidateExtras}
        ),`
        : Prisma.empty;
      const currentsCandidateFilter = usesCandidateCte
        ? Prisma.sql`AND entity IN (SELECT entity FROM candidate_entities)`
        : Prisma.empty;
      rows = await this.prisma.$queryRaw<FeatureRow[]>`
      WITH ${candidateCte}
      currents AS (
        SELECT
          latest.observation_id,
          latest.entity,
          latest.attrs,
          ST_AsGeoJSON(latest.geom)::jsonb AS geom_geojson,
          latest.kind,
          latest.edited_by,
          latest.edited_at
        FROM (
          SELECT DISTINCT ON (entity)
            id AS observation_id,
            entity,
            attrs,
            geom,
            kind,
            author_sub AS edited_by,
            tx_time AS edited_at
          FROM observation
          WHERE scope = ${scope}
            AND valid_from <= ${asOf}
            ${currentsCandidateFilter}
            ${currentExtras}
          ORDER BY entity, valid_from DESC, tx_time DESC, id DESC
        ) latest
        WHERE latest.kind <> 'delete'
        ORDER BY latest.entity
        LIMIT ${innerLimit}
      ),
      creates AS (
        -- One create per entity. A resurrected entity (a create
        -- replayed after a delete) has two, and joining both listed it
        -- twice; the latest one at or before asOf is its birth.
        SELECT DISTINCT ON (entity)
               entity,
               author_sub AS created_by,
               tx_time    AS created_at
        FROM observation
        WHERE scope = ${scope}
          AND kind = 'create'
          AND valid_from <= ${asOf}
          AND entity IN (SELECT entity FROM currents)
        ORDER BY entity, valid_from DESC, tx_time DESC, id DESC
      )
      SELECT
        c.entity,
        c.observation_id,
        c.attrs,
        c.geom_geojson,
        c.edited_by,
        c.edited_at,
        COALESCE(cr.created_by, c.edited_by) AS created_by,
        COALESCE(cr.created_at, c.edited_at) AS created_at
      FROM currents c
      -- LEFT JOIN: an entity whose create row is missing still reads,
      -- as it does on tiles, aggregates and search; the head row
      -- stands in for the creation stamp.
      LEFT JOIN creates cr ON cr.entity = c.entity
      WHERE c.kind <> 'delete'
      ORDER BY c.entity
      LIMIT ${limit}
    `;
    } else {
      // Content predicates present (bbox / geoLimit / boundaryClip /
      // parentFk / timeFilter): candidate-then-collapse-then-filter.
      //
      // Applying these predicates to raw observation rows before the
      // DISTINCT ON (the pre-fix shape) resurrected ghosts: an OLD
      // version inside the bbox out-ranked nothing (the true latest
      // was excluded by the very filter) and became "current" for an
      // entity that was deleted or edited away.
      //
      //   Stage 1 (content_candidates): entities with ANY observation
      //     matching the pushdown predicates. Keeps the GIST / GIN
      //     index pushdown for discovery; over-matching is fine
      //     because stage 3 re-checks.
      //   Stage 2 (currents LATERAL): each candidate collapsed to its
      //     true latest observation over its FULL history (same
      //     ordering keys as the canonical DISTINCT ON above:
      //     valid_from DESC, tx_time DESC within scope + asOf).
      //     LATERAL ... LIMIT 1 rather than DISTINCT ON so each
      //     candidate costs one descent of the (scope, entity,
      //     valid_from DESC) index instead of sorting full histories.
      //   Stage 3: tombstone + content predicates applied to the
      //     latest row only, INSIDE currents, so the innerLimit below
      //     it counts live matching features: a limit above the
      //     filter would re-introduce the drop-live-rows bug.
      //
      // The candidate subquery is ordered so the innerLimit prefix is
      // deterministic in entity order (OGC offset paging slices the
      // result; an arbitrary subset would shuffle pages).
      //
      // No tx_time floor is added anywhere: these queries never
      // constrained partitions before, so stage 2 seeing full history
      // is not a pruning regression.
      const contentExtras = Prisma.join(contentFilters, ' ');
      const candidateCte = usesCandidateCte
        ? Prisma.sql`
        candidate_entities AS (
          SELECT entity
          FROM observation
          WHERE scope = ${scope}
            AND kind = 'create'
            ${candidateExtras}
        ),`
        : Prisma.empty;
      const contentCandidateFilter = usesCandidateCte
        ? Prisma.sql`AND entity IN (SELECT entity FROM candidate_entities)`
        : Prisma.empty;
      rows = await this.prisma.$queryRaw<FeatureRow[]>`
      WITH ${candidateCte}
      content_candidates AS (
        SELECT DISTINCT entity
        FROM observation
        WHERE scope = ${scope}
          AND valid_from <= ${asOf}
          ${contentCandidateFilter}
          ${currentExtras}
          ${contentExtras}
      ),
      currents AS (
        SELECT
          l.observation_id,
          l.entity,
          l.attrs,
          l.geom_geojson,
          l.kind,
          l.edited_by,
          l.edited_at
        FROM (SELECT entity AS cand_entity FROM content_candidates ORDER BY entity) cand
        CROSS JOIN LATERAL (
          SELECT
            id AS observation_id,
            entity,
            attrs,
            geom,
            ST_AsGeoJSON(geom)::jsonb AS geom_geojson,
            kind,
            author_sub AS edited_by,
            tx_time AS edited_at
          FROM observation
          WHERE scope = ${scope}
            AND entity = cand.cand_entity
            AND valid_from <= ${asOf}
          ORDER BY valid_from DESC, tx_time DESC, id DESC
          LIMIT 1
        ) l
        WHERE l.kind <> 'delete'
          ${contentExtras}
        ORDER BY l.entity
        LIMIT ${innerLimit}
      ),
      creates AS (
        -- One create per entity. A resurrected entity (a create
        -- replayed after a delete) has two, and joining both listed it
        -- twice; the latest one at or before asOf is its birth.
        SELECT DISTINCT ON (entity)
               entity,
               author_sub AS created_by,
               tx_time    AS created_at
        FROM observation
        WHERE scope = ${scope}
          AND kind = 'create'
          AND valid_from <= ${asOf}
          AND entity IN (SELECT entity FROM currents)
        ORDER BY entity, valid_from DESC, tx_time DESC, id DESC
      )
      SELECT
        c.entity,
        c.observation_id,
        c.attrs,
        c.geom_geojson,
        c.edited_by,
        c.edited_at,
        COALESCE(cr.created_by, c.edited_by) AS created_by,
        COALESCE(cr.created_at, c.edited_at) AS created_at
      FROM currents c
      -- LEFT JOIN: an entity whose create row is missing still reads,
      -- as it does on tiles, aggregates and search; the head row
      -- stands in for the creation stamp.
      LEFT JOIN creates cr ON cr.entity = c.entity
      WHERE c.kind <> 'delete'
      ORDER BY c.entity
      LIMIT ${limit}
    `;
    }

    const features: DataLayerFeature[] = rows.map(rowToFeature);
    return { type: 'FeatureCollection', features };
  }

  /**
   * Translate the caller-facing read filters into SQL fragments.
   * Split out of `listFeatures` so `iterateFeatures` applies the
   * exact same semantics; any new filter added here reaches both
   * paths automatically.
   *
   * Three buckets, because the observation log is a version history
   * and WHERE placement decides which version a filter sees:
   *
   *   - `candidateFilters` apply to the entity's `create`
   *     observation (ownRowsOnly must match the creator even after
   *     someone else edits the row).
   *   - `currentFilters` are version-INDEPENDENT restrictions
   *     (entity ids never change across observations), safe to
   *     apply to raw log rows before the latest-per-entity
   *     collapse.
   *   - `contentFilters` are predicates on row CONTENT (geometry,
   *     attrs). Applying them before the collapse is the
   *     ghost-feature bug (an old matching version resurrects a
   *     deleted / edited-away feature), so the read paths use them
   *     twice: candidate discovery over any version, then a
   *     re-check against the collapsed latest row.
   */
  private buildReadFilters(
    args: Pick<
      ListFeaturesArgs,
      | 'ownRowsOnly'
      | 'entity'
      | 'entityIds'
      | 'isTable'
      | 'bbox'
      | 'geoLimit'
      | 'boundaryClip'
      | 'parentFkFilter'
      | 'parentFkAnyFilter'
      | 'timeFilter'
    >,
  ): {
    candidateFilters: Prisma.Sql[];
    currentFilters: Prisma.Sql[];
    contentFilters: Prisma.Sql[];
  } {
    // Bound user-supplied geometry size before it reaches PostGIS;
    // throws GeometryTooLargeError (BadRequest at the controller).
    validateGeoJson(args.geoLimit);
    validateGeoJson(args.boundaryClip);

    const candidateFilters: Prisma.Sql[] = [];
    const currentFilters: Prisma.Sql[] = [];
    const contentFilters: Prisma.Sql[] = [];

    if (args.ownRowsOnly !== undefined) {
      candidateFilters.push(
        Prisma.sql`AND author_sub = ${args.ownRowsOnly.userId}
            ${LATEST_CREATE_ONLY}`,
      );
    }

    if (args.entity !== undefined) {
      candidateFilters.push(
        Prisma.sql`AND entity = ${args.entity}::uuid`,
      );
    }

    if (args.entityIds !== undefined && args.entityIds.length > 0) {
      // Same fragment shape as `pageFeatures`: the caller validates
      // these are UUIDs upstream; cast each through ::uuid so a
      // non-uuid string can't reach the planner. Applied to the
      // current-state rows (not the candidate CTE) because entity
      // ids never change across observations, so filtering the
      // currents directly is equivalent and skips the semi-join.
      currentFilters.push(
        Prisma.sql`AND entity = ANY(ARRAY[${Prisma.join(
          args.entityIds.map((id) => Prisma.sql`${id}::uuid`),
        )}])`,
      );
    }

    if (!args.isTable) {
      // All three spatial filters are content predicates: geometry
      // changes across versions, so they must never decide the
      // latest-per-entity collapse.
      if (args.bbox !== undefined) {
        const [w, s, e, n] = args.bbox;
        contentFilters.push(
          Prisma.sql`AND geom && ST_MakeEnvelope(${w}, ${s}, ${e}, ${n}, 4326)`,
        );
      }
      if (args.geoLimit !== undefined) {
        contentFilters.push(
          geoLimitSql(args.geoLimit, 'geom', 'AND '),
        );
      }
      if (args.boundaryClip !== undefined) {
        const json = JSON.stringify(args.boundaryClip);
        contentFilters.push(
          Prisma.sql`AND geom IS NOT NULL AND ST_Intersects(geom, ST_SetSRID(ST_GeomFromGeoJSON(${json}::text), 4326))`,
        );
      }
    }

    if (args.parentFkFilter !== undefined) {
      // Column name is caller-validated against the layer schema in
      // the v3 controller, and reaches SQL as a bound parameter of
      // the `->>` operator like every other attribute name here.
      const col = sanitizeJsonbKey(args.parentFkFilter.column);
      contentFilters.push(
        Prisma.sql`AND attrs->>${col} = ${args.parentFkFilter.parentId}`,
      );
    }

    if (args.parentFkAnyFilter !== undefined) {
      const col = sanitizeJsonbKey(args.parentFkAnyFilter.column);
      const ids = args.parentFkAnyFilter.parentIds;
      // An empty list matches nothing, rather than reaching ANY(ARRAY[])
      // (which Prisma.join refuses) or being dropped (which would match
      // everything).
      contentFilters.push(
        ids.length === 0
          ? Prisma.sql`AND FALSE`
          : Prisma.sql`AND attrs->>${col} = ANY(${ids}::text[])`,
      );
    }

    if (args.timeFilter !== undefined) {
      // The column is validated against the layer schema upstream and
      // reaches SQL as a bound parameter, as in parentFkFilter.
      //
      // Only values that start like a date AND parse as a timestamp
      // are cast; anything else is NULL and fails the comparison. The
      // date-shape check alone let `0000-00-00`, `2024-02-30` or
      // `2024-05-01 approx` reach the cast and fail the whole read
      // with a 500. The shape check stays so words Postgres accepts
      // as timestamps ('today', 'epoch') do not count as dates.
      const col = sanitizeJsonbKey(args.timeFilter.column);
      const dateRe = '^[0-9]{4}-[0-9]{2}-[0-9]{2}';
      const value = Prisma.sql`(CASE WHEN attrs->>${col} ~ ${dateRe}
          AND pg_input_is_valid(attrs->>${col}, 'timestamptz')
        THEN (attrs->>${col})::timestamptz END)`;
      if (args.timeFilter.from !== undefined) {
        contentFilters.push(
          Prisma.sql`AND ${value} >= ${args.timeFilter.from}::timestamptz`,
        );
      }
      if (args.timeFilter.to !== undefined) {
        contentFilters.push(
          Prisma.sql`AND ${value} <= ${args.timeFilter.to}::timestamptz`,
        );
      }
    }

    return { candidateFilters, currentFilters, contentFilters };
  }

  /**
   * Stream the current-state features of a sublayer in stable,
   * bounded pages. This is the read surface for whole-layer exports
   * (GeoParquet today): `listFeatures` buffers and silently caps at
   * its `limit` (default 100k), which is exactly wrong for an export
   * that must contain every row.
   *
   * Mechanics: keyset pagination on `entity`, the stable unique key
   * of the current-state read (`DISTINCT ON (entity)` yields exactly
   * one row per entity, and the query orders by entity). Each page
   * selects the first `pageSize` entities strictly greater than the
   * previous page's last entity, so consecutive pages partition the
   * entity keyspace into contiguous, non-overlapping ranges:
   *
   *   - no duplicates: the cursor advances strictly (`entity >
   *     cursor`), so an entity emitted once can never match again;
   *   - no drops: pages take the *smallest* remaining entities in
   *     order, so every entity that matches the filters falls into
   *     exactly one page; iteration only stops when a page comes
   *     back shorter than `pageSize`, i.e. no matching entities
   *     remain above the cursor.
   *
   * No OFFSET is involved anywhere, so concurrent writes cannot
   * shift rows between pages. The as-of instant is pinned once at
   * the first page: entities created, edited, or tombstoned after
   * iteration starts carry `valid_from > asOf` and are invisible to
   * every page, giving the export snapshot semantics. (The one
   * exception is a write back-dated to `valid_from <= asOf` landing
   * mid-export; it can change a not-yet-visited row's content, but
   * never duplicates or drops an entity.)
   *
   * Tombstones are handled inside the loop rather than in SQL:
   * deleted entities still occupy page slots (the cursor must
   * advance past them or a page of 100% tombstones would loop
   * forever) but are filtered from the yielded batch. This is also
   * why the method cannot ride on `listFeatures`: its outer
   * `kind <> 'delete'` filter runs after an inner `LIMIT limit+10`,
   * so a tombstone-heavy stretch would silently shorten a page and
   * a short page is this method's end-of-data signal.
   *
   * ownRowsOnly keeps the candidate-CTE shape from `listFeatures`
   * (the creator filter must look at the `create` observation, not
   * current state) but skips its LIMIT push-down: a per-user create
   * set is small, and an unbounded candidate CTE keeps the cursor
   * logic obviously correct.
   *
   * Content filters (bbox / geoLimit / boundaryClip / parentFk /
   * timeFilter) switch the page to candidate-then-collapse-then-
   * filter, same reasoning as `listFeatures`: pages walk CANDIDATE
   * entities (any version matched), each candidate is collapsed to
   * its true latest observation, and the content predicate is
   * evaluated against that latest row as a SQL boolean
   * (`content_match`) rather than a WHERE clause. Emitting every
   * candidate row keeps the cursor arithmetic sound: an entity whose
   * latest no longer matches still occupies a page slot (the cursor
   * must advance past it, and a short page must still mean
   * end-of-data), it is just filtered from the yielded batch exactly
   * like a tombstone.
   */
  async *iterateFeatures(
    args: IterateFeaturesArgs,
  ): AsyncGenerator<DataLayerFeature[], void, undefined> {
    // Pinned once here rather than per page: `readFeaturePage`
    // defaults `asOf` to now when it is not given, so letting each
    // page default independently would walk a moving snapshot. That
    // does not duplicate (the cursor still advances strictly) but it
    // can DROP: an entity created between two pages whose id sorts
    // below the cursor falls into a range already passed.
    const asOf = args.asOf ?? new Date();
    let after: string | null = args.startAfter ?? null;
    for (;;) {
      const page = await this.readFeaturePage({ ...args, asOf, after });
      if (page.features.length > 0) yield page.features;
      if (page.nextCursor === null) return;
      after = page.nextCursor;
    }
  }

  /**
   * One keyset page of the walk above.
   *
   * Exposed separately because a caller that cannot hold a generator
   * open across the read (an HTTP handler serving `?cursor=`) would
   * otherwise need a second pagination implementation, and would have
   * to rediscover the tombstone and short-page subtleties documented
   * on `iterateFeatures`. `iterateFeatures` is implemented in terms of
   * this method precisely so the two cannot drift.
   *
   * `nextCursor` is null ONLY at true end of data, and is deliberately
   * NOT derived from `features.length`. A page can come back with zero
   * live features and still have data behind it: a run of tombstones,
   * or (on the filtered shape) candidates whose latest version no
   * longer matches. A caller that stopped on an empty batch would
   * truncate the read silently, which is the exact failure this whole
   * path exists to avoid.
   *
   * `asOf` is echoed back because snapshot semantics belong to the
   * walk, not to one page: an HTTP caller must send the same instant
   * with the cursor on every subsequent request or it inherits the
   * drop described on `iterateFeatures`.
   */
  async readFeaturePage(args: ReadFeaturePageArgs): Promise<FeaturePage> {
    const scope = this.scope(args.itemId, args.layerId);
    const asOf = args.asOf ?? new Date();
    const cursor: string | null = args.after ?? null;
    const geomSelect: Prisma.Sql =
      args.omitGeometry === true
        ? Prisma.sql`NULL::jsonb`
        : Prisma.sql`ST_AsGeoJSON(geom)::jsonb`;
    const pageSize = Math.min(
      Math.max(Math.floor(args.pageSize ?? 10_000), 1),
      50_000,
    );

    const { candidateFilters, currentFilters, contentFilters } =
      this.buildReadFilters(args);
    const candidateExtras =
      candidateFilters.length > 0
        ? Prisma.join(candidateFilters, ' ')
        : Prisma.empty;
    const currentExtras =
      currentFilters.length > 0
        ? Prisma.join(currentFilters, ' ')
        : Prisma.empty;
    const usesCandidateCte = candidateFilters.length > 0;
    const candidateCte = usesCandidateCte
      ? Prisma.sql`
        candidate_entities AS (
          SELECT entity
          FROM observation
          WHERE scope = ${scope}
            AND kind = 'create'
            ${candidateExtras}
        ),`
      : Prisma.empty;
    const currentsCandidateFilter = usesCandidateCte
      ? Prisma.sql`AND entity IN (SELECT entity FROM candidate_entities)`
      : Prisma.empty;
    const usesContent = contentFilters.length > 0;
    const contentExtras = usesContent
      ? Prisma.join(contentFilters, ' ')
      : Prisma.empty;

    // `content_match` only exists on the filtered shape; absent
    // means "no content predicate", which matches everything.
    type IterRow = FeatureRow & {
      kind: string;
      content_match?: boolean | null;
    };

    // ::uuid cast so the comparison uses uuid btree ordering, the
    // same ordering ORDER BY entity produces; a text comparison
    // would disagree with it and corrupt the pagination.
    const cursorFilter: Prisma.Sql =
      cursor === null
        ? Prisma.empty
        : Prisma.sql`AND entity > ${cursor}::uuid`;
    const rows: IterRow[] = usesContent
        ? await this.prisma.$queryRaw<IterRow[]>`
        WITH ${candidateCte}
        content_candidates AS (
          SELECT DISTINCT entity
          FROM observation
          WHERE scope = ${scope}
            AND valid_from <= ${asOf}
            ${cursorFilter}
            ${currentsCandidateFilter}
            ${currentExtras}
            ${contentExtras}
          ORDER BY entity
          LIMIT ${pageSize}
        ),
        currents AS (
          SELECT
            l.observation_id,
            l.entity,
            l.attrs,
            l.geom_geojson,
            l.kind,
            l.edited_by,
            l.edited_at,
            (TRUE ${contentExtras}) AS content_match
          FROM (SELECT entity AS cand_entity FROM content_candidates) cand
          CROSS JOIN LATERAL (
            SELECT
              id AS observation_id,
              entity,
              attrs,
              geom,
              ${geomSelect} AS geom_geojson,
              kind,
              author_sub AS edited_by,
              tx_time AS edited_at
            FROM observation
            WHERE scope = ${scope}
              AND entity = cand.cand_entity
              AND valid_from <= ${asOf}
            ORDER BY valid_from DESC, tx_time DESC, id DESC
            LIMIT 1
          ) l
        ),
        creates AS (
          -- One create per entity. A resurrected entity (a create
          -- replayed after a delete) has two, and joining both listed it
          -- twice; the latest one at or before asOf is its birth.
          SELECT DISTINCT ON (entity)
                 entity,
                 author_sub AS created_by,
                 tx_time    AS created_at
          FROM observation
          WHERE scope = ${scope}
            AND kind = 'create'
            AND valid_from <= ${asOf}
            AND entity IN (SELECT entity FROM currents)
          ORDER BY entity, valid_from DESC, tx_time DESC, id DESC
        )
        SELECT
          c.entity,
          c.observation_id,
          c.attrs,
          c.geom_geojson,
          c.kind,
          c.content_match,
          c.edited_by,
          c.edited_at,
          COALESCE(cr.created_by, c.edited_by) AS created_by,
          COALESCE(cr.created_at, c.edited_at) AS created_at
        FROM currents c
        -- LEFT JOIN: an entity whose create row is missing still reads,
        -- as it does on tiles, aggregates and search; the head row
        -- stands in for the creation stamp.
        LEFT JOIN creates cr ON cr.entity = c.entity
        ORDER BY c.entity
      `
        : await this.prisma.$queryRaw<IterRow[]>`
        WITH ${candidateCte}
        currents AS (
          SELECT DISTINCT ON (entity)
            id AS observation_id,
            entity,
            attrs,
            ${geomSelect} AS geom_geojson,
            kind,
            author_sub AS edited_by,
            tx_time AS edited_at
          FROM observation
          WHERE scope = ${scope}
            AND valid_from <= ${asOf}
            ${cursorFilter}
            ${currentsCandidateFilter}
            ${currentExtras}
          ORDER BY entity, valid_from DESC, tx_time DESC, id DESC
          LIMIT ${pageSize}
        ),
        creates AS (
          -- One create per entity. A resurrected entity (a create
          -- replayed after a delete) has two, and joining both listed it
          -- twice; the latest one at or before asOf is its birth.
          SELECT DISTINCT ON (entity)
                 entity,
                 author_sub AS created_by,
                 tx_time    AS created_at
          FROM observation
          WHERE scope = ${scope}
            AND kind = 'create'
            AND valid_from <= ${asOf}
            AND entity IN (SELECT entity FROM currents)
          ORDER BY entity, valid_from DESC, tx_time DESC, id DESC
        )
        SELECT
          c.entity,
          c.observation_id,
          c.attrs,
          c.geom_geojson,
          c.kind,
          c.edited_by,
          c.edited_at,
          COALESCE(cr.created_by, c.edited_by) AS created_by,
          COALESCE(cr.created_at, c.edited_at) AS created_at
        FROM currents c
        -- LEFT JOIN: an entity whose create row is missing still reads,
        -- as it does on tiles, aggregates and search; the head row
        -- stands in for the creation stamp.
        LEFT JOIN creates cr ON cr.entity = c.entity
        ORDER BY c.entity
      `;
    if (rows.length === 0) return { features: [], nextCursor: null, asOf };
    const live = rows
      .filter(
        (r) =>
          r.kind !== 'delete' &&
          // SQL booleans: TRUE matches, FALSE and NULL (e.g. a
          // bbox test against a NULL latest geometry) do not.
          (r.content_match === undefined || r.content_match === true),
      )
      .map(rowToFeature);
    return {
      features: live,
      // A short page means no matching entities remain above the
      // cursor. Otherwise advance past every SCANNED entity,
      // tombstones (and, on the filtered shape, latest-no-longer-
      // matches candidates) included; rows are entity-ordered so the
      // last one is the page maximum. Advancing by the last LIVE row
      // instead would re-scan any trailing tombstones forever.
      nextCursor:
        rows.length < pageSize ? null : rows[rows.length - 1]!.entity,
      asOf,
    };
  }

  /**
   * Paged attribute-table read: returns current-state features
   * (attrs only, no geometry) for a layer with optional bbox
   * filter, free-text search, sort, and a hard cap with truncation
   * indicator. The attribute-table card on the map page calls this
   * to populate its rows.
   *
   * Why a separate path instead of reusing listFeatures:
   *
   *   The map attribute table never needs geometry (the map
   *   itself already has it via MVT or otherwise). Sending the
   *   geometry over the wire on a 5000-row response inflates the
   *   payload by 10-100x for polygon-heavy layers. It also skips
   *   the `creates` join (no `_created_*` columns in the table
   *   card), so the read stays a single collapse pass.
   *
   *   The collapse itself is NOT optional though: bbox / search
   *   predicates and the tombstone filter must only ever see the
   *   latest observation per entity. The pre-fix shape filtered
   *   raw log rows first, which resurrected deleted or
   *   edited-away features whose OLD versions still matched
   *   (ghost rows in the attribute table).
   *
   *   The LIMIT N+1 trick at the end lets us tell the caller
   *   whether the result set was capped without an extra COUNT
   *   query. If `limit + 1` rows came back we know there's more
   *   and trim the response to exactly `limit`. If fewer, we got
   *   everything.
   *
   * Search (`q`): server-side ILIKE across every JSONB attribute
   * value cast to text, evaluated over any version for candidate
   * discovery and re-checked on the latest row. Honest about cost:
   * there is no index behind this predicate (see the searchFeatures
   * note), so a fully-unbounded (no bbox) big-layer query scans the
   * scope. With a bbox filter (the default UX path) the candidate
   * scan is bounded by the GIST hit-set and runs sub-second.
   *
   * Sort: any attribute name or one of the synthetic columns
   * (_global_id, _created_at, _edited_at). Same honest-about-cost
   * note as search: bbox-bounded sort is fast; unbounded sort by
   * a non-indexed attr on a 1.4M-row layer is not. The UI's
   * default "extent only" toggle keeps users on the fast path.
   */
  async pageFeatures(args: {
    itemId: string;
    layerId: string;
    bbox?: [number, number, number, number];
    q?: string;
    sort?: string;
    dir?: 'asc' | 'desc';
    limit: number;
    entityIds?: string[];
    geoLimit?: GeoJsonGeometry;
    boundaryClip?: GeoJsonGeometry;
    isTable?: boolean;
    /**
     * Attribute predicate, the same `MapLayerFilter` shape the map
     * layer and the aggregate endpoint use.
     *
     * The table went without one for a long time and it read as a
     * different bug every time it surfaced: an author filters a layer
     * to "active wells only", the map draws active wells, and the
     * table beside it lists all of them with no indication why the
     * counts disagree. The table's own "Use selection as filter"
     * button was the sharpest version, since it wrote a filter the
     * table then ignored.
     */
    where?: AttrFilterGroup & { and?: AttrFilterGroup };
    /** Share row-scope (#40). See the collapseFilters push below for
     *  why this is entity-level rather than a content predicate. */
    ownRowsOnly?: { userId: string };
    /**
     * Rows of a table whose `attrs->>{column}` is any of `parentIds`: the
     * parents an area-limited reader may see. Same contract as on the
     * list reads.
     */
    parentFkAnyFilter?: { column: string; parentIds: string[] };
    /**
     * Bitemporal read instant (#87). The attribute table sent `at=`
     * from the day the time slider shipped and this method silently
     * dropped it, so a scrubbed dashboard's table listed current
     * truth beside a map drawing the past. Defaults to now, which
     * also aligns this read with every other collapse in this file:
     * they all bound `valid_from`, this one never did.
     */
    asOf?: Date;
    /**
     * Relate (#25): narrow to rows whose `myField` appears among the
     * parent layer's in-scope rows, exactly as the aggregate and the
     * tile do. The caller must have authorized the parent read; see
     * FeaturesController.resolveVia.
     */
    via?: AggregateVia;
    /**
     * Geometry to attach to each returned row. Absent keeps the
     * attribute-table contract (no geometry at all). `centroid` is a
     * point guaranteed to lie on the feature (ST_PointOnSurface, the
     * same one the search bar flies to), `bbox` the feature's envelope,
     * `full` the geometry itself. Read in one lookup after the LIMIT,
     * for the kept rows only, so asking for it costs a page-sized
     * index probe and never touches the filtered scan above.
     */
    geometry?: PageGeometryMode;
  }): Promise<{
    features: Array<{
      id: string;
      properties: Record<string, unknown>;
      geometry?: unknown;
    }>;
    count: number;
    truncated: boolean;
  }> {
    // Bound user-supplied geometry size before it reaches PostGIS.
    validateGeoJson(args.geoLimit);
    validateGeoJson(args.boundaryClip);
    const scope = this.scope(args.itemId, args.layerId);
    const limit = Math.min(Math.max(args.limit | 0, 1), 5000);
    const fetchN = limit + 1;
    const asOf = args.asOf ?? new Date();
    // Set when a relate is present; joins the WITH list below.
    let viaCte: Prisma.Sql | null = null;

    // Split the same way buildReadFilters splits: entity-id
    // restrictions are version-independent and may sit inside the
    // collapse; content predicates (geometry, attrs) must not, or
    // old versions resurrect ghosts.
    const collapseFilters: Prisma.Sql[] = [];
    const contentFilters: Prisma.Sql[] = [];
    if (!args.isTable) {
      if (args.bbox !== undefined) {
        const [w, s, e, n] = args.bbox;
        contentFilters.push(
          Prisma.sql`AND geom && ST_MakeEnvelope(${w}, ${s}, ${e}, ${n}, 4326)`,
        );
      }
      if (args.geoLimit !== undefined) {
        contentFilters.push(
          geoLimitSql(args.geoLimit, 'geom', 'AND '),
        );
      }
      if (args.boundaryClip !== undefined) {
        const json = JSON.stringify(args.boundaryClip);
        contentFilters.push(
          Prisma.sql`AND geom IS NOT NULL AND ST_Intersects(geom, ST_SetSRID(ST_GeomFromGeoJSON(${json}::text), 4326))`,
        );
      }
    }
    if (args.parentFkAnyFilter !== undefined) {
      const col = sanitizeJsonbKey(args.parentFkAnyFilter.column);
      const ids = args.parentFkAnyFilter.parentIds;
      contentFilters.push(
        ids.length === 0
          ? Prisma.sql`AND FALSE`
          : Prisma.sql`AND attrs->>${col} = ANY(${ids}::text[])`,
      );
    }
    if (args.ownRowsOnly !== undefined) {
      // Share row-scope (#40). Goes in collapseFilters, not
      // contentFilters: an entity-id restriction is version
      // INDEPENDENT (entity ids never change across observations), so
      // it is safe inside the collapse and cannot resurrect a ghost.
      //
      // The subquery keys on the entity's `create` observation, which
      // is the same predicate listFeatures applies through its
      // candidate_entities CTE. Filtering `author_sub` on the raw rows
      // instead would mean "any version you authored", which both
      // drops your own feature once another grantee edits it and
      // leaks theirs once you edit it.
      collapseFilters.push(
        Prisma.sql`AND entity IN (
          SELECT entity
          FROM observation
          WHERE scope = ${scope}
            AND kind = 'create'
            AND author_sub = ${args.ownRowsOnly.userId}
            ${LATEST_CREATE_ONLY}
        )`,
      );
    }
    if (args.entityIds !== undefined && args.entityIds.length > 0) {
      // The caller validates these are UUIDs upstream; cast each
      // through ::uuid in the IN clause so a non-uuid string can't
      // reach the planner.
      const ids = args.entityIds.slice(0, 1000);
      collapseFilters.push(
        Prisma.sql`AND entity = ANY(ARRAY[${Prisma.join(
          ids.map((id) => Prisma.sql`${id}::uuid`),
        )}])`,
      );
    }
    if (args.q !== undefined && args.q.trim().length > 0) {
      // Pattern-escape the user input so SQL meta-characters don't
      // turn into wildcards. ILIKE pattern: %escaped%.
      const escaped = args.q
        .replace(/\\/g, '\\\\')
        .replace(/%/g, '\\%')
        .replace(/_/g, '\\_');
      const pattern = `%${escaped}%`;
      // Match attribute VALUES only. ILIKE over `attrs::text` also
      // matched the key names, so typing "status" or "name" returned
      // every row of a layer that merely has such a column.
      contentFilters.push(Prisma.sql`AND ${attrValuesIlike(pattern)}`);
    }
    if (args.where !== undefined && args.where.clauses.length > 0) {
      // A CONTENT filter, never a collapse filter. An attribute
      // predicate is version dependent: pushed inside the DISTINCT ON
      // it would redefine "latest" as "latest row that still matches",
      // so editing a feature out of the filter would resurrect its
      // previous version instead of removing the row. Same reasoning
      // as the bbox and the free-text search directly above.
      // compileAttrFilter already emits its own leading AND, so this
      // pushes the fragment as-is. Wrapping it in another one is
      // `AND AND (...)`, which the pg specs caught on the first run.
      const sql = compileAttrFilter(args.where);
      if (sql) contentFilters.push(sql);
    }
    if (args.via !== undefined) {
      // Identical composition to aggregateFeatures: the parent's own
      // content predicates compile against the alias `p` inside the
      // semi-join CTE, and the predicate this pushes is a content
      // filter for the same reason `where` is one.
      validateGeoJson(args.via.parentGeoLimit);
      const parentFilters: Prisma.Sql[] = [];
      if (args.via.parentBbox !== undefined) {
        const [w, s2, e, n2] = args.via.parentBbox;
        parentFilters.push(
          Prisma.sql`AND p.geom && ST_MakeEnvelope(${w}, ${s2}, ${e}, ${n2}, 4326)`,
        );
      }
      if (args.via.parentGeoLimit !== undefined) {
        parentFilters.push(
          geoLimitSql(args.via.parentGeoLimit, 'p.geom', 'AND '),
        );
      }
      if (args.via.parentWhere !== undefined) {
        const sql = compileAttrFilter(args.via.parentWhere, 'p');
        if (sql) parentFilters.push(sql);
      }
      const compiled = await compileViaFilter(this.prisma, this.tileCache, {
        myField: args.via.myField,
        parentField: args.via.parentField,
        parentScope: this.scope(
          args.via.parentItemId,
          args.via.parentLayerId,
        ),
        asOf,
        asOfKey: args.asOf ? args.asOf.toISOString() : 'now',
        parentContentFilters: parentFilters,
      });
      viaCte = compiled.cte;
      contentFilters.push(compiled.predicate);
    }
    const collapseExtras =
      collapseFilters.length > 0
        ? Prisma.join(collapseFilters, ' ')
        : Prisma.empty;

    // Currency read: latest observation per entity, THEN tombstone +
    // content predicates. The pre-fix single-pass DISTINCT ON put
    // `kind <> 'delete'` and the content filters into the raw-row
    // WHERE, which silently redefined "latest" as "latest matching
    // row" and resurrected deleted / edited-away features. The
    // former `valid_to IS NULL` clause is gone for the same reason:
    // data_layer writes never set valid_to, the canonical
    // listFeatures collapse ignores it, and inside the collapse it
    // would be another version-dependent filter waiting to
    // resurrect rows if valid_to ever were maintained.
    //
    // The caller's sort runs in SQL, before the LIMIT. It used to be
    // a JS pass over the first limit+1 rows in entity order, so on a
    // truncated page "largest first" meant the largest of the oldest
    // 5,000 features, not of the layer. Sorting the collapsed set is
    // the honest answer and costs a sort of the whole (filtered)
    // layer; the table's default "extent only" keeps that bounded.
    // Numbers sort as numbers, then any non-number values as text, so
    // a column holding both still has one consistent order.
    const sortCol = args.sort;
    const dirSql = Prisma.raw(args.dir === 'desc' ? 'DESC' : 'ASC');
    const orderBy = (alias: string): Prisma.Sql => {
      const a = Prisma.raw(alias);
      if (!sortCol || sortCol === '_global_id') {
        return Prisma.sql`ORDER BY ${a}.entity ${dirSql}`;
      }
      if (sortCol === '_edited_at') {
        return Prisma.sql`ORDER BY ${a}.edited_at ${dirSql}, ${a}.entity`;
      }
      if (sortCol === '_created_at') {
        return Prisma.sql`ORDER BY (
          SELECT c.tx_time FROM observation c
          WHERE c.scope = ${scope} AND c.entity = ${a}.entity AND c.kind = 'create'
          ORDER BY c.valid_from DESC, c.tx_time DESC, c.id DESC
          LIMIT 1
        ) ${dirSql} NULLS LAST, ${a}.entity`;
      }
      return Prisma.sql`ORDER BY
        CASE WHEN jsonb_typeof(${a}.attrs->${sortCol}) = 'number'
             THEN (${a}.attrs->>${sortCol})::numeric END ${dirSql} NULLS LAST,
        CASE WHEN jsonb_typeof(${a}.attrs->${sortCol}) NOT IN ('number', 'null')
             THEN ${a}.attrs->>${sortCol} END ${dirSql} NULLS LAST,
        ${a}.entity`;
    };

    interface Row {
      entity: string;
      attrs: Record<string, unknown> | null;
      edited_by: string;
      edited_at: Date;
    }
    const rows =
      contentFilters.length === 0
        ? // No content predicate: collapse the scope (optionally
          // narrowed to explicit entity ids) and drop tombstones
          // after. The subquery form (not a CTE) lets the planner
          // stream the DISTINCT ON off the (scope, entity,
          // valid_from DESC) index and stop at fetchN live rows.
          await this.prisma.$queryRaw<Row[]>`
      SELECT entity, attrs, edited_by, edited_at
      FROM (
        SELECT DISTINCT ON (entity)
          entity,
          attrs,
          kind,
          author_sub AS edited_by,
          tx_time AS edited_at
        FROM observation
        WHERE scope = ${scope}
          AND valid_from <= ${asOf}
          ${collapseExtras}
        ORDER BY entity, valid_from DESC, tx_time DESC, id DESC
      ) latest
      WHERE kind <> 'delete'
      ${orderBy('latest')}
      LIMIT ${fetchN}
    `
        : // Content predicates: candidate-then-collapse-then-filter,
          // same three stages as listFeatures. The candidate set is
          // ordered so the fetchN prefix is deterministic, and the
          // LATERAL collapse costs one index descent per candidate.
          await this.prisma.$queryRaw<Row[]>`
      WITH ${viaCte ? Prisma.sql`${viaCte},` : Prisma.empty} content_candidates AS (
        SELECT DISTINCT entity
        FROM observation
        WHERE scope = ${scope}
          AND valid_from <= ${asOf}
          ${collapseExtras}
          ${Prisma.join(contentFilters, ' ')}
      )
      SELECT l.entity, l.attrs, l.edited_by, l.edited_at
      FROM (SELECT entity AS cand_entity FROM content_candidates ORDER BY entity) cand
      CROSS JOIN LATERAL (
        SELECT
          entity,
          attrs,
          geom,
          kind,
          author_sub AS edited_by,
          tx_time AS edited_at
        FROM observation
        WHERE scope = ${scope}
          AND entity = cand.cand_entity
          AND valid_from <= ${asOf}
        ORDER BY valid_from DESC, tx_time DESC, id DESC
        LIMIT 1
      ) l
      WHERE l.kind <> 'delete'
        ${Prisma.join(contentFilters, ' ')}
      ${orderBy('l')}
      LIMIT ${fetchN}
    `;

    const truncated = rows.length > limit;
    const kept = truncated ? rows.slice(0, limit) : rows;
    // Creation stamps for the kept rows only, so the table's Edit
    // history columns are filled. One indexed lookup per entity on the
    // page, after the LIMIT, rather than a join inside the sorted
    // collapse above. Same rule as listFeatures: the latest create at
    // or before asOf is the entity's birth, and the head row stands in
    // when the log holds no create.
    const created = new Map<string, { by: string; at: Date }>();
    if (kept.length > 0) {
      const createRows = await this.prisma.$queryRaw<
        Array<{ entity: string; created_by: string; created_at: Date }>
      >`
        SELECT DISTINCT ON (entity)
               entity,
               author_sub AS created_by,
               tx_time    AS created_at
        FROM observation
        WHERE scope = ${scope}
          AND kind = 'create'
          AND valid_from <= ${asOf}
          AND entity = ANY(${kept.map((r) => r.entity)}::uuid[])
        ORDER BY entity, valid_from DESC, tx_time DESC, id DESC
      `;
      for (const c of createRows) {
        created.set(c.entity, { by: c.created_by, at: c.created_at });
      }
    }
    // Geometry for the kept rows, when the caller asked for it. A table
    // sublayer has no geom column, so it is skipped rather than queried.
    const geometries = new Map<string, unknown>();
    if (args.geometry !== undefined && !args.isTable && kept.length > 0) {
      const expr =
        args.geometry === 'full'
          ? Prisma.sql`geom`
          : args.geometry === 'bbox'
            ? Prisma.sql`ST_Envelope(geom)`
            : Prisma.sql`ST_PointOnSurface(geom)`;
      // This is a second statement, so a feature edited between the two
      // could now sit outside the reader's geo limit or boundary clip.
      // The same limits are therefore applied again to the geometry
      // itself (inside the CASE: filtering rows would change which
      // version is "latest"), and such a row gets a null geometry.
      const limitGuard = Prisma.sql`TRUE ${
        args.geoLimit !== undefined
          ? geoLimitSql(args.geoLimit, 'geom', 'AND ')
          : Prisma.empty
      } ${
        args.boundaryClip !== undefined
          ? Prisma.sql`AND ST_Intersects(geom, ST_SetSRID(ST_GeomFromGeoJSON(${JSON.stringify(args.boundaryClip)}::text), 4326))`
          : Prisma.empty
      }`;
      const geomRows = await this.prisma.$queryRaw<
        Array<{ entity: string; g: string | null }>
      >`
        SELECT DISTINCT ON (entity)
               entity,
               CASE WHEN geom IS NOT NULL AND (${limitGuard})
                    THEN ST_AsGeoJSON(${expr}, 6)::text END AS g
        FROM observation
        WHERE scope = ${scope}
          AND valid_from <= ${asOf}
          AND entity = ANY(${kept.map((r) => r.entity)}::uuid[])
        ORDER BY entity, valid_from DESC, tx_time DESC, id DESC
      `;
      for (const g of geomRows) {
        geometries.set(g.entity, g.g ? (JSON.parse(g.g) as unknown) : null);
      }
    }
    return {
      features: kept.map((r) => {
        const c = created.get(r.entity);
        return {
          id: r.entity,
          ...(geometries.has(r.entity)
            ? { geometry: geometries.get(r.entity) }
            : {}),
          properties: {
            ...(r.attrs ?? {}),
            _global_id: r.entity,
            _created_by: c?.by ?? r.edited_by,
            _created_at: (c?.at ?? r.edited_at).toISOString(),
            _edited_by: r.edited_by,
            _edited_at: r.edited_at.toISOString(),
          },
        };
      }),
      count: kept.length,
      truncated,
    };
  }

  /**
   * Grouped aggregate read for dashboard widgets (#29 follow-on).
   *
   * Returns one row per group with the requested aggregates, or a
   * single row when `groupBy` is empty (the indicator-widget case).
   * The chart widget previously downloaded the whole layer as GeoJSON
   * and aggregated in browser JS, which does not survive a
   * county-scale layer and, more importantly, cannot be scoped: an
   * aggregate is a read, and a read has to answer with the caller's
   * rows. Doing it here means share geo limits and own-rows-only
   * scoping clip the numbers exactly as they clip the features.
   *
   * Ghost-safety is the same three-stage shape as pageFeatures, for
   * the same reason: aggregating raw log rows would count every
   * version of every entity and resurrect deleted ones. Entities
   * collapse to their latest observation FIRST, tombstones drop, and
   * only then do the aggregates run. Version-independent filters
   * (entity id, row scope) may sit inside the collapse; content
   * predicates (bbox, geo limit) must not.
   *
   * Group cardinality is capped. A groupBy on a near-unique column
   * (a parcel id, a timestamp) would otherwise return a row per
   * feature, which is a whole-layer download wearing a hat. Over the
   * cap the response is truncated and says so, so the widget can
   * render "showing top N" instead of quietly lying.
   */
  async aggregateFeatures(
    args: AggregateFeaturesArgs,
  ): Promise<AggregateFeaturesResult> {
    // Cached, coalesced and queued; see the docblock on the uncached
    // method for why. The key is the whole request, hashed, under the
    // child scope's prefix so a write to the layer drops it; a via
    // request also depends on the parent scope. `asOf` defaults to
    // "now", and two "now" requests seconds apart must share an entry
    // or the cache is useless, so the default is keyed as the word,
    // not the instant. An explicit asOf is keyed by its value.
    const scope = this.scope(args.itemId, args.layerId);
    // The signal is the caller's connection, not part of the request:
    // two clients asking the same question must share one entry.
    const { asOf, signal, areaOfInterestGeometry: _shape, ...rest } = args;
    const keyed = { ...rest, asOf: asOf ? asOf.toISOString() : 'now' };
    const dependsOn = args.via
      ? [`${this.scope(args.via.parentItemId, args.via.parentLayerId)}|`]
      : [];
    const servingOrg = await this.servingOrgOf(args.itemId);
    const hit = await runServingOrg(servingOrg, () => this.tileCache.getOrCompute(
      aggregateCacheKey(scope, keyed),
      async () =>
        Buffer.from(JSON.stringify(await this.aggregateFeaturesUncached(args))),
      {
        ttlMs: AGGREGATE_CACHE_TTL_MS,
        dependsOn,
        lane: {
          name: 'aggregate',
          limit: AGGREGATE_MAX_CONCURRENT,
          maxQueued: AGGREGATE_MAX_QUEUED,
        },
        ...(signal ? { signal } : {}),
      },
    ));
    return JSON.parse(hit.buf.toString()) as AggregateFeaturesResult;
  }

  /**
   * One keyset page of what the row hash needs, for the whole layer: each live entity's latest version,
   * the value cells of the named fields (jsonb type word and text, numbers never parsed here) and, when
   * asked, the shape as plain two dimensional well known binary (hex). Same collapse as readFeaturePage's
   * unfiltered shape: latest observation per entity at `asOf`, tombstones dropped after the page is cut so
   * the cursor still moves past them. The caller has already checked that the person may read all of it.
   */
  async readHashPage(args: {
    itemId: string;
    layerId: string;
    fieldNames: string[];
    withGeometry: boolean;
    after: string | null;
    pageSize: number;
    asOf: Date;
    /** Stop adding rows once their shapes pass this many bytes. The first row always comes. */
    maxWkbBytes?: number;
  }): Promise<{
    rows: Array<{ id: string; cells: Record<string, [string | null, string | null]>; wkbHex: string | null }>;
    nextCursor: string | null;
  }> {
    const scope = this.scope(args.itemId, args.layerId);
    const pageSize = Math.min(Math.max(Math.floor(args.pageSize), 1), 5000);
    const cap = Math.max(1, Math.floor(args.maxWkbBytes ?? HASH_PAGE_WKB_BYTES));
    const cursorFilter: Prisma.Sql =
      args.after === null ? Prisma.empty : Prisma.sql`AND entity > ${args.after}::uuid`;
    const geomSelect: Prisma.Sql = args.withGeometry
      ? Prisma.sql`CASE WHEN geom IS NULL THEN NULL ELSE ST_AsBinary(ST_Force2D(geom)) END`
      : Prisma.sql`NULL::bytea`;
    const rows = await this.prisma.$queryRaw<
      Array<{
        entity: string;
        kind: string;
        cells: Record<string, [string | null, string | null]> | null;
        wkb_hex: string | null;
        total: number;
      }>
    >`
      WITH heads AS (
        SELECT DISTINCT ON (entity) entity, kind, attrs, ${geomSelect} AS wkb
        FROM observation
        WHERE scope = ${scope}
          AND valid_from <= ${args.asOf}
          ${cursorFilter}
        ORDER BY entity, valid_from DESC, tx_time DESC, id DESC
        LIMIT ${pageSize}
      ),
      sized AS (
        SELECT h.*,
               COALESCE(octet_length(h.wkb), 0) AS len,
               SUM(COALESCE(octet_length(h.wkb), 0)) OVER (ORDER BY h.entity) AS running,
               COUNT(*) OVER () AS total
        FROM heads h
      )
      SELECT
        s.entity::text AS entity,
        s.kind,
        (
          SELECT jsonb_object_agg(e.key, jsonb_build_array(jsonb_typeof(e.value), e.value #>> '{}'))
          FROM jsonb_each(COALESCE(s.attrs, '{}'::jsonb)) e
          WHERE e.key = ANY(${args.fieldNames}::text[])
        ) AS cells,
        encode(s.wkb, 'hex') AS wkb_hex,
        s.total::int AS total
      FROM sized s
      -- The first row always stays, so one shape larger than the cap still gets through.
      WHERE s.running - s.len < ${cap}
      ORDER BY s.entity
    `;
    const scanned = rows.length > 0 ? rows[0]!.total : 0;
    const cutShort = rows.length < scanned;
    return {
      rows: rows
        .filter((r) => r.kind !== 'delete')
        .map((r) => ({ id: r.entity, cells: r.cells ?? {}, wkbHex: r.wkb_hex })),
      nextCursor: cutShort || scanned >= pageSize ? rows[rows.length - 1]!.entity : null,
    };
  }

  /**
   * The shapes of a few named rows, for the move's shape check, read at full double precision: each entity's latest version at `asOf`, the
   * two dimensional shape as GeoJSON with 15 decimal places (nothing is simplified or snapped; 15 places is within 6e-11 m of the stored
   * value, which is not always bit for bit), and whether the stored shape has Z or M values (PostGIS zm flag: 0 none, 1 M, 2 Z, 3 both). An
   * entity that is not live (no version, or its latest is a delete) is left out of the answer. Read only. The caller has already checked that
   * the person may read every row of the layer.
   *
   * The answer is bounded, so a few huge polygons cannot take the server down. A shape whose two dimensional binary form is larger than
   * `maxShapeBytes` is answered with `tooLarge` and no geometry. Shapes are added in id order until their binary sizes pass `maxBatchBytes`;
   * the rest are answered with `notSent` and no geometry, and the caller asks for them again in a smaller call. The first shape that fits
   * always comes, so asking again always makes progress. The text is only built for the shapes that are sent.
   */
  async readShapes(args: {
    itemId: string;
    layerId: string;
    ids: string[];
    asOf: Date;
    maxBatchBytes?: number;
    maxShapeBytes?: number;
  }): Promise<Array<{ id: string; geometry: string | null; zmFlag: number | null; tooLarge: boolean; notSent: boolean }>> {
    const scope = this.scope(args.itemId, args.layerId);
    const batchCap = Math.max(1, Math.floor(args.maxBatchBytes ?? SHAPES_BATCH_WKB_BYTES));
    const shapeCap = Math.max(1, Math.floor(args.maxShapeBytes ?? SHAPES_ONE_WKB_BYTES));
    const rows = await this.prisma.$queryRaw<
      Array<{ entity: string; kind: string; g: string | null; zm: number | null; too_large: boolean; not_sent: boolean }>
    >`
      WITH heads AS (
        SELECT DISTINCT ON (entity) entity, kind, geom
        FROM observation
        WHERE scope = ${scope}
          AND valid_from <= ${args.asOf}
          AND entity = ANY(${args.ids}::uuid[])
        ORDER BY entity, valid_from DESC, tx_time DESC, id DESC
      ),
      sized AS (
        SELECT h.*,
               CASE WHEN h.geom IS NULL THEN 0 ELSE octet_length(ST_AsBinary(ST_Force2D(h.geom))) END AS len
        FROM heads h
      ),
      running AS (
        SELECT s.*,
               SUM(CASE WHEN s.len <= ${shapeCap} THEN s.len ELSE 0 END) OVER (ORDER BY s.entity) AS used
        FROM sized s
      )
      SELECT r.entity::text AS entity, r.kind,
             CASE WHEN r.geom IS NULL OR r.len > ${shapeCap} OR (r.used > ${batchCap} AND r.used - r.len > 0) THEN NULL
                  ELSE ST_AsGeoJSON(ST_Force2D(r.geom), 15)::text END AS g,
             CASE WHEN r.geom IS NULL THEN NULL ELSE ST_Zmflag(r.geom)::int END AS zm,
             (r.geom IS NOT NULL AND r.len > ${shapeCap}) AS too_large,
             (r.geom IS NOT NULL AND r.len <= ${shapeCap} AND r.used > ${batchCap} AND r.used - r.len > 0) AS not_sent
      FROM running r
      ORDER BY r.entity
    `;
    return rows
      .filter((r) => r.kind !== 'delete')
      .map((r) => ({ id: r.entity, geometry: r.g, zmFlag: r.zm, tooLarge: r.too_large, notSent: r.not_sent }));
  }

  /**
   * The organization whose rows of `feature_current` hold this layer, when
   * the table may answer a read of it now: the layer is registered, its
   * fill and its check are done, and no version dated ahead has come due
   * and is still waiting to be applied (the promotion job runs every 30
   * seconds; until it has, the log is the exact answer). Null means read
   * the log. The registry is under the same row-level policy as the table,
   * so a connection that cannot see the layer's organization gets null and
   * falls back, never an empty answer.
   */
  private async currentTableOrg(scope: string): Promise<string | null> {
    if (!FEATURE_CURRENT_READS) return null;
    const rows = await this.prisma.$queryRaw<Array<{ org_id: string }>>`
      SELECT org_id
      FROM feature_current_scope
      WHERE scope = ${scope}
        AND ready_at IS NOT NULL
        AND checked_at IS NOT NULL
        AND (next_due IS NULL OR next_due > now())
    `;
    return rows[0]?.org_id ?? null;
  }

  /**
   * The query behind aggregateFeatures. Every call collapses the whole
   * scope to its latest observation per entity before it can count
   * anything, which for a 285k-row layer is a 110 MB external sort
   * per request. A dashboard fires eight of these on load and eight
   * more on every pan, and two pans in quick succession put the last
   * ones past the 30 s statement timeout on the demo. So the public
   * method above caches results until the layer (or the via parent)
   * is written, coalesces identical requests in flight, and lets at
   * most AGGREGATE_MAX_CONCURRENT run per replica while the rest wait
   * their turn rather than all hitting Postgres at once.
   */
  private async aggregateFeaturesUncached(
    args: AggregateFeaturesArgs,
    /**
     * The via key cache bucket of the request this call serves. Only
     * the bin range probe passes it: the probe pins `asOf` to the
     * outer call's resolved instant, which would otherwise read as an
     * explicit asOf and key the parent's keys by a millisecond nobody
     * will ask for again.
     */
    asOfKeyOverride?: string,
  ): Promise<AggregateFeaturesResult> {
    validateGeoJson(args.geoLimit);
    validateGeoJson(args.boundaryClip);
    const scope = this.scope(args.itemId, args.layerId);
    const asOf = args.asOf ?? new Date();
    const asOfKey =
      asOfKeyOverride ?? (args.asOf ? args.asOf.toISOString() : 'now');
    const groupBy = (args.groupBy ?? []).slice(0, AGG_MAX_GROUP_KEYS);
    if (args.aggs.length === 0 || args.aggs.length > AGG_MAX_AGGS) {
      throw new Error(
        `aggregateFeatures needs between 1 and ${AGG_MAX_AGGS} aggregates.`,
      );
    }
    const cap = Math.min(
      Math.max((args.limit ?? AGG_GROUP_CAP) | 0, 1),
      AGG_GROUP_CAP,
    );

    // Attribute names reach SQL as JSONB path arguments, never as
    // identifiers: attrs->>$1 is a parameter, so a hostile field name
    // is a lookup miss rather than an injection point. The shape
    // check below is belt-and-braces for readable errors.
    for (const name of [
      ...groupBy,
      ...args.aggs.map((a) => a.field).filter((f): f is string => !!f),
      ...(args.bin ? [args.bin.field] : []),
    ]) {
      if (!ATTR_NAME_RE.test(name)) {
        throw new Error(`Invalid attribute name: ${name}`);
      }
    }

    // Resolve the bin thresholds BEFORE building the query, because
    // 'count' and 'width' need the field's observed range and the only
    // honest source of that range is the same scoped read the bars
    // come from. Recursing rather than hand-writing a bounds query is
    // deliberate: geo limits, own-rows-only, where, via and the
    // ghost-safe collapse all have to apply identically, and a second
    // copy of that logic would drift.
    let binEdges: number[] | null = null;
    if (args.bin) {
      if (args.bin.mode === 'edges') {
        binEdges = args.bin.edges.slice(0, AGG_MAX_BINS - 1);
      } else {
        // The uncached method, on purpose: this call runs INSIDE a lane
        // slot, and going back through the cached entry point would
        // queue for a second slot while holding the first. With every
        // slot held by a binned request doing the same, nobody moves.
        const bounds = await this.aggregateFeaturesUncached(
          {
            itemId: args.itemId,
            layerId: args.layerId,
            // The resolved instant, not args.asOf: an unset asOf defaults
            // to now independently in each call, and a histogram whose
            // axis was measured a millisecond apart from its bars is the
            // kind of inconsistency this endpoint exists to prevent.
            asOf,
            ...(args.bbox !== undefined ? { bbox: args.bbox } : {}),
            ...(args.geoLimit !== undefined ? { geoLimit: args.geoLimit } : {}),
            ...(args.boundaryClip !== undefined
              ? { boundaryClip: args.boundaryClip }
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
            ...(args.where !== undefined ? { where: args.where } : {}),
            ...(args.via !== undefined ? { via: args.via } : {}),
            aggs: [
              { op: 'min', field: args.bin.field, as: 'lo' },
              { op: 'max', field: args.bin.field, as: 'hi' },
            ],
          },
          asOfKey,
        );
        const row = bounds.groups[0]?.values ?? {};
        binEdges = resolveBinEdges(args.bin, {
          min: row.lo ?? null,
          max: row.hi ?? null,
        });
      }
      if (binEdges === null || binEdges.length === 0) {
        // No usable range: no numeric values, or every value the same.
        // Returning an empty result with no edges is the honest answer;
        // a single bucket spanning one value would look like a finding.
        return { groups: [], truncated: false };
      }
    }

    const collapseFilters: Prisma.Sql[] = [];
    const contentFilters: Prisma.Sql[] = [];
    // Set when a relate is present; goes in the WITH list below.
    let viaCte: Prisma.Sql | null = null;
    if (args.bbox !== undefined) {
      const [w, s, e, n] = args.bbox;
      contentFilters.push(
        Prisma.sql`AND geom && ST_MakeEnvelope(${w}, ${s}, ${e}, ${n}, 4326)`,
      );
    }
    if (args.geoLimit !== undefined) {
      contentFilters.push(
        geoLimitSql(args.geoLimit, 'geom', 'AND '),
      );
    }
    if (args.boundaryClip !== undefined) {
      const json = JSON.stringify(args.boundaryClip);
      contentFilters.push(
        Prisma.sql`AND geom IS NOT NULL AND ST_Intersects(geom, ST_SetSRID(ST_GeomFromGeoJSON(${json}::text), 4326))`,
      );
    }
    // The area is read once, in its own CTE, and referenced as a
    // scalar subquery, which Postgres runs once as an InitPlan rather
    // than per row.
    const aoiCte =
      args.areaOfInterestId !== undefined
        ? args.areaOfInterestGeometry !== undefined
          ? Prisma.sql`aoi AS MATERIALIZED (
              SELECT ST_SetSRID(ST_GeomFromGeoJSON(${args.areaOfInterestGeometry}::text), 4326) AS g
            ),`
          : Prisma.sql`aoi AS MATERIALIZED (
              SELECT geom AS g FROM area_of_interest WHERE id = ${args.areaOfInterestId}
            ),`
        : Prisma.empty;
    if (args.areaOfInterestId !== undefined) {
      // A content predicate: it reads the latest geometry, so a
      // feature moved out of the area stops counting.
      contentFilters.push(
        Prisma.sql`AND geom IS NOT NULL AND ST_Intersects(geom, (SELECT g FROM aoi))`,
      );
    }
    if (args.ownRowsOnly !== undefined) {
      // Entity-level and version-independent, so it is safe inside
      // the collapse. Same create-row keying as pageFeatures: author
      // of the CREATE owns the row, regardless of who edited later.
      collapseFilters.push(
        Prisma.sql`AND entity IN (
          SELECT entity
          FROM observation
          WHERE scope = ${scope}
            AND kind = 'create'
            AND author_sub = ${args.ownRowsOnly.userId}
            ${LATEST_CREATE_ONLY}
        )`,
      );
    }
    if (args.where !== undefined) {
      const sql = compileAttrFilter(args.where);
      if (sql) contentFilters.push(sql);
    }
    if (args.via !== undefined) {
      validateGeoJson(args.via.parentGeoLimit);
      const parentFilters: Prisma.Sql[] = [];
      if (args.via.parentBbox !== undefined) {
        const [w, s2, e, n2] = args.via.parentBbox;
        parentFilters.push(
          Prisma.sql`AND p.geom && ST_MakeEnvelope(${w}, ${s2}, ${e}, ${n2}, 4326)`,
        );
      }
      if (args.via.parentGeoLimit !== undefined) {
        parentFilters.push(
          geoLimitSql(args.via.parentGeoLimit, 'p.geom', 'AND '),
        );
      }
      if (args.via.parentWhere !== undefined) {
        // Compiled against the parent's alias. Rewriting the emitted
        // SQL string instead would orphan the bound parameters, which
        // is not a shortcut so much as a broken query.
        const sql = compileAttrFilter(args.via.parentWhere, 'p');
        if (sql) parentFilters.push(sql);
      }
      const compiled = await compileViaFilter(this.prisma, this.tileCache, {
        myField: args.via.myField,
        parentField: args.via.parentField,
        parentScope: this.scope(
          args.via.parentItemId,
          args.via.parentLayerId,
        ),
        asOf,
        asOfKey,
        parentContentFilters: parentFilters,
      });
      viaCte = compiled.cte;
      contentFilters.push(compiled.predicate);
    }
    const collapseExtras =
      collapseFilters.length > 0
        ? Prisma.join(collapseFilters, ' ')
        : Prisma.empty;
    const contentExtras =
      contentFilters.length > 0
        ? Prisma.join(contentFilters, ' ')
        : Prisma.empty;

    // Group keys and aggregate expressions are built positionally:
    // g0, g1... and a0, a1..., with the caller's attribute names
    // bound as parameters. That keeps every user-supplied string a
    // value, and keeps the emitted SQL free of quoting decisions.
    const looseKeys = args.groupLoose === true;
    const groupSelect = groupBy.map(
      (name, i) =>
        Prisma.sql`${
          looseKeys
            ? Prisma.sql`mode() WITHIN GROUP (ORDER BY attrs->>${name})`
            : Prisma.sql`attrs->>${name}`
        } AS ${Prisma.raw(`g${i}`)}`,
    );
    const groupRefs = groupBy.map((_, i) => Prisma.raw(`g${i}`));
    // The binned axis is one more group level, appended last so an
    // existing categorical groupBy keeps its positions and the result
    // reads as "per category, the distribution".
    //
    // width_bucket over an explicit threshold array gives edges.length
    // + 1 buckets: 0 for below the first, edges.length for at or above
    // the last. Both ends are therefore unbounded, which is what a real
    // measurement column needs; a censored or outlier-heavy field would
    // otherwise silently drop its tails.
    //
    // The same pg_input_is_valid guard the numeric aggregates use: a
    // non-numeric value bins to NULL rather than raising 22P02 and
    // taking down the whole panel.
    const binAlias = `g${groupBy.length}`;
    if (binEdges) {
      groupSelect.push(
        Prisma.sql`width_bucket(
          CASE WHEN pg_input_is_valid(attrs->>${args.bin!.field}, 'double precision')
            THEN (attrs->>${args.bin!.field})::double precision END,
          ${binEdges}::double precision[]
        ) AS ${Prisma.raw(binAlias)}`,
      );
      groupRefs.push(Prisma.raw(binAlias));
    }
    // The cut of each polygon by the area is the costly part of a What's
    // Here read: an intersection and two geography areas per feature.
    // Every figure that needs it (area, the whole area, each scaled sum
    // or weighted average) reads the same per feature numbers from one
    // lateral join below, so five scaled fields cost one cut, not five.
    // A polygon wholly inside the area skips the intersection (its
    // inside area is its whole area, ratio 1). Features wholly outside
    // are already dropped by the ST_Intersects predicate.
    const needsCut =
      args.areaOfInterestId !== undefined &&
      args.aggs.some(
        (a) =>
          a.op === 'area' ||
          a.op === 'areaWhole' ||
          a.op === 'sumInside' ||
          a.op === 'avgInside',
      );
    const cutJoin = needsCut
      ? Prisma.sql`CROSS JOIN LATERAL (
          SELECT
            t.whole_m2,
            CASE
              WHEN t.within THEN t.whole_m2
              ELSE ST_Area(ST_CollectionExtract(ST_Intersection(t.vg, (SELECT g FROM aoi)), 3)::geography)
            END AS inside_m2
          FROM (
            SELECT
              q.vg,
              ST_Within(q.vg, (SELECT g FROM aoi)) AS within,
              ST_Area(ST_CollectionExtract(q.vg, 3)::geography) AS whole_m2
            FROM (
              SELECT CASE WHEN ST_IsValid(l.geom) THEN l.geom ELSE ST_MakeValid(l.geom) END AS vg
            ) q
          ) t
          -- OFFSET 0 is an optimizer fence. Without it Postgres inlines
          -- this subquery into every figure that reads cut.*, and the
          -- polygon cut then runs once per figure instead of once per
          -- feature (6 cuts, 13 s on 14k polygons, against 1.2 s with it).
          OFFSET 0
        ) cut`
      : Prisma.empty;
    const aggSelect = args.aggs.map((a, i) => {
      const alias = Prisma.raw(`a${i}`);
      if (a.op === 'count') return Prisma.sql`COUNT(*)::double precision AS ${alias}`;
      if (a.op === 'countDistinct') {
        // Distinct VALUES of the field, not rows. No numeric coercion:
        // the point is coverage, and the thing being counted is as
        // likely to be a site name or a coordinate string as a number.
        // NULLs are excluded by COUNT's own semantics, which is right:
        // "no value recorded" is not a distinct value.
        return Prisma.sql`COUNT(DISTINCT attrs->>${a.field!})::double precision AS ${alias}`;
      }
      if (needsCut && a.op === 'areaWhole') {
        return Prisma.sql`COALESCE(SUM(cut.whole_m2), 0)::double precision AS ${alias}`;
      }
      if (needsCut && a.op === 'area') {
        return Prisma.sql`COALESCE(SUM(cut.inside_m2), 0)::double precision AS ${alias}`;
      }
      if (a.op === 'areaWhole') {
        const whole = Prisma.sql`CASE WHEN ST_IsValid(geom) THEN geom ELSE ST_MakeValid(geom) END`;
        return Prisma.sql`COALESCE(SUM(ST_Area(ST_CollectionExtract(${whole}, 3)::geography)), 0)::double precision AS ${alias}`;
      }
      if (a.op === 'area' || a.op === 'length') {
        // Stored shapes are not guaranteed valid (imports keep what
        // they were given), and ST_Intersection throws on an invalid
        // polygon, which would fail the whole screen over one parcel.
        // ST_MakeValid only where needed: it is not free.
        const valid = Prisma.sql`CASE WHEN ST_IsValid(geom) THEN geom ELSE ST_MakeValid(geom) END`;
        const part =
          args.areaOfInterestId !== undefined
            ? Prisma.sql`ST_Intersection(${valid}, (SELECT g FROM aoi))`
            : valid;
        // ST_CollectionExtract keeps only the polygons (3) or the lines
        // (2) of what the cut produced. A polygon cut along the area's
        // edge can come back as a collection with a stray line or
        // point in it, and the geography measures want one dimension.
        // A point layer measures 0 either way, and SUM over no rows is
        // NULL, so both read as 0 rather than "no data".
        return a.op === 'area'
          ? Prisma.sql`COALESCE(SUM(ST_Area(ST_CollectionExtract(${part}, 3)::geography)), 0)::double precision AS ${alias}`
          : Prisma.sql`COALESCE(SUM(ST_Length(ST_CollectionExtract(${part}, 2)::geography)), 0)::double precision AS ${alias}`;
      }
      // Non-numeric values become NULL rather than erroring the whole
      // request: a column that is numeric for 99% of rows still gives
      // a useful sum, and a fully non-numeric one gives NULL, which
      // the widget renders as "no data" instead of a 500. A bare
      // `::double precision` does NOT do this, it raises 22P02 on the
      // first bad row, which is how a chart pointed at a text column
      // took the whole panel down in testing.
      //
      // pg_input_is_valid is the exact test (it asks the type's own
      // input function), so 'NaN', '1e5' and ' 12 ' behave exactly as
      // a cast would, which a regex approximation cannot promise. It
      // needs PostgreSQL 16+; this project's floor is 17 (see
      // infra/docker-compose.yml and docs/SETUP.md).
      const value = Prisma.sql`CASE WHEN pg_input_is_valid(attrs->>${a.field!}, 'double precision') THEN (attrs->>${a.field!})::double precision END`;
      if (a.op === 'sumInside' || a.op === 'avgInside') {
        // The part of each polygon inside the area, as an area on the
        // ground (never degrees). A feature that is not a polygon, or
        // a request with no area, counts whole: a point has no share.
        // Without an area there is no cut: the figures equal the plain
        // sum and average.
        if (!needsCut) {
          return a.op === 'sumInside'
            ? Prisma.sql`SUM(${value}) AS ${alias}`
            : Prisma.sql`AVG(${value}) AS ${alias}`;
        }
        if (a.op === 'sumInside') {
          return Prisma.sql`SUM(${value} * CASE WHEN cut.whole_m2 > 0 THEN cut.inside_m2 / cut.whole_m2 ELSE 1 END) AS ${alias}`;
        }
        // Area-weighted mean of the polygons inside: how a density or
        // a percentage is carried across the cut. Features with no
        // value leave numerator and denominator alike.
        return Prisma.sql`SUM(${value} * cut.inside_m2) / NULLIF(SUM(CASE WHEN ${value} IS NOT NULL THEN cut.inside_m2 END), 0) AS ${alias}`;
      }
      if (a.op === 'wavg') {
        // sum(v*w) / sum(w) over the rows where BOTH are numbers, so a
        // feature missing either one drops out of numerator and
        // denominator alike. A zero total weight is NULL, not a
        // division error.
        const weight = Prisma.sql`CASE WHEN pg_input_is_valid(attrs->>${a.weight!}, 'double precision') THEN (attrs->>${a.weight!})::double precision END`;
        return Prisma.sql`SUM(${value} * ${weight}) / NULLIF(SUM(CASE WHEN ${value} IS NOT NULL THEN ${weight} END), 0) AS ${alias}`;
      }
      switch (a.op) {
        case 'countValues': {
          // COUNT of the coerced value skips NULL and non-numeric
          // alike: "has a number", the same test the sums use. With a
          // weight, only features that also have a weight count: the
          // rows a weighted average actually used.
          if (!a.weight) return Prisma.sql`COUNT(${value})::double precision AS ${alias}`;
          const w = Prisma.sql`CASE WHEN pg_input_is_valid(attrs->>${a.weight}, 'double precision') THEN (attrs->>${a.weight})::double precision END`;
          return Prisma.sql`COUNT(CASE WHEN ${w} IS NOT NULL THEN ${value} END)::double precision AS ${alias}`;
        }
        case 'sum':
          return Prisma.sql`SUM(${value}) AS ${alias}`;
        case 'avg':
          return Prisma.sql`AVG(${value}) AS ${alias}`;
        case 'min':
          return Prisma.sql`MIN(${value}) AS ${alias}`;
        case 'max':
          return Prisma.sql`MAX(${value}) AS ${alias}`;
      }
    });
    const selectList = Prisma.join([...groupSelect, ...aggSelect], ', ');
    const groupClause =
      groupRefs.length > 0
        ? Prisma.sql`GROUP BY ${Prisma.join(
            looseKeys
              ? groupRefs.map((r, i) =>
                  i < groupBy.length
                    ? looseSql(Prisma.sql`attrs->>${groupBy[i]!}`)
                    : r,
                )
              : groupRefs,
            ', ',
          )}`
        : Prisma.empty;
    // Order by the first aggregate descending when grouped, so a
    // truncated result is the TOP N rather than an arbitrary N. That
    // is what makes the cap defensible: the interesting groups are
    // the big ones, and the widget can honestly say "top N".
    //
    // A binned result orders by bucket instead. A histogram sorted by
    // height is not a histogram, and sorting by count would also make
    // truncation drop scattered buckets out of the middle of the
    // distribution rather than off one end.
    const orderClause = binEdges
      ? Prisma.sql`ORDER BY ${Prisma.join(groupRefs, ', ')} ASC NULLS LAST`
      : groupRefs.length > 0
        ? // The group keys break ties, so the same top N comes back
          // every time and a request split into batches (What's Here
          // asks for more figures than one request holds) keeps the
          // same categories in every part.
          Prisma.sql`ORDER BY ${Prisma.raw('a0')} DESC NULLS LAST, ${Prisma.join(groupRefs, ', ')} ASC NULLS LAST`
        : Prisma.empty;
    const fetchN = cap + 1;

    type AggRow = Record<string, string | number | null>;
    // The aggregation goes in a MATERIALIZED CTE and the ORDER BY
    // and LIMIT sit outside it.
    //
    // Not tidiness: the LIMIT was the entire performance problem.
    // Left inline, the planner sees a small row target and picks a
    // fast-start plan that produces rows in order, which over a
    // 285,788-row DISTINCT ON collapse is catastrophic. The
    // aggregate above it consumes every row anyway, so the fast
    // start buys nothing and costs everything.
    //
    // Measured on the demo THROUGH BIND PARAMETERS, the way this
    // actually runs, relating measurements to sites:
    //
    //   grouped, LIMIT inline      41,432ms
    //   grouped, LIMIT outside        896ms
    //   ungrouped, LIMIT inline    40,560ms
    //   ungrouped, no LIMIT           697ms
    //
    // MATERIALIZED is a hard optimisation barrier, so the LIMIT
    // cannot reach back into how the rows underneath are produced.
    // An OFFSET 0 fence measured the same (965ms) and is the more
    // usual trick, but it reads like a typo; this says what it is.
    //
    // Ordering outside the CTE is safe because the clause names
    // output aliases (g0..gN, a0), which are columns of `agg`.
    //
    // Worth recording how long this took to find. The same 40s
    // reproduced with scope inlined, with field names inlined, with
    // geom dropped from the collapse, and under both custom and
    // generic plans, before the LIMIT was the only thing left. An
    // earlier attempt measured this query in psql WITHOUT a LIMIT,
    // got 786ms, blamed the query shape, and shipped a rewrite that
    // made production slower.
    // ONE collapse shape, filtered or not.
    //
    // The filtered path used to discover candidate entities first
    // and then collapse each one with its own indexed lookup. That
    // wins when the filter is selective and loses badly when it is
    // not, because the per-entity lookup costs a Merge Append over
    // every partition and it runs once per candidate.
    //
    // Measured with the LIMIT already fenced, through bind
    // parameters, relating measurements to sites:
    //
    //                          candidates+LATERAL   one collapse
    //   relate, 285,788 rows        12,358ms            883ms
    //   selective attribute            254ms            518ms
    //
    // Matt's call on those numbers: a flat half to one second beats
    // a quarter second that becomes twelve whenever a filter fails
    // to be selective. A dashboard needs a ceiling more than it
    // needs a best case.
    //
    // The first attempt at this changed the shape WITHOUT fencing
    // the LIMIT, so the new shape lost the candidate narrowing and
    // picked up the fast-start plan at the same time, came out
    // slower, and was reverted. Both halves are needed; neither is
    // sufficient.
    //
    // The tile path deliberately keeps the candidate shape: its scan
    // is narrowed to one tile's envelope, which is exactly the
    // selective case this is worse at.
    //
    // `geom` is projected only when there are content predicates,
    // since a bbox or geo limit is the only thing that reads it and
    // carrying a geometry column through the collapse is not free.
    const measuresGeom = args.aggs.some(
      (a) =>
        a.op === 'area' ||
        a.op === 'length' ||
        a.op === 'areaWhole' ||
        a.op === 'sumInside' ||
        a.op === 'avgInside',
    );
    const collapseCols =
      contentFilters.length > 0 || measuresGeom
        ? Prisma.sql`entity, attrs, geom, kind`
        : Prisma.sql`entity, attrs, kind`;
    // The table holds the head version of every live feature, which is
    // exactly what the collapse below derives, so a read of "now" over the
    // whole layer reads it instead of sorting the layer's history (24
    // times faster on a million features in the benchmark). Not used for
    // a read at an earlier instant, and not for own-rows shares, whose
    // creator rule stays on the log.
    const currentOrg =
      asOfKey === 'now' && args.ownRowsOnly === undefined
        ? await this.currentTableOrg(scope)
        : null;
    const currentCols =
      contentFilters.length > 0 || measuresGeom
        ? Prisma.sql`entity, attrs, geom, 'create'::text AS kind`
        : Prisma.sql`entity, attrs, 'create'::text AS kind`;
    const latest = currentOrg
      ? Prisma.sql`
          SELECT ${currentCols}
          FROM feature_current
          WHERE org_id = ${currentOrg}::uuid
            AND scope = ${scope}`
      : Prisma.sql`
          SELECT DISTINCT ON (entity)
            ${collapseCols}
          FROM observation
          WHERE scope = ${scope}
            AND valid_from <= ${asOf}
            ${collapseExtras}
          ORDER BY entity, valid_from DESC, tx_time DESC, id DESC`;
    const rows = await this.prisma.$queryRaw<AggRow[]>`
      WITH ${viaCte ? Prisma.sql`${viaCte},` : Prisma.empty}
      ${aoiCte}
      agg AS MATERIALIZED (
        SELECT ${selectList}
        FROM (
          ${latest}
        ) l
        ${cutJoin}
        WHERE l.kind <> 'delete'
          ${contentExtras}
        ${groupClause}
      )
      SELECT * FROM agg
      ${orderClause}
      LIMIT ${fetchN}
    `;

    const truncated = rows.length > cap;
    const kept = truncated ? rows.slice(0, cap) : rows;
    return {
      groups: kept.map((r) => {
        const key: Record<string, string | null> = {};
        groupBy.forEach((name, i) => {
          const v = r[`g${i}`];
          key[name] = v === null || v === undefined ? null : String(v);
        });
        const values: Record<string, number | null> = {};
        args.aggs.forEach((a, i) => {
          const v = r[`a${i}`];
          values[a.as] =
            v === null || v === undefined ? null : Number(v);
        });
        if (!binEdges) return { key, values };
        // The bucket INDEX is the key, not a formatted range: it is
        // stable, it sorts, and it is what a cross-filter needs to
        // address a bar. The numbers travel beside it so the client can
        // format the label in its own locale and units. A row whose
        // value was not numeric bins to NULL and is reported as such
        // rather than folded into a neighbouring bar.
        const rawIndex = r[binAlias];
        const idx =
          rawIndex === null || rawIndex === undefined
            ? null
            : Number(rawIndex);
        key[args.bin!.field] = idx === null ? null : String(idx);
        return {
          key,
          values,
          bin:
            idx === null
              ? { lower: null, upper: null }
              : binRangeFor(idx, binEdges),
        };
      }),
      truncated,
      ...(binEdges ? { binEdges } : {}),
    };
  }

  /**
   * Attribute search for the map / app search bar.
   *
   * Unlike pageFeatures (which the attribute table uses and which is
   * bbox-bounded and geometry-stripped), this reaches features
   * anywhere in the layer, not just the current viewport: the whole
   * point of searching a parcels layer by owner name is to find a
   * parcel that is NOT on screen. To make picking a result useful it
   * returns a representative interior point (for the fly-to marker)
   * and the feature's envelope (for a bbox zoom) per hit, computed in
   * the same query so the caller needs no second round-trip.
   *
   * Matching is two-layered:
   *   1. With no `fields`, every attribute VALUE is matched (not the
   *      key names, see attrValuesIlike).
   *      No index backs this whole-blob predicate and none should:
   *      the trigram index over the full attrs JSON that briefly
   *      existed (`observation_attrs_trgm`) was dropped by migration
   *      20260618120000 (multi-GB to build, overran prod disk and
   *      statement_timeout); do not silently re-add it. Indexing
   *      lives on the per-field arms instead, see 2.
   *   2. When the caller passes `fields` (the layer author's
   *      configured searchable attributes) the match is narrowed to
   *      `attrs->>'field' ILIKE '%q%'` over just those fields, so a
   *      hit buried in an unrelated column (a legal description, a
   *      note) doesn't surface. Candidates for these arms come from
   *      feature_search (one row per feature and searchable field,
   *      one shared trigram index on (scope, value), kept in step by
   *      a trigger on observation; see DataLayerSearchIndexService)
   *      once an admin has built the fill for every field passed.
   *      The arms below still run on each candidate's latest row, so
   *      the table only has to be a superset. Without `fields` (or
   *      before the fill finishes) candidate discovery scans the
   *      scope's rows: bearable on small layers, slow on county scale.
   *
   * Ghost-safety: the predicates discover CANDIDATE entities over
   * any version (that is where the per-field indexes plug in), the
   * candidates collapse to their true latest observation, and the
   * predicates are re-checked against that latest row. Filtering
   * raw versions directly (the pre-fix shape) surfaced features
   * whose old versions matched but whose latest was deleted or
   * edited to no longer match.
   *
   * Geo-limit and boundary-clip are applied exactly as pageFeatures
   * applies them, so a user with a clipped view can't pull a feature
   * outside their clip into the search results.
   */
  async searchFeatures(args: {
    itemId: string;
    layerId: string;
    q: string;
    fields?: string[];
    limit: number;
    geoLimit?: GeoJsonGeometry;
    boundaryClip?: GeoJsonGeometry;
    /** Share row-scope (#40). Whole-layer attribute search reaches
     *  features anywhere in the layer, so without this it was the
     *  widest of the row-scope bypasses. */
    ownRowsOnly?: { userId: string };
    /**
     * Scan to find: `q` is a whole barcode value, not a fragment. Each of
     * `fields` must equal it (case and end spaces ignored, UPC-A and its
     * EAN-13 form counted as one) instead of containing it. Needs `fields`;
     * with none, nothing matches.
     */
    exact?: boolean;
  }): Promise<{
    results: Array<{
      id: string;
      properties: Record<string, unknown>;
      point: [number, number] | null;
      bbox: [number, number, number, number] | null;
    }>;
    truncated: boolean;
  }> {
    validateGeoJson(args.geoLimit);
    validateGeoJson(args.boundaryClip);
    const q = args.q.trim();
    if (q.length === 0) return { results: [], truncated: false };
    const scope = this.scope(args.itemId, args.layerId);
    const limit = Math.min(Math.max(args.limit | 0, 1), 50);
    const fetchN = limit + 1;

    // Same pattern-escape as pageFeatures: SQL meta-characters must
    // not turn into wildcards. ILIKE pattern is %escaped%.
    const escaped = q
      .replace(/\\/g, '\\\\')
      .replace(/%/g, '\\%')
      .replace(/_/g, '\\_');
    const pattern = `%${escaped}%`;

    const filters: Prisma.Sql[] = [];
    const fields = (args.fields ?? []).filter((f) => f.length > 0);
    if (args.exact === true) {
      const variants = codeVariants(q);
      if (fields.length === 0 || variants.length === 0) {
        return { results: [], truncated: false };
      }
      // Candidate discovery on the shortest variant, which both forms contain,
      // as one ILIKE per field: the same `(attrs->>'field')` arm the per-field
      // trigram indexes serve (see the note above). `->>` returns unescaped
      // text, so a quote or backslash in a code needs no special case. The
      // exact check below decides.
      const shortest = variants.reduce((a, b) => (b.length < a.length ? b : a));
      const prefilter = `%${shortest
        .replace(/\\/g, '\\\\')
        .replace(/%/g, '\\%')
        .replace(/_/g, '\\_')}%`;
      filters.push(
        Prisma.sql`AND (${Prisma.join(
          fields.map((f) => Prisma.sql`(attrs->>${f}) ILIKE ${prefilter}`),
          ' OR ',
        )})`,
      );
      const perField = fields.map(
        (f) =>
          Prisma.sql`lower(btrim(attrs->>${f})) = ANY(${variants}::text[])`,
      );
      filters.push(Prisma.sql`AND (${Prisma.join(perField, ' OR ')})`);
    } else if (fields.length === 0) {
      // No configured fields: search every value, but only values.
      // The whole-blob `attrs::text` match also hit key names.
      filters.push(Prisma.sql`AND ${attrValuesIlike(pattern)}`);
    } else {
      // Cheap whole-blob prefilter; the per-field arms below decide.
      filters.push(Prisma.sql`AND attrs::text ILIKE ${pattern}`);
    }
    if (args.exact !== true && fields.length > 0) {
      // Each field name is a bound parameter to `->>`, so an arbitrary
      // attribute key can't be smuggled into the SQL text. The caller
      // also whitelists field names against the layer schema.
      const perField = fields.map(
        (f) => Prisma.sql`(attrs->>${f}) ILIKE ${pattern}`,
      );
      filters.push(Prisma.sql`AND (${Prisma.join(perField, ' OR ')})`);
    }
    if (args.geoLimit !== undefined) {
      filters.push(
        geoLimitSql(args.geoLimit, 'geom', 'AND '),
      );
    }
    if (args.boundaryClip !== undefined) {
      const json = JSON.stringify(args.boundaryClip);
      filters.push(
        Prisma.sql`AND geom IS NOT NULL AND ST_Intersects(geom, ST_SetSRID(ST_GeomFromGeoJSON(${json}::text), 4326))`,
      );
    }
    const filterExtras = Prisma.join(filters, ' ');
    // Share row-scope (#40). Kept out of `filters` on purpose: that
    // array is injected twice (candidate discovery AND the re-check
    // against the collapsed latest row), and ownership is decided by
    // the entity's `create` observation, so restricting the candidate
    // set once is both sufficient and cheaper. Same predicate shape as
    // listFeatures' candidate_entities CTE.
    const ownerExtra =
      args.ownRowsOnly !== undefined
        ? Prisma.sql`AND entity IN (
            SELECT entity
            FROM observation
            WHERE scope = ${scope}
              AND kind = 'create'
              AND author_sub = ${args.ownRowsOnly.userId}
            ${LATEST_CREATE_ONLY}
          )`
        : Prisma.empty;

    interface Row {
      entity: string;
      attrs: Record<string, unknown> | null;
      px: number | null;
      py: number | null;
      minx: number | null;
      miny: number | null;
      maxx: number | null;
      maxy: number | null;
    }
    // Candidate discovery over any version, LATERAL collapse to the
    // latest observation per candidate (same ordering keys the
    // canonical listFeatures collapse uses: valid_from DESC, tx_time
    // DESC within the scope), then tombstone + predicates re-checked
    // against that latest row. The point / bbox projections read the
    // LATEST geometry, so a hit can't fly the map to a stale
    // location. ST_PointOnSurface (not centroid) guarantees a point
    // that lands inside the geometry even for concave parcels, which
    // makes the dropped pin sit on the parcel rather than off in a
    // notch. Table layers (geom NULL) yield null point + bbox and
    // the client shows the hit without a fly-to.
    // Candidate discovery. When every field the caller searches has a
    // finished feature_search fill, the candidates come from that table:
    // one shared trigram index keyed by (scope, value), which takes the
    // place of a partial index per layer and field on `observation`.
    // The table holds the latest value of each field, a superset of the
    // true matches at worst (the trigger and the fill never leave a hole),
    // and the re-check below decides against the layer's real latest row,
    // so a stale extra row can only waste a probe. Without a finished
    // fill (field not marked searchable, build still running, or no
    // `fields`) the scan over the scope's rows is the fallback.
    let useSearchTable = false;
    if (fields.length > 0) {
      const ready = await this.prisma.$queryRaw<Array<{ field: string }>>`
        SELECT field FROM feature_search_field
        WHERE scope = ${scope} AND ready_at IS NOT NULL
      `;
      const have = new Set(ready.map((r) => r.field));
      useSearchTable = fields.every((f) => have.has(f));
    }
    const candidatePattern =
      args.exact === true
        ? `%${codeVariants(q)
            .reduce((a, b) => (b.length < a.length ? b : a))
            .replace(/\\/g, '\\\\')
            .replace(/%/g, '\\%')
            .replace(/_/g, '\\_')}%`
        : pattern;
    const candidates = useSearchTable
      ? Prisma.sql`
        SELECT DISTINCT entity
        FROM feature_search
        WHERE scope = ${scope}
          AND field = ANY(${fields}::text[])
          AND value ILIKE ${candidatePattern}
          ${ownerExtra}`
      : Prisma.sql`
        SELECT DISTINCT entity
        FROM observation
        WHERE scope = ${scope}
          ${ownerExtra}
          ${filterExtras}`;
    const rows = await this.prisma.$queryRaw<Row[]>`
      WITH content_candidates AS (
        ${candidates}
      )
      SELECT
        l.entity,
        l.attrs,
        CASE WHEN geom IS NOT NULL THEN ST_X(ST_PointOnSurface(geom)) END AS px,
        CASE WHEN geom IS NOT NULL THEN ST_Y(ST_PointOnSurface(geom)) END AS py,
        CASE WHEN geom IS NOT NULL THEN ST_XMin(geom) END AS minx,
        CASE WHEN geom IS NOT NULL THEN ST_YMin(geom) END AS miny,
        CASE WHEN geom IS NOT NULL THEN ST_XMax(geom) END AS maxx,
        CASE WHEN geom IS NOT NULL THEN ST_YMax(geom) END AS maxy
      FROM (SELECT entity AS cand_entity FROM content_candidates ORDER BY entity) cand
      CROSS JOIN LATERAL (
        SELECT entity, attrs, geom, kind
        FROM observation
        WHERE scope = ${scope}
          AND entity = cand.cand_entity
        ORDER BY valid_from DESC, tx_time DESC, id DESC
        LIMIT 1
      ) l
      WHERE l.kind <> 'delete'
        ${filterExtras}
      ORDER BY l.entity
      LIMIT ${fetchN}
    `;

    const truncated = rows.length > limit;
    const kept = truncated ? rows.slice(0, limit) : rows;
    return {
      results: kept.map((r) => {
        const point: [number, number] | null =
          r.px !== null &&
          r.py !== null &&
          Number.isFinite(Number(r.px)) &&
          Number.isFinite(Number(r.py))
            ? [Number(r.px), Number(r.py)]
            : null;
        const bbox: [number, number, number, number] | null =
          r.minx !== null &&
          r.miny !== null &&
          r.maxx !== null &&
          r.maxy !== null
            ? [Number(r.minx), Number(r.miny), Number(r.maxx), Number(r.maxy)]
            : null;
        return {
          id: r.entity,
          properties: {
            ...(r.attrs ?? {}),
            _global_id: r.entity,
          },
          point,
          bbox,
        };
      }),
      truncated,
    };
  }

  /**
   * #30: union bbox of the named features in WGS84.  Used by the
   * AttributeTable's "Zoom to selected" affordance in server-paged
   * mode: /features-page strips geometry to keep the payload small,
   * so the client cannot compute a bbox locally and falls back to
   * this endpoint.  Returns null when none of the requested entities
   * have geometry (table layers, or selection of all-null-geom rows)
   * so the caller can surface a friendly "no extent" message.
   *
   * Geo-limit and boundary-clip filters are applied the same way
   * pageFeatures applies them, so a user with a clipped view of a
   * layer can't zoom to a feature outside their clip via this
   * endpoint.
   */
  async selectionExtent(args: {
    itemId: string;
    layerId: string;
    entityIds: string[];
    geoLimit?: GeoJsonGeometry;
    boundaryClip?: GeoJsonGeometry;
    /** Share row-scope (#40). "Zoom to selected" must not reveal the
     *  extent of rows the caller cannot see; a bbox over someone
     *  else's features leaks their location even without attributes. */
    ownRowsOnly?: { userId: string };
  }): Promise<[number, number, number, number] | null> {
    if (args.entityIds.length === 0) return null;
    // Bound user-supplied geometry size before it reaches PostGIS.
    validateGeoJson(args.geoLimit);
    validateGeoJson(args.boundaryClip);
    const scope = this.scope(args.itemId, args.layerId);
    // Same UUID coercion + cap as pageFeatures so the planner sees
    // a safe IN list.
    const ids = args.entityIds.slice(0, 1000);

    const filters: Prisma.Sql[] = [];
    if (args.geoLimit !== undefined) {
      filters.push(
        geoLimitIntersectsSql(args.geoLimit),
      );
    }
    if (args.boundaryClip !== undefined) {
      const json = JSON.stringify(args.boundaryClip);
      filters.push(
        Prisma.sql`AND ST_Intersects(geom, ST_SetSRID(ST_GeomFromGeoJSON(${json}::text), 4326))`,
      );
    }
    const filterExtras =
      filters.length > 0 ? Prisma.join(filters, ' ') : Prisma.empty;

    // Pick the latest observation per entity (DISTINCT ON), then
    // aggregate ST_Extent over the resulting geometries.  The outer
    // SELECT uses ST_Extent which returns a `box2d`; we read its
    // bounds via ST_XMin/ST_YMin/ST_XMax/ST_YMax to get plain
    // numbers back to JS without a custom Prisma type.
    //
    // Only the entity-id restriction may live inside the collapse
    // (ids are version-independent). The tombstone, null-geom, and
    // geo-limit / boundary-clip checks apply to the collapsed
    // LATEST row: putting them into the raw-row WHERE (the pre-fix
    // shape) made a deleted or moved-away feature contribute its
    // OLD geometry to the extent, so "Zoom to selected" flew to
    // places the selection no longer occupies. The former
    // `valid_to IS NULL` clause is dropped to match the canonical
    // listFeatures collapse (data_layer writes never set valid_to;
    // pre-collapse it is a latent resurrection filter). No
    // candidate stage is needed: the id list (<= 1000) already
    // bounds the collapse to cheap per-entity index descents.
    interface ExtentRow {
      xmin: number | null;
      ymin: number | null;
      xmax: number | null;
      ymax: number | null;
    }
    const rows = await this.prisma.$queryRaw<ExtentRow[]>`
      WITH current AS (
        SELECT DISTINCT ON (entity)
          entity, geom, kind
        FROM observation
        WHERE scope = ${scope}
          AND entity = ANY(ARRAY[${Prisma.join(
            ids.map((id) => Prisma.sql`${id}::uuid`),
          )}])
          ${
            args.ownRowsOnly !== undefined
              ? Prisma.sql`AND entity IN (
                  SELECT entity
                  FROM observation
                  WHERE scope = ${scope}
                    AND kind = 'create'
                    AND author_sub = ${args.ownRowsOnly.userId}
            ${LATEST_CREATE_ONLY}
                )`
              : Prisma.empty
          }
        ORDER BY entity, valid_from DESC, tx_time DESC, id DESC
      )
      SELECT
        ST_XMin(ST_Extent(geom)) AS xmin,
        ST_YMin(ST_Extent(geom)) AS ymin,
        ST_XMax(ST_Extent(geom)) AS xmax,
        ST_YMax(ST_Extent(geom)) AS ymax
      FROM current
      WHERE kind <> 'delete'
        AND geom IS NOT NULL
        ${filterExtras}
    `;
    const r = rows[0];
    if (
      !r ||
      r.xmin === null ||
      r.ymin === null ||
      r.xmax === null ||
      r.ymax === null
    ) {
      return null;
    }
    return [r.xmin, r.ymin, r.xmax, r.ymax];
  }

  /**
   * #77: union bbox of the rows matching a predicate, in WGS84.
   *
   * Powers "zoom to the filtered features": a filter pick or chart
   * click narrows every widget on a dashboard page, and the map
   * flies to where the surviving rows actually are. The predicate
   * vocabulary is exactly the read vocabulary everywhere else on
   * this class (`where`, the relate, the caller's geo limit and row
   * scope, the bitemporal instant), so the extent the map flies to
   * is the extent of precisely the rows the other widgets counted.
   *
   * Same collapse discipline as pageFeatures: candidates from any
   * version, geometry and predicate evaluated on the LATEST row, or
   * a feature edited out of the filter contributes its old location
   * and the map flies to somewhere the selection no longer is.
   * Returns null when nothing matches or nothing has geometry.
   */
  async filteredExtent(args: {
    itemId: string;
    layerId: string;
    where?: AttrFilterGroup & { and?: AttrFilterGroup };
    via?: AggregateVia;
    geoLimit?: GeoJsonGeometry;
    boundaryClip?: GeoJsonGeometry;
    /** Share row-scope (#40): an extent leaks location. */
    ownRowsOnly?: { userId: string };
    asOf?: Date;
  }): Promise<[number, number, number, number] | null> {
    validateGeoJson(args.geoLimit);
    validateGeoJson(args.boundaryClip);
    const scope = this.scope(args.itemId, args.layerId);
    const asOf = args.asOf ?? new Date();
    let viaCte: Prisma.Sql | null = null;

    const collapseFilters: Prisma.Sql[] = [];
    const contentFilters: Prisma.Sql[] = [];
    if (args.ownRowsOnly !== undefined) {
      collapseFilters.push(
        Prisma.sql`AND entity IN (
          SELECT entity
          FROM observation
          WHERE scope = ${scope}
            AND kind = 'create'
            AND author_sub = ${args.ownRowsOnly.userId}
            ${LATEST_CREATE_ONLY}
        )`,
      );
    }
    if (args.geoLimit !== undefined) {
      contentFilters.push(
        geoLimitIntersectsSql(args.geoLimit),
      );
    }
    if (args.boundaryClip !== undefined) {
      const json = JSON.stringify(args.boundaryClip);
      contentFilters.push(
        Prisma.sql`AND ST_Intersects(geom, ST_SetSRID(ST_GeomFromGeoJSON(${json}::text), 4326))`,
      );
    }
    if (args.where !== undefined && args.where.clauses.length > 0) {
      const sql = compileAttrFilter(args.where);
      if (sql) contentFilters.push(sql);
    }
    if (args.via !== undefined) {
      validateGeoJson(args.via.parentGeoLimit);
      const parentFilters: Prisma.Sql[] = [];
      if (args.via.parentBbox !== undefined) {
        const [w, s2, e, n2] = args.via.parentBbox;
        parentFilters.push(
          Prisma.sql`AND p.geom && ST_MakeEnvelope(${w}, ${s2}, ${e}, ${n2}, 4326)`,
        );
      }
      if (args.via.parentGeoLimit !== undefined) {
        parentFilters.push(
          geoLimitSql(args.via.parentGeoLimit, 'p.geom', 'AND '),
        );
      }
      if (args.via.parentWhere !== undefined) {
        const sql = compileAttrFilter(args.via.parentWhere, 'p');
        if (sql) parentFilters.push(sql);
      }
      const compiled = await compileViaFilter(this.prisma, this.tileCache, {
        myField: args.via.myField,
        parentField: args.via.parentField,
        parentScope: this.scope(
          args.via.parentItemId,
          args.via.parentLayerId,
        ),
        asOf,
        asOfKey: args.asOf ? args.asOf.toISOString() : 'now',
        parentContentFilters: parentFilters,
      });
      viaCte = compiled.cte;
      contentFilters.push(compiled.predicate);
    }
    const collapseExtras =
      collapseFilters.length > 0
        ? Prisma.join(collapseFilters, ' ')
        : Prisma.empty;
    const contentExtras =
      contentFilters.length > 0
        ? Prisma.join(contentFilters, ' ')
        : Prisma.empty;

    interface ExtentRow {
      xmin: number | null;
      ymin: number | null;
      xmax: number | null;
      ymax: number | null;
    }
    const rows = await this.prisma.$queryRaw<ExtentRow[]>`
      WITH ${viaCte ? Prisma.sql`${viaCte},` : Prisma.empty} content_candidates AS (
        SELECT DISTINCT entity
        FROM observation
        WHERE scope = ${scope}
          AND valid_from <= ${asOf}
          ${collapseExtras}
          ${contentExtras}
      )
      SELECT
        ST_XMin(ST_Extent(l.geom)) AS xmin,
        ST_YMin(ST_Extent(l.geom)) AS ymin,
        ST_XMax(ST_Extent(l.geom)) AS xmax,
        ST_YMax(ST_Extent(l.geom)) AS ymax
      FROM (SELECT entity AS cand_entity FROM content_candidates) cand
      CROSS JOIN LATERAL (
        SELECT entity, attrs, geom, kind
        FROM observation
        WHERE scope = ${scope}
          AND entity = cand.cand_entity
          AND valid_from <= ${asOf}
        ORDER BY valid_from DESC, tx_time DESC, id DESC
        LIMIT 1
      ) l
      WHERE l.kind <> 'delete'
        AND l.geom IS NOT NULL
        ${contentExtras}
    `;
    const r = rows[0];
    if (
      !r ||
      r.xmin === null ||
      r.ymin === null ||
      r.xmax === null ||
      r.ymax === null
    ) {
      return null;
    }
    return [
      Number(r.xmin),
      Number(r.ymin),
      Number(r.xmax),
      Number(r.ymax),
    ];
  }

  /**
   * Build a Mapbox Vector Tile for one layer at a given z/x/y. The
   * tile contains the layer's current-state features clipped to the
   * tile envelope.
   *
   * Why MVT instead of the listFeatures GeoJSON path:
   *
   *   Rendering a county-scale dataset (1.4M parcels) as a single
   *   GeoJSON FeatureCollection means the api serves hundreds of MB
   *   per request, the browser parses it on the main thread, and
   *   MapLibre re-tessellates the whole thing before drawing.
   *   Empirically that pegs both threads for tens of seconds and
   *   the page becomes unresponsive while the work runs. MVT is
   *   what AGO and every other production map stack uses for big
   *   layers: per-tile vector geometry, bbox-clipped, gzipped,
   *   cached by the browser. The same 1.4M polygons render
   *   incrementally as the user pans, at native MapLibre speed.
   *
   * The tile payload only includes the `_global_id` property so it
   * stays small. Popup / attribute access still routes through
   * listFeatures with `entity: <featureId>`; the click handler in
   * the web client fetches full attrs on demand.
   *
   * Authz model is the same as listFeatures: the caller has already
   * passed the canRead check via the controller. Geo-limit and
   * boundary clip ARE honored via ST_Intersects clauses.
   *
   * Geometry-less ("table mode") sublayers return an empty MVT.
   */
  async mvtTile(args: {
    itemId: string;
    layerId: string;
    z: number;
    x: number;
    y: number;
    geoLimit?: GeoJsonGeometry;
    boundaryClip?: GeoJsonGeometry;
    isTable?: boolean;
    /**
     * Share row-scope (#40). Restricts the tile to entities the user
     * created, matching listFeatures: the predicate is on the entity's
     * `create` observation, so a row stays yours after someone else
     * edits it. Without this the tile endpoint returned every row of a
     * layer shared with rowScope='own', and the tile is what the map
     * renders from, so the scoped /features response was cosmetic.
     * Note optsFingerprint() hashes this, so scoped tiles cache per
     * viewer.
     */
    ownRowsOnly?: { userId: string };
    /** Aborts when the client hangs up; a tile still waiting for a compute slot then leaves. Not part of the cache key. */
    signal?: AbortSignal;
    /**
     * Layer's declared field schema. Each entry's name is projected
     * into the MVT as a feature property so MapLibre expressions
     * (`['get', 'fieldName']` for labels, popups, and filters) can
     * resolve at render time. Without this the tile only carries
     * `_global_id` + geometry and every {{field}} resolves to null.
     * Caller should pass the layer's `fields[]` from its schema;
     * names must already be validated (the data_layer field-name
     * regex prevents SQL identifier injection).
     */
    fields?: Array<{ name: string; type?: string }>;
    /**
     * Attribute predicate applied server side, so the tile carries
     * only the rows the layer draws. The map can already express a
     * plain clause as a MapLibre expression over a cached tile; this
     * is for pushing an author's static filter down, where the saving
     * is bytes on the wire rather than correctness.
     */
    where?: AttrFilterGroup & { and?: AttrFilterGroup };
    /**
     * Relate. This one IS correctness: a semi-join against the keys
     * surviving on a parent layer cannot be expressed client side,
     * because the browser does not have them. Without it a map layer
     * drawn from a related source stayed whole while every chart
     * reading that source narrowed.
     *
     * The caller must have authorized the parent as a read in its own
     * right; see FeaturesController.resolveVia.
     */
    via?: AggregateVia;
    /**
     * Per-layer feature cap from the layer's tile settings. Clamped to
     * the server ceiling (MAX_FEATURES_PER_TILE) in the compute step, so
     * a setting can only lower it. Part of the cache key like every
     * other option here.
     */
    maxFeaturesPerTile?: number;
    /**
     * Add a second MVT layer, `labels`, with one point per line or
     * polygon feature, emitted only in the tile that contains it, so a
     * map can label each feature exactly once instead of once per tile
     * piece. Off unless the layer's tile settings turn it on. Part of
     * the cache key like every other option here.
     */
    labelPoints?: boolean;
    /**
     * Expression fields (map layer `expressions`), compiled by the
     * caller against `currents.attrs` / `currents.geom` /
     * `currents.entity`. Each becomes a feature property. When
     * `bypassCache` is set (the expressions read other layers, so the
     * bytes depend on rows this tile's cache never hears about) the
     * tile is built fresh every time.
     */
    computed?: TileComputed;
  }): Promise<TileResult> {
    if (args.isTable === true) {
      // Empty MVT is stable (always Buffer.alloc(0)); compute the
      // ETag from a fixed token so the empty-tile case still
      // round-trips 304 correctly when a client revalidates.
      return { mvt: Buffer.alloc(0), etag: '"empty-table"' };
    }
    // Bound user-supplied geometry size before it reaches PostGIS.
    validateGeoJson(args.geoLimit);
    validateGeoJson(args.boundaryClip);

    const scope = this.scope(args.itemId, args.layerId);

    // Single-flight cache: hit -> return stored buffer + ETag;
    // someone else computing this key -> await their Promise;
    // otherwise compute fresh, store, return. Keying on
    // (scope, z/x/y, opts fingerprint) so requests with
    // different per-tile options (different field projections,
    // distinct geoLimit, etc.) get separate slots and don't
    // collide.
    const cacheKey = tileCacheKey({
      scope,
      z: args.z,
      x: args.x,
      y: args.y,
      optsFingerprint: optsFingerprint(args),
    });
    // A related tile's bytes depend on the parent's rows too, exactly
    // as a via aggregate's do; without this a parent edit left the
    // child's tile stale for the TTL even though its cached key set
    // (see compileViaFilter) had already been dropped.
    const dependsOn = args.via
      ? [`${this.scope(args.via.parentItemId, args.via.parentLayerId)}|`]
      : [];
    if (args.computed?.bypassCache) {
      const buf = await this.computeMvtTileBytes(args, scope);
      const etag = `"${createHash('sha256').update(cacheKey).update(buf).digest('base64url').slice(0, 16)}"`;
      return { mvt: buf, etag };
    }
    const result = await this.tileCache.getOrCompute(
      cacheKey,
      () => this.computeMvtTileBytes(args, scope),
      // persist: the disk tier, when configured, keeps this tile across
      // restarts under the same key plus the data version of `scope`.
      // Never a relate tile: its parent key set comes from the memory
      // cache with the aggregate TTL, so after a write nobody heard (a
      // restore, a raw DELETE) it can be older than the parent version
      // the file would be named by, and the disk would keep it forever.
      { dependsOn, persist: !args.via, ...(args.signal ? { signal: args.signal } : {}) },
    );
    return { mvt: result.buf, etag: result.etag };
  }

  /**
   * The Postgres-side work of building an MVT tile. Split out
   * from mvtTile() so it can be invoked through TileCacheService
   * .getOrCompute() and share single-flight semantics with
   * concurrent callers asking for the same (scope, z, x, y).
   *
   * `maxFeaturesPerTile` exists so the integration spec can prove
   * the limit-after-collapse behaviour with a tiny budget instead
   * of seeding 5000+ rows; production callers never pass it.
   */
  private async computeMvtTileBytes(
    args: {
      z: number;
      x: number;
      y: number;
      geoLimit?: GeoJsonGeometry;
      boundaryClip?: GeoJsonGeometry;
      ownRowsOnly?: { userId: string };
      fields?: Array<{ name: string; type?: string }>;
      maxFeaturesPerTile?: number;
      labelPoints?: boolean;
      where?: AttrFilterGroup & { and?: AttrFilterGroup };
      via?: AggregateVia;
      computed?: TileComputed;
    },
    scope: string,
  ): Promise<Buffer> {
    const filters: Prisma.Sql[] = [];
    // Set when a relate is present; joins the WITH list below.
    let viaCte: Prisma.Sql | null = null;

    if (args.geoLimit !== undefined) {
      filters.push(
        geoLimitIntersectsSql(args.geoLimit),
      );
    }
    if (args.boundaryClip !== undefined) {
      const json = JSON.stringify(args.boundaryClip);
      filters.push(
        Prisma.sql`AND ST_Intersects(geom, ST_SetSRID(ST_GeomFromGeoJSON(${json}::text), 4326))`,
      );
    }
    if (args.where !== undefined) {
      const sql = compileAttrFilter(args.where);
      if (sql) filters.push(sql);
    }
    if (args.via !== undefined) {
      validateGeoJson(args.via.parentGeoLimit);
      const parentFilters: Prisma.Sql[] = [];
      if (args.via.parentBbox !== undefined) {
        const [w, s2, e, n2] = args.via.parentBbox;
        parentFilters.push(
          Prisma.sql`AND p.geom && ST_MakeEnvelope(${w}, ${s2}, ${e}, ${n2}, 4326)`,
        );
      }
      if (args.via.parentGeoLimit !== undefined) {
        parentFilters.push(
          geoLimitSql(args.via.parentGeoLimit, 'p.geom', 'AND '),
        );
      }
      if (args.via.parentWhere !== undefined) {
        const sql = compileAttrFilter(args.via.parentWhere, 'p');
        if (sql) parentFilters.push(sql);
      }
      const compiledVia = await compileViaFilter(this.prisma, this.tileCache, {
        myField: args.via.myField,
        parentField: args.via.parentField,
        parentScope: this.scope(
          args.via.parentItemId,
          args.via.parentLayerId,
        ),
        // A tile is always "now". The bitemporal read is the
        // aggregate's concern; the map has no time control that
        // reaches this endpoint, and inventing one here would let
        // the tile and the widgets above it disagree about when.
        asOf: new Date(),
        asOfKey: 'now',
        parentContentFilters: parentFilters,
      });
      viaCte = compiledVia.cte;
      filters.push(compiledVia.predicate);
    }
    const filterExtras =
      filters.length > 0 ? Prisma.join(filters, ' ') : Prisma.empty;
    // `where` and `via` read `attrs`, and the collapse below only
    // carries that column when there are fields to project. Without
    // this the predicate compiles fine and the query fails at
    // planning with "column attrs does not exist", but only for a
    // layer with no declared fields, which is the shape least likely
    // to be exercised before it reaches someone.
    const needsAttrs =
      args.where !== undefined ||
      args.via !== undefined ||
      (args.computed?.columns.length ?? 0) > 0;

    // Build the per-field projection list. Each declared field gets
    // a `(attrs->>'name')::cast AS "name"` projection so it lands in
    // the MVT as a typed feature property. Identifier names must
    // not be parameterized in PostgreSQL bind protocol; Prisma.raw
    // is safe here because the field-name regex enforced by the
    // schema (`/^[A-Za-z_][A-Za-z0-9_]*$/`) is stricter than the
    // identifier whitelist we apply below. Belt-and-suspenders: we
    // reject any name that fails the regex even though the schema
    // path should have caught it upstream.
    const SAFE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
    const fieldProjections: Prisma.Sql[] = [];
    // Column names the tile query already uses. A declared field with
    // one of these names (a CSV's WKT column called `geom` kept as an
    // attribute) made two columns of the same name, and every tile of
    // the layer failed as ambiguous. Such a field is left out of the
    // tile; GeoJSON reads still carry it. A field declared twice is
    // projected once for the same reason.
    const projected = new Set<string>(['geom', '_global_id', '_label_point']);
    if (Array.isArray(args.fields)) {
      for (const f of args.fields) {
        if (!SAFE_NAME.test(f.name)) continue;
        if (projected.has(f.name)) continue;
        projected.add(f.name);
        // `attrs` is the JSONB column on observation; `->>'name'`
        // extracts as text, then we cast where the schema declares
        // a numeric type so MapLibre's typed expressions (e.g.
        // `['>', ['get', 'pop'], 5]`) actually work without string
        // coercion warnings. The cast is guarded: see
        // tileFieldProjection.
        fieldProjections.push(Prisma.raw(tileFieldProjection(f.name, f.type)));
      }
    }
    // Expression fields, named `expr.<name>`. Their SQL reads
    // currents.*, so they are projected where currents is in scope.
    for (const c of args.computed?.columns ?? []) {
      if (!/^expr\.[A-Za-z_][A-Za-z0-9_]{0,40}$/.test(c.name)) continue;
      if (projected.has(c.name)) continue;
      projected.add(c.name);
      fieldProjections.push(Prisma.sql`${c.sql} AS ${Prisma.raw(`"${c.name}"`)}`);
    }
    const fieldProjection =
      fieldProjections.length > 0
        ? Prisma.sql`, ${Prisma.join(fieldProjections, ', ')}`
        : Prisma.empty;
    // `currents` needs `attrs` available so the outer projection
    // can read it. Only include the JSONB column when we have at
    // least one field to project, to keep the row narrower in the
    // (rare) no-fields case.
    const currentsAttrs =
      fieldProjections.length > 0 || needsAttrs
        ? Prisma.sql`, attrs`
        : Prisma.empty;

    // ST_TileEnvelope(z, x, y) returns the tile bbox in EPSG:3857
    // (Web Mercator). We bbox-filter on the geom column in 4326 by
    // transforming the envelope back to 4326 first; the && operator
    // uses the spatial index. ST_AsMVTGeom then transforms each
    // surviving geometry into the tile's local coordinate space
    // (4096-unit grid, with the 64-unit buffer that MapLibre needs
    // to avoid seams at tile edges).
    //
    // Candidate-then-collapse-then-filter, same staging as
    // listFeatures' filtered path:
    //
    //   1. `tile_candidates` finds ENTITIES with any observation
    //      version touching the tile envelope. Keeping this a
    //      separate CTE lets Postgres drive it off the GIST geom
    //      index instead of the entity-ordered btree. The pre-fix
    //      shape limited RAW ROWS here, which had two bugs: a
    //      heavily-edited feature's superseded versions could eat
    //      the whole tile budget and evict live neighbours
    //      (limit-before-dedupe), and an old in-tile version
    //      resurrected a feature whose latest was deleted or moved
    //      out (filter-before-collapse). Grouping by entity fixes
    //      both: fifty versions of one parcel cost one candidate
    //      slot. The LIMIT here is entity-level sampling for
    //      low-zoom tiles over huge layers (a z=4 tile over 1.4M
    //      parcels); only entities whose latest fails stage 3
    //      (real churn: deletes / move-outs) can waste a sampled
    //      slot now.
    //
    //   2. `currents` collapses each candidate to its true latest
    //      observation over its FULL history via LATERAL ... LIMIT 1
    //      (one descent of the (scope, entity, valid_from DESC)
    //      btree per candidate; same ordering keys as the canonical
    //      listFeatures collapse). No `valid_to IS NULL` clause:
    //      data_layer writes never set valid_to, the canonical
    //      collapse ignores it, and pre-collapse it is a latent
    //      resurrection filter. Stage 3 then re-checks tombstone +
    //      envelope + sanity + geo filters against that latest row,
    //      and the tile budget LIMIT is applied AFTER those checks,
    //      so it counts live in-tile features only.
    //
    //   3. `visible_features` filters out null geoms (geometries
    //      that ST_AsMVTGeom couldn't represent at this zoom)
    //      so ST_AsMVT doesn't emit empty feature stubs.
    interface TileRow {
      mvt: Buffer;
    }
    // No pre-simplification: empirically, ST_AsMVTGeom's built-in
    // quantization to the 4096-unit grid handles low-zoom
    // detail-shedding by itself, dropping sub-pixel features as
    // NULL. Pre-running ST_Simplify with any non-trivial
    // tolerance produced triangle artifacts on parcels (small
    // polygons collapsed to their three farthest-apart vertices,
    // making the layer look like a constellation of wedges).
    // The tile_candidates LIMIT below is what actually caps work at
    // low zoom; performance stayed sub-second on the 1.4M-row WV
    // Parcels layer at every zoom from 4 to 14 without
    // pre-simplification.
    // Cap features per tile. 5000 is a sweet spot: enough for a
    // dense rural county to come through whole at z=12; small
    // enough that a state-wide z=6 tile completes well inside the
    // 30s statement_timeout and downstream MVT serialization stays
    // bounded. Layers that are sparse enough to fit in fewer rows
    // are unaffected -- this is a worst-case ceiling, not a floor.
    //
    // A layer's tile settings may lower the cap (never raise it), so
    // the requested value is clamped to the ceiling here, where the
    // SQL is built, rather than trusted from the caller.
    const serverCeiling = await effectiveTileCeiling(this.prisma, SERVER_MAX_FEATURES_PER_TILE);
    const MAX_FEATURES_PER_TILE =
      args.maxFeaturesPerTile !== undefined &&
      Number.isInteger(args.maxFeaturesPerTile) &&
      args.maxFeaturesPerTile >= 1
        ? Math.min(args.maxFeaturesPerTile, serverCeiling)
        : serverCeiling;
    // Row-scope (#40), mirroring listFeatures' candidate_entities CTE
    // exactly. The predicate belongs on the entity's `create`
    // observation, NOT on whichever version this tile happens to
    // touch: filtering the version rows would drop your own feature
    // the moment another grantee edited it, and would leak someone
    // else's feature that you had once edited.
    const ownerCte =
      args.ownRowsOnly !== undefined
        ? Prisma.sql`candidate_entities AS (
            SELECT entity
            FROM observation
            WHERE scope = ${scope}
              AND kind = 'create'
              AND author_sub = ${args.ownRowsOnly.userId}
            ${LATEST_CREATE_ONLY}
          ),`
        : Prisma.empty;
    const ownerFilter =
      args.ownRowsOnly !== undefined
        ? Prisma.sql`AND entity IN (SELECT entity FROM candidate_entities)`
        : Prisma.empty;
    // Label points (tile settings `labelPoints`). One point per line
    // or polygon, computed from the feature's WHOLE stored geometry
    // (EPSG:4326, the layer's CRS) before any tile clipping, so every
    // tile that sees the feature computes the same point:
    //
    //   polygon: ST_PointOnSurface, which is guaranteed to be inside
    //            the polygon (a centroid is not, for a C shape);
    //   line:    the midpoint of the longest part after merging, so a
    //            multi-part road is labelled on its main run.
    //
    // The point is then emitted only in the tile that contains it,
    // tested half-open in Web Mercator (left and top edges in, right
    // and bottom edges out), so a point exactly on a tile edge lands
    // in one tile, not two. Neighbouring tiles that also see the
    // feature compute the same point and leave it out. The work is
    // bounded by `currents`, which already carries the per-tile cap,
    // and it inherits every access filter applied there (geo limit,
    // row scope, where, via), so a label never names a feature the
    // viewer cannot see.
    //
    // `_label_point` marks a feature in the `features` layer whose
    // label point exists and lies inside the Web Mercator world (so
    // exactly one tile emits it). The map labels marked features from
    // the `labels` layer and everything else from the geometry. A
    // point above about 85 degrees latitude, or a degenerate geometry
    // with no point, is not marked, so it keeps its geometry label.
    //
    // A tile whose candidate set reached the feature cap is a sample,
    // not the whole picture: a feature can be cut from the one tile
    // that holds its label point. Such a tile emits no `labels` layer
    // and marks nothing, so the map falls back to geometry labels
    // there, as it did before label points existed.
    //
    // Cost: one point per feature in the tile, computed from the full
    // stored geometry in every tile the feature crosses. Cheap for
    // parcels and roads; heavier for very large polygons. There is no
    // safe prefilter: the flag needs the point in every tile anyway.
    const wantLabels = args.labelPoints === true;
    const tileEnv = Prisma.sql`ST_TileEnvelope(${args.z}::integer, ${args.x}::integer, ${args.y}::integer)`;
    // Half-open world bounds in EPSG:4326, matching the half-open tile
    // test below: a point here falls in exactly one tile at any zoom.
    const MERC_MAX_LAT = 85.0511287798066;
    const labelPrelude = wantLabels
      ? Prisma.sql`
      label_cap AS (
        SELECT count(*) >= ${MAX_FEATURES_PER_TILE} AS hit FROM tile_candidates
      ),
      label_points AS (
        SELECT
          c.entity,
          CASE
            WHEN lp.pt IS NOT NULL
              AND ST_X(lp.pt) >= -180 AND ST_X(lp.pt) < 180
              AND ST_Y(lp.pt) > ${-MERC_MAX_LAT} AND ST_Y(lp.pt) < ${MERC_MAX_LAT}
            THEN ST_Transform(lp.pt, 3857)
          END AS lp3857
        FROM currents c
        CROSS JOIN LATERAL (
          SELECT CASE
            WHEN ST_Dimension(c.geom) = 2 THEN
              ST_PointOnSurface(ST_CollectionExtract(c.geom, 3))
            WHEN ST_Dimension(c.geom) = 1 THEN (
              SELECT ST_LineInterpolatePoint(part.geom, 0.5)
              FROM ST_Dump(ST_LineMerge(ST_CollectionExtract(c.geom, 2))) part
              WHERE GeometryType(part.geom) = 'LINESTRING'
              ORDER BY ST_Length(part.geom) DESC
              LIMIT 1
            )
          END AS pt
        ) lp
        WHERE NOT (SELECT hit FROM label_cap)
      ),`
      : Prisma.empty;
    const labelMarker = wantLabels
      ? Prisma.sql`, (lpj.lp3857 IS NOT NULL) AS _label_point`
      : Prisma.empty;
    const labelJoin = wantLabels
      ? Prisma.sql`LEFT JOIN label_points lpj ON lpj.entity = currents.entity`
      : Prisma.empty;
    const labelCtes = wantLabels
      ? Prisma.sql`,
      label_features AS (
        SELECT
          currents.entity::text AS _global_id,
          ST_AsMVTGeom(lpj.lp3857, ${tileEnv}, 4096, 0, true) AS geom
          ${fieldProjection}
        FROM currents
        JOIN label_points lpj ON lpj.entity = currents.entity
        WHERE lpj.lp3857 IS NOT NULL
          AND ST_X(lpj.lp3857) >= ST_XMin(${tileEnv})
          AND ST_X(lpj.lp3857) <  ST_XMax(${tileEnv})
          AND ST_Y(lpj.lp3857) >  ST_YMin(${tileEnv})
          AND ST_Y(lpj.lp3857) <= ST_YMax(${tileEnv})
      ),
      visible_labels AS (
        SELECT * FROM label_features WHERE geom IS NOT NULL
      )`
      : Prisma.empty;
    // Without labels the statement is exactly what it always was. With
    // them, the two layers are encoded separately and concatenated:
    // an MVT is a protobuf whose layers field repeats, so two encoded
    // tiles back to back are one tile with both layers.
    // A tile that hit its cap also carries a one-point `meta` layer, so the
    // map can tell people to zoom in. Tiles that fit carry no such layer.
    const metaMvt = Prisma.sql`COALESCE((SELECT ST_AsMVT(meta_features, 'meta', 4096, 'geom') FROM meta_features), '\\x'::bytea)`;
    const finalSelect = wantLabels
      ? Prisma.sql`COALESCE((SELECT ST_AsMVT(visible_features, 'features', 4096, 'geom') FROM visible_features), '\\x'::bytea)
          || COALESCE((SELECT ST_AsMVT(visible_labels, 'labels', 4096, 'geom') FROM visible_labels), '\\x'::bytea)
          || ${metaMvt} AS mvt`
      : Prisma.sql`COALESCE((SELECT ST_AsMVT(visible_features, 'features', 4096, 'geom') FROM visible_features), '\\x'::bytea)
          || ${metaMvt} AS mvt`;
    // A line or polygon whose box is under one unit of the tile's 4096 grid
    // in both directions is dropped by ST_AsMVTGeom anyway. Leave it out
    // before the cap, so specks do not take the places of visible shapes.
    // Points have no extent and stay. In degrees (the stored CRS): a grid
    // unit is the same in longitude everywhere, and smaller by cos(latitude)
    // in latitude, so the latitude test uses the tile centre's latitude.
    const gridUnitDeg = 360 / 2 ** args.z / 4096;
    const centreLatRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * (args.y + 0.5)) / 2 ** args.z)));
    const gridUnitDegLat = gridUnitDeg * Math.max(Math.cos(centreLatRad), 0.01);
    const subGridSkip = Prisma.sql`AND (
            ST_Dimension(geom) = 0
            OR (ST_XMax(geom) - ST_XMin(geom)) >= ${gridUnitDeg}::double precision
            OR (ST_YMax(geom) - ST_YMin(geom)) >= ${gridUnitDegLat}::double precision
          )`;
    // The tile's candidate predicate, used by both candidate scans below.
    const candidateWhere = Prisma.sql`
        WHERE scope = ${scope}
          ${ownerFilter}
          AND geom IS NOT NULL
          AND geom && ST_Transform(ST_TileEnvelope(${args.z}::integer, ${args.x}::integer, ${args.y}::integer), 4326)
          -- Sanity-filter out geometries whose bbox spans more
          -- than a degree (~100 km) in either dimension AND that
          -- carry few vertices. Garbage parcels (the case this
          -- filter was originally added for) are typically 4-6
          -- vertex polygons whose bbox accidentally spans a
          -- whole state; rendering them flat-shaded turns into a
          -- cross-state triangle that swamps the layer at low
          -- zoom.
          --
          -- The vertex count gate (ST_NPoints > 50) lets through
          -- legitimately-huge polygons that follow real-world
          -- features: state boundaries, watersheds, ICE
          -- enforcement zones, the 100-mile border buffer.
          -- Real complex polygons carry hundreds-to-millions of
          -- vertices; garbage triangles do not. Without this
          -- exception, an AGO-imported "100 Mile Border Zone"
          -- layer (8743 polygons, some spanning the entire
          -- US-Mexico border) rendered with only the small
          -- in-tile polygons visible, and the user saw "the
          -- majority of polygons don't appear" (#70).
          --
          -- ST_NPoints is a cheap pure-geometry call, on the
          -- same order of magnitude as ST_XMax / ST_XMin, so
          -- this stays effectively free on the index-scan hot
          -- path. Applying it during candidate discovery is safe:
          -- a latest row that passes stage 3 qualifies its own
          -- entity here (any predicate re-checked on the latest
          -- row may prefilter candidates without false negatives).
          AND (
            (ST_XMax(geom) - ST_XMin(geom)) < 1.0
            AND (ST_YMax(geom) - ST_YMin(geom)) < 1.0
            OR ST_NPoints(geom) > 50
          )
          ${filterExtras}
          ${subGridSkip}
    `;
    const rows = await this.prisma.$queryRaw<TileRow[]>`
      WITH ${viaCte ? Prisma.sql`${viaCte},` : Prisma.empty} ${ownerCte}
      -- One more than the cap, so a tile that reaches it is known to be
      -- cut. Which entities it holds does not matter: a tile under the
      -- cap is complete, and a tile over it is redone below.
      tile_probe AS (
        -- Named cand_entity so the predicates re-checked in currents
        -- below see one "entity" column (the latest row's), not two:
        -- an id-list filter on _global_id reads it.
        SELECT entity AS cand_entity
        FROM observation
        ${candidateWhere}
        GROUP BY entity
        LIMIT ${MAX_FEATURES_PER_TILE + 1}
      ),
      tile_over AS (
        SELECT count(*) > ${MAX_FEATURES_PER_TILE} AS hit FROM tile_probe
      ),
      tile_candidates AS (
        (SELECT cand_entity FROM tile_probe
          WHERE NOT (SELECT hit FROM tile_over)
          LIMIT ${MAX_FEATURES_PER_TILE})
        UNION ALL
        -- Over the cap: keep the biggest features (by bounding box of
        -- their newest version in this tile), not an arbitrary set, so a
        -- zoomed-out tile loses the specks and not the large shapes. The
        -- one-time filter keeps this scan from running for a tile that
        -- fits.
        (SELECT entity AS cand_entity
          FROM observation
          ${candidateWhere}
            AND (SELECT hit FROM tile_over)
          GROUP BY entity
          ORDER BY (array_agg(
            (ST_XMax(geom) - ST_XMin(geom)) * (ST_YMax(geom) - ST_YMin(geom))
            ORDER BY valid_from DESC, tx_time DESC, id DESC))[1] DESC, entity
          LIMIT ${MAX_FEATURES_PER_TILE})
      ),
      currents AS (
        SELECT l.entity, l.geom${currentsAttrs}
        FROM tile_candidates cand
        CROSS JOIN LATERAL (
          SELECT entity, geom, kind${currentsAttrs}
          FROM observation
          WHERE scope = ${scope}
            AND entity = cand.cand_entity
          ORDER BY valid_from DESC, tx_time DESC, id DESC
          LIMIT 1
        ) l
        WHERE l.kind <> 'delete'
          AND l.geom IS NOT NULL
          AND l.geom && ST_Transform(ST_TileEnvelope(${args.z}::integer, ${args.x}::integer, ${args.y}::integer), 4326)
          AND (
            (ST_XMax(l.geom) - ST_XMin(l.geom)) < 1.0
            AND (ST_YMax(l.geom) - ST_YMin(l.geom)) < 1.0
            OR ST_NPoints(l.geom) > 50
          )
          AND (
            ST_Dimension(l.geom) = 0
            OR (ST_XMax(l.geom) - ST_XMin(l.geom)) >= ${gridUnitDeg}::double precision
            OR (ST_YMax(l.geom) - ST_YMin(l.geom)) >= ${gridUnitDegLat}::double precision
          )
          ${filterExtras}
        LIMIT ${MAX_FEATURES_PER_TILE}
      ),
      ${labelPrelude}
      tile_features AS (
        SELECT
          currents.entity::text AS _global_id,
          ST_AsMVTGeom(
            ST_Transform(currents.geom, 3857),
            ST_TileEnvelope(${args.z}::integer, ${args.x}::integer, ${args.y}::integer),
            4096,
            64,
            true
          ) AS geom
          ${labelMarker}
          ${fieldProjection}
        FROM currents
        ${labelJoin}
      ),
      visible_features AS (
        SELECT * FROM tile_features WHERE geom IS NOT NULL
      ),
      meta_features AS (
        SELECT
          ST_AsMVTGeom(
            ST_Centroid(ST_TileEnvelope(${args.z}::integer, ${args.x}::integer, ${args.y}::integer)),
            ST_TileEnvelope(${args.z}::integer, ${args.x}::integer, ${args.y}::integer),
            4096,
            64,
            true
          ) AS geom,
          true AS capped
        WHERE (SELECT hit FROM tile_over)
      )
      ${labelCtes}
      SELECT
        ${finalSelect}
    `;
    // Prisma 7's @prisma/adapter-pg returns Postgres `bytea` values
    // as Uint8Array, not Buffer. The previous `raw instanceof Buffer`
    // check was true under Prisma 6's Rust engine (which mapped bytea
    // straight to Buffer) but false under the driver adapter, which
    // silently dropped every successful tile to Buffer.alloc(0) and
    // surfaced as "MVT 200 with empty body, map shows no parcels."
    // Accept any Uint8Array (Buffer is itself a Uint8Array subclass
    // so this covers both adapters) and wrap with Buffer.from() so
    // downstream code that expects Buffer-shaped APIs keeps working.
    const raw = rows[0]?.mvt;
    if (raw instanceof Uint8Array) {
      return Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    }
    return Buffer.alloc(0);
  }

  /**
   * Bulk variant of `writeFeatureDelete`, last writer wins: one batched
   * insert of tombstones. For callers that remove many features at once
   * inside a transaction of their own (a feed refresh).
   */
  async writeFeaturesDelete(
    inputs: DeleteFeatureArgs[],
    db?: Prisma.TransactionClient,
  ): Promise<Array<{ globalId: string; observationId: string }>> {
    if (inputs.length === 0) return [];
    const observations: Observation[] = inputs.map((args) => ({
      scope: this.scope(args.itemId, args.layerId),
      entity: args.globalId,
      kind: 'delete',
      validFrom: new Date(),
      validTo: null,
      attrs: null,
      geom: null,
      author: args.principal,
      source: args.source ?? DEFAULT_SOURCE,
      parents: [],
    }));
    const written = await this.engine.writeMany(observations, db);
    return written.map((obs) => ({
      globalId: obs.entity,
      observationId: requireId(obs.id),
    }));
  }
}

/**
 * Sanitize a JSONB key name so it is safe to embed in a single-quoted
 * SQL literal. Keys flow from the v3 controller after schema-name
 * validation, so this is belt-and-suspenders against an upstream miss.
 * Replaces every character that is not `[a-zA-Z0-9_]` with `_`.
 */
/**
 * True when any top-level attribute VALUE matches the ILIKE pattern.
 * Attribute rows are JSON objects; anything else falls back to the
 * text match so jsonb_each_text never sees a non-object.
 */
function attrValuesIlike(pattern: string): Prisma.Sql {
  return Prisma.sql`(CASE WHEN jsonb_typeof(attrs) = 'object'
    THEN EXISTS (SELECT 1 FROM jsonb_each_text(attrs) kv WHERE kv.value ILIKE ${pattern})
    ELSE attrs::text ILIKE ${pattern} END)`;
}

function sanitizeJsonbKey(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_]/g, '_');
}

function requireId(id: string | undefined): string {
  if (id === undefined) {
    throw new Error('engine returned observation without id');
  }
  return id;
}

/**
 * The SQL that projects one attribute into an MVT tile, typed by its
 * FeatureFieldType. Boolean and date are intentionally string-typed
 * in MVT (MVT itself doesn't have boolean/date wire types; MapLibre
 * compares them as strings), so those stay text. Number fields are
 * cast to numeric so `['>', ['get', 'pop'], 5]` works without
 * coercion warnings, but only when the value parses: an empty string
 * or text left over from before a type change would otherwise fail
 * the whole tile with 22P02. Such a value projects as null, the same
 * guard the aggregates use. Unknown / missing types fall back to
 * text. `name` must already match SAFE_NAME.
 */
export function tileFieldProjection(name: string, type: string | undefined): string {
  if (type === 'number') {
    return `CASE WHEN pg_input_is_valid(attrs->>'${name}', 'numeric') THEN (attrs->>'${name}')::numeric END AS "${name}"`;
  }
  return `(attrs->>'${name}') AS "${name}"`;
}
