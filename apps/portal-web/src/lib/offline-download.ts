// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Download manager for caching a data_collection deployment for
 * offline use. Walks every editable layer, fetches its features
 * scoped to the deployment's bbox (when configured), persists to
 * IndexedDB along with form schemas and pick lists, and writes a
 * deployment manifest record so subsequent visits can detect the
 * cached state.
 *
 * Tile caching is intentionally NOT in this module yet; see
 * docs/field-offline-recovery.md for the staged plan. The map will
 * render with empty basemap tiles when offline at the cost of
 * pretty pictures, but feature data + forms + pick-lists work.
 *
 * The progress callback fires after each meaningful step so the UI
 * can render a live status without polling.
 */

import {
  deltaChangeProperties,
  nextDeltaStep,
  type FeatureField,
  type OfflineMessage,
  type PickListData,
} from '@gratis-gis/shared-types';
import type { FormSchema } from '@gratis-gis/form-schema';
import {
  type CachedDeployment,
  type CachedFeature,
  type CachedLayerSchema,
  deleteFeatures,
  deploymentSlug,
  getDeployment,
  hashLayerSchema,
  putDeployment,
  putFeatures,
  deleteLayerFeaturesBefore,
  putForm,
  putPickList,
} from './offline-store';
import { ruleTimeZoneFor } from './device-rule-sources';
import { geometryBbox } from './geo-bbox';
import {
  estimateTileCount,
  warmTiles,
  WARMER_MAX_TILES,
} from './offline-tile-warmer';
import {
  downloadOfflineBasemap,
  storedBasemapSize,
} from './offline-basemap';

/** One editable layer the manager should fetch features for. Same
 *  shape as field-runtime's EditableLayer minus the things this
 *  module doesn't need at download time. */
export interface DownloadLayer {
  dataLayerId: string;
  layerKey: string;
  layerLabel: string;
  fields: FeatureField[];
  /** Optional form binding; when set, the bound form is fetched
   *  alongside layer features. */
  boundFormItemId?: string;
}

export interface DownloadProgress {
  /** Phase the manager is currently executing. */
  phase:
    | 'estimating'
    | 'fetching-features'
    | 'fetching-forms'
    | 'fetching-picklists'
    | 'caching-tiles'
    | 'persisting'
    | 'done'
    | 'failed';
  /**
   * Status line, as a code plus params rather than a sentence.
   *
   * The download modal renders it live, but the same vocabulary is what
   * `partial.reasons` persists into the deployment manifest, and that
   * outlives the download by weeks. One representation for both, turned
   * into words by `lib/offline-message.ts` at the render site.
   */
  message: OfflineMessage;
  /** Estimated total bytes that will be cached. Updated through the
   *  estimating phase; final value lands in the deployment manifest. */
  estimatedSize: number;
  /** Total number of editable layers in this deployment. Surfaced
   *  in the final summary so an empty deployment (zero features,
   *  zero forms, zero picklists) doesn't render as "nothing
   *  happened"; the user sees "Cached N layers offline; sync
   *  stays current as you add features." instead. */
  layerCount: number;
  /** Counts updated as the run progresses. */
  featuresFetched: number;
  formsFetched: number;
  pickListsFetched: number;
  /** Slice 10: tiles fetched and total tiles to fetch in this run.
   *  When the deployment doesn't carry tile templates, both stay at
   *  0 and the UI hides the tile progress row. */
  tilesFetched: number;
  tilesTotal: number;
  /**
   * Tile sources skipped because the provider forbids pre-fetching,
   * with a reason per source. Distinct from `error`: the download
   * succeeded, the basemap just is not coming with it.
   */
  blockedTileSources?: Array<{
    template: string;
    host: string;
    reason: string;
  }>;
  /** Set on 'failed'. */
  error?: string;
}

export interface DownloadInput {
  dataCollectionId: string;
  title: string;
  mapId: string;
  bbox?: [number, number, number, number];
  layers: DownloadLayer[];
  /** Pick-list item ids referenced by any layer field with a
   *  coded-value-ref domain. Server-side already resolved these for
   *  the live runtime; the download manager pre-fetches the same
   *  set so offline forms render with populated choices. */
  pickListIds: string[];
  /** For pick lists that layer rules read: the rule keys each serves, by item id. Kept with the cached list. */
  pickListRuleKeys?: Record<string, string[]>;
  /** Slice 10: basemap (and optional reference-layer) tile URL
   *  templates with {z}/{x}/{y} placeholders. The download manager
   *  pre-fetches every tile inside the deployment's bbox at the
   *  configured zoom range so the field map renders offline.
   *  Omitted when the deployment has no tiled basemap (vector-style
   *  basemaps, MVT-only, or admin hasn't configured a basemap on
   *  the map yet); the runtime degrades to blank tiles offline,
   *  same as today. */
  tileUrlTemplates?: string[];
  /** Inclusive zoom range to warm. Defaults to [12, 17] (urban /
   *  mid-detail field work) when caller omits it. */
  tileZoomRange?: [number, number];
  /**
   * #71: basemap packages the portal has already built for this
   * deployment, one per prepared area. When present they replace
   * tile warming outright: a few single-file downloads of megabytes
   * each instead of enumerating a million tiles, and it is the only
   * path that produces a map which draws with no signal at all.
   * Every ready area downloads, so a deployment split into crew
   * areas works from either end.
   *
   * The warmer stays as the fallback for deployments whose author
   * has not prepared an area.
   */
  preparedPackages?: Array<{ areaId: string; packageId: string }>;
}

/** Best-effort byte estimate per cached feature. Used by the
 *  estimating phase before we know the real count. Tuned from
 *  observation: a typical PostGIS feature with ~10 attributes
 *  serialised through ST_AsGeoJSON lands ~600 bytes. */
const ESTIMATED_BYTES_PER_FEATURE = 800;
/** Features assumed per layer before any are fetched. A guess, and
 *  labelled as one wherever it surfaces. */
const ASSUMED_FEATURES_PER_LAYER = 50;
/** Headroom for form schemas and pick lists, which are small and
 *  bounded. */
const FORMS_AND_PICKLISTS_HEADROOM_BYTES = 5 * 1024 * 1024;
/** Matches ESTIMATED_BYTES_PER_TILE_MISSING_HEADER in the warmer, so
 *  the pre-flight estimate and the bytes the warmer reports are the
 *  same arithmetic. */
const ESTIMATED_BYTES_PER_TILE = 25_000;
/** A prepared basemap package, before we have asked the server how
 *  big it is. Randolph County measured 10.2 MB; 25 covers a larger
 *  area without pretending to precision we do not have. */
