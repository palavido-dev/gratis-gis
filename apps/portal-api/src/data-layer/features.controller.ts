// SPDX-License-Identifier: AGPL-3.0-or-later
import { endRepeatOnPhoneRead } from './move-repeat-db.js';
import {
  BadRequestException,
  ConflictException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  Headers,
  HttpException,
  HttpStatus,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  StreamableFile,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import type { Request, Response } from 'express';

import {
  TileCacheAbortedError,
  TileCacheOverloadError,
  matchesIfNoneMatch,
  tileOverloadRetryAfterSeconds,
} from '../engine/tile-cache.service.js';
import { formPhotoQuestionNames, formsForPhotoAppend, parsePhotoAppend } from './form-photo-append.js';
import { assertKeysAttachable } from '../storage/key-ownership.js';
import { requestAbortSignal } from '../common/request-signal.js';
import { parseIntEnv } from '../common/env.js';
import { OrgSlots } from '../common/org-slots.js';
import { onceDrain, streamFeatureCollection } from './feature-stream.js';
import {
  parseAggregateQuery,
  parseVia,
  parseWhere,
  whereFieldNames,
  rejectUnknownAggregateParams,
  type ParsedVia,
} from './aggregate-params.js';

import type { ItemShare, Prisma } from '@prisma/client';
import {
  decodeTileExpressions,
  isEditorItem,
  type FeatureField,
  type FeatureRecord,
  type MapLayerFilter,
  compareRelatedNewestFirst,
  relatedChildLinks,
  type RelatableLayer,
} from '@gratis-gis/shared-types';
import type { GeoJsonGeometry } from '@gratis-gis/engine';

import { CurrentUser } from '../auth/current-user.decorator.js';
import { ExpressionsService } from '../expressions/expressions.service.js';
import type { ItemWithShares } from '../expressions/expression-data.js';
import type { PageGeometryMode, TileComputed } from '../engine/data-layer.js';
import { McpReadable } from '../auth/mcp-decorators.js';
import { PrintReadable } from '../auth/print-readable.decorator.js';
import { AuthSyncService, type AuthUser } from '../auth/auth-sync.service.js';
import { isValidNewFieldName, NEW_NAME_RULE, renameProblem, withFieldRenamed } from './field-rename.js';
import {
  builtListCodes,
  fieldProblem,
  mergeMapping,
  outsideValues,
  planOutsideFixes,
  withPickListEntries,
  PICK_LIST_HARD_LIMIT,
  PICK_LIST_WARN_AT,
  pickListValues,
  planPickList,
  planProblem,
  withFieldPickList,
} from './pick-list-from-values.js';
import { newCalculatedField, withFieldAdded, withFieldRemoved } from './calculate-new-field.js';
import { ItemsService } from '../items/items.service.js';
import { resolveV3LayerAccess } from './layer-access.js';
import {
  SharingService,
  featureScopeFilter,
  type FeatureScope,
} from '../items/sharing.service.js';
import { EditorPolicyService } from '../items/editor-policy.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { resolveClipBoundaryGeometry } from '../items/clip-boundary.js';
import {
  DataLayerFeaturesService,
  PartialRenameException,
  type EngineVia,
  type CascadeScopeResolver,
} from './features.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { AreaOfInterestService } from '../area-of-interest/area-of-interest.service.js';
import {
  csvColumnPlan,
  csvFeatureRow,
  csvHeaderRow,
  type CsvExportOptions,
} from './csv-export.js';
import {
  parseDeltaAfterParam,
  parseDeltaBboxParam,
  parseDeltaLimit,
  parseSinceParam,
  accessFingerprint,
  tagLayerRefusal,
} from './layer-delta.js';
import {
  featureStreamBudget,
  parsePagingParams,
  unpagedFeatureReadAllowed,
} from './feature-paging.js';
import { writeGeoParquetExport } from './geoparquet-export.js';
import { deriveExportFields } from './export-fields.js';
import { extractDependencies } from '../items/dependency-extractor.js';
import { resolveExtraColumns } from './composite-export.js';
import { DuckDbUnavailableError } from '../ingest/parquet-reader.js';
import { calculatedFieldsFor } from './calculated-questions.js';
import { linkedDataCollection } from './data-collection-link.js';
import {
  collectionLayerViewOnly,
  collectionWriteGrant,
  layerViewOnlyError,
  type CollectionOp,
} from './collection-grant.js';
import {
  applyAccuracyRequirement,
  canEditGpsReviewFields,
  gpsReviewFieldNames,
} from './gps-accuracy-flag.js';
import { withEditWindow, type OwnEditWindow } from './own-edit-window.js';
import { assertGeometryFamilies } from './geometry-family.js';
import {
  buildTileJson,
  declaredTileFields,
  layerAttribution,
  parseIncludeParam,
  planTile,
  readTileSettings,
  storedLayerBounds,
  tileCacheControl,
  tileJsonBase,
} from './tile-settings.js';
import { Throttle } from '@nestjs/throttler';
import { TileThrottle } from '../common/tile-throttle.js';
import { isUuidShape } from '../common/uuid-shape.js';
import { answerHashPage, parseHashRequest } from './row-hash-page.js';
import { AllowWhenReadOnly } from '../org-state/allow-when.decorator.js';
import { GuestAllowed } from '../auth/guest-allowed.decorator.js';

class AppendFeatureDto {
  @IsOptional() @IsString() globalId?: string;
  @IsOptional() @IsObject() geometry?: unknown;
  @IsOptional() @IsObject() properties?: Record<string, unknown>;
}

export class CalculateFieldDto {
  @IsString() expression!: string;
  @IsString() outputName!: string;
  // Only these values. Any other scope (a typo such as "selected")
  // used to skip the selection branch and recalculate the whole layer.
  @IsIn(['number', 'string', 'boolean']) outputType!: 'number' | 'string' | 'boolean';
  @IsIn(['all', 'selection']) scope!: 'all' | 'selection';
  @IsOptional() @IsArray() @IsString({ each: true }) selectedIds?: string[];
  @IsOptional() dryRun?: boolean;
  /**
   * Create the destination field on the layer instead of requiring it
   * to exist. Its type follows outputType. Needs the same right as
   * editing the layer's structure.
   */
  @IsOptional() @IsBoolean() createField?: boolean;
  @IsOptional() @IsString() fieldLabel?: string;
}

export class RenameFieldDto {
  @IsString() from!: string;
  @IsString() to!: string;
}

export class PickListFromValuesDto {
  @IsString() field!: string;
  /** The list entries the person confirmed in the preview; a different list now stops the conversion. */
  @IsOptional() @IsArray() @ArrayMaxSize(1000) @IsString({ each: true }) expectedEntries?: string[];
  /** Combine spellings that differ only in case or spaces, rewriting the records that use the others. */
  @IsOptional() @IsBoolean() merge?: boolean;
}

class PickListFixDto {
  @IsString() from!: string;
  @IsOptional() @IsString() to?: string;
  @IsOptional() @IsBoolean() add?: boolean;
}

export class FixPickListOutsideDto {
  @IsString() field!: string;
  @IsArray() @ArrayMaxSize(1000) @ValidateNested({ each: true }) @Type(() => PickListFixDto) fixes!: PickListFixDto[];
}

/** The preview as the screen reads it. */
function pickListPreviewBody(field: string, plan: ReturnType<typeof planPickList>, truncated: boolean) {
  return {
    field,
    groups: plan.groups,
    blankCount: plan.blankCount,
    filledCount: plan.filledCount,
    duplicateGroups: plan.duplicateGroups,
    recordsToMerge: plan.recordsToMerge,
    entriesUnmerged: plan.entriesUnmerged,
    entriesMerged: plan.entriesMerged,
    warnAt: PICK_LIST_WARN_AT,
    hardLimit: PICK_LIST_HARD_LIMIT,
    problemUnmerged: planProblem(plan, false, truncated),
    problemMerged: planProblem(plan, true, truncated),
  };
}

function sameEntries(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const x = [...a].sort();
  const y = [...b].sort();
  return x.every((v, i) => v === y[i]);
}

/** The values are not what the person previewed. Nothing was converted; the new preview is in the body. */
function valuesChanged(preview: ReturnType<typeof pickListPreviewBody>, merged = 0): ConflictException {
  return new ConflictException({
    statusCode: 409,
    error: 'Conflict',
    code: 'values-changed',
    message:
      'The values in this field changed while you were looking. Nothing was converted. Look at the updated list and try again.',
    merged,
    preview,
  });
}

class AppendFeaturesBodyDto {
  @IsArray()
  // Bulk-append cap. Caps adversarial loop-bound: without it a
  // crafted POST with features.length === 10_000_000 would spin
  // through assertGeometriesInsideLimit's per-row Intersects loop
  // and tie up the worker. Real field-app sync flushes ship dozens
  // of rows per request; 5000 leaves a wide margin without leaving
  // an unbounded loop reachable from anonymous traffic.
  @ArrayMaxSize(5000)
  @ValidateNested({ each: true })
  @Type(() => AppendFeatureDto)
  features!: AppendFeatureDto[];
}

class UpdateFeatureBodyDto {
  @IsOptional() @IsObject() geometry?: unknown;
  @IsOptional() @IsObject() properties?: Record<string, unknown>;
  /**
   * Optimistic concurrency, opt in: the `_observation_id` the client
   * read this feature at. When it is no longer the head, 409 with the
   * current feature in the body and nothing written. Absent means
   * last-writer-wins, which is what the web runtime does today.
   */
  @IsOptional() @IsUUID() baseObservationId?: string;
  /**
   * Dry run: validate share, schema, and baseObservationId without
   * writing. Returns `{ ok: true, headObservationId, syncVersion }`
   * or the same 409 a real write would, including a conflict artifact.
   */
  @IsOptional() @IsBoolean() checkOnly?: boolean;
}

/** Photos to append to a record's photo questions: `answers` maps a question to its descriptors. */
class AddFeaturePhotosBodyDto {
  @IsObject() answers!: Record<string, unknown>;
}

/** DELETE takes the same guard; an empty or absent body is fine. */
class DeleteFeatureBodyDto {
  @IsOptional() @IsUUID() baseObservationId?: string;
  /** Dry run; see UpdateFeatureBodyDto.checkOnly. Also reports the
   *  related records the delete would take with it (`related`). */
  @IsOptional() @IsBoolean() checkOnly?: boolean;
  /**
   * Confirms that the feature's related records are deleted with it
   * (the person was shown the count). Without it, a delete that would
   * take related records answers 409 RELATED_RECORDS_EXIST.
   */
  @IsOptional() @IsBoolean() deleteRelated?: boolean;
}

/** Most related records one summary counts before saying "more". */
const RELATED_SUMMARY_MAX = 5000;


/**
 * #196: engine feature ids are entity UUIDs. Anything else can never
 * match a row, and letting it through means the raw query 500s on
 * the uuid cast deep inside the engine. The practical case: a map
 * selection built against a source without stable row ids carries
 * sequential numbers ("4"); the delete/update widgets used to relay
 * those straight into the URL.
 */
const FEATURE_ID_SHAPE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * Above this many rows created by one request, the owner gets one
 * summary notification instead of one per feature.
 */
const CREATED_NOTIFY_SUMMARY_THRESHOLD = 10;

/**
 * GeoParquet exports running at once in this process. Each one opens
 * its own DuckDB (up to 512 MB of native memory) and a staging file,
 * so a handful in parallel could exhaust a replica that also serves
 * tiles. Callers past the limit get a 429 and can retry.
 */
const GEOPARQUET_EXPORT_SLOTS = parseIntEnv('GEOPARQUET_EXPORT_CONCURRENCY', 2, {
  min: 1,
});
let geoParquetExportsRunning = 0;
const geoParquetOrgSlots = new OrgSlots(GEOPARQUET_EXPORT_SLOTS);

/** Stop pulling batches once the client has gone, so the walk and the
 *  DuckDB build do not run on for nobody. Breaking out of the loop
 *  also closes the source iterator and its DB cursor. */
async function* untilAborted<T>(
  source: AsyncIterable<T>,
  signal: AbortSignal | undefined,
): AsyncGenerator<T> {
  for await (const batch of source) {
    if (signal?.aborted) throw new Error('client closed');
    yield batch;
  }
}

function assertFeatureIdShape(featureId: string): void {
  if (!FEATURE_ID_SHAPE.test(featureId)) {
    throw new BadRequestException(
      'That selection does not match a saved feature. Reselect the feature on the map and try again.',
    );
  }
}


const csvExportLog = new Logger('CsvExport');

/**
 * Per-layer feature CRUD for v3 data_layer items.
 *
 * Routes sit under /items/:id/layers/:layerId/... so they live
 * alongside the item-level routes but don't collide with v1/v2's
 * /items/:id/features endpoints.
 *
 * Auth: ItemsService.get() is called at the start of each handler to
 * enforce visibility (throws 403/404 as needed); sharing rights drive
 * read vs write gating via canEdit().
 */

@ApiTags('features', 'v3')
@ApiBearerAuth()
@Controller('items/:id/layers/:layerId')
export class DataLayerFeaturesController {
  constructor(
    private readonly items: ItemsService,
    private readonly sharing: SharingService,
    private readonly v3: DataLayerFeaturesService,
    private readonly prisma: PrismaService,
    private readonly editorPolicy: EditorPolicyService,
    private readonly notifications: NotificationsService,
    private readonly areas: AreaOfInterestService,
    @Optional() private readonly expressions?: ExpressionsService,
    @Optional() private readonly authSync?: AuthSyncService,
  ) {
    // The save of a picked-feature answer asks this (see map-pick-check.ts), so the check uses the access every read here uses.
    this.v3.pickReader = (user, itemId, layerKey, featureId) => this.canReadPickedFeature(user, itemId, layerKey, featureId);
  }

  /**
   * Whether `user` may read one feature of a layer: the layer's read rules (own rows, area limit) applied exactly as a
   * list does. A missing item, layer or feature, a layer the person cannot read, a feature outside their scope and an id
   * that is not an id all give false, so no answer tells them which it was. Any other failure (a database error, a
   * timeout) is thrown: it is not an answer, and the save leaves the pick unmarked.
   */
  private async canReadPickedFeature(user: AuthUser, itemId: string, layerKey: string, featureId: string): Promise<boolean> {
    try {
      const { opts } = await this.buildScopedReadOpts(user, itemId, layerKey, {
        bbox: undefined,
        clip: undefined,
        parentFk: undefined,
        parentId: undefined,
        timeField: undefined,
        timeFrom: undefined,
        timeTo: undefined,
      });
      const found = await this.v3.listFeatures(itemId, layerKey, { ...opts, entity: featureId, limit: 1 });
      return found.features.length > 0;
    } catch (e) {
      if (e instanceof HttpException && [400, 401, 403, 404].includes(e.getStatus())) return false;
      throw e;
    }
  }

  @GuestAllowed()
  @Get('features')
  async listFeatures(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Res() res: Response,
    @Query('bbox') bbox?: string,
    @Query('at') at?: string,
    @Query('clip') clip?: string,
    // #247: parent-FK filter. When `parentFk` + `parentId` are both
    // present, the SELECT is narrowed to rows whose
    // properties->>parentFk equals parentId. Used by the field
    // runtime to list existing related rows under a parent feature.
    @Query('parentFk') parentFk?: string,
    @Query('parentId') parentId?: string,
    // #115 P12: single-feature lookup by stable entity id. The MVT
    // popup path calls /features?entity=<id> after a click to pull
    // full attrs (the tile itself only ships _global_id). Without
    // this, every popup on an MVT layer would fan out to the full
    // layer scan -- on a 1.4M-parcel dataset that's the symptom
    // the user just hit: popup stuck on "Loading...".
    @Query('entity') entity?: string,
    // #58: time-attribute window filter. When `timeField` is set,
    // the engine narrows the result to rows whose attribute falls
    // in [timeFrom, timeTo]. Either bound is optional; only the
    // ones provided are applied. The field is validated against
    // the layer schema before reaching the engine.
    @Query('timeField') timeField?: string,
    @Query('timeFrom') timeFrom?: string,
    @Query('timeTo') timeTo?: string,
    // Keyset pagination (#220). Both absent keeps the historical
    // whole-collection response byte for byte, which is what the map
    // renderer and every existing client depend on.
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
    // The deployment the field runtime reads through. It adds the time
    // left in the caller's own-edit window to each feature (#973).
    @Headers('x-data-collection-id') dataCollectionId?: string,
  ) {
    await this.readFeatures(user, itemId, layerId, res, {
      dataCollectionId,
      bbox,
      at,
      clip,
      parentFk,
      parentId,
      entity,
      timeField,
      timeFrom,
      timeTo,
      limit,
      cursor,
    });
  }

  /**
   * The shared body of `/features` and `/geojson`.
   *
   * Named arguments on purpose: the two routes differ only in which
   * query params they accept, and threading a dozen positional
   * optionals from one handler to the other is how a caller silently
   * ends up passing `bbox` where `entity` was expected the next time
   * a parameter is inserted in the middle.
   */
  private async readFeatures(
    user: AuthUser,
    itemId: string,
    layerId: string,
    res: Response,
    // `| undefined` rather than `?`: under exactOptionalPropertyTypes
    // these come straight off @Query decorators as possibly-undefined
    // values, and an absent param and an explicit undefined mean the
    // same thing here.
    q: {
      bbox: string | undefined;
      at: string | undefined;
      clip: string | undefined;
      parentFk: string | undefined;
      parentId: string | undefined;
      entity?: string | undefined;
      timeField?: string | undefined;
      timeFrom?: string | undefined;
      timeTo?: string | undefined;
      limit: string | undefined;
      cursor: string | undefined;
      dataCollectionId?: string | undefined;
    },
  ) {
    const { at, entity, limit, cursor } = q;
    const editWindow = await this.ownEditWindowForRead(
      user,
      itemId,
      layerId,
      q.dataCollectionId,
    );
    const { opts } = await this.buildScopedReadOpts(user, itemId, layerId, {
      bbox: q.bbox,
      clip: q.clip,
      parentFk: q.parentFk,
      parentId: q.parentId,
      timeField: q.timeField,
      timeFrom: q.timeFrom,
      timeTo: q.timeTo,
    });
    const fullOpts: {
      bbox?: [number, number, number, number];
      at?: string;
      geoLimit?: unknown;
      boundaryClip?: unknown;
      ownRowsOnly?: { userId: string };
      isTable?: boolean;
      parentFkFilter?: { column: string; parentId: string };
      parentFkAnyFilter?: { column: string; parentIds: string[] };
      timeFilter?: { column: string; from?: string; to?: string };
      entity?: string;
    } = { ...opts };
    if (at) fullOpts.at = at;
    if (entity) fullOpts.entity = entity;

    const paging = parsePagingParams(limit, cursor);
    if (paging !== null) {
      // `entity` is a single-feature lookup; paging it is meaningless
      // and quietly ignoring one of the two would surprise the caller.
      if (entity) {
        throw new BadRequestException(
          'Use either a single feature lookup or paging, not both.',
        );
      }
      const page = await this.pagedFeatures(fullOpts, itemId, layerId, paging);
      res.json(
        editWindow
          ? { ...page, features: withEditWindow(page.features, editWindow, user.id) }
          : page,
      );
      return;
    }
    if (entity) {
      // Single-feature lookup: bounded to 0 or 1 features, so buffering
      // it is fine and keeps the exact single-object response shape.
      const one = await this.v3.listFeatures(itemId, layerId, fullOpts);
      res.json(
        editWindow
          ? { ...one, features: withEditWindow(one.features, editWindow, user.id) }
          : one,
      );
      return;
    }
    if (!unpagedFeatureReadAllowed()) {
      throw new BadRequestException(
        'Unpaged feature reads are disabled on this install. Pass limit and cursor, or download the csv or geoparquet export. Nothing was truncated.',
      );
    }
    // Whole-collection read. Stream it rather than buffering up to
    // 100k features and serialising them in one synchronous pass,
    // which could OOM a replica (anonymously, on the public mirror).
    // Same opts the CSV export already streams over.
    res.setHeader(
      'X-Gratis-Export',
      `/api/items/${itemId}/layers/${layerId}/csv`,
    );
    const iterOpts: Parameters<typeof this.v3.iterateFeatures>[2] = {
      ...opts,
    };
    if (at) iterOpts.at = at;
    const batches = this.v3.iterateFeatures(itemId, layerId, iterOpts);
    await streamFeatureCollection(
      res,
      editWindow ? mapBatches(batches, editWindow, user.id) : batches,
      featureStreamBudget('signed-in'),
    );
  }

  /**
   * Serve one keyset page and tell the caller how to ask for the next.
   *
   * `asOf` is echoed into the response and expected back on the
   * following request (as `at`) because the snapshot has to be pinned
   * across the whole walk, not per request: an entity created between
   * two pages whose id sorts below the cursor would otherwise fall in
   * a range already passed and never be returned. The engine's
   * generator pins it internally; over HTTP only the client can.
   */
  private async pagedFeatures(
    fullOpts: {
      at?: string;
      bbox?: [number, number, number, number];
      geoLimit?: unknown;
      boundaryClip?: unknown;
      ownRowsOnly?: { userId: string };
      isTable?: boolean;
      parentFkFilter?: { column: string; parentId: string };
      parentFkAnyFilter?: { column: string; parentIds: string[] };
      timeFilter?: { column: string; from?: string; to?: string };
    },
    itemId: string,
    layerId: string,
    paging: { pageSize: number; after: string | null },
  ) {
    const page = await this.v3.readFeaturePage(itemId, layerId, fullOpts, {
      pageSize: paging.pageSize,
      after: paging.after,
    });
    return {
      type: 'FeatureCollection' as const,
      features: page.features,
      // Foreign members on a FeatureCollection are legal GeoJSON
      // (RFC 7946 section 6.1) and keep a paged response readable by
      // any plain GeoJSON consumer, which a bespoke envelope would
      // not be.
      nextCursor: page.nextCursor,
      asOf: page.asOf.toISOString(),
    };
  }

  /**
   * Resolve the sharing-scoped read options every feature read on
   * this controller applies: bbox parse, per-share geo limit,
   * layer-level boundary clip, own-rows scope, and the validated
   * parent-FK / time-window filters. Extracted from listFeatures so
   * the GeoParquet export iterates under EXACTLY the same scoping
   * as the buffered reads; a filter added here reaches both.
   *
   * Also surfaces the asserted item so callers that need a further
   * permission check (the export's canDownload gate) reuse the row
   * the visibility check already fetched.
   */
  private async buildScopedReadOpts(
    user: AuthUser,
    itemId: string,
    layerId: string,
    q: {
      bbox: string | undefined;
      clip: string | undefined;
      parentFk: string | undefined;
      parentId: string | undefined;
      timeField: string | undefined;
      timeFrom: string | undefined;
      timeTo: string | undefined;
    },
  ): Promise<{
    opts: {
      bbox?: [number, number, number, number];
      geoLimit?: unknown;
      boundaryClip?: unknown;
      ownRowsOnly?: { userId: string };
      isTable?: boolean;
      parentFkFilter?: { column: string; parentId: string };
      parentFkAnyFilter?: { column: string; parentIds: string[] };
      timeFilter?: { column: string; from?: string; to?: string };
    };
    isTable: boolean;
    layer: {
      id: string;
      fields?: Array<{ name: string }>;
      parentFkColumn?: string;
    };
    item: Awaited<ReturnType<ItemsService['get']>>;
  }> {
    const { geoLimit, rowScope, isTable, layer, item, parentClip } =
      await this.assertV3Layer(user, itemId, layerId, 'read', { tableParentClip: true });
    const opts: {
      bbox?: [number, number, number, number];
      geoLimit?: unknown;
      boundaryClip?: unknown;
      ownRowsOnly?: { userId: string };
      isTable?: boolean;
      parentFkAnyFilter?: { column: string; parentIds: string[] };
      parentFkFilter?: { column: string; parentId: string };
      timeFilter?: { column: string; from?: string; to?: string };
    } = {};
    if (isTable) opts.isTable = true;
    if (parentClip) opts.parentFkAnyFilter = parentClip;
    if (q.bbox) {
      const parts = q.bbox.split(',').map(Number);
      if (parts.length === 4 && parts.every((n) => !isNaN(n))) {
        opts.bbox = [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
      }
    }
    if (geoLimit) opts.geoLimit = geoLimit;
    // Layer-level boundary clip (#34). Resolves the geo_boundary
    // item id supplied by the client to its geometry. We bypass
    // per-user authz on the boundary itself: the clip is content
    // scope set by the map author for THIS layer, not access. A
    // viewer who can see the data_layer should see it clipped to
    // the boundary even if they cannot see the boundary item
    // directly. Missing / wrong-type / no-geometry boundary is
    // treated as "no clip" so a deleted boundary cannot silently
    // expand or shrink the result set in unexpected ways.
    if (q.clip) {
      const geom = await this.resolveBoundaryGeometry(user, itemId, q.clip);
      if (geom) opts.boundaryClip = geom;
    }
    if (rowScope === 'own') opts.ownRowsOnly = { userId: user.id };
    // #247 / #268: parent-FK filter. Two-step validation:
    //   1. column name must be a safe identifier (regex) so it can be
    //      embedded in the SQL string literal `properties->>'col'`
    //      without escaping shenanigans.
    //   2. column must be a real attribute on this layer -- either a
    //      user-declared field OR the layer's parentFkColumn (the
    //      relate-back FK that lives alongside fields[] on the v3
    //      layer descriptor, not inside it). Without #2 a typo /
    //      spoofed column never reaches the SQL; without the
    //      parentFkColumn branch the legitimate filter from a
    //      child-of-parent query was silently dropped, which made
    //      the field runtime show every related row under every
    //      parent (#268).
    // parentId is parameterized so any string is fine.
    if (q.parentFk && q.parentId) {
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(q.parentFk)) {
        // Silently drop malformed identifiers rather than 400ing the
        // request -- the runtime might fall back to "show no related
        // rows" gracefully and the worker can still tap Add. Logging
        // this would also be reasonable; for now the silent drop
        // matches how a missing geo_boundary clip is handled above.
      } else if (
        !schemaHasField(layer, q.parentFk) &&
        !layerHasParentFk(layer, q.parentFk)
      ) {
        // Column not on this layer's schema -- same silent-drop
        // rationale as the regex case.
      } else {
        opts.parentFkFilter = { column: q.parentFk, parentId: q.parentId };
      }
    }
    // #58: time-attribute window filter. Validate the column the
    // same way parentFk does: identifier-safe regex AND the field
    // is declared on the layer's schema. Either bound is allowed
    // to be omitted (open-ended window). Empty strings degrade to
    // "not set" so a slider that hasn't dragged its handle yet
    // doesn't accidentally constrain the result.
    if (q.timeField) {
      const safeFrom =
        typeof q.timeFrom === 'string' && q.timeFrom.length > 0
          ? q.timeFrom
          : undefined;
      const safeTo =
        typeof q.timeTo === 'string' && q.timeTo.length > 0
          ? q.timeTo
          : undefined;
      const haveBound = safeFrom !== undefined || safeTo !== undefined;
      // The bounds are cast to timestamptz in SQL; one that is not a
      // date was a 500 for the whole read.
      for (const bound of [safeFrom, safeTo]) {
        if (bound !== undefined && !Number.isFinite(new Date(bound).getTime())) {
          throw new BadRequestException(
            'timeFrom and timeTo must be dates, e.g. 2026-08-01 or 2026-08-01T00:00:00Z.',
          );
        }
      }
      if (haveBound) {
        if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(q.timeField)) {
          // Silently drop. Same rationale as the parentFk path:
          // the runtime should fall back to "no filter" rather
          // than 400ing a request from a slider widget.
        } else if (!schemaHasField(layer, q.timeField)) {
          // Field not on this layer; drop.
        } else {
          opts.timeFilter = {
            column: q.timeField,
            ...(safeFrom !== undefined ? { from: safeFrom } : {}),
            ...(safeTo !== undefined ? { to: safeTo } : {}),
          };
        }
      }
    }
    return { opts, isTable, layer, item };
  }

  /**
   * Mapbox Vector Tile of a single layer at z/x/y (#115 P12).
   *
   * Endpoint shape: GET /items/:id/layers/:layerId/tile/:z/:x/:y.mvt
   *
   * Used by the map page for big data_layers (anything more than a
   * few thousand features). Browser MapLibre fetches per-tile as
   * the user pans/zooms; each tile is small (KB) and the request is
   * bbox-bounded to the tile envelope, so even 1.4M-parcel layers
   * render incrementally at native MapLibre speed instead of
   * choking on one giant GeoJSON payload.
   *
   * Auth + share gates match /geojson: assertV3Layer in 'read' mode
   * resolves the user's effective row scope and geo limit, plus the
   * layer-level boundary clip (?clip=<geo_boundary_id>).
   *
   * The `.mvt` is in the path rather than as a Content-Type negotiation
   * because MapLibre's tile-URL templates don't speak Accept headers
   * and this is the convention every tile server (pg_tileserv,
   * martin, vector tile spec) follows.
   */
  @GuestAllowed()
  @TileThrottle()
  @Get('tile/:z/:x/:y.mvt')
  async tile(
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Param('z') zStr: string,
    @Param('x') xStr: string,
    @Param('y') yStr: string,
    @Query('clip') clip?: string,
    @Query('where') whereRaw?: string,
    @Query('via') viaRaw?: string,
    @Query('include') includeRaw?: string,
    @Query('expr') exprRaw?: string,
  ) {
    const { geoLimit, rowScope, isTable, layer } = await this.assertV3Layer(
      user,
      itemId,
      layerId,
      'read',
    );
    const z = Number(zStr);
    const x = Number(xStr);
    const y = Number(yStr);
    if (
      !Number.isInteger(z) ||
      !Number.isInteger(x) ||
      !Number.isInteger(y) ||
      z < 0 ||
      z > 24 ||
      x < 0 ||
      y < 0 ||
      x >= 2 ** z ||
      y >= 2 ** z
    ) {
      throw new BadRequestException('Invalid tile coordinates.');
    }
    const opts: {
      geoLimit?: unknown;
      boundaryClip?: unknown;
      isTable?: boolean;
      ownRowsOnly?: { userId: string };
      fields?: Array<{ name: string; type?: string }>;
      where?: MapLayerFilter;
      via?: EngineVia;
      maxFeaturesPerTile?: number;
      zoomRange?: { min: number; max: number };
      labelPoints?: boolean;
      computed?: TileComputed;
    } = {};
    if (isTable) opts.isTable = true;
    if (geoLimit) opts.geoLimit = geoLimit;
    // A predicate on the tile itself, so the map can draw a subset a
    // MapLibre expression cannot express.
    //
    // A relate is the case that forced this: it is a semi-join
    // against the keys surviving on a parent layer, and the browser
    // does not have them. Before this, a chart filtering its parent
    // narrowed every widget reading a related source while the map
    // layer drawn from that same source kept every feature, with
    // nothing on screen to say the two disagreed.
    //
    // `where` rides along because the same query gains it for free,
    // and pushing an author's static filter down means the tile
    // carries only the rows the layer actually draws. The reader's
    // transient cross-filter deliberately does NOT come through here:
    // it stays a client-side expression over an already-cached tile,
    // because changing the tile URL on every click would throw the
    // tile cache away and make a click feel slow.
    //
    // Both partition the tile cache, via optsFingerprint. That is the
    // point: two predicates must never share a slot.
    const where = parseWhere(whereRaw);
    assertWhereFields(layer, where);
    if (where) opts.where = where;
    const via = await this.resolveVia(user, parseVia(viaRaw));
    if (via) opts.via = via;
    // #40: the tile has to honour row-scope like /features does. This
    // is the endpoint the map renders from, and it projects every
    // declared field below, so without it a share configured
    // rowScope='own' handed the whole layer to the viewer through the
    // map while /features dutifully withheld it.
    if (rowScope === 'own') opts.ownRowsOnly = { userId: user.id };
    if (clip) {
      const geom = await this.resolveBoundaryGeometry(user, itemId, clip);
      if (geom) opts.boundaryClip = geom;
    }
    // #147: project the layer's declared fields into the tile so
    // labels, popups, and filters have feature properties to read
    // at render time. Without this every {{field}} evaluates to
    // null. Filter to non-system field names; identifier safety is
    // enforced again in the engine.
    //
    // The layer's tile settings then narrow that list (keeping the
    // fields this map says it reads, via `include`), cap the feature
    // count and bound the zoom range. See data-layer/tile-settings.ts.
    const tileSettings = readTileSettings(layer.tiles);
    const plan = planTile({
      declared: declaredTileFields(layer.fields),
      settings: tileSettings,
      include: parseIncludeParam(includeRaw),
      geometryType: layer.geometryType,
    });
    if (Array.isArray(layer.fields)) opts.fields = plan.fields;
    if (plan.maxFeaturesPerTile !== undefined) {
      opts.maxFeaturesPerTile = plan.maxFeaturesPerTile;
    }
    if (plan.zoomRange) opts.zoomRange = plan.zoomRange;
    if (plan.labelPoints) opts.labelPoints = true;
    // Expression fields from the map layer (`expr`): computed into
    // the tile under this viewer's own access to anything they read.
    if (exprRaw) {
      const exprs = decodeTileExpressions(exprRaw);
      if (exprs === null) throw new BadRequestException('Invalid expr parameter.');
      const item = (await this.items.get(user, itemId)) as unknown as ItemWithShares;
      const computed = this.expressions
        ? await this.expressions.tileComputed(user, item, layerId, exprs)
        : null;
      if (computed) opts.computed = computed;
    }
    const cacheControl = tileCacheControl(tileSettings, 'private');
    let mvt: Buffer;
    let etag: string;
    try {
      ({ mvt, etag } = await this.v3.mvtTile(itemId, layerId, z, x, y, {
        ...opts,
        signal: requestAbortSignal(req, res),
      }));
    } catch (e) {
      if (e instanceof TileCacheAbortedError) {
        // The client hung up while this tile waited for a slot: nobody to answer.
        if (!res.writableEnded) res.end();
        return;
      }
      if (e instanceof TileCacheOverloadError) {
        // Concurrency cap saturated. 503 with Retry-After
        // tells the client to back off briefly rather than
        // retry-immediately + amplify the storm.
        res.setHeader('Retry-After', String(tileOverloadRetryAfterSeconds()));
        res.setHeader('Cache-Control', 'no-store');
        res.status(503).end();
        return;
      }
      throw e;
    }
    // If-None-Match revalidation: the client cached this tile and
    // is asking whether the server's copy still matches. Equal
    // ETag -> 304 Not Modified with no body, lets the client reuse
    // its cached buffer with no transfer.
    if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', cacheControl);
      res.status(304).end();
      return;
    }
    res.setHeader('Content-Type', 'application/vnd.mapbox-vector-tile');
    res.setHeader('ETag', etag);
    // Per-tile responses are pure functions of (scope, z, x, y) and
    // the layer's current state. Browser-side caching on a short TTL
    // keeps panning back-and-forth fast without us paying the round-
    // trip every time. The "current state" updates on every write,
    // so we don't want stale tiles for long: a minute is the right
    // balance for an authoring tool. The ETag above lets the
    // browser revalidate cheaply when the TTL elapses.
    //
    // The layer's tile settings may change the max-age, never the
    // `private`: these bytes depend on the viewer's share geo limit and
    // row scope, so no shared cache may keep them.
    res.setHeader('Cache-Control', cacheControl);
    res.end(mvt);
  }

  /**
   * TileJSON 3.0.0 for this layer's vector tiles.
   *
   * Endpoint shape: GET /items/:id/layers/:layerId/tilejson.json
   *
   * Same gate as the tile route it describes (assertV3Layer in 'read'
   * mode), so a viewer who cannot fetch a tile cannot read its field
   * list or extent either. The tile URL is built from PORTAL_BASE_URL,
   * never from the request's Host, and points at the API route, which
   * takes a bearer token (desktop GIS and scripts; the browser map does
   * not need TileJSON). `bounds` is the stored layer extent, and is
   * left out when a geo limit or row scope narrows what this viewer
   * sees, because the whole layer's extent is then more than the
   * viewer may know.
   */
  @GuestAllowed()
  @Get('tilejson.json')
  async tileJson(
    @Res() res: Response,
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
  ) {
    const { geoLimit, rowScope, isTable, layer, item } =
      await this.assertV3Layer(user, itemId, layerId, 'read');
    if (isTable) {
      throw new NotFoundException('A table sublayer has no tiles.');
    }
    const settings = readTileSettings(layer.tiles);
    const plan = planTile({
      declared: declaredTileFields(layer.fields),
      settings,
      geometryType: layer.geometryType,
    });
    const layers = (item.data as { layers?: unknown[] } | null)?.layers ?? [];
    const label = typeof layer.label === 'string' ? layer.label : layer.id;
    const narrowed = Boolean(geoLimit) || rowScope === 'own';
    const doc = buildTileJson({
      name: layers.length > 1 ? `${item.title} / ${label}` : item.title,
      description: item.description,
      tileUrl:
        `${tileJsonBase()}/api/items/${encodeURIComponent(itemId)}` +
        `/layers/${encodeURIComponent(layerId)}/tile/{z}/{x}/{y}.mvt`,
      settings,
      fields: plan.fields,
      bounds: narrowed
        ? null
        : storedLayerBounds(layer.bbox, (item as { bbox?: unknown }).bbox),
      attribution: layerAttribution(layer, item.data),
      labelPoints: plan.labelPoints === true,
    });
    res.setHeader('Cache-Control', 'private, no-cache');
    res.json(doc);
  }

  /**
   * Paged attribute-table read (#115 P13).
   *
   * The map page's attribute-table card calls this once per pan,
   * once per search keystroke, once per sort-header click. Returns
   * attribute rows (NO geometry -- the map already has it) for the
   * given bbox-bounded subset, with a hard cap and truncation
   * flag. With the default "extent only" UX toggle the bbox keeps
   * the result set small even on a 1.4M-parcel layer.
   *
   * Sort: any attribute on the layer schema OR one of
   * `_global_id`, `_edited_at`, `_created_at`. Direction asc|desc.
   *
   * Search (`q`): free-text ILIKE across attribute values. Bbox-
   * bounded; on a fully-unbounded big-layer query it'll be slow
   * but the default UI doesn't trigger that path.
   *
   * `entityIds`: optional explicit set; powers the "Show selected
   * only" toggle. Capped at 1000.
   *
   * `where`: attribute predicate as JSON, the same `MapLayerFilter`
   * the map layer and `/aggregate` take, parsed by the same
   * `parseWhere`. The table sends the active layer's own filter here
   * so it lists what the map draws; without it the two disagreed
   * silently, which is how "Use selection as filter" ended up
   * narrowing the map and leaving the table alone.
   *
   * Response shape:
   *   { features: Array<{ id, properties }>, count, truncated }
   *
   * `truncated: true` means the underlying query had > limit rows
   * and the UI should surface a "Showing 5,000+ rows; zoom in or
   * filter" banner.
   */
  @GuestAllowed()
  @Get('features-page')
  @McpReadable()
  async featuresPage(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Query('bbox') bbox?: string,
    @Query('q') q?: string,
    @Query('sort') sort?: string,
    @Query('dir') dir?: 'asc' | 'desc',
    @Query('limit') limit?: string,
    @Query('entityIds') entityIds?: string,
    @Query('clip') clip?: string,
    @Query('where') where?: string,
    @Query('via') viaRaw?: string,
    @Query('at') at?: string,
    @Query('fields') fieldsRaw?: string,
    @Query('geometry') geometryRaw?: string,
  ) {
    const { geoLimit, rowScope, isTable, layer, parentClip } = await this.assertV3Layer(
      user,
      itemId,
      layerId,
      'read',
      { tableParentClip: true },
    );
    // Two optional trims for callers that pay per byte (an AI assistant
    // reading the page into a context window). Both are validated by
    // name: a misspelled field is a 400 that lists the real ones, not an
    // empty column that reads as "no data".
    const wantedFields = parsePageFields(layer, fieldsRaw);
    const geometryMode = parsePageGeometry(geometryRaw);

    const opts: {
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
      asOf?: Date;
      via?: EngineVia;
      geometry?: PageGeometryMode;
    } = {};
    if (geometryMode) opts.geometry = geometryMode;
    if (parentClip) opts.parentFkAnyFilter = parentClip;
    // #25: the attribute table joins the aggregate and the tile on
    // the relate. Same parse, same parent authorization, same engine
    // shape, so the three reads cannot disagree about what a relate
    // means.
    const via = await this.resolveVia(user, parseVia(viaRaw));
    if (via) opts.via = via;
    // #87: the table sent `at=` from the day the time slider shipped
    // and this endpoint silently dropped it. Reject a malformed
    // instant instead of ignoring it, for the same reason `where`
    // rejects: a silently dropped narrowing is the failure mode this
    // endpoint exists to fix.
    if (at !== undefined && at !== '') {
      const dAt = new Date(String(at));
      if (!Number.isFinite(dAt.getTime())) {
        throw new BadRequestException(
          'at must be an RFC 3339 timestamp, e.g. 2026-08-01T00:00:00Z.',
        );
      }
      opts.asOf = dAt;
    }
    // Rejects a malformed predicate with a 400 rather than dropping
    // it. A silently ignored filter is the failure this endpoint is
    // being changed to fix, so failing to parse one must not
    // reintroduce it by a different route.
    const parsedWhere = parseWhere(where);
    // Same field check as the tile and aggregate routes: a renamed
    // field must be a 400 here too, not a silent zero-row page.
    assertWhereFields(layer, parsedWhere);
    if (parsedWhere) opts.where = parsedWhere;
    if (isTable) opts.isTable = true;
    if (rowScope === 'own') opts.ownRowsOnly = { userId: user.id };
    if (bbox) {
      const parts = bbox.split(',').map(Number);
      if (parts.length === 4 && parts.every((n) => !isNaN(n))) {
        opts.bbox = [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
      }
    }
    if (q) opts.q = q;
    // Whitelist sort column against the layer schema + the two
    // synthetic columns we support. Unknown columns silently fall
    // back to default (entity order) -- matches how parentFk
    // validation handles bad columns elsewhere in this controller.
    if (sort) {
      const SYNTHETIC = new Set(['_global_id', '_edited_at', '_created_at']);
      if (SYNTHETIC.has(sort) || schemaHasField(layer, sort)) {
        opts.sort = sort;
      }
    }
    if (dir === 'asc' || dir === 'desc') opts.dir = dir;
    if (limit) {
      const n = Number(limit);
      if (Number.isFinite(n) && n > 0) {
        opts.limit = Math.min(Math.max(Math.floor(n), 1), 5000);
      }
    }
    if (entityIds) {
      const ids = entityIds
        .split(',')
        .map((s) => s.trim())
        .filter((s) => /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(s))
        .slice(0, 1000);
      if (ids.length > 0) opts.entityIds = ids;
    }
    if (geoLimit) opts.geoLimit = geoLimit;
    if (clip) {
      const geom = await this.resolveBoundaryGeometry(user, itemId, clip);
      if (geom) opts.boundaryClip = geom;
    }
    const page = await this.v3.pageFeatures(itemId, layerId, opts);
    return wantedFields ? pickPageFields(page, wantedFields) : page;
  }

  /**
   * Row hashes for the whole layer, for a move to GratisGIS to check its copy (row hash spec, version 2).
   * One keyset page of `{ id, attr, geom }` per call. The person must be able to read every row: a share
   * with an own-rows limit or an area limit is refused, because a hash list of part of a layer would read
   * as a complete answer. `limit=0` returns the field list alone. Pages echo `asOf` and `syncVersion`; the
   * caller sends the same `asOf` back with `after` and stops when `syncVersion` changes.
   */
  // A full keyset query per page. A move of a million rows asks for a few hundred pages, so the limit sits
  // well above that and well below a loop.
  @Throttle({ default: { ttl: 60_000, limit: 1200 } })
  @Get('row-hashes')
  async rowHashes(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Query() query: Record<string, string | undefined>,
  ) {
    const { geoLimit, rowScope, isTable, layer } = await this.assertV3Layer(user, itemId, layerId, 'read');
    if (geoLimit !== null && geoLimit !== undefined) {
      throw new ForbiddenException('Row hashes need access to the whole layer. Your access is limited to an area.');
    }
    if (rowScope !== 'all') {
      throw new ForbiddenException('Row hashes need access to the whole layer. Your access is limited to your own rows.');
    }
    const request = parseHashRequest(layer as never, query, isUuidShape);
    const asOf = request.asOf ?? new Date();
    const page =
      request.limit === 0
        ? { rows: [], nextCursor: null }
        : await this.v3.readHashPage(itemId, layerId, {
            fieldNames: request.hashed.map((f) => f.name),
            withGeometry: !isTable,
            after: request.after,
            pageSize: request.limit,
            asOf,
          });
    return answerHashPage({
      request,
      hasGeometry: !isTable,
      syncVersion: (layer as { syncVersion?: number }).syncVersion ?? 0,
      asOf,
      page,
    });
  }

  /**
   * The shapes of up to 100 named rows at full precision, for the shape check of a move to GratisGIS (the rows whose shape hashes differ).
   * The same access as the row hashes: the whole layer, so a share with an own-rows or area limit is refused. Nothing is rounded or simplified
   * (15 decimals, the answer says so), and a stored shape with Z or M values says so and is still given in two dimensions, so the caller can
   * refuse it. Read only.
   */
  @Throttle({ default: { ttl: 60_000, limit: 1200 } })
  @Header('X-Content-Type-Options', 'nosniff')
  @Get('row-shapes')
  async rowShapes(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Query('ids') idsRaw: string | undefined,
    @Query('asOf') asOfRaw: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const { geoLimit, rowScope, isTable, layer } = await this.assertV3Layer(user, itemId, layerId, 'read');
    if (geoLimit !== null && geoLimit !== undefined) {
      throw new ForbiddenException('Row shapes need access to the whole layer. Your access is limited to an area.');
    }
    if (rowScope !== 'all') {
      throw new ForbiddenException('Row shapes need access to the whole layer. Your access is limited to your own rows.');
    }
    if (isTable) throw new BadRequestException('A table has no shapes.');
    const ids = (idsRaw ?? '').split(',').map((s) => s.trim()).filter((s) => s.length > 0);
    if (ids.length === 0) throw new BadRequestException('ids must name at least one row.');
    if (ids.length > ROW_SHAPES_MAX) throw new BadRequestException(`ids names more than ${ROW_SHAPES_MAX} rows.`);
    if (!ids.every((i) => isUuidShape(i))) throw new BadRequestException('ids must be row ids.');
    let asOf = new Date();
    if (asOfRaw !== undefined && asOfRaw !== '') {
      asOf = new Date(asOfRaw);
      if (!Number.isFinite(asOf.getTime())) throw new BadRequestException('asOf must be an RFC 3339 timestamp.');
    }
    // A full call holds a few hundred MiB until its answer has been written out, so only a few run at once on a server, a few for one organization, and one person runs one at a time.
    // The place is freed when the answer has been written out or the response closes (the caller left), once; an error before that frees it at once.
    if (
      shapesRunning >= ROW_SHAPES_MAX_CONCURRENT ||
      shapesOrgs.atShare(user.orgId) ||
      shapesUsers.has(user.id)
    ) {
      res.setHeader('Retry-After', '5');
      throw new HttpException({ statusCode: 429, message: 'The server is busy reading shapes. Try again in a few seconds.' }, 429);
    }
    // A caller who has already gone never gets a place, because "close" would never fire for them.
    if (res.destroyed || res.writableEnded) throw new HttpException({ statusCode: 499, message: 'The caller has gone.' }, 499);
    shapesRunning++;
    shapesOrgs.take(user.orgId);
    shapesUsers.add(user.id);
    let freed = false;
    let workDone = false;
    let closed = false;
    let holdTimer: NodeJS.Timeout | undefined;
    const free = (): void => {
      if (freed) return;
      freed = true;
      if (holdTimer) clearTimeout(holdTimer);
      shapesUsers.delete(user.id);
      shapesRunning--;
      shapesOrgs.release(user.orgId);
    };
    // The place is freed only when the work has finished AND the response has closed, so a caller who drops during the query cannot start another while it still runs.
    res.once('close', () => {
      closed = true;
      if (workDone) free();
    });
    // The answer has been handed to the connection: nothing is held any more, so the place does not wait for the caller to hang up.
    res.once('finish', () => {
      if (workDone) free();
    });
    try {
      const found = await this.v3.readShapes(itemId, layerId, { ids, asOf });
      const byId = new Map(found.map((f) => [f.id.toLowerCase(), f] as const));
      // The geometry text from PostGIS is already JSON: it is spliced into the answer, not parsed and written out again, which would hold it three times over.
      const shapes = ids.map((id) => {
        const f = byId.get(id.toLowerCase());
        if (!f) return JSON.stringify({ id, found: false, hasShape: false, hasZ: false, hasM: false, tooLarge: false, notSent: false, geometry: null });
        const zm = f.zmFlag ?? 0;
        const head = JSON.stringify({
          id: f.id,
          found: true,
          // A shape that was not sent (too large, or the call was full) still exists: hasShape says so, geometry is null.
          hasShape: f.geometry !== null || f.tooLarge || f.notSent,
          tooLarge: f.tooLarge,
          notSent: f.notSent,
          hasZ: zm === 2 || zm === 3,
          hasM: zm === 1 || zm === 3,
        });
        return `${head.slice(0, -1)},"geometry":${f.geometry ?? 'null'}}`;
      });
      const text =
        JSON.stringify({
          asOf: asOf.toISOString(),
          syncVersion: (layer as { syncVersion?: number }).syncVersion ?? 0,
          coordinateSystem: 'EPSG:4326',
          decimals: 15,
          simplified: false,
        }).slice(0, -1) + `,"shapes":[${shapes.join(',')}]}`;
      // Sent as a file of type application/json, so the text goes out exactly as built and is never read as a page.
      // A reader who never finishes would hold the place for good: the response is cut after a while, which closes it and frees the place.
      workDone = true;
      if (closed) free();
      else {
        holdTimer = setTimeout(() => res.destroy(), ROW_SHAPES_HOLD_MS);
        holdTimer.unref();
      }
      return new StreamableFile(Buffer.from(text, 'utf8'), { type: 'application/json' });
    } catch (err) {
      // No answer is being held after an error, so the place is freed at once.
      workDone = true;
      free();
      throw err;
    }
  }

  /**
   * Grouped aggregate read for dashboard widgets.
   *
   * `?agg=count`, `?agg=sum:acres&groupBy=status`, optionally
   * bbox-bounded and clipped. Returns one row per group (top-N by the
   * first aggregate when capped) or a single row when ungrouped.
   *
   * This exists so a chart or indicator does not have to download the
   * layer to count it, and, more importantly, so the number it shows
   * is the CALLER'S number: assertV3Layer resolves the same geo limit
   * and row scope every other read on this controller uses, and both
   * pass through to the engine. Client-side aggregation over a full
   * export cannot do that, which is why this is the primary path and
   * the whole-layer fetch is only a small-layer fallback.
   */
  @GuestAllowed()
  // A dashboard that follows the map sends one request per widget on
  // every pan, so this route gets a wider limit than the 300 a minute
  // default (#1492 follow-up). Answers are cached and small.
  @Throttle({ default: { ttl: 60_000, limit: 1500 } })
  @Get('aggregate')
  @McpReadable()
  async aggregate(
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Query('clip') clip?: string,
  ): Promise<void> {
    rejectUnknownAggregateParams(Object.keys(req.query));
    const parsed = parseAggregateQuery(req.query as Record<string, unknown>);
    const { geoLimit, rowScope, layer } = await this.assertV3Layer(
      user,
      itemId,
      layerId,
      'read',
    );
    // Group keys and aggregate fields must name real columns. An
    // unknown name would otherwise aggregate a JSONB miss: every row
    // NULL, a confidently wrong zero on the dashboard.
    for (const name of [
      ...parsed.groupBy,
      ...parsed.aggs
        .flatMap((a) => [a.field, a.weight])
        .filter((f): f is string => !!f),
      // Filter fields get the same treatment. A predicate on a
      // misspelled column matches nothing, and "0 of 625" reads as a
      // finding rather than as a typo.
      ...whereFieldNames(parsed.where),
      ...(parsed.via ? [parsed.via.myField] : []),
      // The binned field too. A misspelled one would produce a single
      // NULL bucket, which renders as one unlabelled bar: a histogram
      // that looks like a finding rather than like a typo.
      ...(parsed.bin ? [parsed.bin.field] : []),
    ]) {
      if (!schemaHasField(layer, name)) {
        throw new BadRequestException(unknownFieldMessage(layer, name));
      }
    }

    const via = await this.resolveVia(user, parsed.via);
    const areaOfInterestId = await this.areas.touch(parsed.areaId);
    const opts: {
      groupBy?: string[];
      groupLoose?: boolean;
      aggs: typeof parsed.aggs;
      bbox?: [number, number, number, number];
      geoLimit?: unknown;
      boundaryClip?: unknown;
      areaOfInterestId?: string;
      ownRowsOnly?: { userId: string };
      where?: typeof parsed.where;
      via?: EngineVia;
      bin?: typeof parsed.bin;
      limit?: number;
      asOf?: Date;
      signal?: AbortSignal;
    } = { aggs: parsed.aggs, signal: requestAbortSignal(req, res) };
    if (parsed.groupBy.length > 0) opts.groupBy = parsed.groupBy;
    if (parsed.groupLoose) opts.groupLoose = true;
    if (parsed.bbox) opts.bbox = parsed.bbox;
    if (parsed.where) opts.where = parsed.where;
    if (via) opts.via = via;
    if (parsed.bin) opts.bin = parsed.bin;
    if (parsed.limit !== undefined) opts.limit = parsed.limit;
    if (parsed.asOf !== undefined) opts.asOf = parsed.asOf;
    if (areaOfInterestId) opts.areaOfInterestId = areaOfInterestId;
    if (geoLimit) opts.geoLimit = geoLimit;
    if (rowScope === 'own') opts.ownRowsOnly = { userId: user.id };
    if (clip) {
      const geom = await this.resolveBoundaryGeometry(user, itemId, clip);
      if (geom) opts.boundaryClip = geom;
    }
    let result: Awaited<ReturnType<typeof this.v3.aggregateFeatures>>;
    try {
      result = await this.v3.aggregateFeatures(itemId, layerId, opts);
    } catch (e) {
      if (e instanceof TileCacheAbortedError) {
        // The client hung up while this was queued. There is nobody to
        // answer and nothing went wrong, so no status and no log line;
        // ending the already-closed response just releases it.
        if (!res.writableEnded) res.end();
        return;
      }
      if (e instanceof TileCacheOverloadError) {
        // The aggregate lane's waiting list is full. Same shape as the
        // tile path: 503 with Retry-After so the dashboard backs off
        // for a beat instead of amplifying the storm.
        res.setHeader('Retry-After', String(tileOverloadRetryAfterSeconds()));
        res.setHeader('Cache-Control', 'no-store');
        res.status(503).end();
        return;
      }
      throw e;
    }
    res.json(result);
  }

  /**
   * Attribute search for the map / app search bar.
   *
   * Distinct from /features-page (which the attribute table uses):
   * that one is bbox-bounded and strips geometry, so it can't find an
   * off-screen feature or tell the caller where it is. This searches
   * the whole layer and returns a representative point + envelope per
   * hit so picking a result can fly to and highlight it.
   *
   * `q`: the free-text query. Empty returns an empty result set.
   * `fields`: comma-separated attribute names to scope the match to
   *   (the layer author's configured searchable fields). Each is
   *   whitelisted against the layer schema before it reaches the
   *   engine, so an arbitrary key can't be injected. Omitted means
   *   match across every attribute.
   * `limit`: hard cap, defaulted and clamped engine-side.
   * `clip`: optional geo_boundary item id, same layer-author content
   *   clip the other reads honor.
   * `exact`: `1` for scan to find. `q` is then a whole barcode value
   *   and `fields` (required) its barcode questions; each must equal
   *   it, ignoring case, spaces at the ends and the UPC-A / EAN-13
   *   form. The Android app and later iOS use it to find an asset on
   *   a collection that is not downloaded.
   *
   * Read access, the share's geo-limit, and its row-scope are all
   * enforced by assertV3Layer + the engine filters, identical to
   * /features-page.
   *
   * This comment previously claimed the opposite, that "row-scoping
   * governs who can edit a row, not whether a reader can find it".
   * That was wrong and it was load-bearing: four read endpoints
   * enforced row-scope and four (this one among them) did not, and
   * the permissive ones won because they returned the same data. The
   * schema docstring ("only sees / edits"), effectiveRowScope
   * computing with action='read', the existence of editRowScope
   * (whose entire purpose is read=all with edit=own), and the UX
   * checklist entry "bob sees only his own features" all say reads
   * are scoped. Do not reintroduce the exemption.
   */
  @GuestAllowed()
  @Get('features-search')
  @McpReadable()
  async featuresSearch(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Query('q') q?: string,
    @Query('fields') fields?: string,
    @Query('limit') limit?: string,
    @Query('clip') clip?: string,
    @Query('exact') exact?: string,
  ) {
    const { geoLimit, rowScope, layer } = await this.assertV3Layer(
      user,
      itemId,
      layerId,
      'read',
    );
    const text = (q ?? '').trim();
    if (text.length === 0) return { results: [], truncated: false };

    const opts: {
      q: string;
      fields?: string[];
      limit?: number;
      geoLimit?: unknown;
      boundaryClip?: unknown;
      ownRowsOnly?: { userId: string };
      exact?: boolean;
    } = { q: text };
    if (rowScope === 'own') opts.ownRowsOnly = { userId: user.id };
    // Scan to find: `q` is a whole barcode value and `fields` its barcode
    // questions, matched whole (case, end spaces and UPC/EAN form ignored).
    if (exact === '1' || exact === 'true') opts.exact = true;

    if (fields) {
      const wanted = fields
        .split(',')
        .map((f) => f.trim())
        .filter((f) => f.length > 0 && schemaHasField(layer, f));
      if (wanted.length > 0) opts.fields = wanted;
    }
    if (limit) {
      const n = Number(limit);
      if (Number.isFinite(n) && n > 0) {
        opts.limit = Math.min(Math.max(Math.floor(n), 1), 50);
      }
    }
    if (geoLimit) opts.geoLimit = geoLimit;
    if (clip) {
      const geom = await this.resolveBoundaryGeometry(user, itemId, clip);
      if (geom) opts.boundaryClip = geom;
    }
    return this.v3.searchFeatures(itemId, layerId, opts);
  }

  /**
   * #30: union bbox of the named features.  Powers the
   * AttributeTable's "Zoom to selected" button in server-paged
   * mode (where /features-page strips geometry from the response,
   * so the client cannot compute a bbox locally).  Returns null
   * when none of the requested ids have geometry; the client
   * surfaces a friendly "no extent" message instead of zooming.
   */
  @GuestAllowed()
  @Get('selection-extent')
  async selectionExtent(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Query('entityIds') entityIds?: string,
    @Query('clip') clip?: string,
  ): Promise<{ bbox: [number, number, number, number] | null }> {
    const { geoLimit, rowScope } = await this.assertV3Layer(
      user,
      itemId,
      layerId,
      'read',
    );
    if (!entityIds) return { bbox: null };
    const ids = entityIds
      .split(',')
      .map((s) => s.trim())
      .filter((s) =>
        /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(
          s,
        ),
      )
      .slice(0, 1000);
    if (ids.length === 0) return { bbox: null };
    const opts: {
      entityIds: string[];
      geoLimit?: unknown;
      boundaryClip?: unknown;
      ownRowsOnly?: { userId: string };
    } = { entityIds: ids };
    // Without this a scoped viewer could pass ids they cannot read and
    // get back a bbox covering them. An extent leaks location even
    // though it carries no attributes.
    if (rowScope === 'own') opts.ownRowsOnly = { userId: user.id };
    if (geoLimit) opts.geoLimit = geoLimit;
    if (clip) {
      const geom = await this.resolveBoundaryGeometry(user, itemId, clip);
      if (geom) opts.boundaryClip = geom;
    }
    const bbox = await this.v3.selectionExtent(itemId, layerId, opts);
    return { bbox };
  }

  /**
   * #77: union bbox of the rows a predicate keeps.  Powers "zoom to
   * the filtered features": a filter pick narrows the page, and the
   * map flies to where the surviving rows are.  Takes the same
   * `where` / `via` / `at` vocabulary as features-page, through the
   * same parent authorization, so the extent describes exactly the
   * rows the widgets counted.  Returns { bbox: null } when nothing
   * matches or nothing has geometry.
   */
  @GuestAllowed()
  @Get('filtered-extent')
  async filteredExtent(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Query('where') where?: string,
    @Query('via') viaRaw?: string,
    @Query('at') at?: string,
    @Query('clip') clip?: string,
  ): Promise<{ bbox: [number, number, number, number] | null }> {
    const { geoLimit, rowScope, layer } = await this.assertV3Layer(
      user,
      itemId,
      layerId,
      'read',
    );
    const opts: {
      where?: MapLayerFilter;
      via?: EngineVia;
      geoLimit?: unknown;
      boundaryClip?: unknown;
      ownRowsOnly?: { userId: string };
      asOf?: Date;
    } = {};
    const parsedWhere = parseWhere(where);
    assertWhereFields(layer, parsedWhere);
    if (parsedWhere) opts.where = parsedWhere;
    const via = await this.resolveVia(user, parseVia(viaRaw));
    if (via) opts.via = via;
    if (at !== undefined && at !== '') {
      const dAt = new Date(String(at));
      if (!Number.isFinite(dAt.getTime())) {
        throw new BadRequestException(
          'at must be an RFC 3339 timestamp, e.g. 2026-08-01T00:00:00Z.',
        );
      }
      opts.asOf = dAt;
    }
    // Same leak reasoning as selection-extent: a bbox reveals
    // location, so the caller's row scope and geo limit apply.
    if (rowScope === 'own') opts.ownRowsOnly = { userId: user.id };
    if (geoLimit) opts.geoLimit = geoLimit;
    if (clip) {
      const geom = await this.resolveBoundaryGeometry(user, itemId, clip);
      if (geom) opts.boundaryClip = geom;
    }
    const bbox = await this.v3.filteredExtent(itemId, layerId, opts);
    return { bbox };
  }

  /**
   * Observation-log delta for field / QGIS sync (R1-layer-delta-sync).
   *
   * `GET .../delta?since=N` returns every observation stamped with
   * syncVersion > N under the caller's share geo limit and row scope,
   * including delete tombstones, ordered by (syncVersion, tx_time, id).
   * Cap with `limit` (default 1000, max 10000). When `truncated` is
   * true the response carries `nextSince` and `nextAfter`; call again
   * with `since=nextSince&after=nextAfter` until `truncated` is false,
   * then store the response `syncVersion` as the next `since`. Do not
   * advance `since` to the last change's syncVersion without `after`:
   * one write batch shares one syncVersion and can span pages.
   * Optional `bbox=w,s,e,n` limits the changes to an area the same way
   * the share geo limit does: a feature that leaves the area arrives
   * as a delete, one that was never in it is not sent. Keep the same
   * bbox for every page of a walk.
   * Protocol: docs/sync-protocol.md.
   */
  @GuestAllowed()
  @Get('delta')
  async delta(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Query('since') sinceParam?: string,
    @Query('limit') limitParam?: string,
    @Query('after') afterParam?: string,
    @Query('bbox') bboxParam?: string,
    @Query('access') accessParam?: string,
  ) {
    const since = parseSinceParam(sinceParam);
    const limit = parseDeltaLimit(limitParam);
    const after = parseDeltaAfterParam(afterParam);
    const bbox = parseDeltaBboxParam(bboxParam);
    // tableParentClip: a child table under an area-limited share is read
    // through its parent features inside the area, as the other reads are.
    const { geoLimit, rowScope, isTable, parentClip } = await this.assertV3Layer(
      user,
      itemId,
      layerId,
      'read',
      { tableParentClip: true },
    );
    // A change feed read is how a phone keeps a copy: the layer can no longer be copied over again.
    await endRepeatOnPhoneRead(this.prisma, itemId, layerId);
    return this.v3.listDelta(itemId, layerId, since, {
      limit,
      ...(after !== undefined ? { after } : {}),
      ...(geoLimit ? { geoLimit: geoLimit as GeoJsonGeometry } : {}),
      ...(bbox ? { bbox } : {}),
      ...(rowScope === 'own'
        ? { ownRowsOnly: true, userId: user.id }
        : {}),
      ...(isTable ? { isTable: true } : {}),
      ...(parentClip ? { parentFkAnyFilter: parentClip } : {}),
      // Asked for by a client that keeps a copy of a layer it reads by its own access (see accessFingerprint).
      ...(accessParam === 'fingerprint'
        ? {
            accessFingerprint: accessFingerprint({
              ...(geoLimit ? { geoLimit } : {}),
              ...(rowScope === 'own' ? { ownRowsUserId: user.id } : {}),
              ...(parentClip ? { parentIds: parentClip.parentIds } : {}),
            }),
          }
        : {}),
    });
  }

  /** GeoJSON view of a single layer: the map editor's overlay source
   *  hits this per-layer URL for v3 items, the same way v2 items use
   *  /items/:id/geojson. */
  @Get('geojson')
  @McpReadable()
  // The server-side print reads layer data here (print-read-credential.ts).
  @GuestAllowed()
  @PrintReadable()
  async geojson(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Res() res: Response,
    @Query('bbox') bbox?: string,
    @Query('at') at?: string,
    @Query('clip') clip?: string,
    @Query('parentFk') parentFk?: string,
    @Query('parentId') parentId?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    await this.readFeatures(user, itemId, layerId, res, {
      bbox,
      at,
      clip,
      parentFk,
      parentId,
      limit,
      cursor,
    });
  }

  /**
   * CSV export of a single layer (#107). Same read scoping as
   * /geojson, plus the download-tier gate (#32): as of the
   * consistency pass that followed the GeoParquet export (#174),
   * every attachment-download endpoint on this controller requires
   * SharingService.canDownload, while /geojson stays read-gated
   * because it is the map renderer's overlay source, not a
   * download.
   *
   * For multi_select fields, the canonical jsonb-array storage gets
   * flattened to a comma-joined RFC-4180 quoted cell so downstream
   * AGO / Survey123 / Excel consumers see the format they expect
   * without us polluting internal storage with the AGO shape.
   *
   * Geometry columns are emitted alongside attributes: lon/lat for
   * point layers, WKT for everything else, attribute-only for
   * table-mode sublayers. Suppress all geometry columns with
   * ?geometry=none.
   *
   * Returns Content-Disposition: attachment so the browser saves
   * the response with a sensible filename instead of trying to
   * render text/csv inline.
   */
  @Get('csv')
  async csv(
    @Res() res: Response,
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Query('bbox') bbox?: string,
    @Query('at') at?: string,
    @Query('clip') clip?: string,
    @Query('parentFk') parentFk?: string,
    @Query('parentId') parentId?: string,
    @Query('geometry') geometry?: 'none' | 'wkt' | 'lonlat' | 'auto',
  ) {
    // Visibility + download gate and scoped read opts BEFORE any feature
    // read, same as /geoparquet. buildScopedReadOpts applies bbox, clip,
    // geo limits, own-rows scope, and parentFk in one place.
    const { opts, isTable, layer, item } = await this.buildScopedReadOpts(
      user,
      itemId,
      layerId,
      {
        bbox,
        clip,
        parentFk,
        parentId,
        timeField: undefined,
        timeFrom: undefined,
        timeTo: undefined,
      },
    );
    const withShares = item as typeof item & { shares?: ItemShare[] };
    if (!this.sharing.canDownload(user, item, withShares.shares ?? [])) {
      throw new ForbiddenException(
        'This layer is shared with you as view only. Downloading the data requires a share with download permission.',
      );
    }

    const iterOpts: Parameters<typeof this.v3.iterateFeatures>[2] = {
      ...opts,
    };
    if (at) iterOpts.at = at;

    const fields = await this.exportFields(layer, () =>
      this.v3.iterateFeatures(itemId, layerId, iterOpts),
    );

    // Geometry-mode opts. `auto` (default) uses lon/lat for point layers
    // and WKT for everything else; explicit modes force the shape.
    // Table-mode sublayers always omit geometry. isPoint comes from the
    // declared geometry type rather than sniffing a feature, because the
    // stream has no first feature to peek at.
    const csvOpts: CsvExportOptions = {};
    if (isTable || geometry === 'none') {
      csvOpts.includeGeometry = false;
    } else if (geometry === 'wkt') {
      csvOpts.emitWkt = true;
      csvOpts.emitLonLat = false;
    } else if (geometry === 'lonlat') {
      csvOpts.emitWkt = false;
      csvOpts.emitLonLat = true;
    }
    const isPoint =
      (layer as { geometryType?: string } | undefined)?.geometryType ===
      'point';
    // Pull the first page BEFORE any header is sent, as
    // streamFeatureCollection does, so a bad `at`, a bad filter or a
    // failed first read is a real error response and not a 200 with
    // only a header row (which reads as "the layer was empty").
    const batches = this.v3.iterateFeatures(itemId, layerId, iterOpts);
    const iterator = batches[Symbol.asyncIterator]();
    let step = await iterator.next();

    // Consent, name, address and grid answers have no declared field;
    // columns for them come from the form(s) that write to this layer, and
    // from answers whose question is gone (every page is read for them
    // before the header, with the export's own access limits), so records
    // already collected export too. A failure here is logged, never
    // silent, and does not stop the export.
    try {
      const extra = await resolveExtraColumns({
        prisma: this.prisma,
        orgId: item.orgId,
        itemId,
        layerKey: layerId,
        declared: fields.map((f) => f.name),
        reservedHeaders: [...fields.map((f) => f.label || f.name), 'geometry_lon', 'geometry_lat', 'geometry_wkt'],
        mapItemIds: (data) => extractDependencies({ type: 'map', data }).itemIds,
        batches: () => this.v3.iterateFeatures(itemId, layerId, iterOpts),
        log: (m) => csvExportLog.warn(`${itemId}/${layerId}: ${m}`),
      });
      if (extra.length > 0) csvOpts.extraColumns = extra;
    } catch (err) {
      csvExportLog.error(
        `${itemId}/${layerId}: the consent, name and address columns were left out of this export: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    const plan = csvColumnPlan(fields, csvOpts, isPoint);

    const filenameStem = layerId.replace(/[^\w.-]+/g, '_');
    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader(
      'content-disposition',
      `attachment; filename="${filenameStem}.csv"`,
    );

    // Stream over the keyset iterator, one page at a time, so the whole
    // layer is exported rather than the first 100k rows. The old path
    // buffered listFeatures (capped, in-memory) and silently truncated:
    // a CSV that looked complete but was missing most of a large layer.
    // The CRLF-joined body is identical to featuresToCsv.
    try {
      res.write(csvHeaderRow(plan));
      while (!step.done) {
        if (res.destroyed) throw new Error('client closed');
        let chunk = '';
        for (const feat of step.value as FeatureRecord[]) {
          chunk += '\r\n' + csvFeatureRow(feat, plan);
        }
        // Honour socket backpressure. The DB cursor will always
        // outrun a slow WAN client, so without awaiting drain the
        // difference buffers in the response's writable queue and, on
        // a large layer, reconverges on the whole file in memory,
        // undoing the point of streaming.
        if (chunk && !res.write(chunk)) {
          await onceDrain(res);
        }
        step = await iterator.next();
      }
      res.end();
    } catch {
      // Headers are already out, so the error cannot become an HTTP
      // status. A CSV has no closing marker, so ending the body
      // normally would hand the user a clean-looking file that stops
      // part way. Destroying the socket makes the download fail
      // visibly instead.
      res.destroy();
      try {
        await iterator.return?.(undefined);
      } catch {
        /* best effort */
      }
    }
  }

  /**
   * GeoParquet export of a single layer (#174, export side).
   *
   * Same read scoping as /csv and /geojson (share geo limits,
   * boundary clip, own-rows scope, bbox / at / parentFk params) but
   * with a gate the older exports lacked at first: the caller must
   * hold the DOWNLOAD tier, not just read. SharingService.canDownload
   * has described that tier since #32 and the item payload has
   * surfaced it to clients; this route was the first enforcer, and
   * /csv now shares the gate (consistency decision after #174).
   * /geojson stays read-gated on purpose: it is the map renderer's
   * overlay source, and download-gating it would blank maps for
   * view-only users.
   *
   * Unlike /csv this endpoint does NOT buffer the layer through
   * listFeatures (whose 100k default cap silently truncates big
   * layers). It walks the engine's keyset iterator so every current
   * feature lands in the file, streams the rows into DuckDB, and
   * COPYs to parquet with the spatial extension loaded, which
   * writes real GeoParquet `geo` metadata. Table-mode sublayers
   * export as plain parquet (attributes only), mirroring the CSV
   * geometry omission.
   *
   * The file is staged under a mkdtemp dir (cleaned in finally) and
   * streamed to the response with a Content-Disposition attachment
   * name derived from the item title + layer name.
   */
  @Get('geoparquet')
  async geoparquet(
    @Res() res: Response,
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Query('bbox') bbox?: string,
    @Query('at') at?: string,
    @Query('clip') clip?: string,
    @Query('parentFk') parentFk?: string,
    @Query('parentId') parentId?: string,
  ) {
    const { opts, isTable, layer, item } = await this.buildScopedReadOpts(
      user,
      itemId,
      layerId,
      {
        bbox,
        clip,
        parentFk,
        parentId,
        timeField: undefined,
        timeFrom: undefined,
        timeTo: undefined,
      },
    );

    // Download-tier gate (#32): bulk extract requires more than
    // view. Owners, org admins, and public / org items pass (same
    // scope as canRead there); an explicit share must carry the
    // download, edit, or admin permission. 403, not 404: the caller
    // already proved they can read the item, so existence is not a
    // secret.
    const withShares = item as typeof item & { shares?: ItemShare[] };
    if (!this.sharing.canDownload(user, item, withShares.shares ?? [])) {
      throw new ForbiddenException(
        'This layer is shared with you as view only. Downloading the data requires a share with download permission.',
      );
    }

    const iterOpts: {
      bbox?: [number, number, number, number];
      at?: string;
      geoLimit?: unknown;
      boundaryClip?: unknown;
      ownRowsOnly?: { userId: string };
      isTable?: boolean;
      parentFkFilter?: { column: string; parentId: string };
      parentFkAnyFilter?: { column: string; parentIds: string[] };
      timeFilter?: { column: string; from?: string; to?: string };
    } = { ...opts };
    if (at) iterOpts.at = at;

    const signal = res.req ? requestAbortSignal(res.req, res) : undefined;
    if (geoParquetExportsRunning >= GEOPARQUET_EXPORT_SLOTS) {
      res.setHeader('Retry-After', '30');
      throw new HttpException(
        'Other exports are running on the server right now. Try again in a minute.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (geoParquetOrgSlots.atShare(user.orgId)) {
      res.setHeader('Retry-After', '30');
      throw new HttpException(
        'Your organization has its share of exports running. Try again in a minute.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    geoParquetExportsRunning += 1;
    geoParquetOrgSlots.take(user.orgId);

    // mkdtemp: atomic + 0700, same rationale as the ingest temp
    // dirs (CodeQL js/insecure-temporary-file).
    let workDir: string | undefined;
    try {
      const fields = await this.exportFields(layer, () =>
        untilAborted(this.v3.iterateFeatures(itemId, layerId, iterOpts), signal),
      );
      workDir = await mkdtemp(join(tmpdir(), 'gg-export-'));
      let result: { path: string; rows: number };
      try {
        result = await writeGeoParquetExport({
          workDir,
          fields,
          includeGeometry: !isTable,
          batches: untilAborted(
            this.v3.iterateFeatures(itemId, layerId, iterOpts),
            signal,
          ),
        });
      } catch (err) {
        // Same mapping IngestService applies on the import side: a
        // missing binding / extension is an operator problem, not a
        // request problem.
        if (err instanceof DuckDbUnavailableError) {
          throw new InternalServerErrorException(err.message);
        }
        throw err;
      }

      const filenameStem = exportFilenameStem(item, layerId);
      // application/vnd.apache.parquet is the IANA-registered type;
      // the BFF forwards Content-Type and (as of this change)
      // Content-Disposition verbatim, so the browser sees both.
      res.setHeader('content-type', 'application/vnd.apache.parquet');
      res.setHeader(
        'content-disposition',
        `attachment; filename="${filenameStem}.parquet"`,
      );
      try {
        await pipeline(createReadStream(result.path), res);
      } catch {
        // Headers are already gone once streaming starts, so a
        // client abort / socket error cannot become an HTTP error
        // response. pipeline() has destroyed both streams; the
        // finally below still removes the temp dir.
      }
    } finally {
      geoParquetExportsRunning -= 1;
      geoParquetOrgSlots.release(user.orgId);
      if (workDir) {
        await rm(workDir, { recursive: true, force: true }).catch(() => {
          // Best-effort cleanup; a leaked temp dir is not worth
          // failing the response over.
        });
      }
    }
  }

  /**
   * Look up a geo_boundary item by id and return its geometry. Used
   * by the layer-level clip path (#34). The clip is layer content
   * scope, not access (see the docstring on
   * MapLayer.boundaryFilterItemId in shared-types). The rule for which
   * boundaries apply lives in resolveClipBoundaryGeometry, shared with
   * the item-level GeoJSON read. Null means "no clip applied".
   */
  private async resolveBoundaryGeometry(
    user: AuthUser,
    layerItemId: string,
    boundaryItemId: string,
  ): Promise<unknown | null> {
    return resolveClipBoundaryGeometry(
      { prisma: this.prisma, sharing: this.sharing },
      user,
      { id: layerItemId },
      boundaryItemId,
    );
  }

  /**
   * #82: assert every supplied geometry intersects the caller's
   * effective geo limit. ST_Intersects (not ST_Within) so a line /
   * polygon that crosses the boundary is accepted -- the read clip
   * trims the visible result to the inside. Throws 422 with a
   * structured payload that includes the offending row indices so
   * the field-app sync flush can flag them in the queue without
   * reparsing free-form messages. No-op when the caller is owner /
   * admin / unscoped (geoLimit = null) and for table-mode sublayers
   * that don't carry a geom column.
   */
  private async assertGeometriesInsideLimit(
    geoLimit: unknown | null,
    isTable: boolean,
    geoms: Array<unknown | null | undefined>,
  ): Promise<void> {
    if (!geoLimit || isTable) return;
    if (geoms.length === 0) return;
    // Filter to indices that have a geometry to check; absent /
    // null geometries pass (a write with no geom can't violate a
    // spatial limit -- editors of attribute-only fields hit this).
    const candidates: Array<{ index: number; geom: unknown }> = [];
    const offending: number[] = [];
    for (let i = 0; i < geoms.length; i++) {
      const g = geoms[i];
      if (!g || typeof g !== 'object') continue;
      // A malformed geometry would make ST_GeomFromGeoJSON raise and
      // fail the whole request with a 500. Report it as outside the
      // limit instead, with its index like any other offending row.
      if (looksLikeGeoJsonGeometry(g)) candidates.push({ index: i, geom: g });
      else offending.push(i);
    }
    if (candidates.length > 0) {
      // One round trip for the whole batch. One query per feature
      // meant 5,000 sequential queries for a large offline flush, each
      // re-parsing the limit polygon.
      const limitJson = JSON.stringify(geoLimit);
      const rows = await this.prisma.$queryRaw<Array<{ ord: number }>>`
        WITH lim AS (
          SELECT ST_SetSRID(ST_GeomFromGeoJSON(${limitJson}::text), 4326) AS g
        )
        SELECT c.ord::int AS ord
        FROM unnest(${candidates.map((c) => JSON.stringify(c.geom))}::text[])
          WITH ORDINALITY AS c(geom, ord), lim
        WHERE ST_Intersects(
          ST_SetSRID(ST_GeomFromGeoJSON(c.geom), 4326),
          lim.g
        ) IS NOT TRUE
      `;
      for (const r of rows) {
        const c = candidates[Number(r.ord) - 1];
        if (c) offending.push(c.index);
      }
      offending.sort((a, b) => a - b);
    }
    if (offending.length > 0) {
      throw new UnprocessableEntityException({
        message:
          offending.length === 1
            ? "This feature is outside the area you're allowed to edit. Move the feature inside the boundary or ask the layer owner to grant access to a wider area."
            : `${offending.length} features are outside the area you're allowed to edit. Move them inside the boundary or ask the layer owner to grant access to a wider area.`,
        code: 'feature_outside_write_scope',
        offendingIndices: offending,
      });
    }
  }

  /**
   * Append features to a sublayer.
   *
   * Idempotency: a feature that carries a client-supplied `globalId`
   * is created at most once. When a live entity with that id already
   * exists in the layer, the row is NOT re-inserted; the response
   * counts it under `deduplicated` and its id still appears in
   * `globalIds`, so a client retrying after a network blip can treat
   * the 201 as "my feature exists" either way. Enforced in SQL under
   * an advisory lock (see writeFeaturesCreateIdempotent), not by
   * convention. `inserted` counts rows actually written, which also
   * gates the creation notifications below so a retry cannot
   * double-notify.
   *
   * Response: { inserted, deduplicated, globalIds } with `globalIds`
   * order-aligned to the request features.
   */
  @GuestAllowed()
  @Post('features')
  async append(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Body() body: AppendFeaturesBodyDto,
    @Headers('x-editor-id') editorId?: string,
    @Headers('x-data-collection-id') dataCollectionId?: string,
  ) {
    const { isTable, geoLimit, layer } = await this.assertV3Layer(
      user,
      itemId,
      layerId,
      'write',
      { collection: { id: dataCollectionId, op: 'create' }, addOnly: true },
    );
    // A Point posted to a polygon layer used to be stored as is.
    assertGeometryFamilies(
      layer.geometryType,
      body.features.map((f) => f.geometry),
    );
    await this.assertGeometriesInsideLimit(
      geoLimit,
      isTable,
      body.features.map((f) => f.geometry),
    );
    if (editorId) {
      await this.editorPolicy.assertAllows({
        user,
        editorId,
        dataLayerId: itemId,
        layerKey: layerId,
        op: 'create',
      });
    }
    // A data collection with a GPS accuracy requirement flags points
    // that fell short of it. Looked up only when the request names one.
    let toInsert = body.features;
    if (dataCollectionId && !editorId) {
      const dc = await linkedDataCollection(
        this.prisma,
        this.items,
        user,
        dataCollectionId,
        itemId,
      ).catch(() => null);
      if (dc?.requiredAccuracyM != null) {
        toInsert = applyAccuracyRequirement(
          (layer.fields ?? []) as FeatureField[],
          body.features,
          dc.requiredAccuracyM,
        );
      }
    }
    const roundComputed = await calculatedFieldsFor(this.prisma, this.items, user, dataCollectionId, itemId, layerId);
    const { insertedIndices, ...result } = await this.v3.insertFeatures(
      itemId,
      layerId,
      toInsert,
      user,
      { isTable, ...(roundComputed.length > 0 ? { roundComputed } : {}) },
    );
    // Notify only for rows this request actually wrote. A retried
    // batch carries rows that already exist; notifying for the whole
    // body sent the owner one email per feature again on every retry.
    const created: AppendFeatureDto[] = insertedIndices.map((i) => {
      const f = body.features[i]!;
      const id = result.globalIds[i] ?? f.globalId;
      return id !== undefined ? { ...f, globalId: id } : f;
    });
    // Fire editor_feature_created when this insert came through an
    // editor (#128). Notifies the editor item's owner so authors who
    // build a data-collection editor get told when submissions land,
    // matching the Survey123 "send me an email per response" gap.
    // Per-target configurable recipient lists land in a follow-up;
    // for v1 the editor owner is the only recipient. Fire-and-forget
    // so a notify error never rolls back the user's POST.
    if (editorId && result.inserted > 0) {
      void this.notifyEditorFeatureCreated({
        editorId,
        dataLayerId: itemId,
        layerKey: layerId,
        features: created,
        creator: user,
      });
    }
    // Same fan-out for the field-deployment write path. The runtime
    // sends an x-data-collection-id header (mirroring x-editor-id).
    // Both headers are mutually exclusive in practice -- a single
    // request comes from one surface or the other. We notify the
    // data_collection's owner per inserted feature so field-team
    // managers get the same "an edit just landed" signal Editor
    // owners do.
    if (
      dataCollectionId &&
      !editorId &&
      result.inserted > 0
    ) {
      void this.notifyDataCollectionFeatureCreated({
        dataCollectionId,
        dataLayerId: itemId,
        layerKey: layerId,
        features: created,
        creator: user,
      });
    }
    return result;
  }

  /**
   * Export columns for a layer. Declared fields when the layer has
   * any; otherwise one extra pass over the same rows to find the keys
   * the features carry, so a schema-less layer does not export as
   * geometry only (06-16).
   */
  private async exportFields(
    layer: { fields?: unknown } | undefined,
    rows: () => AsyncIterable<Array<{ properties?: unknown }>>,
  ): Promise<FeatureField[]> {
    const declared = (layer?.fields ?? []) as FeatureField[];
    if (declared.length > 0) return declared;
    return deriveExportFields(rows());
  }

  /**
   * Helper for the editor_feature_created notification fan-out.
   * Resolves the editor item, the data_layer title, and a best-
   * effort summary string from the first non-empty user-field value
   * of the (first) submitted feature. Notifies the editor's owner.
   */
  private async notifyEditorFeatureCreated(args: {
    editorId: string;
    dataLayerId: string;
    layerKey: string;
    features: AppendFeatureDto[];
    creator: AuthUser;
  }): Promise<void> {
    try {
      const editor = await this.prisma.item.findFirst({
        where: { id: args.editorId },
        select: { id: true, title: true, ownerId: true, type: true, data: true },
      });
      // #258: accept both legacy type='editor' and migrated
      // type='web_app' + data.template='editor'.
      if (!editor || !isEditorItem(editor)) return;
      const dataLayer = await this.prisma.item.findFirst({
        where: { id: args.dataLayerId },
        select: { title: true },
      });
      const dataLayerTitle = dataLayer?.title ?? args.layerKey;
      const creatorRow = await this.prisma.user.findFirst({
        where: { id: args.creator.id },
        select: { fullName: true, username: true },
      });
      const createdByName =
        creatorRow?.fullName || creatorRow?.username || 'Someone';
      await this.sendCreatedNotifications(
        editor.ownerId,
        'editor_feature_created',
        {
          editorId: editor.id,
          editorTitle: editor.title,
          dataLayerId: args.dataLayerId,
          dataLayerTitle,
          layerKey: args.layerKey,
          createdByName,
        },
        args.features,
      );
    } catch (err) {
      // Notify errors are non-fatal -- the feature already landed.
      // Pinned to debug because a misconfigured editor would
      // otherwise spam the api logs on every collection.
      // eslint-disable-next-line no-console
      console.warn(
        `editor_feature_created notify failed: ${
          err instanceof Error ? err.message : err
        }`,
      );
    }
  }

  /**
   * Sends the "feature created" notification for the rows one request
   * inserted. Up to CREATED_NOTIFY_SUMMARY_THRESHOLD rows get one
   * notification each, as before. Above that the owner gets a single
   * summary carrying the count, so one bulk POST (up to 5,000 rows)
   * cannot queue thousands of emails and get the SMTP sender blocked.
   */
  private async sendCreatedNotifications(
    recipientId: string,
    type: 'editor_feature_created' | 'data_collection_feature_created',
    base: Record<string, string>,
    features: AppendFeatureDto[],
  ): Promise<void> {
    if (features.length === 0) return;
    const idOf = (f: AppendFeatureDto): string =>
      typeof f.globalId === 'string' ? f.globalId : '';
    if (features.length > CREATED_NOTIFY_SUMMARY_THRESHOLD) {
      const first = features[0]!;
      await this.notifications.notify(recipientId, type, {
        ...base,
        featureId: idOf(first),
        featureCount: features.length,
        summary: `${features.length} new features`,
      });
      return;
    }
    for (const f of features) {
      await this.notifications.notify(recipientId, type, {
        ...base,
        featureId: idOf(f),
        summary: pickFeatureSummary(f.properties),
      });
    }
  }

  /**
   * Helper for the data_collection_feature_created notification
   * fan-out (#229). Same shape as notifyEditorFeatureCreated above
   * but keys on the data_collection item id from the
   * x-data-collection-id header. Notifies the deployment owner per
   * inserted feature. Per-deployment recipient lists are a Phase B
   * extension.
   */
  private async notifyDataCollectionFeatureCreated(args: {
    dataCollectionId: string;
    dataLayerId: string;
    layerKey: string;
    features: AppendFeatureDto[];
    creator: AuthUser;
  }): Promise<void> {
    try {
      const dc = await linkedDataCollection(
        this.prisma,
        this.items,
        args.creator,
        args.dataCollectionId,
        args.dataLayerId,
      );
      if (!dc) return;
      const dataLayer = await this.prisma.item.findFirst({
        where: { id: args.dataLayerId },
        select: { title: true },
      });
      const dataLayerTitle = dataLayer?.title ?? args.layerKey;
      const creatorRow = await this.prisma.user.findFirst({
        where: { id: args.creator.id },
        select: { fullName: true, username: true },
      });
      const createdByName =
        creatorRow?.fullName || creatorRow?.username || 'Someone';
      await this.sendCreatedNotifications(
        dc.ownerId,
        'data_collection_feature_created',
        {
          dataCollectionId: dc.id,
          dataCollectionTitle: dc.title,
          dataLayerId: args.dataLayerId,
          dataLayerTitle,
          layerKey: args.layerKey,
          createdByName,
        },
        args.features,
      );
    } catch (err) {
      // Same swallow rationale as the editor variant: notify errors
      // are non-fatal because the feature already landed.
      // eslint-disable-next-line no-console
      console.warn(
        `data_collection_feature_created notify failed: ${
          err instanceof Error ? err.message : err
        }`,
      );
    }
  }

  /**
   * #83: Calculate Field on the attribute table.  Bulk-evaluate an
   * expression against scoped features and append one `update`
   * observation per row.  Dry-run mode returns the same shape with
   * appliedRows=0 and a 5-row preview so the UI can show a
   * confirm-before-applying dialog.
   *
   * Scoped via the `scope` field on the body:
   *   - 'all'        every feature in the sublayer (capped server-side)
   *   - 'selection'  only the entity ids in selectedIds
   *
   * Permissions: write access on the layer; row-scope shares are
   * respected via ownRowsOnly.
   */
  @Post('features/calculate-field')
  async calculateField(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Body() body: CalculateFieldDto,
  ) {
    const { scope, isTable, item, layer } = await this.assertV3Layer(
      user,
      itemId,
      layerId,
      'write',
    );
    // The GPS review columns record how a point was captured; only the
    // layer's owner and admins may rewrite them in bulk.
    if (
      !canEditGpsReviewFields(user, item) &&
      gpsReviewFieldNames((layer.fields ?? []) as FeatureField[]).has(
        body.outputName,
      )
    ) {
      throw new ForbiddenException(
        'The GPS accuracy columns can be changed in bulk only by the layer owner or an admin.',
      );
    }
    const run = (extra: { dryRun: boolean; virtualField?: FeatureField }) =>
      this.v3.calculateField({
        itemId,
        orgId: item.orgId,
        layerId,
        expression: body.expression,
        outputName: body.outputName,
        outputType: body.outputType,
        scope: body.scope,
        ...(body.selectedIds ? { selectedIds: body.selectedIds } : {}),
        dryRun: extra.dryRun,
        user,
        shareScope: featureScopeFilter(scope),
        isTable,
        ...(extra.virtualField ? { virtualField: extra.virtualField } : {}),
      });
    if (body.createField !== true) {
      return run({ dryRun: body.dryRun === true });
    }

    // Destination is a new field. Check and preview first, so a bad
    // expression or name never touches the schema; only then add the
    // field (through the item update, which enforces who may change
    // structure) and write the values. If the write fails, take the
    // field back out so no empty column is left behind.
    if ((layer.fields ?? []).some((f) => f.name === body.outputName)) {
      throw new BadRequestException(
        `This layer already has a field called "${body.outputName}". Pick it as the destination instead.`,
      );
    }
    const field = newCalculatedField(body.outputName, body.outputType, body.fieldLabel);
    const preview = await run({ dryRun: true, virtualField: field });
    if (body.dryRun === true) return preview;
    if (preview.totalRows > 0 && preview.errors >= preview.totalRows) {
      throw new BadRequestException(
        'The expression failed on every row, so the new field was not created.',
      );
    }
    await this.items.update(user, itemId, {
      data: withFieldAdded(item.data, layerId, field) as Prisma.InputJsonValue,
    });
    try {
      return await run({ dryRun: false });
    } catch (err) {
      const fresh = await this.items.get(user, itemId);
      await this.items
        .update(user, itemId, {
          data: withFieldRemoved(fresh.data, layerId, field.name) as Prisma.InputJsonValue,
        })
        .catch(() => undefined);
      throw err;
    }
  }

  /**
   * Rename a field: the layer's schema and every stored value move to
   * the new name together, so nothing is left under a name the layer
   * no longer declares. The schema change goes through the item update
   * (which decides who may change structure) before any row is
   * touched, and is put back if the rows cannot be rewritten.
   */
  @Post('features/rename-field')
  async renameField(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Body() body: RenameFieldDto,
  ) {
    // A rename changes the layer's schema: owner or org admin only.
    await this.items.assertCanConfigure(user, itemId);
    const { isTable, item, layer, scope } = await this.assertV3Layer(user, itemId, layerId, 'write');
    // A rename rewrites every row of the layer, so it is for people whose
    // write access is not limited to their own rows or to an area.
    if (scope.rowScope === 'own' || scope.geoLimit) {
      throw new ForbiddenException(
        'Renaming a field changes every row, so it needs unrestricted edit access to the layer.',
      );
    }
    const layerFields = layer.fields ?? [];
    // A save that stopped partway leaves the new name in the schema and
    // some rows under the old one; the same request then finishes the job.
    if (!isValidNewFieldName(body.to) || !isValidNewFieldName(body.from.replace(/^_+/, 'x'))) {
      throw new BadRequestException(NEW_NAME_RULE);
    }
    const resuming =
      layerFields.some((f) => f.name === body.to) && !layerFields.some((f) => f.name === body.from);
    if (!resuming) {
      const problem = renameProblem(layerFields, body.from, body.to);
      if (problem) throw new BadRequestException(problem);
      if (gpsReviewFieldNames(layerFields as FeatureField[]).has(body.from)) {
        throw new BadRequestException('The GPS accuracy columns cannot be renamed.');
      }
      if (layer.parentFkColumn === body.from) {
        throw new BadRequestException('This field links the table to its parent and cannot be renamed.');
      }
      await this.items.update(user, itemId, {
        data: withFieldRenamed(item.data, layerId, body.from, body.to) as Prisma.InputJsonValue,
      });
    }
    try {
      const moved = await this.v3.renameFieldValues({
        itemId,
        layerId,
        from: body.from,
        to: body.to,
        user,
        isTable,
        keepExisting: resuming,
      });
      // Only once the values have moved: the schema change above is put
      // back when they cannot, and anything already pointed at the new
      // name would then be left pointing at nothing.
      const references = await this.items
        .renameFieldInReferences(user, {
          itemId,
          layerId,
          from: body.from,
          to: body.to,
          onlyLayer: ((item.data as { layers?: unknown[] } | null)?.layers ?? []).length === 1,
        })
        .catch(() => null);
      await this.items
        .renameFieldInRuleSources(user, { sourceTitle: item.title, from: body.from, to: body.to })
        .catch(() => 0);
      return { ...moved, references };
    } catch (err) {
      // Once any row has moved the new name has to stay: putting the
      // old schema back would hide the values already moved.
      if (!resuming && !(err instanceof PartialRenameException)) {
        const fresh = await this.items.get(user, itemId);
        await this.items
          .update(user, itemId, {
            data: withFieldRenamed(fresh.data, layerId, body.to, body.from) as Prisma.InputJsonValue,
          })
          .catch(() => undefined);
      }
      throw err;
    }
  }

  /**
   * What "Convert to pick list" would do to a text field: its different values with counts, spellings that
   * differ only in case or spaces, and whether a list can be built. Writes nothing.
   */
  @Post('features/pick-list-preview')
  async pickListPreview(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Body() body: PickListFromValuesDto,
  ) {
    const { plan, truncated } = await this.pickListPlanFor(user, itemId, layerId, body.field);
    return pickListPreviewBody(body.field, plan, truncated);
  }

  /**
   * Turn a text field's existing values into its pick list. With `merge`, spellings that differ only in case
   * or spaces are first rewritten to one spelling, row by row through the normal update path (history, sync and
   * restore to a time see each change). The values are counted again once the rewrite is done and right before
   * the schema changes; if they are not what the person previewed, nothing is converted and the new preview
   * comes back (409, code `values-changed`). The schema change is last, so a stop partway leaves tidier values
   * and no list, never a list that records break; running it again finishes.
   */
  @Post('features/convert-to-pick-list')
  async convertToPickList(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Body() body: PickListFromValuesDto,
  ) {
    const merge = body.merge === true;
    const { plan, truncated, item, isTable } = await this.pickListPlanFor(user, itemId, layerId, body.field);
    const problem = planProblem(plan, merge, truncated);
    if (problem) throw new BadRequestException(problem);
    const wanted = pickListValues(plan, merge);
    // What the person confirmed. A client that sends it must see the same list; one that does not gets the
    // list as it is now (an API call has no preview to compare with).
    if (body.expectedEntries !== undefined && !sameEntries(body.expectedEntries, wanted.map((v) => v.code))) {
      throw valuesChanged(pickListPreviewBody(body.field, plan, truncated));
    }
    let merged = 0;
    if (merge && plan.recordsToMerge > 0) {
      const done = await this.v3.rewriteFieldText({
        itemId,
        layerId,
        field: body.field,
        mapping: mergeMapping(plan),
        user,
        isTable,
      });
      merged = done.rewritten;
    }
    // Count again, after the rewrite: a value saved since the preview (a phone syncing, someone typing) has to
    // be in the list or the person has to see it first.
    const recount = await this.pickListPlanFor(user, itemId, layerId, body.field);
    const values = pickListValues(recount.plan, merge);
    if (!sameEntries(wanted.map((v) => v.code), values.map((v) => v.code)) || (merge && recount.plan.recordsToMerge > 0)) {
      throw valuesChanged(pickListPreviewBody(body.field, recount.plan, recount.truncated), merged);
    }
    const again = planProblem(recount.plan, merge, recount.truncated);
    if (again) throw new BadRequestException(again);
    // Read the item again: another person may have edited the schema while the rows were rewritten.
    const fresh = await this.items.get(user, itemId);
    const freshLayer = ((fresh.data as { layers?: Array<{ id?: string; fields?: FeatureField[] }> } | null)?.layers ?? []).find(
      (l) => l.id === layerId,
    );
    const stillOk = freshLayer ? fieldProblem(freshLayer, body.field) : 'This layer no longer exists.';
    if (stillOk) throw new ConflictException(stillOk);
    await this.items.update(user, itemId, {
      data: withFieldPickList(fresh.data ?? item.data, layerId, body.field, values) as Prisma.InputJsonValue,
    });
    return { field: body.field, entries: values.length, merged, blankCount: recount.plan.blankCount };
  }

  /**
   * Values a list built from existing values does not have: the records a phone sent with a value off the
   * list, or typed before the list existed on an older form copy. For the screen that lets the owner fix them.
   */
  @Post('features/pick-list-outside')
  async pickListOutside(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Body() body: PickListFromValuesDto,
  ) {
    const { codes, rows, truncated } = await this.builtListValues(user, itemId, layerId, body.field);
    const outside = outsideValues(codes, rows);
    return {
      field: body.field,
      entries: codes,
      outside,
      records: outside.reduce((n, o) => n + o.count, 0),
      truncated,
    };
  }

  /**
   * Fix values off a list built from existing values: each is rewritten to an entry already on the list, or
   * added to the list as a new entry. The rows are rewritten through the normal update path, which also clears
   * their review flag; added entries are saved last.
   */
  @Post('features/fix-pick-list-outside')
  async fixPickListOutside(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Body() body: FixPickListOutsideDto,
  ) {
    const { codes, rows, isTable, item } = await this.builtListValues(user, itemId, layerId, body.field);
    const outside = outsideValues(codes, rows);
    const planned = planOutsideFixes(codes, outside, body.fixes);
    if ('problem' in planned) throw new BadRequestException(planned.problem);
    let rewritten = 0;
    if (planned.mapping.size > 0) {
      rewritten = (
        await this.v3.rewriteFieldText({ itemId, layerId, field: body.field, mapping: planned.mapping, user, isTable })
      ).rewritten;
    }
    if (planned.added.length > 0) {
      // Entries first, rows after: a row set to an added entry would otherwise sit off the list for a moment.
      // (Added values stay as they are in the rows, so nothing is rewritten for them.)
      const fresh = await this.items.get(user, itemId);
      await this.items.update(user, itemId, {
        data: withPickListEntries(fresh.data ?? item.data, layerId, body.field, planned.added) as Prisma.InputJsonValue,
      });
    }
    return { field: body.field, rewritten, added: planned.added.length };
  }

  /** Shared by the preview and the conversion: who may do it, what the field is, and its values counted. */
  private async pickListPlanFor(user: AuthUser, itemId: string, layerId: string, field: string) {
    const guard = await this.pickListGuard(user, itemId, layerId);
    const problem = fieldProblem(guard.layer, field);
    if (problem) throw new BadRequestException(problem);
    const counted = await this.countFieldValues(itemId, layerId, field);
    return { plan: planPickList(counted.rows as Array<{ value: string; count: number }>), truncated: counted.truncated, item: guard.item, isTable: guard.isTable };
  }

  /** Same guard for a list that already exists: who may fix it, and its values counted. */
  private async builtListValues(user: AuthUser, itemId: string, layerId: string, field: string) {
    const guard = await this.pickListGuard(user, itemId, layerId);
    const codes = builtListCodes(guard.layer, field);
    if (!codes) throw new BadRequestException('This field has no pick list that was built from its values.');
    const counted = await this.countFieldValues(itemId, layerId, field);
    return { codes, rows: counted.rows, truncated: counted.truncated, item: guard.item, isTable: guard.isTable };
  }

  /** The list is part of the layer's field settings: owner, admin or the Manage share, with unrestricted write. */
  private async pickListGuard(user: AuthUser, itemId: string, layerId: string) {
    await this.items.assertCanConfigure(user, itemId);
    const { isTable, item, layer, scope } = await this.assertV3Layer(user, itemId, layerId, 'write');
    // Merging rewrites any record, so a write limited to own rows or to an area is not enough.
    if (scope.rowScope === 'own' || scope.geoLimit) {
      throw new ForbiddenException(
        'Making a pick list needs unrestricted edit access to the layer, because it looks at every record.',
      );
    }
    return { isTable, item, layer: layer as unknown as Parameters<typeof fieldProblem>[0] };
  }

  private async countFieldValues(itemId: string, layerId: string, field: string) {
    const counted = await this.v3.aggregateFeatures(itemId, layerId, {
      groupBy: [field],
      aggs: [{ op: 'count', as: 'n' }],
      limit: 1000,
    });
    return {
      rows: counted.groups.map((g) => ({ value: (g.key[field] ?? null) as string | null, count: Number(g.values.n ?? 0) })),
      truncated: counted.truncated,
    };
  }

  @GuestAllowed()
  @Patch('features/:fid')
  async update(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Param('fid') featureId: string,
    @Body() body: UpdateFeatureBodyDto,
    @Headers('x-editor-id') editorId?: string,
    @Headers('x-data-collection-id') dataCollectionId?: string,
  ) {
    assertFeatureIdShape(featureId);
    const { scope: shareScope, isTable, geoLimit, layer, item, viaCollection } = await this.assertV3Layer(
      user,
      itemId,
      layerId,
      'write',
      { collection: { id: dataCollectionId, op: 'update' } },
    );
    if (body.geometry !== undefined) {
      assertGeometryFamilies(layer.geometryType, [body.geometry]);
    }
    let scope = shareScope;
    if (editorId) {
      const policy = await this.editorPolicy.assertAllows({
        user,
        editorId,
        dataLayerId: itemId,
        layerKey: layerId,
        op: 'update',
        patchKinds: {
          hasGeometry: body.geometry !== undefined,
          propertyKeys:
            body.properties !== undefined
              ? Object.keys(body.properties as Record<string, unknown>)
              : [],
        },
      });
      if (policy.ownRowsOnly) scope = { ...scope, rowScope: 'own' };
    }
    // #82: gate geometry edits the same way appends are gated. An
    // attribute-only PATCH (no geometry in the body) bypasses the
    // check because a row already accepted yesterday shouldn't fail
    // an attribute edit today even if the boundary tightened.
    if (body.geometry !== undefined) {
      await this.assertGeometriesInsideLimit(geoLimit, isTable, [
        body.geometry,
      ]);
    }
    const patch: { geometry?: unknown; properties?: Record<string, unknown> } = {};
    if (body.geometry !== undefined) patch.geometry = body.geometry;
    if (body.properties !== undefined) patch.properties = body.properties as Record<string, unknown>;
    // The layer's owner and admins may change the GPS review fields on
    // any row; everyone else only on rows they created (the service
    // drops them from a patch to someone else's row).
    const ownRowOnlyFields = canEditGpsReviewFields(user, item)
      ? undefined
      : gpsReviewFieldNames((layer.fields ?? []) as FeatureField[]);
    const ownEditWindow = await this.ownEditWindowFor(
      user,
      itemId,
      scope,
      dataCollectionId,
      viaCollection,
    );
    const roundComputed = await calculatedFieldsFor(this.prisma, this.items, user, dataCollectionId, itemId, layerId);
    return this.v3.updateFeature(itemId, layerId, featureId, patch, user, {
      shareScope: featureScopeFilter(scope),
      isTable,
      ...(roundComputed.length > 0 ? { roundComputed } : {}),
      ...(ownEditWindow ? { ownEditWindow } : {}),
      ...(ownRowOnlyFields ? { ownRowOnlyFields } : {}),
      ...(body.baseObservationId !== undefined
        ? { baseObservationId: body.baseObservationId }
        : {}),
      ...(body.checkOnly === true ? { checkOnly: true } : {}),
    });
  }

  /**
   * Add photos to a record the caller created, after the record itself was
   * sent without them (the field apps send the record first). Append only, photo
   * questions only, the caller's own rows only, and each photo must be an
   * upload issued to the caller. Allowed for a collector who may only add
   * records, and not held to the own-edit window: it finishes the add, as
   * registering an attachment does.
   */
  @Patch('features/:fid/photos')
  async addPhotos(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Param('fid') featureId: string,
    @Body() body: AddFeaturePhotosBodyDto,
    @Headers('x-data-collection-id') dataCollectionId?: string,
  ) {
    assertFeatureIdShape(featureId);
    const { scope, isTable, layer, item } = await this.assertV3Layer(user, itemId, layerId, 'write', {
      collection: { id: dataCollectionId, op: 'attach' },
      addOnly: true,
    });
    // A file question need not be bound to a column, so the form that writes to this layer names its own too.
    const forms = await formsForPhotoAppend(
      this.prisma,
      this.items,
      user,
      dataCollectionId,
      (item as { orgId: string }).orgId,
      itemId,
      layerId,
    );
    const questionNames = new Set((layer.fields ?? []).map((f) => f.name));
    for (const name of formPhotoQuestionNames(forms)) questionNames.add(name);
    const added = parsePhotoAppend(body, questionNames);
    // Only uploads issued to this caller, as every other route that takes a storage key.
    await assertKeysAttachable(
      this.prisma,
      { id: user.id, orgId: (item as { orgId: string }).orgId },
      [...added.values()].flatMap((list) => list.map((d) => d.key)),
    );
    // Whatever the share says, this route reaches only records the caller created.
    return this.v3.addPhotoAnswers(itemId, layerId, featureId, added, user, {
      shareScope: featureScopeFilter({ ...scope, rowScope: 'own' }),
      isTable,
    });
  }

  @GuestAllowed()
  @Delete('features/:fid')
  @AllowWhenReadOnly()
  async remove(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Param('fid') featureId: string,
    @Res({ passthrough: true }) res: Response,
    // A DELETE body is unusual but legal, and the guard has to travel
    // with the request; a header would be the alternative, and a
    // stray UUID header is harder to see in a log than a JSON field.
    @Body() body?: DeleteFeatureBodyDto,
    @Headers('x-editor-id') editorId?: string,
    @Headers('x-data-collection-id') dataCollectionId?: string,
  ) {
    assertFeatureIdShape(featureId);
    const { scope: shareScope, isTable, viaCollection } = await this.assertV3Layer(
      user,
      itemId,
      layerId,
      'write',
      { collection: { id: dataCollectionId, op: 'delete' } },
    );
    let scope = shareScope;
    if (editorId) {
      const policy = await this.editorPolicy.assertAllows({
        user,
        editorId,
        dataLayerId: itemId,
        layerKey: layerId,
        op: 'delete',
      });
      if (policy.ownRowsOnly) scope = { ...scope, rowScope: 'own' };
    }
    const ownEditWindow = await this.ownEditWindowFor(
      user,
      itemId,
      scope,
      dataCollectionId,
      viaCollection,
    );
    const cascadeScopeFor = this.cascadeScopeResolver(
      user,
      itemId,
      scope.rowScope === 'own' && shareScope.rowScope !== 'own',
      dataCollectionId,
    );
    if (body?.checkOnly === true) {
      // Dry run returns a JSON body (200); a real delete stays 204.
      return this.v3.deleteFeature(itemId, layerId, featureId, user, {
        shareScope: featureScopeFilter(scope),
        isTable,
        ...(ownEditWindow ? { ownEditWindow } : {}),
        checkOnly: true,
        cascadeScopeFor,
        ...(body.baseObservationId !== undefined
          ? { baseObservationId: body.baseObservationId }
          : {}),
      });
    }
    await this.v3.deleteFeature(itemId, layerId, featureId, user, {
      shareScope: featureScopeFilter(scope),
      isTable,
      ...(ownEditWindow ? { ownEditWindow } : {}),
      ...(body?.baseObservationId !== undefined
        ? { baseObservationId: body.baseObservationId }
        : {}),
      ...(body?.deleteRelated === true ? { deleteRelated: true } : {}),
      cascadeScopeFor,
    });
    res.status(204);
  }

  /**
   * The caller's write reach on each related table a parent delete
   * would cascade into: the same checks a one-by-one delete of a child
   * record runs (edit right, share area, own rows, the editor's
   * own-rows rule on the parent, the own-edit window). A table the caller cannot
   * edit reaches nothing, so its records count as someone else's.
   */
  private cascadeScopeResolver(
    user: AuthUser,
    itemId: string,
    policyOwnRows: boolean,
    dataCollectionId: string | undefined,
  ): CascadeScopeResolver {
    return async (childLayerId) => {
      try {
        const { scope, viaCollection } = await this.assertV3Layer(user, itemId, childLayerId, 'write', {
          collection: { id: dataCollectionId, op: 'delete' },
        });
        // An Editor's "only rows they authored" rule on the parent
        // carries down to its related records.
        const s = policyOwnRows ? { ...scope, rowScope: 'own' as const } : scope;
        const ownEditWindow = await this.ownEditWindowFor(user, itemId, s, dataCollectionId, viaCollection);
        return {
          canWrite: true,
          shareScope: featureScopeFilter(s),
          ...(ownEditWindow ? { ownEditWindow } : {}),
        };
      } catch (err) {
        if (err instanceof ForbiddenException) return { canWrite: false };
        throw err;
      }
    };
  }

  /**
   * The related records of one feature, for its details sheet: per
   * related table, what one record is called, how many the caller can
   * see, the latest few (newest first by the table's sort field, else
   * created time), and whether the caller may add one. One request
   * instead of one per table.
   *
   * Each table is read under the caller's own scope on that table
   * (own rows only, area limit), exactly as `features?parentFk=` is,
   * so the count never includes rows the caller could not open.
   */
  @GuestAllowed()
  @Get('features/:fid/related')
  @McpReadable()
  async related(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Param('fid') featureId: string,
    @Query('latest') latestRaw?: string,
  ) {
    assertFeatureIdShape(featureId);
    const none = {
      bbox: undefined,
      clip: undefined,
      timeField: undefined,
      timeFrom: undefined,
      timeTo: undefined,
    };
    const { opts, item } = await this.buildScopedReadOpts(user, itemId, layerId, {
      ...none,
      parentFk: undefined,
      parentId: undefined,
    });
    const parent = await this.v3.listFeatures(itemId, layerId, { ...opts, entity: featureId });
    if (parent.features.length === 0) throw new NotFoundException('Feature not found');
    const n = latestRaw === undefined ? 3 : Number.parseInt(latestRaw, 10);
    const latestN = Number.isFinite(n) ? Math.min(Math.max(n, 0), 20) : 3;
    const layers = ((item.data as { layers?: RelatableLayer[] } | null)?.layers ?? []).filter(
      (l) => l && typeof l.id === 'string',
    );
    const related = [];
    for (const link of relatedChildLinks(layers, layerId)) {
      // A related table the caller may not read is left out, not an
      // error: the parent's other tables still show.
      let childOpts;
      try {
        ({ opts: childOpts } = await this.buildScopedReadOpts(user, itemId, link.childLayerId, {
          ...none,
          parentFk: link.fkColumn,
          parentId: featureId,
        }));
      } catch (err) {
        if (err instanceof ForbiddenException || err instanceof NotFoundException) continue;
        throw err;
      }
      const rows = await this.v3.listFeatures(itemId, link.childLayerId, {
        ...childOpts,
        limit: RELATED_SUMMARY_MAX + 1,
      });
      // Past the cap the newest few are picked from the first
      // RELATED_SUMMARY_MAX rows only; `countCapped` tells the client.
      const capped = rows.features.length > RELATED_SUMMARY_MAX;
      const sorted = rows.features
        .slice(0, RELATED_SUMMARY_MAX)
        .sort(compareRelatedNewestFirst(link.sortField));
      let canAdd = true;
      try {
        await this.assertV3Layer(user, itemId, link.childLayerId, 'write');
      } catch (err) {
        if (!(err instanceof ForbiddenException)) throw err;
        canAdd = false;
      }
      related.push({
        layerId: link.childLayerId,
        label: link.label,
        recordName: link.recordName,
        fkColumn: link.fkColumn,
        isTable: link.isTable,
        onParentDelete: link.onParentDelete,
        ...(link.sortField !== undefined ? { sortField: link.sortField } : {}),
        ...(link.summaryField !== undefined ? { summaryField: link.summaryField } : {}),
        count: sorted.length,
        countCapped: capped,
        latest: sorted.slice(0, latestN).map((f) => ({ id: f.id, properties: f.properties })),
        canAdd,
      });
    }
    return { parentId: featureId, related };
  }

  /**
   * Drop one reviewed sync-conflict artifact from the layer JSON
   * (R6-sync-conflict-dismiss). Requires edit; does not rewrite
   * other artifacts or feature data.
   */
  @Delete('sync-conflicts/:conflictId')
  async dismissSyncConflict(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Param('conflictId') conflictId: string,
  ) {
    await this.assertV3Layer(user, itemId, layerId, 'write');
    return this.v3.dismissSyncConflict({ itemId, layerId, conflictId });
  }

  /**
   * Authorize a relate and turn it into the engine's shape.
   *
   * A relate reads a SECOND layer, one the request never named in its
   * path. Without its own read check it is a side channel: point a
   * widget at a layer you may read, relate it through one you may
   * not, and the answer describes the parent. So the parent goes
   * through the same assertion as the child, which also hands back
   * the parent's geo limit and row scope to apply INSIDE the
   * semi-join. A parent the caller cannot read 404s exactly as a
   * direct read of it would, so the relate leaks no more than asking
   * about the parent directly.
   *
   * One method rather than one copy per endpoint. Three endpoints
   * take a relate now (aggregate, tile and features-page), and an
   * authorization check that exists in two places is an
   * authorization check that will exist in one place after the next
   * edit.
   */
  private async resolveVia(
    user: AuthUser,
    parsed: ParsedVia | undefined,
  ): Promise<EngineVia | undefined> {
    if (!parsed) return undefined;
    const parent = await this.assertV3Layer(
      user,
      parsed.parentItemId,
      parsed.parentLayerId,
      'read',
    );
    for (const name of [
      parsed.parentField,
      ...whereFieldNames(parsed.parentWhere),
    ]) {
      if (!schemaHasField(parent.layer, name)) {
        throw new BadRequestException(
          `"${name}" is not a field on the related layer.`,
        );
      }
    }
    // Row scope on the parent has no expression inside the semi-join
    // yet, and a relate that ignored it would hand a row-scoped
    // viewer an answer derived from rows they cannot see. Refuse
    // rather than answer.
    if (parent.rowScope === 'own') {
      throw new BadRequestException(
        'The related layer is shared to you one row at a time, ' +
          'which a relate cannot honour yet.',
      );
    }
    return {
      myField: parsed.myField,
      parentField: parsed.parentField,
      parentItemId: parsed.parentItemId,
      parentLayerId: parsed.parentLayerId,
      ...(parsed.parentBbox ? { parentBbox: parsed.parentBbox } : {}),
      ...(parsed.parentWhere ? { parentWhere: parsed.parentWhere } : {}),
      ...(parent.geoLimit
        ? { parentGeoLimit: parent.geoLimit as GeoJsonGeometry }
        : {}),
    };
  }

  /**
   * The data collection's own-edit window for a write (#973), or
   * undefined when none applies.
   *
   * Applies only when the caller's write scope is "own rows" and the
   * request names a data collection (`x-data-collection-id`) that the
   * caller can read and whose map shows this layer. A header that does
   * not resolve is ignored, the same as for the create notification:
   * it never widens access, and without it the layer's own share and
   * editing policy govern as before.
   */
  private async ownEditWindowFor(
    user: AuthUser,
    itemId: string,
    scope: { rowScope: 'all' | 'own' },
    dataCollectionId: string | undefined,
    /** Set when the write is allowed only through the collection's sharing. */
    grant?: { ownEditWindow: string | null | undefined },
  ): Promise<OwnEditWindow | undefined> {
    // A grant through the collection carries its window already, and it
    // covers every row the grant reaches, not only the caller's own.
    if (grant) {
      return grant.ownEditWindow === undefined
        ? undefined
        : { window: grant.ownEditWindow, allRows: true };
    }
    if (!dataCollectionId || scope.rowScope !== 'own') return undefined;
    const dc = await linkedDataCollection(
      this.prisma,
      this.items,
      user,
      dataCollectionId,
      itemId,
    );
    // No window set means no limit: nothing to enforce or report.
    if (!dc || dc.ownEditWindow === undefined) return undefined;
    return { window: dc.ownEditWindow };
  }

  /**
   * The window to report on a read: set when the caller could only
   * edit their own rows through this data collection. A caller who
   * cannot edit the layer at all gets nothing.
   */
  private async ownEditWindowForRead(
    user: AuthUser,
    itemId: string,
    layerId: string,
    dataCollectionId: string | undefined,
  ): Promise<OwnEditWindow | undefined> {
    if (!dataCollectionId) return undefined;
    let writeScope: { rowScope: 'all' | 'own'; viaCollection?: { ownEditWindow: string | null | undefined } };
    try {
      writeScope = await this.assertV3Layer(user, itemId, layerId, 'write', {
        collection: { id: dataCollectionId, op: 'update' },
      });
    } catch {
      return undefined;
    }
    return this.ownEditWindowFor(user, itemId, writeScope, dataCollectionId, writeScope.viaCollection);
  }

  /** Verify the item exists, is a v3 data_layer, the caller can
   *  read (or edit) it, and the named layer is part of its schema.
   *  Returns the geographic restriction (if any) that applies to this
   *  caller on this item so the query can clip rows to the allowed
   *  area. Null means no restriction: either because the caller has
   *  unrestricted access (owner / admin / org / public) or because
   *  their share(s) don't carry a polygon. */
  private assertV3Layer(
    user: AuthUser,
    itemId: string,
    layerId: string,
    mode: 'read' | 'write',
    opts: {
      tableParentClip?: boolean;
      /** A write named by `x-data-collection-id`: lets a person the
       *  collection is shared with write within what its owner allows. */
      collection?: { id: string | undefined; op: CollectionOp };
      /** The write only adds records (see resolveV3LayerAccess). */
      addOnly?: boolean;
    } = {},
  ): ReturnType<typeof resolveV3LayerAccess> {
    const collection = opts.collection;
    const viaCollection =
      mode === 'write' && collection?.id
        ? () =>
            collectionWriteGrant(
              {
                prisma: this.prisma,
                items: this.items,
                sharing: this.sharing,
                principalFor: async (id) => (await this.authSync?.principalForUserId(id)) ?? null,
              },
              user,
              collection.id!,
              itemId,
              layerId,
              collection.op,
            )
        : undefined;
    const resolve = () =>
      resolveV3LayerAccess(
        {
          items: this.items,
          sharing: this.sharing,
          features: (id, parent, args) =>
            this.v3.pageFeatures(id, parent, {
              limit: args.limit,
              geoLimit: args.geoLimit,
              ...(args.ownRowsOnly ? { ownRowsOnly: args.ownRowsOnly } : {}),
            }),
        },
        user,
        itemId,
        layerId,
        mode,
        {
          ...(opts.tableParentClip !== undefined ? { tableParentClip: opts.tableParentClip } : {}),
          ...(viaCollection ? { viaCollection } : {}),
          ...(opts.addOnly ? { addOnly: true } : {}),
        },
      );
    // A refused read says so with a code the field apps act on (and only on that code): a 403 or 404 from a proxy or
    // firewall in front of the portal carries none, and must never make a phone drop its copy of a layer.
    const resolveRead = () => (mode === 'read' ? resolve().catch((e: unknown) => { throw tagLayerRefusal(e); }) : resolve());
    if (!(mode === 'write' && collection?.id)) return resolveRead();
    // A write that names a collection whose map shows the layer as view only is refused for everyone,
    // including people who could edit the layer on their own.
    const collectionId = collection.id;
    return collectionLayerViewOnly(
      { prisma: this.prisma, items: this.items },
      user,
      collectionId,
      itemId,
      layerId,
    ).then((viewOnly) => {
      if (viewOnly) throw layerViewOnlyError();
      return resolveRead();
    });
  }
}

