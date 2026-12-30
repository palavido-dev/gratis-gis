// SPDX-License-Identifier: AGPL-3.0-or-later
import { clearMapRulesCache } from '../data-layer/map-answer-write.js';
import { withMapDefaultsForReader } from './map-defaults.js';
import { endRepeatForMentions, endRepeatOnExposure } from '../data-layer/move-repeat-db.js';
import { collectionWriteGrant } from '../data-layer/collection-grant.js';
import { isFormSubmissionsTable } from '../data-layer/form-submissions-table.js';
import { resolveOpenData } from './open-data.js';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type {
  Item,
  ItemAccess,
  ItemShare,
  ItemType,
  PrincipalType,
  SharePermission,
} from '@prisma/client';
import {
  ITEM_TYPES,
  defaultThumbnailDesign,
  findUnsafeMapColors,
  panelConfigIssues,
  safeNavigationUrl,
  COLLECTION_ENTRIES,
  GPS_ACCURACY_MAX_M,
  GPS_ACCURACY_MIN_M,
  isValidRequiredAccuracy,
  tapBoardProblems,
  isValidOwnEditWindow,
  isValidCollectorAccess,
  DEFAULT_COLLECTOR_ACCESS,
  isShareClipGeometry,
  sanitizeAttributionHtml,
  stripBasemapServerFields,
  BASEMAP_KEY_PLACEHOLDER,
  BASEMAP_KEY_PARAM_PATTERN,
  unsafeAppThemeTokenKeys,
  collectDataRefs,
  parseExpression,
  type DataRef,
  type DataResolver,
  normalizeReportTemplate,
  itemTypeTakesEditShare,
  validateLayerRules,
  pickListColumnProblems,
  type PickListColumn,
  type FeatureField,
  type LayerRule,
  type RuleSource,
} from '@gratis-gis/shared-types';

import { isClosedGeoLimit } from '../common/closed-geo-limit.js';
import { prepareExpressionData } from '../expressions/expression-data.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { normalizeTileSettingsInData } from '../data-layer/tile-settings.js';
import { normalizeRelationSettingsInData } from '../data-layer/related-records.js';
import { readV3Layers } from '../data-layer/read-v3-layers.js';
import { itemIdsWithSublayerLabel, resolveRuleSources, ruleSourceNames } from '../data-layer/layer-rules-sources.js';
import { withoutRulePins } from '../data-layer/layer-rule-pins.js';
import { savePins } from '../data-layer/layer-rule-pins-save.js';
import {
  assertNoReservedQuestionIds,
  nextRetiredIds,
  nextRetiredTypes,
  assertRetiredIdsKeepType,
  RETIRED_TYPES_KEY,
  RETIRED_IDS_KEY,
  withoutRetiredIds,
} from '../forms/submission-orphans.js';
import { stampFormEngineVersion } from '../forms/form-engine-stamp.js';
import { assertFormPatternsCompile } from '../forms/form-pattern-check.js';
import { assertFormNotifyLimits } from '../forms/form-notify-limits.js';
import { pickDefaultBasemap } from './default-basemap.js';
import { collectionsUsingMap } from './collection-use.js';
import { mapDataForCopy, mapDataWithoutReferences } from './map-copy.js';
import { AuthSyncService, type AuthUser } from '../auth/auth-sync.service.js';
import { effectiveCapabilities, hasCapability } from '../auth/capabilities.js';
import {
  assertPostgisHostOnSave,
  assertPostgisLayersOnSave,
} from '../postgis-live/postgis-host.js';
import { credentialTarget } from './credential-target.js';
import { AdminAuditService, type AuditOutcome } from '../admin/admin-audit.service.js';
import {
  SharingService,
  reachesOrgTier,
  isScopeLimited,
  legacyTableScopeConditions,
  type FeatureScope,
} from './sharing.service.js';
import { resolveClipBoundaryGeometry } from './clip-boundary.js';
import { DataSnapshotService } from './data-snapshot.service.js';
import {
  bboxWriteForData,
  hasDerivedExtent,
  itemBbox,
  searchEnvelopes,
} from './item-bbox.js';
import { ItemBboxRefreshService } from './item-bbox-refresh.service.js';
import {
  carryLayerSyncVersionsFrom,
  dropServerOwnedLayerKeys,
  carryMapDrawingsFrom,
  lockItemRow,
  withLockedItem,
} from './item-data-lock.js';
import { redactItemData } from './item-data-redact.js';
import { mentionsOldName, REWRITTEN_TYPES, rewriteFieldReferences } from './field-rename-references.js';

/** Allow-list of types a smart folder's saved query can filter to.
 *  Just the runtime ITEM_TYPES set as a plain string array so we
 *  can use `.includes()` without a TS narrowing dance. */
const SMART_FOLDER_TYPES: readonly string[] = ITEM_TYPES;

/**
 * Mirrors MAX_CHAIN_DEPTH on DerivedLayersService (#78).  Kept as a
 * local copy so this layer doesn't import the constant from the
 * derived-layers module (one-directional dependency rule); the two
 * must move together if they ever change.
 */
const MAX_DERIVED_CHAIN_DEPTH = 5;

/** derivedInputScopeLimit's answer when the input walk hit its cap. */
const DERIVED_WALK_CAPPED = 'derived-walk-capped';

/**
 * A derived layer's stored extent (item bbox, recipe bbox) and the
 * buffer cap `cachedMaxMeters` are computed from the whole of every
 * input. A reader limited on an input must not learn them.
 */
function redactDerivedExtent<T extends { bbox?: unknown; data: unknown }>(
  item: T,
): T {
  const data = item.data as Record<string, unknown> | null;
  let nextData: unknown = data;
  if (data && typeof data === 'object') {
    const { bbox: _bbox, ...rest } = data;
    const pipeline = Array.isArray(rest.pipeline)
      ? rest.pipeline.map((step: unknown) => {
          const params = (step as { params?: unknown } | null)?.params;
          if (!params || typeof params !== 'object') return step;
          const { cachedMaxMeters: _cap, ...p } = params as Record<
            string,
            unknown
          >;
          return { ...(step as object), params: p };
        })
      : rest.pipeline;
    nextData = { ...rest, ...(pipeline !== undefined && { pipeline }) };
  }
  return { ...item, bbox: [], data: nextData };
}

/** How many times update() recomputes after a concurrent save. */
const UPDATE_STALE_RETRIES = 3;

/** Item types that can name a layer's fields; see renameFieldInReferences. */
const FIELD_REFERENCE_ITEM_TYPES = [
  'map',
  'form',
  'editor',
  'web_app',
  'dashboard',
  'derived_layer',
  'report_template',
  'geocoding_service',
  'tool',
  'script',
] as const;

/** update() read the row, then someone else saved before the write. */
class StaleItemRead extends Error {
  constructor() {
    super('item changed between read and write');
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Coarse degree-equivalent of a kilometer buffer. Good enough for
 * "show items near this region" search; not for any kind of
 * geodesic computation. 1 degree of latitude is roughly 111 km;
 * longitude varies with latitude so we err on the wide side.
 */
/** Most rows the legacy item-level GeoJSON read returns. */
const LEGACY_GEOJSON_MAX_ROWS = 10_000;

function degreesFromKm(km: number): number {
  return Math.min(Math.max(km, 0), 100_000) / 111;
}

/**
 * #66: synthesize a thumbnailUrl from the auto-thumbnail design blob
 * when the item doesn't carry an uploaded image. The SVG endpoint
 * reads the row's current title + type live, so all this URL needs
 * to do is point at the right item with a cache-buster keyed on
 * updatedAt; renames bump updatedAt, browsers refetch.  Rows that
 * already carry an uploaded thumbnailUrl pass through untouched.
 */
import { synthesizeThumbnailUrl } from './thumbnail-url.js';
import { withMetaUi } from './meta-ui.js';
import {
  extractDependencies,
  normalizeArcgisUrl,
  REFERENCER_TYPES,
} from './dependency-extractor.js';
import {
  DataLayerTablesService,
  type DataLayerLayerShape,
} from '../data-layer/tables.service.js';
import { pickListRuleSource } from '../data-layer/layer-rules-sources.js';
import { withSourceFieldRenamed } from '../data-layer/field-rename.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { DerivedLayersService } from '../derived-layers/derived-layers.service.js';
import { assertCurrentDataLayerVersion } from '../features/legacy-feature-tables.js';
import { ownOrgListScope } from '../common/list-scope.js';
import { assertPrintTemplateData } from '../print/print-paper.js';
import { isMultiTenant } from '../common/tenancy.js';
import { isUuidShape } from '../common/uuid-shape.js';
import {
  assertAddedReferencesReadable,
  mapLayerBackingItemId,
  mapLayerElevationHintIds,
  referencedItemIds,
  referenceNotFoundMessage,
  withoutMapLayerElevationHints,
  withoutReferences,
  type ReferenceSource,
} from './item-references.js';
import { hasOpenMove, MOVE_SHARE_MESSAGE } from './move-share-guard.js';
import {
  bareUrlBasesFromEnv,
  orgOwner,
  privatePathForBareUrl,
  type BareUrlBases,
} from '../storage/object-keys.js';
import { forgetItemFeatureUsage } from '../storage/feature-usage.js';
import { StorageService } from '../storage/storage.service.js';
import { OfflinePackageService } from '../offline-package/offline-package.service.js';
import {
  FILE_PUBLIC_IMAGE_FIELD,
  FILE_PUBLIC_IMAGE_KIND,
  ITEM_ASSET_KIND,
  assetKeyFor,
  isValidAssetKey,
} from '../storage/asset-keys.js';
import {
  assertKeysAttachable,
  deleteIfUnreferenced,
} from '../storage/key-ownership.js';
import {
  assertScheduleChangeAllowed,
  provenanceOnReassign,
  stampScriptProvenance,
} from '../scripts/script-provenance.js';
import {
  CollectorSettingsConfirmRequired,
  confirmedCollectorLayers,
  collectorAccessOnReassign,
  stampCollectorAccessProvenance,
  stampCollectorMapLayers,
  stampCollectorMapLayersOnSave,
} from '../data-layer/collection-provenance.js';
import { normalizeLayerForms } from '../data-layer/collection-layer-forms.js';
import { stampEditableSetBy } from '../data-layer/map-editable-stamp.js';
import {
  layerDataHasRules,
  withoutRulesSetBy,
  rulesSetByOnReassign,
  stampRulesSetBy,
} from '../data-layer/layer-rules-provenance.js';
import { dropGeocoderIndexes } from '../geocoding/geocoder-indexes.js';
import { forgetItemOids } from '../featureserver/feature-oid.js';
import { forgetItemCurrent } from '../data-layer/feature-current.js';
import { forgetItemSearch } from '../data-layer/feature-search.js';
import { fillPublicCredits } from '../common/public-credits.js';
import { runAsSystem } from '../common/tenant-context.js';

// Optional fields use `| undefined` explicitly so class-validator DTOs
// (which leave unset keys present-as-undefined) can satisfy these types
// under `exactOptionalPropertyTypes: true`.
export interface CreateItemInput {
  /**
   * #217: explicit item id, used by the sample seeder to mint
   * DETERMINISTIC ids (uuidv5 of org + seedKind) so a purge +
   * reseed lands on the same id and hand-built maps referencing
   * seeded items never dangle. Internal callers only; the public
   * create endpoint's DTO does not carry this field, so it is
   * stripped before reaching here (same containment as seedKind).
   */
  id?: string | undefined;
  type: ItemType;
  title: string;
  description?: string | undefined;
  tags?: string[] | undefined;
  data: Prisma.InputJsonValue;
  access?: ItemAccess | undefined;
  /** Pass null or omit to start without a custom thumbnail. */
  thumbnailUrl?: string | null | undefined;
  /**
   * #66: optional thumbnail design override on create. When
   * provided, this exact design is stored; when omitted, the
   * service applies defaultThumbnailDesign(type).
   */
  thumbnailDesign?: Prisma.InputJsonValue | null | undefined;
  /** Open-data license; null / omitted = not recorded. */
  license?: string | null | undefined;
  /**
   * #22: stable identifier for items seeded from a built-in
   * starter (e.g. 'sidebar-explorer' on an app_template item).
   * Set by org-bootstrap and admin-restore; never accepted via
   * the public create endpoint, so a user-saved template stays
   * null and the restore flow correctly treats it as "not a
   * starter."  Callers that pass this also typically pass
   * ownerOverride to attribute the seed to the org admin.
   */
  seedKind?: string | null | undefined;
}

export interface UpdateItemInput {
  title?: string | undefined;
  description?: string | undefined;
  tags?: string[] | undefined;
  data?: Prisma.InputJsonValue | undefined;
  access?: ItemAccess | undefined;
  /** Pass null to clear. */
  thumbnailUrl?: string | null | undefined;
  /**
   * #66: pass a ThumbnailDesign blob to update the auto-thumbnail
   * rendering, or null to revert to the type-default design.
   */
  thumbnailDesign?: Prisma.InputJsonValue | null | undefined;
  /** Pass null to clear a previously-set license. */
  license?: string | null | undefined;
  /** Publish as open data (public data layers with a license only). */
  openData?: boolean | undefined;
  /**
   * #80: tier-level geo limits. UUID of a geo_boundary item, or
   * null to clear. Read path treats missing / wrong-typed targets
   * as no-clip; this DTO does not validate the target is a real
   * geo_boundary so an honest typo doesn't 4xx the save.
   */
  publicGeoBoundaryId?: string | null | undefined;
  orgGeoBoundaryId?: string | null | undefined;
  /**
   * Optimistic-concurrency precondition. When supplied, the update
   * only lands if the row's current updatedAt matches this ISO
   * timestamp exactly; otherwise the service throws 409 Conflict so
   * the client can refetch instead of silently overwriting someone
   * else's save. Opt-in: clients that never send it keep the old
   * last-write-wins behaviour, so no existing editor breaks.
   */
  expectedUpdatedAt?: string | undefined;
}

/**
 * Options accepted by list() / listPaged(). Extracted to a named
 * interface so the WHERE builder, the row query, and the count can
 * all share one shape without re-declaring the inline type.
 */
export interface ItemsListOptions {
  mine?: boolean;
  /**
   * Single ItemType or array of types. The controller normalises
   * a comma-separated `?type=` query into one or the other so a
   * caller fetching both data_layer and arcgis_service can do it
   * in one round-trip.
   */
  type?: ItemType | ItemType[];
  q?: string;
  /**
   * Subset of fields the `q` search targets. Defaults to all
   * three (title, description, tags) when omitted; smart
   * folders (#38) pass a narrower list when the author wants
   * to scope the search.
   */
  searchFields?: Array<'title' | 'description' | 'tags'>;
  /**
   * Filter to items owned by a specific user. Intended for the
   * admin 'user delete -> reassign their items' flow. Anyone may
   * filter by their own id (equivalent to `mine: true`); filtering
   * by anyone else's id requires org-admin, enforced below.
   */
  ownerId?: string;
  /**
   * Only items whose `data.source.itemId` equals this id: the derived
   * layers built from one source item. Narrows a list, never widens
   * it, like ownerId.
   */
  sourceItemId?: string;
  /**
   * Optional spatial filter. When set, the list is restricted to
   * items whose cached `bbox_geom` (set by ItemsService on save
   * via itemBbox()) intersects the given envelope. EPSG:4326,
   * [west, south, east, north]. Items without a cached bbox are
   * NOT excluded; the spatial filter narrows, not gates, so
   * non-spatial item types (forms, dashboards, etc.) keep showing
   * up alongside the spatial matches. (#24)
   */
  bbox?: [number, number, number, number];
  /**
   * Buffer (km) expanding the user's bbox before the intersect
   * check. Lets a user search "around this area" rather than
   * "strictly inside". Defaults to 0; clamped to [0, 100000] at
   * the controller. Buffering is done in degrees as a coarse
   * approximation (deg ~ 111 km at the equator) so we don't
   * incur a per-row reproject; it's a search heuristic, not a
   * survey-grade query.
   */
  bufferKm?: number;
  /**
   * Slim projection: when true, the response omits the heavy
   * `data` JSONB blob and instead attaches small derived fields:
   * `_subLayerCount` on arcgis_service rows, `_storageType` and
   * `_layers` on data_layer rows, and `_template` on web_app rows
   * so list surfaces can badge / route without the payload. This
   * is the DEFAULT for the HTTP list endpoint now; callers that
   * genuinely need the payload for every row pass ?full=1. (#52)
   */
  lite?: boolean;
  /**
   * Filter to items that have an active share row pointing at the
   * given group (#100). The Add Layer dialog's Groups tab uses
   * this so an author drilling into a group sees only the items
   * the group has been granted access to. Note we still apply
   * `visibleWhere`: a non-member of the group with no other
   * route to an item should not see it appear here. The intersection
   * is the right "items in this group from my perspective" set.
   */
  sharedWithGroupId?: string;
  /**
   * Page size. Optional at this layer so internal callers (smart
   * folders, admin sweeps) keep the historic unbounded behaviour;
   * the HTTP controller always passes a bounded value (default
   * 500, hard cap 1000).
   */
  limit?: number;
  /** Rows to skip before the page starts. Pairs with `limit`. */
  offset?: number;
}

/**
 * Cascade-delete preview for a folder (#156). Lists the subfolders
 * that would be soft-deleted alongside the target because their
 * only non-trashed parent is in the cascade set, plus a count of
 * non-folder items that would lose their folder reference (but
 * stay intact themselves, since folders are a view, not a gate).
 *
 * Returned by previewFolderDeleteCascade() and also embedded in
 * the 409 response body when remove() refuses a folder delete
 * without `cascade=true`.
 */
export interface FolderDeleteCascadePreview {
  /**
   * Subfolders that will be soft-deleted alongside the parent.
   * Excludes the root folder itself (the caller already knows
   * it's being deleted). Order is BFS-walk order so a tree like
   * A -> B -> C lists B before C.
   */
  folders: Array<{ id: string; title: string }>;
  /**
   * Count of non-folder items contained by the cascade set.
   * Those items are not deleted; they only lose the folder
   * reference once the trashed folder is purged. The count is
   * surfaced in the confirmation dialog so the user knows the
   * scope of the unlink side-effect.
   */
  unlinkedItemCount: number;
}

/**
 * Pure cascade-walk used by previewFolderDeleteCascade(). Lives at
 * module scope so it can be unit-tested without a Prisma client: the
 * service method does the DB load and hands the folder list in.
 *
 * `folders` should contain every non-trashed folder in the org. Each
 * entry's childItemIds is the folder's authoritative member list
 * (smart folders should be passed in with childItemIds: []).
 *
 * Returns the cascade set excluding the root, plus the count of
 * non-folder children that would lose their folder reference. The
 * BFS respects multi-parent: a subfolder filed under both the
 * trashed parent and an unrelated alive folder is preserved
 * because at least one of its parents stays alive.
 */
export function computeFolderCascade(
  rootId: string,
  folders: Array<{ id: string; title: string; childItemIds: string[] }>,
  // Folders the caller may delete. Any folder can list any other in
  // its childItemIds, so without this check a user could list someone
  // else's folder in their own and trash it with theirs. A folder that
  // fails it survives, like one that still has a live parent, and is
  // not named in the preview.
  canCascade: (folderId: string) => boolean = () => true,
): FolderDeleteCascadePreview {
  const folderIdSet = new Set(folders.map((f) => f.id));
  const folderTitleById = new Map(folders.map((f) => [f.id, f.title]));
  const childrenByFolder = new Map<string, string[]>(
    folders.map((f) => [f.id, f.childItemIds]),
  );
  // child UUID -> set of parent folder UUIDs. Built by reading the
  // childItemIds of every folder, so multi-parent surfaces naturally.
  const parentsByChild = new Map<string, Set<string>>();
  for (const f of folders) {
    for (const kid of f.childItemIds) {
      let bag = parentsByChild.get(kid);
      if (!bag) {
        bag = new Set<string>();
        parentsByChild.set(kid, bag);
      }
      bag.add(f.id);
    }
  }

  // Defensive: if the root isn't a folder in the supplied list,
  // return the no-op preview so a stale id can't crash the BFS.
  if (!folderIdSet.has(rootId)) {
    return { folders: [], unlinkedItemCount: 0 };
  }

  // Pass 1: fixed-point cascade computation. Naive single-pass BFS
  // is order-dependent in the multi-parent case -- if subfolder B
  // has parents A and C, processing B before adding C to the
  // cascade incorrectly classifies B as "survives". Iterating
  // until no further folders are added removes the order
  // dependence and produces the deterministic correct set:
  // a folder cascades iff (a) it is reachable from the root and
  // (b) every parent of it is in the cascade.
  const cascadeSet = new Set<string>([rootId]);
  // Iteration bound: the cascade can grow at most once per folder,
  // so |folders|+1 iterations is a safe upper bound. We hit the
  // bound only if the graph is pathological; normal trees stop in
  // the first or second iteration.
  let grew = true;
  let safetyBudget = folders.length + 1;
  while (grew && safetyBudget > 0) {
    grew = false;
    safetyBudget -= 1;
    for (const f of folders) {
      if (cascadeSet.has(f.id)) continue;
      if (!canCascade(f.id)) continue;
      const parents = parentsByChild.get(f.id);
      if (!parents || parents.size === 0) continue; // unreachable root.
      // Must touch the cascade somewhere.
      let touchesCascade = false;
      let allParentsInCascade = true;
      for (const p of parents) {
        if (cascadeSet.has(p)) touchesCascade = true;
        else allParentsInCascade = false;
      }
      if (!touchesCascade || !allParentsInCascade) continue;
      cascadeSet.add(f.id);
      grew = true;
    }
  }

  // Pass 2: BFS the cascade in walk order to produce the
  // user-facing list, and collect unique non-folder unlinks. The
  // visited set guards against (a) revisiting cascade folders via
  // multiple parents and (b) double-counting an item that's filed
  // under two cascade folders.
  const cascadeFolders: Array<{ id: string; title: string }> = [];
  const unlinkedSet = new Set<string>();
  const visited = new Set<string>([rootId]);
  const queue: string[] = [rootId];
  while (queue.length > 0) {
    const here = queue.shift() as string;
    const kids = childrenByFolder.get(here) ?? [];
    for (const kidId of kids) {
      if (visited.has(kidId)) continue;
      visited.add(kidId);
      if (folderIdSet.has(kidId)) {
        if (cascadeSet.has(kidId)) {
          cascadeFolders.push({
            id: kidId,
            title: folderTitleById.get(kidId) ?? '(untitled folder)',
          });
          queue.push(kidId);
        }
        // else: surviving subfolder, don't descend through it.
      } else {
        // Non-folder: count once per unique UUID.
        unlinkedSet.add(kidId);
      }
    }
  }

  return { folders: cascadeFolders, unlinkedItemCount: unlinkedSet.size };
}

export interface ShareItemInput {
  principalType: PrincipalType;
  principalId: string;
  permission?: SharePermission | undefined;
  /**
   * Inline geographic restriction. When present, the share's
   * grantee only sees features that intersect this polygon (plus
   * items whose bbox does). Pass `null` to explicitly clear a
   * previously-set limit; omit the field to leave it untouched.
   * GeoJSON in EPSG:4326. Mutually exclusive with `geoBoundaryId`:
   * the service writes one and clears the other on each update.
   */
  geoLimit?: unknown | null;
  /**
   * Reference to a geo_boundary item whose geometry supplies the
   * clip. Pass `null` to clear; omit to leave untouched.
   * Mutually exclusive with `geoLimit`.
   */
  geoBoundaryId?: string | null | undefined;
  /**
   * Row-level scope (#40). `'all'` (default for new shares) lets the
   * principal see every feature; `'own'` narrows to features they
   * created. Admins / item owner bypass at the service layer.
   */
  rowScope?: 'all' | 'own' | undefined;
  /**
   * Optional expiry timestamp (#84). Pass an ISO date string (or a
   * Date) to set a hard end-time for the share; pass `null` to
   * clear a previously-set expiry; omit the field to leave it
   * untouched. After the timestamp the share is filtered out at
   * request time and eventually swept by housekeeping cron.
   */
  expiresAt?: string | Date | null | undefined;
}

/**
 * Reject a proposed `data.storageKey` that does not belong to this
 * item type's own MinIO prefix. No-op for the 26 item types that do
 * not name an object, and for the absent / empty-string cases (an
 * upload that has not happened yet, and the UI's clear-the-file
 * action respectively).
 *
 * See `storage/asset-keys.ts` for why this is enforced rather than
 * trusted.
 */
export function assertItemAssetKey(
  itemType: string,
  data: unknown,
  prevData?: unknown,
): void {
  if (data === undefined || data === null || typeof data !== 'object') return;
  const prev =
    prevData && typeof prevData === 'object'
      ? (prevData as Record<string, unknown>)
      : {};
  for (const field of ASSET_KEY_FIELDS) {
    const key = (data as Record<string, unknown>)[field];
    // The derived keys (the COG and PMTiles a tile_layer is served
    // from, which the analysis worker downloads with its own
    // credentials) are checked when they change. A value carried over
    // unchanged from the stored item keeps every existing item saveable.
    if (field !== 'storageKey' && key === prev[field]) continue;
    if (assetKeyFor(itemType, key).ok) continue;
    throw new BadRequestException(
      `${field} must be an upload under ${
        ITEM_ASSET_KIND[itemType as keyof typeof ITEM_ASSET_KIND]
      }/ for a ${itemType} item.`,
    );
  }
  // The asset picker's public image key: File items only, and only
  // under the public image prefix. Empty or absent means none.
  const image = (data as Record<string, unknown>)[FILE_PUBLIC_IMAGE_FIELD];
  if (image === undefined || image === null || image === '') return;
  if (itemType === 'file' && isValidAssetKey(image, FILE_PUBLIC_IMAGE_KIND)) {
    return;
  }
  throw new BadRequestException(
    `${FILE_PUBLIC_IMAGE_FIELD} must be an upload under ${FILE_PUBLIC_IMAGE_KIND}/ on a file item.`,
  );
}

/** Fields in item data that name an object in the shared bucket. */
const ASSET_KEY_FIELDS = ['storageKey', 'cogStorageKey', 'pmtilesStorageKey'] as const;

/** Every storage key an item's data names: the asset fields, a File
 *  item's publicImageKey, and mosaic / multi-tile
 *  `sources[].storageKey`. */
export function itemDataStorageKeys(data: unknown): string[] {
  if (!data || typeof data !== 'object') return [];
  const d = data as Record<string, unknown>;
  const keys: string[] = [];
  for (const field of [...ASSET_KEY_FIELDS, FILE_PUBLIC_IMAGE_FIELD]) {
    const v = d[field];
    if (typeof v === 'string' && v.length > 0) keys.push(v);
  }
  // A hand-placed image keeps its original picture for later adjustment.
  const georef = d.georef as { sourceKey?: unknown } | null | undefined;
  if (georef && typeof georef.sourceKey === 'string' && georef.sourceKey.length > 0) {
    keys.push(georef.sourceKey);
  }
  if (Array.isArray(d.sources)) {
    for (const src of d.sources) {
      const v = (src as { storageKey?: unknown } | null)?.storageKey;
      if (typeof v === 'string' && v.length > 0) keys.push(v);
    }
  }
  return keys;
}

/**
 * `data` with every string value that is a bare bucket URL of a
 * private object of this install replaced by its API path (see
 * privatePathForBareUrl). Other strings are left as written.
 * Returns `data` itself when nothing changes.
 */
export function rewriteBareStorageUrls(
  data: Prisma.InputJsonValue,
  bases: BareUrlBases,
): Prisma.InputJsonValue {
  let changed = false;
  const text = JSON.stringify(data);
  const next = JSON.parse(text, (_k, v: unknown) => {
    if (typeof v !== 'string') return v;
    const path = privatePathForBareUrl(v, bases);
    if (path === null) return v;
    changed = true;
    return path;
  }) as Prisma.InputJsonValue;
  return changed ? next : data;
}

/** Options for writes whose `data` came straight from an HTTP body. */
export interface ClientWriteOptions {
  /** Storage keys in `data` are client-supplied: each must be issued
   *  to the caller or already referenced by this item. */
  clientKeys?: boolean;
  /** Note on the snapshot a data_layer save takes first. */
  snapshotNote?: string;
  /** Internal: reference ids the caller has just found readable
   *  (Save as), so create() does not look them up again. */
  checkedReferenceIds?: readonly string[];
  /** Told about a rule source that could not be pinned to one table, so the save response can show it (#1659). */
  onRuleWarning?: (warning: { code: 'rule-source-unmatched'; name: string }) => void;
}

/**
 * Reject author data that a client renders without escaping.
 *
 * - A tool's `open-url` action is passed to `location.assign`, so a
 *   `javascript:` URL would run on the portal origin for every viewer
 *   who presses the button. Only an app-relative path or an http(s)
 *   URL is stored. An empty URL stays allowed (a half-configured tool).
 * - A map layer's style colors are interpolated into legend SVG
 *   markup. A value with a quote or angle bracket is never a color.
 *
 * The web client checks both again at render time, because rows
 * written before this landed are still in the database.
 */
/**
 * Keys in item data that hold the id of another item. Pages build API
 * paths from these (`/api/portal/items/${itemId}/...`), so a value with
 * a slash, dot, `?`, `#`, `%` or backslash would steer a viewer's own
 * request to a different endpoint (the browser normalizes `..` before
 * the BFF sees it). The web app checks at each sink too; this stops a
 * crafted value from being stored at all.
 */
const ITEM_REF_KEY =
  /^(itemId|serviceItemId|dataLayerId|sourceItemId|targetItemId|formId|mapId|folderId|editorId|toolId|[a-z][A-Za-z]*ItemId|[a-z][A-Za-z]*BoundaryId)$/;
// eslint-disable-next-line no-control-regex
const UNSAFE_REF_VALUE = /[/\\?#%.\s\u0000-\u001f\u007f]/;
const REF_WALK_MAX_DEPTH = 64;

/** Paths of item-reference values that are not plain ids. */
export function findUnsafeItemRefs(data: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown, path: string, depth: number) => {
    if (depth > REF_WALK_MAX_DEPTH || out.length >= 5) return;
    if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, `${path}[${i}]`, depth + 1));
      return;
    }
    if (v === null || typeof v !== 'object') return;
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const p = path ? `${path}.${k}` : k;
      if (typeof x === 'string' && ITEM_REF_KEY.test(k) && UNSAFE_REF_VALUE.test(x)) {
        out.push(p);
      } else {
        walk(x, p, depth + 1);
      }
    }
  };
  walk(data, '', 0);
  return out;
}