const ASSUMED_PREPARED_PACKAGE_BYTES = 25 * 1024 * 1024;
/**
 * Zoom range this module warms when the caller does not specify one.
 *
 * Note this is NOT the warmer's own default, which is [12, 19]. The
 * warmer's upper bound was raised to 19 for parcel-edge work (#272)
 * but this module has always passed [12, 17] explicitly, so that
 * change never reached a field download. Left as it was rather than
 * quietly multiplying every deployment's tile count by about 16;
 * worth a decision, not a drive-by. Named here so the estimate and
 * the warm call cannot disagree about it, which they previously did.
 */
const DEFAULT_WARM_ZOOM: [number, number] = [12, 17];

/**
 * Page size for `GET .../delta`. Server max is 10_000. A truncated
 * page names its last row in `nextSince` / `nextAfter`, and the next
 * request resumes there, so a write batch larger than a page (one
 * syncVersion) still arrives whole. docs/sync-protocol.md.
 */
const DELTA_PAGE_LIMIT = 10_000;

/**
 * Page size for the keyset-paged full GeoJSON pull. Paged reads work
 * whether or not the server sets GRATIS_FEATURE_QUERY_PAGE=required,
 * and keep each response bounded.
 */
const FULL_PAGE_LIMIT = 5_000;

/** One observation row from `GET .../delta` (R1-layer-delta-sync). */
export interface LayerDeltaChange {
  observationId: string;
  /** Stable feature id; matches `_global_id` / IndexedDB `globalId`. */
  entity: string;
  kind: 'create' | 'update' | 'delete' | 'derive' | 'observe';
  syncVersion: number;
  txTime?: string;
  authorSub?: string;
  /** Author and time of the entity's create observation. */
  createdBy?: string | null;
  createdAt?: string | null;
  geometry: GeoJSON.Geometry | null;
  properties: Record<string, unknown> | null;
}

export interface LayerDeltaResponse {
  syncVersion: number;
  since: number;
  changes: LayerDeltaChange[];
  truncated: boolean;
  /** Present when truncated: send back as `since` and `after`. */
  nextSince?: number;
  nextAfter?: string;
  /** Asked for with `?access=fingerprint`: changes when what the person may read of this layer changes. */
  accessFingerprint?: string;
}

/** The portal's own refusal of a layer read: this person may not read the layer (403) or it is gone (404). */
class LayerNotReadable extends Error {}

/**
 * True only for the portal's own refusal (`layer_not_readable` or `layer_not_found` in the body). A 403 or 404 alone
 * proves nothing: a proxy or firewall in front of the portal answers with its own page, and a suspended or read-only
 * organization answers 403 with its own code. Those, and an older portal that sends no code, keep the copy.
 */
async function isLayerRefusal(res: Response): Promise<boolean> {
  if (res.status !== 403 && res.status !== 404) return false;
  try {
    const body = (await res.clone().json()) as { code?: unknown };
    return body.code === 'layer_not_readable' || body.code === 'layer_not_found';
  } catch {
    return false;
  }
}

/**
 * Whether a thrown error is the browser refusing a write for space.
 *
 * Both IndexedDB and the Cache API surface this as a DOMException
 * named QuotaExceededError, but Firefox has historically used the
 * legacy code 22 with a different name, so both are checked. Worth
 * distinguishing from any other failure because it is the one the
 * user can do something about, and the message should say so.
 *
 * Exported for its spec; nothing outside this module calls it.
 */
export function isQuotaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; code?: unknown };
  return (
    e.name === 'QuotaExceededError' ||
    e.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    e.code === 22
  );
}

/**
 * What a download is about to cost, in bytes.
 *
 * The pre-flight quota guard used `layers * 50 * 800 + 5 MB` and
 * stopped there, while the same run could hand the tile warmer a bbox
 * worth up to 200,000 tiles: roughly 5 GB against an estimate of a few
 * hundred kilobytes. The guard could not refuse a download that had no
 * chance of fitting, which is the one job it has. Tiles usually
 * dominate the total, so leaving them out did not make the estimate
 * rough, it made it unrelated.
 *
 * Exported so the guard and the progress display share one
 * implementation. Two copies of this drifting apart is how it got
 * here.
 */
export function estimateDownloadBytes(input: {
  layers: unknown[];
  bbox?: [number, number, number, number];
  tileUrlTemplates?: string[];
  tileZoomRange?: [number, number];
  preparedPackages?: Array<{ areaId: string; packageId: string }>;
}): number {
  const features =
    input.layers.length *
    ASSUMED_FEATURES_PER_LAYER *
    ESTIMATED_BYTES_PER_FEATURE;

  // A prepared package replaces tile warming outright, so the two are
  // never both paid for. Mirrors the branch in downloadDeployment.
  if (input.preparedPackages && input.preparedPackages.length > 0) {
    return (
      features +
      FORMS_AND_PICKLISTS_HEADROOM_BYTES +
      input.preparedPackages.length * ASSUMED_PREPARED_PACKAGE_BYTES
    );
  }

  let tiles = 0;
  if (
    input.bbox &&
    input.tileUrlTemplates &&
    input.tileUrlTemplates.length > 0
  ) {
    // Count the tiles the warmer will actually walk, capped exactly
    // as it caps, then multiply by every permitted template: the
    // warmer fetches the bbox once per source.
    const perTemplate = Math.min(
      estimateTileCount(input.bbox, input.tileZoomRange ?? DEFAULT_WARM_ZOOM),
      WARMER_MAX_TILES,
    );
    tiles =
      perTemplate * input.tileUrlTemplates.length * ESTIMATED_BYTES_PER_TILE;
  }

  return features + FORMS_AND_PICKLISTS_HEADROOM_BYTES + tiles;
}

/**
 * Run the offline download for a deployment. Reports progress via
 * the supplied callback. Resolves on completion; rejects on a fatal
 * error (network failure on a critical fetch, IndexedDB write
 * refused). Per-layer fetch failures degrade gracefully: a layer
 * that 500s is skipped with a warning in `progress.message` rather
 * than aborting the whole run, so a stuck single layer doesn't
 * block offline of the rest.
 */
