// SPDX-License-Identifier: AGPL-3.0-or-later
import type { OfflineArea } from './offline-package';
import type { GpsAccuracySetting } from './gps-accuracy';
import type { CollectorAccessSetting } from './collector-access';
import type { TapBoardSetting } from './tap-buttons';

/**
 * Canonical shape stored in an Item's dataJson when
 * `type = 'data_collection'`.
 *
 * A data_collection is a Field Maps-style "field deployment" wrapper
 * around a `map` item. The author picks a map, optionally binds
 * custom forms to specific editable layers, and optionally configures
 * an offline area. The resulting item gets opened in the field-mode
 * runtime by collectors who tap features (to edit) or empty space
 * (to add) on a phone-friendly canvas.
 *
 * Why a wrapper around a map rather than tying field-mode to maps
 * directly:
 *   - A map and a field deployment have different audiences. The
 *     same map can power a desktop browse view AND a field crew's
 *     collection app; the deployment carries the field-specific
 *     overlay (visible vs. editable layers, offline extent, custom
 *     form bindings) without polluting the map item itself.
 *   - Crew distribution. A QR code or share grant points at the
 *     data_collection, so renaming or restructuring the underlying
 *     map doesn't break field links.
 *   - Offline configuration belongs on the deployment, not the map.
 *     Two crews collecting in different parts of a state shouldn't
 *     share the same offline extent.
 *
 * Form resolution at runtime (Field Maps convention):
 *   1. If `formBindings[layerKey]` is set, use that form item.
 *   2. Otherwise, auto-generate a form from the layer's FeatureField
 *      schema, respecting popup config (hidden fields, label
 *      overrides, field order). System fields (`gid`, `created_by`,
 *      `edited_at`, etc.) are filtered out.
 *
 * This means an author can ship a working field deployment with no
 * form authoring at all -- pick a map, save, done. Custom forms are
 * an upgrade path, not a prerequisite.
 *
 * Versioned for forward compatibility: bump `version` and write a
 * migrator when a breaking change is needed. The runtime tolerates
 * missing fields and falls back to defaults so older deployments
 * keep working after additive shape changes.
 */
export interface DataCollectionData {
  version: 1;
  /**
   * Item id of the `map` this deployment wraps. Present on a
   * map-first collection. A form-first collection (one made of forms
   * and tables, with no map) leaves it out and lists its layers in
   * `targets` instead. Exactly one of the two is needed.
   */
  mapId?: string;
  /**
   * The layers a form-first collection collects into, in the order
   * the form list shows them. Used when there is no `mapId`; a
   * map-first collection takes its layers from the map and ignores
   * this. A target may be a table or a spatial layer: a spatial
   * target always needs a location, a table never does. On a point
   * layer the form's geopoint question places the record; the field
   * apps add one when the bound form (or the form drawn from the
   * layer's fields) has none. A line or polygon layer cannot be
   * placed by a question and needs a map.
   */
  targets?: DataCollectionTarget[];
  /**
   * How the collection opens in the field apps. `map` opens the map,
   * `form` opens the form list and start screen with no map loaded,
   * `auto` (the default when absent) picks from the layers: any
   * addable spatial layer means map-first, otherwise form-first. See
   * resolveCollectionEntry.
   */
  entry?: CollectionEntry;
  /**
   * Item id of a `network` (utility network) the field apps trace on this
   * collection's map. With it set, the map gets a Trace button and the
   * valves a trace lists open their records, where inspection and exercising
   * notes can be added. A network that no collection links stays in the
   * apps' Collections list on its own.
   */
  networkId?: string;
  /**
   * Optional explicit form bindings keyed by layer key (a v3
   * data_layer sublayer id, matching the layerKey used in
   * MapLayerSource). When a layer has no entry here, the field
   * runtime auto-generates a form from the layer's FeatureField
   * schema. When present, the bound form is used verbatim.
   *
   * Stored as an object keyed by layer key rather than an array so
   * lookups in the runtime are O(1) and so the JSON path
   * `formBindings.<layerKey>` is stable for dependency extraction.
   */
  formBindings?: Record<string, DataCollectionFormBinding>;
  /**
   * The form each layer collects with, keyed by the layer's reference, `<data layer item id>|<layer key>`
   * (the same reference `collectorMapLayers` uses). Read first; a layer with no entry here falls back to
   * `formBindings[layerKey]`, which is keyed by layer key alone and so is shared by every layer with that key.
   * `{ formItemId: null }` means "no custom form": the form made from the layer's fields, even where
   * `formBindings` has an entry for the key. See `boundFormFor`.
   */
  layerForms?: Record<string, { formItemId: string | null }>;
  /**
   * NOT READ BY ANYTHING. Kept only so items that already carry it
   * round-trip unchanged.
   *
   * It was meant to bound what the field runtime pre-caches, and the
   * runtime never consulted it: the download uses the live viewport
   * and the zoom pickers instead. Pre-declared extents are now
   * `offlineAreas` below, which the server builds from. Read that
   * one; this one is a tombstone.
   */
  offline?: DataCollectionOfflineConfig;
  /**
   * Author-defined areas the portal pre-builds basemap packages for.
   * Separate from `offline` above, which describes how the runtime
   * should behave when a collector takes an area offline themselves.
   * These describe areas the author knows about in advance, so the
   * archive is cut once on the server instead of once per collector.
   *
   * The builds are rows in `offline_package`, not fields here; see
   * OfflineArea in offline-package.ts for why they are split.
   */
  offlineAreas?: OfflineArea[];
  /**
   * Whether people using the field apps may choose their own offline area
   * on their device. On unless this is false.
   */
  allowCollectorOfflineAreas?: boolean;
  /**
   * The GPS accuracy the owner requires of points collected here. A
   * person may make it stricter on their own device, never looser. See
   * gps-accuracy.ts.
   */
  gpsAccuracy?: GpsAccuracySetting;
  /**
   * The board of tap buttons for Tap mode in the field apps: one tap
   * drops a point at the GPS fix with preset values and no form. See
   * tap-buttons.ts.
   */
  tapButtons?: TapBoardSetting;
  /**
   * Whether the field apps show the map at a new point after it is
   * captured, so the person can confirm it or nudge it before saving.
   * Off unless true. Skipped for streamed lines and polygons.
   */
  confirmLocation?: boolean;
  /**
   * How long after the server received a record its author may still
   * change it, as an ISO 8601 duration (`P30D`, `P7D`, `PT12H`).
   *
   * Applies to collectors whose edit scope is "own rows"; owners,
   * admins and people with an all-rows edit share are not limited.
   * Measured from the create observation's server time, never the
   * device clock. Absent means no limit; `null` means a collector cannot
   * edit a record after submitting it. The server refuses an edit
   * outside the window and returns the time left with each feature.
   * See own-edit-window.ts.
   */
  ownEditWindow?: string | null;
  /**
   * What people the collection is shared with may do through it: add
   * only, add and edit, or add, edit and delete, on their own records
   * or everyone's. Absent means add and edit everyone's records. See
   * collector-access.ts.
   */
  collectorAccess?: CollectorAccessSetting;
}