export function assertRenderSafeData(itemType: string, data: unknown): void {
  if (data === undefined || data === null || typeof data !== 'object') return;
  const badRefs = findUnsafeItemRefs(data);
  if (badRefs.length > 0) {
    throw new BadRequestException(
      `Item references must be plain ids; invalid value at ${badRefs.join(', ')}.`,
    );
  }
  if (itemType === 'tool') {
    const action = (data as { action?: unknown }).action;
    if (action && typeof action === 'object') {
      const { kind, url } = action as { kind?: unknown; url?: unknown };
      if (
        kind === 'open-url' &&
        url !== undefined &&
        url !== '' &&
        safeNavigationUrl(url) === null
      ) {
        throw new BadRequestException(
          'A tool URL must be an http(s) URL or a path that starts with a single /.',
        );
      }
    }
  }
  if (itemType === 'data_collection') {
    // null means "no own-edit"; absent means no limit. Anything
    // else must be a real duration, so a typo cannot silently turn
    // into a different window.
    const win = (data as { ownEditWindow?: unknown }).ownEditWindow;
    if (win !== undefined && win !== null && !isValidOwnEditWindow(win)) {
      throw new BadRequestException(
        'ownEditWindow must be an ISO 8601 duration such as P30D, between one second and ten years, or null.',
      );
    }
    const access = (data as { collectorAccess?: unknown }).collectorAccess;
    if (access !== undefined && !isValidCollectorAccess(access)) {
      throw new BadRequestException(
        "collectorAccess must be { actions?: 'add' | 'add-edit' | 'add-edit-delete', rows?: 'own' | 'all' }.",
      );
    }
    const dcd = data as {
      mapId?: unknown;
      targets?: unknown;
      entry?: unknown;
    };
    if (
      dcd.entry !== undefined &&
      !(COLLECTION_ENTRIES as readonly unknown[]).includes(dcd.entry)
    ) {
      throw new BadRequestException(
        "entry must be 'map', 'form' or 'auto'.",
      );
    }
    if (dcd.targets !== undefined) {
      const ok =
        Array.isArray(dcd.targets) &&
        dcd.targets.length <= 50 &&
        dcd.targets.every((tg) => {
          const o = tg as { dataLayerId?: unknown; layerKey?: unknown } | null;
          return (
            !!o &&
            typeof o.dataLayerId === 'string' &&
            o.dataLayerId.length > 0 &&
            (o.layerKey === undefined || typeof o.layerKey === 'string')
          );
        });
      if (!ok) {
        throw new BadRequestException(
          'targets must be a list of up to 50 { dataLayerId, layerKey? } entries.',
        );
      }
    }
    const acc = (data as { gpsAccuracy?: unknown }).gpsAccuracy;
    if (acc !== undefined && acc !== null) {
      const req =
        acc && typeof acc === 'object'
          ? (acc as { requiredM?: unknown }).requiredM
          : undefined;
      const ok =
        !!acc &&
        typeof acc === 'object' &&
        !Array.isArray(acc) &&
        (req === undefined || req === null || isValidRequiredAccuracy(req));
      if (!ok) {
        throw new BadRequestException(
          `gpsAccuracy.requiredM must be a number from ${GPS_ACCURACY_MIN_M} to ${GPS_ACCURACY_MAX_M} metres, or null.`,
        );
      }
    }
    const confirmLocation = (data as { confirmLocation?: unknown }).confirmLocation;
    if (
      confirmLocation !== undefined &&
      confirmLocation !== null &&
      typeof confirmLocation !== 'boolean'
    ) {
      throw new BadRequestException('confirmLocation must be true or false.');
    }
    const networkId = (data as { networkId?: unknown }).networkId;
    if (
      networkId !== undefined &&
      networkId !== null &&
      (typeof networkId !== 'string' || !isUuidShape(networkId))
    ) {
      throw new BadRequestException('networkId must be the id of a network item.');
    }
    const tap = (data as { tapButtons?: unknown }).tapButtons;
    if (tap !== undefined && tap !== null) {
      const problems = tapBoardProblems(tap);
      if (problems.length > 0) {
        throw new BadRequestException(problems.slice(0, 3).join(' '));
      }
    }
    const hasMap = typeof dcd.mapId === 'string' && dcd.mapId.length > 0;
    const hasTargets = Array.isArray(dcd.targets) && dcd.targets.length > 0;
    if (!hasMap && !hasTargets) {
      throw new BadRequestException(
        'A data collection needs a map or at least one target layer.',
      );
    }
    if (dcd.entry === 'map' && !hasMap) {
      throw new BadRequestException(
        "entry 'map' needs a map; pick a map or use entry 'form'.",
      );
    }
  }
  if (itemType === 'map') {
    const bad = findUnsafeMapColors(data);
    if (bad.length > 0) {
      throw new BadRequestException(
        `Invalid color value at ${bad.join(', ')}.`,
      );
    }
    const layers = (data as { layers?: unknown } | null)?.layers;
    if (Array.isArray(layers)) {
      const issues: string[] = [];
      layers.forEach((l, i) => {
        const popup = (l as { popup?: unknown } | null)?.popup;
        for (const msg of panelConfigIssues(popup)) issues.push(`layers[${i}].${msg}`);
      });
      if (issues.length > 0) {
        throw new BadRequestException(`Invalid feature panel settings: ${issues.slice(0, 5).join('; ')}.`);
      }
    }
  }
}

/**
 * Drop theme tokens that are not safe `--app-*` values. A theme's
 * tokens are set as CSS custom properties on the root of every app
 * that uses it, for every viewer including anonymous ones, so a token
 * that names a real property or carries `url(...)` would restyle or
 * blank those apps or send each viewer to an outside host. Stripped
 * rather than refused so a theme that already holds a bad token can
 * still be saved. The appliers skip the same tokens on read.
 */
/**
 * Drop the fields only the server sets on a basemap (`keyConfigured`,
 * `resolvedTileUrl`, `resolvedStyleUrl`, #854). An editor reads a
 * keyed basemap with the key filled into `resolved*` and saves the
 * whole data object back; without this the key would be written into
 * item data in plain text.
 */
export function stripServerBasemapFields(itemType: string, data: unknown): unknown {
  if (itemType !== 'basemap') return data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const out = stripBasemapServerFields(data as Record<string, unknown>);
  // `keyed` is only meaningful while a URL still carries `{key}`; an
  // admin who pastes a plain URL over a preset leaves a basemap that
  // is no longer keyed, and must not look like one.
  const keyed = out.keyed;
  if (keyed !== undefined) {
    const carries = [out.tileUrl, out.styleUrl].some(
      (u) => typeof u === 'string' && u.includes(BASEMAP_KEY_PLACEHOLDER),
    );
    const param = (keyed as { param?: unknown } | null)?.param;
    if (
      !carries ||
      typeof param !== 'string' ||
      !BASEMAP_KEY_PARAM_PATTERN.test(param)
    ) {
      delete out.keyed;
    }
  }
  return out;
}

export function stripUnsafeThemeTokens(itemType: string, data: unknown): unknown {
  if (itemType !== 'theme' || !data || typeof data !== 'object') return data;
  const tokens = (data as { tokens?: unknown }).tokens;
  const bad = unsafeAppThemeTokenKeys(tokens);
  if (bad.length === 0) return data;
  const kept = { ...(tokens as Record<string, unknown>) };
  for (const k of bad) delete kept[k];
  return { ...(data as Record<string, unknown>), tokens: kept };
}

/**
 * Depth limit for the attribution walk. Item data blobs nest (a custom
 * app blueprint is the deepest thing we store) but nowhere near this
 * far; the bound exists so a hand-built payload of ten thousand nested
 * objects cannot overflow the stack on the write path.
 */
const ATTRIBUTION_WALK_MAX_DEPTH = 32;

/**
 * Clean every `attribution` string in an item's data blob.
 *
 * Attribution is rendered as HTML by MapLibre's AttributionControl, and
 * maplibre-gl <= 6.4.0 carries an XSS bypass in the sanitizer it uses to
 * do it (GHSA-jrc7-96c5-q579). We are pinned to 5.24.0 because maplibre
 * 6 removed `Map.transform`, which @deck.gl/mapbox still reads, so the
 * fix is to make sure nothing hostile is ever stored in the first
 * place. See `sanitizeAttributionHtml` for what survives and why.
 *
 * This is the authoritative enforcement point: create and update are the
 * only two ways an item's data_json changes, and every other writer goes
 * through one of them (`TileLayerService.finalizeUpload`, which lifts an
 * attribution out of an uploaded PMTiles header, PATCHes through
 * `update`). The render side sanitizes again because rows written before
 * this landed are still in the database.
 *
 * The walk is generic rather than a per-type list of paths, and that is
 * a deliberate call. Four shapes carry the field today: `basemap`,
 * `tile_layer` and `point_cloud` at the top level, and a `map` nested at
 * `layers[].source.attribution`. A per-type list would have to be
 * extended by whoever adds the fifth, silently ships a hole if they do
 * not, and is exactly the kind of duplicated list this codebase has
 * watched rot before.
 *
 * Returns the ORIGINAL object when nothing needed changing, so a save
 * that touches no attribution does not pay for a deep copy.
 */
export function sanitizeAttributionInData(data: unknown, depth = 0): unknown {
  if (depth > ATTRIBUTION_WALK_MAX_DEPTH) return data;
  if (Array.isArray(data)) {
    let changed = false;
    const next = data.map((entry) => {
      const cleaned = sanitizeAttributionInData(entry, depth + 1);
      if (cleaned !== entry) changed = true;
      return cleaned;
    });
    return changed ? next : data;
  }
  if (data === null || typeof data !== 'object') return data;

  const source = data as Record<string, unknown>;
  let changed = false;
  const entries: [string, unknown][] = [];
  for (const [key, value] of Object.entries(source)) {
    if (key === 'attribution' && typeof value === 'string') {
      const cleaned = sanitizeAttributionHtml(value);
      if (cleaned !== value) changed = true;
      entries.push([key, cleaned]);
      continue;
    }
    const cleaned = sanitizeAttributionInData(value, depth + 1);
    if (cleaned !== value) changed = true;
    entries.push([key, cleaned]);
  }
  // fromEntries defines own properties, so a `__proto__` key stays plain data.
  return changed ? Object.fromEntries(entries) : data;
}

/**
 * Ceiling for the transaction that deletes a v3 data layer's rows on
 * purge. Prisma's default is 5 s; a multi-million row layer needs
 * minutes. Generous on purpose: the delete holds no lock other users
 * wait on, and a purge that never finishes leaves rows behind for good.
 */
const PURGE_TX_TIMEOUT_MS = 60 * 60 * 1000;

const CONFIGURE_REFUSAL =
  'Changing this item\'s settings or configuration needs the owner, an org admin, or a Manage share. An edit share covers records, not the item itself.';

// Other control characters (escape sequences, U+2028/9) a log viewer could act on.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

@Injectable()
export class ItemsService {
  private readonly log = new Logger(ItemsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sharing: SharingService,
    private readonly dataLayerTables: DataLayerTablesService,
    private readonly snapshots: DataSnapshotService,
    private readonly notifications: NotificationsService,
    private readonly derivedLayers: DerivedLayersService,
    private readonly storage: StorageService,
    // #74: prunes offline_package rows whose area an author removed
    // from a data_collection. Lives in OfflinePackageCoreModule
    // (Prisma-only) precisely so this import is not a cycle.
    private readonly offlinePackages: OfflinePackageService,
    @Optional() private readonly audit?: AdminAuditService,
    // Resolves a field-queue manifest's user into a principal so the
    // schema-break notice reaches only people who can read the
    // deployment. Optional so unit tests can omit it; without it only
    // the deployment owner is notified.
    @Optional() private readonly authSync?: AuthSyncService,
    // Recomputes the stored extent of a layer, map or editor after a
    // data save, since that extent is not in the blob. Optional so
    // unit tests can omit it.
    @Optional() private readonly bboxRefresh?: ItemBboxRefreshService,
  ) {}