export async function downloadDeployment(
  input: DownloadInput,
  onProgress: (p: DownloadProgress) => void,
  signal?: AbortSignal,
): Promise<CachedDeployment> {
  const progress: DownloadProgress = {
    phase: 'estimating',
    message: { code: 'download.estimating' },
    estimatedSize: 0,
    layerCount: input.layers.length,
    featuresFetched: 0,
    formsFetched: 0,
    pickListsFetched: 0,
    tilesFetched: 0,
    tilesTotal: 0,
  };
  onProgress({ ...progress });

  // Estimating phase. Same arithmetic the pre-flight quota guard
  // used, so the number the user was shown before starting is the
  // number they see now. Real size is computed during persist when we
  // know byte counts.
  progress.estimatedSize = estimateDownloadBytes(input);
  progress.message = {
    code: 'download.estimated',
    params: { bytes: progress.estimatedSize },
  };
  onProgress({ ...progress });

  // Everything that did not make it into the cache. Non-empty means
  // the manifest is written as partial rather than as ready, so the
  // badge cannot promise offline coverage the cache does not have.
  const shortfalls: OfflineMessage[] = [];
  let outOfSpace = false;
  const noteShortfall = (what: OfflineMessage, err?: unknown) => {
    if (isQuotaError(err)) outOfSpace = true;
    shortfalls.push(what);
  };

  // Layer schemas: hash + capture every layer's field list now so
  // the deployment manifest carries the snapshot. Sync time uses
  // these to detect schema drift (#199 / docs). Prior syncVersion
  // cursors (when present) drive incremental delta refresh below.
  const prior = await getDeployment(input.dataCollectionId);
  const layerSchemas: Record<string, CachedLayerSchema> = {};
  for (const l of input.layers) {
    const schemaHash = await hashLayerSchema(l.fields);
    const key = `${l.dataLayerId}:${l.layerKey}`;
    const schema: CachedLayerSchema = {
      dataLayerId: l.dataLayerId,
      layerKey: l.layerKey,
      schemaHash,
      fields: l.fields,
    };
    const priorSchema = prior?.layerSchemas[key];
    const priorCursor = priorSchema?.syncVersion;
    if (typeof priorCursor === 'number' && Number.isFinite(priorCursor)) {
      schema.syncVersion = priorCursor;
      // Caches written before syncBbox existed were seeded for the
      // manifest's area (or the whole layer when it had none).
      schema.syncBbox =
        priorSchema!.syncBbox !== undefined
          ? priorSchema!.syncBbox
          : (prior?.bbox ?? null);
    }
    if (typeof priorSchema?.syncAccess === 'string') schema.syncAccess = priorSchema.syncAccess;
    if (priorSchema?.accessCheck) schema.accessCheck = { ...priorSchema.accessCheck };
    if (typeof priorSchema?.accessCheckDue === 'string') schema.accessCheckDue = priorSchema.accessCheckDue;
    if (typeof priorSchema?.bytes === 'number') schema.bytes = priorSchema.bytes;
    layerSchemas[key] = schema;
  }

  // Fetch features per layer, scoped to bbox when present. When a
  // syncVersion cursor already exists, pull O(changes) via delta
  // instead of re-downloading the whole GeoJSON.
  progress.phase = 'fetching-features';
  let totalFeatureBytes = 0;
  let firstChecksThisRun = 0;
  for (const layer of input.layers) {
    progress.message = {
      code: 'download.fetchingLayer',
      params: { layer: layer.layerLabel },
    };
    onProgress({ ...progress });
    throwIfAborted(signal);
    const schemaKey = `${layer.dataLayerId}:${layer.layerKey}`;
    const schema = layerSchemas[schemaKey]!;
    const cursor = schema.syncVersion;
    // The area the cursor is good for. A delta only reports changes,
    // so a cursor seeded for site A says nothing about the unchanged
    // features at site B. When the area asked for now is not inside
    // it, pull the new area in full first.
    const covered = cursor !== undefined ? (schema.syncBbox ?? null) : undefined;
    const useDelta =
      typeof cursor === 'number' &&
      covered !== undefined &&
      bboxCovers(covered, input.bbox);
    try {
      if (useDelta) {
        const deltaResult = await pullLayerDelta({
          dataCollectionId: input.dataCollectionId,
          layer,
          since: cursor,
          area: covered,
          storedAccess: schema.syncAccess,
          signal,
        });
        totalFeatureBytes += deltaResult.bytes;
        schema.bytes = (schema.bytes ?? 0) + deltaResult.bytes;
        progress.featuresFetched += deltaResult.applied;
        schema.syncVersion = deltaResult.syncVersion;
        if (!deltaResult.stalled) {
          // A copy with no fingerprint yet (the first sync after an upgrade) waits a random while, and one layer per sync, so
          // many copies do not read everything whole together. A different stored fingerprint is a real change: at once.
          const firstTime = schema.syncAccess === undefined && !schema.accessCheck;
          const deferred = deltaResult.accessChanged && firstTime && !firstCheckDue(schema, firstChecksThisRun);
          if (deltaResult.accessChanged && !deferred) {
            if (firstTime) firstChecksThisRun += 1;
            // After the updates, the layer is read whole once more and what that read does not return goes (resumable,
            // and only when complete).
            const check = await checkAccess({
              dataCollectionId: input.dataCollectionId,
              layer,
              schema,
              area: covered ?? null,
              signal,
            });
            totalFeatureBytes += check.bytes;
            if (check.kind === 'gone') {
              await dropLayerRows(input.dataCollectionId, layer, schema);
              noteShortfall({ code: 'download.layerGone', params: { layer: layer.layerLabel } });
              continue;
            }
            if (check.kind === 'failed') {
              noteShortfall(check.failure);
              progress.message = check.failure;
              onProgress({ ...progress });
              continue;
            }
          } else if (!deltaResult.accessChanged) {
            // Nothing to check: an old unfinished check is stale.
            delete schema.accessCheck;
            delete schema.accessCheckDue;
          }
          progress.message = {
            code: 'download.layerCached',
            params: { layer: layer.layerLabel, count: deltaResult.applied },
          };
          onProgress({ ...progress });
          continue;
        }
        // An older server could not page past one oversized version.
        // Fall through to a full pull, which re-seeds the cursor.
      }

      const full = await pullLayerFull({
        dataCollectionId: input.dataCollectionId,
        layer,
        bbox: input.bbox,
        storedAccess: schema.syncAccess,
        signal,
      });
      totalFeatureBytes += full.bytes;
      if (full.kind === 'gone') {
        // Not allowed, or gone: the rows were read under access the person no longer has, so they go. Edits not yet sent
        // stay in the queue and are refused when they are sent.
        await dropLayerRows(input.dataCollectionId, layer, schema);
        noteShortfall({ code: 'download.layerGone', params: { layer: layer.layerLabel } });
        continue;
      }
      if (full.kind === 'failed') {
        // The same message serves as the live line and as the entry in
        // the manifest's shortfall list, so the two cannot disagree
        // about what went wrong with this layer.
        noteShortfall(full.failure);
        progress.message = full.failure;
        onProgress({ ...progress });
        continue;
      }
      progress.featuresFetched += full.count;
      if (full.cursor !== null) {
        // A full pull keeps the rows already cached, so a cursor that
        // was good for another area is now good for both. The delta
        // after this one keeps all of them current.
        const area =
          useDelta || covered === undefined || full.reset
            ? (input.bbox ?? null)
            : bboxUnion(covered, input.bbox ?? null);
        // Rows from the earlier area stay on the device, so they still
        // count towards the size (overlap is counted twice; it is an
        // estimate).
        schema.bytes =
          covered === undefined || useDelta || full.reset
            ? full.bytes
            : (schema.bytes ?? 0) + full.bytes;
        schema.syncVersion = full.cursor;
        delete schema.accessCheck;
        delete schema.accessCheckDue;
        schema.syncBbox = area;
        if (full.access !== undefined) schema.syncAccess = full.access;
        else delete schema.syncAccess;
      } else {
        delete schema.syncVersion;
        delete schema.syncBbox;
        schema.bytes = full.bytes;
      }
      progress.message = {
        code: 'download.layerCached',
        params: { layer: layer.layerLabel, count: full.count },
      };
      onProgress({ ...progress });
    } catch (err) {
      if (signal?.aborted) throw err;
      if (err instanceof LayerNotReadable) {
        await dropLayerRows(input.dataCollectionId, layer, schema);
        noteShortfall({ code: 'download.layerGone', params: { layer: layer.layerLabel } });
        continue;
      }
      // A single layer failing shouldn't take the whole download down.
      // Surface a warning and move on; the deployment manifest will
      // still record what we did manage to cache.
      const failure: OfflineMessage = isQuotaError(err)
        ? {
            code: 'download.layerOutOfSpace',
            params: { layer: layer.layerLabel },
          }
        : {
            code: 'download.layerFailed',
            params: {
              layer: layer.layerLabel,
              error: err instanceof Error ? err.message : String(err),
            },
          };
      noteShortfall(failure, err);
      progress.message = failure;
      onProgress({ ...progress });
    }
  }

  const fetchedFeatureBytes = totalFeatureBytes;

  // Fetch bound forms.
  progress.phase = 'fetching-forms';
  const boundFormIds = Array.from(
    new Set(
      input.layers
        .map((l) => l.boundFormItemId)
        .filter((s): s is string => typeof s === 'string'),
    ),
  );
  for (const formId of boundFormIds) {
    throwIfAborted(signal);
    const form = formId.slice(0, 8);
    progress.message = { code: 'download.fetchingForm', params: { form } };
    onProgress({ ...progress });
    try {
      const res = await fetch(`/api/portal/items/${formId}`, { signal: signal ?? null });
      if (!res.ok) {
        noteShortfall({
          code: 'download.formHttpError',
          params: { form, status: res.status },
        });
        continue;
      }
      const item = (await res.json()) as { data?: FormSchema };
      if (!item.data) {
        noteShortfall({ code: 'download.formNoSchema', params: { form } });
        continue;
      }
      await putForm({
        dataCollectionId: input.dataCollectionId,
        formItemId: formId,
        schema: item.data,
        cachedAt: new Date().toISOString(),
      });
      progress.formsFetched += 1;
    } catch (err) {
      // The deployment can still work with auto-generated forms for
      // the missing bindings, so this is a shortfall rather than a
      // failure. It is not nothing, though: the collector gets a
      // different form offline than online, which is worth recording.
      if (signal?.aborted) throw err;
      noteShortfall({ code: 'download.formFailed', params: { form } }, err);
    }
  }

  // The org's time zone for rules (#1669). Rules use it for today() and the
  // like, and a device that has only ever been offline would otherwise
  // run them as UTC until the first online form open. Asking now stores
  // it in the browser's storage (localStorage, apart from the pick lists
  // below). Best effort: a failed request keeps the zone already stored,
  // and a layer with no answer keeps the UTC fallback, as before.
  for (const layer of input.layers) {
    throwIfAborted(signal);
    await ruleTimeZoneFor({ dataLayerId: layer.dataLayerId, layerKey: layer.layerKey, online: true });
  }

  // Fetch pick lists.
  progress.phase = 'fetching-picklists';
  for (const pickListId of input.pickListIds) {
    throwIfAborted(signal);
    const pickList = pickListId.slice(0, 8);
    progress.message = {
      code: 'download.fetchingPickList',
      params: { pickList },
    };
    onProgress({ ...progress });
    try {
      const res = await fetch(`/api/portal/items/${pickListId}`, { signal: signal ?? null });
      if (!res.ok) {
        noteShortfall({
          code: 'download.pickListHttpError',
          params: { pickList, status: res.status },
        });
        continue;
      }
      const item = (await res.json()) as { data?: PickListData };
      if (!item.data) {
        noteShortfall({
          code: 'download.pickListNoData',
          params: { pickList },
        });
        continue;
      }
      await putPickList({
        dataCollectionId: input.dataCollectionId,
        pickListItemId: pickListId,
        data: item.data,
        ...(input.pickListRuleKeys?.[pickListId] ? { ruleKeys: input.pickListRuleKeys[pickListId] } : {}),
        cachedAt: new Date().toISOString(),
      });
      progress.pickListsFetched += 1;
    } catch (err) {
      if (signal?.aborted) throw err;
      // A missing pick list means a choice field offline renders with
      // no choices, which stops a collector mid-form. Recorded.
      noteShortfall(
        { code: 'download.pickListFailed', params: { pickList } },
        err,
      );
    }
  }

  // Slice 10: warm the basemap tile cache so the field map renders
  // offline. The service worker intercepts every fetch and writes
  // responses into TILES_CACHE; the warmer's job is just to call
  // fetch() for each tile coord in the bbox at the deployment's
  // configured zoom range. Skipped silently when the deployment
  // has no tile templates (vector-style basemap, MVT-only,
  // unconfigured, etc); the runtime degrades to blank tiles
  // offline as it did before, but feature data + forms still work.
  if (input.preparedPackages && input.preparedPackages.length > 0) {
    // #71: the author prepared areas, so there are single files to
    // fetch. Takes precedence over tile warming unconditionally: a
    // prepared package is both smaller and the only version that
    // renders with no signal, so warming as well would be pure
    // waste against somebody else's tile server.
    progress.phase = 'caching-tiles';
    onProgress({ ...progress });
    const count = input.preparedPackages.length;
    for (let i = 0; i < count; i += 1) {
      const pkg = input.preparedPackages[i]!;
      // A deployment with one prepared area should not read "map 1 of
      // 1", and the i18n runtime cannot nest a placeholder inside a
      // plural case, so the two shapes are separate codes rather than
      // one message with a count.
      const index = i + 1;
      const only = count === 1;
      progress.message = only
        ? { code: 'download.basemapOne' }
        : { code: 'download.basemapNth', params: { index, count } };
      onProgress({ ...progress });
      try {
        await downloadOfflineBasemap(
          input.dataCollectionId,
          pkg.areaId,
          pkg.packageId,
          (p) => {
            if (p.totalBytes) {
              const percent = Math.round((p.receivedBytes / p.totalBytes) * 100);
              progress.message = only
                ? { code: 'download.basemapOnePercent', params: { percent } }
                : {
                    code: 'download.basemapNthPercent',
                    params: { index, count, percent },
                  };
            } else {
              // No Content-Length: report what has arrived instead of a
              // percentage of an unknown total.
              const megabytes = (p.receivedBytes / 1024 / 1024).toFixed(1);
              progress.message = only
                ? { code: 'download.basemapOneMegabytes', params: { megabytes } }
                : {
                    code: 'download.basemapNthMegabytes',
                    params: { index, count, megabytes },
                  };
            }
            onProgress({ ...progress });
          },
          signal,
        );
        const stored = await storedBasemapSize(
          input.dataCollectionId,
          pkg.areaId,
        );
        if (stored) totalFeatureBytes += stored;
      } catch (err) {
        if (signal?.aborted) throw err;
        // The data above is already cached and useful on its own,
        // and the remaining areas may still succeed, so one failed
        // map degrades to "that area stays online-only" rather than
        // losing the whole run. It is still a hole in the cache: a
        // map that does not draw is the most visible way for a
        // collector to discover their download was incomplete.
        noteShortfall(
          {
            code: 'download.basemapAreaMissing',
            params: { area: pkg.areaId.slice(0, 8) },
          },
          err,
        );
        progress.message = isQuotaError(err)
          ? { code: 'download.basemapOutOfSpace' }
          : {
              code: 'download.basemapFailed',
              params: {
                error: err instanceof Error ? err.message : String(err),
              },
            };
        onProgress({ ...progress });
      }
    }
  } else if (
    input.tileUrlTemplates &&
    input.tileUrlTemplates.length > 0 &&
    input.bbox
  ) {
    progress.phase = 'caching-tiles';
    progress.message = { code: 'download.cachingTiles' };
    onProgress({ ...progress });
    try {
      const warmResult = await warmTiles(
        {
          urlTemplates: input.tileUrlTemplates,
          bbox: input.bbox,
          zoomRange: input.tileZoomRange ?? DEFAULT_WARM_ZOOM,
        },
        (p) => {
          progress.tilesFetched = p.fetched;
          progress.tilesTotal = p.total;
          progress.message = {
            code: 'download.tilesProgress',
            params: { fetched: p.fetched, total: p.total },
          };
          onProgress({ ...progress });
        },
        signal,
      );
      // Roll the tile bytes into the deployment manifest's size
      // estimate so the field UI's "Cached: 14 MB" reflects the
      // total footprint (features + tiles), not just the IndexedDB
      // slice. This is what users want to see when deciding which
      // areas to keep cached vs free up.
      totalFeatureBytes += warmResult.bytes;
      // A refusal is not a failure, and must not read like one. If
      // every source was refused the map will be blank offline, and
      // the reader needs to know that is the provider's rule rather
      // than a broken download, because the fix (self-host the
      // basemap) is theirs to make.
      const refused = warmResult.refused ?? [];
      if (refused.length > 0 && warmResult.total === 0) {
        progress.blockedTileSources = refused;
        // The provider's own sentence, worded by the tile-prefetch
        // policy table. Carried as a param rather than restated,
        // because only that table knows which provider said no and what
        // the reader can do about it.
        const reason = refused[0]?.reason;
        progress.message = reason
          ? { code: 'download.tilesRefused', params: { reason } }
          : { code: 'download.tilesRefusedGeneric' };
      } else {
        if (refused.length > 0) progress.blockedTileSources = refused;
        progress.message = {
          code: 'download.tilesCached',
          params: { fetched: warmResult.fetched, failed: warmResult.failed },
        };
      }
      // Tiles that did not land mean a basemap with holes in it, so
      // the manifest should not read as fully cached. A provider
      // refusal is deliberately NOT counted: that is the provider's
      // rule, reported separately as blockedTileSources, and marking
      // the whole deployment partial for it would cry wolf on every
      // download that uses a public basemap.
      if (warmResult.failed > 0) {
        noteShortfall({
          code: 'download.tilesMissing',
          params: { count: warmResult.failed },
        });
      }
      onProgress({ ...progress });
    } catch (err) {
      // Tile-warming is best-effort; a failure here doesn't void
      // the rest of the cache. Surface the message so the user
      // knows tiles may be incomplete, then continue to persist.
      noteShortfall({ code: 'download.tilesMissingAll' }, err);
      progress.message = isQuotaError(err)
        ? { code: 'download.tilesOutOfSpace' }
        : {
            code: 'download.tilesFailed',
            params: {
              error: err instanceof Error ? err.message : 'failed',
            },
          };
      onProgress({ ...progress });
    }
  }

  // warmTiles stops quietly on abort rather than throwing, so without
  // this a cancelled run would fall through, write a manifest, and
  // report "Ready for offline" over a half-warmed cache. Everything
  // already written to IndexedDB stays: the caller says so, and it
  // is genuinely useful on its own.
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  // Persist the deployment manifest. cachedAt is the moment-of-truth
  // for the offline indicator; the field runtime reads it to decide
  // whether to show "cached on Apr 30" vs "Download for offline".
  progress.phase = 'persisting';
  progress.message = { code: 'download.saving' };
  onProgress({ ...progress });

  const manifest: CachedDeployment = {
    dataCollectionId: input.dataCollectionId,
    title: input.title,
    slug: deploymentSlug(input.title),
    mapId: input.mapId,
    layerSchemas,
    cachedAt: new Date().toISOString(),
    // Feature bytes come from the per-layer totals, which survive an
    // incremental refresh; `totalFeatureBytes` counts only what this
    // run fetched. Tile and basemap bytes are this run's.
    estimatedSize: totalFeatureBytes - fetchedFeatureBytes + cachedFeatureBytes(layerSchemas),
  };
  if (input.bbox !== undefined) manifest.bbox = input.bbox;
  // Record the holes. Everything cached above stays, because a
  // partial cache is genuinely useful, but the manifest has to carry
  // the truth: this used to write "cached" unconditionally, and a
  // collector reading "Ready for offline" would drive out of signal
  // on the strength of it.
  if (shortfalls.length > 0) {
    manifest.partial = { reasons: shortfalls, outOfSpace };
  }
  await putDeployment(manifest);

  progress.phase = 'done';
  // The summary carries the counts; which of them are worth naming, and
  // in what words, is decided by the renderer. That is why a run with
  // zero features still reports a layer count rather than the old
  // "Cached 0 features, 0 forms, 0 picklists", which read like a
  // download that did nothing.
  //
  // A run with holes in it leads with what is missing: the collector is
  // about to decide whether to leave signal on the strength of this
  // line, so burying the gap after the good news is the wrong order.
  const counts = {
    layers: progress.layerCount,
    features: progress.featuresFetched,
    forms: progress.formsFetched,
    pickLists: progress.pickListsFetched,
  };
  if (shortfalls.length > 0 && outOfSpace) {
    progress.message = {
      code: 'download.donePartialOutOfSpace',
      params: { missing: shortfalls },
    };
  } else if (shortfalls.length > 0) {
    progress.message = {
      code: 'download.donePartial',
      params: { ...counts, missing: shortfalls },
    };
  } else {
    progress.message = { code: 'download.done', params: counts };
  }
  progress.estimatedSize = manifest.estimatedSize;
  onProgress({ ...progress });

  return manifest;
}