/** Carry the own-edit window onto each streamed batch (#973). */
async function* mapBatches(
  batches: AsyncIterable<unknown[]>,
  win: OwnEditWindow,
  userId: string,
): AsyncGenerator<unknown[]> {
  for await (const batch of batches) {
    yield withEditWindow(
      batch as Array<{ properties?: Record<string, unknown> | null }>,
      win,
      userId,
    );
  }
}

/**
 * Attachment filename stem for the GeoParquet export: item title +
 * layer label (or name), sanitized to header-safe ASCII. The CSV
 * route predates assertV3Layer surfacing the item and falls back to
 * the layer id; here we have the real title, so use it. Underscore
 * runs collapse and the stem is length-capped so a florid title
 * cannot produce an unwieldy or header-breaking filename.
 */
function exportFilenameStem(
  item: { title: string; data: unknown },
  layerId: string,
): string {
  const layers =
    (item.data as {
      layers?: Array<{ id: string; name?: string; label?: string }>;
    } | null)?.layers ?? [];
  const layerMeta = layers.find((l) => l.id === layerId);
  const layerPart = layerMeta?.label || layerMeta?.name || layerId;
  const stem = `${item.title}_${layerPart}`
    // \w without the unicode flag is [A-Za-z0-9_]: everything else
    // (spaces, quotes, accents, path separators) collapses to _,
    // which keeps the Content-Disposition value trivially safe.
    .replace(/[^\w.-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|(?<!_)_+$/g, '')
    .slice(0, 120);
  return stem.length > 0 ? stem : 'layer';
}

/**
 * #247: tiny predicate used by the listFeatures parent-FK filter to
 * confirm the supplied column actually exists on the target layer's
 * schema before letting it through to the SQL builder. Defined at
 * module scope (not a method) so it doesn't pull `this` into a hot
 * codepath; takes the minimal layer shape the assertV3Layer helper
 * surfaces.
 */
/** The most rows one call of the shape route names. */
const ROW_SHAPES_MAX = 100;
/** Row shape reads that run at once on one server, per organization, and (separately) one per person. */
const ROW_SHAPES_MAX_CONCURRENT = 2;

/** The longest an answer may take to be read out before the response is cut, so a reader that stalls cannot keep a place. */
const ROW_SHAPES_HOLD_MS = 5 * 60_000;
let shapesRunning = 0;
const shapesUsers = new Set<string>();
/** Places held per organization: on a server that hosts several, no organization holds more than half (the counts are per API process); a single-organization server may use them all. */
const shapesOrgs = new OrgSlots(ROW_SHAPES_MAX_CONCURRENT);

const GEOJSON_GEOMETRY_TYPES = new Set([
  'Point',
  'MultiPoint',
  'LineString',
  'MultiLineString',
  'Polygon',
  'MultiPolygon',
]);

/** Shape check before a geometry reaches ST_GeomFromGeoJSON. */
function looksLikeGeoJsonGeometry(g: unknown): boolean {
  if (!g || typeof g !== 'object') return false;
  const o = g as { type?: unknown; coordinates?: unknown; geometries?: unknown };
  if (o.type === 'GeometryCollection') {
    return Array.isArray(o.geometries) && o.geometries.every(looksLikeGeoJsonGeometry);
  }
  return (
    typeof o.type === 'string' &&
    GEOJSON_GEOMETRY_TYPES.has(o.type) &&
    Array.isArray(o.coordinates)
  );
}

/** Every field a `where` filter names must be on the layer. */
function assertWhereFields(
  layer: { fields?: Array<{ name: string }> },
  where: MapLayerFilter | null | undefined,
): void {
  for (const name of whereFieldNames(where)) {
    if (!schemaHasField(layer, name)) {
      throw new BadRequestException(unknownFieldMessage(layer, name));
    }
  }
}

/** The most field names an unknown-field error lists. */
const FIELD_LIST_IN_ERROR_MAX = 60;

/**
 * The 400 text for a name that is not a field of the layer. It lists
 * the real fields so a caller that guessed a name (an AI assistant, a
 * script) can correct itself from the error alone instead of fetching
 * the schema first. The sentence the older callers match on is kept
 * verbatim at the front.
 */
function unknownFieldMessage(
  layer: { fields?: Array<{ name: string }> } | undefined,
  name: string,
): string {
  const names = (layer?.fields ?? []).map((f) => f.name);
  if (names.length === 0) return `"${name}" is not a field on this layer.`;
  const shown = names.slice(0, FIELD_LIST_IN_ERROR_MAX).join(', ');
  const more =
    names.length > FIELD_LIST_IN_ERROR_MAX
      ? `, and ${names.length - FIELD_LIST_IN_ERROR_MAX} more`
      : '';
  return `"${name}" is not a field on this layer. Fields: ${shown}${more}.`;
}

/** Columns every row carries besides the layer's own fields. */
const PAGE_SYNTHETIC_FIELDS = [
  '_global_id',
  '_created_by',
  '_created_at',
  '_edited_by',
  '_edited_at',
] as const;

/**
 * `?fields=a,b`: the properties a features-page row should carry.
 * Returns undefined when the parameter is absent (every property).
 * `_global_id` always comes along; it is the row's identity.
 */
function parsePageFields(
  layer: { fields?: Array<{ name: string }> },
  raw: string | undefined,
): string[] | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const wanted = [
    ...new Set(
      raw
        .split(',')
        .map((f) => f.trim())
        .filter((f) => f.length > 0),
    ),
  ];
  if (wanted.length === 0) return undefined;
  if (wanted.length > 100) {
    throw new BadRequestException('fields may name at most 100 fields.');
  }
  for (const name of wanted) {
    if (
      !(PAGE_SYNTHETIC_FIELDS as readonly string[]).includes(name) &&
      !schemaHasField(layer, name)
    ) {
      throw new BadRequestException(unknownFieldMessage(layer, name));
    }
  }
  if (!wanted.includes('_global_id')) wanted.push('_global_id');
  return wanted;
}