  private async noteAudit(
    user: AuthUser,
    action: 'item.access' | 'item.share' | 'item.unshare' | 'item.owner',
    itemId: string,
    outcome: AuditOutcome,
    detail: Record<string, unknown>,
  ): Promise<void> {
    if (!this.audit) return;
    await this.audit.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action,
      targetType: 'item',
      targetId: itemId,
      outcome,
      detail,
    });
  }

  async list(user: AuthUser, opts: ItemsListOptions = {}) {
    const where = await this.buildListWhere(user, opts);
    return this.redactLimitedDerivedRows(
      user,
      await this.queryListRows(user, where, opts),
    );
  }

  /**
   * Paged list plus a total count for the HTTP surface. Builds the
   * WHERE clause once and runs the page query and the count in
   * parallel so X-Total-Count always describes the same filter set
   * the rows came from (type / q / scope / bbox included). Kept
   * separate from list() so internal callers (smart folders, folder
   * resolution) keep the historic unbounded, no-count behaviour.
   */
  async listPaged(
    user: AuthUser,
    opts: ItemsListOptions = {},
  ): Promise<{ rows: unknown[]; total: number }> {
    const where = await this.buildListWhere(user, opts);
    const [rows, total] = await Promise.all([
      this.queryListRows(user, where, opts),
      this.prisma.item.count({ where }),
    ]);
    return { rows: await this.redactLimitedDerivedRows(user, rows), total };
  }

  /**
   * List form of the get() redaction: a derived layer row whose
   * inputs the caller reads only in part loses its stored extent.
   */
  private async redactLimitedDerivedRows(
    user: AuthUser,
    rows: unknown[],
  ): Promise<unknown[]> {
    const derivedIds = rows
      .filter((r) => (r as { type?: unknown }).type === 'derived_layer')
      .map((r) => (r as { id: string }).id);
    if (derivedIds.length === 0) return rows;
    // Full rows already carry the recipe; only lite rows need a read.
    const withData = new Map<string, unknown>();
    for (const r of rows) {
      const row = r as { id: string; type?: unknown; data?: unknown };
      if (row.type === 'derived_layer' && row.data !== undefined) {
        withData.set(row.id, row.data);
      }
    }
    const missing = derivedIds.filter((id) => !withData.has(id));
    const recipes = [
      ...[...withData].map(([id, data]) => ({ id, data })),
      ...(missing.length > 0
        ? await this.prisma.item.findMany({
            where: { id: { in: missing } },
            select: { id: true, data: true },
          })
        : []),
    ];
    // Derived layers on one page usually share inputs. One cache for
    // the whole page reads each input once instead of once per row.
    const nodes: DerivedNodeCache = new Map();
    const limited = new Set<string>();
    for (const r of recipes) {
      if ((await this.derivedInputScopeLimit(user, r.data, nodes)) !== null) {
        limited.add(r.id);
      }
    }
    if (limited.size === 0) return rows;
    return rows.map((r) => {
      const row = r as { id: string; bbox?: unknown; data?: unknown };
      if (!limited.has(row.id)) return r;
      return 'data' in row
        ? redactDerivedExtent(row as { data: unknown })
        : { ...row, bbox: [] };
    });
  }

  /**
   * Shared WHERE builder for list() / listPaged(). Async because
   * the spatial filter resolves candidate ids through a raw
   * PostGIS query before the Prisma query runs.
   */
  private async buildListWhere(
    user: AuthUser,
    opts: ItemsListOptions,
  ): Promise<Prisma.ItemWhereInput> {
    const where: Prisma.ItemWhereInput = opts.mine
      ? { ownerId: user.id, deletedAt: null }
      : this.sharing.listWhere(user);

    // Folder-share cascade was retired 2026-04-26 (#68). Folder
    // shares grant access to the folder itself (#63), not its
    // contents. Authors who want a folder's audience to also see
    // the items inside use the "Apply folder sharing" bulk action
    // on the folder page (#67), which writes real share rows on
    // each child item. Cleaner contract: items.list answers from
    // visibleWhere alone; no inherited-id splicing.
    if (opts.type) {
      where.type = Array.isArray(opts.type) ? { in: opts.type } : opts.type;
    }
    // Anyone may filter by owner. The result is still limited by
    // visibleWhere to items the caller can already see, so this only
    // narrows a list; it never widens one. The old admin-only rule
    // broke smart folders filtered by owner for everyone but that
    // owner and admins.
    if (opts.ownerId) where.ownerId = opts.ownerId;
    if (opts.sourceItemId) {
      where.data = { path: ['source', 'itemId'], equals: opts.sourceItemId };
    }
    // sharedWithGroupId (#100): restrict to items whose shares
    // include a row for the given group. Layered on top of the
    // existing visibleWhere so a user only sees items the group has
    // access to AND that they themselves are allowed to see (a non-
    // member would already be filtered out by visibleWhere).
    if (opts.sharedWithGroupId) {
      where.shares = {
        some: {
          principalType: 'group',
          principalId: opts.sharedWithGroupId,
        },
      };
    }
    if (opts.q) {
      // Default search is across title + description + tags.
      // Smart folders (#38) can narrow to a subset by passing
      // `searchFields`; every other caller passes nothing and
      // gets the all-three behaviour unchanged.
      const fields = opts.searchFields ?? ['title', 'description', 'tags'];
      const orClauses: Prisma.ItemWhereInput[] = [];
      if (fields.includes('title')) {
        orClauses.push({ title: { contains: opts.q, mode: 'insensitive' } });
      }
      if (fields.includes('description')) {
        orClauses.push({
          description: { contains: opts.q, mode: 'insensitive' },
        });
      }
      if (fields.includes('tags')) {
        orClauses.push({ tags: { has: opts.q } });
      }
      if (orClauses.length > 0) where.OR = orClauses;
    }
    // Spatial filter via the generated bbox_geom column + GiST
    // index. Done outside the Prisma `where` because Prisma can't
    // express geometry operators directly; the result is a SET of
    // ids that we intersect with the regular where via `id IN`.
    //
    // When an area filter is active we strictly restrict to spatial
    // item types (the user explicitly asked "what's in this area?";
    // folders / pick-lists / basemaps don't have a footprint and
    // shouldn't pad the result). We also drop the previous
    // pass-through for items with empty bbox: a stored `bbox = []`
    // means we don't know where the item lives, so we can't claim
    // it's inside the user's area. Items without a known extent
    // surface as "no results" rather than as false positives.
    // Note: data_layers/maps that haven't had their feature extent
    // computed yet (seeded fixtures, pre-#24 rows) will be hidden
    // here until something writes an extent into item.bbox.
    if (opts.bbox) {
      // One envelope, or two when the box crosses the antimeridian.
      const boxes = searchEnvelopes(
        opts.bbox,
        degreesFromKm(opts.bufferKm ?? 0),
      );
      const inArea = Prisma.join(
        boxes.map(
          ([bw, bs, be, bn]) =>
            Prisma.sql`"bbox_geom" && ST_MakeEnvelope(${bw}, ${bs}, ${be}, ${bn}, 4326)`,
        ),
        ' OR ',
      );
      // Filter trashed items out of the spatial id set up front. The
      // visibleWhere AND clause already excludes deletedAt != null
      // for the non-mine path, but $queryRaw runs against the bare
      // table so we need to repeat it here for safety. Prevents a
      // recently-deleted item from sneaking into search results just
      // because it has a non-null bbox_geom.
      //
      // The org / public / shared predicate and the type list are a
      // coarse pre-filter: visibleWhere still decides access below. A
      // whole-world box used to collect ids from every org and bind
      // them all back into the page query and the count. When the
      // list is held to the caller's org (common/list-scope.ts), the
      // pre-filter is too, so it never reads another org's rows; and a
      // list of the caller's own items needs only those.
      const listScope = ownOrgListScope(user);
      const reachable = listScope
        ? opts.mine
          ? Prisma.sql`"owner_id" = ${user.id}::uuid`
          : Prisma.sql`"org_id" = ${listScope.orgId}::uuid`
        : Prisma.sql`(
            "org_id" = ${user.orgId}::uuid
            OR "access" = 'public'
            OR EXISTS (SELECT 1 FROM "item_share" s WHERE s."item_id" = "item"."id")
          )`;
      const ids = await this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "item"
        WHERE "bbox_geom" IS NOT NULL
          AND "deleted_at" IS NULL
          AND "type" IN (
            'map', 'data-layer', 'arcgis-service',
            'wms-service', 'wfs-service', 'geo-boundary'
          )
          AND ${reachable}
          AND (${inArea})
      `;
      const idSet = ids.map((r) => r.id);
      // visibleWhere(user) returns `{ AND: [access, { deletedAt: null }] }`
      // so `where.AND` is already populated. Direct assignment would
      // overwrite the deletedAt filter (this used to leak trashed
      // items into spatial search results in the "All items" view).
      // Preserve the existing AND clauses by appending instead.
      const existingAnd = Array.isArray(where.AND)
        ? where.AND
        : where.AND
          ? [where.AND]
          : [];
      where.AND = [
        ...existingAnd,
        {
          type: {
            in: [
              'map',
              'data_layer',
              'arcgis_service',
              'wms_service',
              'wfs_service',
              'geo_boundary',
            ],
          },
        },
        { id: { in: idSet } },
      ];
    }
    return where;
  }

  /**
   * Run the list SELECT (plus lite-mode annotations) for a prebuilt
   * WHERE clause. Split from list() so listPaged() can reuse the
   * exact same projection while running the count off the same
   * WHERE object.
   */
  private async queryListRows(
    user: AuthUser,
    where: Prisma.ItemWhereInput,
    opts: ItemsListOptions,
  ) {
    // Lightweight per-call timing log behind the ITEMS_LIST_TIMING env
    // flag so a slow load can be diagnosed without hand-instrumenting
    // every request. Overhead is one Date.now() per phase so it is
    // safe to leave on in production if needed.
    const traceTiming = process.env.ITEMS_LIST_TIMING === '1';
    const tStart = traceTiming ? Date.now() : 0;
    // Include shares in the list response so the items page can render
    // sharing badges without a second round-trip per item. Most items
    // have zero-to-single-digit share rows, so the extra join is cheap
    // and far better than N+1 fetches on the client.
    // Also include a lean owner projection (username, fullName, avatar)
    // so the Owner column can render without N+1 lookups.
    //
    // Lite mode (#52): omit the heavy data_json blob from the
    // response. The list view doesn't need most of what's in there;
    // arcgis_service items get a derived `_subLayerCount` attached
    // below so the dialog can still render the "+N layers" badge.
    const baseSelect = {
      id: true,
      orgId: true,
      ownerId: true,
      type: true,
      title: true,
      description: true,
      tags: true,
      thumbnailUrl: true,
      // #66: auto-thumbnail design blob.  Small (under 200 bytes per
      // row); cheap to ship in the list payload so consumers don't
      // need a second request to render the SVG fallback.
      thumbnailDesign: true,
      license: true,
      openData: true,
      // Marks the catalog every org gets at creation (basemaps, print
      // templates, app templates, themes). The items page uses it to
      // tell a brand-new workspace from one with real work in it.
      seedKind: true,
      storageRef: true,
      access: true,
      createdAt: true,
      updatedAt: true,
      deletedAt: true,
      bbox: true,
      bboxSrs: true,
      shares: true,
      owner: {
        select: {
          id: true,
          username: true,
          fullName: true,
          avatarUrl: true,
        },
      },
    } as const;
    // Pagination is opt-in at this layer: the HTTP controller always
    // passes a bounded limit (default 500, cap 1000) while internal
    // callers omit both knobs and keep the full result set. Built as
    // conditional spreads so an absent knob never reaches Prisma as
    // an explicit-undefined key (exactOptionalPropertyTypes).
    const page = {
      ...(typeof opts.limit === 'number' && opts.limit > 0
        ? { take: Math.floor(opts.limit) }
        : {}),
      ...(typeof opts.offset === 'number' && opts.offset > 0
        ? { skip: Math.floor(opts.offset) }
        : {}),
    };
    // The id breaks ties between rows saved in the same instant, so a caller reading the list page by page
    // (limit and offset) never gets a row twice or misses one at a page edge.
    const rows = opts.lite
      ? await this.prisma.item.findMany({
          where,
          select: baseSelect,
          orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
          ...page,
        })
      : await this.prisma.item.findMany({
          where,
          select: { ...baseSelect, data: true },
          orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
          ...page,
        });

    let result: unknown[] = rows;
    if (opts.lite) {
      // Compute _subLayerCount for arcgis_service rows in one
      // targeted raw query. Postgres reads only the JSONB path we
      // care about (selectedLayerIds length, falling back to layers
      // length, then 0) so the trip back is a couple of integers
      // per row, not the whole metadata blob. Layered on top of
      // the slim findMany so the network payload stays small.
      const arcIds = rows
        .filter((r) => r.type === 'arcgis_service')
        .map((r) => r.id);
      const counts = new Map<string, number>();
      if (arcIds.length > 0) {
        const counted = await this.prisma.$queryRaw<
          Array<{ id: string; sublayer_count: number }>
        >`
          SELECT id::text AS id,
                 COALESCE(
                   jsonb_array_length(data_json -> 'selectedLayerIds'),
                   jsonb_array_length(data_json -> 'layers'),
                   0
                 )::int AS sublayer_count
          FROM "item"
          WHERE id = ANY(${arcIds}::uuid[])
        `;
        for (const c of counted) counts.set(c.id, c.sublayer_count);
      }

      // Compute lite-mode annotations for data_layer rows in one
      // targeted raw query. The lite findMany strips `data` to keep
      // the wire payload small, but downstream UI surfaces (the
      // derived-layer wizard, future analysis tools) need three
      // small derived facts:
      //   - `_storageType`: tells v1 inline-GeoJSON apart from v2 /
      //     v3 PostGIS-backed layers.
      //   - `_layers`: for v3 multi-layer items, the per-sublayer
      //     {id, label, geometryType} list so the picker can flatten
      //     sublayers into selectable rows.
      // Reads only the JSON paths we care about so the trip back is
      // one string + a small array per row, not the whole metadata
      // blob.
      const dataLayerIds = rows
        .filter((r) => r.type === 'data_layer')
        .map((r) => r.id);
      const storageTypes = new Map<string, string>();
      const sublayerInfo = new Map<
        string,
        Array<{ id: string; label: string; geometryType: string | null }>
      >();
      if (dataLayerIds.length > 0) {
        const storage = await this.prisma.$queryRaw<
          Array<{
            id: string;
            storage_type: string | null;
            layers: unknown;
          }>
        >`
          SELECT id::text AS id,
                 (data_json ->> 'storageType') AS storage_type,
                 (data_json -> 'layers')        AS layers
          FROM "item"
          WHERE id = ANY(${dataLayerIds}::uuid[])
        `;
        for (const s of storage) {
          if (s.storage_type) storageTypes.set(s.id, s.storage_type);
          if (Array.isArray(s.layers)) {
            const slim: Array<{
              id: string;
              label: string;
              geometryType: string | null;
            }> = [];
            for (const raw of s.layers as unknown[]) {
              if (!raw || typeof raw !== 'object') continue;
              const o = raw as Record<string, unknown>;
              if (typeof o.id !== 'string') continue;
              slim.push({
                id: o.id,
                label: typeof o.label === 'string' ? o.label : o.id,
                geometryType:
                  typeof o.geometryType === 'string'
                    ? (o.geometryType as string)
                    : null,
              });
            }
            sublayerInfo.set(s.id, slim);
          }
        }
      }

      // Compute the `_template` discriminator for web_app rows.
      // Now that the list strips data_json by default, the items
      // page still needs to know whether a web_app row is an
      // editor / viewer / custom app to deep-link "Open" into the
      // right runtime and to drive the template facet. One string
      // per row instead of the full app config. The two boolean
      // key-existence probes reproduce the legacy-shape tolerance
      // in shared-types isEditorItem / isViewerItem (rows saved
      // before the WebAppData wrapper fix carry no `template` key
      // but are structurally recognisable).
      const webAppIds = rows
        .filter((r) => r.type === 'web_app')
        .map((r) => r.id);
      const templates = new Map<string, string | null>();
      if (webAppIds.length > 0) {
        const tpl = await this.prisma.$queryRaw<
          Array<{
            id: string;
            template: string | null;
            has_targets: boolean;
            has_snapping: boolean;
            has_tools: boolean;
          }>
        >`
          SELECT id::text AS id,
                 (data_json ->> 'template')          AS template,
                 jsonb_exists(data_json, 'targets')  AS has_targets,
                 jsonb_exists(data_json, 'snapping') AS has_snapping,
                 jsonb_exists(data_json, 'tools')    AS has_tools
          FROM "item"
          WHERE id = ANY(${webAppIds}::uuid[])
        `;
        for (const t of tpl) {
          const legacyShape =
            t.has_targets && t.has_snapping
              ? 'editor'
              : t.has_targets && t.has_tools
                ? 'viewer'
                : null;
          templates.set(t.id, t.template ?? legacyShape);
        }
      }

      result = rows.map((r) => {
        if (r.type === 'arcgis_service') {
          return { ...r, _subLayerCount: counts.get(r.id) ?? 0 };
        }
        if (r.type === 'data_layer') {
          // Default to 'inline' (v1) when the field is absent so the
          // client never has to special-case "missing means v1".
          return {
            ...r,
            _storageType: storageTypes.get(r.id) ?? 'inline',
            _layers: sublayerInfo.get(r.id) ?? [],
          };
        }
        if (r.type === 'web_app') {
          return { ...r, _template: templates.get(r.id) ?? null };
        }
        return r;
      });
    }

    if (traceTiming) {
      const tFindDone = Date.now();
      const typeLabel = Array.isArray(opts.type)
        ? opts.type.join('|')
        : (opts.type ?? 'any');
      // Pass user-influenced values (typeLabel, q) as separate args
      // rather than interpolating them into the format string. Keeps
      // any CR/LF or format-specifier characters from corrupting the
      // log stream (CodeQL js/log-injection). The old inherit phase
      // died with the where-builder split; findMany now measures
      // this method's whole query + annotation span.
      // eslint-disable-next-line no-console
      console.log(
        '[items.list] type=%s mine=%s lite=%s qlen=%d rows=%d ' +
          'findMany=%dms total=%dms',
        typeLabel.replace(/[\r\n]/g, ' ').replace(CONTROL_CHARS, ' '),
        opts.mine ?? false,
        opts.lite ?? false,
        String(opts.q ?? '').length,
        rows.length,
        tFindDone - tStart,
        tFindDone - tStart,
      );
    }
    // #66: surface the auto-thumbnail URL for rows without an
    // uploaded image. Compute from the design blob + updatedAt
    // cache-buster so renames refresh the rendering.
    const redacted = await Promise.all(
      (result as Array<{
        id: string;
        updatedAt: Date;
        thumbnailUrl: string | null;
        thumbnailDesign?: Prisma.JsonValue | null;
      }>).map(async (r) =>
        this.stripShareRoster(
          user,
          await this.projectMapForList(user, this.redactRow(user, r)),
        ),
      ),
    );
    return redacted.map(synthesizeThumbnailUrl);
  }

  /**
   * get() shows a viewer of a map only the layers they may see, and
   * strips each layer's access roster. The full list (?full=1)
   * returned the raw map, so the same viewer could read the hidden
   * layers there. Apply the same projection to full map rows the
   * caller cannot edit. Lite rows carry no data and pass through.
   */
  private async projectMapForList<T>(user: AuthUser, row: T): Promise<T> {
    const r = row as T & { type?: string; data?: unknown; shares?: ItemShare[] };
    if (r.type !== 'map' || r.data === undefined) return row;
    if (this.sharing.canEdit(user, r as unknown as Item, r.shares ?? [])) {
      return row;
    }
    return { ...r, data: await this.filterMapForViewer(user, r.data) } as T;
  }

  /**
   * The share roster (who else has access, at what tier, with which
   * clip) is for the people who manage sharing: the owner and admins
   * of the item's org. One exception: someone who can edit a map
   * gets who the map is shared with (principal ids only, no tier or
   * clip), because the map's per-layer access matrix has a column per
   * principal. Everyone else gets an empty list. Run it last, after
   * anything that needs the shares to decide what the caller may see.
   */
  stripShareRoster<T>(user: AuthUser, row: T): T {
    const r = row as T & { type?: string; shares?: ItemShare[] };
    if (!Array.isArray(r.shares) || r.shares.length === 0) return row;
    if (this.sharing.canAdmin(user, r as unknown as Item)) return row;
    if (
      r.type === 'map' &&
      this.sharing.canEdit(user, r as unknown as Item, r.shares)
    ) {
      return {
        ...r,
        shares: r.shares.map((s) => ({
          itemId: s.itemId,
          principalType: s.principalType,
          principalId: s.principalId,
        })),
      } as T;
    }
    return { ...r, shares: [] } as T;
  }

  /**
   * Can each principal read each item? Answers yes or no per pair and
   * never returns a roster. The sharing panel uses it to find
   * dependencies a sharee cannot open, now that item reads only show
   * the share list to people who manage sharing.
   *
   * Items the caller cannot read are left out, the same as the batch
   * permissions route. Principals outside the caller's org, unknown
   * ones and trashed groups are left out too. Keys are
   * `<itemId>` then `user:<id>` or `group:<id>`.
   */
  async principalAccess(
    user: AuthUser,
    itemIds: readonly string[],
    principals: ReadonlyArray<{ type: 'user' | 'group'; id: string }>,
  ): Promise<Record<string, Record<string, boolean>>> {
    const users = new Map<string, AuthUser>();
    const groups = new Set<string>();
    for (const p of principals) {
      if (p.type === 'user') {
        if (users.has(p.id) || !this.authSync) continue;
        const principal = await this.authSync.principalForUserId(p.id);
        if (principal && principal.orgId === user.orgId) {
          users.set(p.id, principal);
        }
      } else if (!groups.has(p.id)) {
        const group = await this.prisma.group.findFirst({
          where: { id: p.id, orgId: user.orgId, deletedAt: null },
          select: { id: true },
        });
        if (group) groups.add(p.id);
      }
    }
    const out: Record<string, Record<string, boolean>> = {};
    for (const id of itemIds) {
      let item: Awaited<ReturnType<ItemsService['get']>>;
      try {
        item = await this.get(user, id);
      } catch {
        continue;
      }
      const shares = item.shares ?? [];
      const row: Record<string, boolean> = {};
      for (const [uid, principal] of users) {
        row[`user:${uid}`] = this.sharing.canRead(principal, item, shares);
      }
      for (const gid of groups) {
        // A group reaches an item that is public, org-wide in the
        // group's org (groups are always in the caller's org here), or
        // shared to the group by a share that has not expired.
        row[`group:${gid}`] =
          item.access === 'public' ||
          reachesOrgTier(user, item) ||
          shares.some(
            (s) =>
              s.principalType === 'group' &&
              s.principalId === gid &&
              (!s.expiresAt || new Date(s.expiresAt).getTime() > Date.now()),
          );
      }
      out[id] = row;
    }
    return out;
  }

  /** Apply redactItemData to a list or detail row that carries `data`. */
  redactRow<T>(user: AuthUser, row: T): T {
    const r = row as T & {
      type?: string;
      data?: unknown;
      shares?: ItemShare[];
    };
    if (r.data === undefined || typeof r.type !== 'string') return row;
    const canEdit = this.sharing.canEdit(
      user,
      r as unknown as Item,
      r.shares ?? [],
    );
    return {
      ...r,
      data: redactItemData(r.type, r.data, {
        itemTitle: (r as { title?: string }).title,
        canEdit,
        canConfigure: this.sharing.canConfigure(
          user,
          r as unknown as Item,
          r.shares ?? [],
        ),
        readsAllFeatures: (policy) =>
          this.sharing.readsAllFeatures(
            user,
            r as unknown as Item,
            r.shares ?? [],
            policy,
          ),
      }),
    } as T;
  }

  /**
   * List the caller's trash. We deliberately scope this to items the
   * caller actually owns (plus org-admin) rather than anything they
   * could see-and-edit while it was live, so a collaborator can't
   * surface or restore someone else's deleted content. Owner-only
   * matches what users expect from a "my recycle bin" metaphor.
   */
  async listTrash(user: AuthUser, page?: { limit: number; offset: number }) {
    const where: Prisma.ItemWhereInput =
      user.orgRole === 'admin'
        ? { orgId: user.orgId, deletedAt: { not: null } }
        : { ownerId: user.id, deletedAt: { not: null } };
    const rows = await this.prisma.item.findMany({
      where,
      // id breaks ties so pages do not overlap or skip rows that were
      // deleted together (a folder cascade shares one deletedAt).
      orderBy: [{ deletedAt: 'desc' }, { id: 'asc' }],
      ...(page ? { take: page.limit, skip: page.offset } : {}),
      // The trash view never shows an item's content, and an admin's
      // trash can hold every deleted item in the org, some with large
      // blobs. Leave `data` out so the list stays small. Paging is
      // optional: the demo purge script reads the whole list.
      omit: { data: true },
      // Same lean owner projection as the live list and the detail
      // read. An org admin's trash shows other people's items, so the
      // rows need an owner label, and the pre-snapshot demo purge
      // (infra/cleanup-non-admin.mjs) keys its keep-or-purge decision
      // on owner.username and hard-aborts when it is missing. This
      // include is what that guard tripped on the first v0.9.0 golden
      // refresh: the endpoint had never serialized the owner at all.
      include: {
        owner: {
          select: {
            id: true,
            username: true,
            fullName: true,
            avatarUrl: true,
          },
        },
      },
    });
    // An org admin's trash shows other people's items: redact like
    // every other list.
    return rows.map((r) => this.redactRow(user, r));
  }

  /**
   * Items shared to this person or to a group they are in, in their own
   * organization, newest first. Only the fields a list needs.
   */
  async sharedWithMe(user: AuthUser) {
    const principals: Prisma.ItemShareWhereInput[] = [
      { principalType: 'user', principalId: user.id },
    ];
    if (user.groupIds.length > 0) {
      principals.push({ principalType: 'group', principalId: { in: user.groupIds } });
    }
    return this.prisma.item.findMany({
      where: {
        orgId: user.orgId,
        deletedAt: null,
        shares: {
          some: {
            AND: [
              { OR: principals },
              { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
            ],
          },
        },
      },
      select: { id: true, type: true, title: true, description: true, updatedAt: true },
      orderBy: { updatedAt: 'desc' },
      take: 200,
    });
  }

  async get(user: AuthUser, id: string, opts: { includeTrashed?: boolean } = {}) {
    const found = await this.prisma.item.findFirst({
      where: { id },
      include: {
        shares: true,
        // Same lean owner projection the list endpoint uses, so the
        // detail page header can render "Owner: Contributor User" without
        // a separate lookup.
        owner: {
          select: {
            id: true,
            username: true,
            fullName: true,
            avatarUrl: true,
          },
        },
      },
    });
    if (!found) throw new NotFoundException('Item not found');
    // A public item of another org comes back with no owner under the
    // org lock; its owner's name is public, so fill it.
    const [item] = (await fillPublicCredits(this.prisma, [found])) as [typeof found];
    // Trashed items are invisible to anyone except the owner and org admins,
    // and only when they explicitly ask for trashed items. This keeps a
    // soft-deleted item out of the normal read path entirely.
    if (item.deletedAt) {
      if (!opts.includeTrashed) throw new NotFoundException('Item not found');
      if (!this.sharing.canAdmin(user, item)) {
        throw new NotFoundException('Item not found');
      }
      return withMetaUi(synthesizeThumbnailUrl(item));
    }
    if (!this.sharing.canRead(user, item, item.shares)) {
      // Don't leak existence; return 404 instead of 403 for unauthenticated reads
      throw new NotFoundException('Item not found');
    }
    // Viewers of a web map see a layer-filtered copy so the matrix
    // acts as actual enforcement (not just UI). Editors and admins
    // see the raw data so they can edit the matrix itself.
    if (
      item.type === 'map' &&
      !this.sharing.canEdit(user, item, item.shares)
    ) {
      const filtered = await this.filterMapForViewer(user, item.data);
      // Cast back to the original shape: filter returns `unknown`
      // because the dataJson contract is loose, but the rest of the
      // service expects Prisma's `JsonValue` so callers of get() see
      // the same type regardless of branch.
      return withMetaUi(
        synthesizeThumbnailUrl({
          ...item,
          data: filtered as typeof item.data,
        }),
      );
    }
    if (
      item.type === 'derived_layer' &&
      (await this.derivedInputScopeLimit(user, item.data)) !== null
    ) {
      return withMetaUi(synthesizeThumbnailUrl(redactDerivedExtent(item)));
    }
    return withMetaUi(synthesizeThumbnailUrl(item));
  }

  /**
   * get() for a response body. get() itself returns the stored data
   * because update() and other internal callers build on it (the map
   * Save merge needs the anonymous markup tokens). Anything that sends
   * an item to a client goes through this instead.
   */
  async getForReader(
    user: AuthUser,
    id: string,
    opts: { includeTrashed?: boolean } = {},
  ) {
    return withMapDefaultsForReader(
      this.stripShareRoster(
        user,
        this.redactRow(user, await this.get(user, id, opts)),
      ),
    );
  }

  /**
   * Apply per-layer access for a viewer. Walks each layer in the
   * web map and:
   *   1. Drops it if the viewer has no item-level access to the
   *      layer's backing source (data_layer today; arcgis_service
   *      + future types slot in the same way).
   *   2. Drops it if the layer's access policy is `custom` and the
   *      viewer has neither a direct entry nor a group entry with
   *      view=true.
   *   3. Annotates it with `effective: { view, query, edit }` so the
   *      client can gate popups / editing without re-deriving the
   *      permissions locally. `access.entries` is stripped so the
   *      full roster never leaves the server for non-editors.
   *
   * Backing items are fetched in a single batched query. Items the
   * caller can't read are treated the same as "doesn't exist".
   */
  async filterMapForViewer(
    viewer: AuthUser | null,
    rawData: unknown,
  ): Promise<unknown> {
    if (!rawData || typeof rawData !== 'object') return rawData;
    const data = rawData as {
      layers?: Array<Record<string, unknown>>;
    };
    // Entries that are not objects are dropped: a malformed blob
    // must not make the map unreadable for every viewer.
    const layers = (Array.isArray(data.layers) ? data.layers : []).filter(
      (l): l is Record<string, unknown> => !!l && typeof l === 'object',
    );
    // Fetch each backing data_layer / arcgis_service item and
    // its shares in one round-trip. Only layers that use an item id
    // are relevant; url / inline sources have no separate gatekeeping.
    const backingItemIds = new Set<string>();
    for (const l of layers) {
      const id = mapLayerBackingItemId(l);
      if (id !== null) backingItemIds.add(id);
    }
    const backingItems =
      backingItemIds.size > 0
        ? await this.prisma.item.findMany({
            where: { id: { in: [...backingItemIds] }, deletedAt: null },
            include: { shares: true },
          })
        : [];
    const byId = new Map(backingItems.map((i) => [i.id, i]));

    const out: Array<Record<string, unknown>> = [];
    for (const layer of layers) {
      const backingId = mapLayerBackingItemId(layer);
      if (backingId !== null) {
        const target = byId.get(backingId);
        if (!target) continue;
        // A null viewer is an anonymous reader of a public map: only
        // public sources are readable to them.
        const readable = viewer
          ? this.sharing.canRead(viewer, target, target.shares)
          : target.access === 'public';
        if (!readable) continue;
      }

      const access = (
        layer as {
          access?: {
            policy?: 'inherit' | 'custom';
            entries?: Array<{
              principalType: 'user' | 'group' | 'everyone';
              principalId: string;
              view: boolean;
              query: boolean;
              edit: boolean;
            }>;
          };
        }
      ).access;

      let effective = { view: true, query: true, edit: false };
      if (access?.policy === 'custom') {
        // A user or group entry for the viewer decides. A viewer no
        // entry names (an org member reaching the map through org-wide
        // sharing, or an anonymous reader of a public map) gets the
        // "Everyone else" entry, and with none the layer is hidden.
        const entries = Array.isArray(access.entries) ? access.entries : [];
        const entry =
          entries.find((e) => {
            if (!viewer || !e || typeof e !== 'object') return false;
            if (e.principalType === 'user') return e.principalId === viewer.id;
            if (e.principalType === 'group') {
              return viewer.groupIds.includes(e.principalId);
            }
            return false;
          }) ??
          entries.find(
            (e) => !!e && typeof e === 'object' && e.principalType === 'everyone',
          );
        if (!entry || !entry.view) continue;
        effective = {
          view: !!entry.view,
          query: !!entry.query,
          edit: !!entry.edit,
        };
      }

      const { access: _access, ...rest } = layer as Record<string, unknown> & {
        access?: unknown;
      };
      out.push({
        ...rest,
        // Preserve the policy so the client knows whether limits
        // applied, but drop the full entries array: that's who-
        // else-sees-what, not something a viewer should enumerate.
        access: { policy: access?.policy ?? 'inherit', entries: [] },
        effective,
      });
    }

    return { ...(data as Record<string, unknown>), layers: out };
  }

  async create(
    user: AuthUser,
    input: CreateItemInput,
    opts: ClientWriteOptions = {},
  ) {
    // The authorization gate for creating anything at all.
    //
    // This had no check of any kind, which made ownership a
    // privilege-escalation route rather than a boundary. Cedar's
    // first rule is "owners can do anything to their own items" and
    // is deliberately role-blind, so a viewer who POSTed here became
    // the ownerId of the result and immediately held edit, share and
    // delete on it. The rest of the ACL is fail-closed and correct;
    // the hole was that a viewer could mint themselves something to
    // be the owner of.
    //
    // `can_publish_items` is withheld from the viewer baseline and
    // has been the intended gate since the capability catalog
    // landed. AnalysisService and SamplesService were already
    // checking it before calling this method, which is what kept the
    // two most obvious creation paths honest and hid the gap in the
    // general one. Checking it here covers every caller instead, and
    // those two keep their checks because they fail earlier with a
    // message about the specific action.
    if (!hasCapability(user, 'can_publish_items')) {
      throw new ForbiddenException(
        'Creating items requires the contributor or admin role.',
      );
    }
    // Creating straight into org or public access is sharing, the same
    // as widening access in update(). Every creation path (POST /items,
    // AGO import, web map JSON import, drawing promotion) comes through
    // here, so this one check covers them all.
    if (input.access !== undefined && input.access !== 'private') {
      assertCanShare(user);
      await this.assertNoOpenMove({ type: input.type, data: input.data });
    }
    // An install that serves many orgs keeps every data layer in the
    // shared observation table (version 3), never in a per-item table.
    assertCurrentDataLayerVersion(input.type, input.data);
    // Every item the new data refers to must be readable by its author.
    // A map layer elevation hint they cannot read is left out instead.
    const checkedData = await this.assertNewReferencesReadable(
      user,
      null,
      { type: input.type, data: input.data },
      input.id,
      opts.checkedReferenceIds,
    );
    if (checkedData !== input.data) {
      input = { ...input, data: checkedData as Prisma.InputJsonValue };
    }
    // A new data layer starts without the fields only the server may set.
    if (input.type === 'data_layer') {
      input = { ...input, data: dropServerOwnedLayerKeys(input.data) as Prisma.InputJsonValue };
    }

    // For map items, resolve the empty-string basemap sentinel from
    // DEFAULT_MAP to the org's default seeded basemap (OpenStreetMap,
    // see default-basemap.ts, then any seeded, then any) item UUID so
    // every new map opens against a real basemap without the client
    // needing to know any UUIDs up front.
    let resolvedData: Prisma.InputJsonValue =
      input.type === 'map'
        ? ((await this.resolveDefaultBasemap(
            user.orgId,
            input.data,
          )) as Prisma.InputJsonValue)
        : input.data;
    // Record who ticked each layer's "Editable in field deployments" switch.
    if (input.type === 'map') {
      resolvedData = stampEditableSetBy(null, resolvedData, user.id) as Prisma.InputJsonValue;
    }

    // A new data collection starts with the default collector access
    // (add and edit everyone's records). One that already exists has no
    // setting and grants nothing, so an upgrade never widens access.
    if (
      input.type === 'data_collection' &&
      resolvedData !== null &&
      typeof resolvedData === 'object' &&
      !Array.isArray(resolvedData) &&
      !('collectorAccess' in resolvedData)
    ) {
      // A collection that uses a map lends nothing by default: people edit a layer through their own
      // access, and the owner chooses to lend. A form-first collection keeps the default.
      const hasMap =
        typeof (resolvedData as { mapId?: unknown }).mapId === 'string' &&
        (resolvedData as { mapId: string }).mapId.length > 0;
      resolvedData = {
        ...(resolvedData as Record<string, Prisma.InputJsonValue>),
        collectorAccess: hasMap ? { actions: 'none', rows: 'all' } : { ...DEFAULT_COLLECTOR_ACCESS },
      } as Prisma.InputJsonValue;
    }

    // For derived_layer items, validate the recipe + compute the
    // cached outputSchema and bbox before persisting. The source
    // ACL check is run here (not in DerivedLayersService) so the
    // module dependency stays one-directional.
    if (input.type === 'derived_layer') {
      resolvedData = (await this.enrichDerivedLayerData(
        user,
        input.data,
        user.orgId,
      )) as Prisma.InputJsonValue;
    }
    if (input.type === 'map') {
      resolvedData = (await this.resolveMapExpressionSources(
        user,
        resolvedData,
      )) as Prisma.InputJsonValue;
    }
    if (input.type === 'report_template') {
      resolvedData = reportTemplateDataOrThrow(resolvedData ?? {}) as unknown as Prisma.InputJsonValue;
    }
    if (input.type === 'print_template') assertPrintTemplateData(resolvedData);

    // For form items (#281c), auto-materialize a paired data_layer
    // unless the form already declares a linkedLayerId. This is the
    // load-bearing decision from #281: every form gets a durable,
    // typed home for its submissions from creation time. The form's
    // data records the layer id + sublayer key so the runtime, the
    // designer, and any future schema-mutation pipeline all know
    // where submissions go.
    //
    // Created-then-cleanup pattern (not a Prisma transaction)
    // because dataLayerTables.reconcile fires raw DDL outside the user
    // transaction. If the form persist fails after the layer was
    // created, we delete the orphan layer.
    let pairedLayerId: string | null = null;
    if (input.type === 'form') {
      const formData = (resolvedData ?? {}) as Record<string, unknown>;
      const alreadyLinked =
        typeof formData.linkedLayerId === 'string'
          && formData.linkedLayerId.length > 0;
      // Check the form itself before anything is created for it, so a
      // bad pattern does not leave an orphan submissions layer behind.
      assertNoReservedQuestionIds(formData);
      const formChecked = stampFormEngineVersion(formData as Prisma.InputJsonValue);
      clearMapRulesCache(); // a saved form can add or drop a map question
      assertFormPatternsCompile(formChecked);
      assertFormNotifyLimits(formChecked);
      if (alreadyLinked) {
        // Submissions are written into this layer with no further
        // check by the submitter, so linking is an edit of the layer.
        await this.assertFormLinkTarget(
          user,
          user.orgId,
          formData.linkedLayerId as string,
        );
      } else {
        const paired = await this.createPairedDataLayerForForm(
          user,
          input.title,
        );
        pairedLayerId = paired.layerItemId;
        resolvedData = {
          ...formData,
          linkedLayerId: paired.layerItemId,
          linkedLayerKey: paired.layerKey,
        } as Prisma.InputJsonValue;
      }
      // Same server-state rule as the link above: the engine version
      // a form needs is derived from its content on every write and
      // never taken from the client.
      resolvedData = stampFormEngineVersion(
        withoutRetiredIds(resolvedData),
      ) as Prisma.InputJsonValue;
      clearMapRulesCache(); // a saved form can add or drop a map question
      assertFormPatternsCompile(resolvedData);
      assertFormNotifyLimits(resolvedData);
    }

    let row;
    try {
      // Same pin as update(): a file / tile_layer / point_cloud item may
      // only reference an upload under its own prefix. The new-item
      // wizard legitimately posts a presigned key here, so this
      // validates rather than strips.
      assertItemAssetKey(input.type, resolvedData);
      assertRenderSafeData(input.type, resolvedData);
      // Per-layer vector tile settings: refuse an out-of-range value
      // here, where every data_layer write passes, rather than at tile
      // time where a bad value could only be ignored.
      if (input.type === 'data_layer') {
        resolvedData = normalizeTileSettingsInData(
          resolvedData,
        ) as Prisma.InputJsonValue;
        resolvedData = normalizeRelationSettingsInData(
          resolvedData,
        ) as Prisma.InputJsonValue;
      }
      if (opts.clientKeys) {
        await assertKeysAttachable(
          this.prisma,
          user,
          itemDataStorageKeys(resolvedData),
        );
        await this.settleNewKeys(itemDataStorageKeys(resolvedData), [], user.orgId);
      }
      // The creator owns the item, so the code it starts with is theirs.
      // Overwrites anything the client sent for the server-owned field.
      if (input.type === 'script') {
        resolvedData = stampScriptProvenance({
          ownerId: user.id,
          editorId: user.id,
          prevData: null,
          nextData: resolvedData,
        }) as Prisma.InputJsonValue;
      }
      // Record who set the collector access, so a later change of owner
      // cannot lend it out against the setter's own rights.
      if (input.type === 'data_collection') {
        resolvedData = stampCollectorAccessProvenance({
          ownerId: user.id,
          editorId: user.id,
          prevData: null,
          nextData: resolvedData,
        }) as Prisma.InputJsonValue;
        resolvedData = (await this.withCollectorMapLayers(user.orgId, resolvedData)) as Prisma.InputJsonValue;
      }
      // Rules are checked and credited on create as on update, so a layer
      // never starts life with rules nobody has run through the save check.
      if (input.type === 'data_layer') {
        await this.assertLayerRulesOnSave(
          { data: null, ownerId: user.id } as unknown as Item,
          resolvedData,
          user,
          true,
        );
        resolvedData = withoutRulePins(withoutRulesSetBy(resolvedData)) as Prisma.InputJsonValue;
        if (layerDataHasRules(resolvedData)) {
          resolvedData = stampRulesSetBy({
            editorId: user.id,
            prevData: null,
            nextData: resolvedData,
          }) as Prisma.InputJsonValue;
          resolvedData = (await this.stampPins(user, user.id, null, resolvedData)) as Prisma.InputJsonValue;
        }
      }
      if (input.type === 'service') {
        await assertPostgisHostOnSave(null, resolvedData);
        assertPostgisLayersOnSave(resolvedData);
      }

      // Attribution reaches every viewer of every map that uses this
      // item, as HTML, through a MapLibre control whose own sanitizer is
      // bypassable on the version we are pinned to. Clean it here rather
      // than trusting the renderer.
      resolvedData = sanitizeAttributionInData(
        resolvedData,
      ) as Prisma.InputJsonValue;
      resolvedData = stripUnsafeThemeTokens(
        input.type,
        resolvedData,
      ) as Prisma.InputJsonValue;
      resolvedData = stripServerBasemapFields(
        input.type,
        resolvedData,
      ) as Prisma.InputJsonValue;

      const bbox = itemBbox(input.type, resolvedData);
      // #66: every new item ships with an auto-generated thumbnail
      // design. The SVG is computed on the fly at request time so a
      // later rename automatically updates the rendering with no
      // re-bake. Authors can later customize via the thumbnail
      // designer; the design blob is the only state that needs to
      // change for the rendering to update. When the create form
      // supplies a custom design (user tweaked colors before
      // saving), pass it through unchanged.
      const thumbnailDesign =
        input.thumbnailDesign ?? defaultThumbnailDesign(input.type);
      await endRepeatForMentions(this.prisma, user.orgId, input.id ?? null, resolvedData);
      row = await this.prisma.item.create({
        data: {
          ...(input.id ? { id: input.id } : {}),
          orgId: user.orgId,
          ownerId: user.id,
          type: input.type,
          title: input.title,
          description: input.description ?? '',
          tags: input.tags ?? [],
          data: resolvedData,
          access: input.access ?? 'private',
          bbox: bbox ?? [],
          thumbnailDesign: thumbnailDesign as unknown as Prisma.InputJsonValue,
          ...(input.thumbnailUrl ? { thumbnailUrl: input.thumbnailUrl } : {}),
          ...(input.license !== undefined && input.license !== null ? { license: input.license } : {}),
          ...(input.seedKind !== undefined && input.seedKind !== null
            ? { seedKind: input.seedKind }
            : {}),
        },
      });
    } catch (err) {
      // Roll back any paired data_layer created above so a failed
      // check or form persist doesn't leave an orphan layer (#281c).
      if (pairedLayerId) {
        await this.prisma.item
          .delete({ where: { id: pairedLayerId } })
          .catch(() => {
            /* best-effort cleanup */
          });
      }
      throw err;
    }
    if (opts.clientKeys) {
      await this.recordAttachedKeys(itemDataStorageKeys(resolvedData), [], user.orgId, row.id);
    }
    // Phase 2.5: data_layer items no longer pre-provision per-layer
    // PostGIS tables. The engine substrate writes feature
    // observations to a shared `observation` table keyed by scope
    // (`data_layer:<itemId>:<layerId>`), so layer creation is a
    // pure metadata operation. The pre-engine reconcile pass that
    // ran here issued raw DDL outside the user transaction and
    // could leave half-created tables on failure, which is why the
    // caller cleaned up by deleting the item row. With no DDL to
    // run, neither concern applies; the item row is the only state
    // that needs to land.
    return synthesizeThumbnailUrl(row);
  }

  /**
   * Auto-materialize a paired data_layer for a freshly-created form
   * item (#281c). Every form gets a durable home for its submissions
   * from creation time so the form-versioning + schema-evolution
   * pipeline (see docs/forms-schema-mutation.md) has a stable target
   * to mutate against.
   *
   * Default schema: a single attribute-only sublayer "submissions"
   * with bookkeeping columns (submitted_at, submitted_by,
   * schema_version). geometryType=null until the form designer adds
   * a geometry question; #281d adds the geom column lazily through
   * the schema mutation API.
   *
   * The layer is created as a sibling item, not a child. Both are
   * owned by the same user, share the same access default, and live
   * in the same org. Caller is responsible for cleanup if the form
   * persist later fails.
   */
  private async createPairedDataLayerForForm(
    user: AuthUser,
    formTitle: string,
  ): Promise<{ layerItemId: string; layerKey: string }> {
    const layerKey = 'submissions';
    const layerData = {
      version: 3,
      storageType: 'postgis',
      layers: [
        {
          id: layerKey,
          label: 'Submissions',
          name: layerKey,
          // null until the form picks up a geometry question; that
          // event triggers an addColumn-with-geom mutation.
          geometryType: null,
          fields: [
            {
              name: 'submitted_at',
              type: 'date',
              label: 'Submitted at',
              nullable: false,
            },
            {
              name: 'submitted_by',
              type: 'string',
              label: 'Submitted by',
              nullable: true,
            },
            {
              // Nullable, unlike submitted_at beside it, because only
              // the forms pipeline can supply it. It records which
              // form schema a response was captured against, and the
              // submission endpoint rejects a version that does not
              // match the form's current one. The field runtime writes
              // to the feature endpoint directly and has no version to
              // give; guessing one would defeat that check, so a row
              // that did not come from a form submission legitimately
              // has none.
              name: 'schema_version',
              type: 'number',
              label: 'Schema version',
              nullable: true,
              storage: { numberKind: 'integer' as const },
            },
          ],
          editingEnabled: false,
          // Form attachment questions (#292) split out into the v3
          // feature_attachment table on submit, so the layer needs
          // attachments enabled for the attachment list / thumbnail
          // surfaces to light up in the data_layer detail page.
          attachmentsEnabled: true,
        },
      ],
    } as Prisma.InputJsonValue;
    const titlePrefix = formTitle.trim() || 'Form';
    const layerRow = await this.prisma.item.create({
      data: {
        orgId: user.orgId,
        ownerId: user.id,
        type: 'data_layer' as ItemType,
        title: `${titlePrefix} - Submissions`,
        description:
          'Auto-created by the form item this layer is paired with. ' +
          'Form-version-aware submissions land here.',
        tags: ['form-paired'],
        data: layerData,
        access: 'private',
        bbox: [],
      },
    });
    // Phase 2.5: paired submissions layers don't need a per-layer
    // PostGIS table either. The engine writes form submissions to
    // the shared observation log under
    // `data_layer:<layerItemId>:<layerKey>` like any other v3
    // layer; the metadata in `layerData` is enough on its own.
    return { layerItemId: layerRow.id, layerKey };
  }

  /**
   * Validate + enrich a derived_layer's `data` payload. Loads the
   * source data layer, runs an explicit canRead check (so a user
   * can't construct a derived layer over a layer they can't see),
   * then delegates to DerivedLayersService for the per-tool
   * validation, output-schema computation, and bbox padding.
   *
   * Returns the enriched data (with `outputSchema` and `bbox`
   * populated) ready to write to `item.data`. Throws
   * `BadRequestException` for any validation failure, including a
   * non-readable / wrong-type / trashed source.
   */
  private async enrichDerivedLayerData(
    user: AuthUser,
    rawData: Prisma.InputJsonValue,
    /** The org that owns (or will own) the derived layer. */
    orgId: string,
    /** The recipe as stored, null for a new derived layer. */
    prevData: unknown = null,
  ): Promise<Prisma.JsonValue> {
    if (!rawData || typeof rawData !== 'object') {
      throw new BadRequestException('derived_layer data must be an object');
    }
    const sourceRef = (rawData as { source?: unknown }).source as
      | { itemId?: unknown }
      | undefined;
    if (!sourceRef || typeof sourceRef.itemId !== 'string') {
      throw new BadRequestException(
        'derived_layer.source.itemId is required',
      );
    }
    // Same rule as every other reference (item-references.ts): inputs
    // the stored recipe already had are not checked again, so the
    // author can still edit a derived layer whose source was unshared
    // since. Every read of it still checks the reader's access to
    // each input (derivedInputScopeLimit), the author's included.
    // New inputs were checked for readability by the save before
    // this runs; a new source also has its whole chain checked here.
    const stored = new Set(
      prevData === null
        ? []
        : extractDependencies({ type: 'derived_layer', data: prevData }).itemIds.map((id) =>
            id.toLowerCase(),
          ),
    );
    const source = await this.assertReadableDerivedLayerChain(
      user,
      sourceRef.itemId,
      !stored.has(sourceRef.itemId.toLowerCase()),
    );
    const added = extractDependencies({ type: 'derived_layer', data: rawData })
      .itemIds.map((id) => id.toLowerCase())
      .filter((id) => !stored.has(id));
    if (added.length > 0) {
      await this.assertDerivedInputsUnscoped(user, rawData, new Set(added));
    }
    const expressionData = await this.recipeExpressionData(user, source, rawData);
    const enriched = await this.derivedLayers.validateAndEnrich(
      rawData,
      source,
      expressionData ? { orgId, expressionData } : { orgId },
    );
    return enriched as unknown as Prisma.JsonValue;
  }

  /**
   * Walk every input of a derived-layer recipe (the source chain and
   * each level's otherSources) and return the id of the first data
   * layer on which the caller's feature scope is limited (own rows
   * or a geo limit), or null when every input is unscoped.
   *
   * The derived read path materialises its inputs in SQL with no way
   * to carry a reader's share limits, so these readers are refused
   * instead of handed the whole input. Unreadable or missing inputs
   * are refused too.
   */
  private async derivedInputScopeLimit(
    user: AuthUser,
    rootData: unknown,
    nodes: DerivedNodeCache = new Map(),
    /** Walk only these of the recipe's own inputs (and everything
     *  under them). Unset walks every input. */
    rootOnly?: ReadonlySet<string>,
  ): Promise<string | null> {
    const visited = new Set<string>();
    const queue: unknown[] = [rootData];
    let walked = 0;
    while (queue.length > 0) {
      const data = queue.shift();
      walked += 1;
      // Inputs past the walk cap were never checked, so treat the
      // recipe as limited rather than hand out unchecked inputs.
      if (walked > 1 + MAX_DERIVED_CHAIN_DEPTH * 4) return DERIVED_WALK_CAPPED;
      const deps = extractDependencies({ type: 'derived_layer', data });
      for (const depId of deps.itemIds) {
        if (walked === 1 && rootOnly && !rootOnly.has(depId.toLowerCase())) continue;
        if (visited.has(depId)) continue;
        visited.add(depId);
        let node = nodes.get(depId);
        if (node === undefined) {
          node = await this.prisma.item.findFirst({
            where: { id: depId },
            include: { shares: true },
          });
          nodes.set(depId, node);
        }
        // The read path builds SQL for every input from the recipe's
        // ids and never loads the items, so this walk is the only
        // check on deeper levels. A missing, trashed or unreadable
        // input is refused: skipping it would serve a trashed layer's
        // rows to readers who never had it.
        if (
          !node ||
          node.deletedAt !== null ||
          !this.sharing.canRead(user, node, node.shares)
        ) {
          return depId;
        }
        if (node.type === 'derived_layer') {
          queue.push(node.data);
          continue;
        }
        if (node.type !== 'data_layer') continue;
        // Any own-rows-only layer on the input counts: the recipe
        // can name the layer, and a stricter guess is the safe one.
        const layers = (node.data as {
          layers?: Array<{ editingPolicy?: string }>;
        } | null)?.layers ?? [];
        const layerPolicy = layers.some(
          (l) => l.editingPolicy === 'own-rows-only',
        )
          ? 'own-rows-only'
          : 'all-rows';
        const scope = await this.sharing.featureScopeFor(
          user,
          node,
          node.shares,
          { action: 'read', layerPolicy },
        );
        if (isScopeLimited(scope)) return depId;
      }
    }
    return null;
  }

  /**
   * "Save as" for a map (#797). Anyone who can read a map and create
   * items can save their own copy of it, which is also how someone
   * forks a map shared with them.
   *
   * `data` carries the builder's live state, so unsaved changes land
   * in the copy and the source stays as it was last saved. Without it
   * the copy is the source as this caller reads it: a view-only
   * caller gets the layer-filtered map from get(), never the raw one.
   * Taking client data widens nothing, since POST /items already lets
   * this caller create a map with any data at all.
   *
   * The copy starts private. Description, tags, license and the
   * thumbnail design come along. An uploaded thumbnail does not: its
   * object belongs to the source and is removed when the source is
   * purged.
   */
  async copyMap(
    user: AuthUser,
    id: string,
    input: { title: string; includeMarkup: boolean; data?: unknown },
  ) {
    const source = await this.get(user, id);
    if (source.type !== 'map') {
      throw new BadRequestException('Only maps can be saved as a copy.');
    }
    const base = input.data !== undefined ? input.data : source.data;
    if (!base || typeof base !== 'object' || Array.isArray(base)) {
      throw new BadRequestException('Map data must be an object.');
    }
    const copied = mapDataForCopy(base as Record<string, unknown>, {
      includeMarkup: input.includeMarkup,
      sourceEditable: this.sharing.canEdit(user, source, source.shares),
    });
    // The copy is a new item, so every reference in it is new to it and
    // must be readable by the person saving it. Rather than refuse the
    // whole copy, leave out what they cannot read and say which ids,
    // nothing more about those items, as the web map import does.
    // Layer elevation hints share the lookup and, like on any map save,
    // are left out silently when unreadable.
    const refs = referencedItemIds({ type: 'map', data: copied });
    const hints = mapLayerElevationHintIds(copied).filter((id) => !refs.includes(id));
    const lookup = [...refs, ...hints];
    const hidden =
      lookup.length > 0 ? await this.unreadableItemIds(user, lookup) : new Set<string>();
    const omittedItemIds = refs.filter((ref) => hidden.has(ref));
    const hiddenHints = new Set(hints.filter((id) => hidden.has(id)));
    let data: Record<string, unknown> =
      omittedItemIds.length > 0
        ? mapDataWithoutReferences(copied, new Set(omittedItemIds))
        : copied;
    if (hiddenHints.size > 0) {
      data = withoutMapLayerElevationHints(data, hiddenHints) as Record<string, unknown>;
    }
    const created = await this.create(
      user,
      {
        type: 'map',
        title: input.title,
        description: source.description,
        tags: source.tags,
        data: data as Prisma.InputJsonValue,
        access: 'private',
        thumbnailDesign:
          (source.thumbnailDesign as Prisma.InputJsonValue | null) ?? null,
        license: source.license,
      },
      {
        clientKeys: true,
        checkedReferenceIds: lookup.filter((ref) => !hidden.has(ref)),
      },
    );
    return {
      ...created,
      omittedItemIds,
      warnings: omittedItemIds.map(
        (ref) => `A reference to item ${ref} was left out: the item was not found.`,
      ),
    };
  }

  /**
   * Create an app from a saved app template. The wizard copies the
   * template's blueprint into the new app, so the app can name items
   * the template's author could read and the person creating the app
   * cannot. Those references are left out and their ids returned, as
   * Save as does for maps. Only ids that are in the template itself
   * get that treatment, and only from a template the caller can read:
   * any other new reference in the payload is refused as on create().
   */
  async createFromTemplate(
    user: AuthUser,
    input: CreateItemInput,
    templateId: string,
    opts: ClientWriteOptions = {},
  ) {
    const template = await this.get(user, templateId);
    if (template.type !== 'app_template') {
      throw new BadRequestException('fromTemplateId must name an app template.');
    }
    const fromTemplate = new Set(
      referencedItemIds({ type: template.type, data: template.data }),
    );
    const refs = referencedItemIds({ type: input.type, data: input.data });
    const hidden =
      refs.length > 0 ? await this.unreadableItemIds(user, refs) : new Set<string>();
    const refused = refs.find((ref) => hidden.has(ref) && !fromTemplate.has(ref));
    if (refused !== undefined) {
      throw new BadRequestException(referenceNotFoundMessage(refused));
    }
    const omittedItemIds = refs.filter((ref) => hidden.has(ref));
    const data =
      omittedItemIds.length > 0
        ? withoutReferences(input.data, new Set(omittedItemIds))
        : input.data;
    const created = await this.create(
      user,
      { ...input, data: data as Prisma.InputJsonValue },
      { ...opts, checkedReferenceIds: refs.filter((ref) => !hidden.has(ref)) },
    );
    return {
      ...created,
      omittedItemIds,
      warnings: omittedItemIds.map(
        (ref) => `A reference to item ${ref} was left out: the item was not found.`,
      ),
    };
  }

  /**
   * "Save as template" for an app (#839). Anyone who can read an app
   * and create items can save its blueprint as a private app_template.
   *
   * The template is a new item, so every reference in it is new and
   * would be checked like any create. An app keeps references that were
   * valid when they were saved, and the item may have been deleted or
   * unshared since; refusing the whole template for that left the author
   * with no way forward but finding the id by hand. As Save as does for
   * maps, references the caller cannot read are left out and their ids
   * returned, with nothing more about those items.
   *
   * `data` carries the builder's live state, so unsaved changes go into
   * the template. Without it the template is the app as last saved.
   */
  async saveAppAsTemplate(
    user: AuthUser,
    id: string,
    input: { title: string; data?: unknown },
  ) {
    const source = await this.get(user, id);
    if (source.type !== 'web_app') {
      throw new BadRequestException('Only apps can be saved as a template.');
    }
    const base = input.data !== undefined ? input.data : source.data;
    if (!base || typeof base !== 'object' || Array.isArray(base)) {
      throw new BadRequestException('App data must be an object.');
    }
    const refs = referencedItemIds({ type: 'app_template', data: base });
    const hidden =
      refs.length > 0 ? await this.unreadableItemIds(user, refs) : new Set<string>();
    const omittedItemIds = refs.filter((ref) => hidden.has(ref));
    const data =
      omittedItemIds.length > 0 ? withoutReferences(base, new Set(omittedItemIds)) : base;
    const created = await this.create(
      user,
      {
        type: 'app_template',
        title: input.title,
        description: `Saved from ${source.title}`,
        tags: ['user-saved'],
        data: data as Prisma.InputJsonValue,
        access: 'private',
      },
      {
        clientKeys: true,
        checkedReferenceIds: refs.filter((ref) => !hidden.has(ref)),
      },
    );
    return {
      ...created,
      omittedItemIds,
      warnings: omittedItemIds.map(
        (ref) => `A reference to item ${ref} was left out: the item was not found.`,
      ),
    };
  }

  /**
   * The caller's read scope on one layer of a data layer item, from
   * the shared resolver. `layerKey` picks a v3 sublayer's
   * editingPolicy; a v1/v2 item reads it from item.data.
   */
  async featureReadScope(
    user: AuthUser,
    item: Item & { shares?: ItemShare[] },
    layerKey?: string,
  ): Promise<FeatureScope> {
    const shares =
      item.shares ??
      (await this.prisma.itemShare.findMany({ where: { itemId: item.id } }));
    const data = item.data as {
      editingPolicy?: unknown;
      layers?: Array<{ id?: string; editingPolicy?: unknown }>;
    } | null;
    const policy = Array.isArray(data?.layers)
      ? data.layers.find((l) => l.id === layerKey)?.editingPolicy
      : data?.editingPolicy;
    return this.sharing.featureScopeFor(user, item, shares, {
      action: 'read',
      layerPolicy: policy === 'own-rows-only' ? 'own-rows-only' : 'all-rows',
    });
  }

  /**
   * True when the caller can read the item's features only in part:
   * a share scope on a data layer, or a limited input anywhere under
   * a derived layer. Throws NotFound when the item is not readable.
   * For paths that read a layer's extent or rows outside the engine
   * and cannot apply the scope themselves.
   */
  async isFeatureReadLimited(
    user: AuthUser,
    itemId: string,
    layerKey?: string,
  ): Promise<boolean> {
    const item = await this.get(user, itemId);
    if (item.type === 'derived_layer') {
      return (await this.derivedInputScopeLimit(user, item.data)) !== null;
    }
    if (item.type !== 'data_layer') return false;
    return isScopeLimited(await this.featureReadScope(user, item, layerKey));
  }

  /**
   * Resolve the layers a recipe's expressions read (layer(),
   * related()), for the save and preview paths. Shared mode: each one
   * must be readable by the caller in full, as the recipe's other
   * inputs must. Undefined when no expression reads other rows.
   */
  private async recipeExpressionData(
    user: AuthUser,
    source: Item,
    rawData: unknown,
  ): Promise<DataResolver | undefined> {
    const d = rawData as { source?: { layerKey?: unknown }; pipeline?: unknown } | null;
    const steps = Array.isArray(d?.pipeline) ? (d!.pipeline as Array<{ params?: unknown }>) : [];
    const refs: DataRef[] = [];
    for (const st of steps) {
      const expr = (st?.params as { expression?: unknown } | null)?.expression;
      if (typeof expr !== 'string') continue;
      try {
        refs.push(...collectDataRefs(parseExpression(expr)));
      } catch {
        // The step validator reports syntax errors with positions.
      }
    }
    if (refs.length === 0) return undefined;
    const layerKey = typeof d?.source?.layerKey === 'string' ? d.source.layerKey : '';
    const prepared = await prepareExpressionData({
      prisma: this.prisma,
      sharing: this.sharing,
      viewer: user,
      item: { id: source.id, title: source.title, data: source.type === 'data_layer' ? source.data : null, orgId: source.orgId },
      layerId: layerKey,
      refs,
      mode: 'shared',
    });
    return prepared.resolver;
  }

  /**
   * Stamp each map layer expression with the sources it reads, as the
   * saving user resolves them, so the map's dependencies (item page,
   * sharing checks) include them. A source that does not resolve is
   * left out rather than refused: the expression still shows its own
   * error in the builder, and a map save is not the place to block.
   */
  private async resolveMapExpressionSources(user: AuthUser, data: unknown): Promise<unknown> {
    const d = data as { layers?: unknown } | null;
    if (!d || !Array.isArray(d.layers)) return data;
    let changed = false;
    const layers = await Promise.all(
      (d.layers as Array<Record<string, unknown>>).map(async (l) => {
        const exprs = Array.isArray(l?.expressions) ? (l.expressions as Array<Record<string, unknown>>) : null;
        const src = l?.source as { kind?: unknown; itemId?: unknown; layerKey?: unknown } | undefined;
        if (!exprs || exprs.length === 0) return l;
        const next = await Promise.all(
          exprs.slice(0, 10).map(async (ex) => {
            const text = typeof ex?.expression === 'string' ? ex.expression : '';
            const { dataRefs: _old, ...rest } = ex ?? {};
            void _old;
            let refs: DataRef[] = [];
            try {
              refs = collectDataRefs(parseExpression(text));
            } catch {
              refs = [];
            }
            if (refs.length === 0 || src?.kind !== 'data-layer' || typeof src.itemId !== 'string') {
              changed = true;
              return rest;
            }
            const item = await this.prisma.item.findFirst({ where: { id: src.itemId } });
            if (!item) return rest;
            const prepared = await prepareExpressionData({
              prisma: this.prisma,
              sharing: this.sharing,
              viewer: user,
              item,
              layerId: typeof src.layerKey === 'string' ? src.layerKey : '',
              refs,
              mode: 'viewer',
            });
            changed = true;
            return {
              ...rest,
              dataRefs: prepared.resolvedRefs.map((r) => ({
                kind: r.ref.kind,
                name: r.ref.name,
                ...(r.ref.sublayer ? { sublayer: r.ref.sublayer } : {}),
                itemId: r.itemId,
                layerId: r.layerId,
              })),
            };
          }),
        );
        return { ...l, expressions: next };
      }),
    );
    return changed ? { ...(d as object), layers } : data;
  }

  /**
   * The ids in `ids` the caller cannot read: missing, trashed, or not
   * visible to them. A missing id and an id the caller may not see are
   * treated the same, so the answer does not tell them apart.
   */
  async unreadableItemIds(user: AuthUser, ids: Iterable<string>): Promise<Set<string>> {
    const wanted = [...new Set(ids)];
    const out = new Set<string>(wanted.filter((id) => !isUuidShape(id)));
    const lookup = wanted.filter((id) => isUuidShape(id));
    if (lookup.length === 0) return out;
    const rows = await this.prisma.item.findMany({
      where: { id: { in: lookup } },
      include: { shares: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const id of lookup) {
      const row = byId.get(id);
      if (!row || row.deletedAt !== null || !this.sharing.canRead(user, row, row.shares)) {
        out.add(id);
      }
    }
    return out;
  }

  /**
   * The save rule for references between items (item-references.ts):
   * every reference new in this save must name an item the author can
   * read. `stored` is the item as it is now, null for a new item. The
   * item's own id is never a reference to check. `alreadyChecked`
   * lists ids a caller has just checked itself (Save as), so the save
   * does not look them up a second time.
   */
  private async assertNewReferencesReadable(
    user: AuthUser,
    stored: ReferenceSource | null,
    incoming: ReferenceSource,
    selfId?: string,
    alreadyChecked: readonly string[] = [],
  ): Promise<unknown> {
    const self = selfId?.toLowerCase();
    const isMap = incoming.type === 'map';
    const storedHints = isMap && stored ? mapLayerElevationHintIds(stored.data) : [];
    const dropHints = await assertAddedReferencesReadable(
      (author: AuthUser, ids: string[]) => this.unreadableItemIds(author, ids),
      user,
      [
        ...referencedItemIds(stored),
        ...storedHints,
        ...alreadyChecked.map((id) => id.toLowerCase()),
      ],
      referencedItemIds(incoming).filter((id) => id !== self),
      isMap ? mapLayerElevationHintIds(incoming.data) : [],
    );
    // A map layer's elevation hint the author cannot read is left out
    // of the saved layer, as if the layer had no preference.
    return dropHints.size > 0
      ? withoutMapLayerElevationHints(incoming.data, dropHints)
      : incoming.data;
  }

  /** Save and preview form of derivedInputScopeLimit: refuse. */
  private async assertDerivedInputsUnscoped(
    user: AuthUser,
    rootData: unknown,
    rootOnly?: ReadonlySet<string>,
  ): Promise<void> {
    if ((await this.derivedInputScopeLimit(user, rootData, new Map(), rootOnly)) !== null) {
      throw new ForbiddenException(
        'A layer this recipe reads is shared to you with a row or area limit, which a derived layer cannot honour.',
      );
    }
  }

  /**
   * Assert the caller can read a derived-layer pipeline input
   * (primary source chain or otherSource). Same existence-vs-access
   * wording as assertReadableDerivedLayerChain.
   */
  private async assertReadableDerivedLayerInput(
    user: AuthUser,
    itemId: string,
  ): Promise<void> {
    const node = await this.prisma.item.findFirst({
      where: { id: itemId },
      include: { shares: true },
    });
    if (
      !node ||
      node.deletedAt !== null ||
      !this.sharing.canRead(user, node, node.shares)
    ) {
      throw new BadRequestException(
        'derived_layer.source.itemId does not point at an accessible data layer',
      );
    }
  }

  /**
   * Walk a derived_layer source chain and assert the caller can
   * read every layer along the way (#78).  Returns the immediate
   * source item so callers can pass it to
   * DerivedLayersService.validateAndEnrich.  Throws
   * BadRequestException for missing / trashed / unshared ancestors
   * or non-derived/non-data_layer interlopers.
   *
   * Uses the same existence-vs-access idiom items.service.get
   * uses: any failure surfaces as the same generic error message
   * regardless of whether the offending item was missing or just
   * unshared, so an attacker cannot probe for hidden item ids.
   */
  private async assertReadableDerivedLayerChain(
    user: AuthUser,
    startId: string,
    /** False for a source the recipe already stored: the save rule
     *  checks only new references, so the author may keep a source
     *  they can no longer read. The shape checks still apply. */
    checkRead = true,
  ): Promise<
    Prisma.ItemGetPayload<{ include: { shares: true } }>
  > {
    type NodeRow = Prisma.ItemGetPayload<{ include: { shares: true } }>;
    const visited = new Set<string>([startId]);
    let currentId: string | null = startId;
    let depth = 0;
    let immediate: NodeRow | null = null;
    while (currentId !== null) {
      const id: string = currentId;
      const node: NodeRow | null = await this.prisma.item.findFirst({
        where: { id },
        include: { shares: true },
      });
      if (
        !node ||
        node.deletedAt !== null ||
        (checkRead && !this.sharing.canRead(user, node, node.shares))
      ) {
        throw new BadRequestException(
          'derived_layer.source.itemId does not point at an accessible data layer',
        );
      }
      if (depth === 0) immediate = node;
      depth += 1;
      if (depth > 1 + MAX_DERIVED_CHAIN_DEPTH) {
        throw new BadRequestException(
          'derived_layer.source chain is too deep',
        );
      }
      if (node.type === 'data_layer') {
        return immediate!;
      }
      if (node.type !== 'derived_layer') {
        throw new BadRequestException(
          'derived_layer.source.itemId does not point at an accessible data layer',
        );
      }
      const parentSource = (
        node.data as { source?: { itemId?: unknown } } | null
      )?.source;
      const parentId: string | null =
        parentSource && typeof parentSource.itemId === 'string'
          ? parentSource.itemId
          : null;
      if (!parentId) {
        throw new BadRequestException(
          'derived_layer.source.itemId does not point at an accessible data layer',
        );
      }
      if (visited.has(parentId)) {
        throw new BadRequestException(
          'derived_layer.source chain has a cycle',
        );
      }
      visited.add(parentId);
      currentId = parentId;
    }
    // Unreachable in practice (the while-loop returns on
    // data_layer), but TypeScript wants a definite return.
    /* istanbul ignore next */
    if (!immediate) {
      throw new BadRequestException(
        'derived_layer.source.itemId does not point at an accessible data layer',
      );
    }
    return immediate;
  }

  /**
   * Preview a derived-layer recipe draft (#81).  Loads the source
   * with the same access check as `enrichDerivedLayerData`, then
   * delegates to DerivedLayersService.previewRecipe.  Used by the
   * builder's per-step Preview buttons.  Does NOT mutate state; the
   * recipe doesn't have to be persisted first.
   */
  async previewDerivedLayerRecipe(
    user: AuthUser,
    args: {
      source: {
        kind: 'data_layer' | 'derived_layer';
        itemId: string;
        layerKey?: string;
      };
      pipeline: unknown[];
      upTo: number;
      limit?: number;
      /**
       * Optional bitemporal "as of" timestamp (#86).  The preview's
       * source CTE filters observations to those valid at this
       * moment, so authors can compare a recipe's historical output
       * against today's.  Propagated through the chain unchanged.
       */
      at?: string;
    },
  ): Promise<{
    rowCount: number;
    truncated: boolean;
    sample: Array<{
      id: string | number | null;
      geometry: unknown;
      properties: Record<string, unknown>;
    }>;
    outputSchema: unknown[];
  }> {
    if (!args.source || typeof args.source.itemId !== 'string') {
      throw new BadRequestException(
        'preview.source.itemId is required',
      );
    }
    if (!Array.isArray(args.pipeline) || args.pipeline.length === 0) {
      throw new BadRequestException(
        'preview.pipeline must be a non-empty array of tool steps',
      );
    }
    // Use the same chain-walker enrichDerivedLayerData uses (#78) so
    // a derived_layer-as-source preview applies the same per-link
    // ACL check the save path does.
    const source = await this.assertReadableDerivedLayerChain(
      user,
      args.source.itemId,
    );
    const previewDeps = extractDependencies({
      type: 'derived_layer',
      data: {
        version: 1,
        source: args.source,
        pipeline: args.pipeline,
      },
    });
    for (const depId of previewDeps.itemIds) {
      if (depId === args.source.itemId) continue;
      await this.assertReadableDerivedLayerInput(user, depId);
    }
    await this.assertDerivedInputsUnscoped(user, {
      version: 1,
      source: args.source,
      pipeline: args.pipeline,
    });
    // Coerce the inbound pipeline to the validator-friendly shape;
    // the validator inside DerivedLayersService.previewRecipe runs
    // each step's per-tool validate() so malformed entries surface
    // there as BadRequestException rather than a runtime crash.
    const pipeline = args.pipeline as Parameters<
      typeof this.derivedLayers.previewRecipe
    >[0]['pipeline'];
    const sourceArg = args.source as Parameters<
      typeof this.derivedLayers.previewRecipe
    >[0]['source'];
    const expressionData = await this.recipeExpressionData(user, source, {
      source: args.source,
      pipeline: args.pipeline,
    });
    return this.derivedLayers.previewRecipe({
      orgId: user.orgId,
      ...(expressionData ? { expressionData } : {}),
      source: sourceArg,
      pipeline,
      sourceItem: source,
      upTo: args.upTo,
      limit: args.limit ?? 10,
      ...(typeof args.at === 'string' && args.at.length > 0
        ? { at: args.at }
        : {}),
    });
  }

  /**
   * Map items arrive from the wizard with the DEFAULT_MAP scaffold,
   * which uses an empty-string sentinel for `basemap`. Resolve the
   * sentinel to a real basemap item UUID so every saved map references
   * a renderable basemap from creation time. Preference order is in
   * pickDefaultBasemap: the seeded OpenStreetMap basemap (the only
   * seeded one that needs no API key), then any seeded built-in, then
   * the org's oldest basemap item.
   * If none exists at all (which shouldn't happen since auth-sync seeds
   * on first login), leave the empty string in place; the canvas
   * gracefully falls back to the inline OSM raster.
   */
  private async resolveDefaultBasemap(
    orgId: string,
    data: unknown,
  ): Promise<unknown> {
    if (!data || typeof data !== 'object') return data;
    const obj = data as { basemap?: unknown };
    if (typeof obj.basemap !== 'string' || obj.basemap.length > 0) return data;

    const candidates = await this.prisma.item.findMany({
      where: { orgId, type: 'basemap', deletedAt: null },
      select: { id: true, data: true, access: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
    });
    const org = await this.prisma.organization.findFirst({
      where: { id: orgId },
      select: { defaultBasemapId: true },
    });
    const pick = pickDefaultBasemap(candidates, org?.defaultBasemapId);
    if (!pick) return data;
    return { ...obj, basemap: pick.id };
  }

  /**
   * Throws ForbiddenException if the caller can't edit the item.
   * Re-queries shares to make the check deterministic regardless of
   * whether the caller already has a stale share list.
   */
  async assertCanEdit(user: AuthUser, id: string): Promise<void> {
    const item = await this.get(user, id);
    const shares = await this.prisma.itemShare.findMany({
      where: { itemId: id },
    });
    if (!this.sharing.canEdit(user, item, shares)) {
      throw new ForbiddenException(
        'You do not have edit permission on this item',
      );
    }
  }

  /**
   * Throws ForbiddenException unless the caller may add, change and
   * delete the records of this data layer: the owner, an org admin, or
   * a holder of an Edit data or Manage share. The one check every
   * record route and collection grant makes, so "may write records"
   * means the same thing everywhere. Settings and schema are
   * assertCanConfigure.
   */
  async assertCanEditData(user: AuthUser, id: string): Promise<void> {
    const item = await this.get(user, id);
    const shares = await this.prisma.itemShare.findMany({
      where: { itemId: id },
    });
    if (item.type !== 'data_layer' || !this.sharing.canEdit(user, item, shares)) {
      throw new ForbiddenException(
        'You do not have edit permission on this item',
      );
    }
  }

  /**
   * A form's own Submissions table, as a collector sees it when they
   * cannot open the layer itself (the default: the paired layer is
   * private). A person who may collect through a form-first collection
   * that targets the table needs its schema to show the form and to
   * add to it; they get the layer's definition and nothing else: no
   * shares, no rows. Null when the id is not such a table, or no
   * collection that targets it lets this caller collect.
   */
  async getFormTableForCollector(user: AuthUser, id: string) {
    const layer = await this.prisma.item.findFirst({
      where: { id, type: 'data_layer', deletedAt: null, orgId: user.orgId },
    });
    if (!layer || !(layer.tags ?? []).includes('form-paired')) return null;
    // A layer in an open move is for its owner and the org admins only, on this fallback path too.
    if (hasOpenMove(layer.data)) return null;
    const data = layer.data as { version?: number; layers?: Array<{ id: string; editingEnabled?: boolean }> } | null;
    if (data?.version !== 3) return null;
    const table = (data.layers ?? []).find((l) => isFormSubmissionsTable(layer, l));
    if (!table) return null;
    const collections = await this.prisma.item.findMany({
      where: {
        orgId: layer.orgId,
        type: 'data_collection',
        deletedAt: null,
        data: { path: ['targets'], array_contains: [{ dataLayerId: id }] },
      },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: 20,
    });
    for (const dc of collections) {
      const grant = await collectionWriteGrant(
        {
          prisma: this.prisma,
          items: this,
          sharing: this.sharing,
          principalFor: async (uid) => (await this.authSync?.principalForUserId(uid)) ?? null,
        },
        user,
        dc.id,
        id,
        table.id,
        'create',
      ).catch(() => null);
      if (grant) {
        // The definition only: no shares, no row counts or extent (they
        // describe everyone's submissions), and redacted like any read.
        const layers = (data.layers ?? []).map((l) => {
          const { featureCount: _c, bbox: _b, ...rest } = l as Record<string, unknown>;
          return rest;
        });
        return this.redactRow(user, {
          ...layer,
          data: { ...(layer.data as Record<string, unknown>), layers },
          access: 'private' as const,
          shares: [],
        });
      }
    }
    return null;
  }

  /**
   * Throws ForbiddenException unless the caller owns the item or is an
   * admin of its org. Changing an item's settings, schema or
   * configuration is theirs alone; an edit share on a data layer
   * covers its records, never its definition.
   */
  async assertCanConfigure(user: AuthUser, id: string): Promise<void> {
    const item = await this.get(user, id);
    const shares = await this.prisma.itemShare.findMany({ where: { itemId: id } });
    if (!this.sharing.canConfigure(user, item, shares)) {
      throw new ForbiddenException(CONFIGURE_REFUSAL);
    }
  }

  /**
   * A sublayer with `editingEnabled: false` is frozen. Share holders
   * and Editor apps cannot write to it; the item owner and admins
   * still can, because imports, analysis outputs and OSM saves create
   * layers with the flag off and their owners must keep editing them.
   * `layer` is the target sublayer as stored in the item data.
   */
  assertLayerEditingEnabled(
    user: AuthUser,
    item: Item,
    layer: { editingEnabled?: unknown },
  ): void {
    if (layer.editingEnabled !== false) return;
    if (this.sharing.canAdmin(user, item)) return;
    throw new ForbiddenException(
      'Editing is turned off for this layer. Ask the owner to turn it on.',
    );
  }

  /**
   * Edit access for a bulk import, which can replace every row and
   * insert anywhere. A share limited to the caller's own rows or to
   * an area cannot authorize that, so a limited editor is refused.
   * `editingPolicy` is the target layer's raw editingPolicy value.
   */
  async assertCanImportAllRows(
    user: AuthUser,
    id: string,
    editingPolicy?: unknown,
  ): Promise<void> {
    const item = await this.get(user, id);
    const shares = await this.prisma.itemShare.findMany({
      where: { itemId: id },
    });
    if (!this.sharing.canEdit(user, item, shares)) {
      throw new ForbiddenException(
        'You do not have edit permission on this item',
      );
    }
    const scope = await this.sharing.featureScopeFor(user, item, shares, {
      action: 'edit',
      layerPolicy:
        editingPolicy === 'own-rows-only' ? 'own-rows-only' : 'all-rows',
    });
    if (isScopeLimited(scope)) {
      throw new ForbiddenException(
        'Import replaces or adds rows across the whole layer; your access is limited to some rows or an area.',
      );
    }
  }

  /**
   * A form's `linkedLayerId` names the layer its submissions are
   * written into, by the submitter, with no further check. Setting it
   * therefore needs what editing that layer needs: the layer must be a
   * live data layer in the form's org and the caller must be able to
   * edit it. The mirror checks the org again when it writes.
   */
  private async assertFormLinkTarget(
    user: AuthUser,
    formOrgId: string,
    layerId: string,
  ): Promise<void> {
    const refuse = () =>
      new BadRequestException(
        'linkedLayerId must name a data layer in this organization that you can edit.',
      );
    if (!UUID_RE.test(layerId)) throw refuse();
    const layer = await this.prisma.item.findFirst({
      where: { id: layerId, deletedAt: null },
      select: { type: true, orgId: true },
    });
    if (!layer || layer.type !== 'data_layer' || layer.orgId !== formOrgId) {
      throw refuse();
    }
    try {
      await this.assertCanEdit(user, layerId);
    } catch {
      throw refuse();
    }
  }

  /**
   * PATCH an item. Everything update() derives from the stored row
   * (the form link and map drawing merges, folder children, a data
   * layer's previous schema) is computed from a read taken before the
   * write. The write re-reads the row under its lock, and if anything
   * saved in between, the whole update is computed again from the new
   * row, up to three times, instead of writing a blob built from stale
   * data. A caller that sent `expectedUpdatedAt` gets a 409 instead.
   */
  /**
   * Layer rules on save: an owner-or-admin change, and each changed
   * layer's rules must pass `validateLayerRules` against the layer's
   * fields and the tables the rules read. Layers whose rules did not
   * change are not re-checked, so an unrelated save is never blocked.
   */
  /**
   * A pick list a layer rule reads must keep what the rule reads: removing
   * a column or renaming the list would leave the rule failing closed on
   * every write it triggers, so that save is refused and says which layer.
   */
  private async assertPickListKeepsRules(
    item: Item,
    input: { title?: string | undefined; data?: unknown },
    user: AuthUser,
  ): Promise<void> {
    const oldData = (item.data ?? {}) as Record<string, unknown>;
    const nextData = (input.data !== undefined ? input.data : oldData) as Record<string, unknown>;
    const keys = (d: Record<string, unknown>): string[] =>
      ((Array.isArray(d.columns) ? d.columns : []) as PickListColumn[]).map((c) => c.key);
    const nextKeys = new Set(keys(nextData));
    const columnRemoved = keys(oldData).some((k) => !nextKeys.has(k));
    const nextTitle = input.title ?? item.title;
    const renamed = nextTitle.toLowerCase() !== item.title.toLowerCase();
    if (!columnRemoved && !renamed) return;
    const layers = await this.prisma.item.findMany({
      where: { orgId: item.orgId, deletedAt: null, type: 'data_layer' },
      select: { id: true, title: true, data: true },
    });
    const source = pickListRuleSource(nextTitle, nextData);
    const oldName = item.title.toLowerCase();
    for (const l of layers) {
      const ls = (l.data as { layers?: Array<{ rules?: LayerRule[]; fields?: FeatureField[] }> } | null)?.layers;
      for (const layer of Array.isArray(ls) ? ls : []) {
        const rules = (layer.rules ?? []).filter((r) => r.enabled !== false);
        if (!ruleSourceNames(rules).some((n) => n.toLowerCase() === oldName)) continue;
        const issues = validateLayerRules(rules, layer.fields ?? [], [source]).filter(
          (i) => !/is available here|No layer called/.test(i.message) || i.message.includes(`"${item.title}"`),
        );
        if (issues.length > 0) {
          throw new BadRequestException(
            `A rule on the layer "${l.title}" reads this pick list, and this change would break it (${issues[0]!.message}). Update that rule first.`,
          );
        }
      }
    }
  }

  /**
   * Trashing a pick list or a data layer that an enabled constraint on
   * another layer reads would make every write that constraint covers
   * fail closed on the server. Refuse it and say which layer and rule.
   */
  private async assertNotReadByConstraints(item: Item): Promise<void> {
    if (item.type !== 'pick_list' && item.type !== 'data_layer') return;
    const names = new Set<string>([item.title.toLowerCase()]);
    if (item.type === 'data_layer') {
      const own = (item.data as { layers?: Array<{ label?: unknown }> } | null)?.layers;
      for (const l of Array.isArray(own) ? own : []) {
        if (typeof l?.label === 'string') names.add(l.label.toLowerCase());
      }
    }
    const layers = await this.prisma.item.findMany({
      where: { orgId: item.orgId, deletedAt: null, type: 'data_layer', id: { not: item.id } },
      select: { title: true, data: true },
    });
    for (const l of layers) {
      const ls = (l.data as { layers?: Array<{ rules?: LayerRule[] }> } | null)?.layers;
      for (const layer of Array.isArray(ls) ? ls : []) {
        for (const rule of layer.rules ?? []) {
          if (rule.enabled === false || rule.kind !== 'constraint') continue;
          if (!ruleSourceNames([rule]).some((n) => names.has(n.toLowerCase()))) continue;
          throw new BadRequestException(
            `The rule "${rule.name ?? rule.id}" on the layer "${l.title}" reads this ${item.type === 'pick_list' ? 'pick list' : 'layer'}. Turn the rule off or change it first.`,
          );
        }
      }
    }
  }

  /** Records which data layers the collection's map draws, as of this save. */
  private async withCollectorMapLayers(orgId: string, data: unknown): Promise<unknown> {
    const mapId = (data as { mapId?: unknown } | null)?.mapId;
    const map =
      typeof mapId === 'string' && mapId.length > 0
        ? await this.prisma.item.findFirst({ where: { id: mapId, orgId }, select: { data: true } })
        : null;
    return normalizeLayerForms(stampCollectorMapLayers(data, map ? map.data : null), map ? map.data : null);
  }

  /** Record which table each rule source resolved to (#1659); see `savePins`. */
  private async stampPins(
    user: AuthUser,
    ownerId: string | null,
    prevData: unknown,
    nextData: unknown,
    onWarning?: (warning: { code: 'rule-source-unmatched'; name: string }) => void,
  ): Promise<unknown> {
    const owner = ownerId && this.authSync ? await this.authSync.principalForUserId(ownerId) : null;
    const saver =
      !owner || !this.authSync ? null : ownerId === user.id ? owner : await this.authSync.principalForUserId(user.id);
    return savePins({
      deps: {
        findItems: (where: Prisma.ItemWhereInput, take: number) =>
          this.prisma.item.findMany({
            where,
            select: { id: true, title: true, type: true, data: true, deletedAt: true },
            orderBy: [{ updatedAt: 'desc' as const }, { id: 'asc' as const }],
            take,
          }),
        visibleWhere: (o: AuthUser) => this.sharing.visibleWhere(o),
        itemIdsWithSublayerLabel: (orgId: string, labels: readonly string[]) =>
          itemIdsWithSublayerLabel(this.prisma, orgId, labels),
      },
      owner,
      saver,
      prevData,
      nextData,
      warn: (name) => {
        this.log.warn(`layer rules: "${name}" could not be matched to exactly one table both the layer's owner and the person saving can read, so the rule is not pinned`);
        onWarning?.({ code: 'rule-source-unmatched', name });
      },
    });
  }

  private async assertLayerRulesOnSave(item: Item, nextData: unknown, user: AuthUser, creating = false): Promise<void> {
    const rulesOf = (data: unknown): Map<string, { rules: LayerRule[]; fields: FeatureField[] }> => {
      const out = new Map<string, { rules: LayerRule[]; fields: FeatureField[] }>();
      const layers = (data as { layers?: unknown } | null)?.layers;
      if (!Array.isArray(layers)) return out;
      for (const l of layers as Array<Record<string, unknown>>) {
        if (typeof l?.id !== 'string') continue;
        const fields = Array.isArray(l.fields) ? (l.fields as FeatureField[]) : [];
        // The parent key is not a declared field but a rule may fill it
        // (a link rule), as the write path allows. Count it as one here.
        const fk = l.parentFkColumn;
        const withKey =
          typeof fk === 'string' && fk && !fields.some((f) => f.name === fk)
            ? [...fields, { name: fk, label: fk, type: 'string', nullable: true } as FeatureField]
            : fields;
        out.set(l.id, {
          rules: Array.isArray(l.rules) ? (l.rules as LayerRule[]) : [],
          fields: withKey,
        });
      }
      return out;
    };
    const before = rulesOf(item.data);
    for (const [layerId, next] of rulesOf(nextData)) {
      const was = before.get(layerId)?.rules ?? [];
      const rulesChanged = JSON.stringify(was) !== JSON.stringify(next.rules);
      // Removing or renaming a field a rule reads is checked too, so a
      // rule is never left pointing at a field that is gone.
      const fieldNames = (fs: FeatureField[]): string =>
        fs.map((f) => f.name).sort().join('\u0000');
      const fieldsChanged =
        next.rules.length > 0 &&
        before.has(layerId) &&
        fieldNames(before.get(layerId)!.fields) !== fieldNames(next.fields);
      if (!rulesChanged && !fieldsChanged) continue;
      if (rulesChanged && !creating && !this.sharing.canAdmin(user, item)) {
        throw new ForbiddenException('Only the owner or an org admin can change a layer\'s rules');
      }
      if (next.rules.length === 0) continue;
      const names = ruleSourceNames(next.rules);
      const sources: RuleSource[] = [];
      if (names.length > 0 && item.ownerId && this.authSync) {
        const owner = await this.authSync.principalForUserId(item.ownerId);
        if (owner) {
          const resolved = await resolveRuleSources(
            {
              findItems: (where, take) =>
                this.prisma.item.findMany({
                  where,
                  select: { id: true, title: true, type: true, data: true },
                  orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
                  take,
                }),
              visibleWhere: (o) => this.sharing.visibleWhere(o),
              itemIdsWithSublayerLabel: (orgId, labels) => itemIdsWithSublayerLabel(this.prisma, orgId, labels),
            },
            owner,
            names,
          );
          for (const s of resolved.values()) if (s) sources.push(s);
        }
      }
      let issues = validateLayerRules(next.rules, next.fields, sources);
      // A source that is missing right now is not this save's doing when
      // only the fields changed, so it must not block an unrelated field add.
      if (!rulesChanged) {
        issues = issues.filter((i) => !/is available here|No layer called/.test(i.message));
      }
      if (issues.length > 0) {
        throw new BadRequestException(
          (rulesChanged ? 'Layer rules: ' : 'A layer rule uses a field this change removes or renames. Update the rule first. ') +
            issues.map((i) => (i.ruleId ? `${i.ruleId}: ${i.message}` : i.message)).join('; '),
        );
      }
    }
  }

  async update(
    user: AuthUser,
    id: string,
    input: UpdateItemInput,
    opts: ClientWriteOptions = {},
  ) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.updateOnce(user, id, input, opts);
      } catch (err) {
        if (!(err instanceof StaleItemRead)) throw err;
        if (attempt >= UPDATE_STALE_RETRIES) {
          throw new ConflictException(
            'This item is being changed by someone else. Try again in a moment.',
          );
        }
      }
    }
  }

  /**
   * Put an item's data back to a snapshot. This is an ordinary data
   * save of the snapshot's blob, so it gets every check and
   * normalizer `update` applies (tile settings, render-safe check,
   * attribution sanitizing, schema-break notice, syncVersion carry,
   * row lock) and the usual pre-save snapshot, which makes the
   * revert itself undoable. Writing the blob directly skipped all of
   * those.
   *
   * The snapshot must belong to the item in the URL, so edit access
   * on A cannot be used to rewrite B.
   */
  async revertToSnapshot(user: AuthUser, id: string, snapshotId: string) {
    const snap = await this.snapshots.get(snapshotId);
    if (snap.itemId !== id) {
      throw new BadRequestException('Snapshot does not belong to this item');
    }
    await this.update(
      user,
      id,
      { data: snap.data as Prisma.InputJsonValue },
      { snapshotNote: `pre-revert to snapshot ${snap.id}` },
    );
    return { itemId: id, revertedFrom: snap.id };
  }

  private async updateOnce(
    user: AuthUser,
    id: string,
    input: UpdateItemInput,
    opts: ClientWriteOptions,
  ) {
    const item = await this.get(user, id);
    // Settings, schema and configuration belong to the owner and org
    // admins. A share, even at the edit tier, never reaches this write:
    // a data layer's edit share covers its records through the feature
    // routes, and the other item types take view or use only.
    const shares = await this.prisma.itemShare.findMany({ where: { itemId: id } });
    if (!this.sharing.canConfigure(user, item, shares)) {
      throw new ForbiddenException(CONFIGURE_REFUSAL);
    }

    // Optimistic-concurrency precondition (opt-in). Clients that
    // read-modify-write a whole sub-document (the folder editor's
    // childItemIds is the canonical case) send the updatedAt they
    // loaded; if another tab or admin saved in between, we refuse
    // with 409 instead of silently reverting their change. Clients
    // that never send the field keep the old last-write-wins
    // behaviour, so nothing else breaks. Millisecond-exact compare:
    // updatedAt is timestamp(3) and every save bumps it, so equal
    // ms means "the row I read is the row I am replacing".
    if (
      input.expectedUpdatedAt !== undefined &&
      input.expectedUpdatedAt !== null
    ) {
      const expectedMs = Date.parse(input.expectedUpdatedAt);
      const actualMs = new Date(item.updatedAt).getTime();
      if (!Number.isFinite(expectedMs) || expectedMs !== actualMs) {
        throw new ConflictException(
          'This item changed since you loaded it. Refresh to see the latest version, then apply your change again.',
        );
      }
    }

    // Who can see the item, and the geographic limit on each tier,
    // are sharing settings. share() lets only the owner or an org
    // admin change sharing, so the same rule holds here: an edit
    // share lets someone change the content, not make it public or
    // lift its clip. Values sent unchanged pass, so a full-item save
    // by an editor still works.
    const tierFields = item as Item & {
      publicGeoBoundaryId?: string | null;
      orgGeoBoundaryId?: string | null;
    };
    // Publishing as open data is a sharing decision too.
    const changesSharing =
      (input.access !== undefined && input.access !== item.access) ||
      (input.openData !== undefined && input.openData !== item.openData) ||
      (input.publicGeoBoundaryId !== undefined &&
        input.publicGeoBoundaryId !== (tierFields.publicGeoBoundaryId ?? null)) ||
      (input.orgGeoBoundaryId !== undefined &&
        input.orgGeoBoundaryId !== (tierFields.orgGeoBoundaryId ?? null));
    if (changesSharing && !this.sharing.canAdmin(user, item)) {
      throw new ForbiddenException(
        'Only the owner or an org admin can change who can see this item or publish it as open data',
      );
    }

    // Opening a layer to assistants is the owner's call, like sharing: an editor's
    // full-layer save may send the stored values back, but not change them.
    if (item.type === 'data_layer' && input.data !== undefined && !this.sharing.canAdmin(user, item)) {
      const modes = (data: unknown): Map<string, string> => {
        const out = new Map<string, string>();
        const layers = (data as { layers?: unknown } | null)?.layers;
        if (!Array.isArray(layers)) return out;
        for (const l of layers as Array<{ id?: unknown; assistantEdit?: unknown }>) {
          if (typeof l?.id === 'string') out.set(l.id, l.assistantEdit === 'review' ? 'review' : 'off');
        }
        return out;
      };
      const before = modes(item.data);
      for (const [layerId, now] of modes(input.data)) {
        // A layer added in this save counts as off.
        if (now !== (before.get(layerId) ?? 'off')) {
          throw new ForbiddenException('Only the owner or an org admin can change whether assistants may edit a layer');
        }
      }
    }

    // Layer rules run on every write to the layer, so changing them is
    // the owner's call (an editor's full-layer save may send the stored
    // rules back), and a rule that cannot work is refused here rather
    // than discovered when somebody's edit fails.
    if (item.type === 'data_layer' && input.data !== undefined) {
      await this.assertLayerRulesOnSave(item, input.data, user);
    }
    if (item.type === 'pick_list' && input.data !== undefined) {
      const problems = pickListColumnProblems((input.data as { columns?: PickListColumn[] } | null)?.columns);
      if (problems.length > 0) throw new BadRequestException('Pick list columns: ' + problems.join('; '));
      await this.assertPickListKeepsRules(item, input, user);
    } else if (item.type === 'pick_list' && input.title !== undefined && input.title !== item.title) {
      await this.assertPickListKeepsRules(item, input, user);
    }

    // Widening access (to org or public) is sharing, so it needs the
    // same capability as share(). Narrowing to private never does.
    if (
      input.access !== undefined &&
      input.access !== item.access &&
      input.access !== 'private'
    ) {
      assertCanShare(user);
      await this.assertNoOpenMove({ type: item.type, data: input.data ?? item.data });
    }
    // A map, app or collection that others can already open must not gain a layer that is being moved.
    if (
      input.data !== undefined &&
      item.type !== 'data_layer' &&
      (item.access !== 'private' || ((item as { shares?: unknown[] }).shares?.length ?? 0) > 0)
    ) {
      await this.assertNoOpenMove({ type: item.type, data: input.data });
    }

    // Form-paired data_layer access invariant.  A form's "submissions"
    // data_layer (tagged `form-paired`) mirrors every submission row
    // including any PII the form collects.  If the paired layer's
    // access is allowed to drift looser than the parent form's, an
    // attacker who can read the form-pickle (or simply guesses the
    // layer id) can read every submission anonymously via the
    // public-features endpoint.  Refuse access widening on a paired
    // layer when the parent form is at a stricter tier.  The owner
    // can still widen the form first, then the layer; the inverse
    // (widen the layer alone) is what gets blocked.
    if (
      input.access !== undefined &&
      item.type === 'data_layer' &&
      (item.tags ?? []).includes('form-paired')
    ) {
      const parentForm = await this.prisma.item.findFirst({
        where: {
          orgId: item.orgId,
          type: 'form',
          deletedAt: null,
          data: { path: ['linkedLayerId'], equals: id },
        },
        select: { id: true, access: true, title: true },
      });
      if (parentForm) {
        const rank = (a: 'public' | 'org' | 'private'): number =>
          a === 'public' ? 2 : a === 'org' ? 1 : 0;
        const next = rank(input.access as 'public' | 'org' | 'private');
        const parent = rank(parentForm.access as 'public' | 'org' | 'private');
        if (next > parent) {
          throw new ForbiddenException(
            `Cannot set the paired submissions layer to '${input.access}' ` +
              `while the parent form '${parentForm.title}' is '${parentForm.access}'. ` +
              `Widen the form's access first, then the submissions layer.`,
          );
        }
      }
    }
    // Cycle detection for folder updates. If this update changes the
    // folder's childItemIds, walk every child's reachable graph and
    // fail the save if any descendant points back at this folder. See
    // docs/folders.md.
    if (item.type === 'folder' && input.data !== undefined) {
      const next = (input.data as { childItemIds?: unknown }).childItemIds;
      if (Array.isArray(next)) {
        await this.assertNoFolderCycle(
          id,
          (next as unknown[]).filter(
            (x): x is string => typeof x === 'string',
          ),
        );
      }
    }
    // A save may keep the references the item already holds, even to
    // an item the author can no longer read; every new one must be
    // readable by the author (item-references.ts).
    // Only a changed value is checked: a full-item save that sends the
    // stored boundary back must keep working.
    if (input.publicGeoBoundaryId !== (tierFields.publicGeoBoundaryId ?? null)) {
      await this.assertBoundaryBelongs(item.orgId, input.publicGeoBoundaryId);
    }
    if (input.orgGeoBoundaryId !== (tierFields.orgGeoBoundaryId ?? null)) {
      await this.assertBoundaryBelongs(item.orgId, input.orgGeoBoundaryId);
    }
    if (
      input.data !== undefined ||
      input.publicGeoBoundaryId !== undefined ||
      input.orgGeoBoundaryId !== undefined
    ) {
      const checkedData = await this.assertNewReferencesReadable(
        user,
        tierFields,
        {
          type: item.type,
          data: input.data !== undefined ? input.data : item.data,
          publicGeoBoundaryId:
            input.publicGeoBoundaryId !== undefined
              ? input.publicGeoBoundaryId
              : (tierFields.publicGeoBoundaryId ?? null),
          orgGeoBoundaryId:
            input.orgGeoBoundaryId !== undefined
              ? input.orgGeoBoundaryId
              : (tierFields.orgGeoBoundaryId ?? null),
        },
        id,
      );
      if (input.data !== undefined && checkedData !== input.data) {
        input = { ...input, data: checkedData as Prisma.InputJsonValue };
      }
    }
    const prevLayers =
      item.type === 'data_layer' ? readV3Layers(item.data) : null;
    // If this update replaces the data blob, snapshot what was there
    // first so an admin can revert within the retention window.
    // Non-data updates (title / tags / access / thumbnail) skip the
    // snapshot since reverting those is trivially an edit away.
    // Any other item is snapshotted only when the caller names the save
    // (an AI change and the undo of one, or a field rename carried into
    // it). Its editor saves often, and each snapshot would push an older
    // one out of the per-item cap.
    if (
      input.data !== undefined &&
      (item.type === 'data_layer' || opts.snapshotNote !== undefined)
    ) {
      await this.snapshots.snapshot(id, user.id, opts.snapshotNote ?? 'pre-update');
    }
    // For derived_layer updates that touch the recipe, validate +
    // re-enrich (recomputes outputSchema and bbox) before persisting.
    // Metadata-only updates (title / tags / sharing) bypass this so
    // they stay cheap.
    let nextData: Prisma.InputJsonValue | undefined = input.data;
    // A map saved with the empty basemap sentinel gets the org's default
    // here too, as it does on create, so a map that lost or never had a
    // basemap draws the same one (Admin > Branding's choice first) on the
    // web and in the field apps.
    if (item.type === 'map' && nextData !== undefined) {
      nextData = (await this.resolveDefaultBasemap(item.orgId, nextData)) as Prisma.InputJsonValue;
    }
    // For file / tile_layer / point_cloud, `data.storageKey` names a
    // MinIO object that @Public serve proxies later read with
    // portal-api's own credentials, and that purge later deletes. The
    // /items DTO validates `data` with nothing but @IsObject, so the
    // key arrives unvalidated from whoever called PATCH. Pin it to the
    // item type's own prefix here, which is the only choke point every
    // writer passes through: point-cloud and tile-layer validate their
    // own finalize inputs, but this generic path bypasses both.
    assertItemAssetKey(item.type, nextData, item.data);
    assertRenderSafeData(item.type, nextData);
    // The pyramid worker owns a tile layer's processing state. A client
    // PATCH (the only caller that passes clientKeys) keeps whatever the
    // worker last wrote for those keys, so an owner cannot set
    // processingState / tiling* / maxZoom to values that break the
    // worker's recovery for every org or crash it.
    if (opts.clientKeys && item.type === 'tile_layer' && nextData !== undefined) {
      nextData = keepTileWorkerFields(item.data, nextData) as Prisma.InputJsonValue;
    }
    // Same tile settings validation as create(). The cache needs no
    // invalidation here: a setting that changes tile bytes changes the
    // tile cache key (see data-layer/tile-settings.ts).
    if (item.type === 'data_layer' && nextData !== undefined) {
      assertCurrentDataLayerVersion(item.type, nextData);
      nextData = normalizeTileSettingsInData(nextData) as Prisma.InputJsonValue;
      nextData = normalizeRelationSettingsInData(nextData) as Prisma.InputJsonValue;
    }
    if (opts.clientKeys && nextData !== undefined) {
      await assertKeysAttachable(
        this.prisma,
        user,
        itemDataStorageKeys(nextData),
        itemDataStorageKeys(item.data),
      );
      await this.settleNewKeys(
        itemDataStorageKeys(nextData),
        itemDataStorageKeys(item.data),
        item.orgId,
      );
    }
    // A scheduled script runs with its owner's key. Record who wrote the
    // code so the scheduler can refuse code the owner did not write, and
    // keep the schedule itself in the owner's hands.
    if (input.data !== undefined && item.type === 'script') {
      const provenance = {
        ownerId: item.ownerId,
        editorId: user.id,
        prevData: item.data,
        nextData: input.data,
      };
      assertScheduleChangeAllowed(provenance);
      nextData = stampScriptProvenance(provenance) as Prisma.InputJsonValue;
    }
    if (input.data !== undefined && item.type === 'data_collection') {
      const confirmedLayers = confirmedCollectorLayers(input.data);
      try {
        nextData = stampCollectorAccessProvenance({
          ownerId: item.ownerId,
          editorId: user.id,
          prevData: item.data ?? {},
          nextData: input.data,
        }) as Prisma.InputJsonValue;
      } catch (e) {
        if (e instanceof CollectorSettingsConfirmRequired) {
          throw new ConflictException({ code: 'collector_settings_confirm', message: e.message });
        }
        throw e;
      }
      // Someone other than the owner who saves without changing the access, the targets or the map
      // choice keeps the layers the owner approved; layers new on the map wait for the owner's save.
      const mapId = (nextData as { mapId?: unknown } | null)?.mapId;
      const mapRow =
        typeof mapId === 'string' && mapId.length > 0
          ? await this.prisma.item.findFirst({ where: { id: mapId, orgId: item.orgId }, select: { data: true } })
          : null;
      nextData = stampCollectorMapLayersOnSave({
        ownerId: item.ownerId,
        editorId: user.id,
        prevData: item.data ?? {},
        nextData,
        mapData: mapRow ? mapRow.data : null,
        confirmedLayers,
      }) as Prisma.InputJsonValue;
      // The form each layer collects with: shape-checked, and entries for layers no longer used are dropped.
      nextData = normalizeLayerForms(nextData, mapRow ? mapRow.data : null) as Prisma.InputJsonValue;
    }
    if (input.data !== undefined && item.type === 'data_layer') {
      nextData = stampRulesSetBy({
        editorId: user.id,
        prevData: item.data ?? {},
        nextData,
      }) as Prisma.InputJsonValue;
      nextData = (await this.stampPins(user, item.ownerId, item.data ?? {}, nextData, opts.onRuleWarning)) as Prisma.InputJsonValue;
    }
    if (input.data !== undefined && item.type === 'derived_layer') {
      nextData = (await this.enrichDerivedLayerData(
        user,
        input.data,
        item.orgId,
        item.data,
      )) as Prisma.InputJsonValue;
    }
    if (nextData !== undefined && item.type === 'report_template') {
      nextData = reportTemplateDataOrThrow(nextData) as unknown as Prisma.InputJsonValue;
    }
    if (nextData !== undefined && item.type === 'print_template') {
      assertPrintTemplateData(nextData);
    }
    if (nextData !== undefined && item.type === 'map') {
      nextData = (await this.resolveMapExpressionSources(
        user,
        nextData,
      )) as Prisma.InputJsonValue;
    }
    // For form items, preserve linkedLayerId / linkedLayerKey across
    // a `data` patch (#283 / #284). The form designer's save sends
    // the whole FormSchema as data, which would otherwise overwrite
    // the link to the paired data_layer that was set at create time
    // and break the submission mirror. A save that omits the link
    // keeps the stored one. A save that changes it (the designer's
    // "link to an existing layer") must name a data layer in the
    // form's org that the caller can edit, because every submission
    // is then written into that layer.
    if (input.data !== undefined && item.type === 'form') {
      const prevData = (item.data ?? {}) as Record<string, unknown>;
      const incoming = (nextData ?? {}) as Record<string, unknown>;
      const merged: Record<string, unknown> = { ...incoming };
      if (
        typeof merged.linkedLayerId === 'string' &&
        (merged.linkedLayerId !== prevData.linkedLayerId ||
          (typeof merged.linkedLayerKey === 'string' &&
            merged.linkedLayerKey !== prevData.linkedLayerKey))
      ) {
        await this.assertFormLinkTarget(user, item.orgId, merged.linkedLayerId);
      }
      // `linkedLayerId: null` is the designer's Unlink. Omitting the
      // field keeps the stored link, so without an explicit value the
      // link could never be removed: the designer showed the form as
      // unlinked while every submission was still mirrored.
      if (merged.linkedLayerId === null) {
        delete merged.linkedLayerId;
        delete merged.linkedLayerKey;
      } else {
        if (
          typeof prevData.linkedLayerId === 'string' &&
          typeof merged.linkedLayerId !== 'string'
        ) {
          merged.linkedLayerId = prevData.linkedLayerId;
        }
        if (
          typeof prevData.linkedLayerKey === 'string' &&
          typeof merged.linkedLayerKey !== 'string'
        ) {
          merged.linkedLayerKey = prevData.linkedLayerKey;
        }
      }
      assertNoReservedQuestionIds(merged);
      assertRetiredIdsKeepType(prevData, merged);
      // Question ids the form used to have, so a response still queued
      // on a device is kept when its question was removed. Server
      // state: a client-supplied value is replaced.
      merged[RETIRED_IDS_KEY] = nextRetiredIds(prevData, merged);
      merged[RETIRED_TYPES_KEY] = nextRetiredTypes(prevData, merged);
      // And the engine version the form needs, recomputed from what
      // is being saved so a native client never trusts a stale or
      // client-supplied value.
      nextData = stampFormEngineVersion(merged) as Prisma.InputJsonValue;
      clearMapRulesCache(); // a saved form can add or drop a map question
      assertFormPatternsCompile(nextData);
      assertFormNotifyLimits(nextData);
    }

    // Round-trip footgun normalizer: any bare-MinIO URL pointing at
    // a private-prefix object (`item-file`, `item-tile-layer`,
    // `feature-attachment`, in either key layout) inside data_json
    // gets rewritten to the
    // api-mediated download path on save.  Migration
    // `20260518230000_rewrite_storage_urls_to_api` (+ its nested
    // follow-up) did this once at the bucket-split rollover, but
    // any client whose React state was loaded BEFORE the migration
    // could post the bare URL back on save and re-poison the row
    // (the asset-picker, the file detail page, anything embedding
    // a denormalized storageUrl snapshot).  Re-applying the same
    // text-level regex here as a presave step makes the API the
    // authority, so no client cache can drift the value back.
    //
    // Public prefixes (`item-thumb`, `group-thumb`, `user-avatar`,
    // `org-hero`) are explicitly NOT matched: they keep their
    // direct MinIO URL because the bucket policy still allows
    // anonymous GET on those.
    if (nextData !== undefined) {
      nextData = rewriteBareStorageUrls(nextData, bareUrlBasesFromEnv());
    }

    // Last transform before the row is written, so nothing downstream
    // can reintroduce markup. Same reasoning as the create path: the
    // stored value is rendered as HTML by MapLibre's attribution
    // control for every viewer of every map using this item.
    if (nextData !== undefined) {
      nextData = sanitizeAttributionInData(nextData) as Prisma.InputJsonValue;
      nextData = stripUnsafeThemeTokens(item.type, nextData) as Prisma.InputJsonValue;
      nextData = stripServerBasemapFields(item.type, nextData) as Prisma.InputJsonValue;
    }
    if (item.type === 'service' && nextData !== undefined) {
      await assertPostgisHostOnSave(item.data, nextData);
      assertPostgisLayersOnSave(nextData);
    }
    // The stored credential goes wherever `data` points (the proxy's
    // url, PostGIS Live's host). Setting the credential needs admin, so
    // pointing it somewhere else does too; otherwise an editor could
    // retarget the owner's password or token to a host they control.
    if (
      nextData !== undefined &&
      credentialTarget(item.data) !== credentialTarget(nextData) &&
      !this.sharing.canAdmin(user, item)
    ) {
      const stored = await this.prisma.itemCredential.findFirst({
        where: { itemId: id },
        select: { itemId: true },
      });
      if (stored) {
        throw new ForbiddenException(
          'This item has a stored credential. Only its owner or an org admin can change where it connects.',
        );
      }
    }

    // A basemap's provider key goes to the host its URL names. When that
    // host changes, the stored key is dropped so it is not sent to a new
    // host; whoever moved it enters the key again for the new provider.
    if (
      item.type === 'basemap' &&
      nextData !== undefined &&
      credentialTarget(item.data) !== credentialTarget(nextData)
    ) {
      await this.prisma.itemCredential.deleteMany({
        where: { itemId: id, authKind: 'api_key' },
      });
    }

    // The cached extent is rewritten from the data blob only when the
    // blob changes (bboxWriteForData below); metadata-only edits leave
    // it untouched so we don't churn the index for no reason.
    // A data_layer's per-layer syncVersion belongs to the server. The
    // client sends back whatever it last read, so writing its `data` as
    // is could move the cursor backwards and make sync clients skip
    // edits. Re-read the row under the lock commitLayerSync takes and
    // keep the stored value.
    // Open data (plan/open-data-pages-plan.md): only a public data
    // layer with a license can be published as open data. Turning it on
    // without those is refused; the flag is cleared quietly when access
    // leaves public, so an unshared layer can never stay listed.
    const nextOpenData = resolveOpenData(input, item);
    const writeItem = (client: Pick<Prisma.TransactionClient, 'item'>) =>
      client.item.update({
        where: { id },
        data: {
          ...(input.title !== undefined && { title: input.title }),
          ...(input.description !== undefined && { description: input.description }),
          ...(input.tags !== undefined && { tags: input.tags }),
          ...(nextData !== undefined && { data: nextData }),
          ...(input.access !== undefined && { access: input.access }),
          // Belt-and-suspenders for the round-trip footgun: when a
          // client PATCHes thumbnailUrl as the synthesized SVG endpoint
          // path (the form may have read it from a GET response and
          // sent it back unchanged), treat it as null so the
          // synthesizer keeps generating a fresh URL with the latest
          // updatedAt cache-buster.  Without this, a save freezes the
          // URL and any subsequent design edit produces a card that
          // still serves the stale SVG.
          ...(input.thumbnailUrl !== undefined && {
            thumbnailUrl:
              typeof input.thumbnailUrl === 'string' &&
              /\/api\/portal\/items\/[^/]+\/thumbnail\.svg/.test(
                input.thumbnailUrl,
              )
                ? null
                : input.thumbnailUrl,
          }),
          // #66: thumbnailDesign updates re-render the SVG on the
          // next read; no extra side-effect needed here because the
          // synthesized thumbnailUrl is keyed on updatedAt which
          // Prisma is about to bump.  Prisma needs the JsonNull
          // sentinel to clear a nullable Json column; plain `null`
          // isn't accepted under exactOptionalPropertyTypes.
          ...(input.thumbnailDesign !== undefined && {
            thumbnailDesign:
              input.thumbnailDesign === null
                ? Prisma.JsonNull
                : input.thumbnailDesign,
          }),
          ...(input.license !== undefined && { license: input.license }),
          ...(nextOpenData !== item.openData && { openData: nextOpenData }),
          // #80: tier-level geo limits. Null clears, undefined leaves
          // unchanged. The columns are nullable in Prisma so passing
          // null directly is the right way to clear; we don't need a
          // separate disconnect path.
          ...(input.publicGeoBoundaryId !== undefined && {
            publicGeoBoundaryId: input.publicGeoBoundaryId,
          }),
          ...(input.orgGeoBoundaryId !== undefined && {
            orgGeoBoundaryId: input.orgGeoBoundaryId,
          }),
          ...(nextData !== undefined && bboxWriteForData(item.type, nextData)),
        },
      });
    // The precondition and the stale-read check run against the row
    // under its lock, so nothing can land between the check and the
    // write. Only a `data` write is rebuilt on a stale read: the other
    // columns are set outright and do not depend on what was read.
    const readMs = new Date(item.updatedAt).getTime();
    // Just before the write, after every other check: a save that is refused ends no flag. A layer whose sharing
    // changes, or an item whose data names layers, ends their repeat flag for good.
    if (changesSharing) await endRepeatOnExposure(this.prisma, id);
    if (input.data !== undefined) await endRepeatForMentions(this.prisma, item.orgId, id, input.data);
    const updated = await this.prisma.$transaction(async (tx) => {
      const locked = await lockItemRow(tx, id);
      if (!locked) throw new NotFoundException('Item not found');
      if (locked.updatedAtMs !== readMs) {
        if (
          input.expectedUpdatedAt !== undefined &&
          input.expectedUpdatedAt !== null
        ) {
          throw new ConflictException(
            'This item changed since you loaded it. Refresh to see the latest version, then apply your change again.',
          );
        }
        if (nextData !== undefined) throw new StaleItemRead();
      }
      // Widening access on a layer is checked against the stored state under the lock: a copy may have
      // started since the row was read, and a public layer in an open move would be served anonymously.
      if (
        item.type === 'data_layer' &&
        input.access !== undefined &&
        input.access !== 'private' &&
        hasOpenMove(locked.data)
      ) {
        throw new ConflictException(MOVE_SHARE_MESSAGE);
      }
      if (item.type === 'data_layer' && nextData !== undefined) {
        nextData = carryLayerSyncVersionsFrom(locked.data, nextData);
      }
      // #154: markup belongs to the drawings routes. A map Save keeps
      // the stored sets (and their anonymous ownership tokens, which
      // the browser never sees) instead of the browser's copy.
      if (item.type === 'map' && nextData !== undefined) {
        nextData = carryMapDrawingsFrom(locked.data, nextData);
        // Layers newly marked editable are credited to this person; the others keep what the stored map says.
        nextData = stampEditableSetBy(locked.data, nextData, user.id) as Prisma.InputJsonValue;
      }
      return writeItem(tx);
    });
    if (opts.clientKeys && nextData !== undefined) {
      await this.recordAttachedKeys(
        itemDataStorageKeys(nextData),
        itemDataStorageKeys(item.data),
        updated.orgId,
        id,
      );
    }
    // A layer's or map's extent is not in its blob, so the save above
    // left the stored bbox alone. Recompute it in the background in
    // case the change moved it (a sublayer or a map layer removed).
    if (nextData !== undefined && hasDerivedExtent(item.type)) {
      this.bboxRefresh?.refreshItemBbox(id);
    }
    if (input.access !== undefined && input.access !== item.access) {
      await this.noteAudit(user, 'item.access', id, 'succeeded', {
        from: item.access,
        to: input.access,
      });
    }
    // Phase 2.5: schema edits are pure metadata now. Pre-engine,
    // this called dataLayerTables.reconcile to DROP tables for removed
    // layers and CREATE/ALTER tables for new ones. The engine
    // substrate keys observations by scope, so a layer that
    // disappears from the schema simply stops being read; no DDL
    // is needed and no data is lost. Phase 2.6 will sweep any
    // orphaned observation rows for layer keys that no item
    // references; for now they're cheap and harmless.
    const nextLayers =
      updated.type === 'data_layer' ? readV3Layers(updated.data) : null;
    // #230 Phase A: schema-change notification for live field
    // deployments. If the data_layer save dropped a layer or
    // changed a layer's geometryType, find every data_collection
    // that depends on this data_layer and notify the deployment
    // owner. Triggered after the row + table reconcile have both
    // landed so the notification represents an event the field
    // crew actually has to react to (their next sync will fail).
    if (
      prevLayers !== null &&
      nextLayers !== null &&
      (prevLayers.length > 0 || nextLayers.length > 0)
    ) {
      const breaks = computeSchemaBreaks(prevLayers, nextLayers);
      if (breaks.dropped.length > 0 || breaks.geometryChanged.length > 0) {
        // Fire-and-forget: a notify error must never roll back the
        // user-facing save. The field crew is going to hit the
        // broken sync regardless; better to let them save and
        // surface the warning best-effort than block the edit.
        void this.notifyDataCollectionSchemaBreak({
          dataLayerId: updated.id,
          dataLayerTitle: updated.title,
          changedBy: user,
          dropped: breaks.dropped,
          geometryChanged: breaks.geometryChanged,
        });
      }
    }
    // #74: a data_collection save is the only place an offline area
    // can be deleted (areas live on data.offlineAreas), so this is
    // where their build rows are pruned. Without it the rows leak,
    // and a leaked row pins its archive in MinIO forever because
    // the orphan sweep counts any row with a storage key as a live
    // reference. Object deletion is best-effort: a missed delete is
    // a 48-hour wait for the sweep, not a leak.
    if (updated.type === 'data_collection' && nextData !== undefined) {
      const areas = (
        updated.data as {
          offlineAreas?: Array<{ id?: unknown; basemapIds?: unknown }>;
        } | null
      )?.offlineAreas;
      const basemapsByArea = new Map<string, string[]>();
      for (const a of Array.isArray(areas) ? areas : []) {
        if (typeof a?.id === 'string') {
          basemapsByArea.set(
            a.id,
            Array.isArray(a.basemapIds)
              ? a.basemapIds.filter((b): b is string => typeof b === 'string')
              : [],
          );
        }
      }
      const keepIds = Array.isArray(areas)
        ? areas
            .map((a) => (typeof a?.id === 'string' ? a.id : null))
            .filter((a): a is string => a !== null)
        : [];
      try {
        const orphanedKeys = await this.offlinePackages.pruneMissingAreas(
          id,
          updated.orgId,
          keepIds,
          basemapsByArea,
        );
        for (const key of orphanedKeys) {
          await this.storage.deleteObject(key, orgOwner(updated.orgId)).catch(() => {});
        }
      } catch (err) {
        this.log.warn(
          `offline package prune for ${id} failed: ${
            err instanceof Error ? err.message : err
          }`,
        );
      }
    }
    // A derived layer saved by an author who can no longer read one of
    // its inputs answers like a read would: no extent and no cached
    // values taken from that input's rows.
    if (
      updated.type === 'derived_layer' &&
      nextData !== undefined &&
      (await this.derivedInputScopeLimit(user, updated.data)) !== null
    ) {
      return redactDerivedExtent(updated);
    }
    return updated;
  }

  /**
   * Schema-break notification fan-out (#230 Phase A). Walks the
   * dependents graph from the changed data_layer to every
   * data_collection that transitively references it, and notifies
   * each deployment's owner. Recipients on the offline-area side
   * (per-user offline-area mirrors) are a Phase A.5 extension --
   * for v1 we tell the deployment owner so they can warn their
   * field crew themselves.
   */
  /**
   * The owner plus every manifest-reported user who can read the
   * data_collection, judged by the same sharing rules as a read.
   * Without the principal resolver only the owner is returned.
   */
  private async schemaBreakRecipients(
    dataCollectionId: string,
    ownerId: string,
    reported: string[],
  ): Promise<string[]> {
    const out = new Set<string>([ownerId]);
    const others = [...new Set(reported)].filter((id) => id !== ownerId);
    if (others.length === 0 || !this.authSync) return [...out];
    const item = await this.prisma.item.findFirst({
      where: { id: dataCollectionId },
      include: { shares: true },
    });
    if (!item) return [...out];
    for (const userId of others) {
      const principal = await this.authSync.principalForUserId(userId);
      if (principal && this.sharing.canRead(principal, item, item.shares)) {
        out.add(userId);
      }
    }
    return [...out];
  }

  private async notifyDataCollectionSchemaBreak(args: {
    dataLayerId: string;
    dataLayerTitle: string;
    changedBy: AuthUser;
    dropped: string[];
    geometryChanged: string[];
  }): Promise<void> {
    try {
      // We can't go through this.listDependents() because it gates
      // on visibility-for-the-caller; the schema-break notify needs
      // to fan out to deployments the changing admin may not own.
      // Instead, do the same BFS walk against every referencer
      // type in the org, scoped by the changed item's orgId.
      const target = await this.prisma.item.findFirst({
        where: { id: args.dataLayerId },
        select: { orgId: true, title: true },
      });
      if (!target) return;
      // Pull every potentially-referencing item in this org. The
      // shape mirrors listDependents() but skips its visibility
      // re-query. REFERENCER_TYPES includes data_collection so
      // we'll hit them in the BFS reverse index.
      const referencers = await this.prisma.item.findMany({
        where: {
          orgId: target.orgId,
          type: { in: REFERENCER_TYPES },
          deletedAt: null,
        },
        select: {
          id: true,
          type: true,
          title: true,
          ownerId: true,
          data: true,
          // #80: include tier-level boundary refs so a tier-clipped
          // data_layer's "data_collection that depends on it" walk
          // doesn't silently miss edges that go through the boundary.
          publicGeoBoundaryId: true,
          orgGeoBoundaryId: true,
        },
      });
      const reverse = new Map<string, string[]>();
      const byId = new Map<string, (typeof referencers)[number]>();
      for (const r of referencers) {
        byId.set(r.id, r);
        const deps = extractDependencies(r);
        for (const d of deps.itemIds) {
          const arr = reverse.get(d) ?? [];
          arr.push(r.id);
          reverse.set(d, arr);
        }
      }
      // BFS outward from the data_layer id. Collect every
      // data_collection reachable (including transitively
      // through maps). Cycle-guarded by `seen`.
      const seen = new Set<string>();
      const frontier: string[] = [args.dataLayerId];
      const dataCollections: Array<(typeof referencers)[number]> = [];
      while (frontier.length > 0) {
        const next = frontier.shift()!;
        const ancestors = reverse.get(next) ?? [];
        for (const a of ancestors) {
          if (seen.has(a)) continue;
          seen.add(a);
          const item = byId.get(a);
          if (!item) continue;
          if (item.type === 'data_collection') {
            dataCollections.push(item);
          }
          frontier.push(a);
        }
      }
      if (dataCollections.length === 0) return;
      // Display name of the admin who made the change. Falls back
      // to "An admin" so the email never reads "undefined just
      // changed...".
      const changedRow = await this.prisma.user.findFirst({
        where: { id: args.changedBy.id },
        select: { fullName: true, username: true },
      });
      const changedByName =
        changedRow?.fullName || changedRow?.username || 'An admin';
      // For each affected deployment we notify two cohorts:
      //   1. The deployment owner (so authors hear about it even
      //      if no field crew has reported in yet).
      //   2. Every user whose field_queue_manifest currently
      //      references this dataCollectionId. Those are the
      //      people whose next sync is about to fail loudly --
      //      reaching them directly is the point of this whole
      //      flow. Dedupe owner-vs-downloader by (userId, dcId).
      // We do per-deployment so the email payload still names the
      // specific data_collection. A user who has 5 offline areas
      // gets up to 5 emails; that's worse than one digest, but
      // worth it for v1 because each email tells them which area
      // to rebuild.
      for (const dc of dataCollections) {
        // Postgres JSONB containment to find devices with this
        // deployment in their manifest. The manifest JSON is an
        // array of { dataCollectionId, ... } objects so the
        // containment predicate is a single-element array with
        // the matching id.
        const downloaders = await this.prisma.$queryRaw<
          Array<{ user_id: string }>
        >(Prisma.sql`
          SELECT DISTINCT user_id
          FROM field_queue_manifest
          WHERE manifest @> ${Prisma.sql`${JSON.stringify([
            { dataCollectionId: dc.id },
          ])}::jsonb`}
        `);
        // A manifest is whatever the device posted, and any signed-in
        // user can post one naming any data_collection id. Only
        // people who can read the deployment hear about it, or the
        // notice would hand item and layer titles to anyone who
        // listed a known id (any org).
        const recipients = await this.schemaBreakRecipients(
          dc.id,
          dc.ownerId,
          downloaders.map((row) => row.user_id),
        );
        for (const userId of recipients) {
          await this.notifications.notify(
            userId,
            'data_collection_schema_break',
            {
              dataCollectionId: dc.id,
              dataCollectionTitle: dc.title,
              dataLayerId: args.dataLayerId,
              dataLayerTitle: args.dataLayerTitle,
              changedByName,
              droppedLayerKeys: args.dropped,
              geometryChangedLayerKeys: args.geometryChanged,
            },
          );
        }
      }
    } catch (err) {
      // Same swallow rationale as the editor / data_collection
      // notify helpers: notify errors are non-fatal because the
      // schema change already landed.
      // eslint-disable-next-line no-console
      console.warn(
        `data_collection_schema_break notify failed: ${
          err instanceof Error ? err.message : err
        }`,
      );
    }
  }

  /**
   * Soft-delete: mark the item as trashed. The row (and its shares) stays
   * in the database so it can be restored. A scheduled job purges rows
   * whose deletedAt is older than the retention window (see
   * docs/soft-delete.md).
   *
   * For folder items (#156), a non-empty cascade set requires
   * opts.cascade=true. Without it, the call refuses with a 409 that
   * carries the cascade preview so the frontend can show the user a
   * list of subfolders that would be soft-deleted alongside the
   * parent. With cascade=true, the parent and every orphan-only
   * subfolder soft-delete together in a single transaction, stamped
   * with a shared deletedCohortId so restore() can bring them back
   * as a group later.
   *
   * Non-folder items in the parent are NOT cascaded; per the folder
   * design (docs/folders.md), folder membership is a view, not an
   * authoritative reference, so a data_layer / map / file in the
   * trashed folder simply loses the folder reference once the folder
   * is purged. The soft-delete itself doesn't touch those rows.
   */
  async remove(
    user: AuthUser,
    id: string,
    opts: { cascade?: boolean } = {},
  ) {
    const item = await this.get(user, id);
    if (!this.sharing.canAdmin(user, item)) {
      throw new ForbiddenException('Only the owner or an org admin can delete an item');
    }
    await this.assertNotReadByConstraints(item);

    let cascadeFolderIds: string[] = [];
    if (item.type === 'folder') {
      const preview = await this.previewFolderDeleteCascade(user, id);
      if (preview.folders.length > 0) {
        if (!opts.cascade) {
          // 409: the request would have side effects the caller
          // didn't acknowledge. Frontend reads the response body's
          // `cascade` field to populate its confirmation dialog,
          // then retries with cascade=true.
          throw new ConflictException({
            message:
              'This folder contains subfolders that would be orphaned. Acknowledge the cascade by retrying with ?cascade=true.',
            cascade: preview,
          });
        }
        cascadeFolderIds = preview.folders.map((f) => f.id);
      }
    }

    const now = new Date();
    if (cascadeFolderIds.length === 0) {
      await this.prisma.item.update({
        where: { id },
        data: { deletedAt: now },
      });
      return;
    }
    // Cascade: one cohort UUID stamped on every row so restore can
    // pull them back together.
    const cohortId = randomUUID();
    await this.prisma.item.updateMany({
      where: { id: { in: [id, ...cascadeFolderIds] } },
      data: { deletedAt: now, deletedCohortId: cohortId },
    });
  }

  /**
   * Compute the set of subfolders that would be cascade-deleted if
   * the given folder were trashed (#156).
   *
   * Algorithm:
   *
   *   - Load every non-trashed folder in the caller's org. For each,
   *     read its `childItemIds` and build a parent map keyed by
   *     child UUID.
   *   - BFS from the root folder. For each visited folder, examine
   *     its childItemIds:
   *       * if the child is itself a folder AND every non-trashed
   *         parent of that folder is already in the cascade set,
   *         add it and continue the BFS down into it.
   *       * if the child is a folder but has a parent outside the
   *         cascade set, skip (it survives because it's still filed
   *         under another folder).
   *       * if the child is not a folder, increment unlinkedItemCount.
   *
   * The root folder itself is intentionally excluded from the
   * returned `folders` list -- the caller already knows it's being
   * deleted. The list contains only the subfolders the user wouldn't
   * otherwise have noticed are about to disappear.
   *
   * Returns `{ folders: [], unlinkedItemCount: 0 }` for non-folder
   * items so the call site can treat the preview as a no-op shape
   * regardless of item type.
   */
  async previewFolderDeleteCascade(
    user: AuthUser,
    id: string,
  ): Promise<FolderDeleteCascadePreview> {
    const item = await this.get(user, id);
    if (item.type !== 'folder') {
      return { folders: [], unlinkedItemCount: 0 };
    }

    // Load every non-trashed folder in the org so we can resolve
    // child-of relationships in memory. Org-scoped because folder
    // membership never crosses orgs (every item has exactly one
    // orgId). For typical org folder counts (dozens to a few
    // hundred) this is cheap; if we ever hit five-figure folder
    // counts per org this becomes a recursive CTE in PostgreSQL.
    const allFolders = await this.prisma.item.findMany({
      where: {
        orgId: item.orgId,
        type: 'folder',
        deletedAt: null,
      },
    });
    const deletable = new Set(
      allFolders
        .filter((f) => this.sharing.canAdmin(user, f))
        .map((f) => f.id),
    );

    return computeFolderCascade(
      id,
      allFolders.map((f) => {
        const data = f.data as unknown as {
          childItemIds?: unknown;
          smartQuery?: unknown;
        } | null;
        return {
          id: f.id,
          title: f.title,
          // Smart folders compute membership from a query, not from
          // childItemIds, so they never "own" their displayed
          // contents and a delete cannot orphan anything via them.
          // Treat as empty for cascade purposes.
          childItemIds: data?.smartQuery
            ? []
            : Array.isArray(data?.childItemIds)
              ? (data.childItemIds as unknown[]).filter(
                  (x): x is string => typeof x === 'string',
                )
              : [],
        };
      }),
      (folderId) => deletable.has(folderId),
    );
  }

  /**
   * Restore a trashed item. Only the owner or an org admin can
   * restore. When the trashed row carries a deletedCohortId (#156),
   * every other row in the cohort restores in the same transaction,
   * so a parent folder doesn't come back pointing at still-trashed
   * subfolders. Rows in the cohort that the caller cannot admin
   * are silently skipped; partial restore is preferable to a 403.
   */
  async restore(user: AuthUser, id: string) {
    const item = await this.get(user, id, { includeTrashed: true });
    if (!item.deletedAt) {
      // Not in the trash, nothing to do, and returning 200 would
      // hide a client bug. 400 is more informative than silently no-op.
      throw new BadRequestException('Item is not in the trash');
    }
    if (!this.sharing.canAdmin(user, item)) {
      throw new ForbiddenException('Only the owner or an org admin can restore an item');
    }
    if (!item.deletedCohortId) {
      const clash = await this.seedKindClashes([item]);
      return this.prisma.item.update({
        where: { id },
        // A live starter with the same seedKind (made by "Restore
        // starters" while this one sat in the trash) would violate
        // item_org_type_seed_kind_unique and turn the restore into a
        // 500. The restored copy becomes an ordinary item instead.
        data: { deletedAt: null, ...(clash.has(id) ? { seedKind: null } : {}) },
      });
    }

    // Cohort restore. Pull every other still-trashed row in the
    // cohort, filter to ones the caller can admin, restore them
    // alongside the target in a single updateMany.
    const cohort = await this.prisma.item.findMany({
      where: {
        deletedCohortId: item.deletedCohortId,
        deletedAt: { not: null },
      },
    });
    const restoreRows = cohort.filter((m) => this.sharing.canAdmin(user, m));
    const restoreIds = restoreRows.map((m) => m.id);
    // Same seedKind clash as above, for every row of the cohort.
    const clash = await this.seedKindClashes(restoreRows);
    // The target is always in restoreIds because canAdmin already
    // passed above; updateMany also clears deletedCohortId so a
    // future redelete starts a fresh cohort.
    await this.prisma.$transaction(async (tx) => {
      await tx.item.updateMany({
        where: { id: { in: [...clash] } },
        data: { seedKind: null },
      });
      await tx.item.updateMany({
        where: { id: { in: restoreIds } },
        data: { deletedAt: null, deletedCohortId: null },
      });
    });
    // Return the originally-requested row in its restored state so
    // the caller sees the same shape `update` would have returned.
    return this.prisma.item.findFirst({ where: { id } });
  }

  /**
   * Ids of trashed rows whose seedKind is already held by a live item
   * of the same org and type. Restoring them as they are would break
   * the partial unique index on (org_id, type, seed_kind).
   */
  private async seedKindClashes(
    rows: ReadonlyArray<Pick<Item, 'id' | 'orgId' | 'type' | 'seedKind'>>,
  ): Promise<Set<string>> {
    const seeded = rows.filter((r) => r.seedKind);
    if (seeded.length === 0) return new Set();
    const live = await this.prisma.item.findMany({
      where: {
        deletedAt: null,
        OR: seeded.map((r) => ({ orgId: r.orgId, type: r.type, seedKind: r.seedKind })),
      },
      select: { orgId: true, type: true, seedKind: true },
    });
    const key = (r: Pick<Item, 'orgId' | 'type' | 'seedKind'>) =>
      `${r.orgId}\u0000${r.type}\u0000${r.seedKind}`;
    const taken = new Set(live.map(key));
    return new Set(seeded.filter((r) => taken.has(key(r))).map((r) => r.id));
  }

  /**
   * Permanently delete a trashed item. Cascades to item_share rows. If
   * the item is a v2 data_layer (storageType === 'postgis'), also
   * drops the backing PostGIS table so we don't leak orphaned tables.
   */
  async purge(user: AuthUser, id: string) {
    const item = await this.get(user, id, { includeTrashed: true });
    if (!item.deletedAt) {
      throw new BadRequestException('Item must be in the trash before it can be purged');
    }
    if (!this.sharing.canAdmin(user, item)) {
      throw new ForbiddenException('Only the owner or an org admin can purge an item');
    }
    await this.tearDownItemBackingStorage(item.id, item.type, item.data, item.orgId);
    await this.detachPurgedItemReferences(id);
    await this.prisma.item.delete({ where: { id } });
  }

  /**
   * Cross-storage cleanup that runs when an item is permanently
   * deleted. Public so the nightly TrashPurgeService can invoke it
   * for each row before its bulk deleteMany; until #115 P11 the
   * TrashPurgeService bypassed this and just deleted the item row,
   * leaving observations + MinIO objects to accumulate as orphans.
   *
   * Handles, by item type:
   *
   *   - v3 data_layer: DELETE FROM observation WHERE scope LIKE
   *     'data_layer:<itemId>:%'. The partition router targets only
   *     the actual partitions; one statement, no per-layer fan-out.
   *   - legacy v2 data_layer: DROP the per-item fs_ table.
   *   - file: storage.deleteObject(storageKey) so the MinIO object
   *     doesn't leak. Best-effort -- a missing object is fine; we
   *     swallow ENOENT so a half-uploaded item still purges.
   *
   * Other item types (map, web_app, dashboard, ...) carry only
   * metadata in item.data and don't need backing-storage cleanup.
   */
  /**
   * Put uploads an item now names, and did not before, in the usage
   * ledger at the size the store reports. Best effort: the object is
   * stored either way, and the daily reconcile records anything
   * missed here.
   */
  /**
   * Before an item is saved with uploads it did not name before, check
   * each upload's real size against the org's storage limit. A refused
   * upload is deleted and the save fails with the 413, so no item
   * points at a file that is gone. Does nothing without a limit.
   */
  private async settleNewKeys(keys: string[], before: string[], orgId: string): Promise<void> {
    const had = new Set(before);
    await this.storage.settleUploads(
      keys.filter((k) => !had.has(k)),
      orgOwner(orgId),
    );
  }

  private async recordAttachedKeys(
    keys: string[],
    before: string[],
    orgId: string,
    itemId: string,
  ): Promise<void> {
    const had = new Set(before);
    for (const key of new Set(keys)) {
      if (had.has(key)) continue;
      try {
        // The size was checked against the limit before the item was
        // saved (settleNewKeys), so this only records it. Settling
        // again here could delete a file the saved item points at.
        const owner = orgOwner(orgId);
        const size = await this.storage.headObjectSize(key, owner);
        if (size !== null) await this.storage.recordStoredSize(key, owner, size, itemId);
      } catch (err) {
        this.log.warn(
          `usage ledger: could not record ${key}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
  }

  async tearDownItemBackingStorage(
    itemId: string,
    itemType: ItemType,
    itemData: unknown,
    orgId?: string,
  ): Promise<void> {
    // The org the item's objects belong to. The storage owner check
    // refuses to delete a key of any other org.
    const ownerOrg =
      orgId ??
      (
        await this.prisma.item.findFirst({ where: { id: itemId }, select: { orgId: true } })
      )?.orgId;
    const owner = ownerOrg ? orgOwner(ownerOrg) : null;
    if (itemType === 'geocoding_service') {
      // Its search indexes sit on the shared observation table and
      // slow every write there. Nothing else drops them.
      // Run as system work: the indexes belong to the source layer, which
      // may already be purged or belong to another org, and the index
      // function refuses a layer the caller's org cannot be shown to own.
      await runAsSystem('geocoder-index-teardown', () =>
        dropGeocoderIndexes(this.prisma, itemId),
      ).catch(() => []);
    }
    if (itemType === 'data_collection') {
      // #74: delete the offline basemap archives before the item row
      // goes. The rows themselves die by FK cascade with the item,
      // which happens AFTER this runs, so the keys must be read now.
      // Best-effort like every other teardown branch: a missed
      // object is unreferenced once the row cascades and the orphan
      // sweep reclaims it.
      const rows = await this.prisma.offlinePackage.findMany({
        where: { itemId, storageKey: { not: null } },
        select: { storageKey: true },
      });
      for (const row of rows) {
        if (row.storageKey && owner) {
          await this.storage.deleteObject(row.storageKey, owner).catch(() => {});
        }
      }
    }
    if (itemType === 'data_layer') {
      const data = itemData as
        | { version?: number; storageType?: string }
        | null;
      if (data?.version === 3) {
        // Engine-pivot layout: features live in `observation` keyed
        // by scope. Wipe every scope under this item id in one
        // statement; pg_partman partition routing keeps it cheap.
        //
        // The app role carries a 30 s statement_timeout, and deleting
        // a big layer takes longer: 2.5M polygons ran past it on the
        // demo, so purge failed and the rows stayed behind for good,
        // in the nightly trash sweep too (#573). Lift the limit for
        // this one statement, inside its own transaction, the same
        // way CopyWriter does for imports.
        await this.prisma.$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe('SET LOCAL statement_timeout = 0');
            // First, so the delete below has no current rows to derive again.
            await forgetItemCurrent(tx, itemId);
            await tx.$executeRaw`
              DELETE FROM observation
              WHERE scope LIKE ${`data_layer:${itemId}:%`}
            `;
            // Their FeatureServer ObjectIDs go with them.
            await forgetItemOids(tx, itemId);
            // So does their search data.
            await forgetItemSearch(tx, itemId);
          },
          { maxWait: 10_000, timeout: PURGE_TX_TIMEOUT_MS },
        );
        // The rows are gone: take the layers off the org's feature usage.
        if (ownerOrg) await forgetItemFeatureUsage(this.prisma, itemId, ownerOrg);
      } else if (data?.storageType === 'postgis') {
        // v2 legacy: per-item table. Drop it so the storage shrinks
        // immediately (DROP TABLE returns disk faster than DELETE).
        const tbl = `fs_${itemId.replace(/-/g, '')}`;
        await this.prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "${tbl}"`);
      }
    } else if (
      itemType === 'file' ||
      itemType === 'tile_layer' ||
      itemType === 'point_cloud'
    ) {
      // file + tile_layer + point_cloud keep their bytes in MinIO under
      // the keys their data names: storageKey, and for a tile layer
      // also the archival COG (cogStorageKey) and a mosaic's
      // sources[].storageKey. Purge used to delete only storageKey, so
      // a purged 5 GB ortho left its COG behind. Best-effort: a
      // missing key, MinIO down, or transient permission error
      // shouldn't block the item-row delete. Orphan accounting
      // on the storage card surfaces any leaked object.
      //
      // Pin the prefix before deleting through each key. Rows written
      // before the create/update guard landed can still carry a key
      // pointing at another kind's object, and purge runs with
      // portal-api's credentials, so an unpinned key here is a delete
      // primitive over the whole bucket. Skip rather than throw: purge
      // must still tear the item row down, and a stale key is a leaked
      // object at worst (the housekeeping orphan card accounts for it).
      const expectedKind =
        ITEM_ASSET_KIND[itemType as keyof typeof ITEM_ASSET_KIND];
      // A File item from the asset picker also names its public image.
      const publicImage =
        itemType === 'file' && itemData && typeof itemData === 'object'
          ? (itemData as Record<string, unknown>)[FILE_PUBLIC_IMAGE_FIELD]
          : undefined;
      for (const key of new Set(itemDataStorageKeys(itemData))) {
        const kind =
          key === publicImage ? FILE_PUBLIC_IMAGE_KIND : expectedKind;
        if (!isValidAssetKey(key, kind)) {
          this.log.warn(
            `purge ${itemId}: refusing to delete storage key ${key}, outside ${kind}/`,
          );
          continue;
        }
        try {
          // Another item or attachment may still reference the same
          // object (rows from before attach paths checked
          // ownership). Leave it; the orphan sweep reclaims it once
          // nothing does.
          if (!owner) continue;
          await deleteIfUnreferenced(this.prisma, this.storage, key, owner, {
            itemId,
          });
        } catch (err) {
          void err;
        }
      }
    }
  }

  /**
   * Refuse a folder update that would introduce a cycle. Walks the
   * folder graph breadth-first starting from every UUID in the
   * proposed `childItemIds`; if any reachable folder's id matches
   * `selfId`, the save would create a cycle (folder A references B
   * which references A). Non-folder children are leaves and stop the
   * walk early. See docs/folders.md.
   */
  private async assertNoFolderCycle(
    selfId: string,
    nextChildItemIds: string[],
  ): Promise<void> {
    if (nextChildItemIds.length === 0) return;
    if (nextChildItemIds.includes(selfId)) {
      throw new BadRequestException(
        'A folder cannot contain itself.',
      );
    }
    const visited = new Set<string>();
    let frontier = Array.from(new Set(nextChildItemIds));
    while (frontier.length > 0) {
      const rows = await this.prisma.item.findMany({
        where: { id: { in: frontier }, type: 'folder', deletedAt: null },
        select: { id: true, data: true },
      });
      const nextFrontier: string[] = [];
      for (const row of rows) {
        if (visited.has(row.id)) continue;
        visited.add(row.id);
        const data = row.data as { childItemIds?: unknown } | null;
        if (!data || !Array.isArray(data.childItemIds)) continue;
        for (const child of data.childItemIds) {
          if (typeof child !== 'string') continue;
          if (child === selfId) {
            throw new BadRequestException(
              'This change would create a folder cycle.',
            );
          }
          if (!visited.has(child)) nextFrontier.push(child);
        }
      }
      frontier = nextFrontier;
    }
  }

  /**
   * A tier or share boundary must belong with the item it clips: a
   * geo_boundary of the item's own org, or a public one (the rule
   * `?clip=` uses). Anything else, another org's private boundary or a
   * missing one, is refused with the same answer, so a save cannot be
   * used to probe boundaries of other orgs. Null, undefined and an
   * unchanged value need no check.
   */
  private async assertBoundaryBelongs(
    itemOrgId: string,
    boundaryId: string | null | undefined,
  ): Promise<void> {
    if (!boundaryId) return;
    const ok = await runAsSystem('boundary-belongs', async () =>
      this.prisma.item.findFirst({
        where: {
          id: boundaryId,
          type: 'geo_boundary',
          deletedAt: null,
          OR: [{ orgId: itemOrgId }, { access: 'public' }],
        },
        select: { id: true },
      }),
    );
    if (!ok) throw new BadRequestException('Boundary not found.');
  }

  /**
   * Remove a now-purged item id from every list that still names it.
   *
   * Soft-delete deliberately does NOT do this, so restoring from the
   * trash restores folder membership and landing pins along with the
   * item; cleanup only runs at hard-delete, when the id is gone for
   * good.
   *
   * Public because there are two hard-delete paths and both need it:
   * `purge()` here, and TrashPurgeService's nightly sweep, which
   * deletes the row directly. That sweep called only
   * tearDownItemBackingStorage, so every item that aged out of the
   * trash left its uuid behind in whatever referenced it. Adding a
   * new holder means adding a splice here and nowhere else.
   *
   * Holders that are real foreign keys (shares, credentials,
   * snapshots, comment threads, attachments) cascade in Postgres and
   * need nothing. This method is only for the ones Prisma cannot
   * model: JSON arrays, and columns that point into `item` without a
   * constraint.
   */
  async detachPurgedItemReferences(deletedItemId: string): Promise<void> {
    // Both splices cover every org, so they run as system work: under
    // the row lock a purge in one org would miss another org's folders
    // and landing pages, and the folder scan would skip its index.
    await runAsSystem('purge-detach', async () => {
      await this.spliceFromFolders(deletedItemId);
      await this.spliceFromLandingFeatured(deletedItemId);
    });
  }

  /**
   * Drop a purged id from every org's landing-page featured list
   * (#238). Not org-scoped on purpose: the id is globally unique, the
   * caller does not always have the org handy, and a stale pin in a
   * neighbouring org would be just as wrong.
   *
   * array_remove rather than read-modify-write so concurrent branding
   * saves cannot lose an edit, and so an id repeated in the array is
   * fully removed in one statement.
   *
   * item_share.geoBoundaryId is NOT nulled here. A dangling boundary
   * closes its share in SharingService, while a null boundary means
   * "no clip", so nulling the column would widen the share to the
   * whole layer. Housekeeping reports those instead, so an admin can
   * repoint the share.
   */
  private async spliceFromLandingFeatured(deletedItemId: string): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE "organization"
      SET landing_featured_item_ids =
        array_remove(landing_featured_item_ids, ${deletedItemId}::uuid)
      WHERE landing_featured_item_ids @> ARRAY[${deletedItemId}::uuid]
    `;
  }

  /**
   * Remove a now-purged item id from every folder's childItemIds list.
   * Uses a JSONB filter to find candidate folders so we don't have to
   * load every folder in the org. See docs/folders.md.
   */
  private async spliceFromFolders(deletedItemId: string): Promise<void> {
    const candidates = await this.prisma.$queryRaw<
      Array<{ id: string; data_json: unknown }>
    >`
      SELECT id, data_json
      FROM "item"
      WHERE type = 'folder'::"ItemType"
        AND data_json @> jsonb_build_object('childItemIds', jsonb_build_array(${deletedItemId}::text))
    `;
    for (const row of candidates) {
      // Re-read under the row lock: the candidate scan is a plain read,
      // and a folder save between it and this write would be reverted.
      await withLockedItem(this.prisma, row.id, async (tx, locked) => {
        const data = locked?.data as
          | { version?: number; childItemIds?: unknown }
          | null
          | undefined;
        if (!data || !Array.isArray(data.childItemIds)) return;
        const next = (data.childItemIds as unknown[]).filter(
          (id) => id !== deletedItemId,
        );
        if (next.length === data.childItemIds.length) return;
        await tx.item.update({
          where: { id: row.id },
          data: { data: { ...data, childItemIds: next } as Prisma.InputJsonValue },
        });
      });
    }
  }

  /**
   * Return the GeoJSON FeatureCollection for a data_layer item.
   * Handles both v1 (inline JSON) and v2 (PostGIS table) storage transparently.
   *
   * Accepts an optional bbox filter for v2; v1 always returns all features.
   * Optional `boundaryClipId` (#34) names a geo_boundary item whose
   * polygon clips the result set; honored on both v1 (in-memory clip
   * via bbox prefilter; full polygon intersect skipped because v1 is
   * inline JSON without PostGIS) and v2 (ST_Intersects in SQL).
   */
  async getGeoJson(
    user: AuthUser,
    id: string,
    opts: {
      bbox?: [number, number, number, number];
      at?: string;
      boundaryClipId?: string;
      /** Row cap below the built-in 10000, for previews that show a
       *  few hundred rows and should not read the whole table. */
      limit?: number;
    } = {},
  ): Promise<{ type: 'FeatureCollection'; features: unknown[] }> {
    const rowCap = Math.min(
      LEGACY_GEOJSON_MAX_ROWS,
      Math.max(1, Math.floor(opts.limit ?? LEGACY_GEOJSON_MAX_ROWS)),
    );
    const item = await this.get(user, id);

    if (item.type === 'derived_layer') {
      // Resolve and authorize the source data layer here so the
      // derived-layers service stays one-directional (no SharingService
      // dependency). A source that's missing, trashed, or out of
      // reach for the caller produces an empty FeatureCollection
      // rather than throwing, so a momentary inconsistency degrades
      // gracefully on the map.
      const data = item.data as { source?: { itemId?: string } } | null;
      const sourceId = data?.source?.itemId;
      if (typeof sourceId !== 'string' || sourceId.length === 0) {
        return { type: 'FeatureCollection', features: [] };
      }
      const source = await this.prisma.item.findFirst({
        where: { id: sourceId },
        include: { shares: true },
      });
      if (
        !source ||
        source.deletedAt !== null ||
        !this.sharing.canRead(user, source, source.shares)
      ) {
        return { type: 'FeatureCollection', features: [] };
      }
      // SEC-otherSource-acl: refuse to materialize when a pipeline
      // otherSource is out of reach (same empty-FC degrade as source).
      const pipelineDeps = extractDependencies({
        type: 'derived_layer',
        data: item.data,
      });
      for (const depId of pipelineDeps.itemIds) {
        if (depId === sourceId) continue;
        const other = await this.prisma.item.findFirst({
          where: { id: depId },
          include: { shares: true },
        });
        if (
          !other ||
          other.deletedAt !== null ||
          !this.sharing.canRead(user, other, other.shares)
        ) {
          return { type: 'FeatureCollection', features: [] };
        }
      }
      // A derived layer has no way to carry a reader's own-rows or
      // geo limit through its pipeline, so a reader who is limited on
      // any input gets nothing rather than the whole input.
      if ((await this.derivedInputScopeLimit(user, item.data)) !== null) {
        return { type: 'FeatureCollection', features: [] };
      }
      const { boundaryClipId, ...derivedOpts } = opts;
      const derivedClip = await resolveClipBoundaryGeometry(
        { prisma: this.prisma, sharing: this.sharing },
        user,
        item,
        boundaryClipId,
      );
      return this.derivedLayers.getGeoJson(item, source, {
        ...derivedOpts,
        ...(derivedClip ? { boundaryGeometry: derivedClip } : {}),
      });
    }

    if (item.type !== 'data_layer') {
      return { type: 'FeatureCollection', features: [] };
    }

    const data = item.data as {
      storageType?: string;
      version?: number;
      data?: unknown;
      layers?: Array<{
        id: string;
        geometryType?: string | null;
      }>;
    } | null;

    // Resolve the boundary clip once up front so both v1 and v2
    // branches can use it. Same rule as the v3 feature routes: see
    // resolveClipBoundaryGeometry.
    const boundaryGeom = await resolveClipBoundaryGeometry(
      { prisma: this.prisma, sharing: this.sharing },
      user,
      item,
      opts.boundaryClipId,
    );

    // A v3 layer keeps its features in the observation table, not in
    // an fs_ table, so the table query below would throw (500). The
    // per-sublayer route /items/:id/layers/:key/geojson serves v3;
    // meta.ui advertises that one for v3 items.
    if (data?.version === 3) {
      return { type: 'FeatureCollection', features: [] };
    }
    // Older layers read per-item tables, which an install serving many
    // orgs does not use (see features/legacy-feature-tables.ts).
    if (isMultiTenant()) {
      throw new NotFoundException('Item not found');
    }

    if (data?.storageType === 'postgis') {
      // v2 + v3 share the column shape (gid, global_id, geom,
      // properties, valid_*, created_*, edited_*) so the SELECT
      // below works for either. They differ only in the table name:
      //
      //   v2: fs_<itemId>             (single table per item)
      //   v3: fs_<itemId>_<layerKey>  (one table per sublayer)
      //
      // The legacy /items/:id/geojson endpoint is item-level and
      // doesn't carry a sublayer key, so for v3 items we fall back
      // to the first spatial sublayer (#194). Saved maps that
      // predate the per-sublayer source URL (#189) still hit this
      // path and get a sensible default; authors who want a
      // specific sublayer can re-add the layer from the dialog
      // (which now stamps layerKey) or wait for a backfill pass.
      // v3 items with zero spatial sublayers (event-tracking-only
      // deployments) return an empty FC.
      let tbl: string;
      if (data.version === 3 && Array.isArray(data.layers)) {
        const firstSpatial = (
          data.layers as Array<{ id?: string; geometryType?: string | null }>
        ).find((l) => l.geometryType !== null && l.geometryType !== undefined);
        if (!firstSpatial?.id) {
          return { type: 'FeatureCollection', features: [] };
        }
        // Defense in depth: `firstSpatial.id` is client-set on
        // data.layers and is interpolated as a SQL identifier below,
        // so gate it (and the hex item id) to safe tokens rather than
        // trust the shape. Today the v3 fs_ table does not exist, so
        // this path already returns nothing, but a gate keeps a future
        // refactor from turning a latent injection live.
        if (
          !/^[0-9a-f]{32}$/.test(id.replace(/-/g, '')) ||
          !/^[A-Za-z0-9_]+$/.test(firstSpatial.id)
        ) {
          return { type: 'FeatureCollection', features: [] };
        }
        tbl = `fs_${id.replace(/-/g, '')}_${firstSpatial.id}`;
      } else {
        if (!/^[0-9a-f]{32}$/.test(id.replace(/-/g, ''))) {
          return { type: 'FeatureCollection', features: [] };
        }
        tbl = `fs_${id.replace(/-/g, '')}`;
      }
      const params: unknown[] = [];
      const conditions: string[] = [];

      if (opts.at) {
        const ts = new Date(opts.at);
        if (!isNaN(ts.getTime())) {
          params.push(ts.toISOString());
          const p = params.length;
          conditions.push(
            `valid_from <= $${p}::timestamptz AND (valid_to IS NULL OR valid_to > $${p}::timestamptz)`,
          );
        }
      } else {
        conditions.push('valid_to IS NULL');
      }

      if (opts.bbox) {
        const [minX, minY, maxX, maxY] = opts.bbox;
        params.push(minX, minY, maxX, maxY);
        const b = params.length;
        conditions.push(
          `geom IS NOT NULL AND ST_Intersects(geom, ST_MakeEnvelope($${b - 3}, $${b - 2}, $${b - 1}, $${b}, 4326))`,
        );
      }

      if (boundaryGeom) {
        // Layer-level boundary clip (#34). Same shape the v3 service
        // emits: ST_GeomFromGeoJSON over a JSON-encoded GeoJSON
        // geometry, with explicit SRID 4326 to match the column.
        params.push(JSON.stringify(boundaryGeom));
        const b = params.length;
        conditions.push(
          `geom IS NOT NULL AND ST_Intersects(geom, ST_SetSRID(ST_GeomFromGeoJSON($${b}::text), 4326))`,
        );
      }

      // #235: honour share geoLimit + rowScope on this legacy
      // item-level GeoJSON path. The v3 features controller already
      // applies both; without the same gates here a geo-limited or
      // own-rows share could still dump the whole layer via
      // GET /items/:id/geojson.
      // featureReadScope also reads the layer's own-rows policy, which
      // a bare featureScopeFor call left out.
      const scope = await this.featureReadScope(user, item);
      conditions.push(...legacyTableScopeConditions(scope, params));

      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

      // Editor-tracking columns are inlined as `_created_by`,
      // `_created_at`, `_edited_by`, `_edited_at` on each feature's
      // properties so popups, the attribute table, and any custom
      // template UI surface them without an extra round-trip. The
      // underscore prefix marks them as system metadata (the popup
      // 'all' renderer skips underscore-prefixed keys by default;
      // the dedicated metadata footer formats them properly). See
      // docs/folders.md and the editor-tracking task #39.
      type RawRow = {
        global_id: string;
        geom: string | null;
        properties: Record<string, unknown>;
        created_by: string | null;
        created_at: Date | string | null;
        edited_by: string | null;
        edited_at: Date | string | null;
      };
      params.push(rowCap);
      const limitParam = params.length;
      const rows = await this.prisma.$queryRawUnsafe<RawRow[]>(
        `SELECT global_id,
                ST_AsGeoJSON(geom) AS geom,
                properties,
                created_by,
                created_at,
                edited_by,
                edited_at
           FROM "${tbl}"
          ${where}
          ORDER BY gid
          LIMIT $${limitParam}`,
        ...params,
      );

      return {
        type: 'FeatureCollection',
        features: rows.map((r) => ({
          type: 'Feature',
          id: r.global_id,
          geometry: r.geom ? JSON.parse(r.geom) : null,
          properties: {
            ...r.properties,
            _created_by: r.created_by,
            _created_at:
              r.created_at instanceof Date
                ? r.created_at.toISOString()
                : r.created_at,
            _edited_by: r.edited_by,
            _edited_at:
              r.edited_at instanceof Date
                ? r.edited_at.toISOString()
                : r.edited_at,
          },
        })),
      };
    }

    // v1: inline GeoJSON in item.data.data
    const fc = data?.data;
    if (
      !fc ||
      typeof fc !== 'object' ||
      (fc as { type?: string }).type !== 'FeatureCollection'
    ) {
      return { type: 'FeatureCollection', features: [] };
    }
    // #235: same share gates as the PostGIS branch. v1 rows are
    // rare (pre-PostGIS uploads); filter in process rather than
    // inventing a SQL path over the JSON blob.
    const v1Scope = await this.featureReadScope(user, item);
    const v1RowScope = v1Scope.rowScope;
    const v1GeoLimit = v1Scope.geoLimit;
    // A closed limit (boundary missing or unreadable) admits nothing.
    // Handing it to ST_GeomFromGeoJSON raised an error instead.
    if (isClosedGeoLimit(v1GeoLimit)) {
      return { type: 'FeatureCollection', features: [] };
    }
    let features = (fc as { features: unknown[] }).features ?? [];
    if (v1RowScope === 'own') {
      features = features.filter((raw) => {
        const props = (raw as { properties?: Record<string, unknown> })
          .properties;
        return (
          props?.['_created_by'] === user.id || props?.['created_by'] === user.id
        );
      });
    }
    if (v1GeoLimit && features.length > 0) {
      const limitJson = JSON.stringify(v1GeoLimit);
      const kept: unknown[] = [];
      for (const raw of features) {
        const geom = (raw as { geometry?: unknown }).geometry;
        if (!geom || typeof geom !== 'object') continue;
        const rows = await this.prisma.$queryRawUnsafe<Array<{ ok: boolean }>>(
          `SELECT ST_Intersects(
             ST_SetSRID(ST_GeomFromGeoJSON($1::text), 4326),
             ST_SetSRID(ST_GeomFromGeoJSON($2::text), 4326)
           ) AS ok`,
          JSON.stringify(geom),
          limitJson,
        );
        if (rows[0]?.ok === true) kept.push(raw);
      }
      features = kept;
    }
    return { type: 'FeatureCollection', features: features.slice(0, rowCap) };
  }

  /**
   * Change the owner of an item. Gated to the current owner + org
   * admins. Optionally adds a `view` share for the previous owner so
   * they don't lose access entirely: handy for "I'm leaving the
   * team, please take this from me" and audit-friendly reassigns.
   */
  async reassignOwner(
    user: AuthUser,
    id: string,
    input: {
      newOwnerId: string;
      keepPreviousOwnerAccess?: 'view' | 'download' | 'edit' | 'admin' | null;
    },
  ) {
    const item = await this.prepareReassign(user, id, input.newOwnerId);
    if (input.newOwnerId === item.ownerId) {
      return item; // no-op: already owned by the target user
    }
    return this.applyReassign(user, item, input);
  }

  /**
   * Every check reassignOwner makes, with no write. Returns the item.
   * Split out so the bulk path can check every item before it moves
   * any of them.
   */
  private async prepareReassign(
    user: AuthUser,
    id: string,
    newOwnerId: string,
  ) {
    const input = { newOwnerId };
    const item = await this.get(user, id);
    if (!this.sharing.canAdmin(user, item)) {
      throw new ForbiddenException(
        'Only the current owner or an org admin can reassign ownership',
      );
    }
    // A layer in an open move must not change hands: the new owner would get a half-made copy.
    if (item.type === 'data_layer' && hasOpenMove(item.data)) {
      throw new ConflictException(
        'This layer is being moved to GratisGIS. Switch the move, or release it, before changing the owner.',
      );
    }
    if (input.newOwnerId === item.ownerId) {
      return item; // no-op: already owned by the target user
    }
    // Target user must exist AND be in the same org. Cross-org
    // reassignment is out of scope: that would leak content across
    // org boundaries.
    const newOwner = await this.prisma.user.findFirst({
      where: { id: input.newOwnerId },
      select: {
        id: true,
        orgId: true,
        username: true,
        fullName: true,
        orgRole: true,
        deletedAt: true,
        capabilityOverrides: { select: { capability: true, enabled: true } },
      },
    });
    if (!newOwner || newOwner.deletedAt !== null) {
      throw new BadRequestException('Unknown user');
    }
    // Owners can do anything to their own items, so the new owner must
    // be someone allowed to create items in the first place.
    if (
      !effectiveCapabilities(newOwner.orgRole, newOwner.capabilityOverrides).has(
        'can_publish_items',
      )
    ) {
      throw new BadRequestException(
        'The new owner must be a contributor or admin.',
      );
    }
    if (newOwner.orgId !== item.orgId) {
      throw new BadRequestException(
        'Cannot reassign an item to a user in a different organization',
      );
    }
    return item;
  }

  /** The write half of reassignOwner, after prepareReassign passed. */
  private async applyReassign(
    user: AuthUser,
    item: Awaited<ReturnType<ItemsService['get']>>,
    input: {
      newOwnerId: string;
      keepPreviousOwnerAccess?: 'view' | 'download' | 'edit' | 'admin' | null;
    },
  ) {
    const id = item.id;
    const prevOwnerId = item.ownerId;
    if (input.keepPreviousOwnerAccess) await endRepeatOnExposure(this.prisma, id);

    // Transaction: update ownership + optionally add a share for the
    // previous owner, in one round-trip. The share is skipped when
    // keepPreviousOwnerAccess is null / undefined or when the
    // previous owner is the caller's own account (they already
    // carry admin through org role if relevant).
    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.item.update({
        where: { id },
        data: {
          ownerId: input.newOwnerId,
          // A scheduled script runs with its owner's key. The new owner
          // did not write this code, so record who did; scheduled runs
          // stay paused until the new owner saves it.
          ...(item.type === 'data_collection'
            ? {
                data: collectorAccessOnReassign(
                  item.data,
                  prevOwnerId,
                ) as Prisma.InputJsonValue,
              }
            : {}),
          ...(item.type === 'data_layer'
            ? { data: rulesSetByOnReassign(item.data, prevOwnerId) as Prisma.InputJsonValue }
            : {}),
          ...(item.type === 'script'
            ? {
                data: provenanceOnReassign(
                  item.data,
                  prevOwnerId,
                ) as Prisma.InputJsonValue,
              }
            : {}),
        },
      });
      if (input.keepPreviousOwnerAccess) {
        await tx.itemShare.upsert({
          where: {
            itemId_principalType_principalId: {
              itemId: id,
              principalType: 'user',
              principalId: prevOwnerId,
            },
          },
          update: { permission: input.keepPreviousOwnerAccess },
          create: {
            itemId: id,
            principalType: 'user',
            principalId: prevOwnerId,
            permission: input.keepPreviousOwnerAccess,
          },
        });
      }
      return row;
    });
    await this.noteAudit(user, 'item.owner', id, 'succeeded', {
      previousOwnerId: prevOwnerId,
      ownerId: input.newOwnerId,
    });
    return updated;
  }

  /**
   * Count how many items a given user owns. Used by the admin-delete
   * flow to decide whether to force a reassignment step. Respects the
   * caller's org: the count only includes items in the caller's org
   * so admins don't see cross-org bleed.
   */
  async ownedItemCount(
    user: AuthUser,
    targetUserId: string,
  ): Promise<number> {
    return this.prisma.item.count({
      where: {
        ownerId: targetUserId,
        orgId: user.orgId,
        deletedAt: null,
      },
    });
  }

  /**
   * Bulk reassignment. Checks every item first (readable, caller may
   * reassign it, valid new owner) and only then moves them, one
   * transaction per item. A list with one bad id (trashed, not
   * yours) is refused before anything moves, so the "move their
   * stuff, then delete the user" flow never runs on a half-moved
   * set. Useful for that flow and for bulk-select in the items list.
   */
  async bulkReassignOwner(
    user: AuthUser,
    input: {
      itemIds: string[];
      newOwnerId: string;
      keepPreviousOwnerAccess?: 'view' | 'download' | 'edit' | 'admin' | null;
    },
  ): Promise<{ reassigned: number }> {
    const patch: {
      newOwnerId: string;
      keepPreviousOwnerAccess?: 'view' | 'download' | 'edit' | 'admin' | null;
    } = { newOwnerId: input.newOwnerId };
    if (input.keepPreviousOwnerAccess !== undefined) {
      patch.keepPreviousOwnerAccess = input.keepPreviousOwnerAccess;
    }
    const items = [];
    for (const id of input.itemIds) {
      items.push(await this.prepareReassign(user, id, input.newOwnerId));
    }
    let reassigned = 0;
    for (const item of items) {
      if (item.ownerId !== input.newOwnerId) {
        try {
          await this.applyReassign(user, item, patch);
        } catch (err) {
          // Only a write error can land here. Say how far it got so
          // a retry is not a guess.
          throw new ConflictException(
            `Reassigned ${reassigned} of ${items.length} items, then failed on ${item.id}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
      reassigned += 1;
    }
    return { reassigned };
  }

  /**
   * Refuse to share an item that is, or opens, a layer in an open move to GratisGIS (see move-share-guard).
   * A map, app or collection counts when it refers to such a layer, because opening it opens the layer.
   */
  async assertNoOpenMove(item: { type: string; data: unknown }): Promise<void> {
    if (item.type === 'data_layer') {
      if (hasOpenMove(item.data)) throw new ConflictException(MOVE_SHARE_MESSAGE);
      return;
    }
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const refs = referencedItemIds({ type: item.type as ItemType, data: item.data } as never).filter((r) => uuid.test(r));
    if (refs.length === 0) return;
    const layers = await this.prisma.item.findMany({
      where: { id: { in: refs }, type: 'data_layer', deletedAt: null },
      select: { data: true },
    });
    if (layers.some((l) => hasOpenMove(l.data))) throw new ConflictException(MOVE_SHARE_MESSAGE);
  }

  async share(user: AuthUser, id: string, input: ShareItemInput) {
    const item = await this.get(user, id);
    if (!this.sharing.canAdmin(user, item)) {
      throw new ForbiddenException('Only the owner or an org admin can change sharing');
    }
    assertCanShare(user);
    await this.assertNoOpenMove(item);
    if (
      input.permission === 'edit' &&
      !itemTypeTakesEditShare(item.type)
    ) {
      throw new BadRequestException(
        'Only data layers have an edit-data share. Share this item for viewing, or give Manage to let someone change it.',
      );
    }
    // The clip is handed to ST_GeomFromGeoJSON on every feature read by
    // this sharee, so a malformed one (no coordinates, open rings,
    // projected metres) would fail or match nothing on every read.
    // Refuse it here, where every share write passes.
    if (
      input.geoLimit !== undefined &&
      input.geoLimit !== null &&
      !isShareClipGeometry(input.geoLimit)
    ) {
      throw new BadRequestException(
        'geoLimit must be a Polygon, MultiPolygon or GeometryCollection of them in WGS84 longitude and latitude, with closed rings.',
      );
    }
    await this.assertPrincipalExists(input.principalType, input.principalId, item.orgId);
    await this.assertBoundaryBelongs(item.orgId, input.geoBoundaryId);
    // Build the update payload conditionally so an undefined field
    // doesn't overwrite a previously-set value. `null` is the explicit
    // "clear" signal and DOES pass through to Prisma.
    //
    // geoLimit and geoBoundaryId are mutually exclusive: setting one
    // to a non-null value clears the other on the same update so the
    // share never carries a stale partner column. Either field can be
    // explicitly cleared with `null` independently.
    // `permission` follows the same rule: omitted keeps the stored
    // tier (an expiry-only change must not downgrade an edit share);
    // a new share defaults to view below.
    const update: Record<string, unknown> = {};
    if (input.permission !== undefined) update.permission = input.permission;
    if (input.geoBoundaryId !== undefined) {
      update.geoBoundaryId = input.geoBoundaryId;
      if (input.geoBoundaryId !== null) update.geoLimit = null;
    }
    if (input.geoLimit !== undefined) {
      update.geoLimit = input.geoLimit;
      if (input.geoLimit !== null) update.geoBoundaryId = null;
    }
    if (input.rowScope !== undefined) {
      update.rowScope = input.rowScope;
    }
    if (input.expiresAt !== undefined) {
      // null clears, anything else (Date or ISO string) sets.
      // Prisma accepts either; coerce a string here so callers
      // sending JSON don't have to construct a Date.
      update.expiresAt =
        input.expiresAt === null ? null : new Date(input.expiresAt);
    }
    const create: Record<string, unknown> = {
      itemId: id,
      principalType: input.principalType,
      principalId: input.principalId,
      permission: input.permission ?? 'view',
    };
    if (input.geoLimit !== undefined && input.geoLimit !== null) {
      create.geoLimit = input.geoLimit;
    }
    if (
      input.geoBoundaryId !== undefined &&
      input.geoBoundaryId !== null
    ) {
      create.geoBoundaryId = input.geoBoundaryId;
    }
    if (input.rowScope !== undefined) {
      create.rowScope = input.rowScope;
    }
    if (input.expiresAt !== undefined && input.expiresAt !== null) {
      create.expiresAt = new Date(input.expiresAt);
    }
    // Track whether this is a NEW share (vs an updated existing
    // one) so we only notify on first creation. An author tweaking
    // a permission or expiry on an existing share shouldn't spam
    // the recipient with another email.
    // Shared for good as far as a repeat copy is concerned: undoing the share later does not undo this.
    await endRepeatOnExposure(this.prisma, id);
    const existing = await this.prisma.itemShare.findFirst({
      where: {
        itemId: id,
        principalType: input.principalType,
        principalId: input.principalId,
      },
      select: { itemId: true },
    });
    const result = await this.prisma.itemShare.upsert({
      where: {
        itemId_principalType_principalId: {
          itemId: id,
          principalType: input.principalType,
          principalId: input.principalId,
        },
      },
      update: update as Prisma.ItemShareUpdateInput,
      create: create as Prisma.ItemShareCreateInput,
    });

    // First-time share fires a share_created notification to the
    // affected user(s). For a user principal that's one row; for
    // a group it's every member. Resolved here rather than inside
    // NotificationsService so the fan-out is visible at the call
    // site -- helps when reasoning about why one share triggers N
    // emails. The author's own user id is filtered out below to
    // avoid the noise of "you shared something with yourself" when
    // an author shares with a group they're a member of.
    if (!existing) {
      const recipientIds = await this.resolveShareRecipientIds(
        input.principalType,
        input.principalId,
      );
      const sharer = await this.prisma.user.findFirst({
        where: { id: user.id },
        select: { fullName: true, username: true },
      });
      const sharerName =
        sharer?.fullName || sharer?.username || 'Someone';
      const payload = {
        itemId: item.id,
        itemTitle: item.title,
        itemType: item.type,
        permission: input.permission ?? 'view',
        sharedByName: sharerName,
        ...(input.expiresAt
          ? {
              expiresAt:
                typeof input.expiresAt === 'string'
                  ? input.expiresAt
                  : input.expiresAt.toISOString(),
            }
          : {}),
      };
      // Fire-and-forget: never block the share response on
      // notification enqueue. NotificationsService also catches
      // its own errors as a defence in depth.
      void this.notifications.notifyMany(
        recipientIds.filter((rid) => rid !== user.id),
        'share_created',
        payload,
      );
    }
    await this.noteAudit(user, 'item.share', id, 'succeeded', {
      principalType: input.principalType,
      principalId: input.principalId,
      permission: input.permission ?? 'view',
    });
    return result;
  }

  /**
   * Resolve the user ids that need to be notified for a share
   * targeting a given principal. User shares notify just that
   * user; group shares fan out to every member of the group.
   * Group memberships at notify-time -- a member added later
   * doesn't retroactively get a "you got shared on this" email,
   * which matches the user-visible model that sharing happens
   * once, not continuously.
   */
  private async resolveShareRecipientIds(
    principalType: PrincipalType,
    principalId: string,
  ): Promise<string[]> {
    if (principalType === 'user') return [principalId];
    const members = await this.prisma.groupMember.findMany({
      where: { groupId: principalId },
      select: { userId: true },
    });
    return members.map((m) => m.userId);
  }

  async unshare(user: AuthUser, id: string, input: ShareItemInput) {
    const item = await this.get(user, id);
    if (!this.sharing.canAdmin(user, item)) {
      throw new ForbiddenException('Only the owner or an org admin can change sharing');
    }
    await this.prisma.itemShare.delete({
      where: {
        itemId_principalType_principalId: {
          itemId: id,
          principalType: input.principalType,
          principalId: input.principalId,
        },
      },
    });
    await this.noteAudit(user, 'item.unshare', id, 'succeeded', {
      principalType: input.principalType,
      principalId: input.principalId,
    });
  }

  /**
   * A share target must be a live user or group in the item's own
   * organization. Shares are honoured regardless of org on the read
   * side, so a cross-org principal here would hand another tenant
   * access; group membership refuses cross-org members for the same
   * reason. A removed user is not a valid target either.
   */
  private async assertPrincipalExists(
    type: PrincipalType,
    id: string,
    orgId: string,
  ) {
    if (type === 'user') {
      const hit = await this.prisma.user.findFirst({
        where: { id, orgId, deletedAt: null },
        select: { id: true },
      });
      if (!hit) throw new BadRequestException('Unknown user principal');
    } else if (type === 'group') {
      // A trashed group should not be a valid share target; treat it as
      // unknown so clients can't create new references to something that
      // will disappear on purge.
      const hit = await this.prisma.group.findFirst({
        where: { id, orgId, deletedAt: null },
        select: { id: true },
      });
      if (!hit) throw new BadRequestException('Unknown group principal');
    }
  }

  // ---------------------------------------------------------------
  // Dependency tracking: "Used by" / "Depends on"
  // ---------------------------------------------------------------

  /**
   * Return the items that THIS item references (forward edges). For a
   * map, that's each layer's data_layer / arcgis_service.
   *
   * Results are scoped to items the caller can see: if the map
   * references something private that the caller isn't shared on, it
   * simply doesn't appear in the list (instead of 403'ing, which
   * would leak the existence of a hidden dependency).
   */
  /**
   * Resolve a folder's children into the visible item rows. Drops:
   *  - items the caller cannot see (per-item authz, including org /
   *    public scope and per-share grants),
   *  - items in the trash (deletedAt set),
   *  - dangling references to items that no longer exist.
   * Returns the surviving items in `childItemIds` order; the API
   * response is therefore identical in shape to a regular items list
   * (same `include` projection) so the client can reuse its existing
   * card / row components. See docs/folders.md.
   */
  /**
   * Resolve a smart folder's saved query to a list of items the
   * caller can see (#38). Translates the FolderSmartQuery shape
   * into the opts list() expects, then invokes list() so all the
   * authz/inheritance/visibility logic stays in one place. The
   * `lite` mode is left off so the wire shape matches a regular
   * static-folder response (full Item rows, not slim projections).
   *
   * `limit` is clamped server-side to 1000 so a smart folder set
   * to "everything" doesn't accidentally render a giant grid.
   */
  private async resolveSmartFolder(
    user: AuthUser,
    rawQuery: unknown,
  ): Promise<unknown> {
    const q = (rawQuery ?? {}) as {
      type?: unknown;
      q?: unknown;
      searchFields?: unknown;
      ownerId?: unknown;
      bbox?: unknown;
      bufferKm?: unknown;
      limit?: unknown;
    };
    const opts: {
      type?: ItemType | ItemType[];
      q?: string;
      searchFields?: Array<'title' | 'description' | 'tags'>;
      ownerId?: string;
      bbox?: [number, number, number, number];
      bufferKm?: number;
    } = {};
    // type accepts a single ItemType, an array, or a comma-separated
    // string. Each token validated against the runtime ITEM_TYPES set
    // -- a smart folder can never produce items with a bogus type.
    if (typeof q.type === 'string' && q.type.length > 0) {
      const tokens = q.type
        .split(',')
        .map((t) => t.trim())
        .filter((t) => t.length > 0);
      const valid = tokens.filter(
        (t): t is ItemType => SMART_FOLDER_TYPES.includes(t),
      );
      if (valid.length === 1) opts.type = valid[0]!;
      else if (valid.length > 1) opts.type = valid;
    } else if (Array.isArray(q.type)) {
      const valid = q.type.filter(
        (t): t is ItemType =>
          typeof t === 'string' && SMART_FOLDER_TYPES.includes(t),
      );
      if (valid.length === 1) opts.type = valid[0]!;
      else if (valid.length > 1) opts.type = valid;
    }
    if (typeof q.q === 'string' && q.q.length > 0) opts.q = q.q;
    if (Array.isArray(q.searchFields)) {
      const valid = q.searchFields.filter(
        (f): f is 'title' | 'description' | 'tags' =>
          f === 'title' || f === 'description' || f === 'tags',
      );
      if (valid.length > 0) opts.searchFields = valid;
    }
    if (typeof q.ownerId === 'string' && q.ownerId.length > 0) {
      opts.ownerId = q.ownerId;
    }
    if (
      Array.isArray(q.bbox) &&
      q.bbox.length === 4 &&
      q.bbox.every((n: unknown) => typeof n === 'number' && Number.isFinite(n))
    ) {
      opts.bbox = q.bbox as [number, number, number, number];
    }
    if (typeof q.bufferKm === 'number' && q.bufferKm >= 0) {
      opts.bufferKm = q.bufferKm;
    }
    const limit =
      typeof q.limit === 'number' && q.limit > 0
        ? Math.min(Math.floor(q.limit), 1000)
        : 1000;
    // Bounded and lite, like the HTTP list. Without them list()
    // loaded every visible row with its full data blob and only then
    // cut the result to the limit. The lite rows carry the same
    // per-layer hints (`_layers`) the items list does.
    const rows = await this.list(user, { ...opts, limit, lite: true });
    return Array.isArray(rows) ? rows.slice(0, limit) : rows;
  }

  async listFolderContents(user: AuthUser, id: string) {
    const folder = await this.get(user, id);
    if (folder.type !== 'folder') {
      throw new BadRequestException('Item is not a folder');
    }
    const data = folder.data as {
      childItemIds?: unknown;
      smartQuery?: unknown;
    } | null;

    // Smart-folder branch (#38). When the folder carries a
    // smartQuery, its contents are computed by running the items
    // list endpoint with that query's filters. Reuses every authz
    // path items.list already honors -- per-share access, owner /
    // admin / public bypass, folder-share inheritance -- so smart
    // folders never accidentally widen a caller's visible set.
    // childItemIds is preserved on the row but ignored for
    // membership while smartQuery is present.
    //
    // Empty smartQuery ({}) falls through to the regular folder
    // path. Older folder editors persist an empty smart-query
    // shell on save (#101 follow-up); without this guard, those
    // folders run a filter-less items.list and return every
    // item in the org -- which the user sees as "Project B is
    // showing all 13 items even though it only has 2 children".
    const sq = data?.smartQuery;
    if (
      sq &&
      typeof sq === 'object' &&
      Object.keys(sq as Record<string, unknown>).length > 0
    ) {
      return this.resolveSmartFolder(user, sq);
    }

    const ids = Array.isArray(data?.childItemIds)
      ? (data!.childItemIds as unknown[]).filter(
          (x): x is string => typeof x === 'string' && x.length > 0,
        )
      : [];
    if (ids.length === 0) return [];

    // Folder share = grant on the folder, not on its contents.
    // Per-item visibility (visibleWhere) ALWAYS applies to the
    // children query -- a private item inside a shared folder
    // stays private. This matches the principle of least surprise:
    // a teammate shared on a folder can navigate to it and see
    // which items they have access to inside, but private content
    // never silently becomes visible just because the container
    // was shared.
    //
    // Earlier slice (#44) had a callerHasFolderAccess bypass that
    // let folder shares cascade to every child. That confused
    // testing across users: an admin's private map showed up
    // under a folder shared with a contributor. Ripped out
    // 2026-04-26.
    const rows = await this.prisma.item.findMany({
      where: {
        AND: [
          this.sharing.visibleWhere(user),
          { id: { in: ids } },
          { deletedAt: null },
        ],
      },
      include: {
        shares: true,
        owner: {
          select: {
            id: true,
            username: true,
            fullName: true,
            avatarUrl: true,
          },
        },
      },
    });
    // Preserve the folder's authoritative ordering. Items the caller
    // cannot see / trashed / orphaned simply do not appear; we don't
    // expose a count hint either way (information leak).
    const order = new Map<string, number>();
    ids.forEach((rid, i) => order.set(rid, i));
    rows.sort(
      (a, b) =>
        (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
        (order.get(b.id) ?? Number.MAX_SAFE_INTEGER),
    );
    // Same redaction as list() and get(): a folder is just another way
    // to reach these rows and must not show more than either does.
    return (await fillPublicCredits(this.prisma, rows)).map((r) =>
      this.stripShareRoster(user, this.redactRow(user, r)),
    );
  }

  /**
   * Items THIS one references (forward edges).
   *
   * Two modes mirror listDependents:
   *   - direct (default): every id named in the item's data.* refs.
   *   - transitive: plus every item those reach in turn (a
   *     data_collection -> map -> data_layers -> pick_lists chain).
   *
   * Implementation: BFS forward from the seed item. Each hop calls
   * extractDependencies on the just-fetched row, adds newly-discovered
   * itemIds to the frontier, and resolves any URL refs by scanning
   * arcgis_service rows in the org once and matching normalised urls.
   * Cycle-guarded by `seen`. The seed item itself is never included
   * in the result.
   */
  async listDependencies(
    user: AuthUser,
    id: string,
    opts: { transitive?: boolean } = {},
  ) {
    const item = await this.get(user, id);

    const visible = this.sharing.visibleWhere(user);

    // Pull every arcgis_service in the org once so URL refs at any
    // BFS depth can resolve to item ids via the same matcher we use
    // for the direct-only path. Cheap on a typical org (single-digit
    // arcgis_service rows); cached for the duration of this call.
    let arcgisIndex: Array<{ id: string; normalized: string }> | null = null;
    const resolveUrls = async (urls: string[]): Promise<string[]> => {
      if (urls.length === 0) return [];
      if (arcgisIndex === null) {
        const candidates = await this.prisma.item.findMany({
          where: {
            orgId: user.orgId,
            type: 'arcgis_service',
            deletedAt: null,
          },
          select: { id: true, data: true },
        });
        arcgisIndex = candidates
          .map((c) => {
            const rowUrl = (c.data as { url?: unknown } | null)?.url;
            return typeof rowUrl === 'string'
              ? { id: c.id, normalized: normalizeArcgisUrl(rowUrl) }
              : null;
          })
          .filter((x): x is { id: string; normalized: string } => x !== null);
      }
      const wanted = new Set(urls.map((u) => normalizeArcgisUrl(u)));
      const out: string[] = [];
      for (const a of arcgisIndex) {
        if (wanted.has(a.normalized)) out.push(a.id);
      }
      return out;
    };

    // Seed: extract from the item we already have in memory.
    const seedDeps = extractDependencies(item);
    const seedUrlIds = await resolveUrls(seedDeps.urls);
    const collected = new Set<string>();
    const frontier: string[] = [];
    const enqueue = (newIds: string[]) => {
      for (const nid of newIds) {
        if (nid === id) continue; // never include the seed in its own result
        if (collected.has(nid)) continue;
        collected.add(nid);
        frontier.push(nid);
      }
    };
    enqueue([...seedDeps.itemIds, ...seedUrlIds]);

    // BFS only fires when the caller asked for transitive. Direct
    // mode stops with the seed's first-hop set, matching the
    // historical behaviour of this endpoint.
    if (opts.transitive && frontier.length > 0) {
      // We need each frontier row's `data` to call extractDependencies
      // again. Pull them in batches by id; ignore rows the caller can't
      // see (visibility predicate is applied to the final result, but
      // here we still want to traverse every edge so a private chain
      // doesn't silently truncate the indirect set just because one
      // intermediate node isn't shared with the caller -- the visibility
      // gate at render time decides what they see).
      while (frontier.length > 0) {
        const batch = frontier.splice(0, frontier.length);
        const rows = await this.prisma.item.findMany({
          where: { id: { in: batch }, deletedAt: null },
          select: {
            id: true,
            type: true,
            data: true,
            // #80: tier-level geo-boundary refs are real edges. Pull
            // them so a public-tier-clipped data_layer surfaces its
            // boundary in dependency walks (cascade prompts, used-by).
            publicGeoBoundaryId: true,
            orgGeoBoundaryId: true,
          },
        });
        for (const r of rows) {
          const deps = extractDependencies(r);
          const urlIds = await resolveUrls(deps.urls);
          enqueue([...deps.itemIds, ...urlIds]);
        }
      }
    }

    if (collected.size === 0) return [];

    return this.prisma.item.findMany({
      where: {
        id: { in: Array.from(collected) },
        deletedAt: null,
        ...visible,
      },
      select: {
        id: true,
        type: true,
        title: true,
        thumbnailUrl: true,
        description: true,
        updatedAt: true,
        access: true,
      },
      orderBy: { title: 'asc' },
    });
  }

  /**
   * Cascade-revert candidates (#334). Inverse of the
   * cascade-on-public flow (#310): when the caller is about to flip
   * an item OUT of access='public', return the transitive
   * dependencies that:
   *
   *   - are currently access='public', and
   *   - are NOT also depended on by ANY OTHER access='public' item in
   *     the same org (other than the parent being changed).
   *
   * Those are the items the user can safely downgrade with the
   * parent: they're only public because of this parent, so taking
   * the parent private leaves no public consumer. A dep that's also
   * referenced by another public item is omitted -- downgrading it
   * would break the other public consumer's anonymous render.
   *
   * Caller is responsible for actually applying the downgrade
   * (sequential PATCHes to /items/:id with { access }) AFTER the
   * user confirms; this endpoint only computes the candidate list.
   * The downgrade target tier defaults to 'org' on the client; the
   * user can override per item if they want strict private.
   *
   * Performance: O(P * D) where P is public items in the org and D
   * is the average transitive-dep count per public item. For most
   * orgs (P < 50, D < 20) this is comfortable. If catalogs grow
   * larger, swap for a maintained item_dependency table.
   */
  async listCascadeRevertCandidates(user: AuthUser, id: string) {
    // Same visibility gate as listDependencies. The caller has to be
    // able to see the item itself before walking its graph.
    await this.get(user, id);

    // 1. Pull this item's transitive deps that are currently public.
    const myDeps = await this.listDependencies(user, id, {
      transitive: true,
    });
    const publicDeps = myDeps.filter((d) => d.access === 'public');
    if (publicDeps.length === 0) return [];

    // 2. Find every OTHER public item in the org. We need their full
    //    `data` so we can walk their transitive deps and compute the
    //    "still needed by some other public" set.
    const otherPublics = await this.prisma.item.findMany({
      where: {
        orgId: user.orgId,
        access: 'public',
        deletedAt: null,
        id: { not: id },
      },
      select: {
        id: true,
        type: true,
        data: true,
        publicGeoBoundaryId: true,
        orgGeoBoundaryId: true,
      },
    });

    // 3. Walk every other public item's transitive deps, union the
    //    reached ids into stillNeeded. publicDeps that AREN'T in
    //    stillNeeded are safe to revert.
    const stillNeeded = new Set<string>();
    for (const op of otherPublics) {
      // Direct hop: the ids the item explicitly names.
      const seed = extractDependencies(op);
      const collected = new Set<string>(seed.itemIds);
      const frontier: string[] = [...seed.itemIds];
      // BFS for transitive coverage. Same shape as listDependencies's
      // BFS but inlined here so we don't double-pay the per-call
      // arcgis URL index build for each public item; URL refs aren't
      // load-bearing for the cascade-revert decision (a URL ref
      // points at an arcgis_service item, which IS in the dep set).
      while (frontier.length > 0) {
        const batch = frontier.splice(0, frontier.length);
        const rows = await this.prisma.item.findMany({
          where: { id: { in: batch }, deletedAt: null },
          select: {
            id: true,
            type: true,
            data: true,
            publicGeoBoundaryId: true,
            orgGeoBoundaryId: true,
          },
        });
        for (const r of rows) {
          const deps = extractDependencies(r);
          for (const nid of deps.itemIds) {
            if (!collected.has(nid)) {
              collected.add(nid);
              frontier.push(nid);
            }
          }
        }
      }
      for (const dep of collected) stillNeeded.add(dep);
    }

    return publicDeps.filter((d) => !stillNeeded.has(d.id));
  }

  /**
   * Link rules on other layers that read this layer as their source
   * follow a field rename (keyField, labelField, copy sources).
   */
  async renameFieldInRuleSources(
    user: AuthUser,
    args: { sourceTitle: string; from: string; to: string },
  ): Promise<number> {
    const rows = await this.prisma.item.findMany({
      where: { orgId: user.orgId, deletedAt: null, type: 'data_layer' },
      select: { id: true, data: true, updatedAt: true },
    });
    let n = 0;
    for (const row of rows) {
      const out = withSourceFieldRenamed(row.data, args.sourceTitle, args.from, args.to);
      if (!out.changed) continue;
      await this.update(user, row.id, {
        data: out.data as Prisma.InputJsonValue,
        expectedUpdatedAt: row.updatedAt.toISOString(),
      }).then(() => { n += 1; }, () => undefined);
    }
    return n;
  }

  /**
   * Carry a layer field rename into the items that name the field: maps,
   * forms, editors, apps and geocoders. Each is saved through the ordinary
   * update, so it needs edit access, keeps an undo snapshot, and goes
   * through the same checks as any save, and it is saved only if nobody
   * changed it since it was read. Only items the caller can see are
   * listed; the ones they cannot see are counted. What cannot be saved is
   * returned in `skipped` with the reason; items of a kind this does not
   * follow (derived layers, report and print templates, tools, scripts)
   * that still seem to use the old name come back in `review`.
   *
   * Safe to run twice: once the names have moved, nothing matches.
   */
  async renameFieldInReferences(
    user: AuthUser,
    args: { itemId: string; layerId: string; from: string; to: string; onlyLayer: boolean },
  ): Promise<{
    updated: Array<{ id: string; title: string; type: string; changes: string[] }>;
    skipped: Array<{ id: string; title: string; type: string; reason: string }>;
    review: Array<{ id: string; title: string; type: string }>;
    hidden: number;
  }> {
    const select = { id: true, type: true, title: true, data: true, updatedAt: true } as const;
    const rows = await this.prisma.item.findMany({
      where: {
        orgId: user.orgId,
        deletedAt: null,
        type: { in: [...FIELD_REFERENCE_ITEM_TYPES] },
        NOT: { id: args.itemId },
      },
      select,
    });
    const updated: Array<{ id: string; title: string; type: string; changes: string[] }> = [];
    const skipped: Array<{ id: string; title: string; type: string; reason: string }> = [];
    const review: Array<{ id: string; title: string; type: string }> = [];
    const hiddenIds = new Set<string>();
    const handled = new Set<string>();
    // A derived layer that passes the field through has it under the new
    // name too, so what reads the derived layer is carried the same way.
    const queue: Array<{ itemId: string; layerId: string; onlyLayer: boolean; from: string; to: string }> = [
      { itemId: args.itemId, layerId: args.layerId, onlyLayer: args.onlyLayer, from: args.from, to: args.to },
    ];
    const skippedIds = new Set<string>();
    for (let q = 0; q < queue.length && q < 20; q += 1) {
      const target = queue[q]!;
      const wanted = target.itemId.toLowerCase();
      const referencing = rows.filter(
        (r) => r.id !== target.itemId && referencedItemIds(r).includes(wanted),
      );
      // Titles of items the caller cannot see stay out of the answer.
      const visibleIds = new Set(
        referencing.length === 0
          ? []
          : (
              await this.prisma.item.findMany({
                where: { id: { in: referencing.map((r) => r.id) }, ...this.sharing.visibleWhere(user) },
                select: { id: true },
              })
            ).map((r) => r.id),
      );
      for (const first of referencing) {
        if (!visibleIds.has(first.id)) {
          hiddenIds.add(first.id);
          continue;
        }
        // One item can read two renamed layers (a map of a layer and of its
        // derived layer); each pass rewrites what is left in the latest copy.
        const brief = { id: first.id, title: first.title, type: String(first.type) };
        if (!REWRITTEN_TYPES.has(String(first.type))) {
          if (!handled.has(first.id) && mentionsOldName(first.data, args.from)) review.push(brief);
          handled.add(first.id);
          continue;
        }
        let row = first;
        const prior = updated.find((u) => u.id === first.id);
        if (prior) {
          const fresh = await this.prisma.item.findFirst({ where: { id: first.id, deletedAt: null }, select });
          if (fresh) row = fresh;
        }
        let done = false;
        for (let attempt = 0; attempt < 2 && !done; attempt += 1) {
          const out = rewriteFieldReferences({ type: String(row.type), data: row.data }, target);
          // Whatever reads this derived layer sees the column under its new name.
          if (attempt === 0) {
            for (const c of out.carryOn ?? []) {
              if (!queue.some((x) => x.itemId === row.id && x.from === c.from)) {
                queue.push({ itemId: row.id, layerId: '', onlyLayer: true, from: c.from, to: c.to });
              }
            }
          }
          // A derived layer keeps its output columns in its saved data, which only
          // a save recomputes, and a layer chained on it validates against that.
          // So one that carries the field on is saved even when its steps do not
          // name it.
          const refresh = !out.changed && (out.carryOn?.length ?? 0) > 0;
          if (!out.changed && !refresh) break;
          try {
            await this.update(
              user,
              row.id,
              { data: out.data as Prisma.InputJsonValue, expectedUpdatedAt: row.updatedAt.toISOString() },
              { snapshotNote: `before field "${args.from}" was renamed to "${args.to}"` },
            );
            const notes = out.changed ? out.changes : ['output refreshed'];
            if (prior) prior.changes.push(...notes);
            else updated.push({ ...brief, changes: notes });
            done = true;
          } catch (err) {
            if (err instanceof ConflictException && attempt === 0) {
              // Saved by someone else since it was read: read it again once.
              const fresh = await this.prisma.item.findFirst({ where: { id: row.id, deletedAt: null }, select });
              if (fresh) {
                row = fresh;
                continue;
              }
            }
            if (!skippedIds.has(row.id)) skipped.push({
              ...brief,
              reason:
                err instanceof ForbiddenException
                  ? refresh
                    ? 'Its output still lists the old name; its owner should open and save it.'
                    : 'You cannot edit it.'
                  : err instanceof ConflictException
                    ? 'It changed while the field was being renamed.'
                    : err instanceof Error
                      ? err.message
                      : 'It could not be saved.',
            });
            skippedIds.add(row.id);
            done = true;
          }
        }
      }
    }
    const hidden = hiddenIds.size;
    return { updated, skipped, review, hidden };
  }

  /**
   * Return the items that reference THIS one (reverse edges).
   *
   * Two modes:
   *   - direct (default): every item whose data.* names this item id.
   *   - transitive: plus every item that indirectly references it
   *     through another dependent. E.g. a layer used by a map,
   *     which is in turn used by a dashboard.
   *
   * Implementation: scan every referencer-type item in the org (small
   * set: today just map), build a reverse index, then either
   * return the direct hits or BFS outward for the transitive mode.
   *
   * For O(100k) items per org this is fine; if catalogs get bigger,
   * swap for an `item_dependency` table maintained by the same
   * extractor on item write.
   */
  /** The data collections that use this map (see collection-use.ts). */
  async collectionsUsingMap(user: AuthUser, mapId: string) {
    // Only someone who can edit the map asks: the count is for the editor's warning.
    await this.assertCanEdit(user, mapId);
    const map = await this.get(user, mapId);
    if (map.type !== 'map') return { count: 0, collections: [] };
    return collectionsUsingMap(this.prisma, this.sharing.visibleWhere(user), user.orgId, mapId);
  }

  async listDependents(
    user: AuthUser,
    id: string,
    opts: { transitive?: boolean } = {},
  ) {
    // Caller must be able to see the item itself before asking who
    // depends on it. We keep the returned row so downstream logic can
    // decide how to match: by uuid for most items, by normalized URL
    // when the target is an arcgis_service (whose web-map layer refs
    // are URL-based, not id-based).
    const target = await this.get(user, id);
    const targetUrl =
      target.type === 'arcgis_service'
        ? ((target.data as { url?: unknown } | null)?.url as string | undefined)
        : undefined;
    const normalizedTargetUrl = targetUrl
      ? normalizeArcgisUrl(targetUrl)
      : null;

    // Pull every referencer-type item in the org: we need their data
    // to extract refs. We'll filter for visibility when shaping the
    // response.
    const referencers = await this.prisma.item.findMany({
      where: {
        orgId: user.orgId,
        type: { in: REFERENCER_TYPES },
        deletedAt: null,
      },
      select: {
        id: true,
        type: true,
        title: true,
        thumbnailUrl: true,
        description: true,
        updatedAt: true,
        access: true,
        data: true,
        ownerId: true,
        // #80: tier-level boundary refs participate in the reverse
        // index, so a geo_boundary's "Used by" panel surfaces every
        // item that's clipped to it (not just data_layers/maps that
        // mention it via data_json).
        publicGeoBoundaryId: true,
        orgGeoBoundaryId: true,
      },
    });

    // Reverse index: target key -> referrer ids. Target keys are
    // either item UUIDs ("id:<uuid>") or normalized arcgis URLs
    // ("url:<normalized>"). Keeps both kinds of reference in one
    // map so BFS stays simple.
    const reverse = new Map<string, string[]>();
    for (const r of referencers) {
      const deps = extractDependencies(r);
      for (const d of deps.itemIds) {
        const key = `id:${d}`;
        const arr = reverse.get(key) ?? [];
        arr.push(r.id);
        reverse.set(key, arr);
      }
      for (const u of deps.urls) {
        const key = `url:${u}`;
        const arr = reverse.get(key) ?? [];
        arr.push(r.id);
        reverse.set(key, arr);
      }
    }

    // BFS from the target key outward. For arcgis_service we seed with
    // both the url-key AND the id-key (some other item type might one
    // day reference an arcgis_service by id); for everything else just
    // the id-key. Cycle-guarded by `seen`.
    const seen = new Set<string>();
    const seedKeys = normalizedTargetUrl
      ? [`id:${id}`, `url:${normalizedTargetUrl}`]
      : [`id:${id}`];
    const frontier: string[] = [...seedKeys];
    const hits = new Set<string>();
    while (frontier.length > 0) {
      const next = frontier.shift()!;
      const ancestors = reverse.get(next) ?? [];
      for (const a of ancestors) {
        if (seen.has(a)) continue;
        seen.add(a);
        hits.add(a);
        if (opts.transitive) frontier.push(`id:${a}`);
      }
    }

    if (hits.size === 0) return [];

    // Re-query with the visibility predicate so per-row access
    // (public / org / explicit share / ownership) is enforced by the
    // same logic the rest of the app uses instead of a hand-rolled
    // duplicate. This is the only non-trivial SQL we do here; it runs
    // once against a bounded id set.
    const visible = this.sharing.visibleWhere(user);
    return this.prisma.item.findMany({
      where: {
        id: { in: Array.from(hits) },
        deletedAt: null,
        ...visible,
      },
      select: {
        id: true,
        type: true,
        title: true,
        thumbnailUrl: true,
        description: true,
        updatedAt: true,
        access: true,
      },
      orderBy: { title: 'asc' },
    });
  }
}