/**
 * Build the URL for a layer's GeoJSON. v3 multi-layer items hit the
 * per-sublayer endpoint; layerKey-less callers fall back to the
 * legacy item-level route (which now routes server-side to the
 * first spatial sublayer for v3 items per #194).
 */
/**
 * Header the service worker sets on a response served from its cache
 * (or made up) because the network failed. Lockstep with
 * SW_FALLBACK_HEADER in public/sw.js.
 */
export const SW_FALLBACK_HEADER = 'x-gg-sw-fallback';

export function buildFeatureUrl(
  dataLayerId: string,
  layerKey: string,
  bbox: [number, number, number, number] | undefined,
  page?: { limit: number; cursor?: string; at?: string },
): string {
  const base = `/api/portal/items/${dataLayerId}/layers/${encodeURIComponent(layerKey)}/geojson`;
  const qs = new URLSearchParams();
  if (bbox) qs.set('bbox', bbox.join(','));
  if (page) {
    qs.set('limit', String(page.limit));
    if (page.cursor) qs.set('cursor', page.cursor);
    if (page.at) qs.set('at', page.at);
  }
  const text = qs.toString();
  return text ? `${base}?${text}` : base;
}

/**
 * Observation-log delta URL for incremental field offline refresh
 * (R3-field-delta-sync / server #328).
 */