/** `?geometry=`: none (the default), centroid, bbox or full. */
function parsePageGeometry(
  raw: string | undefined,
): PageGeometryMode | undefined {
  if (raw === undefined || raw === '' || raw === 'none') return undefined;
  if (raw === 'centroid' || raw === 'bbox' || raw === 'full') return raw;
  throw new BadRequestException(
    'geometry must be one of: none, centroid, bbox, full.',
  );
}

/** Keep only the named properties on each row of a features-page result. */
function pickPageFields<
  P extends { features: Array<{ properties: Record<string, unknown> }> },
>(page: P, fields: string[]): P {
  return {
    ...page,
    features: page.features.map((f) => ({
      ...f,
      properties: Object.fromEntries(
        fields
          .filter((name) => name in f.properties)
          .map((name) => [name, f.properties[name]]),
      ),
    })),
  };
}

function schemaHasField(
  layer: { fields?: Array<{ name: string }> } | undefined,
  fieldName: string,
): boolean {
  if (!layer || !Array.isArray(layer.fields)) return false;
  return layer.fields.some((f) => f.name === fieldName);
}

/**
 * Is `name` the parentFkColumn declared on this layer? The
 * parentFkColumn is the relate-back FK a child layer declares to
 * point at its parent (e.g. status -> inspection_point); it lives
 * as a sibling property on the layer descriptor, NOT inside
 * fields[]. The parent-FK filter is the one place a request-supplied
 * column name should match against parentFkColumn rather than the
 * fields list (#268).
 */
function layerHasParentFk(
  layer: { parentFkColumn?: string } | undefined,
  fieldName: string,
): boolean {
  if (!layer) return false;
  return typeof layer.parentFkColumn === 'string'
    && layer.parentFkColumn === fieldName;
}

/**
 * Best-effort summary string for an editor-feature-created
 * notification. Picks the first non-empty user-field value so the
 * email subject reads "New submission: <something useful>" rather
 * than a uuid. Underscore-prefixed keys (system metadata) are
 * skipped. Falls back to a short literal when nothing's available.
 */
function pickFeatureSummary(
  properties: Record<string, unknown> | undefined,
): string {
  if (!properties) return '(no attributes)';
  for (const [k, v] of Object.entries(properties)) {
    if (k.startsWith('_')) continue;
    if (v === null || v === undefined || v === '') continue;
    const s = String(v);
    return s.length > 80 ? `${s.slice(0, 77)}...` : s;
  }
  return '(no attributes)';
}