/**
 * Compare prev vs next v3 layer arrays and return the keys whose
 * change would break offline copies (#230 Phase A). Currently
 * narrow:
 *
 *   - dropped: a layer id that existed in prev but not in next.
 *     Field offline copies still reference the underlying table
 *     by id; the next sync 400s with "table not found" the same
 *     way Esri's "DBMS table not found" surfaces.
 *   - geometryChanged: a layer id whose geometryType differs
 *     between prev and next. Cached features in the offline DB
 *     have the old geometry shape; the next sync rejects them.
 *
 * Field renames / drops within a layer are deliberately out of
 * scope for v1 -- they're recoverable via the offline-recovery
 * flow without surfacing as a hard sync failure. Add them here
 * if we see real breakage in the wild.
 */
function computeSchemaBreaks(
  prev: DataLayerLayerShape[],
  next: DataLayerLayerShape[],
): { dropped: string[]; geometryChanged: string[] } {
  const nextById = new Map(next.map((l) => [l.id, l] as const));
  const dropped: string[] = [];
  const geometryChanged: string[] = [];
  for (const p of prev) {
    const n = nextById.get(p.id);
    if (!n) {
      dropped.push(p.id);
      continue;
    }
    if (p.geometryType !== n.geometryType) {
      geometryChanged.push(p.id);
    }
  }
  return { dropped, geometryChanged };
}