export function buildDeltaUrl(
  dataLayerId: string,
  layerKey: string,
  since: number,
  limit?: number,
  after?: string,
  bbox?: [number, number, number, number],
  access?: boolean,
): string {
  const qs = new URLSearchParams({ since: String(since) });
  if (after) qs.set('after', after);
  if (limit !== undefined) qs.set('limit', String(limit));
  // The cached area, so the server sends only the changes inside it
  // (and deletes for rows that left it). A server too old to know
  // the parameter ignores it, and keepInsideArea still trims.
  if (bbox) qs.set('bbox', bbox.join(','));
  if (access) qs.set('access', 'fingerprint');
  return `/api/portal/items/${dataLayerId}/layers/${encodeURIComponent(layerKey)}/delta?${qs.toString()}`;
}

/**
 * Split a delta page into IndexedDB upserts and delete ids.
 *
 * Processed in array order so a later observation for the same
 * entity wins. `delete` removes the row; create / update / derive /
 * observe upsert a Feature keyed by `entity` (= `_global_id`).
 *
 * Exported for unit tests; `pullLayerDelta` is the runtime caller.
 */
export function applyDeltaChanges(
  changes: LayerDeltaChange[],
  ctx: {
    dataCollectionId: string;
    dataLayerId: string;
    layerKey: string;
    cachedAt: string;
  },
): { upserts: CachedFeature[]; deletes: string[] } {
  // Last write per entity wins within the page. Track deletes
  // separately so a create-then-delete in one page leaves no row.
  const byEntity = new Map<
    string,
    { kind: 'upsert'; row: CachedFeature } | { kind: 'delete' }
  >();
  for (const change of changes) {
    if (change.kind === 'delete') {
      byEntity.set(change.entity, { kind: 'delete' });
      continue;
    }
    // Same extra keys a full read inlines, so a refreshed row keeps
    // its `_observation_id` conflict token and editor fields.
    const props = deltaChangeProperties(change);
    // Geometry may be null on table rows / unlocated features; the
    // project's GeoJSON.Feature typedef requires Geometry, so assert.
    const feature = {
      type: 'Feature' as const,
      id: change.entity,
      geometry: change.geometry,
      properties: props,
    } as GeoJSON.Feature;
    byEntity.set(change.entity, {
      kind: 'upsert',
      row: {
        dataCollectionId: ctx.dataCollectionId,
        dataLayerId: ctx.dataLayerId,
        layerKey: ctx.layerKey,
        globalId: change.entity,
        feature,
        cachedAt: ctx.cachedAt,
      },
    });
  }
  const upserts: CachedFeature[] = [];
  const deletes: string[] = [];
  for (const [entity, entry] of byEntity) {
    if (entry.kind === 'delete') deletes.push(entity);
    else upserts.push(entry.row);
  }
  return { upserts, deletes };
}