/** One layer a form-first collection collects into. */
export interface DataCollectionTarget {
  /** Item id of the data_layer. */
  dataLayerId: string;
  /** Sublayer key within a v3 data_layer. Absent for v1/v2 layers. */
  layerKey?: string;
}

export type CollectionEntry = 'map' | 'form' | 'auto';

export const COLLECTION_ENTRIES: readonly CollectionEntry[] = [
  'map',
  'form',
  'auto',
];

/**
 * Decide whether a collection opens map-first or form-first.
 *
 * An explicit `map` or `form` wins. Otherwise (`auto` or absent) a
 * collection with a map and at least one addable layer that has
 * geometry opens map-first, and every other collection opens
 * form-first. A collection with a map but nothing addable on it also
 * opens map-first: the map is all there is to show, and existing
 * collections must not change how they open.
 *
 * `layers` is what the runtime knows about each addable layer; only
 * `geometryType` and `addable` are read.
 */
export function resolveCollectionEntry(
  data: Pick<DataCollectionData, 'mapId' | 'entry'>,
  layers: ReadonlyArray<{ geometryType: string | null; addable: boolean }>,
): 'map' | 'form' {
  if (data.entry === 'map') return data.mapId ? 'map' : 'form';
  if (data.entry === 'form') return 'form';
  if (!data.mapId) return 'form';
  const spatial = layers.some((l) => l.addable && l.geometryType !== null);
  const anyAddable = layers.some((l) => l.addable);
  return spatial || !anyAddable ? 'map' : 'form';
}

/**
 * One explicit form binding. Today carries just the form item id;
 * structured as an object so we can add per-binding options later
 * (override field labels, lock specific fields, etc.) without
 * another schema migration.
 */
export interface DataCollectionFormBinding {
  /** Item id of the bound form. */
  formItemId: string;
}

/**
 * Dead shape. See the note on `DataCollectionData.offline`: nothing
 * has ever read this, and the field comments below describe a
 * runtime that was never built against it. Left in place so stored
 * items keep round-tripping; do not write new code against it.
 */
export interface DataCollectionOfflineConfig {
  /**
   * EPSG:4326 envelope to pre-cache, [west, south, east, north].
   * Inclusive. When omitted, the runtime falls back to the map's
   * default extent at download time.
   */
  bbox?: [number, number, number, number];
  /**
   * Lowest zoom level to pre-cache tiles at. Tiles below this zoom
   * still render online if connection is available. Defaults to
   * the map's minZoom, or 0 when the map has none.
   */
  minZoom?: number;
  /**
   * Highest zoom level to pre-cache. Higher = more detail offline,
   * but quadratic tile count growth. Capped by the runtime at a
   * sensible default (currently zoom 18) to avoid runaway downloads.
   */
  maxZoom?: number;
}

/**
 * Freshly-created data_collection with safe defaults. The wizard
 * sets `mapId` from the picker; everything else stays empty so the
 * runtime falls through to schema-derived forms and online-only
 * mode until the author opts in.
 */
export const DEFAULT_DATA_COLLECTION: Omit<DataCollectionData, 'mapId'> = {
  version: 1,
};

/** The reference a layer's entry in `layerForms` is stored under: `<data layer item id>|<layer key>`. */
export function layerFormRef(dataLayerId: string, layerKey: string): string {
  return `${dataLayerId}|${layerKey}`;
}

/**
 * The form a collection binds to one layer, or null when the layer collects with the form made from its fields.
 * The layer's own entry in `layerForms` wins (a null `formItemId` there is an explicit "no custom form"); a layer
 * with no entry uses the older `formBindings[layerKey]`, which every layer with that key shares.
 */
export function boundFormFor(
  data: Pick<DataCollectionData, 'formBindings' | 'layerForms'> | null | undefined,
  dataLayerId: string,
  layerKey: string,
): string | null {
  const own = data?.layerForms?.[layerFormRef(dataLayerId, layerKey)];
  if (own && typeof own === 'object') {
    return typeof own.formItemId === 'string' && own.formItemId.length > 0 ? own.formItemId : null;
  }
  const id = data?.formBindings?.[layerKey]?.formItemId;
  return typeof id === 'string' && id.length > 0 ? id : null;
}