/**
 * Copy each layer's stored syncVersion onto the incoming data, under a
 * row lock. The sync cursor only moves through commitLayerSync, never
 * through an item PATCH.
 */
export async function carryLayerSyncVersions(
  tx: Prisma.TransactionClient,
  id: string,
  next: Prisma.InputJsonValue,
): Promise<Prisma.InputJsonValue> {
  const locked = await lockItemRow(tx, id);
  return carryLayerSyncVersionsFrom(locked?.data, next);
}

/** Sharing an item, or widening its access, needs can_share_items. */
function assertCanShare(user: AuthUser): void {
  if (!hasCapability(user, 'can_share_items')) {
    throw new ForbiddenException('You do not have permission to share items.');
  }
}

/** Input items read while walking derived recipes, by id. */
type DerivedNodeCache = Map<string, (Item & { shares: ItemShare[] }) | null>;

export { mapLayerBackingItemId, mapLayerBackingItemIds } from './item-references.js';

/** tile_layer data keys only the server writes. */
const TILE_WORKER_KEYS = [
  'processingState',
  'tilingProgress',
  'tilingError',
  'tilingStartedAt',
  'tilingHeartbeatAt',
  'tilingCompletedAt',
  'tilingAttempts',
  'maxZoom',
  'minZoom',
] as const;

/**
 * `next` with every worker-owned key put back to its value in `prev`
 * (or removed when `prev` has none). A client cannot write them.
 */
export function keepTileWorkerFields(prev: unknown, next: unknown): unknown {
  if (!next || typeof next !== 'object' || Array.isArray(next)) return next;
  const before =
    prev && typeof prev === 'object' && !Array.isArray(prev)
      ? (prev as Record<string, unknown>)
      : {};
  const out = { ...(next as Record<string, unknown>) };
  for (const k of TILE_WORKER_KEYS) {
    if (k in before) out[k] = before[k];
    else delete out[k];
  }
  return out;
}

/** A report template's data, checked, or a 400. */
export function reportTemplateDataOrThrow(data: unknown) {
  const r = normalizeReportTemplate(data);
  if ('error' in r) throw new BadRequestException(r.error);
  return r.data;
}