/**
 * Walk `GET .../delta` pages until `truncated` clears, applying each
 * page to IndexedDB. Each truncated page names its last row in
 * `nextSince` / `nextAfter`, and the next request resumes after it,
 * so a write batch larger than a page arrives whole. Returns the
 * cursor to store: the head when the walk completes, otherwise the
 * last version applied completely. `stalled` means an older server
 * cannot page this layer and the caller should do a full pull.
 * Steps come from shared-types `nextDeltaStep` (docs/sync-protocol.md).
 */
async function pullLayerDelta(args: {
  dataCollectionId: string;
  layer: DownloadLayer;
  since: number;
  /** The area the cache covers, or null for the whole layer. */
  area: [number, number, number, number] | null;
  /** The fingerprint stored with the cursor; a different or missing one (when the server sends one) stalls the delta. */
  storedAccess: string | undefined;
  signal?: AbortSignal | undefined;
}): Promise<{
  applied: number;
  syncVersion: number;
  bytes: number;
  stalled: boolean;
  /** The server's access fingerprint is not the one the cached rows were read under: a whole check is due. */
  accessChanged: boolean;
}> {
  let since = args.since;
  let after: string | undefined;
  let applied = 0;
  let bytes = 0;
  let safe = args.since;
  let accessChanged = false;
  // Cap the number of pages so a stuck truncated response cannot
  // spin forever. Stopping early stores `safe`, never a cursor past
  // rows not yet applied, so the next refresh picks up from there.
  for (let page = 0; page < DELTA_MAX_PAGES; page += 1) {
    throwIfAborted(args.signal);
    const url = buildDeltaUrl(
      args.layer.dataLayerId,
      args.layer.layerKey,
      since,
      DELTA_PAGE_LIMIT,
      after,
      args.area ?? undefined,
      true,
    );
    const res = await fetch(url, { signal: args.signal ?? null });
    if (await isLayerRefusal(res)) throw new LayerNotReadable();
    if (!res.ok) {
      throw new Error(
        `delta HTTP ${res.status} for layer ${args.layer.layerLabel}`,
      );
    }
    const text = await res.text();
    bytes += text.length;
    let body: LayerDeltaResponse;
    try {
      body = JSON.parse(text) as LayerDeltaResponse;
    } catch {
      throw new Error(`delta malformed for layer ${args.layer.layerLabel}`);
    }
    if (!Array.isArray(body.changes)) {
      throw new Error(`delta missing changes for layer ${args.layer.layerLabel}`);
    }
    // Rows that left the person's reach are never reported by a delta, so a fingerprint that is not the one this copy was
    // read under means a whole check is due. The changes themselves are valid under the access the person has now, so
    // they are applied as usual (a crew on a weak signal keeps getting its colleagues' edits). A server that sends none
    // (older) never asks for a check.
    if (typeof body.accessFingerprint === 'string' && body.accessFingerprint !== args.storedAccess) accessChanged = true;
    const cachedAt = new Date().toISOString();
    const page = applyDeltaChanges(body.changes, {
      dataCollectionId: args.dataCollectionId,
      dataLayerId: args.layer.dataLayerId,
      layerKey: args.layer.layerKey,
      cachedAt,
    });
    const { upserts, deletes } = keepInsideArea(page, args.area);
    await putFeatures(upserts);
    await deleteFeatures(
      args.dataCollectionId,
      args.layer.dataLayerId,
      args.layer.layerKey,
      deletes,
    );
    applied += upserts.length + deletes.length;

    const step = nextDeltaStep(body, since);
    if (step.kind === 'done') {
      return { applied, syncVersion: step.cursor, bytes, stalled: false, accessChanged };
    }
    if (step.kind === 'stalled') {
      return { applied, syncVersion: step.safeCursor, bytes, stalled: true, accessChanged };
    }
    safe = step.safeCursor;
    since = step.since;
    after = step.after;
  }
  // Out of pages with the head still ahead. Reported as stalled so the
  // caller re-seeds with a full pull for its area; reporting it as done
  // would leave the layer short of the head and call it cached.
  return { applied, syncVersion: safe, bytes, stalled: true, accessChanged };
}

/** Pages one refresh will walk before giving up on the delta path. */
const DELTA_MAX_PAGES = 100;

/** The most a first check may be put off, and how many first checks one sync does. */
const FIRST_CHECK_MAX_DELAY_MS = 6 * 60 * 60 * 1000;
const FIRST_CHECKS_PER_SYNC = 1;

/** True when a layer with no fingerprint yet may do its first whole check now (see CachedLayerSchema.accessCheckDue). */
function firstCheckDue(schema: CachedLayerSchema, doneThisRun: number): boolean {
  if (doneThisRun >= FIRST_CHECKS_PER_SYNC) return false;
  schema.accessCheckDue ??= new Date(Date.now() + Math.random() * FIRST_CHECK_MAX_DELAY_MS).toISOString();
  return Date.now() >= Date.parse(schema.accessCheckDue);
}

/** A layer the person may no longer read, or that is gone: its rows and cursors go. Edits not yet sent stay in the queue. */
async function dropLayerRows(
  dataCollectionId: string,
  layer: DownloadLayer,
  schema: CachedLayerSchema,
): Promise<void> {
  await deleteLayerFeaturesBefore(dataCollectionId, layer.dataLayerId, layer.layerKey);
  delete schema.syncVersion;
  delete schema.syncBbox;
  delete schema.syncAccess;
  delete schema.accessCheck;
  delete schema.accessCheckDue;
  schema.bytes = 0;
}

/**
 * The check of a layer whose rows were read under another access than the server's now. A delta only reports rows that
 * changed, so a row that left the person's reach is never reported; reading the layer whole is the only way to know.
 * The server's fingerprint is taken BEFORE the read (never after: a change during the read must show next time), and the
 * read keeps where it got to in the layer's manifest entry, so a cut-off connection resumes at the next page. Rows are
 * removed only once every page has arrived. Records not yet sent live in the queue and are not touched.
 */
async function checkAccess(args: {
  dataCollectionId: string;
  layer: DownloadLayer;
  schema: CachedLayerSchema;
  area: [number, number, number, number] | null;
  signal?: AbortSignal | undefined;
}): Promise<
  | { kind: 'ok'; bytes: number }
  | { kind: 'gone'; bytes: number }
  | { kind: 'failed'; failure: OfflineMessage; bytes: number }
> {
  const { schema, layer } = args;
  if (!schema.accessCheck) {
    const head = await readSyncVersionHead(layer.dataLayerId, layer.layerKey, args.signal);
    if (head === null || head.access === undefined) return { kind: 'ok', bytes: 0 };
    // The change cursor as of when the read starts: the read shows the layer as of then, so when it completes the cursor
    // goes back here and the next sync replays whatever changed since (a delete, an edit), whenever the read finished.
    schema.accessCheck = { access: head.access, startedAt: new Date().toISOString(), version: head.syncVersion };
  }
  const check = schema.accessCheck;
  const full = await pullLayerFull({
    dataCollectionId: args.dataCollectionId,
    layer,
    bbox: args.area ?? undefined,
    storedAccess: schema.syncAccess,
    resume: { ...check },
    onPage: (state) => {
      check.cursor = state.cursor;
      if (state.at !== undefined) check.at = state.at;
    },
    signal: args.signal,
  });
  if (full.kind !== 'ok') return full;
  if (check.access !== undefined) schema.syncAccess = check.access;
  if (typeof check.version === 'number' && typeof schema.syncVersion === 'number') {
    schema.syncVersion = Math.min(schema.syncVersion, check.version);
  }
  delete schema.accessCheck;
  delete schema.accessCheckDue;
  schema.bytes = full.bytes;
  return { kind: 'ok', bytes: full.bytes };
}

/**
 * Turn upserts outside the cached area into deletes. The delta request
 * carries the area, but a server older than that parameter ignores it,
 * and a bulk rewrite of a statewide layer would then land every row of
 * the state on the device. A row
 * that has moved out of the area is dropped, as a full pull of the
 * area would drop it. Rows with no geometry (tables) are kept.
 */
function keepInsideArea(
  page: { upserts: CachedFeature[]; deletes: string[] },
  area: [number, number, number, number] | null,
): { upserts: CachedFeature[]; deletes: string[] } {
  if (area === null) return page;
  const upserts: CachedFeature[] = [];
  const deletes = [...page.deletes];
  for (const row of page.upserts) {
    const box = geometryBbox(row.feature.geometry);
    if (box === null || bboxIntersects(box, area)) upserts.push(row);
    else deletes.push(row.globalId);
  }
  return { upserts, deletes };
}

type Box = [number, number, number, number];

function bboxIntersects(a: Box, b: Box): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

/** Whether a cache covering `have` (null: the whole layer) already
 *  holds everything a download for `want` (undefined: the whole
 *  layer) would fetch. */
export function bboxCovers(have: Box | null, want: Box | undefined): boolean {
  if (have === null) return true;
  if (want === undefined) return false;
  return (
    have[0] <= want[0] && have[1] <= want[1] && have[2] >= want[2] && have[3] >= want[3]
  );
}

/** Smallest area holding both; null (whole layer) absorbs anything. */
function bboxUnion(a: Box | null, b: Box | null): Box | null {
  if (a === null || b === null) return null;
  return [
    Math.min(a[0], b[0]),
    Math.min(a[1], b[1]),
    Math.max(a[2], b[2]),
    Math.max(a[3], b[3]),
  ];
}

function cachedFeatureBytes(schemas: Record<string, CachedLayerSchema>): number {
  let total = 0;
  for (const s of Object.values(schemas)) total += s.bytes ?? 0;
  return total;
}

/** Cancel is checked between layers, pages, forms and pick lists, so
 *  a tap on Cancel stops the download within one request. */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
}

/**
 * Read the layer's current syncVersion via a cheap
 * `delta?since=0&limit=1`. Called BEFORE the full pull: a write that
 * commits during the download is then newer than the stored cursor
 * and the next delta delivers it again (harmless, applying is
 * idempotent). Read after the pull, that write would be skipped for
 * good. Returns null when the endpoint is unavailable (older server,
 * 404) so the manifest stays cursor-less and the next run retries a
 * full pull + seed.
 */
async function readSyncVersionHead(
  dataLayerId: string,
  layerKey: string,
  signal?: AbortSignal,
): Promise<{ syncVersion: number; access: string | undefined } | null> {
  try {
    const res = await fetch(buildDeltaUrl(dataLayerId, layerKey, 0, 1, undefined, undefined, true), { signal: signal ?? null });
    if (!res.ok) return null;
    const body = (await res.json()) as { syncVersion?: unknown; accessFingerprint?: unknown };
    return typeof body.syncVersion === 'number' && Number.isFinite(body.syncVersion)
      ? {
          syncVersion: body.syncVersion,
          access: typeof body.accessFingerprint === 'string' ? body.accessFingerprint : undefined,
        }
      : null;
  } catch (err) {
    if (signal?.aborted) throw err;
    return null;
  }
}

/**
 * First download (or a cursor reset): read the head, then walk the
 * layer's GeoJSON with keyset paging (`limit` + `cursor`, `at` pinned
 * to the first page's `asOf`) so every page reads one snapshot. Works
 * when the server refuses unpaged reads (GRATIS_FEATURE_QUERY_PAGE=
 * required). A server that ignores paging answers with the whole
 * collection and no `nextCursor`, which ends the walk after one page.
 */
async function pullLayerFull(args: {
  dataCollectionId: string;
  layer: DownloadLayer;
  bbox: [number, number, number, number] | undefined;
  /** The fingerprint the cached rows were read under. When the server's differs, the rows this read did not return are removed. */
  storedAccess: string | undefined;
  /** A check that carries on where it stopped (see `checkAccess`): its fingerprint was taken before it began. */
  resume?: { access?: string | undefined; startedAt: string; cursor?: string; at?: string };
  onPage?: (state: { cursor: string; at: string | undefined }) => void;
  signal?: AbortSignal | undefined;
}): Promise<
  | { kind: 'ok'; count: number; bytes: number; cursor: number | null; access: string | undefined; reset: boolean }
  | { kind: 'gone'; bytes: number }
  | { kind: 'failed'; failure: OfflineMessage; bytes: number }
> {
  const { layer } = args;
  const startedAt = args.resume?.startedAt ?? new Date().toISOString();
  // Taken before the read, never after: a change of access during the read then shows up as a different value next time.
  const head = args.resume
    ? { syncVersion: 0, access: args.resume.access }
    : await readSyncVersionHead(layer.dataLayerId, layer.layerKey, args.signal);
  let count = 0;
  let bytes = 0;
  let cursor: string | undefined = args.resume?.cursor;
  let at: string | undefined = args.resume?.at;
  const seen = new Set<string>();
  for (;;) {
    throwIfAborted(args.signal);
    const url = buildFeatureUrl(layer.dataLayerId, layer.layerKey, args.bbox, {
      limit: FULL_PAGE_LIMIT,
      ...(cursor ? { cursor } : {}),
      ...(at ? { at } : {}),
    });
    const res = await fetch(url, { signal: args.signal ?? null });
    if (await isLayerRefusal(res)) return { kind: 'gone', bytes };
    if (!res.ok) {
      return {
        kind: 'failed',
        bytes,
        failure: {
          code: 'download.layerHttpError',
          params: { layer: layer.layerLabel, status: res.status },
        },
      };
    }
    // The service worker answers a failed request from its cache when
    // it can. That copy is an older snapshot whose cursor does not
    // belong to this walk, so it cannot be used for a download.
    if (res.headers.get(SW_FALLBACK_HEADER)) {
      return {
        kind: 'failed',
        bytes,
        failure: {
          code: 'download.layerHttpError',
          params: { layer: layer.layerLabel, status: 504 },
        },
      };
    }
    const text = await res.text();
    bytes += text.length;
    let body: {
      features?: GeoJSON.Feature[];
      nextCursor?: string | null;
      asOf?: string;
    };
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      return {
        kind: 'failed',
        bytes,
        failure: {
          code: 'download.layerMalformed',
          params: { layer: layer.layerLabel },
        },
      };
    }
    const features = body.features ?? [];
    const rows: CachedFeature[] = features.map((f) =>
      featureToCachedRow(args.dataCollectionId, layer, f),
    );
    await putFeatures(rows);
    count += features.length;
    if (!at && typeof body.asOf === 'string') at = body.asOf;
    const next = typeof body.nextCursor === 'string' ? body.nextCursor : null;
    // A repeated cursor would loop forever; treat it as the end.
    if (!next || seen.has(next)) break;
    seen.add(next);
    cursor = next;
    args.onPage?.({ cursor, at });
  }
  // Read under a different access than the cached rows were: what this read did not return is removed.
  const reset = args.resume !== undefined || (head?.access ?? undefined) !== args.storedAccess;
  if (reset) {
    await deleteLayerFeaturesBefore(args.dataCollectionId, layer.dataLayerId, layer.layerKey, startedAt);
  }
  return { kind: 'ok', count, bytes, cursor: head?.syncVersion ?? null, access: head?.access, reset };
}

function featureToCachedRow(
  dataCollectionId: string,
  layer: DownloadLayer,
  f: GeoJSON.Feature,
): CachedFeature {
  const props = (f.properties ?? {}) as Record<string, unknown>;
  // _global_id is the universal feature id we stamp server-side
  // so popups can recover it after MapLibre rewrites Feature.id
  // into a generated integer. It's also the natural key for the
  // cached-features store. Fall back to f.id when present, then
  // to a stable hash of the feature so we never lose a row.
  const globalId =
    (typeof props._global_id === 'string' && props._global_id) ||
    (typeof f.id === 'string' && f.id) ||
    stableId(f);
  return {
    dataCollectionId,
    dataLayerId: layer.dataLayerId,
    layerKey: layer.layerKey,
    globalId,
    feature: f,
    cachedAt: new Date().toISOString(),
  };
}

/**
 * Pin a feature to a string id when neither _global_id nor f.id is
 * available. Stable across calls (same feature -> same key) so a
 * re-download doesn't double-cache the same row. Hash of the
 * canonical-JSON serialised geometry + properties.
 */
function stableId(f: GeoJSON.Feature): string {
  const text = JSON.stringify({
    geometry: f.geometry,
    properties: f.properties,
  });
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return `synth:${h.toString(16).padStart(8, '0')}`;
}
