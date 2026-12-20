// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { formatTimedValue } from '@/lib/local-datetime';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronUp,
  CircleSlash,
  CloudDownload,
  CloudOff,
  Crosshair,
  Layers,
  Link2,
  Loader2,
  LocateFixed,
  Navigation,
  Navigation2,
  MapPin,
  Minus,
  MoreVertical,
  Paperclip,
  Plus,
  RefreshCw,
  Search,
  Tag,
  Trash2,
  Table2,
  WifiOff,
  X,
  Undo2,
} from 'lucide-react';
import { LEGEND_COLLAPSED_ROWS, layerLegend } from './layer-legend';
import { nearestRecords } from '@/lib/field-records-in-view';
import { NavigatePanel, requestCompassAccess } from './navigate-panel';
import { templateColorFor } from '@/lib/field-template-color';
import { MapFeatureSnapper, SNAP_MARKER_COLOR, roundCoord, type SnapMap } from '@/lib/map-snap';
import { formatArea, formatLength, lineLengthMeters, ringAreaSquareMeters } from '@/lib/measure';
import { DRAW_COORD_PRECISION } from '../map/use-terra-draw';
import * as maplibregl from 'maplibre-gl';
import type {
  FeatureField,
  LayerGeometryType,
  MapData,
  MapLayer,
  MapLayerRenderer,
  LayerRule,
  OfflineMessage,
  PickListData,
} from '@gratis-gis/shared-types';
import { linkRulesOf, runLinkRules, type LinkSourceLayer } from '@/lib/link-rules';
import { deviceRulesOf, liveFill, pickListNamesFor, ruleListKey, runDeviceRules } from '@/lib/device-rules';
import type { RuleSource } from '@gratis-gis/shared-types';
import { cachedRuleTimeZone, loadRuleSources, ruleTimeZoneFor } from '@/lib/device-rule-sources';
import { applyParentChoice, type ParentCandidate, type ParentChoice } from '@/lib/parent-choice';
import { ParentChoiceDialog } from './parent-choice-dialog';
import {
  splitByPrefetchPolicy,
  isServerStampedField,
  stampSubmissionMetadata,
} from '@gratis-gis/shared-types';
import {
  generateFormFromLayer,
  type FormSchema,
  type Question,
  type Response as FormResponse,
} from '@gratis-gis/form-schema';
import type { CustomBasemap } from '@/lib/custom-basemap';
import { MapCanvas, type MapCanvasHandle } from '../map/map-canvas';
import {
  searchLayers,
  searchV3Layers,
  type SearchResult as MapSearchResult,
} from '../map/search-sources';
import { FormRuntime } from '@/components/form-runtime';
import { PwaInstallButton } from '@/components/pwa-install-button';
import {
  pickRowTitle,
  withoutMapGeometryAnswer,
  formHasPhotoQuestion,
  withoutMapGeometryQuestion,
} from '@/lib/field-form';
import {
  readHandedness,
  writeHandedness,
  type Handedness,
} from '@/lib/field-handedness';
import { removeDeploymentFromDevice } from '@/lib/offline-remove';
import { readRecoveredWork } from '@/lib/offline-import';
import {
  countUnsyncedEdits,
  enqueueEdit,
  getCachedFeature,
  getDeployment,
  hashLayerSchema,
  listFeaturesForLayer,
  listPendingBlobs,
  listPendingBlobsAllOwners,
  listPickListsForDeployment,
  listQueue,
  listQueueAllOwners,
  putFeatures,
  putPendingBlob,
  newUuid,
  type CachedDeployment,
  type CachedFeature,
  type QueueRecord,
} from '@/lib/offline-store';
import { loadFeatureForEdit } from '@/lib/field-edit-source';
import { nextPlacedFix, type PlacedFix } from '@/lib/gps-placed-fix';
import { gpsBelowRequirementNote, isBelowGpsRequirement } from '@/lib/gps-below-note';
import { buildOfflineRecoveryZip } from '@/lib/offline-export';
import { formatBytes } from '@/lib/format-bytes';
import { formatOfflineMessage } from '@/lib/offline-message';
import { holdReload } from '@/lib/sw-update-guard';
import { FieldSheet } from './field-sheet';
import { useConfirm } from '@/components/dialog-provider';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { isOnlineNow, useIsOnline } from '@/lib/use-is-online';
import { evaluateFix, withFieldLabelFloor } from '@gratis-gis/shared-types';
import { GpsRequirementControl, useGpsRequirement } from './gps-requirement';
import type {
  BottomSheet,
  FeatureSheetHit,
  FeatureSheetState,
  FormModalState,
  MapInteractionMode,
} from './field-surfaces';
import {
  listRejected,
  newGlobalId,
  replayErrorReason,
  syncQueue,
  uploadPendingBlobsForFeature,
  type SyncResult,
} from '@/lib/offline-sync';
import { RejectedEditsDialog } from './rejected-edits-dialog';
import {
  downloadDeployment,
  estimateDownloadBytes,
  type DownloadLayer,
  type DownloadProgress,
} from '@/lib/offline-download';
import {
  checkDownloadFits,
  estimateStorage,
  isPersistent,
  requestPersistentStorage,
  type StorageEstimate,
} from '@/lib/offline-storage-quota';
import {
  clearTileCache,
  estimateTileCount,
  readTileCacheStats,
} from '@/lib/offline-tile-warmer';
import {
  estimatePersonalArea,
  LARGE_DOWNLOAD_BYTES,
  requestPersonalArea,
  streetsCoverage,
} from '@/lib/offline-personal-area';
import {
  postQueueManifest,
  postQueueManifestThrottled,
} from '@/lib/offline-queue-beacon';
import {
  useGeolocation,
  gpsAccuracyBand,
  type GpsPosition,
} from './use-geolocation';
import {
  useOfflineBasemap,
  type OfflineBasemapState,
} from './use-offline-basemap';
import { OfflineBasemapRow } from './offline-basemap-row';
import { createGpsMarker, type GpsMarkerHandle } from './gps-map-marker';
import { classifyGpsField, stampGpsMetadata } from './gps-metadata-stamp';
import { FieldAttachments } from './field-attachments';
import { uploadPendingAttachmentsInResponse } from '@/lib/form-attachment-upload';
import { describeZoom } from '@/lib/map-scale';
import { parseApiError } from '@/lib/api-error';
import { applyOfflineExpressionFields, type OfflineSource } from '@/lib/offline-expressions';
import { useLocale, useT } from '@/lib/i18n/locale-context';
import { RelatedRecordsSection, relatedSectionId } from './related-records-section';
import { formAfterClose, formAfterSubmit, relatedParentOf } from './related-parent';
import { useFormat } from '@/lib/i18n/format';
import { RelativeTime } from '@/components/relative-time';
import type { Translator } from '@/lib/i18n';

/**
 * Per-layer descriptor the field runtime consumes. Server-built (see
 * field/page.tsx) so the client lands ready to render. boundFormItemId
 * is set when the data_collection has an explicit form binding for
 * this layer; otherwise the runtime falls through to schema-derived
 * forms via generateFormFromLayer (Slice 1).
 */
/** One cached layer, as offline expression fields read it. */
function offlineSourceFor(
  l: EditableLayer,
  features: Record<string, GeoJSON.FeatureCollection>,
  all: EditableLayer[],
): OfflineSource {
  // A related table's key column is declared on its parent.
  const parentFk = all
    .flatMap((p) => (p.dataLayerId === l.dataLayerId ? (p.childLayers ?? []) : []))
    .find((c) => c.layerKey === l.layerKey)?.parentFkColumn;
  const src: OfflineSource = {
    itemId: l.dataLayerId,
    layerKey: l.layerKey,
    label: l.layerLabel,
    fields: l.fields,
    hasGeometry: l.geometryType !== null,
    features: features[`${l.dataLayerId}:${l.layerKey}`]?.features ?? [],
  };
  if (parentFk) src.parentFk = parentFk;
  return src;
}

export interface EditableLayer {
  /** data_layer item id this sublayer belongs to. */
  dataLayerId: string;
  /** data_layer item title (shown in the layer picker as a parent label). */
  dataLayerTitle: string;
  /** v3 sublayer id; matches MapLayerSource.layerKey for the
   *  corresponding map layer. */
  layerKey: string;
  /** Sublayer label; the runtime's primary on-screen identifier. */
  layerLabel: string;
  /** Sublayer geometry type. null = table (no geometry). Spatial
   *  sublayers appear in the Add-feature picker and the layer panel;
   *  table sublayers are reachable as related-record targets from a
   *  parent feature's edit drawer (see childLayers below). */
  geometryType: LayerGeometryType;
  fields: FeatureField[];
  /** The layer's parent link column, when it is a related child. Rules may read it though it is not a declared field. */
  parentKeyColumn?: string;
  /** Layer rules. The device runs the calculations and checks when a record is saved, and the `link` ones to ask which parent a placed point belongs to. */
  rules?: LayerRule[];
  editingPolicy: 'all-rows' | 'own-rows-only';
  /**
   * Whether the runtime should offer this layer as an Add target.
   * Defaults to true. When false (the data_layer's sublayer.
   * editingEnabled is false, OR the map's per-layer "Editable in
   * field deployments" toggle is off), the layer is still kept in
   * editableLayers so the layer-visibility panel can find its
   * geometry type and surface a toggle row, but the Add picker
   * skips it. Lets a map include a layer for context without
   * inviting field collectors to author records into it.
   */
  addable?: boolean;
  /** False when the layer's schema turns attachments off, which makes
   *  the server refuse every attachment write. Absent means enabled,
   *  matching the server's own check, so the field app does not offer
   *  a camera whose photos could never upload. */
  attachmentsEnabled?: boolean;
  /** Optional explicit form binding from the data_collection's
   *  formBindings map. When absent, an auto-form is generated. */
  boundFormItemId?: string;
  /** Phase C: child layers (within the same data_layer item) that
   *  reference this layer via parentFkColumn. Lets the FormModal
   *  surface "Add related" buttons in edit mode so a user can drop
   *  child records under the current feature without having to find
   *  the child layer in the picker. Only children whose layerKey
   *  also appears in editableLayers should get a wired Add button --
   *  others are visible as descriptive lines but Add is disabled. */
  childLayers?: RelatedChildLayer[];
  /** A related table or layer: its records are added from the parent
   *  feature only, even when the parent is not in this collection
   *  (then not at all), because the server refuses one with no parent. */
  isRelatedChild?: boolean;
}

/** One related table under a layer, as the field app shows it. */
export interface RelatedChildLayer {
  layerKey: string;
  layerLabel: string;
  geometryType: LayerGeometryType;
  parentFkColumn: string;
  /** What one record is called ("Sampling visit"): the Add button
   *  says "Add sampling visit", never a fixed word. */
  recordName: string;
  /** Newest first by this field, else by created time. */
  sortField?: string;
  /** Shown after each record's title. */
  summaryField?: string;
}

/**
 * #247 / #265 / #266: a row in a parent feature's related-records list.
 * Surfaced both from the FormModal (edit-mode parent) and from the
 * popup bottom sheet (#265). _pending=true when the row was sourced
 * from the offline queue; the renderer shows an "unsynced" badge so
 * the worker can tell their just-captured row apart.
 */
export type RelatedFeature = {
  id: string;
  properties: Record<string, unknown>;
  geometry: GeoJSON.Geometry | null;
  _pending?: boolean;
};

export type RelatedRowsState = {
  loading: boolean;
  error: string | null;
  rows: RelatedFeature[];
};

/**
 * #247 / #265 / #266: build a per-child-layer map of related-record
 * rows for a given parent feature. Online: fetch synced rows from
 * the API + merge pending-insert rows from the offline queue (those
 * land first in the rendered list, tagged _pending=true). Offline
 * or fetch failure: render only the pending rows. Returns a stable
 * empty map ({}) when there's no parent or no child layers, which
 * lets callers always render unconditionally.
 *
 * Used by FormModal (parent in edit mode) AND FieldFeaturePopupSheet
 * (#265: popup.showRelatedRecords). Both surfaces want exactly the
 * same data so the queue/sync logic stays in one place.
 */
function useRelatedRowsByChild(args: {
  parentDataLayerId: string | null;
  parentId: string | null;
  childLayers: RelatedChildLayer[] | undefined;
  dataCollectionId: string;
  isOnline: boolean;
  /** Pending child rows are read from the offline queue, which is
   *  scoped to the account that captured them. */
  currentUserId: string;
}): Record<string, RelatedRowsState> {
  const {
    parentDataLayerId,
    parentId,
    childLayers,
    dataCollectionId,
    isOnline,
    currentUserId,
  } = args;
  const [state, setState] = useState<Record<string, RelatedRowsState>>({});

  useEffect(() => {
    if (!parentId || !parentDataLayerId) return undefined;
    const children = childLayers ?? [];
    if (children.length === 0) return undefined;
    const ctrl = new AbortController();
    setState((prev) => {
      const next: Record<string, RelatedRowsState> = { ...prev };
      for (const c of children) {
        next[c.layerKey] = { loading: true, error: null, rows: [] };
      }
      return next;
    });

    const loadQueued = async (): Promise<Map<string, RelatedFeature[]>> => {
      const out = new Map<string, RelatedFeature[]>();
      try {
        const all = await listQueue(dataCollectionId, currentUserId);
        for (const c of children) {
          const matches: RelatedFeature[] = [];
          for (const q of all) {
            if (q.op !== 'insert') continue;
            if (q.syncStatus !== 'pending') continue;
            if (q.dataLayerId !== parentDataLayerId) continue;
            if (q.layerKey !== c.layerKey) continue;
            const props = (q.properties ?? {}) as Record<string, unknown>;
            if (props[c.parentFkColumn] !== parentId) continue;
            matches.push({
              id: q.globalId,
              properties: props,
              geometry: q.geometry ?? null,
              _pending: true,
            });
          }
          out.set(c.layerKey, matches);
        }
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn('[related] queue read failed:', err);
      }
      return out;
    };

    void (async () => {
      const queuedByLayer = await loadQueued();
      if (ctrl.signal.aborted) return;

      if (!isOnline) {
        setState((prev) => {
          const next: Record<string, RelatedRowsState> = { ...prev };
          for (const c of children) {
            next[c.layerKey] = {
              loading: false,
              error: null,
              rows: queuedByLayer.get(c.layerKey) ?? [],
            };
          }
          return next;
        });
        return;
      }

      await Promise.all(
        children.map(async (c) => {
          const queued = queuedByLayer.get(c.layerKey) ?? [];
          try {
            const url =
              `/api/portal/items/${parentDataLayerId}/layers/${c.layerKey}` +
              `/features?parentFk=${encodeURIComponent(c.parentFkColumn)}` +
              `&parentId=${encodeURIComponent(parentId)}`;
            const res = await fetch(url, {
              signal: ctrl.signal,
              headers: { Accept: 'application/json' },
            });
            if (!res.ok) {
              throw new Error(`HTTP ${res.status}`);
            }
            const json = (await res.json()) as {
              features?: Array<{
                id?: string;
                properties?: Record<string, unknown>;
                geometry?: GeoJSON.Geometry | null;
              }>;
            };
            const synced: RelatedFeature[] = (json.features ?? []).map(
              (f) => ({
                id: String(f.id ?? ''),
                properties: f.properties ?? {},
                geometry: f.geometry ?? null,
              }),
            );
            const syncedIds = new Set(synced.map((r) => r.id));
            const stillPending = queued.filter((q) => !syncedIds.has(q.id));
            const rows = [...stillPending, ...synced];
            setState((prev) => ({
              ...prev,
              [c.layerKey]: { loading: false, error: null, rows },
            }));
          } catch (err) {
            if ((err as { name?: string })?.name === 'AbortError') return;
            setState((prev) => ({
              ...prev,
              [c.layerKey]: {
                loading: false,
                error:
                  err instanceof Error ? err.message : 'Failed to load',
                rows: queued,
              },
            }));
          }
        }),
      );
    })();

    return () => {
      ctrl.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parentId, parentDataLayerId, dataCollectionId, isOnline, currentUserId]);

  return state;
}

interface Props {
  dataCollectionId: string;
  title: string;
  mapData: MapData;
  /** Item id of the bound map. Recorded in the cached deployment
   *  manifest so an offline device can say which map its cache came
   *  from; the manifest field existed but was written as an empty
   *  string with a comment promising a future pass. */
  mapId: string;
  mapTitle: string;
  basemaps: CustomBasemap[];
  editableLayers: EditableLayer[];
  pickLists: Record<string, PickListData>;
  /** Pre-fetched bound form schemas keyed by form item id. */
  boundForms: Record<string, FormSchema>;
  currentUserId: string;
  /** The collection's GPS accuracy requirement in metres, or null. */
  collectionAccuracyM?: number | null;
}

/**
 * One row in the field-mode template picker. Field Maps' equivalent
 * of an "editing template" -- a (layer, symbology class) pair that
 * can be added with one tap, with the categorical attribute already
 * pre-filled. Derived from each editable layer's MapLayer renderer
 * at runtime:
 *
 *   - simple renderer    -> one template per layer, no preset
 *                            attributes (color from the simple style)
 *   - unique-values      -> one template per category, presetAttributes
 *                            sets the renderer's `field` to the
 *                            category's `value` so the form opens
 *                            with that field already populated
 *   - class-breaks       -> not yet templated; collapses to one
 *                            "Add to this layer" template (numeric
 *                            ranges aren't classifications you'd
 *                            pre-fill at create time)
 */
interface FieldTemplate {
  /** Stable id, unique within the runtime. Used as React key + as the
   *  active-template handle. */
  id: string;
  layer: EditableLayer;
  /** Display label: "<class>" for unique-values, "<layer label>" for
   *  simple. */
  label: string;
  /** Subtitle shown beneath the label: layer name for unique-values
   *  templates, or the data_layer title for simple ones. */
  sublabel: string;
  /** Color swatch matching how this class renders on the map. */
  color: string;
  /** The map layer it adds to: the picker draws the same swatch as the
   *  Layers list. */
  mapLayer: MapLayer;
  /** One class of a unique-values layer: its swatch takes `color`. */
  isClass: boolean;
  /**
   * Attribute name -> value to pre-fill on add. Empty when the layer
   * uses a simple renderer; for unique-values, the renderer's `field`
   * is keyed to the category's value. The form modal merges these
   * into the FormRuntime's `initial` response.
   */
  presetAttributes: Record<string, string>;
}

/**
 * Field Maps Slice 3 runtime.
 *
 * Phone-friendly canvas around MapCanvas with the Field Maps drop-at-
 * crosshair workflow:
 *
 *   - The user taps "Add Feature" to open a template sheet listing
 *     every (editable layer, symbology class) pair derived from the
 *     bound map's renderers. Each row shows a colored swatch matching
 *     the layer's render style so the picker reads visually like the
 *     map itself.
 *   - Selecting a template arms add-mode: a centered crosshair
 *     reticle appears on the map, and the footer changes to show the
 *     chosen template plus an "Add at center" commit button. The
 *     user pans the map to position; "Add at center" drops a feature
 *     at the map's current center (or the GPS position, when
 *     available) and opens the form pre-filled with the template's
 *     presetAttributes.
 *   - Tapping an existing feature on an editable layer opens the
 *     form in edit mode regardless of armed state -- editing is
 *     always available; armed state only changes what tapping
 *     EMPTY map space does.
 *
 * Plus a session-local layer-visibility panel: collectors can toggle
 * layers off without modifying the bound map (toggles reset on next
 * deployment open, matching Field Maps' behaviour).
 *
 * Slice 2 (#193) shipped the canvas + form modal + tap-to-edit /
 * tap-to-add. Slice 3 (#195) replaces the dropdown picker with the
 * symbology-driven template sheet, switches the gesture to drop-at-
 * crosshair, and adds the layer toggle. Offline / sync remain Slice
 * 4-5 territory; line + polygon draw still need a multi-step gesture
 * and ride along with terra-draw integration.
 */
export function FieldRuntime({
  dataCollectionId,
  title,
  mapData,
  mapId,
  mapTitle,
  basemaps,
  editableLayers,
  pickLists,
  boundForms,
  currentUserId,
  collectionAccuracyM = null,
}: Props) {
  const gpsReq = useGpsRequirement(dataCollectionId, collectionAccuracyM);
  // Where the back arrow goes. Defaults to the deployment's item
  // detail page (admin / desktop flow); when the user came from the
  // /field catalog, we honor that with ?from=field on the deep link.
  // Persisted to sessionStorage so subsequent in-app nav within the
  // runtime (e.g. Add Layer dialog reopening this page) keeps the
  // mobile-correct destination instead of falling back to item-
  // detail. Cleared on next visit when ?from is absent.
  const searchParams = useSearchParams();
  const fromParam = searchParams?.get('from') ?? null;
  // Starts at the value the server rendered, then resolves against
  // sessionStorage on the client. Two reasons it is not a useMemo any
  // more: a memo that writes to sessionStorage is a side effect in
  // render, which StrictMode runs twice; and reading storage during
  // render returned a different href than the server had emitted,
  // which is a hydration mismatch on every deep link that carried a
  // stored destination.
  const [backHref, setBackHref] = useState(`/items/${dataCollectionId}`);
  useEffect(() => {
    const key = `gratis:field:back:${dataCollectionId}`;
    if (fromParam === 'field') {
      try {
        window.sessionStorage.setItem(key, '/field');
      } catch {
        /* private browsing etc; best effort */
      }
      setBackHref('/field');
      return;
    }
    try {
      const stored = window.sessionStorage.getItem(key);
      if (stored) {
        setBackHref(stored);
        return;
      }
    } catch {
      /* ignore */
    }
    setBackHref(`/items/${dataCollectionId}`);
  }, [dataCollectionId, fromParam]);

  // Whether the template-picker bottom sheet is open.
  const [pickerOpen, setPickerOpen] = useState(false);

  // Layer-toggle panel state. Visibility overrides keyed by MapLayer.id
  // (NOT the v3 sublayer key). Session-local: toggling a layer off
  // hides it for this open of the deployment but doesn't touch the
  // bound map item. Reopening the deployment shows the original
  // visibility from MapData. Matches Field Maps.
  const [layerPanelOpen, setLayerPanelOpen] = useState(false);
  const [hiddenLayerIds, setHiddenLayerIds] = useState<Set<string>>(
    () => new Set(),
  );
  // #249.11: address search collapses to a single icon by default.
  // Per-request: search isn't used often enough to justify the persistent
  // bar at the top of the canvas, and on iPhone it overlapped MapLibre's
  // top-right zoom controls. Tapping the magnifier expands an input;
  // tapping the X collapses it again.
  const [searchExpanded, setSearchExpanded] = useState(false);
  // Which side the thumb controls (+ and Locate) sit on (#772). Read
  // after mount: localStorage does not exist during server render.
  const [handedness, setHandedness] = useState<Handedness>('right');
  useEffect(() => {
    setHandedness(readHandedness(window.localStorage));
  }, []);
  const changeHandedness = useCallback((next: Handedness) => {
    setHandedness(next);
    writeHandedness(window.localStorage, next);
  }, []);
  const thumbSide = handedness === 'left' ? 'left-3' : 'right-3';

  // #249.16 / #253: Field-Maps-style feature popup state. Both shapes
  // live in ./field-surfaces now; declaring them in this function body
  // is what forced FieldFeaturePopupSheet to type its props `unknown`
  // and cast back, and what left the same hit shape written out five
  // times.
  const [featureSheet, setFeatureSheet] = useState<FeatureSheetState>(null);
  // Opens the feature list for everything on screen; set while the map
  // is inspectable, null otherwise.
  const recordsInViewRef = useRef<(() => void) | null>(null);

  const [formModal, setFormModal] = useState<FormModalState>(null);

  // "Navigate to feature": a live distance and arrow, no routing.
  const [navTarget, setNavTarget] = useState<{
    geometry: GeoJSON.Geometry;
    title: string;
  } | null>(null);

  // False once the runtime unmounts. Several long async paths (the
  // sync run, the deployment load, the download) resolve after a
  // collector has navigated away, and setting state then is both a
  // React warning and a way to resurrect a screen they have left.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const canvasRef = useRef<MapCanvasHandle | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  // Bumped on each popup Edit so a slow record read cannot open a
  // form after a newer Edit tap.
  const editLoadTokenRef = useRef(0);
  // GPS state (Phase A). Hook owns the watch lifecycle and follow-mode
  // toggle; marker handle paints the dot + accuracy ring on the map and
  // is created on first map-ready. The two are intentionally
  // decoupled: the hook updates the marker only when the map has
  // mounted (the GPS dot doesn't need to render before the map does).
  const gps = useGeolocation();
  const gpsMarkerRef = useRef<GpsMarkerHandle | null>(null);
  // Temporary preview marker shown while the add-form is open. Held
  // by ref (not state) so we don't re-render the whole canvas when
  // the marker comes and goes; maplibre's Marker primitive plants
  // an HTML node directly. Cleared on form close (cancel OR save).
  const pendingMarkerRef = useRef<maplibregl.Marker | null>(null);
  // The live map as state, for the centre pin's listeners, which must
  // re-run when the map appears or is replaced.
  const [liveMap, setLiveMap] = useState<maplibregl.Map | null>(null);
  // The centre pin sits on something it would snap to.
  const [pinSnapped, setPinSnapped] = useState(false);

  const clearPendingMarker = useCallback(() => {
    if (pendingMarkerRef.current) {
      pendingMarkerRef.current.remove();
      pendingMarkerRef.current = null;
    }
  }, []);

  // Snap new points and vertices onto the features already on the map.
  // On by default; the choice (the ⋮ menu) is kept on this device.
  const [snapping, setSnapping] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(SNAPPING_STORAGE_KEY) !== 'off';
    } catch {
      return true;
    }
  });
  const toggleSnapping = useCallback(() => {
    setSnapping((on) => {
      try {
        window.localStorage.setItem(SNAPPING_STORAGE_KEY, on ? 'off' : 'on');
      } catch {
        /* private mode: the choice lasts for this visit */
      }
      return !on;
    });
  }, []);

  // #273: the vertices of the line or polygon whose add form is open.
  // The centre pin adds them (Add vertex), and a live preview line /
  // ring renders on the map. Empty when no such form is open.
  const [pendingVertices, setPendingVertices] = useState<
    Array<[number, number]>
  >([]);
  // Per-vertex MapLibre Markers so each tap leaves a visible dot at
  // its actual position. Held by ref so React doesn't churn on
  // every push; the UI vertex count reads from `pendingVertices`.
  const vertexMarkersRef = useRef<maplibregl.Marker[]>([]);
  // GeoJSON source id used by the live preview line / ring. The
  // source is added lazily on the first vertex push (we can't add
  // it before the map is ready) and removed on cancel / finish.
  const PENDING_GEOM_SRC = 'gratis-pending-geom';
  const PENDING_GEOM_LINE_LAYER = 'gratis-pending-geom-line';
  const PENDING_GEOM_FILL_LAYER = 'gratis-pending-geom-fill';

  /**
   * Clear every vertex marker, the preview source/layers, and the
   * accumulated coordinates. Used by Cancel and after a successful
   * Finish.
   */
  const clearVertices = useCallback(() => {
    for (const m of vertexMarkersRef.current) {
      try {
        m.remove();
      } catch {
        /* maplibre is forgiving here; ignore */
      }
    }
    vertexMarkersRef.current = [];
    const map = mapRef.current;
    if (map) {
      try {
        if (map.getLayer(PENDING_GEOM_FILL_LAYER)) {
          map.removeLayer(PENDING_GEOM_FILL_LAYER);
        }
        if (map.getLayer(PENDING_GEOM_LINE_LAYER)) {
          map.removeLayer(PENDING_GEOM_LINE_LAYER);
        }
        if (map.getSource(PENDING_GEOM_SRC)) {
          map.removeSource(PENDING_GEOM_SRC);
        }
      } catch {
        /* style may be in flight on basemap swap; safe to skip */
      }
    }
    setPendingVertices([]);
  }, []);

  /**
   * Update (or create) the live preview line/ring on the map from
   * the current vertex array + the in-progress template. Called on
   * each push / undo so the worker sees what they're drawing as
   * they tap.
   *
   * The source always carries a Polygon feature (with a closed ring)
   * for polygon templates and a LineString for line templates.
   * Both layer types tolerate sparse vertex counts (an open
   * 2-vertex polygon ring still renders as a triangle stub once we
   * close it). Below 2 vertices we tear the source down -- a single
   * marker is enough visual context.
   */
  const refreshPreviewGeom = useCallback(
    (verts: Array<[number, number]>, color: string, isPolygon: boolean) => {
      const map = mapRef.current;
      if (!map) return;
      const tearDown = () => {
        try {
          if (map.getLayer(PENDING_GEOM_FILL_LAYER)) {
            map.removeLayer(PENDING_GEOM_FILL_LAYER);
          }
          if (map.getLayer(PENDING_GEOM_LINE_LAYER)) {
            map.removeLayer(PENDING_GEOM_LINE_LAYER);
          }
          if (map.getSource(PENDING_GEOM_SRC)) {
            map.removeSource(PENDING_GEOM_SRC);
          }
        } catch {
          /* style may be in flight on basemap swap; safe to skip */
        }
      };
      if (verts.length < 2) {
        tearDown();
        return;
      }
      const data: GeoJSON.Feature = isPolygon
        ? {
            type: 'Feature',
            properties: {},
            geometry: {
              type: 'Polygon',
              coordinates: [[...verts, verts[0]!]],
            },
          }
        : {
            type: 'Feature',
            properties: {},
            geometry: {
              type: 'LineString',
              coordinates: verts,
            },
          };
      const existing = map.getSource(PENDING_GEOM_SRC) as
        | maplibregl.GeoJSONSource
        | undefined;
      if (existing) {
        existing.setData(data);
        return;
      }
      map.addSource(PENDING_GEOM_SRC, { type: 'geojson', data });
      if (isPolygon) {
        // Translucent fill underneath the dashed line so the
        // worker sees the area they're enclosing. Light enough
        // that the basemap stays legible.
        map.addLayer({
          id: PENDING_GEOM_FILL_LAYER,
          type: 'fill',
          source: PENDING_GEOM_SRC,
          paint: {
            'fill-color': color,
            'fill-opacity': 0.15,
          },
        });
      }
      map.addLayer({
        id: PENDING_GEOM_LINE_LAYER,
        type: 'line',
        source: PENDING_GEOM_SRC,
        paint: {
          'line-color': color,
          'line-width': 3,
          'line-dasharray': [2, 1.5],
        },
      });
    },
    [],
  );

  // Connectivity. One source for the whole runtime; see
  // lib/use-is-online. This used to be a useState(true) whose comment
  // described an initialiser that was not there, so an offline boot
  // rendered its first pass in online mode.
  const isOnline = useIsOnline();

  // Tier 4 beacon: post a queue manifest on mount so the admin view
  // sees a fresh row every time a worker opens the runtime. The
  // helper is throttled internally; subsequent calls (after sync, on
  // online-flip) won't double-post inside the same window. See
  // docs/field-offline-areas.md.
  useEffect(() => {
    if (!isOnlineNow()) return;
    void postQueueManifestThrottled(currentUserId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Cached-deployment manifest. Loaded once on mount; refreshed
  // after a successful download. Drives the "cached on <date>" pill
  // and the offline-data substitution path below.
  const [cachedDeployment, setCachedDeployment] =
    useState<CachedDeployment | null>(null);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const d = await getDeployment(dataCollectionId);
        if (!cancelled) setCachedDeployment(d);
      } catch {
        /* IndexedDB unavailable (private mode + Safari pre-15.4):
           swallow; the runtime stays online-only without surfacing
           an error. */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [dataCollectionId]);

  // Offline feature substitution. When the user is offline AND we
  // have a cached manifest, swap each editable data-layer source
  // for an inline GeoJSON FeatureCollection sourced from IndexedDB.
  // MapCanvas already handles `geojson-inline` natively, so the
  // canvas renders cached features without any service-worker
  // interception path. Loaded asynchronously per layer; results
  // are keyed by `<itemId>:<layerKey>`.
  const [offlineFeatures, setOfflineFeatures] = useState<
    Record<string, GeoJSON.FeatureCollection>
  >({});
  // Slice 5 state: declared early so the offlineFeatures useEffect
  // can list it as a dep (and re-read after offline writes / sync).
  // The runSync callback + auto-sync effect that consume these live
  // further down with the other Slice 5 logic.
  const [offlineWriteCounter, setOfflineWriteCounter] = useState(0);
  const [queueCount, setQueueCount] = useState(0);
  // Rows the server refused deterministically. Not part of queueCount:
  // the sync chip promises "tap to send", and these will not send.
  const [rejectedRecords, setRejectedRecords] = useState<QueueRecord[]>([]);
  // Unsynced rows and files a DIFFERENT account left on this device.
  // Never in queueCount (this account cannot send them) and never in
  // the rejected list (not this account's to retry or discard), but
  // "Remove from device" destroys them along with everything else, so
  // that warning has to count them.
  const [parkedForOthers, setParkedForOthers] = useState(0);
  const [rejectedOpen, setRejectedOpen] = useState(false);
  const [syncProblemOpen, setSyncProblemOpen] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [lastSyncResult, setLastSyncResult] = useState<SyncResult | null>(null);
  useEffect(() => {
    if (isOnline || !cachedDeployment) {
      // Online: don't bother loading inline data. The MapCanvas
      // will keep fetching the URL-backed source.
      setOfflineFeatures({});
      return;
    }
    let cancelled = false;
    void (async () => {
      const out: Record<string, GeoJSON.FeatureCollection> = {};
      for (const layer of editableLayers) {
        try {
          const features = await listFeaturesForLayer(
            dataCollectionId,
            layer.dataLayerId,
            layer.layerKey,
          );
          out[`${layer.dataLayerId}:${layer.layerKey}`] = {
            type: 'FeatureCollection',
            features,
          };
        } catch {
          /* missing per-layer cache: leave undefined; MapCanvas
             will render an empty source for that layer offline */
        }
      }
      if (!cancelled) setOfflineFeatures(out);
    })();
    return () => {
      cancelled = true;
    };
  }, [
    isOnline,
    cachedDeployment,
    editableLayers,
    dataCollectionId,
    // Slice 5: re-read after every offline write so the new / updated
    // feature appears on the map without a manual reload. Same dep
    // shape works for sync completion (the runner bumps the counter).
    offlineWriteCounter,
  ]);

  // Field-mode basemap override (#223.8). Per-session selection
  // surfaced via the layer list's basemap chip. null = honor the
  // map item's authored basemap; otherwise the override id wins
  // and effectiveMapData injects it at render time. Resets on
  // navigation away (state lives on the runtime), so a new field
  // session falls back to the authored basemap until the user
  // picks one again.
  const [basemapOverrideId, setBasemapOverrideId] = useState<string | null>(
    null,
  );

  // Effective MapData: visibility overrides + offline source
  // substitution + per-session basemap swap. Each transform composes:
  // visibility (off when hiddenLayerIds includes the layer),
  // offline substitution (when offline + cached + the source has an
  // inline FC available), and basemap (when the user has picked one
  // via the layer panel chip).
  // Cached layers as sources for offline expression fields.
  const offlineSources = useMemo(() => {
    const out = new Map<string, OfflineSource>();
    for (const l of editableLayers) {
      out.set(`${l.dataLayerId}:${l.layerKey}`, offlineSourceFor(l, offlineFeatures, editableLayers));
    }
    return out;
  }, [editableLayers, offlineFeatures]);
  const deviceTimeZone = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', []);

  const effectiveMapData = useMemo<MapData>(() => {
    const offlineActive = !isOnline && Object.keys(offlineFeatures).length > 0;
    const basemapOverride =
      basemapOverrideId && basemapOverrideId !== mapData.basemap
        ? basemapOverrideId
        : null;
    if (hiddenLayerIds.size === 0 && !offlineActive && !basemapOverride) {
      return mapData;
    }
    return {
      ...mapData,
      ...(basemapOverride ? { basemap: basemapOverride } : {}),
      layers: mapData.layers.map((l) => {
        let next: MapLayer = l;
        if (hiddenLayerIds.has(l.id)) {
          next = { ...next, visible: false };
        }
        if (offlineActive && next.source?.kind === 'data-layer') {
          // The cache is keyed by the resolved sublayer, which a legacy
          // map source without a layerKey only names through
          // resolveEditableLayer. Fall back to the raw key for
          // single-table layers that are not editable here.
          const resolved = resolveEditableLayer(editableLayers, next.source);
          const fc =
            (resolved
              ? offlineFeatures[`${next.source.itemId}:${resolved.layerKey}`]
              : undefined) ??
            offlineFeatures[`${next.source.itemId}:${next.source.layerKey ?? ''}`];
          if (fc) {
            // Expression fields come from the server's tiles online;
            // offline they are worked out here from the cache.
            const own = resolved ?? undefined;
            const withExpr =
              own && (next.expressions?.length ?? 0) > 0
                ? applyOfflineExpressionFields(
                    next,
                    fc,
                    offlineSourceFor(own, offlineFeatures, editableLayers),
                    offlineSources,
                    deviceTimeZone,
                  )
                : fc;
            next = {
              ...next,
              source: { kind: 'geojson-inline', geojson: withExpr },
            };
          }
          // If no cached FC, fall through to the original source.
          // It'll fail to fetch offline, but MapCanvas tolerates
          // that (empty source) and the user sees an empty layer
          // rather than a broken canvas.
        }
        return next;
      }),
    };
  }, [
    mapData,
    hiddenLayerIds,
    isOnline,
    offlineFeatures,
    basemapOverrideId,
    editableLayers,
    offlineSources,
    deviceTimeZone,
  ]);

  // What the canvas draws: no table sublayers (a related table such as
  // inspections). They have no geometry and no tiles, and handing them
  // to the canvas only made it ask for their TileJSON and get a 404.
  const canvasMapData = useMemo<MapData>(() => {
    const tables = new Set(
      effectiveMapData.layers
        .filter((l) => {
          if (l.source?.kind !== 'data-layer' || !l.source.layerKey) return false;
          const e = resolveEditableLayer(editableLayers, l.source);
          return e !== undefined && e.geometryType === null;
        })
        .map((l) => l.id),
    );
    // Labels never draw smaller than the field floor (sun, gloves, old eyes).
    return {
      ...effectiveMapData,
      layers: effectiveMapData.layers
        .filter((l) => !tables.has(l.id))
        .map((l) => (l.labels ? { ...l, labels: withFieldLabelFloor(l.labels) } : l)),
    };
  }, [effectiveMapData, editableLayers]);

  // Effective pickLists. When offline, pick from IndexedDB instead of
  // the prop so newly-added pick lists from the download cache work.
  const [offlinePickLists, setOfflinePickLists] =
    useState<Record<string, PickListData>>({});
  useEffect(() => {
    if (isOnline || !cachedDeployment) {
      setOfflinePickLists({});
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const cached = await listPickListsForDeployment(dataCollectionId);
        if (!cancelled) setOfflinePickLists(cached);
      } catch {
        /* swallow */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isOnline, cachedDeployment, dataCollectionId]);
  const effectivePickLists = useMemo(
    () => (isOnline ? pickLists : { ...pickLists, ...offlinePickLists }),
    [isOnline, pickLists, offlinePickLists],
  );

  // Download flow state. Null = no active download; non-null = in
  // progress. The progress object is rendered in a small modal so
  // the user sees per-layer status as the run completes.
  const [downloadProgress, setDownloadProgress] =
    useState<DownloadProgress | null>(null);

  // Hold off a service worker update reload while the collector has
  // something to lose. A deploy landing mid-form would otherwise
  // reload the tab and take the entry with it, and mid-download it
  // would abandon a partly-warmed cache. See lib/sw-update-guard.
  //
  // Two effects, each keyed on a BOOLEAN, on purpose. One effect keyed
  // on `formModal` itself re-ran on every change to the modal object
  // (the collector moving the point, say), and each re-run is a
  // release-then-hold; a download finishing while a form was open
  // released the download's hold and, because the single effect
  // picked one reason, the form's as well. The guard now defers its
  // idle notice past a same-tick re-hold, but the truthful fix is not
  // to churn the hold in the first place.
  const formOpen = formModal !== null;
  useEffect(() => {
    if (!formOpen) return;
    return holdReload('field-form-open');
  }, [formOpen]);
  const downloadRunning =
    downloadProgress !== null &&
    downloadProgress.phase !== 'done' &&
    downloadProgress.phase !== 'failed';
  useEffect(() => {
    if (!downloadRunning) return;
    return holdReload('field-download');
  }, [downloadRunning]);

  // Slice 5 (queue + sync; see docs/field-offline-recovery.md).
  // State declarations are higher up next to offlineFeatures so the
  // useEffect there can include them as deps. The pieces below own
  // the runner + auto-sync wiring.
  // Throttle handle so back-to-back online/offline flips (Wi-Fi
  // flapping while a worker walks past a building corner) don't
  // schedule N parallel syncs.
  const lastSyncAttemptRef = useRef<number>(0);

  // Refresh the queue count whenever something might have changed it:
  // an offline write added a record, a sync run drained records, the
  // user re-opened the page after an offline session. Polling the
  // queue store on these dep changes is cheap (the read is keyed by
  // deployment) and avoids a separate event bus.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        // This account's rows. Whatever another account parked here is
        // counted separately below, for the one action that touches it.
        const records = await listQueue(dataCollectionId, currentUserId);
        if (cancelled) return;
        // Photos count. A record whose photograph is still on the
        // phone is not synced in any sense the collector cares about,
        // and after an online save that uploaded the row but not the
        // file there is no queue row to speak for it at all.
        const files = await listPendingBlobs(dataCollectionId, currentUserId);
        if (cancelled) return;
        setQueueCount(
          records.filter((r) => r.syncStatus !== 'rejected').length +
            files.length,
        );
        const rejected = await listRejected(dataCollectionId, currentUserId);
        if (cancelled) return;
        setRejectedRecords(rejected);
        const everyRow = await listQueueAllOwners(dataCollectionId);
        const everyFile = await listPendingBlobsAllOwners(dataCollectionId);
        if (cancelled) return;
        setParkedForOthers(
          everyRow.length - records.length + (everyFile.length - files.length),
        );
      } catch {
        // IndexedDB refused (private mode, another tab holding an
        // upgrade). The badge keeps its last value rather than the
        // whole runtime failing on a counter; the drains surface any
        // real problem. Previously this threw into an unhandled
        // rejection, and a run of it could also land after unmount.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [dataCollectionId, currentUserId, offlineWriteCounter, lastSyncResult]);

  const t = useT();
  const confirm = useConfirm();

  // The actual sync runner. Wrapped in a callback so both the
  // online-flip auto-trigger and the manual button share the same
  // path (and so the throttle ref is honoured uniformly).
  const runSync = useCallback(
    async (reason: 'auto' | 'manual') => {
      // 5-second throttle: the network can flap on/off many times in
      // quick succession at the edge of coverage. We don't want to
      // start a fresh sync each flip; the second flip's records will
      // be picked up by the running sync's queue read.
      const now = Date.now();
      if (reason === 'auto' && now - lastSyncAttemptRef.current < 5000) {
        return;
      }
      lastSyncAttemptRef.current = now;
      setSyncing(true);
      try {
        // A person pressing "Sync now" skips the retry backoff. They
        // are watching, and a button that declines to do anything
        // because a ladder they cannot see says "not yet" reads as
        // broken. Automatic runs leave the ladder in place.
        const result = await syncQueue(dataCollectionId, {
          currentUserId,
          manual: reason === 'manual',
        });
        if (!mountedRef.current) return;
        setLastSyncResult(result);
        // After a successful sync the live API reflects the queued
        // edits; refresh every editable layer's source so the user
        // sees the post-sync state on the map. Skip when offline (the
        // refresh would 500). The bump to offlineWriteCounter also
        // forces the cached-features read to re-run, which keeps the
        // offline GeoJSON path consistent if the user goes back
        // offline immediately after.
        if (isOnlineNow()) {
          for (const ml of mapData.layers ?? []) {
            const source = ml.source;
            if (source?.kind !== 'data-layer') continue;
            canvasRef.current?.refreshLayerSource(ml.id);
          }
        }
        setOfflineWriteCounter((n) => n + 1);
        // Beacon after every sync run so the admin view's row
        // reflects the post-sync queue depth (often zero, which is
        // exactly the signal admins want to see). Throttled, so the
        // mount-time + sync-time + online-flip beacons coalesce.
        void postQueueManifestThrottled(currentUserId);
      } catch (err) {
        // syncQueue isolates each record, so reaching here means the
        // queue read itself failed (IndexedDB refused, private mode).
        // Callers fire this with `void`, so without a catch it lands
        // as an unhandled rejection and the user sees nothing.
        if (mountedRef.current) {
          setLastSyncResult({
            processed: 0,
            synced: 0,
            failed: 0,
            rejected: 0,
            remaining: 0,
            errors: [
              {
                recordId: '',
                op: 'update',
                layerLabel: '',
                reason:
                  err instanceof Error && err.message
                    ? { code: 'sync.unexpected', params: { error: err.message } }
                    : { code: 'sync.queueReadFailed' },
                terminal: false,
              },
            ],
          });
        }
      } finally {
        if (mountedRef.current) setSyncing(false);
      }
    },
    [dataCollectionId, currentUserId, mapData.layers],
  );

  /**
   * Put the work from a saved copy (made on a phone that could not
   * send it) back in this account's queue, then send it the normal
   * way. Records already on the server are skipped there by their
   * global id, so importing the same file twice adds nothing.
   * Returns a one-line result for the menu.
   */
  async function importSavedCopy(file: File): Promise<string> {
    let work;
    try {
      work = await readRecoveredWork(file, dataCollectionId);
    } catch (err) {
      return err instanceof Error && err.message === 'wrong-collection'
        ? t('fieldOffline.importWrongCollection')
        : t('fieldOffline.importNotACopy');
    }
    try {
      await queueRecoveredWork(work);
    } catch {
      return t('fieldOffline.importFailed');
    }
    return t('fieldOffline.importDone', {
      records: work.edits.length,
      files: work.files.length,
      skipped: work.skipped + work.leftOut,
    });
  }

  async function queueRecoveredWork(work: Awaited<ReturnType<typeof readRecoveredWork>>): Promise<void> {
    for (const e of work.edits) {
      await enqueueEdit({
        dataCollectionId,
        op: e.op,
        dataLayerId: e.dataLayerId,
        layerKey: e.layerKey,
        globalId: e.globalId,
        geometry: e.geometry,
        properties: e.properties,
        schemaHash: e.schemaHash,
        ownerUserId: currentUserId,
        ...(e.baseObservationId ? { baseObservationId: e.baseObservationId } : {}),
        // The phone may have sent it before the file was made.
        mayHaveReachedServer: true,
      });
    }
    for (const f of work.files) {
      await putPendingBlob({
        blobId: newUuid(),
        dataCollectionId,
        dataLayerId: f.dataLayerId,
        layerKey: f.layerKey,
        globalId: f.globalId,
        fileName: f.fileName,
        mimeType: f.mimeType,
        sizeBytes: f.blob.size,
        blob: f.blob,
        capturedAt: f.capturedAt,
        ownerUserId: currentUserId,
      });
    }
    setOfflineWriteCounter((n) => n + 1);
    void runSync('manual');
  }

  async function saveUnsyncedCopy(): Promise<void> {
    const records = await listQueue(dataCollectionId, currentUserId);
    const blobs = await listPendingBlobs(dataCollectionId, currentUserId);
    const { filename, bytes } = await buildOfflineRecoveryZip({
      dataCollectionId,
      deploymentTitle: title,
      userId: currentUserId,
      exportedAt: new Date().toISOString(),
      records,
      blobs,
    });
    const copy = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(copy).set(bytes);
    const file = new Blob([copy], { type: 'application/zip' });
    const url = URL.createObjectURL(file);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    // Revoking in the same tick can cancel the download on mobile
    // Safari, and this menu is mostly used on phones. Free it later.
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  // Auto-sync when isOnline flips from false -> true.
  const wasOnlineRef = useRef(isOnline);
  useEffect(() => {
    if (!wasOnlineRef.current && isOnline) {
      void runSync('auto');
    }
    wasOnlineRef.current = isOnline;
  }, [isOnline, runSync]);

  // And once when the runtime opens with signal and edits are already
  // waiting: queued in an earlier session, then the PWA was closed or
  // evicted. The flip above never fires for a boot that is already
  // online, and on iOS and Firefox there is no Background Sync to
  // cover it. Gated on a cheap count so an empty queue does not
  // trigger a sync and a refresh of every layer.
  const bootSyncDoneRef = useRef(false);
  useEffect(() => {
    if (bootSyncDoneRef.current || !isOnline || !currentUserId) return;
    bootSyncDoneRef.current = true;
    void countUnsyncedEdits(currentUserId)
      .then((n) => {
        if (n > 0 && mountedRef.current) void runSync('auto');
      })
      .catch(() => {
        /* no IndexedDB: nothing could have been queued */
      });
  }, [isOnline, currentUserId, runSync]);

  // Slice 6 (persistence floor; see docs/field-offline-areas.md):
  // surface whether the browser will keep our IndexedDB across
  // disk-pressure events, and how much storage we're using vs the
  // origin's quota. Both are read on mount and refreshed whenever
  // the cached deployment changes (downloads + cache writes shift
  // usage). The persistence prompt itself fires inside startDownload
  // so the user sees it as a follow-up to the click, not a cold
  // landing ambush.
  const [persistentState, setPersistentState] = useState<
    'unknown' | 'persistent' | 'best-effort'
  >('unknown');
  const [storage, setStorage] = useState<StorageEstimate | null>(null);
  // Lets the user stop a download. Held in a ref rather than state
  // because the modal's Cancel needs the CURRENT controller, and a
  // state update would hand it whichever one the closure captured.
  const downloadAbortRef = useRef<AbortController | null>(null);
  // "Is a download already running", as a ref rather than derived from
  // downloadProgress. startDownload read the progress state for this,
  // which put downloadProgress in its dependency array, which rebuilt
  // the callback on every progress tick of the very download it was
  // guarding. It also could not stop a double tap: the guard runs
  // before the abort controller exists, so two taps in the gap both
  // passed. Set synchronously at entry, cleared on every exit.
  const downloadRunningRef = useRef(false);
  // #71: prepared offline basemaps for this deployment. Held at this
  // level because two places need it: the layer panel renders the
  // download row, and MapCanvas takes the resulting style.
  const offlineBasemap = useOfflineBasemap(dataCollectionId);
  // Mirrored into a ref, and startDownload reads the ref rather than
  // the value it captured. The dep array below lists this too, but
  // belt and braces on purpose: the areas arrive from the network
  // after first render, so a callback memoized without them warms a
  // million tiles instead of fetching one file, and the two download
  // buttons then disagree depending on which the user pressed first.
  // A future edit that trims the dep array must not be able to bring
  // that back.
  const offlineBasemapRef = useRef(offlineBasemap);
  offlineBasemapRef.current = offlineBasemap;
  // Slice 10 polish: tile-cache breakdown surfaced separately from
  // total IndexedDB usage so a user can answer "what's eating my
  // quota" without guessing. Null = no SW (dev mode, browsers
  // without SW support); the panel hides the row in that case.
  const [tileCache, setTileCache] = useState<{
    count: number;
    bytes: number;
  } | null>(null);
  // #272: per-download tile zoom range. Defaults to the global
  // [12, 19] from the offline-tile-warmer (the deepest most
  // basemap providers serve), but the layer panel exposes a
  // pair of pickers so a worker can shrink to [12, 17] for a
  // faster smaller cache or push to [12, 22] when their basemap
  // supports it. Persisted as session state -- the next visit to
  // this deployment defaults back to [12, 19] until the user
  // adjusts again.
  const [tileZoomMin, setTileZoomMin] = useState<number>(12);
  const [tileZoomMax, setTileZoomMax] = useState<number>(19);
  useEffect(() => {
    void (async () => {
      const [persisted, est, tiles] = await Promise.all([
        isPersistent(),
        estimateStorage(),
        readTileCacheStats(),
      ]);
      setPersistentState(persisted ? 'persistent' : 'best-effort');
      setStorage(est);
      setTileCache(tiles);
    })();
  }, [cachedDeployment]);

  // Refresh tile-cache stats on demand (after download, after
  // clear). Wrapped as a callback so the LayerVisibilityPanel can
  // call it from its "Clear tiles" affordance.
  const refreshTileCacheStats = useCallback(async () => {
    const tiles = await readTileCacheStats();
    setTileCache(tiles);
    const est = await estimateStorage();
    setStorage(est);
  }, []);

  const startDownload = useCallback(async () => {
    if (downloadRunningRef.current) return; // already running
    downloadRunningRef.current = true;
    // Slice 6 step 1: ask the browser to mark our origin's storage
    // as "important" before any bytes land in IndexedDB. The prompt
    // reads as natural follow-up to the user's Download click; if
    // they deny, the download still proceeds, just with reduced
    // resilience. Sets persistentState immediately so the badge in
    // the header reflects the user's choice without a refresh.
    const persistResult = await requestPersistentStorage();
    setPersistentState(persistResult.persistent ? 'persistent' : 'best-effort');

    // Refresh the persisted storage gauge so the LayerVisibilityPanel
    // reflects the post-prompt state immediately.
    void estimateStorage().then(setStorage);

    // The pre-flight quota check runs BELOW, once the download input
    // exists, because the input is what determines the size. It used
    // to run here against `layers * 50 * 800 + 5 MB`, which left out
    // tiles entirely: the same run could hand the warmer a bbox worth
    // up to 200,000 tiles, so the guard compared a few hundred
    // kilobytes against a download of several gigabytes and waved it
    // through. Tiles usually dominate, so the guard could not refuse
    // the downloads it exists to refuse.

    // Collect every pick-list id the deployment will need offline.
    // Two surfaces reference picklists, and we have to walk both:
    //
    //   1. Layer field domains: a feature field with a coded-value-
    //      ref domain points at a pick_list item id directly. The
    //      auto-generated form path consumes this when no bound
    //      form is configured.
    //   2. Bound form questions: a select-one question can carry
    //      its own pickListId (form-schema/index.ts), which the
    //      bound form designer may set independently of the layer
    //      field's domain. Skipping this surface is what made the
    //      first offline download report 0 picklists when the
    //      bound form actually referenced one.
    //
    // De-duped by the Set; downloadDeployment fetches each id once.
    const pickListIdSet = new Set<string>();
    for (const l of editableLayers) {
      for (const f of l.fields) {
        if (f.domain && f.domain.type === 'coded-value-ref') {
          pickListIdSet.add(f.domain.pickListItemId);
        }
      }
    }
    // Walk every bound form's questions for question-level
    // pickListId references. The form schema is a tree of
    // questions / groups / repeats so we recurse with a stack.
    const formStack: unknown[] = Object.values(boundForms);
    while (formStack.length > 0) {
      const node = formStack.pop();
      if (!node || typeof node !== 'object') continue;
      const obj = node as Record<string, unknown>;
      // QuestionBase has pickListId on select-one / select-many.
      // Group / repeat nodes don't, but we still recurse into
      // their .questions array.
      if (typeof obj.pickListId === 'string' && obj.pickListId.length > 0) {
        pickListIdSet.add(obj.pickListId);
      }
      const children = obj.questions;
      if (Array.isArray(children)) {
        for (const c of children) formStack.push(c);
      }
    }
    // Pick lists that layer rules read by name (a species list that fills
    // the common name). The server says which list each name means, as the
    // layer's owner, and the download keeps each under the layer and name
    // so a rule finds it with no signal.
    const pickListRuleKeys: Record<string, string[]> = {};
    const ruleItems = new Set<string>();
    for (const l of editableLayers) if (pickListNamesFor(l.rules).length > 0) ruleItems.add(l.dataLayerId);
    for (const itemId of ruleItems) {
      try {
        const res = await fetch(`/api/portal/items/${itemId}/rule-lists`);
        if (!res.ok) continue;
        const { lists } = (await res.json()) as { lists?: Record<string, Record<string, string | null>> };
        for (const [layerKey, layerLists] of Object.entries(lists ?? {})) {
          for (const [name, id] of Object.entries(layerLists)) {
            if (!id) continue;
            pickListIdSet.add(id);
            (pickListRuleKeys[id] ??= []).push(ruleListKey(itemId, layerKey, name));
          }
        }
      } catch {
        // The download goes on; those rules then run at sync on the server.
      }
    }
    const downloadLayers: DownloadLayer[] = editableLayers.map((l) => {
      const out: DownloadLayer = {
        dataLayerId: l.dataLayerId,
        layerKey: l.layerKey,
        layerLabel: l.layerLabel,
        fields: l.fields,
      };
      if (l.boundFormItemId) out.boundFormItemId = l.boundFormItemId;
      return out;
    });
    // Slice 10: collect tile URL templates from the currently
    // rendered basemap and any raster/vector overlay sources. Read
    // them off the live MapLibre style rather than parsing the
    // basemap config -- that way we cover whatever basemap variant,
    // provider, or proxy URL is actually in use, including stuff
    // we'll add later (vector tile sources, ArcGIS rest tile URLs).
    // Bbox: use the current viewport for v1. The cached deployment
    // bbox would be more durable, but field workers download for
    // "where I am right now," which the viewport captures naturally.
    const tileUrlTemplates = collectTileTemplates(mapRef.current);
    const viewportBbox = mapRef.current
      ? (() => {
          const b = mapRef.current.getBounds();
          return [
            b.getWest(),
            b.getSouth(),
            b.getEast(),
            b.getNorth(),
          ] as [number, number, number, number];
        })()
      : undefined;
    // #71: prepared areas beat warming tiles. The author declared
    // where the crews work; that is a better answer than the
    // viewport, and it is a handful of single-file downloads instead
    // of a million tile fetches. ALL ready areas download, so a
    // deployment split into crew areas works from either end.
    const preparedAreas = offlineBasemapRef.current.areas
      .filter((a) => a.current)
      .map((a) => ({ areaId: a.area.id, packageId: a.current!.id }));
    // Nothing prepared by the owner: ask the portal to build the map for
    // the box on screen, the same one-step download as the phone apps.
    // The old way (warming tiles one by one) is refused by most
    // providers, so it stays only as the fallback when the portal says
    // no (collectors may not choose areas) or cannot build it.
    let personalArea: { areaId: string; packageId: string } | null = null;
    if (preparedAreas.length === 0 && viewportBbox !== undefined) {
      // Tell the person what the map costs before it is built: too big
      // stops here with what to change, a large one is asked about.
      const estimate = await estimatePersonalArea(dataCollectionId, viewportBbox);
      if (estimate && (estimate.overLimit || estimate.estimatedBytes >= LARGE_DOWNLOAD_BYTES)) {
        const go = estimate.overLimit
          ? false
          : await confirm({
              title: t('fieldOffline.mapLargeTitle'),
              message: t('fieldOffline.mapLargeBody', { size: formatBytes(estimate.estimatedBytes) }),
              confirmLabel: t('fieldOffline.mapLargeAction'),
              cancelLabel: t('fieldCollect.discardCancel'),
            });
        if (!go) {
          setDownloadProgress({
            phase: estimate.overLimit ? 'failed' : 'done',
            message: estimate.overLimit ? { code: 'download.failed' } : { code: 'download.stopped' },
            estimatedSize: estimate.estimatedBytes,
            layerCount: editableLayers.length,
            featuresFetched: 0,
            formsFetched: 0,
            pickListsFetched: 0,
            tilesFetched: 0,
            tilesTotal: 0,
            ...(estimate.overLimit ? { error: t('fieldOffline.mapTooBigBody') } : {}),
          });
          downloadRunningRef.current = false;
          return;
        }
      }
      // A regional streets file: say so before the wait when the box is outside it.
      const covered = estimate ? streetsCoverage(viewportBbox, estimate.coverage) : 'full';
      if (covered !== 'full') {
        const go = await confirm({
          title: t('fieldOffline.mapCoverageTitle'),
          message: t(
            covered === 'outside'
              ? 'fieldOffline.mapCoverageOutside'
              : 'fieldOffline.mapCoveragePartly',
          ),
          confirmLabel: t('fieldOffline.mapLargeAction'),
          cancelLabel: t('fieldCollect.discardCancel'),
        });
        if (!go) {
          setDownloadProgress({
            phase: 'done',
            message: { code: 'download.stopped' },
            estimatedSize: 0,
            layerCount: editableLayers.length,
            featuresFetched: 0,
            formsFetched: 0,
            pickListsFetched: 0,
            tilesFetched: 0,
            tilesTotal: 0,
          });
          downloadRunningRef.current = false;
          return;
        }
      }
      const personalAreaController = new AbortController();
      downloadAbortRef.current = personalAreaController;
      setDownloadProgress({
        phase: 'caching-tiles',
        message: { code: 'download.preparingMap' },
        estimatedSize: 0,
        layerCount: editableLayers.length,
        featuresFetched: 0,
        formsFetched: 0,
        pickListsFetched: 0,
        tilesFetched: 0,
        tilesTotal: 0,
      });
      try {
        personalArea = await requestPersonalArea(dataCollectionId, {
          name: `${title}, ${new Date().toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`,
          bbox: viewportBbox,
          signal: personalAreaController.signal,
        });
      } catch (err) {
        if (personalAreaController.signal.aborted) {
          setDownloadProgress({
            phase: 'done',
            message: { code: 'download.stopped' },
            estimatedSize: 0,
            layerCount: editableLayers.length,
            featuresFetched: 0,
            formsFetched: 0,
            pickListsFetched: 0,
            tilesFetched: 0,
            tilesTotal: 0,
          });
          downloadAbortRef.current = null;
          downloadRunningRef.current = false;
          return;
        }
        // Fall back to warming tiles.
        personalArea = null;
      }
      downloadAbortRef.current = null;
    }
    const preparedPackages = personalArea ? [personalArea] : preparedAreas;
    // One description of the download, used by both the quota guard
    // and the run itself, so the number the user is warned about is
    // the number that gets fetched.
    const downloadInput = {
      dataCollectionId,
      title,
      mapId,
      layers: downloadLayers,
      pickListIds: Array.from(pickListIdSet),
      ...(Object.keys(pickListRuleKeys).length > 0 ? { pickListRuleKeys } : {}),
      ...(viewportBbox !== undefined ? { bbox: viewportBbox } : {}),
      ...(preparedPackages.length > 0 ? { preparedPackages } : {}),
      ...(preparedPackages.length === 0 && tileUrlTemplates.length > 0
        ? {
            tileUrlTemplates,
            // #272: user-chosen range from the layer-panel pickers.
            // Shrinkable for a smaller/faster cache, or expandable
            // up to z22 when the basemap supports it. The warmer's
            // WARMER_MAX_TILES (200k) is still the hard ceiling; the
            // live tile-count estimate next to the picker tells the
            // worker if they're about to hit it.
            tileZoomRange: [tileZoomMin, tileZoomMax] as [number, number],
          }
        : {}),
    };

    // Pre-flight quota check against what this run will really fetch.
    const quota = await checkDownloadFits(estimateDownloadBytes(downloadInput));
    if (!quota.fits) {
      setDownloadProgress({
        phase: 'failed',
        message: { code: 'download.quotaRefused' },
        estimatedSize: quota.estimatedDownloadBytes,
        layerCount: editableLayers.length,
        featuresFetched: 0,
        formsFetched: 0,
        pickListsFetched: 0,
        tilesFetched: 0,
        tilesTotal: 0,
        error: t('fieldOffline.quotaBody', {
          needed: formatBytes(quota.estimatedDownloadBytes),
          short: formatBytes(quota.shortfallBytes),
        }),
      });
      downloadRunningRef.current = false;
      return;
    }

    const controller = new AbortController();
    downloadAbortRef.current = controller;
    try {
      const manifest = await downloadDeployment(
        downloadInput,
        (p) => setDownloadProgress({ ...p }),
        controller.signal,
      );
      setCachedDeployment(manifest);
      // The archive just landed; re-read it so the map swaps to the
      // local copy without the collector having to reload.
      if (preparedPackages.length > 0) await offlineBasemapRef.current.reload();
      // Tile-cache stats jumped during the warm phase; refresh so
      // the panel's "Map tiles: X (Y MB)" line catches up without
      // forcing the user to reopen the layer panel.
      void refreshTileCacheStats();
    } catch (err) {
      const aborted =
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === 'AbortError');
      setDownloadProgress({
        // A cancel is a completed action, not a failure. Reporting
        // it as one leaves the user wondering what broke and whether
        // the data they already have is trustworthy.
        phase: aborted ? 'done' : 'failed',
        message: aborted ? { code: 'download.stopped' } : { code: 'download.failed' },
        estimatedSize: 0,
        layerCount: editableLayers.length,
        featuresFetched: 0,
        formsFetched: 0,
        pickListsFetched: 0,
        tilesFetched: 0,
        tilesTotal: 0,
        ...(aborted
          ? {}
          : { error: err instanceof Error ? err.message : String(err) }),
      });
    } finally {
      downloadAbortRef.current = null;
      downloadRunningRef.current = false;
    }
    // `boundForms` and the zoom pickers were already missing here,
    // and #71 added a third omission that made the bug visible: the
    // prepared areas. A memoized callback keeps whatever it captured
    // until a listed dep changes, so this one held an empty area list
    // and warmed tiles, then silently started working after some
    // unrelated `downloadProgress` change happened to rebuild it.
    // The same button did different things depending on what the
    // user had tapped earlier, which is the worst kind of bug to be
    // told about, because neither report is wrong.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    editableLayers,
    dataCollectionId,
    title,
    mapId,
    offlineBasemap.areas,
    offlineBasemap.reload,
    boundForms,
    tileZoomMin,
    tileZoomMax,
    confirm,
    t,
  ]);

  // Remove this deployment from the device. `removeDeploymentFromDevice`
  // owns the whole cascade (IndexedDB stores, the prepared basemap
  // archive, and the service worker tile cache) so this and the
  // catalog's Remove button cannot drift apart; the reasoning for
  // clearing the shared tile cache lives with it. The user is sent
  // back to /field afterwards so the catalog reflects the new state.
  const removeCache = useCallback(async () => {
    try {
      await removeDeploymentFromDevice(dataCollectionId);
      setCachedDeployment(null);
      // Beacon the now-empty manifest so the admin's field-queues
      // view stops showing this deployment as cached. Bypasses the
      // throttle because this is a meaningful state change, not the
      // periodic chatter the throttle exists to dampen.
      void postQueueManifest(currentUserId);
    } catch (err) {
      // Swallow + log: deletion failures are rare (IDB transaction
      // race) and a retry from the user's next tap usually succeeds.
      // eslint-disable-next-line no-console
      console.error('Failed to remove offline cache:', err);
      return;
    }
    if (typeof window !== 'undefined') {
      window.location.assign('/field');
    }
  }, [dataCollectionId, currentUserId]);

  // Templates: one row per (editable layer, symbology class) pair.
  // Computed once unless the source data changes; stable React keys
  // come from `template.id`.
  // No templates for an anonymous viewer; see canWriteLayer.
  const templates = useMemo<FieldTemplate[]>(
    () => (currentUserId ? buildTemplates(editableLayers, mapData) : []),
    [editableLayers, mapData, currentUserId],
  );

  // Selection is unused at this slice but MapCanvas requires the
  // controlled-state props. Empty selection + an off-tool keeps the
  // canvas rendering without firing select-related side effects.
  // #318: feature ids may be string (v3 promoteId UUID) or number.
  const [selection, setSelection] = useState<
    Record<string, Set<number | string>>
  >({});

  const handleMapReady = useCallback((map: maplibregl.Map | null) => {
    mapRef.current = map;
    setLiveMap(map);
    // Tear down any prior marker before re-attaching: handleMapReady can
    // fire again on a basemap swap that recreates the underlying map.
    if (gpsMarkerRef.current) {
      gpsMarkerRef.current.detach();
      gpsMarkerRef.current = null;
    }
    if (map) {
      gpsMarkerRef.current = createGpsMarker(map);
      gpsMarkerRef.current.attach();
      // Replay the latest position into the freshly attached marker
      // so the dot doesn't disappear after a basemap change.
      if (gps.position) gpsMarkerRef.current.update(gps.position);
    }
  }, [gps.position]);

  // Push every new GPS fix into the marker source. Separate from
  // handleMapReady because positions arrive asynchronously and the
  // marker handle may already exist from the initial map ready.
  useEffect(() => {
    if (!gpsMarkerRef.current) return;
    gpsMarkerRef.current.update(gps.position);
  }, [gps.position]);

  // Follow-me mode: recenter the map on each new fix, keeping the
  // current zoom. easeTo is animated but short so a brisk walk
  // doesn't feel jumpy. Skipped when the user is mid-pan: maplibre's
  // isMoving() check would lie (camera also moves during easeTo), so
  // we trust the user's follow toggle as the only signal.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !gps.follow || !gps.position) return;
    map.easeTo({
      center: [gps.position.lon, gps.position.lat],
      duration: 600,
    });
  }, [gps.follow, gps.position]);

  // #249: tap-on-map-to-override during active collect. When the
  // FormModal is open in add-mode for a point layer, a tap on the
  // visible map area (the part above the bottom-anchored sheet) sets
  // the proposed location to the tap point. Complementary to the
  // FormModal's "Update Point" button: Update Point re-snaps to GPS,
  // tap-to-override picks an arbitrary spot. Both feed through the
  // same setActiveGeometry path inside the modal via the
  // pendingMarker.setLngLat we already wired, plus a state hand-off
  // through a small bridge.
  //
  // Implementation: register map.on('click') only while the gating
  // conditions hold; cleanup detaches when the modal closes or the
  // mode changes. The handler is a no-op outside the gated state, so
  // the existing popup/feature-tap behaviour in MapCanvas keeps
  // working in non-collect mode.
  //
  // What a tap means is derived ONCE, here. It used to be three
  // separate booleans computed in three places, each the gate for its
  // own map.on('click'), kept disjoint only by the three conditions
  // happening to agree. They did agree, but nothing said so and
  // nothing checked: two of the eight combinations fell through every
  // predicate and registered no handler at all, which is a decision
  // ("taps do nothing here") that was never written down anywhere.
  // One derived value makes the exclusivity structural, and names the
  // dead combinations as 'inert' on purpose.
  const interactionMode: MapInteractionMode = useMemo(() => {
    if (formModal !== null) {
      // An add form is open: a tap brings the spot under the centre
      // pin, which places the point or the next vertex. An edit form
      // does not reposition, and a table row has no place on the map.
      return formModal.mode === 'add' && formModal.layer.geometryType
        ? 'collect-point'
        : 'inert';
    }
    return 'inspect';
  }, [formModal]);

  // Which of the three competing bottom sheets is showing. See
  // BottomSheet: the picker had no exclusion at all, so opening it
  // over an open feature sheet stacked two sheets on the same edge.
  const bottomSheet: BottomSheet =
    formModal !== null
      ? 'form'
      : pickerOpen
        ? 'picker'
        : featureSheet !== null
          ? 'feature'
          : 'none';

  // While a collect form is up it owns the viewport and the runtime's
  // own chrome gets out of the way: header, GPS strip, layer button,
  // nav cluster and search all hide. Locate stays while the centre pin
  // is up (see pinActive): it is how the pin follows GPS. That was written
  // as a bare `formModal === null ?` at each of the six sites, which
  // is six chances to forget one and no name for what the condition
  // means.
  const showRuntimeChrome = formModal === null;

  // How much of the map an open sheet is covering. Fed to MapLibre as
  // bottom padding so the camera keeps the live part of the canvas
  // centred: tapping a feature in the lower half used to open a sheet
  // directly over the feature you had just tapped.
  const [sheetCoveredPx, setSheetCoveredPx] = useState(0);
  // The bottom padding actually applied (clamped, see below): the centre
  // pin sits in the middle of the rest of the map.
  const [mapPadBottom, setMapPadBottom] = useState(0);
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    // Guard the animation: MapLibre throws if the padding exceeds the
    // canvas, which a nearly-fullscreen sheet on a short viewport can
    // do.
    const container = map.getContainer().clientHeight;
    const bottom = Math.max(0, Math.min(sheetCoveredPx, container * 0.6));
    setMapPadBottom(bottom);
    try {
      map.easeTo({ padding: { top: 0, right: 0, bottom, left: 0 }, duration: 220 });
    } catch {
      /* A style still loading refuses easeTo; the next one lands. */
    }
  }, [sheetCoveredPx]);

  const isPointAddCollect = interactionMode === 'collect-point';
  useEffect(() => {
    if (!isPointAddCollect) return;
    const map = mapRef.current;
    if (!map) return;
    function onMapClick(e: maplibregl.MapMouseEvent) {
      // A tap brings the tapped spot under the centre pin. It is a
      // manual move, like a drag, so GPS stops leading the pin.
      if (gpsFollowRef.current) toggleFollowRef.current();
      map!.easeTo({ center: e.lngLat, duration: 300 });
    }
    map.on('click', onMapClick);
    return () => {
      map.off('click', onMapClick);
    };
  }, [isPointAddCollect]);

  // #249.16 / #253: Field-Maps-style tap-to-popup. When the user
  // taps a feature on the canvas (and we're not in template-arming
  // or active-collect modes) we collect every hit at the point with
  // a small radius, build a FeatureSheetHit per layer, and open the
  // bottom sheet. One hit -> detail mode; two or more -> list mode.
  // No hit -> close any open sheet so a clear-canvas tap dismisses
  // the popup.
  //
  // Runs only in 'inspect' mode, so the collect and template-arming
  // paths cannot also be listening.
  const featureSheetGate = interactionMode === 'inspect';
  useEffect(() => {
    if (!featureSheetGate) return;
    const map = mapRef.current;
    if (!map) return;
    const liveMap = map;

    // The features drawn inside a screen-pixel box, one hit per
    // (layer, feature). A tap uses a small box; Records in view uses
    // the whole canvas.
    function collectHits(
      bbox: [[number, number], [number, number]],
    ): FeatureSheetHit[] {
      // Build the list of MapLibre style-layer ids that correspond
      // to MapData.layers' overlay layers. We accept any of -fill /
      // -line / -circle suffixes (added by the canvas's symbology
      // composer) plus the bare id (legacy single-layer renderers).
      const styleLayers = liveMap.getStyle().layers ?? [];
      const styleLayerIds = new Set<string>(
        styleLayers.map((l) => l.id),
      );
      // #253 fix: MapCanvas synthesizes overlay style layers with the
      // 'gg:' prefix and a fixed set of suffixes (see overlayLayerIds
      // in map-canvas.tsx). The original suffix list here was wrong
      // ('' / '-fill' / '-line' / '-circle' / '-stroke' with no
      // 'gg:' prefix) which made queryRenderedFeatures match nothing
      // and the sheet never opened. Mirror the canvas's exact list.
      const queryLayerIds: string[] = [];
      for (const ml of mapData.layers ?? []) {
        for (const suffix of [
          '-fill',
          '-poly-line',
          '-line',
          '-icon-bg',
          '-icon-halo',
          '-circle',
          '-label',
        ]) {
          const id = `gg:${ml.id}${suffix}`;
          if (styleLayerIds.has(id)) queryLayerIds.push(id);
        }
      }
      if (queryLayerIds.length === 0) return [];
      const rawHits = liveMap.queryRenderedFeatures(bbox, {
        layers: queryLayerIds,
      });
      // Dedupe across the -fill/-line/-circle expansions: keep one
      // hit per (mapLayerId, globalId). Walking in order preserves
      // top-most-on-canvas wins.
      const seen = new Set<string>();
      const hits: FeatureSheetHit[] = [];
      for (const raw of rawHits) {
        const styleLayerId = (raw.layer as { id?: string }).id ?? '';
        // #253 fix: match the 'gg:<mlId>...' shape that the canvas
        // emits. Strip the 'gg:' prefix once and find the longest
        // matching MapLayer.id by prefix; longest-prefix wins so a
        // layer named 'foo' doesn't accidentally claim a hit on
        // 'foo-bar-fill'.
        const stripped = styleLayerId.startsWith('gg:')
          ? styleLayerId.slice(3)
          : styleLayerId;
        const candidates = mapData.layers ?? [];
        type Candidate = (typeof candidates)[number];
        let ml: Candidate | null = null;
        let bestMatchLen = -1;
        for (const candidate of candidates) {
          if (
            stripped === candidate.id ||
            stripped.startsWith(`${candidate.id}-`)
          ) {
            if (candidate.id.length > bestMatchLen) {
              ml = candidate;
              bestMatchLen = candidate.id.length;
            }
          }
        }
        if (!ml) continue;
        const props =
          (raw.properties as Record<string, unknown> | null) ?? {};
        const globalId =
          typeof props._global_id === 'string'
            ? (props._global_id as string)
            : typeof raw.id === 'string' || typeof raw.id === 'number'
              ? String(raw.id)
              : null;
        const dedupeKey = `${ml.id}:${globalId ?? `_p${hits.length}`}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        // Strip underscore-prefixed system metadata for the user-
        // facing attribute table; keep them on the raw hit if a
        // future feature needs them.
        const cleanProps: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(props)) {
          if (k.startsWith('_')) continue;
          cleanProps[k] = v;
        }
        // Resolve to an EditableLayer when possible (the Edit
        // button is gated on this). data-layer-sourced layers are
        // the only ones the field runtime can edit; arcgis-rest is
        // out of scope for v1.
        let editable: EditableLayer | null = null;
        if (ml.source && ml.source.kind === 'data-layer') {
          // Narrow `ml.source` once into a local so the find()
          // closure doesn't lose the discriminator. TS's structural
          // narrowing across `ml.source!.x` is too pessimistic
          // inside arrow callbacks.
          const src = ml.source;
          const dl = resolveEditableLayer(editableLayers, src);
          if (dl) editable = dl;
        }
        hits.push({
          mapLayerId: ml.id,
          layerLabel: ml.title || ml.id,
          globalId,
          properties: cleanProps,
          geometry: (raw.geometry as GeoJSON.Geometry | null) ?? null,
          editable,
        });
      }
      return hits;
    }

    function onClick(e: maplibregl.MapMouseEvent) {
      // A small bbox around the tap so a slightly-off touch still
      // grabs the feature. 10px on each side matches Field Maps'
      // touch tolerance roughly.
      const hits = collectHits([
        [e.point.x - 10, e.point.y - 10],
        [e.point.x + 10, e.point.y + 10],
      ]);
      if (hits.length === 0) {
        setFeatureSheet(null);
        return;
      }
      if (hits.length === 1) {
        setFeatureSheet({
          mode: 'detail',
          hit: hits[0]!,
          from: 'direct',
          listHits: hits,
          expanded: false,
        });
        return;
      }
      setFeatureSheet({ mode: 'list', hits, expanded: false });
    }
    liveMap.on('click', onClick);
    // Records in view: the same list a multi-feature tap opens, for
    // everything drawn on screen.
    recordsInViewRef.current = () => {
      const canvas = liveMap.getCanvas();
      const hits = collectHits([
        [0, 0],
        [canvas.clientWidth, canvas.clientHeight],
      ]);
      // A screenful of a dense layer can hold thousands; a list that
      // long is not scannable and is slow to draw, so keep the 200
      // nearest the centre and say how many there really are.
      const c = liveMap.getCenter();
      const { shown, total } = nearestRecords(hits, [c.lng, c.lat], 200);
      setFeatureSheet({
        mode: 'list',
        hits: shown,
        expanded: false,
        total,
      });
    };
    return () => {
      liveMap.off('click', onClick);
      recordsInViewRef.current = null;
    };
  }, [featureSheetGate, mapData.layers, editableLayers]);

  // Tap-to-edit was Field Maps Quick Capture style: tap a feature,
  // form opens directly in edit mode. Earlier prod test feedback
  // surfaced two problems with that flow: (1) it suppressed the
  // popup that shows attribute values, which is the primary "what's
  // here" affordance users expect, and (2) without an explicit Edit
  // button, users couldn't tell that tapping a feature was about to
  // open an edit form. Both stem from forcing the same gesture
  // (tap) to do two things at once.
  //
  // Reverted to popup-first: tapping a feature lets MapCanvas open
  // its read-only popup, which now shows attributes. Editing is
  // accessed via a future "Edit" button inside that popup
  // (#223.4 follow-up). This matches Field Maps' own popup-then-
  // Edit workflow, and matches the desktop map item where popups
  // already work the same way.
  //
  // The popup-with-Edit-button surface it was waiting for has since
  // shipped: FieldFeaturePopupSheet's Edit action opens the form in
  // edit mode, which is what the dead copy below was preserved to do.
  // Deleted rather than left disabled, because it was not inert. It
  // held a stale duplicate of the hit test keyed on the layer-id
  // suffixes that the live copy's own comment records as the bug that
  // made the sheet never open, and it ended in a `map.on('click')`
  // with no matching `off`, so anything that called it would have
  // leaked a listener that fought the live one. A function nobody
  // calls, kept alive by a `void` reference to silence the linter, is
  // a trap for whoever calls it next.

  /**
   * Start collecting with a template. The form opens straight away for
   * every geometry, as in ArcGIS Field Maps. A new point is "Not set"
   * and a new line or polygon has no vertex until the form's Add point /
   * Add vertex puts one at the centre pin; Update point / Update vertex
   * then moves it. There is no armed template and no Finish footer.
   */
  const startCollect = useCallback(
    (tpl: FieldTemplate) => {
      clearPendingMarker();
      setFormModal({
        layer: tpl.layer,
        mode: 'add',
        featureId: newGlobalId(),
        geometry: null,
        presetAttributes: tpl.presetAttributes,
      });
    },
    [clearPendingMarker],
  );

  // ---- The centre pin ------------------------------------------------
  //
  // While a point, line or polygon add form is open a pin stays in the
  // middle of the map. Update point puts the point there, Add vertex
  // puts the next vertex there. The pin goes where the map goes: after
  // the map's Locate button the map follows GPS (and the fix itself is
  // used), and after a manual move it stays where it was put. Snapping
  // (MapFeatureSnapper) pulls the pin onto the nearest vertex or edge of
  // a feature already on the map.
  const formModalRef = useRef(formModal);
  formModalRef.current = formModal;
  const gpsFollowRef = useRef(gps.follow);
  gpsFollowRef.current = gps.follow;
  const gpsPositionRef = useRef(gps.position);
  gpsPositionRef.current = gps.position;
  const toggleFollowRef = useRef(gps.toggleFollow);
  toggleFollowRef.current = gps.toggleFollow;

  const pinColor = templateColorFor(templates, formModal) ?? '#0f766e';
  const addFormGeometry =
    formModal !== null && formModal.mode === 'add' ? formModal.layer.geometryType : null;
  const pointFormOpen = addFormGeometry === 'point';
  const vertexFormOpen = addFormGeometry === 'line' || addFormGeometry === 'polygon';
  const pinActive = pointFormOpen || vertexFormOpen;

  const snappingRef = useRef(snapping);
  snappingRef.current = snapping;
  const centerSnapperRef = useRef<MapFeatureSnapper | null>(null);
  useEffect(() => {
    if (!liveMap) return;
    const snapper = new MapFeatureSnapper(liveMap as unknown as SnapMap, DRAW_COORD_PRECISION);
    centerSnapperRef.current = snapper;
    return () => {
      snapper.dispose();
      centerSnapperRef.current = null;
    };
  }, [liveMap]);
  // The line or polygon being drawn, which no map layer draws yet: the
  // pin snaps onto its vertices and edges too, so a line can end on its
  // own first vertex.
  const pendingVerticesRef = useRef(pendingVertices);
  pendingVerticesRef.current = pendingVertices;
  /** Where a screen point snaps, or null when snapping is off or nothing
   *  is near. Draws the snap marker, or clears it. */
  const snapAt = useCallback((x: number, y: number): [number, number] | null => {
    const snapper = centerSnapperRef.current;
    if (!snapper) return null;
    if (!snappingRef.current) {
      snapper.clearLive();
      return null;
    }
    const gt = formModalRef.current?.layer.geometryType;
    const drawing =
      gt === 'line' || gt === 'polygon' ? drawingSnapTargets(pendingVerticesRef.current) : [];
    return snapper.snap({ containerX: x, containerY: y }, { extra: drawing }) ?? null;
  }, []);

  /** Where the pin puts a point or a vertex: the GPS fix while the map
   *  follows it (the camera rounds to whole pixels, and a fix is not
   *  snapped), otherwise the pin's spot, snapped when snapping is on. */
  const pinCoordinate = useCallback((): [number, number] | null => {
    const map = mapRef.current;
    if (!map) return null;
    const fix = gpsPositionRef.current;
    if (gpsFollowRef.current && fix) return [fix.lon, fix.lat];
    const c = map.getCenter();
    const p = map.project(c);
    // Rounded as a snap is, so a vertex snapped back onto this one
    // later is the same coordinate, not one a few nanodegrees off.
    return snapAt(p.x, p.y) ?? roundCoord([c.lng, c.lat], DRAW_COORD_PRECISION);
  }, [snapAt]);

  /** Update point: the point goes where the pin is, marked on the map. */
  const capturePoint = useCallback(() => {
    const fm = formModalRef.current;
    const map = mapRef.current;
    if (!fm || fm.mode !== 'add' || fm.layer.geometryType !== 'point' || !map) return;
    const at = pinCoordinate();
    if (!at) return;
    if (pendingMarkerRef.current) pendingMarkerRef.current.setLngLat(at);
    else {
      pendingMarkerRef.current = new maplibregl.Marker({ color: pinColor })
        .setLngLat(at)
        .addTo(map);
    }
    const point: GeoJSON.Point = { type: 'Point', coordinates: at };
    // On purpose at the fix: the map is following it and there is one, so the pin is the fix itself.
    const placement: 'gps' | 'hand' = gpsFollowRef.current && gpsPositionRef.current ? 'gps' : 'hand';
    setFormModal((prev) =>
      prev && prev.mode === 'add' && prev.featureId === fm.featureId
        ? { ...prev, geometry: point, placement }
        : prev,
    );
  }, [pinCoordinate, pinColor]);

  /** Add vertex: the next vertex goes where the pin is. */
  const addVertex = useCallback(() => {
    const at = pinCoordinate();
    if (at) setPendingVertices((prev) => [...prev, at]);
  }, [pinCoordinate]);
  /** Update vertex: the last vertex moves to where the pin is. */
  const updateVertex = useCallback(() => {
    const at = pinCoordinate();
    if (at) setPendingVertices((prev) => (prev.length === 0 ? prev : [...prev.slice(0, -1), at]));
  }, [pinCoordinate]);
  const undoVertex = useCallback(() => {
    setPendingVertices((prev) => (prev.length === 0 ? prev : prev.slice(0, -1)));
  }, []);

  // A new point is "Not set" and a new line or polygon has no vertex
  // until Add point / Add vertex puts one at the pin. A related record
  // that already has a point is brought under the pin instead.
  const formKey = formModal ? `${formModal.mode}:${formModal.featureId}` : null;
  useEffect(() => {
    clearVertices();
    setPinSnapped(false);
    centerSnapperRef.current?.clearLive();
    const fm = formModalRef.current;
    const map = mapRef.current;
    if (!fm || fm.mode !== 'add' || !map) return;
    if (fm.layer.geometryType !== 'point') return;
    if (fm.geometry?.type === 'Point') {
      const [lng, lat] = fm.geometry.coordinates as [number, number];
      if (!pendingMarkerRef.current) {
        pendingMarkerRef.current = new maplibregl.Marker({ color: pinColor })
          .setLngLat([lng, lat])
          .addTo(map);
      }
      map.easeTo({ center: [lng, lat], duration: 350 });
    }
  }, [formKey]);

  // The line or polygon as it stands: drawn on the map with a dot per
  // vertex, and handed to the form.
  useEffect(() => {
    for (const m of vertexMarkersRef.current) {
      try {
        m.remove();
      } catch {
        /* already gone */
      }
    }
    vertexMarkersRef.current = [];
    const fm = formModalRef.current;
    const map = mapRef.current;
    if (!vertexFormOpen || !fm || !map) return;
    const isPolygon = fm.layer.geometryType === 'polygon';
    refreshPreviewGeom(pendingVertices, pinColor, isPolygon);
    for (const v of pendingVertices) {
      vertexMarkersRef.current.push(
        new maplibregl.Marker({ color: pinColor, scale: 0.6 }).setLngLat(v).addTo(map),
      );
    }
    const geometry = verticesToGeometry(pendingVertices, isPolygon);
    setFormModal((prev) =>
      prev && prev.mode === 'add' && prev.featureId === fm.featureId
        ? { ...prev, geometry }
        : prev,
    );
  }, [vertexFormOpen, pendingVertices, pinColor, refreshPreviewGeom]);

  // The snap marker follows the pin while the map moves; a hand on the
  // map stops GPS follow (otherwise the next fix pulls it straight back).
  const refreshPinSnapRef = useRef<() => void>(() => {});
  useEffect(() => {
    if (!pinActive || !liveMap) return;
    const map = liveMap;
    let frame = 0;
    const refresh = () => {
      if (gpsFollowRef.current) {
        centerSnapperRef.current?.clearLive();
        setPinSnapped(false);
        return;
      }
      const p = map.project(map.getCenter());
      setPinSnapped(snapAt(p.x, p.y) !== null);
    };
    refreshPinSnapRef.current = refresh;
    const onMove = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        refresh();
      });
    };
    map.on('move', onMove);
    return () => {
      cancelAnimationFrame(frame);
      map.off('move', onMove);
      refreshPinSnapRef.current = () => {};
      centerSnapperRef.current?.clearLive();
    };
  }, [pinActive, liveMap, snapAt]);
  useEffect(() => {
    refreshPinSnapRef.current();
  }, [snapping, gps.follow, pendingVertices]);
  useEffect(() => {
    if (!liveMap) return;
    const onDragStart = (e: { originalEvent?: unknown }) => {
      if (e.originalEvent && gpsFollowRef.current) toggleFollowRef.current();
    };
    liveMap.on('dragstart', onDragStart);
    return () => {
      liveMap.off('dragstart', onDragStart);
    };
  }, [liveMap]);

  return (
    // Field mode owns the entire viewport: AppShell suppresses its
    // chrome on this route (see app-shell.tsx) so we render edge-to-
    // edge. dvh keeps the layout stable when iOS hides the URL bar
    // mid-scroll. The bottom sheets below honor env(safe-area-inset-
    // bottom) so iPhones with rounded corners don't clip the action
    // buttons.
    // overscroll-none: in an installed PWA a downward drag on the
    // shell otherwise rubber-bands on iOS and triggers pull-to-refresh
    // on Android, which reloads the runtime mid-collect. The sheets
    // contain their own overscroll separately.
    <div className="flex h-dvh flex-col overscroll-none bg-surface-1">
      {/* Header reserves env(safe-area-inset-top) so iOS status bar
          / dynamic island doesn't sit on top of the back arrow when
          the runtime is launched from a home-screen PWA install
          (viewport-fit=cover puts the page under the status bar). */}
      {/* #249: Hide the runtime's top chrome while a collect is in
          progress. The FormModal sheet has its own Cancel / Collect
          / Submit header (Slice 3). Showing back/title/kebab on top
          of an active collect lets the worker accidentally tap into
          the More menu, navigate away, or trigger search -- all
          interruptions to the focused capture flow. Field Maps does
          the same: the runtime chrome melts away once you're
          collecting. */}
      {showRuntimeChrome ? (
      <header className="flex shrink-0 items-center gap-2 border-b border-border bg-surface-1 px-2 py-2 pt-[max(0.5rem,env(safe-area-inset-top))]">
        <Link
          href={backHref}
          className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-accent hover:bg-surface-2"
          aria-label={t('fieldRuntime.backAria')}
        >
          <ArrowLeft className="h-6 w-6" strokeWidth={2.25} />
        </Link>
        {/* Single-line title. Subtitle ("Field deployment of <map>")
            moved into the More menu's header; field workers care
            about the deployment name, not the underlying map name,
            and the secondary line was eating vertical space + visual
            weight. */}
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-base font-semibold text-ink-0">
            {title}
          </h1>
        </div>
        {/* Sync chip: only renders when records are queued. Tapping
            the chip kicks off a manual sync. The badge handles its
            own busy state. Kept on the header (not in the More menu)
            because a queued count is a notification, not a setting. */}
        {/* Offline is the one status to read at a glance outdoors, so it
            sits in the header as in the native apps, not only inside
            More. With records queued the queue chip carries it (wifi-off
            and the count); with a refused chip showing it shrinks to an
            icon; alone it is spelled out. */}
        {!isOnline && queueCount === 0 ? (
          <span
            role="status"
            className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-warn/40 bg-warn/15 px-3 text-sm font-semibold text-warn"
          >
            <WifiOff className="h-4 w-4" />
            <span className={rejectedRecords.length > 0 ? 'sr-only' : undefined}>
              {t('fieldRuntime.offlineChip')}
            </span>
          </span>
        ) : null}
        {queueCount > 0 ? (
          <QueueBadge
            count={queueCount}
            syncing={syncing}
            isOnline={isOnline}
            onSync={() => {
              void runSync('manual');
            }}
          />
        ) : null}
        {/* Why the last sync left something behind, when it was not a
            queue row. Photos with no row behind them (and a failed
            queue read) report with an empty recordId, so there is no
            row to open. A compact chip keeps the header from crowding
            the title and the Sync button; tapping it opens the full
            reasons, since a tooltip does not exist on a phone. The
            next sync run replaces the result and clears the chip. */}
        {lastSyncResult?.errors.some((e) => e.recordId === '') ? (
          <button
            type="button"
            onClick={() => setSyncProblemOpen(true)}
            className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-danger/40 bg-danger/15 px-3 text-sm font-semibold text-danger hover:bg-danger/20"
            title={t('fieldQueue.syncProblemChipTitle')}
            aria-label={t('fieldQueue.syncProblemChipTitle')}
          >
            <AlertTriangle className="h-4 w-4" />
            <span className="max-w-[9rem] truncate">
              {t('fieldQueue.syncProblemChip')}
            </span>
          </button>
        ) : null}
        {rejectedRecords.length > 0 ? (
          <button
            type="button"
            onClick={() => setRejectedOpen(true)}
            className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-danger/40 bg-danger/15 px-3 text-sm font-semibold text-danger hover:bg-danger/20"
            title={t('fieldQueue.rejectedChipTitle')}
          >
            <AlertTriangle className="h-4 w-4" />
            {t('fieldQueue.rejectedChip', { count: rejectedRecords.length })}
          </button>
        ) : null}
        {/* The More menu collects every status pill + secondary
            action that used to crowd the header (connectivity,
            persistence, download, install). Field Maps does the
            same: a single 3-dot button at the top-right keeps the
            collection chrome out of the way of the canvas. */}
        <FieldMoreMenu
          mapTitle={mapTitle}
          onSaveCopy={() => {
            void saveUnsyncedCopy();
          }}
          onImportCopy={importSavedCopy}
          isOnline={isOnline}
          cachedAt={cachedDeployment?.cachedAt ?? null}
          persistentState={persistentState}
          downloadInFlight={
            downloadProgress !== null &&
            downloadProgress.phase !== 'done' &&
            downloadProgress.phase !== 'failed'
          }
          hasCache={cachedDeployment !== null}
          // Rejected rows are unsynced too: removing the cache loses
          // them just the same, so the warnings count both.
          queueCount={queueCount + rejectedRecords.length}
          parkedForOthers={parkedForOthers}
          gpsStatus={gps.status}
          gpsAccuracyM={gps.position?.accuracyM ?? null}
          receiver={gps.external}
          onConnectReceiver={() => {
            void gps.connectExternal();
          }}
          onDisconnectReceiver={gps.disconnectExternal}
          onDownload={() => void startDownload()}
          onRemoveCache={() => void removeCache()}
          handedness={handedness}
          onHandednessChange={changeHandedness}
          snapping={snapping}
          onToggleSnapping={toggleSnapping}
          gpsRequirement={
            collectionAccuracyM !== null
              ? {
                  collectionM: collectionAccuracyM,
                  userM: gpsReq.userM,
                  onChange: gpsReq.setUserM,
                }
              : null
          }
        />
      </header>
      ) : null}

      <Dialog open={syncProblemOpen} onOpenChange={setSyncProblemOpen}>
        <DialogContent size="md">
          <DialogHeader>
            <DialogTitle>{t('fieldQueue.syncProblemTitle')}</DialogTitle>
            <DialogDescription>
              {t('fieldQueue.syncProblemIntro')}
            </DialogDescription>
          </DialogHeader>
          <ul className="max-h-[50vh] space-y-2 overflow-y-auto">
            {(lastSyncResult?.errors ?? [])
              .filter((e) => e.recordId === '')
              .map((e, i) => (
                <li
                  key={i}
                  className="rounded-md border border-danger/30 bg-danger/5 p-3"
                >
                  {e.layerLabel ? (
                    <p className="text-sm font-medium text-ink-0">
                      {e.layerLabel}
                    </p>
                  ) : null}
                  <p className="mt-1 break-words text-sm text-danger">
                    {formatOfflineMessage(t, e.reason)}
                  </p>
                </li>
              ))}
          </ul>
          <DialogFooter>
            <button
              type="button"
              onClick={() => setSyncProblemOpen(false)}
              className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-accent-foreground hover:bg-accent/90"
            >
              {t('fieldQueue.close')}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <RejectedEditsDialog
        open={rejectedOpen}
        onOpenChange={setRejectedOpen}
        records={rejectedRecords}
        layerLabelFor={(record) => {
          const layer = editableLayers.find(
            (l) =>
              l.dataLayerId === record.dataLayerId &&
              l.layerKey === record.layerKey,
          );
          return layer ? layer.layerLabel : null;
        }}
        onChanged={(action) => {
          setOfflineWriteCounter((n) => n + 1);
          if (action === 'retried' && isOnline) void runSync('manual');
        }}
      />

      {/* #249.18: persistent GPS accuracy strip below the header.
          Field Maps shows accuracy in a thin always-visible band so
          the worker can glance up at any time -- not just during a
          capture -- and know whether the fix is good enough to act
          on. Sits between the header and the canvas; hidden during
          active collect because the FormModal already shows its own
          accuracy banner at the top of the canvas in that mode. The
          strip is hidden entirely when GPS hasn't been requested
          yet (idle) so unauthorized users don't see a stale "no
          fix" message; once they enable location it surfaces. */}
      {showRuntimeChrome ? (
        <FieldGpsStrip
          gpsStatus={gps.status}
          accuracyM={gps.position?.accuracyM ?? null}
          gnss={gps.position?.gnss ?? null}
          receiverStatus={gps.external.status}
        />
      ) : null}

      <div className="relative min-h-0 flex-1">
        {navTarget ? (
          <NavigatePanel
            geometry={navTarget.geometry}
            title={navTarget.title}
            position={gps.position}
            onClose={() => setNavTarget(null)}
          />
        ) : null}
        <MapCanvas
          ref={canvasRef}
          map={canvasMapData}
          basemaps={basemaps}
          // #71: when a prepared area's archive is on this device,
          // draw from it instead of from the deployment's basemap,
          // which points at a tile server a collector out of signal
          // cannot reach. Null whenever nothing is stored, so the
          // online path is untouched.
          styleOverride={offlineBasemap.styleOverride}
          selection={selection}
          selectTool="off"
          onSelectionChange={setSelection}
          onCameraChange={() => {
            /* Camera changes don't persist in field-mode. */
          }}
          onMapReady={handleMapReady}
          // #249.15: hide MapLibre's default NavigationControl so the
          // field-runtime can render its own zoom + compass buttons
          // sized to match Layers / Search / Locate / FAB. The default
          // 29px buttons looked tiny next to the 44px field controls.
          hideNavigationControl
          // The scale, area square and attribution go in the corner
          // opposite the thumb stack (Layers, Locate, +), so nothing
          // sits under the + button (#772).
          scalePosition={handedness === 'left' ? 'bottom-right' : 'bottom-left'}
          attributionPosition={handedness === 'left' ? 'bottom-right' : 'bottom-left'}
          // #253 fix: suppress MapLibre's HTML popup. The field
          // runtime now owns the click-on-feature surface via
          // FieldFeaturePopupSheet (a bottom sheet). Without this,
          // the canvas's popup fires alongside the bottom sheet and
          // wins the visual layer because it's rendered as a fixed
          // anchored overlay; the user sees the old HTML popup with
          // raw "_created_by / _edited_at" rows instead of the new
          // sheet.
          suppressPopup
        />

        {/* The centre pin: while a point, line or polygon add form is
            open. It sits in the middle of the part of the map the sheet
            leaves showing (the map's padding puts the camera centre
            there), with pointer-events:none so the map moves under it.
            Tinted with what is being collected; the inner ring turns
            magenta while it would snap. */}
        {pinActive ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 z-[5] flex items-center justify-center"
            style={{ bottom: mapPadBottom }}
          >
            <div className="relative h-16 w-16">
              <div
                className="absolute inset-0 rounded-full border-2 border-white/70 shadow-[0_0_0_2px_rgba(0,0,0,0.15)]"
                style={{ borderColor: 'rgba(255,255,255,0.85)' }}
              />
              <div
                className="absolute inset-2 rounded-full border-2"
                style={{ borderColor: pinSnapped ? SNAP_MARKER_COLOR : pinColor }}
              />
              <div
                className="absolute left-1/2 top-1/2 h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full"
                style={{ backgroundColor: pinColor }}
              />
              <div className="absolute left-1/2 top-0 h-3 w-px -translate-x-1/2 bg-white/85" />
              <div className="absolute left-1/2 bottom-0 h-3 w-px -translate-x-1/2 bg-white/85" />
              <div className="absolute top-1/2 left-0 h-px w-3 -translate-y-1/2 bg-white/85" />
              <div className="absolute top-1/2 right-0 h-px w-3 -translate-y-1/2 bg-white/85" />
            </div>
          </div>
        ) : null}

        {/* Layer-toggle button, in the thumb stack above Locate and +
            (#772; the compass sits one step above it), next to the
            bottom sheet it opens. Mirrors
            with the left-handed setting. Hidden during active collect (#249) so it
            doesn't compete with the form sheet. */}
        {showRuntimeChrome ? (
        <button
          type="button"
          onClick={() => setLayerPanelOpen((v) => !v)}
          className={`absolute ${handedness === 'left' ? 'left-4' : 'right-4'} z-10 inline-flex h-12 w-12 items-center justify-center rounded-full border border-border bg-surface-1 shadow-card hover:bg-surface-2`}
          // Top of the thumb stack, 0.75rem above Locate (h-12). Same
          // three cases as Locate's bottom, plus 3.75rem.
          style={{
            bottom:
              templates.length > 0
                ? 'calc(9.25rem + env(safe-area-inset-bottom, 0px))'
                : 'calc(11.75rem + env(safe-area-inset-bottom, 0px))',
          }}
          aria-label={t('fieldRuntime.toggleLayersAria')}
          aria-pressed={layerPanelOpen}
        >
          <Layers className="h-6 w-6 text-accent" />
        </button>
        ) : null}

        {/* #249.15: compass at the top of the thumb stack and, for a
            mouse or trackpad, a zoom pair at top-right (the native apps
            zoom by pinch). Replaces MapLibre's default NavigationControl
            (29px buttons). Hidden during active collect (#249) so it
            doesn't compete with the Cancel/Submit header. */}
        {showRuntimeChrome ? (
          <>
            {/* Records in view: the thumb stack's list button, between
                Layers and the compass as in the native apps. */}
            {featureSheetGate ? (
              <button
                type="button"
                onClick={() => recordsInViewRef.current?.()}
                aria-label={t('fieldRuntime.recordsInViewAria')}
                className={`absolute ${handedness === 'left' ? 'left-4' : 'right-4'} z-10 inline-flex h-12 w-12 items-center justify-center rounded-full border border-border bg-surface-1 shadow-card hover:bg-surface-2`}
                style={{
                  bottom:
                    templates.length > 0
                      ? 'calc(13rem + env(safe-area-inset-bottom, 0px))'
                      : 'calc(15.5rem + env(safe-area-inset-bottom, 0px))',
                }}
              >
                <Table2 className="h-6 w-6 text-accent" />
              </button>
            ) : null}
            <FieldNavCluster
              mapRef={mapRef}
              handedness={handedness}
              bottom={
                templates.length > 0
                  ? 'calc(16.75rem + env(safe-area-inset-bottom, 0px))'
                  : 'calc(19.25rem + env(safe-area-inset-bottom, 0px))'
              }
            />
          </>
        ) : null}

        {/* Locate-me FAB. Sits in the thumb corner, directly above
            the + collect button, so the two actions a collector uses
            most are both reachable with the hand holding the phone
            (#772). It used to sit top-right under the zoom cluster
            (#249.13). The side follows the left-handed setting.
            Three-state interaction:
              - idle             -> tap requests permission + starts watch
              - watching, no follow -> tap centers on current fix
              - follow            -> button shows filled + tap toggles off
            The hook handles the OS subscription lifecycle; this
            button is purely a UI affordance. With an add form open it
            is the only button left on the map, above the sheet: it puts
            the centre pin on GPS. */}
        {showRuntimeChrome || pinActive ? (
        <FieldLocateButton
          gpsStatus={gps.status}
          hasPosition={gps.position !== null}
          follow={gps.follow}
          accuracyM={gps.position?.accuracyM ?? null}
          sideClassName={handedness === 'left' ? 'left-4' : 'right-4'}
          // Above the + button when it shows (bottom 1.25rem, 3.5rem
          // tall, 0.75rem gap). Above the "nothing to collect" notice
          // when that shows instead. In the corner when a template is
          // armed: the footer then sits below the canvas and already
          // clears the home indicator.
          bottom={
            formModal !== null
              ? `calc(${sheetCoveredPx}px + 0.75rem)`
              : templates.length > 0
                ? 'calc(5.5rem + env(safe-area-inset-bottom, 0px))'
                : 'calc(8rem + env(safe-area-inset-bottom, 0px))'
          }
          onTap={() => {
            const map = mapRef.current;
            // With an add form open, Locate puts the centre pin on GPS:
            // the map follows the fix until it is moved by hand.
            if (pinActive) {
              if (!gps.follow) gps.toggleFollow();
              else if (gps.position && map) {
                map.easeTo({ center: [gps.position.lon, gps.position.lat], duration: 600 });
              }
              return;
            }
            if (gps.status === 'idle') {
              gps.start();
              return;
            }
            if (gps.position && map) {
              map.easeTo({
                center: [gps.position.lon, gps.position.lat],
                zoom: Math.max(map.getZoom(), 16),
                duration: 600,
              });
            }
            // Toggle follow mode on the second tap. Each tap after that
            // alternates follow on/off. Tapping while not yet watching
            // starts the watch above.
            gps.toggleFollow();
          }}
        />
        ) : null}

        {/* Address search overlay (#223.3, collapsed by default in #249.11).
            Sits at top-left (Layers moved to the bottom, #772). Default state
            is a magnifier icon; tapping expands an input. Right edge is
            held at right-14 when expanded so the input never extends
            under MapLibre's NavigationControl (zoom +/- + compass) at
            top-right. Hidden during active collect (#249) -- the worker
            is committing a feature, not navigating, and the form sheet
            sits where the search bar would otherwise extend. */}
        {showRuntimeChrome ? (
          searchExpanded ? (
            <div className="absolute left-3 right-14 top-3 z-10">
              <div className="w-full max-w-xs">
                <FieldAddressSearch
                  mapRef={mapRef}
                  canvasRef={canvasRef}
                  layers={mapData.layers ?? []}
                  isOnline={isOnline}
                  autoFocus
                  onClose={() => setSearchExpanded(false)}
                />
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setSearchExpanded(true)}
              aria-label={t('fieldRuntime.searchAddressAria')}
              className="absolute left-3 top-3 z-10 inline-flex h-11 w-11 items-center justify-center rounded-md border border-border bg-surface-1 shadow-card hover:bg-surface-2"
            >
              <Search className="h-6 w-6 text-accent" />
            </button>
          )
        ) : null}

        {/* #249: Field Maps-style GPS accuracy banner during active
            collect. Sits at the top of the canvas (where the
            runtime's header would be, but that's hidden during
            collect via Slice 5). One-line, semi-transparent, just a
            number + units. The collector glances up to see "is my
            fix good enough to commit this point?" without taking
            a hand off the form. Hidden when there's no fix or the
            user hasn't enabled location yet. */}
        {formModal !== null && gps.position ? (
          <div
            aria-live="polite"
            className="pointer-events-none absolute inset-x-0 top-0 z-10 flex justify-center pt-[max(0.5rem,env(safe-area-inset-top))]"
          >
            <span
              className={`pointer-events-auto inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm font-medium shadow-card backdrop-blur-xs ${
                (() => {
                  const band = gpsAccuracyBand(gps.position.accuracyM);
                  if (band === 'excellent' || band === 'good') {
                    return 'border-success/40 bg-surface-1/95 text-success';
                  }
                  if (band === 'fair') {
                    return 'border-warn/40 bg-surface-1/95 text-warn';
                  }
                  return 'border-danger/40 bg-surface-1/95 text-danger';
                })()
              }`}
            >
              <LocateFixed className="h-3.5 w-3.5" aria-hidden="true" />
              GPS accuracy{' '}
              {gps.position.accuracyM < 1
                ? '<1'
                : Math.round(gps.position.accuracyM)}
              {' m'}
            </span>
          </div>
        ) : null}

        {/* #249: Field Maps-style circular FAB at bottom-right.
            Replaces the previous full-width footer button. Only
            renders in the default state (layers
            available, no active collect). Tap opens the template
            picker; if there's exactly one template AND GPS is
            watching, the picker auto-dismisses and the form opens
            in one tap (Slice 2 behaviour). Hidden during active
            collect (#249 chrome rules) so it doesn't compete with
            the Cancel/Submit header. */}
        {/* Gate on templates, NOT editableLayers. editableLayers
            deliberately retains layers the collector may not add to
            (see EditableLayer.addable) so the visibility panel can
            still list them, so testing it here rendered a FAB with
            nothing behind it: `disabled` then greyed it to 50% on a
            dark FAB, which reads as an enabled button that ignores
            you. Reported as "I press this and nothing happens". */}
        {showRuntimeChrome && templates.length > 0 ? (
          <button
            type="button"
            onClick={() => {
              // #249: single-template deployments skip the picker.
              // Field Maps does the same: with one feature type to
              // collect, asking "which one?" is friction. Combined
              // with Slice 2's GPS-fast-path, the common case
              // (single template + GPS watching) collapses to one
              // tap from FAB to FormModal.
              if (templates.length === 1) {
                startCollect(templates[0]!);
                return;
              }
              setPickerOpen(true);
            }}
            aria-label={t('fieldRuntime.addFeatureAria')}
            // #772 / #768: the field theme's saturated teal (dark ink
            // in dark mode) with a white ring, so it stands out on the
            // green of most basemaps.
            // #249.11: previous version applied paddingBottom for safe
            // area, which distorted the circle on iPhone (icon shoved
            // off-center). Move the inset onto `bottom` so the button
            // stays a perfect circle and just rides above the home
            // indicator instead of stretching.
            className={`absolute ${thumbSide} z-10 inline-flex h-14 w-14 items-center justify-center rounded-full bg-accent text-accent-foreground shadow-overlay ring-3 ring-white hover:opacity-90 disabled:opacity-50`}
            style={{ bottom: 'calc(1.25rem + env(safe-area-inset-bottom, 0px))' }}
          >
            <Plus className="h-8 w-8" strokeWidth={2.5} />
          </button>
        ) : null}

        {/* Someone who opened a field deployment came here to collect.
            Removing the dead button without saying anything just moves
            the confusion, so say what is wrong and where it is fixed.
            Only in the idle state, and only when the deployment really
            has nothing to add to. */}
        {showRuntimeChrome && templates.length === 0 ? (
          <div
            className="absolute inset-x-3 z-10 rounded-md border border-border bg-surface-1/95 p-2.5 shadow-overlay"
            style={{ bottom: 'calc(1.25rem + env(safe-area-inset-bottom, 0px))' }}
          >
            <p className="text-sm font-medium text-ink-0">
              {t('fieldRuntime.nothingToCollectTitle')}
            </p>
            <p className="mt-0.5 text-xs text-muted">
              {!currentUserId
                ? t('fieldRuntime.nothingToCollectSignIn')
                : editableLayers.length > 0
                  ? t('fieldRuntime.nothingToCollectViewOnly')
                  : t('fieldRuntime.nothingToCollectNoLayers')}
            </p>
          </div>
        ) : null}

        {layerPanelOpen ? (
          <LayerVisibilityPanel
            layers={mapData.layers ?? []}
            editableLayers={editableLayers}
            hiddenLayerIds={hiddenLayerIds}
            onToggle={(layerId) => {
              setHiddenLayerIds((prev) => {
                const next = new Set(prev);
                if (next.has(layerId)) next.delete(layerId);
                else next.add(layerId);
                return next;
              });
            }}
            basemaps={basemaps}
            currentBasemapId={basemapOverrideId ?? mapData.basemap}
            onBasemapChange={setBasemapOverrideId}
            cachedDeployment={cachedDeployment}
            isDownloading={
              downloadProgress !== null &&
              downloadProgress.phase !== 'done' &&
              downloadProgress.phase !== 'failed'
            }
            onDownload={() => {
              setLayerPanelOpen(false);
              void startDownload();
            }}
            onClose={() => setLayerPanelOpen(false)}
            storage={storage}
            persistentState={persistentState}
            onRequestPersist={async () => {
              const r = await requestPersistentStorage();
              setPersistentState(
                r.persistent ? 'persistent' : 'best-effort',
              );
            }}
            tileCache={tileCache}
            onClearTiles={async () => {
              const ok = await clearTileCache();
              if (ok) await refreshTileCacheStats();
            }}
            tileZoomMin={tileZoomMin}
            tileZoomMax={tileZoomMax}
            onTileZoomMinChange={(z) => {
              // Keep the pair coherent: if the user shrinks the
              // upper bound below the lower bound, snap the lower
              // bound to match. Same the other way around in the
              // max handler.
              setTileZoomMin(z);
              if (z > tileZoomMax) setTileZoomMax(z);
            }}
            onTileZoomMaxChange={(z) => {
              setTileZoomMax(z);
              if (z < tileZoomMin) setTileZoomMin(z);
            }}
            estimatedTileCount={(() => {
              // #272: live estimate against the current viewport.
              // Recomputed on every render of the panel; cheap math
              // (just sums per-zoom tile counts), no allocation.
              const map = mapRef.current;
              if (!map) return 0;
              const b = map.getBounds();
              return estimateTileCount(
                [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()],
                [tileZoomMin, tileZoomMax],
              );
            })()}
            blockedTileSources={(() => {
              // The estimate above counts tile coordinates, not tiles
              // we are allowed to fetch. Quoting a number the warmer
              // will then refuse to honour is worse than quoting
              // none, so the panel needs to know which sources are
              // off limits before the download runs, not after.
              const { refused } = splitByPrefetchPolicy(
                collectTileTemplates(mapRef.current),
                typeof window !== 'undefined'
                  ? window.location.origin
                  : undefined,
              );
              return refused;
            })()}
            centerLat={(() => {
              const map = mapRef.current;
              if (!map) return 0;
              return map.getCenter().lat;
            })()}
            offlineBasemap={offlineBasemap}
          />
        ) : null}
      </div>

      {/* #249: Footer only renders when there's something to put in it
          (the empty-layers message). Default state moves to a circular FAB at
          bottom-right of the canvas (rendered separately above), so
          the map gets the full height when nothing is happening. */}
      {editableLayers.length === 0 ? (
      <footer className="flex shrink-0 items-center gap-2 border-t border-border bg-surface-1 p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
        {editableLayers.length === 0 ? (
          <p className="flex-1 text-center text-sm text-muted">
            {t('fieldRuntime.noEditableLayersInMap')}
          </p>
        ) : null}
      </footer>
      ) : null}

      {bottomSheet === 'picker' ? (
        <TemplatePicker
          templates={templates}
          onPick={(tpl) => {
            setPickerOpen(false);
            // The form opens straight away (see startCollect).
            startCollect(tpl);
          }}
          onClose={() => setPickerOpen(false)}
        />
      ) : null}

      {/* #253: Field-Maps-style feature popup. Bottom sheet that
          surfaces tapped-feature info; expandable to fullscreen via
          the chevron in the header. `bottomSheet` decides which of
          the three sheets owns the bottom edge; this used to carry
          its own `&& formModal === null`, which covered the form but
          not the picker. */}
      {bottomSheet === 'feature' && featureSheet ? (
        <FieldFeaturePopupSheet
          state={featureSheet}
          dataCollectionId={dataCollectionId}
          currentUserId={currentUserId}
          isOnline={isOnline}
          editableLayers={editableLayers}
          onChangeState={setFeatureSheet}
          onCoveredHeightChange={setSheetCoveredPx}
          onNavigate={(hit) => {
            if (!hit.geometry) return;
            // The tap is the gesture iOS needs for the compass prompt.
            void requestCompassAccess();
            if (gps.status === 'idle') gps.start();
            setNavTarget({
              geometry: hit.geometry,
              title: pickRowTitle(hit.properties) ?? hit.layerLabel,
            });
            setFeatureSheet(null);
          }}
          onClose={() => setFeatureSheet(null)}
          onOpenRelated={(childLayer, feature, parentTitle) => {
            // #265: tap a related row in the popup -> jump straight
            // into editing it. The sheet stays set underneath: the
            // form owns the bottom of the viewport while it is open
            // (see bottomSheet), and closing it shows the parent's
            // sheet again rather than the bare map.
            clearPendingMarker();
            setFormModal({
              layer: childLayer,
              mode: 'edit',
              featureId: feature.id,
              properties: feature.properties,
              geometry: feature.geometry,
              relatedParent: { title: parentTitle, returnTo: null },
            });
          }}
          onAddRelated={(childLayer, parentFkColumn, parentFeatureId, parentGeometry, parentTitle) => {
            // Same placement rule as Add from the parent's form: the
            // GPS fix when there is one, else the parent's own spot.
            clearPendingMarker();
            setFormModal({
              layer: childLayer,
              mode: 'add',
              featureId: newGlobalId(),
              geometry: gps.position
                ? { type: 'Point', coordinates: [gps.position.lon, gps.position.lat] }
                : parentGeometry,
              placement: gps.position ? 'gps' : 'hand',
              presetAttributes: { [parentFkColumn]: parentFeatureId },
              relatedParent: { title: parentTitle, returnTo: null },
            });
          }}
          onEdit={(hit) => {
            // Switch the FormModal to edit mode for the hit's
            // editable layer. The same shape the legacy tap-to-edit
            // flow used; the sheet just makes the path explicit.
            if (!canWriteLayer(hit.editable, currentUserId) || !hit.globalId) {
              return;
            }
            const layer = hit.editable;
            const featureId = hit.globalId;
            // Read the record before opening the form. The tap gives
            // tile values, which can be stale, miss trimmed fields and
            // never carry `_observation_id`, so the server could not
            // spot a conflicting edit and the stale values won.
            const token = ++editLoadTokenRef.current;
            void loadFeatureForEdit({
              dataCollectionId,
              dataLayerId: layer.dataLayerId,
              layerKey: layer.layerKey,
              globalId: featureId,
              isOnline,
              tile: { properties: hit.properties, geometry: hit.geometry },
            }).then((loaded) => {
              // The collector tapped something else while this read
              // was in flight; that newer tap owns the screen.
              if (token !== editLoadTokenRef.current) return;
              setFeatureSheet(null);
              setFormModal({
                layer,
                mode: 'edit',
                featureId,
                properties: loaded.properties,
                geometry: loaded.geometry ?? hit.geometry,
              });
            });
          }}
          onCopy={(hit) => {
            // #253: Field Maps' Copy = make a new feature with the
            // tapped feature's attributes, leaving the user to
            // place + tweak it. We pre-fill via presetAttributes
            // (string-keyed because that's what the existing
            // add-mode plumbing accepts). Geometry: drop a fresh
            // point at the tapped feature's centroid, or fall
            // through to GPS / map center via the same fallback
            // the FAB uses. For non-point geometries, fall back
            // to no geometry; the FormModal already handles that.
            if (!canWriteLayer(hit.editable, currentUserId)) return;
            const presetAttributes: Record<string, string> = {};
            for (const [k, v] of Object.entries(hit.properties)) {
              if (v === null || v === undefined) continue;
              // Submission and GPS columns describe the original's
              // visit, not this one. Copied, they also blocked the
              // stamps, which only fill blanks.
              if (isServerStampedField(k) || classifyGpsField(k)) continue;
              presetAttributes[k] = typeof v === 'string' ? v : String(v);
            }
            // The copy gets a place of its own: its form opens like a
            // new one, the point or the first vertex at the centre pin.
            setFeatureSheet(null);
            clearPendingMarker();
            setFormModal({
              layer: hit.editable,
              mode: 'add',
              featureId: newGlobalId(),
              geometry: null,
              presetAttributes,
            });
          }}
        />
      ) : null}

      {bottomSheet === 'form' && formModal ? (
        <FormModal
          // One form per record. "Open" and "Add related" swap the
          // modal in place; without a key the child record kept the
          // parent's answers and saved them. Update Point keeps the
          // same record and so the same key (no remount).
          key={`${formModal.mode}:${formModal.layer.dataLayerId}:${formModal.layer.layerKey}:${formModal.featureId}`}
          dataCollectionId={dataCollectionId}
          modal={formModal}
          pickLists={effectivePickLists}
          boundForms={boundForms}
          currentUserId={currentUserId}
          isOnline={isOnline}
          gpsPosition={gps.position}
          requiredAccuracyM={gpsReq.requiredM}
          editableLayers={editableLayers}
          cachedFeatures={offlineFeatures}
          onAddRelated={(childLayer, parentFkColumn, parentFeatureId) => {
            // Switch the modal to add-mode for the child layer with
            // the FK pre-filled. Geometry: prefer the GPS fix when
            // available, fall back to the parent's geometry, fall back
            // to map center as a last resort. Most surveys want the
            // child captured at the worker's actual position; the
            // parent's geometry is a sane fallback when GPS is off.
            const map = mapRef.current;
            const fallbackCenter = map ? map.getCenter() : null;
            const initialGeometry: GeoJSON.Geometry | null =
              gps.position
                ? {
                    type: 'Point',
                    coordinates: [gps.position.lon, gps.position.lat],
                  }
                : formModal.geometry ??
                  (fallbackCenter
                    ? {
                        type: 'Point',
                        coordinates: [fallbackCenter.lng, fallbackCenter.lat],
                      }
                    : null);
            clearPendingMarker();
            setFormModal({
              layer: childLayer,
              mode: 'add',
              featureId: newGlobalId(),
              geometry: initialGeometry,
              // The child is put at the GPS fix on purpose when there is
              // one, so it keeps the GPS stamp and accuracy warning.
              placement: gps.position ? 'gps' : 'hand',
              presetAttributes: { [parentFkColumn]: parentFeatureId },
              relatedParent: relatedParentOf(formModal),
            });
          }}
          onOpenRelated={(childLayer, feature) => {
            // #247: open the FormModal in edit mode for an existing
            // related row. The runtime owns the camera + pendingMarker
            // bookkeeping (mirrors onAddRelated above) so the child
            // form gets a clean slate. Geometry comes straight from
            // the feature -- if the child is a table sublayer (no
            // geom) it'll be null and FormModal already handles that
            // shape.
            clearPendingMarker();
            setFormModal({
              layer: childLayer,
              mode: 'edit',
              featureId: feature.id,
              properties: feature.properties,
              geometry: feature.geometry,
              relatedParent: relatedParentOf(formModal),
            });
          }}
          onClose={() => {
            clearPendingMarker();
            // A related record goes back to its parent's form (or to
            // the feature sheet still open under it).
            setFormModal(formAfterClose(formModal));
          }}
          onSubmitted={() => {
            const submitted = formModal;
            const submittedLayer = formModal.layer;
            clearPendingMarker();
            // Added from the tapped feature's sheet: the sheet comes
            // back (it unmounts under the form, so its list reloads)
            // with "Add another" on that table.
            if (submitted.mode === 'add' && submitted.relatedParent?.returnTo === null) {
              setFeatureSheet((cur) =>
                cur && cur.mode === 'detail'
                  ? { ...cur, justAddedLayerKey: submittedLayer.layerKey }
                  : cur,
              );
            }
            // Close only the form that was submitted; a related record
            // returns to its parent. See formAfterSubmit.
            setFormModal((cur) => formAfterSubmit(cur, submitted));
            // Refresh the MapLayer(s) backed by the data_layer that
            // just received a write so the new / updated feature
            // appears immediately. setData(url) on the existing
            // GeoJSONSource forces a refetch (#194). Online-only;
            // offline writes are surfaced through the
            // offlineFeatures effect via offlineWriteCounter.
            if (isOnline) {
              for (const ml of mapData.layers ?? []) {
                const source = ml.source;
                if (source?.kind !== 'data-layer') continue;
                if (source.itemId !== submittedLayer.dataLayerId) continue;
                if (source.layerKey && source.layerKey !== submittedLayer.layerKey) {
                  continue;
                }
                canvasRef.current?.refreshLayerSource(ml.id);
              }
            }
          }}
          onLocalWriteApplied={() => setOfflineWriteCounter((n) => n + 1)}
          onBlobUploadFailed={(layerKey, reason) =>
            // Same shape the drain reports, so the header shows it the
            // same way. Replaces the previous result; the next sync
            // run replaces this in turn.
            setLastSyncResult({
              processed: 0,
              synced: 0,
              failed: 1,
              rejected: 0,
              remaining: 0,
              errors: [
                {
                  recordId: '',
                  op: 'update',
                  layerLabel: layerKey,
                  reason,
                  terminal: false,
                },
              ],
            })
          }
          onCoveredHeightChange={setSheetCoveredPx}
          onUpdatePoint={capturePoint}
          vertexControl={
            vertexFormOpen
              ? {
                  count: pendingVertices.length,
                  min: formModal.layer.geometryType === 'polygon' ? 3 : 2,
                  measure: shapeMeasure(
                    pendingVertices,
                    formModal.layer.geometryType === 'polygon',
                  ),
                  onAdd: addVertex,
                  onUpdate: updateVertex,
                  onUndo: undoVertex,
                }
              : undefined
          }
        />
      ) : null}

      {downloadProgress ? (
        <DownloadProgressModal
          progress={downloadProgress}
          onClose={() => setDownloadProgress(null)}
          onCancel={() => downloadAbortRef.current?.abort()}
        />
      ) : null}
    </div>
  );
}

/**
 * Read-only check: does this geometry type capture a single tap?
 * Slice 2/3 only handle `point` -- line and polygon need a multi-step
 * gesture and ride along with terra-draw integration in a follow-up
 * slice (#196).
 */
/**
 * The EditableLayer a map's data-layer source draws. A legacy map
 * source with no layerKey is resolved by page.tsx to the data layer's
 * first spatial sublayer, so it matches the first spatial entry for
 * that item. Matching on layerKey alone left such a layer with no
 * Edit, hidden from the layer panel, and drawn empty offline.
 */
function resolveEditableLayer(
  editableLayers: readonly EditableLayer[],
  src: { itemId: string; layerKey?: string | undefined },
): EditableLayer | undefined {
  if (src.layerKey) {
    return editableLayers.find(
      (e) => e.dataLayerId === src.itemId && e.layerKey === src.layerKey,
    );
  }
  return editableLayers.find(
    (e) => e.dataLayerId === src.itemId && e.geometryType !== null,
  );
}

/**
 * Whether this viewer may write to `layer` from the field app: add,
 * edit, copy, or add a related row.
 *
 * A layer with `addable: false` is kept in editableLayers only so the
 * layer panel can list it; the data layer or the map marks it as
 * reference only, and the API does not refuse the write on its own.
 * An anonymous viewer of a public deployment has no account to save
 * as, so a capture would fail online or queue under an empty owner
 * that no signed-in account can ever send.
 */
function canWriteLayer(
  layer: EditableLayer | null | undefined,
  currentUserId: string,
): layer is EditableLayer {
  return !!layer && layer.addable !== false && currentUserId !== '';
}

/**
 * Walk the live MapLibre style and collect tile URL templates from
 * every raster + vector source that uses {z}/{x}/{y} addressing.
 * Slice 10: the offline-download manager passes these to the tile
 * warmer so the basemap (and any tiled overlays) are pre-cached for
 * the deployment's bbox.
 *
 * Reading off the live style (rather than parsing the basemap config
 * upstream) means we automatically support every basemap variant
 * the runtime can render: built-in raster XYZs, the org's custom
 * basemaps, vector style URLs (which maplibre expands into source
 * objects internally), proxy-routed URLs, etc.
 *
 * Returns an empty array when the map isn't ready or when none of
 * the active sources expose a tile template (vector-style sources
 * that pull style.json + tile URLs internally fall through here;
 * those tiles still get cached via the SW's passive interception
 * as the user pans).
 */
function collectTileTemplates(map: maplibregl.Map | null): string[] {
  if (!map) return [];
  let style: ReturnType<maplibregl.Map['getStyle']> | null = null;
  try {
    style = map.getStyle();
  } catch {
    return [];
  }
  if (!style?.sources) return [];
  const out: string[] = [];
  for (const source of Object.values(style.sources)) {
    if (
      typeof source === 'object' &&
      source !== null &&
      'tiles' in source &&
      Array.isArray((source as { tiles?: unknown }).tiles)
    ) {
      for (const t of (source as { tiles: unknown[] }).tiles) {
        if (typeof t === 'string' && t.includes('{z}') && t.includes('{x}')) {
          out.push(t);
        }
      }
    }
  }
  return out;
}

/**
 * Build the runtime template list. One template per (editable layer,
 * symbology class) pair, drawn from each layer's MapLayer renderer.
 * Layers with no MapLayer in the map (e.g. the data_collection lists
 * a layer the bound map doesn't reference) are skipped silently.
 */
function buildTemplates(
  editableLayers: EditableLayer[],
  mapData: MapData,
): FieldTemplate[] {
  const out: FieldTemplate[] = [];
  for (const layer of editableLayers) {
    // #271: skip table sublayers (geometryType === null). They live
    // in editableLayers so the FormModal's Add-related affordance
    // can wire to them from a parent feature, but they have no
    // geometry to drop and aren't valid standalone Add targets.
    // Without this filter the picker shows e.g. a "Status" table as
    // an Add option alongside spatial layers, which the user can't
    // actually use because Add starts with a map gesture.
    if (layer.geometryType === null) continue;
    // Skip layers explicitly marked as non-addable. Default-true so
    // legacy callers without the field don't lose their Add buttons.
    // The map-level "Editable in field deployments" toggle is the
    // primary writer; the data_layer's sublayer.editingEnabled
    // false is the upstream ACL. Either source can mark a layer
    // reference-only without dropping it from the layer-visibility
    // panel (geometry-type lookup still finds the entry there).
    if (layer.addable === false) continue;
    // A related layer is added from its parent (the server refuses a
    // record with no parent), even when it has a geometry of its own.
    if (layer.isRelatedChild === true) continue;
    // Find the corresponding MapLayer so we can read its renderer.
    // Match on dataLayerId + layerKey. Multiple MapLayers could
    // reference the same v3 sublayer (rare but possible if the
    // author added it twice); use the first match.
    const drawings = mapData.layers.filter((m) => {
      const s = m.source;
      if (s?.kind !== 'data-layer') return false;
      if (s.itemId !== layer.dataLayerId) return false;
      // Tolerate a missing layerKey on legacy maps (predates Slice 1).
      // When the source has no layerKey, treat the whole data_layer as
      // a single editable target -- the legacy /items/:id/geojson
      // endpoint now routes to the first spatial sublayer (#194).
      return !s.layerKey || s.layerKey === layer.layerKey;
    });
    // When the layer is drawn more than once, take a drawing that is
    // marked editable so a read-only copy listed first cannot hide it.
    const ml =
      drawings.find((m) => m.interactions?.editingEnabled !== false) ?? drawings[0];
    if (!ml) continue;

    const fallbackColor = pickFallbackColor(ml);
    const renderer = ml.renderer;

    if (!renderer || renderer.kind === 'simple') {
      out.push({
        id: `${layer.dataLayerId}:${layer.layerKey}:simple`,
        layer,
        label: layer.layerLabel,
        sublabel: layer.dataLayerTitle,
        color: fallbackColor,
        mapLayer: ml,
        isClass: false,
        presetAttributes: {},
      });
      continue;
    }

    if (renderer.kind === 'unique-values') {
      // Each category becomes its own template. The form will open
      // with renderer.field already populated, matching Field Maps'
      // editing-template convention.
      // No categories yet (classified by a field but not populated):
      // offer the layer itself, otherwise the picker is empty.
      if (renderer.categories.length === 0) {
        out.push({
          id: `${layer.dataLayerId}:${layer.layerKey}:simple`,
          layer,
          label: layer.layerLabel,
          sublabel: layer.dataLayerTitle,
          color: fallbackColor,
          mapLayer: ml,
          isClass: false,
          presetAttributes: {},
        });
        continue;
      }
      for (const cat of renderer.categories) {
        out.push({
          id: `${layer.dataLayerId}:${layer.layerKey}:uv:${cat.value}`,
          layer,
          // An empty value is the layer's "no value" class: the same words as the Layers list, and nothing to start the form with.
          label: cat.value || '(empty)',
          sublabel: layer.layerLabel,
          color: cat.color,
          mapLayer: ml,
          isClass: true,
          presetAttributes: cat.value ? { [renderer.field]: cat.value } : {},
        });
      }
      continue;
    }

    // Class breaks, time bins and any renderer kind added later: one
    // "Add to this layer" template. Class breaks are numeric ranges, so
    // "create a feature with value 0-50 already filled" makes no sense,
    // and the other kinds carry no value to preset. Use the layer's
    // fallback color so the picker still has an entry.
    out.push({
      id: `${layer.dataLayerId}:${layer.layerKey}:cb`,
      layer,
      label: layer.layerLabel,
      sublabel: layer.dataLayerTitle,
      color: fallbackColor,
      mapLayer: ml,
      isClass: false,
      presetAttributes: {},
    });
  }
  return out;
}

/**
 * Choose a sensible swatch color for the simple-renderer / class-breaks
 * fallback. Picks from the layer's MapLayerStyle: point.color for
 * point layers, line.color for lines, fill.color for polygons.
 */
function pickFallbackColor(ml: MapLayer): string {
  const s = ml.style;
  // Best-effort: try every kind so an unset color falls through.
  const point = (s.point as { color?: string } | undefined)?.color;
  const line = (s.line as { color?: string } | undefined)?.color;
  const fill = (s as unknown as { fill?: { color?: string } }).fill?.color;
  return point || line || fill || '#888888';
}

/**
 * FormRuntime expects select-one / select-many / ranking questions to
 * carry `choices` populated at render time. Both the form designer
 * and the auto-form generator (Slice 1) leave `choices: []` and stash
 * the pick_list reference in `pickListId` -- the consumer is the one
 * who fetches the pick list and inlines the entries. The standalone
 * /forms/respond page does the same dance; field-mode does it here.
 *
 * Returns a new FormSchema (questions tree shallow-cloned) so React's
 * referential-identity checks don't get confused. Pick lists missing
 * from the map (item soft-deleted, caller can't see it) leave the
 * question with whatever inline choices were authored as a fallback,
 * which is usually an empty list -- the runtime will then render an
 * empty dropdown rather than a broken one.
 */
function resolvePickListChoices(
  form: FormSchema,
  pickLists: Record<string, PickListData>,
): FormSchema {
  function resolveQuestion(q: Question): Question {
    if (q.type === 'group') {
      return { ...q, children: q.children.map(resolveQuestion) };
    }
    if (
      q.type === 'select-one' ||
      q.type === 'select-many' ||
      q.type === 'ranking'
    ) {
      const pickListId = (q as { pickListId?: string }).pickListId;
      if (!pickListId) return q;
      // Don't clobber inline choices when they're already populated.
      // The designer may have authored choices and ALSO referenced a
      // pick list; the more-specific inline list wins.
      if (q.choices && q.choices.length > 0) return q;
      const list = pickLists[pickListId];
      if (!list) return q;
      const choices = list.entries.map((e) => ({
        value: e.code,
        label: e.label,
      }));
      return { ...q, choices };
    }
    return q;
  }
  return {
    ...form,
    questions: form.questions.map(resolveQuestion),
  };
}

/**
 * Reshape a FeatureField into the loose structural input the form-schema
 * package's generator accepts. We skip optional fields that are
 * undefined (rather than carrying them as `key: undefined`) to satisfy
 * `exactOptionalPropertyTypes`.
 */
type GeneratorFieldInput = NonNullable<
  Parameters<typeof generateFormFromLayer>[0]['fields']
>[number];

function layerFieldToGeneratorInput(f: FeatureField): GeneratorFieldInput {
  const out: GeneratorFieldInput = {
    name: f.name,
    type: f.type,
  };
  if (f.label !== undefined) out.label = f.label;
  if (f.nullable !== undefined) out.nullable = f.nullable;
  if (f.domain !== undefined) out.domain = f.domain;
  if (f.storage?.withTime === true) out.storage = { withTime: true };
  return out;
}

/**
 * Bottom-sheet picker shown when the user taps "Add Feature". Lists
 * every template grouped by layer label. Layer headers are derived
 * from the templates' `sublabel`, which is the parent layer's name
 * for unique-values templates and the data_layer title for simple
 * layers -- the result is "all classes for layer X" reads as one
 * cluster. Tapping a row commits the active template and closes.
 */
function TemplatePicker({
  templates,
  onPick,
  onClose,
}: {
  templates: FieldTemplate[];
  onPick: (tpl: FieldTemplate) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [filter, setFilter] = useState('');
  const groups = useMemo(() => {
    const term = filter.trim().toLowerCase();
    const filtered = term
      ? templates.filter(
          (t) =>
            t.label.toLowerCase().includes(term) ||
            t.sublabel.toLowerCase().includes(term),
        )
      : templates;
    // Group by sublabel (parent layer / data_layer title) preserving
    // insertion order. A Map preserves keys in insertion order across
    // all engines we care about.
    const byGroup = new Map<string, FieldTemplate[]>();
    for (const t of filtered) {
      const arr = byGroup.get(t.sublabel) ?? [];
      arr.push(t);
      byGroup.set(t.sublabel, arr);
    }
    return Array.from(byGroup.entries());
  }, [templates, filter]);

  return (
    <FieldSheet
      open
      onClose={onClose}
      ariaLabel={t('fieldRuntime.pickTypeSheet')}
      // Was max-h-[75vh]. On iOS that measures against a viewport
      // pretending the URL bar is hidden, so the bottom of the list
      // sat under the browser chrome. The sheet measures the visible
      // viewport instead.
      snapPoints={[0.75, 0.92]}
    >
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="shrink-0 border-b border-border px-3 py-2">
          <div className="flex items-center justify-between">
            <h2 className="text-xl font-bold text-ink-0">
              {t('fieldRuntime.pickCollect')}
            </h2>
            <button
              type="button"
              onClick={onClose}
              aria-label={t('fieldRuntime.closeAria')}
              className="inline-flex h-11 w-11 items-center justify-center rounded-md text-ink-1 hover:bg-surface-2 active:bg-surface-3"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <input
            type="search"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={t('fieldRuntime.filterPlaceholder')}
            className="mt-2 h-9 w-full rounded-md border border-border bg-surface-0 px-3 text-sm text-ink-0 outline-hidden placeholder:text-muted focus:border-accent"
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {groups.length === 0 ? (
            <p className="p-4 text-center text-sm text-muted">
              {templates.length === 0
                ? t('fieldRuntime.noEditableLayers')
                : t('fieldRuntime.noTemplatesMatch')}
            </p>
          ) : (
            groups.map(([groupLabel, groupTemplates]) => (
              <div key={groupLabel} className="border-b border-border last:border-b-0">
                <h3 className="bg-surface-0 px-3 py-1.5 text-xs font-semibold uppercase tracking-wide text-muted">
                  {groupLabel}
                </h3>
                <ul>
                  {groupTemplates.map((t) => (
                    <li key={t.id}>
                      <button
                        type="button"
                        onClick={() => onPick(t)}
                        className="flex min-h-11 w-full items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-surface-2 active:bg-surface-3"
                      >
                        <LayerSwatch
                          layer={t.mapLayer}
                          dimmed={false}
                          geometryType={t.layer.geometryType ?? 'polygon'}
                          colorOverride={t.isClass ? t.color : undefined}
                        />
                        <span className="min-w-0 flex-1 truncate text-sm text-ink-0">
                          {t.label}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ))
          )}
        </div>
      </div>
    </FieldSheet>
  );
}

/**
 * #272: zoom levels exposed in the offline-download scale picker.
 * Hand-picked instead of a continuous range so the dropdowns stay
 * a manageable length (12 entries instead of 23) and each entry
 * lands on a familiar map / engineering scale step:
 *
 *   z6  ~ regional         (~1:9.2M)
 *   z9  ~ metro             (~1:1.1M)
 *   z11 ~ small region     (~1:289k)
 *   z12 ~ city              (~1:144k)
 *   z14 ~ neighborhood     (~1:36k)
 *   z15 ~ district          (~1:18k)
 *   z16 ~ block            (~1:9k)
 *   z17 ~ buildings         (~1:4.5k)
 *   z18 ~ rough parcels    (~1:2.3k)
 *   z19 ~ parcels          (~1:1.1k, 1"=100 ft)
 *   z20 ~ survey           (~1:564,  1"=50 ft)
 *   z22 ~ subcentimeter    (~1:141)
 *
 * Most basemap providers cap at z19, so 20-22 may 404 against
 * standard tile sources -- the picker doesn't lock those out
 * (some providers do go deeper) but the user pays a network bill
 * for the failed requests.
 */
const ZOOM_PICKER_OPTIONS = [6, 9, 11, 12, 14, 15, 16, 17, 18, 19, 20, 22];

/**
 * Compact panel that lists every map layer with an eye toggle.
 * Session-local (doesn't mutate the bound map item). Clicking the
 * eye flips visibility for this open of the deployment only.
 */
function LayerVisibilityPanel({
  layers,
  editableLayers,
  hiddenLayerIds,
  onToggle,
  basemaps,
  currentBasemapId,
  onBasemapChange,
  cachedDeployment,
  isDownloading,
  onDownload,
  onClose,
  storage,
  persistentState,
  onRequestPersist,
  tileCache,
  onClearTiles,
  tileZoomMin,
  tileZoomMax,
  onTileZoomMinChange,
  onTileZoomMaxChange,
  estimatedTileCount,
  blockedTileSources,
  centerLat,
  offlineBasemap,
}: {
  layers: MapLayer[];
  /** #249.21: editable-layer list so the panel can look up the
   *  underlying sublayer geometry type per MapLayer (used for the
   *  swatch shape + table-row hiding). */
  editableLayers: EditableLayer[];
  hiddenLayerIds: Set<string>;
  onToggle: (layerId: string) => void;
  /** Available basemap items the user can swap to. */
  basemaps: CustomBasemap[];
  /** Currently active basemap id (override or authored default). */
  currentBasemapId: string;
  /** Switch to a different basemap. Pass null to clear the override
   *  and fall back to the map item's authored basemap. */
  onBasemapChange: (next: string | null) => void;
  cachedDeployment: CachedDeployment | null;
  isDownloading: boolean;
  onDownload: () => void;
  onClose: () => void;
  /** Slice 6: live storage usage for the gauge. Null = not loaded yet. */
  storage: StorageEstimate | null;
  /** Slice 6: persistence state surfaced via the in-panel chip. */
  persistentState: 'unknown' | 'persistent' | 'best-effort';
  /** Fires the storage.persist() prompt. The user can also re-request
   *  if they originally denied. */
  onRequestPersist: () => void;
  /** Slice 10: tile cache stats (count + bytes) read from the SW.
   *  Null when the SW isn't registered (dev mode, unsupported
   *  browsers); the panel hides the row in that case. */
  tileCache: { count: number; bytes: number } | null;
  /** Drops every cached tile via the SW message channel. Used for
   *  the "free up space" affordance when the storage gauge is red. */
  onClearTiles: () => void;
  /** #272: per-download tile zoom min/max. Drives the scale picker
   *  shown above the Download button so a worker can choose how
   *  detailed the cached basemap should be ("city scale" vs
   *  "parcel detail"). */
  tileZoomMin: number;
  tileZoomMax: number;
  onTileZoomMinChange: (z: number) => void;
  onTileZoomMaxChange: (z: number) => void;
  /** #272: live tile count for the chosen zoom range against the
   *  current viewport. Updated as the user adjusts the pickers
   *  so they see the storage consequence before tapping Download. */
  estimatedTileCount: number;
  /** Tile sources the provider will not let us pre-fetch. */
  blockedTileSources: Array<{ template: string; host: string; reason: string }>;
  /** #272: center latitude of the viewport. Drives the zoom-to-
   *  scale conversion so "1:1,128" reflects what the worker is
   *  actually looking at, not the equator-baseline. */
  centerLat: number;
  /** #71: prepared offline basemaps, owned by FieldRuntime. */
  offlineBasemap: OfflineBasemapState;
}) {
  // Group sources are headers, not togglable rows themselves -- but
  // we still show them so the panel reads like the desktop layer
  // tree. Per-row visibility only applies to leaf layers; toggling a
  // group is a polish item for later.
  // Layers and Basemaps are tabs of one sheet, as in the Android and iOS
  // apps. One basemap is not a choice, so the tabs show from two. The
  // offline download controls ride with the Basemaps tab (or the whole
  // sheet when there are no tabs), where the native apps keep them.
  const [tab, setTab] = useState<'layers' | 'basemaps'>('layers');
  const hasBasemapTab = basemaps.length >= 2;
  const onBasemapTab = hasBasemapTab && tab === 'basemaps';
  const showLayerList = !onBasemapTab;
  const showOffline = !hasBasemapTab || onBasemapTab;
  const panelT = useT();
  const fmt = useFormat();
  return (
    // #257: layer panel converted to a bottom sheet (was a small
    // floating popover anchored to the Layers FAB at top-left).
    // Bottom-sheet matches the new feature popup pattern and gives
    // a thumb-friendly surface for outdoor use; the FAB stays as
    // the entry point. Default height ~60dvh; the panel scrolls
    // internally if content overflows.
    // #256: header + row text bumped to text-base for outdoor
    // visibility (was text-sm / text-sm). Touch targets (close
    // button, basemap chip, layer rows) all read at >= 44 px tall.
    <div
      role="dialog"
      aria-modal="true"
      aria-label={panelT('fieldRuntime.layersPanelAria')}
      className="fixed inset-x-0 bottom-0 z-30 flex max-h-[60dvh] flex-col overflow-hidden rounded-t-xl border-t border-border bg-surface-1 shadow-overlay pb-[env(safe-area-inset-bottom)]"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex shrink-0 items-center justify-between border-b border-border px-4 pb-3 pt-4">
        {hasBasemapTab ? (
          <div role="tablist" className="flex gap-1">
            {(['layers', 'basemaps'] as const).map((id) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                onClick={() => setTab(id)}
                className={`h-11 border-b-2 px-3 text-xl font-bold ${
                  tab === id
                    ? 'border-accent text-ink-0'
                    : 'border-transparent text-muted'
                }`}
              >
                {id === 'layers'
                  ? panelT('fieldRuntime.layersHeading')
                  : panelT('fieldRuntime.basemapsHeading')}
              </button>
            ))}
          </div>
        ) : (
          <h3 className="text-2xl font-bold text-ink-0">
            {panelT('fieldRuntime.layersHeading')}
          </h3>
        )}
        <button
          type="button"
          onClick={onClose}
          className="inline-flex h-9 w-9 items-center justify-center rounded-full bg-surface-2 text-muted hover:text-ink-0"
          aria-label={panelT('fieldRuntime.closeAria')}
        >
          <X className="h-5 w-5" />
        </button>
      </div>
      {/* One scroll container for the whole body, with the layer
          list FIRST. The panel is called Layers, and the list is
          what a collector opens it for; it used to sit below five
          fixed sections (basemap, detail pickers, download, prepared
          maps, storage) as the only scrollable child, so once those
          sections outgrew the sheet's 60dvh the list collapsed to
          zero height and the panel appeared to have no layers at
          all. Sections accrete; a shared scroller cannot be
          squeezed out by them (2026-08-24, found in field testing).
          */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {showLayerList ? (
        <ul className="border-b border-border p-1">
        {(() => {
          // #249.21: filter the layer list for the field collection
          // context. Per request:
          //   - Table sublayers (geometryType === null on the
          //     underlying data_layer) are always-on and have no
          //     symbol; surfacing them here is noise and the toggle
          //     would be misleading anyway. Hide them outright.
          //   - Group headers whose every child got filtered are also
          //     hidden (an empty section header is just visual debt).
          // Compute the visible set once so we can both render and
          // know whether to render the empty state.
          const layerInfo = layers.map((l) => {
            const isGroup = l.source?.kind === 'group';
            let geometryType: LayerGeometryType = null;
            if (l.source?.kind === 'data-layer') {
              const src = l.source;
              const dl = resolveEditableLayer(editableLayers, src);
              geometryType = dl?.geometryType ?? null;
            } else if (!isGroup) {
              // Non-data-layer overlays (arcgis-rest, geojson-url):
              // we don't have a strict geometryType, but they're
              // always renderable -- treat them as polygon for
              // swatch purposes.
              geometryType = 'polygon';
            }
            const isTable =
              !isGroup &&
              l.source?.kind === 'data-layer' &&
              geometryType === null;
            return { layer: l, isGroup, isTable, geometryType };
          });
          // Drop tables entirely. Then drop group headers that have
          // no surviving children below them in the list. Walk
          // backwards so a group header at position i counts only
          // children at i+1+ that aren't another group header.
          const kept = layerInfo.filter((entry) => !entry.isTable);
          const finalSet: typeof kept = [];
          for (let i = 0; i < kept.length; i += 1) {
            const entry = kept[i]!;
            if (entry.isGroup) {
              // Look ahead: is there at least one non-group entry
              // before the next group header?
              let hasChild = false;
              for (let j = i + 1; j < kept.length; j += 1) {
                if (kept[j]!.isGroup) break;
                hasChild = true;
                break;
              }
              if (!hasChild) continue;
            }
            finalSet.push(entry);
          }
          if (finalSet.length === 0) {
            return (
              <li className="p-3 text-center text-sm text-muted">
                {panelT('fieldRuntime.noLayersInMap')}
              </li>
            );
          }
          return finalSet.map(({ layer: l, isGroup, geometryType }) => {
            if (isGroup) {
              return (
                <li
                  key={l.id}
                  className="px-2 py-1.5 text-sm font-semibold uppercase tracking-wide text-muted"
                >
                  {l.title}
                </li>
              );
            }
            const visible = l.visible && !hiddenLayerIds.has(l.id);
            return (
              <li key={l.id}>
                <button
                  type="button"
                  onClick={() => onToggle(l.id)}
                  className="flex min-h-[44px] w-full items-center gap-3 rounded px-2 py-2 text-left text-base hover:bg-surface-2"
                  role="switch"
                  aria-checked={visible}
                >
                  <LayerSwatch
                    layer={l}
                    dimmed={!visible}
                    geometryType={geometryType}
                  />
                  <span
                    className={`min-w-0 flex-1 truncate ${
                      visible ? 'text-ink-0' : 'text-muted'
                    }`}
                  >
                    {l.title}
                  </span>
                  <FieldSwitch checked={visible} />
                </button>
                <LayerLegendRows
                  layer={l}
                  geometryType={geometryType}
                  dimmed={!visible}
                />
              </li>
            );
          });
        })()}
        </ul>
        ) : null}
      {/* Basemaps tab (#223.8): field workers reach for "swap to
          satellite" all the time, so the basemaps are cards on their own
          tab of the layer sheet, as in the native apps. Picking one sets
          the runtime's session-only basemap override. */}
      {onBasemapTab ? (
        <div
          role="radiogroup"
          aria-label={panelT('fieldRuntime.basemapsHeading')}
          className="grid grid-cols-2 gap-3 border-b border-border p-3"
        >
          {basemaps.map((b) => {
            const active = b.id === currentBasemapId;
            return (
                <button
                  key={b.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => onBasemapChange(b.id)}
                  className={`relative flex min-h-[88px] w-full flex-col items-stretch overflow-hidden rounded-lg text-left ${
                    active
                      ? 'border-[3px] border-accent'
                      : 'border border-border'
                  }`}
                >
                  {b.thumbnailUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={b.thumbnailUrl}
                      alt=""
                      className="h-16 w-full object-cover"
                    />
                  ) : (
                    <span
                      aria-hidden="true"
                      className="h-16 w-full bg-surface-2"
                    />
                  )}
                  <span className="truncate px-2 py-2 text-base font-medium text-ink-0">
                    {b.label}
                  </span>
                  {active ? (
                    <span className="absolute right-3 top-3 inline-flex h-6 w-6 items-center justify-center rounded-full bg-accent text-accent-foreground">
                      <Check className="h-4 w-4" />
                    </span>
                  ) : null}
                </button>
            );
          })}
        </div>
      ) : null}
      {showOffline ? (
      <>
      {/* #272: scale picker for the offline tile cache. Two paired
          dropdowns -- "least detailed" (zMin) and "most detailed"
          (zMax) -- each labeled with the user-facing map scale
          (1:1,128) and the engineering equivalent (1"=100 ft) at
          the viewport's center latitude. The zoom number rides
          along in parens for the technical user. The estimated
          tile count under the pickers updates live so the worker
          can see "this'll be 24,500 tiles" before tapping
          Download. */}
      <div className="border-b border-border px-3 py-2">
        {/* #74: the pickers only drive the tile-warm fallback. On
            the prepared path they wrote state that never left the
            component, which is a control that lies about doing
            something. Hidden rather than disabled: a disabled pair
            of selects begs the question of what would enable them,
            and the answer (delete the prepared area) is nothing a
            collector should be steered toward. */}
        {offlineBasemap.areas.some((a) => a.current) ? null : (<>
        <p className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted">
          {panelT('fieldOffline.mapDetailToCache')}
        </p>
        <div className="grid grid-cols-2 gap-2">
          <label className="flex flex-col gap-1">
            <span className="text-xs uppercase tracking-wide text-muted">
              {panelT('fieldOffline.leastDetail')}
            </span>
            <select
              value={tileZoomMin}
              onChange={(e) => onTileZoomMinChange(Number(e.target.value))}
              className="h-9 rounded-md border border-border bg-surface-0 px-2 text-sm text-ink-0"
            >
              {ZOOM_PICKER_OPTIONS.filter((z) => z <= tileZoomMax).map((z) => (
                <option key={z} value={z}>
                  {describeZoom(z, centerLat, fmt.locale)}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs uppercase tracking-wide text-muted">
              {panelT('fieldOffline.mostDetail')}
            </span>
            <select
              value={tileZoomMax}
              onChange={(e) => onTileZoomMaxChange(Number(e.target.value))}
              className="h-9 rounded-md border border-border bg-surface-0 px-2 text-sm text-ink-0"
            >
              {ZOOM_PICKER_OPTIONS.filter((z) => z >= tileZoomMin).map((z) => (
                <option key={z} value={z}>
                  {describeZoom(z, centerLat, fmt.locale)}
                </option>
              ))}
            </select>
          </label>
        </div>
        </>)}
        {/* #71 review: the prepared-area branch comes FIRST. Before an
            archive is adopted, the live style is still the online
            basemap, so blockedTileSources is non-empty for exactly the
            deployments a prepared package rescues, and putting the
            warning first told the user their basemap would not work
            offline moments before a download made it work offline. */}
        {offlineBasemap.areas.some((a) => a.current) ? (
          <p className="mt-1.5 text-xs text-muted">
            {offlineBasemap.areas.filter((a) => a.current).length === 1
              ? panelT('offlineBasemap.preparedNoticeOne')
              : panelT('offlineBasemap.preparedNoticeMany')}
          </p>
        ) : blockedTileSources.length > 0 ? (
          <div className="mt-1.5 rounded-md border border-warn/30 bg-warn/10 p-2">
            <p className="text-xs font-medium text-warn">
              {panelT('fieldOffline.basemapUnavailableOffline')}
            </p>
            {/* One line per distinct provider, not per template: a
                style can pull several URLs off one host and three
                identical sentences reads like a bug. */}
            {[...new Map(blockedTileSources.map((s) => [s.host, s])).values()].map(
              (s) => (
                <p key={s.host} className="mt-0.5 text-xs text-muted">
                  {s.reason}
                </p>
              ),
            )}
            <p className="mt-1 text-xs text-muted">
              {panelT('fieldOffline.basemapUnavailableTail')}
            </p>
          </div>
        ) : (
          <p className="mt-1.5 text-xs text-muted">
            {panelT('fieldOffline.tilesEstimate', {
              count: fmt.number(estimatedTileCount),
              cap: fmt.number(200_000),
            })}
          </p>
        )}
      </div>
      <div className="border-b border-border px-3 py-2">
        <button
          type="button"
          onClick={onDownload}
          disabled={isDownloading}
          className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-md border border-border bg-surface-0 px-3 text-sm font-medium text-ink-0 hover:border-accent hover:text-accent disabled:opacity-50"
        >
          {isDownloading ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <CloudDownload className="h-4 w-4" />
          )}
          {cachedDeployment
            ? panelT('fieldOffline.refreshOfflineCache')
            : panelT('fieldOffline.downloadForOffline')}
        </button>
        <p className="mt-1.5 text-xs text-ink-1">
          {panelT('fieldOffline.deviceOnlyWarning')}
        </p>
        {cachedDeployment ? (
          <p className="mt-1 text-xs text-muted">
            {panelT('fieldOffline.cachedSummary', {
              when: fmt.relativeTime(cachedDeployment.cachedAt),
              size: formatBytes(cachedDeployment.estimatedSize),
            })}
          </p>
        ) : null}
        {/* A download that skipped a layer, a pick list or part of the
            basemap has to say so here. This line is what a collector
            reads before deciding to drive out of signal, and it used
            to report a cache with holes in it as simply "Cached". */}
        {cachedDeployment?.partial ? (
          <p className="mt-1 flex items-start gap-1 text-xs text-warn">
            <AlertTriangle
              className="mt-px h-3 w-3 shrink-0"
              aria-hidden="true"
            />
            <span>
              {panelT(
                cachedDeployment.partial.outOfSpace
                  ? 'fieldOffline.partialOutOfSpace'
                  : 'fieldOffline.partial',
                { missing: describeMissing(cachedDeployment.partial.reasons, panelT) },
              )}
            </span>
          </p>
        ) : null}
        {/* #71: the prepared basemap is a separate download from the
            data above, and a much bigger win. Self-hides when the
            author has prepared nothing. */}
        <OfflineBasemapRow state={offlineBasemap} />
      </div>
      {/* Slice 6 (persistence floor): storage gauge + persistence
          affordance. Only renders when we have real numbers; on
          unsupported browsers (older Safari, restricted WebViews)
          we show nothing rather than a misleading "0 / 0" reading. */}
      {storage && storage.available ? (
        <div className="border-b border-border px-3 py-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium uppercase tracking-wide text-muted">
              {panelT('fieldRuntime.storage')}
            </span>
            {persistentState === 'best-effort' ? (
              <button
                type="button"
                onClick={onRequestPersist}
                className="text-xs text-accent hover:underline"
              >
                {panelT('fieldOffline.makePersistent')}
              </button>
            ) : persistentState === 'persistent' ? (
              <span className="text-xs text-success">
                {panelT('fieldRuntime.storagePersistent')}
              </span>
            ) : null}
          </div>
          <div className="mt-1 flex items-center justify-between gap-2 text-xs text-ink-1">
            <span>{formatBytes(storage.usage)}</span>
            <span className="text-muted">
              {panelT('fieldOffline.storageOf', {
                quota: formatBytes(storage.quota),
              })}
            </span>
          </div>
          <div
            role="progressbar"
            aria-valuenow={Math.round(storage.usagePercent * 100)}
            aria-valuemin={0}
            aria-valuemax={100}
            className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-surface-0"
          >
            <div
              className={`h-full transition-all ${
                storage.usagePercent >= 0.95
                  ? 'bg-danger'
                  : storage.usagePercent >= 0.8
                    ? 'bg-warn'
                    : 'bg-accent'
              }`}
              style={{
                width: `${Math.min(100, Math.round(storage.usagePercent * 100))}%`,
              }}
            />
          </div>
          {storage.usagePercent >= 0.95 ? (
            <p className="mt-1 text-xs text-danger">
              {panelT('fieldOffline.storageNearlyFull')}
            </p>
          ) : null}
          {/* Slice 10: tile-cache breakdown surfaced inside the
              storage block so a user staring at the bar can answer
              "what's eating my quota" in one glance. The "Clear
              tiles" link drops only the SW tile cache; cached
              features + queued edits stay put because they're
              load-bearing for offline work. */}
          {tileCache && tileCache.count > 0 ? (
            <div className="mt-2 flex items-center justify-between gap-2 border-t border-border pt-2 text-xs text-muted">
              <span>
                {panelT('fieldOffline.mapTilesBreakdown', {
                  count: fmt.number(tileCache.count),
                  size: formatBytes(tileCache.bytes),
                })}
              </span>
              <button
                type="button"
                onClick={onClearTiles}
                className="text-xs text-accent hover:underline"
              >
                {panelT('fieldOffline.clearTiles')}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
      </>
      ) : null}
      </div>
    </div>
  );
}

/**
 * The classes of a layer drawn by unique values, class breaks or time bins,
 * listed under its name in the Layers panel: one mark and label per class,
 * so a worker can tell which colour is which. A long list folds behind
 * "Show all". A single-symbol layer lists nothing (its one swatch sits by
 * the name).
 */
function LayerLegendRows({
  layer,
  geometryType,
  dimmed,
}: {
  layer: MapLayer;
  geometryType?: LayerGeometryType;
  dimmed: boolean;
}) {
  const t = useT();
  const [all, setAll] = useState(false);
  const legend = layerLegend(layer, t('fieldRuntime.legendOther'));
  if (legend.classes.length === 0) return null;
  const geom = geometryType ?? 'polygon';
  const fallback =
    (geom === 'point'
      ? layer.style?.point?.color
      : geom === 'line'
        ? layer.style?.line?.color
        : layer.style?.polygon?.fillColor) || '#6b7280';
  const folded = legend.classes.length > LEGEND_COLLAPSED_ROWS + 1;
  const shown =
    folded && !all
      ? legend.classes.slice(0, LEGEND_COLLAPSED_ROWS)
      : legend.classes;
  return (
    <div className="pb-1.5 pl-[3.25rem] pr-2" style={{ opacity: dimmed ? 0.5 : 1 }}>
      {legend.field ? (
        <div className="mb-0.5 text-xs uppercase tracking-wide text-muted">
          {t('fieldRuntime.legendBy', { field: legend.field })}
        </div>
      ) : null}
      <ul className="space-y-1">
        {shown.map((c, i) => (
          <li key={i} className="flex items-center gap-2 text-sm">
            <span
              aria-hidden="true"
              className={`inline-block shrink-0 border ${
                geom === 'point'
                  ? 'h-3.5 w-3.5 rounded-full'
                  : geom === 'line'
                    ? 'h-1 w-4 rounded-full'
                    : 'h-3.5 w-3.5 rounded-sm'
              } ${c.color ? 'border-black/20' : 'border-dashed border-border'}`}
              style={{ backgroundColor: c.color || fallback }}
            />
            <span className="min-w-0 truncate text-ink-0">{c.label}</span>
          </li>
        ))}
      </ul>
      {folded ? (
        <button
          type="button"
          onClick={() => setAll((v) => !v)}
          aria-expanded={all}
          className="mt-1 min-h-[32px] text-sm font-medium text-accent"
        >
          {all
            ? t('fieldRuntime.legendShowFewer')
            : t('fieldRuntime.legendShowAll', { n: legend.classes.length })}
        </button>
      ) : null}
    </div>
  );
}

/**
 * Compact symbology swatch rendered next to a layer name in the
 * Layers panel. Three modes:
 *   - simple renderer: one filled square in the layer's primary
 *     color (polygon fill, then point, then line as fallback).
 *   - unique-values: up to three mini squares from the first three
 *     categories. A "+N" tooltip hint isn't surfaced visually
 *     (tight strip) but the panel can grow if categories matter.
 *   - class-breaks: a 3-step gradient strip taking the first, middle,
 *     and last colors so the user sees the range without us having
 *     to render every break.
 *
 * Designed to be ~14x14, fitting between the eye toggle and the
 * layer title without changing the row's vertical rhythm. When the
 * layer is hidden we drop opacity so the swatch reads as muted.
 */
function LayerSwatch({
  layer,
  dimmed,
  geometryType,
  colorOverride,
}: {
  layer: MapLayer;
  dimmed: boolean;
  /** #249.21: geometry type of the underlying sublayer. Drives the
   *  swatch shape (circle for point, stripe for line, square for
   *  polygon) so the legend matches what the worker sees on the
   *  map. Falls back to polygon when null/undefined. */
  geometryType?: LayerGeometryType;
  /** One class of a unique-values layer (an Add feature template):
   *  the swatch is drawn as a simple one in this colour. */
  colorOverride?: string | undefined;
}) {
  const geom = geometryType ?? 'polygon';
  // Pick a primary color for the simple-renderer fallback. Match the
  // geometry type: a point swatch should pull from style.point, a
  // polygon from style.polygon, a line from style.line. The earlier
  // fallback chain (polygon -> point -> line) was wrong for layers
  // whose actual geometry is point but whose style.polygon happens
  // to be populated with default values.
  const primary =
    geom === 'point'
      ? layer.style?.point?.color
      : geom === 'line'
        ? layer.style?.line?.color
        : layer.style?.polygon?.fillColor;
  const fallback =
    colorOverride ||
    primary ||
    layer.style?.polygon?.fillColor ||
    layer.style?.point?.color ||
    layer.style?.line?.color ||
    '#6b7280';
  const stroke =
    (geom === 'point'
      ? layer.style?.point?.strokeColor
      : layer.style?.polygon?.strokeColor) ||
    layer.style?.line?.color ||
    '#374151';
  // #264: respect fillOpacity so an outline-only polygon (Riverside
  // Parcels has fillColor=blue but fillOpacity=0 + strokeColor=green;
  // the map paints invisible fill + green outline) shows the same
  // way in the swatch. Threshold at 0.15 -- below that the fill is
  // visually a no-op so we drop it and use the stroke color as the
  // border. The square stays square (geometry shape unchanged), it
  // just becomes a hollow outline that matches what's on screen.
  const fillOpacity = layer.style?.polygon?.fillOpacity ?? 1;
  const polygonHollow = geom === 'polygon' && fillOpacity < 0.15;
  const opacity = dimmed ? 0.4 : 1;

  // #249.21: geometry-shaped className. point -> filled circle,
  // line -> thin horizontal stripe, polygon -> rounded square.
  const baseShape =
    geom === 'point'
      ? 'h-3.5 w-3.5 rounded-full'
      : geom === 'line'
        ? 'h-1 w-4 rounded-full'
        : 'h-3.5 w-3.5 rounded-sm';

  // #264: polygon-with-transparent-fill renders as outline-only.
  // Border thickness is bumped to 2 so the color reads at the
  // 14px swatch size (1px borders disappear on hi-DPI screens).
  const polygonHollowProps = polygonHollow
    ? {
        backgroundColor: 'transparent',
        borderColor: colorOverride ?? stroke,
        borderWidth: 2,
        opacity,
      }
    : null;

  if (!colorOverride && layer.renderer?.kind === 'unique-values') {
    const cats = layer.renderer.categories ?? [];
    const sample = cats.slice(0, 3);
    if (sample.length === 0) {
      return (
        <span
          aria-hidden="true"
          className={`${baseShape} shrink-0 border`}
          style={
            polygonHollowProps ?? {
              backgroundColor: fallback,
              borderColor: stroke,
              opacity,
            }
          }
        />
      );
    }
    return (
      <span
        aria-hidden="true"
        className="flex h-3.5 shrink-0 items-center gap-0.5"
        style={{ opacity }}
      >
        {sample.map((c, i) => (
          <span
            key={`${c.value}-${i}`}
            className="h-3.5 w-1.5 rounded-sm border border-black/20"
            style={{ backgroundColor: c.color }}
          />
        ))}
      </span>
    );
  }

  if (!colorOverride && layer.renderer?.kind === 'class-breaks') {
    const colors = layer.renderer.colors ?? [];
    if (colors.length === 0) {
      return (
        <span
          aria-hidden="true"
          className={`${baseShape} shrink-0 border`}
          style={
            polygonHollowProps ?? {
              backgroundColor: fallback,
              borderColor: stroke,
              opacity,
            }
          }
        />
      );
    }
    // Three-step strip: first, middle, last.
    const mid = colors[Math.floor(colors.length / 2)] ?? colors[0]!;
    const stops = [colors[0]!, mid, colors[colors.length - 1]!];
    return (
      <span
        aria-hidden="true"
        className="flex h-3.5 w-3.5 shrink-0 overflow-hidden rounded-sm border border-black/20"
        style={{ opacity }}
      >
        {stops.map((c, i) => (
          <span key={i} className="h-full flex-1" style={{ backgroundColor: c }} />
        ))}
      </span>
    );
  }

  // simple renderer (or no renderer): one swatch shaped to the
  // underlying geometry so the legend reads as the same symbology
  // the worker sees on the canvas.
  return (
    <span
      aria-hidden="true"
      className={`${baseShape} shrink-0 border`}
      style={
        polygonHollowProps ?? {
          backgroundColor: fallback,
          borderColor: stroke,
          opacity,
        }
      }
    />
  );
}

/**
 * Form modal: full-screen on mobile, right-side panel on desktop. Uses
 * FormRuntime under the hood with whichever schema applies (bound or
 * auto-derived). For add-mode, the active template's presetAttributes
 * are merged into the initial response so the categorical field
 * driving the renderer comes pre-filled. Submission posts (add) or
 * patches (edit) against the v3 features endpoint, then notifies the
 * parent so it can refresh the map.
 */
/** localStorage key of the field app's snapping choice ('on' / 'off'). */
const SNAPPING_STORAGE_KEY = 'gratis.field.snapping';

/** Add vertex / Undo for a new line or polygon. */
interface VertexControl {
  count: number;
  /** Vertices it needs: 2 for a line, 3 for a polygon. */
  min: number;
  /** The line's length or the polygon's area, once it has enough
   *  vertices to have one. */
  measure: string | null;
  onAdd: () => void;
  /** Move the last vertex to the pin. */
  onUpdate: () => void;
  onUndo: () => void;
}

/** "120.5 m" for a line with 2+ vertices, "1.25 ha" for a polygon
 *  with 3+, else null. */
function shapeMeasure(verts: Array<[number, number]>, isPolygon: boolean): string | null {
  if (isPolygon) return verts.length >= 3 ? formatArea(ringAreaSquareMeters(verts)) : null;
  return verts.length >= 2 ? formatLength(lineLengthMeters(verts)) : null;
}

/**
 * What the pin can snap to on a shape still being drawn: every vertex
 * but the last, and every edge but the last one. The pin sits on the
 * last vertex right after Add vertex, and a repeat vertex adds nothing.
 */
function drawingSnapTargets(verts: Array<[number, number]>): GeoJSON.Geometry[] {
  const earlier = verts.slice(0, -1);
  const out: GeoJSON.Geometry[] = [];
  if (earlier.length >= 1) out.push({ type: 'MultiPoint', coordinates: earlier });
  if (earlier.length >= 2) out.push({ type: 'LineString', coordinates: earlier });
  return out;
}

/** A line or polygon from its vertices, or null with too few. A
 *  polygon's ring is closed here. */
function verticesToGeometry(
  verts: Array<[number, number]>,
  isPolygon: boolean,
): GeoJSON.Geometry | null {
  if (isPolygon) {
    return verts.length >= 3
      ? { type: 'Polygon', coordinates: [[...verts, verts[0]!]] }
      : null;
  }
  return verts.length >= 2 ? { type: 'LineString', coordinates: verts } : null;
}

export function FormModal({
  dataCollectionId,
  modal,
  pickLists,
  boundForms,
  currentUserId,
  isOnline,
  gpsPosition,
  requiredAccuracyM,
  editableLayers,
  onAddRelated,
  onOpenRelated,
  onClose,
  onSubmitted,
  onLocalWriteApplied,
  onBlobUploadFailed,
  onCoveredHeightChange,
  onUpdatePoint,
  vertexControl,
  cachedFeatures,
}: {
  dataCollectionId: string;
  modal: NonNullable<FormModalState>;
  pickLists: Record<string, PickListData>;
  boundForms: Record<string, FormSchema>;
  currentUserId: string;
  /** Whether the runtime is currently online. Drives the choice
   *  between direct write and enqueue-to-sync-later. */
  isOnline: boolean;
  /** Latest GPS fix at the time the form opened. Stamped onto
   *  add-mode features (Phase A4) so survey-style workflows preserve
   *  fix accuracy + altitude + heading + timestamp alongside the
   *  geometry. Null when the user hasn't enabled location. */
  gpsPosition: GpsPosition | null;
  /** The GPS accuracy requirement in force on this device (metres), or
   *  null. A point placed at a fix worse than this asks before saving
   *  and is flagged. */
  requiredAccuracyM: number | null;
  /** Phase C: full editable-layer list so the modal can resolve a
   *  child layer key to its full EditableLayer (with fields, form
   *  binding, etc.) when the user taps "Add related." */
  editableLayers: EditableLayer[];
  /** Phase C: open a fresh add-mode modal for a child layer with the
   *  parent FK pre-filled. Runtime owns the actual setFormModal call
   *  because it also has to clear pendingMarker, ease the camera,
   *  etc. */
  onAddRelated: (
    childLayer: EditableLayer,
    parentFkColumn: string,
    parentFeatureId: string,
  ) => void;
  /** #247: open the FormModal in edit mode for an existing related
   *  row. The runtime owns the camera + pendingMarker housekeeping
   *  (same reasoning as onAddRelated) so the modal hands off the
   *  full feature shape and the runtime decides what to do with it. */
  onOpenRelated: (
    childLayer: EditableLayer,
    feature: {
      id: string;
      properties: Record<string, unknown>;
      geometry: GeoJSON.Geometry | null;
    },
  ) => void;
  onClose: () => void;
  onSubmitted: () => void;
  /** Fires after an offline write (or an online write that fell
   *  back to the queue) has been applied locally. The runtime uses
   *  this to bump its offline-feature refresh counter so the new /
   *  edited feature appears on the map without a manual reload. */
  onLocalWriteApplied: () => void;
  /** Fires when the photos captured with a just-saved feature could
   *  not be uploaded. The record itself saved, so the submit still
   *  succeeds; the runtime shows the reason in the header. */
  onBlobUploadFailed: (layerKey: string, reason: OfflineMessage) => void;
  /** How much of the map the sheet covers, so the camera (and the
   *  centre pin) keeps to the part still showing. */
  onCoveredHeightChange: (px: number) => void;
  /** Update point: move the new point to the centre pin. */
  onUpdatePoint: () => void;
  /** Add vertex / Undo for a new line or polygon. */
  vertexControl?: VertexControl | undefined;
  /** Features cached on this device, by `<item>:<layer>`. The parents a placed point can link to. */
  cachedFeatures?: Record<string, GeoJSON.FeatureCollection> | undefined;
}) {
  const [error, setError] = useState<string | null>(null);
  // A point placed at a fix worse than the requirement asks first. The
  // collector either waits for a better fix (the live position keeps
  // updating, and Update point moves the point to it) or captures
  // anyway, which saves it flagged for review.
  const [accuracyWarning, setAccuracyWarning] = useState<{
    accuracyM: number;
    requiredM: number;
  } | null>(null);
  const accuracyAcceptedRef = useRef(false);
  const confirm = useConfirm();
  const t = useT();
  // True once the collector has typed, picked or drawn anything.
  //
  // Cancel used to discard the form with no guard at all, so a
  // mis-tap next to Submit threw away everything gathered at that
  // stop. Tracked by listening for input/change events as they bubble
  // out of the form rather than by asking FormRuntime, because
  // "has the user touched this" is exactly what those events mean and
  // it needs no new prop threaded through the runtime. A ref, not
  // state: nothing renders differently for it, and re-rendering the
  // whole form on the first keystroke would be a real cost on a
  // low-end handset.
  const dirtyRef = useRef(false);
  // True while handleSubmit is saving; see requestCancel.
  const submittingRef = useRef(false);
  // The same flag as state, so the header Submit (the only submit
  // control here, since the runtime's own button is hidden) can show
  // it is busy and refuse a second tap while the save is in flight.
  const [submitting, setSubmitting] = useState(false);
  const markDirty = useCallback(() => {
    dirtyRef.current = true;
  }, []);

  // Leaving the page (a reload, pull to refresh, a link, closing the tab) with a record in progress asks first:
  // the field app keeps no draft of a record on the web, so the browser's own prompt is the safety net. A
  // placed point or shape counts as work too, not only typed answers. Read through refs when the event fires.
  const placedGeometryRef = useRef(false);
  const guardAdd = modal.mode === 'add';
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (submittingRef.current) return;
      const work = dirtyRef.current || (guardAdd && placedGeometryRef.current);
      if (!work) return;
      e.preventDefault();
      // Some browsers only prompt when this is set.
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [guardAdd]);

  const requestCancel = useCallback(() => {
    // While a save is in flight, Cancel cannot stop it: the request
    // still lands. Ignore it rather than pretend the entry was dropped.
    if (submittingRef.current) return;
    if (!dirtyRef.current) {
      onClose();
      return;
    }
    void confirm({
      title: t('fieldCollect.discardTitle'),
      message: t('fieldCollect.discardMessage'),
      confirmLabel: t('fieldCollect.discardAction'),
      cancelLabel: t('fieldCollect.discardCancel'),
      variant: 'danger',
    }).then((ok) => {
      if (ok) onClose();
    });
  }, [confirm, onClose]);

  // #249: the feature's geometry as the runtime places it: the point
  // Update point put at the centre pin, or the line or polygon built
  // from the vertices Add vertex put there.
  const [activeGeometry, setActiveGeometry] = useState<
    GeoJSON.Geometry | null
  >(modal.geometry);
  // #249: keep activeGeometry in sync with modal.geometry, which the
  // runtime updates, so the coord readout follows without remounting
  // the modal.
  useEffect(() => {
    setActiveGeometry(modal.geometry);
  }, [modal.geometry]);
  placedGeometryRef.current = activeGeometry !== null;
  // The fix the point was placed at. The live fix keeps moving while the
  // form is open, so the warning and the stamp judge this one.
  const gpsPositionNow = useRef(gpsPosition);
  gpsPositionNow.current = gpsPosition;
  // Whether the point was put at the fix on purpose (see capturePoint); read when the geometry changes.
  const placementNow = useRef<'gps' | 'hand'>('hand');
  placementNow.current = modal.mode === 'add' ? (modal.placement ?? 'hand') : 'hand';
  const placedFixRef = useRef<PlacedFix<GpsPosition> | null>(null);
  useEffect(() => {
    placedFixRef.current = nextPlacedFix(
      placedFixRef.current,
      activeGeometry as { type: string; coordinates?: unknown } | null,
      gpsPositionNow.current,
      placementNow.current,
    );
  }, [activeGeometry]);
  // A new point has a position once Add point puts it at the pin
  // (Add point, then Update point); "place the point first" clears then.
  const newPoint = modal.mode === 'add' && modal.layer.geometryType === 'point';
  const pointPlaced = activeGeometry?.type === 'Point';
  const notPlacedMessage = t('fieldRuntime.pointNotPlaced');
  useEffect(() => {
    if (pointPlaced) setError((e) => (e === notPlacedMessage ? null : e));
  }, [pointPlaced, notPlacedMessage]);
  const shapeNeedsMessage = t('fieldRuntime.shapeNeedsVertices', {
    count: vertexControl?.min ?? 2,
  });
  const shapeComplete = !!vertexControl && vertexControl.count >= vertexControl.min;
  useEffect(() => {
    if (shapeComplete) setError((e) => (e === shapeNeedsMessage ? null : e));
  }, [shapeComplete, shapeNeedsMessage]);

  // #247 / #265 / #266: in edit mode, build the related-records list
  // per child layer. Logic extracted to useRelatedRowsByChild so the
  // popup bottom sheet (#265) can render the same list on a tap-on-
  // feature gesture without going through the form modal first.
  const relatedRowsByChild = useRelatedRowsByChild({
    parentDataLayerId:
      modal.mode === 'edit' ? modal.layer.dataLayerId : null,
    parentId: modal.mode === 'edit' ? modal.featureId : null,
    childLayers: modal.layer.childLayers,
    dataCollectionId,
    isOnline,
    currentUserId,
  });

  const form = useMemo<FormSchema>(() => {
    let base: FormSchema;
    if (modal.layer.boundFormItemId) {
      const bound = boundForms[modal.layer.boundFormItemId];
      if (bound) base = bound;
      else {
        base = generateFormFromLayer(
          {
            key: modal.layer.layerKey,
            label: modal.layer.layerLabel,
            fields: modal.layer.fields.map(layerFieldToGeneratorInput),
          },
          {
            dataLayerId: modal.layer.dataLayerId,
            formId: modal.layer.layerKey,
          },
        );
      }
    } else {
      base = generateFormFromLayer(
        {
          key: modal.layer.layerKey,
          label: modal.layer.layerLabel,
          fields: modal.layer.fields.map(layerFieldToGeneratorInput),
        },
        {
          dataLayerId: modal.layer.dataLayerId,
          formId: modal.layer.layerKey,
        },
      );
    }
    // The map supplies the geometry here, so the form's own location
    // question would ask for it a second time (#769).
    return resolvePickListChoices(withoutMapGeometryQuestion(base), pickLists);
  }, [modal.layer, boundForms, pickLists]);

  // A form with a photo question takes photos there; the record's own Photos
  // section then adds none, so there is one place to add them.
  const formTakesPhotos = useMemo(() => formHasPhotoQuestion(form), [form]);

  // Hydrate the initial response. Edit mode pre-fills from the tapped
  // feature's properties; add mode uses the template's presetAttributes
  // so the categorical column driving the renderer comes pre-filled
  // (Field Maps editing-template convention).
  const initial = useMemo<FormResponse>(() => {
    if (modal.mode === 'edit') return { ...modal.properties };
    return { ...modal.presetAttributes };
  }, [modal]);

  async function handleSubmit(response: FormResponse) {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      await submitResponse(response);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  // The parent picker, shown while a save waits for the collector's choice.
  const [parentAsk, setParentAsk] = useState<{
    choice: ParentChoice;
    parentName: string;
    answer: (picked: ParentCandidate | null) => void;
  } | null>(null);

  async function linkToParent(stamped: FormResponse): Promise<FormResponse> {
    const rules = linkRulesOf(modal.layer.rules);
    if (rules.length === 0 || !cachedFeatures) return stamped;
    const layers: LinkSourceLayer[] = editableLayers
      .filter((l) => l.dataLayerId === modal.layer.dataLayerId)
      .map((l) => ({
        label: l.layerLabel,
        title: l.dataLayerTitle,
        fields: l.fields,
        features: cachedFeatures[`${l.dataLayerId}:${l.layerKey}`]?.features ?? [],
      }));
    const result = runLinkRules({
      rules: modal.layer.rules,
      fields: modal.layer.fields,
      properties: stamped,
      geometry: activeGeometry,
      layers,
    });
    let next: FormResponse = result.properties;
    for (const choice of result.choices) {
      const parentName =
        layers.find((l) => rules.find((r) => r.id === choice.ruleId)?.source?.toLowerCase() === l.label.toLowerCase())
          ?.label ?? t('fieldRuntime.parentChoiceDefaultName');
      const picked = await new Promise<ParentCandidate | null>((resolve) =>
        setParentAsk({ choice, parentName, answer: resolve }),
      );
      setParentAsk(null);
      // Go back: the collector can move the point and save again.
      if (!picked) throw new Error('');
      next = applyParentChoice(next, choice, picked.key) as FormResponse;
    }
    return next;
  }

  // The pick lists the layer's rules read, loaded when a new record opens,
  // so the form can show a filled value (a common name) as the person picks.
  const [liveSources, setLiveSources] = useState<RuleSource[]>([]);
  const [ruleZone, setRuleZone] = useState<string | undefined>(() => cachedRuleTimeZone(modal.layer.dataLayerId));
  useEffect(() => {
    if (modal.mode !== 'add' || deviceRulesOf(modal.layer.rules).length === 0) return;
    let off = false;
    void ruleTimeZoneFor({ dataLayerId: modal.layer.dataLayerId, layerKey: modal.layer.layerKey, online: isOnline }).then((z) => {
      if (!off && z) setRuleZone(z);
    });
    void loadRuleSources({
      names: pickListNamesFor(modal.layer.rules),
      online: isOnline,
      dataCollectionId,
      dataLayerId: modal.layer.dataLayerId,
      layerKey: modal.layer.layerKey,
    }).then((s) => {
      if (!off) setLiveSources(s);
    });
    return () => {
      off = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modal.mode, modal.layer.dataLayerId, modal.layer.layerKey]);
  const liveWritten = useRef<Record<string, unknown>>({});
  const warnedRecord = useRef<string | null>(null);
  const deriveValues = useCallback(
    (record: FormResponse): FormResponse =>
      liveSources.length === 0
        ? record
        : (liveFill({
            rules: modal.layer.rules,
            fields: modal.layer.fields,
            ...(modal.layer.parentKeyColumn ? { parentKeyColumn: modal.layer.parentKeyColumn } : {}),
            ...(ruleZone ? { timeZone: ruleZone } : {}),
            record,
            sources: liveSources,
            lastWritten: liveWritten.current,
          }) as FormResponse),
    [liveSources, ruleZone, modal.layer.rules, modal.layer.fields, modal.layer.parentKeyColumn],
  );

  async function applyDeviceRules(record: FormResponse): Promise<FormResponse> {
    if (deviceRulesOf(modal.layer.rules).length === 0) return record;
    const sources = await loadRuleSources({
      names: pickListNamesFor(modal.layer.rules),
      online: isOnline,
      dataCollectionId,
      dataLayerId: modal.layer.dataLayerId,
      layerKey: modal.layer.layerKey,
    });
    const zone = await ruleTimeZoneFor({
      dataLayerId: modal.layer.dataLayerId,
      layerKey: modal.layer.layerKey,
      online: isOnline,
    });
    const changed =
      modal.mode === 'edit'
        ? Object.keys(record).filter((k) => JSON.stringify(record[k]) !== JSON.stringify(modal.properties[k]))
        : undefined;
    const res = runDeviceRules({
      rules: modal.layer.rules,
      fields: modal.layer.fields,
      ...(modal.layer.parentKeyColumn ? { parentKeyColumn: modal.layer.parentKeyColumn } : {}),
      ...(zone ? { timeZone: zone } : {}),
      properties: record,
      operation: modal.mode === 'add' ? 'create' : 'update',
      ...(changed ? { changedFields: changed } : {}),
      sources,
    });
    if (res.blocked.length > 0) {
      setError(res.blocked.join(' '));
      throw new Error('');
    }
    // A check that only warns is shown once and lets the same record through
    // on the next save, so the person has seen it and chose to keep the value.
    if (res.warnings.length > 0) {
      const key = JSON.stringify(res.properties);
      if (warnedRecord.current !== key) {
        warnedRecord.current = key;
        setError(`${res.warnings.join(' ')} ${t('rules.warnSaveAgain')}`);
        throw new Error('');
      }
    }
    return res.properties as FormResponse;
  }

  async function submitResponse(response: FormResponse) {
    setError(null);
    if (newPoint && !pointPlaced) {
      setError(notPlacedMessage);
      throw new Error('');
    }
    if (vertexControl && vertexControl.count < vertexControl.min) {
      setError(shapeNeedsMessage);
      // Refuse the submit without FormRuntime repeating the message (it
      // shows a non-empty one): this form shows it, and clears it once
      // the shape has enough vertices.
      throw new Error('');
    }
    // The GPS accuracy rule: a new point placed at the fix is judged
    // against the requirement in force. Worse than it, the collector is
    // asked first; "Capture anyway" saves it, flagged for review.
    if (
      modal.mode === 'add' &&
      requiredAccuracyM !== null &&
      placedFixRef.current?.fix &&
      evaluateFix(placedFixRef.current.fix.accuracyM, requiredAccuracyM).flag &&
      !accuracyAcceptedRef.current
    ) {
      setAccuracyWarning({
        accuracyM: placedFixRef.current.fix.accuracyM,
        requiredM: requiredAccuracyM,
      });
      throw new Error('');
    }
    // GPS fix metadata stamping (#225 item 3). For add-mode features
    // only -- on edit, the existing fix was the one that mattered.
    // Walk the layer's declared fields and populate any whose name
    // matches a canonical GPS metadata key (case-insensitive) from
    // the live position. This way admins opt in by adding columns
    // with familiar names (h_accuracy, fix_at, position_source_type,
    // ...); we don't write columns the layer doesn't have, so the
    // attribute table stays the schema's source of truth.
    //
    // Recognized aliases per slot (case-insensitive, leading-underscore
    // tolerated for backwards compat with Phase A's private convention):
    //   - longitude / lon / x / gps_lon         → position.lon
    //   - latitude  / lat / y / gps_lat         → position.lat
    //   - h_accuracy / horizontal_accuracy /
    //     horiz_accuracy / accuracy / gps_accuracy_m
    //                                           → position.accuracyM
    //   - altitude / alt / alt_m / z / gps_altitude_m
    //                                           → position.altitudeM
    //   - v_accuracy / vertical_accuracy /
    //     vert_accuracy / altitude_accuracy /
    //     gps_altitude_accuracy_m               → position.altitudeAccuracyM
    //   - heading / heading_deg / gps_heading_deg
    //                                           → position.headingDeg
    //   - speed / speed_mps / gps_speed_mps     → position.speedMps
    //   - fix_at / captured_at / gps_fix_at     → ISO timestamp
    //   - position_source_type                  → "browser-geolocation"
    //   - capture_method                        → "point-collected"
    //
    // Form-supplied values always win (a user typing into a captured_at
    // field overrides our stamp); we only fill blanks.
    // Merge presetAttributes UNDER the form response so system-set
    // keys that the form doesn't surface (e.g. the parentFkColumn
    // that wires a related Status row to its parent Inspection
    // Point -- the auto-form-from-schema doesn't render a question
    // for it because it's not a user-declared field, but the value
    // still needs to land on the saved row). Form values still win
    // on collision (a preset can be overridden by typing). Edit
    // mode skips presets: the existing properties are the source
    // of truth and presets aren't carried into edit anyway.
    // #268 / #269: this fix keeps the parentFK on the saved row so
    // the related-records list filter sees the correct value AND
    // re-opening the row doesn't show empty fields.
    // The geometry is saved from the map, not as an attribute (#769).
    const answers = withoutMapGeometryAnswer(form, response);
    const responseWithPresets: FormResponse =
      modal.mode === 'add'
        ? { ...modal.presetAttributes, ...answers }
        : answers;
    // Only when the point was put at the fix; see placedAtGpsFix.
    const placedFix = placedFixRef.current?.fix ?? null;
    const gpsStamped: FormResponse =
      modal.mode === 'add' && placedFix
        ? stampGpsMetadata(
            modal.layer.fields,
            responseWithPresets,
            placedFix,
            requiredAccuracyM,
          )
        : responseWithPresets;
    // Submission bookkeeping, on adds only (an edit keeps the row's
    // original submitted_at). This path writes to the feature endpoint
    // rather than through the forms service, so nothing else fills
    // `submitted_at` / `submitted_by`: an offline-captured row and an
    // online one described the same act differently, and the responses
    // view has been papering over it by falling back to _created_at.
    //
    // Stamped HERE, above the online / queued fork, so both branches
    // send the same properties. Doing it in one branch is how the two
    // diverged in the first place.
    const stamped: FormResponse =
      modal.mode === 'add'
        ? (stampSubmissionMetadata(modal.layer.fields, gpsStamped, {
            userId: currentUserId,
            // Capture time, not sync time. Offline is the only place
            // that knows the difference and it is the one that counts.
            capturedAt: new Date().toISOString(),
          }) as FormResponse)
        : gpsStamped;
    // A new record placed on the map links itself to the parent it falls
    // in (layer link rules). One match fills the key; none or several
    // ask the collector. The server runs the same rules and decides.
    const linked: FormResponse =
      modal.mode === 'add' ? await linkToParent(stamped) : stamped;
    // Calculations and checks (layer rules) run from the pick lists the
    // device holds. A blocking check refuses the save here, with no
    // signal needed. The server applies the same rules and has the last word.
    const properties: FormResponse = await applyDeviceRules(linked);
    // Identity. For inserts the globalId is generated client-side so
    // the queue and the local feature row share a key with the
    // eventual server row: a re-drained queue (or a sync that
    // succeeded server-side but lost the success response) doesn't
    // double-create. The portal-api COALESCEs against gen_random_uuid()
    // so the server accepts our id directly.
    //
    // Minted when the form OPENED, not here, because photos are
    // captured against it while the form is still being filled in.
    const featureId = modal.featureId;
    // Schema hash on the queued record lets sync detect drift later
    // (Slice 5 doesn't act on it yet, but capturing it now means an
    // upgraded portal can reconcile without a queue migration).
    const schemaHash = await hashLayerSchema(modal.layer.fields);
    // The server observation this edit was made against. Sent as
    // `baseObservationId` so a stale edit gets a 409 instead of
    // overwriting someone else's newer one (docs/sync-protocol.md).
    const baseObservationId =
      modal.mode === 'edit' &&
      typeof modal.properties._observation_id === 'string' &&
      modal.properties._observation_id !== ''
        ? modal.properties._observation_id
        : undefined;

    // Local apply path (used by both offline mode and online mode's
    // network-failure fallback). Enqueues the operation, writes the
    // feature into IndexedDB so it's visible on the map immediately,
    // and bumps the runtime's refresh counter via the callback.
    const applyLocally = async (opts: { afterSend?: boolean } = {}): Promise<void> => {
      // enqueueEdit, not a raw put. The queue can hold an earlier
      // unsynced edit for this same feature, and folding the two
      // inside one transaction is what keeps an offline capture that
      // the user then corrects from being replaced by an update
      // against a globalId the server has never seen. A raw put here
      // is the original data-loss bug.
      // An edit never changes geometry (the form has no geometry
      // control in edit mode), and the geometry it holds came from the
      // tapped map feature: tile geometry, clipped to the tile and
      // simplified for the zoom. Queuing it made the drain PATCH that
      // fragment over the real shape. Attribute-only edits queue no
      // geometry, as the online PATCH already sends none.
      const isEdit = modal.mode !== 'add';
      const enqueued = await enqueueEdit({
        dataCollectionId,
        op: isEdit ? 'update' : 'insert',
        dataLayerId: modal.layer.dataLayerId,
        layerKey: modal.layer.layerKey,
        globalId: featureId,
        geometry: isEdit ? null : activeGeometry,
        properties,
        schemaHash,
        // Who captured it, so only this account's session ever sends
        // it. The server stamps submitted_by from the caller.
        ownerUserId: currentUserId,
        ...(baseObservationId ? { baseObservationId } : {}),
        ...(opts.afterSend ? { mayHaveReachedServer: true } : {}),
      });
      // The fold keeps the original capture time, so the cached
      // feature's timestamps must come from the surviving row rather
      // than from now, or the map and the queue disagree about when
      // the observation was made.
      const queuedAt =
        enqueued.kind === 'annihilated'
          ? new Date().toISOString()
          : enqueued.record.queuedAt;
      // Mirror into the cached features store so the map shows the
      // feature on next render. For inserts this is a fresh row; for
      // updates it overwrites the prior cached copy under the same
      // composite key. The properties carry _global_id so the popup
      // and the existing feature-id resolution paths keep working.
      // Same rule for the device copy: keep the geometry already cached
      // for an edited feature and use the form's geometry only when the
      // device has none (a feature edited online after a failed send).
      const prior = isEdit
        ? await getCachedFeature(
            dataCollectionId,
            modal.layer.dataLayerId,
            modal.layer.layerKey,
            featureId,
          )
        : null;
      const cachedFeature: CachedFeature = {
        dataCollectionId,
        dataLayerId: modal.layer.dataLayerId,
        layerKey: modal.layer.layerKey,
        globalId: featureId,
        feature: {
          type: 'Feature',
          id: featureId,
          geometry: (prior?.feature.geometry ?? activeGeometry) as GeoJSON.Geometry,
          properties: {
            ...properties,
            _global_id: featureId,
            // Keep the server token the edit was made against, so a
            // second edit before sync still carries the right base.
            ...(baseObservationId ? { _observation_id: baseObservationId } : {}),
            _created_by: currentUserId,
            _edited_by: currentUserId,
            _created_at: queuedAt,
            _edited_at: new Date().toISOString(),
          },
        },
        cachedAt: queuedAt,
      };
      await putFeatures([cachedFeature]);
      onLocalWriteApplied();
    };

    try {
      if (isOnline) {
        // Photos and signatures still pending ({ dataUrl }) go to
        // storage first, so the row keeps attachment descriptors, not
        // base64 (the form's own inputs upload when they can; this
        // catches what they could not). A failure here keeps the record
        // and queues it; the sync drain uploads them later.
        try {
          await uploadPendingAttachmentsInResponse(
            properties as Record<string, unknown>,
          );
        } catch {
          await applyLocally();
          onSubmitted();
          return;
        }
        // Online path. Try the live API first. On non-2xx (validation
        // error, schema mismatch, anything 4xx) we propagate to the
        // user so they can fix and retry; this is NOT a queue case.
        // On a network-level failure (TypeError from fetch) we DO
        // fall back to the queue so the edit is preserved.
        if (modal.mode === 'add') {
          let res: Response;
          try {
            res = await fetch(
              `/api/portal/items/${modal.layer.dataLayerId}/layers/${encodeURIComponent(
                modal.layer.layerKey,
              )}/features`,
              {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  // x-data-collection-id triggers the
                  // data_collection_feature_created notification (#229)
                  // server-side. Carries the deployment id so the
                  // BFF passthrough can forward it to portal-api.
                  'x-data-collection-id': dataCollectionId,
                },
                body: JSON.stringify({
                  features: [
                    {
                      globalId: featureId,
                      geometry: activeGeometry,
                      properties,
                    },
                  ],
                }),
              },
            );
          } catch {
            // Likely network failure during a transient blip. Stash
            // it in the queue so it doesn't get lost; auto-sync will
            // retry as soon as the radio comes back. The POST may have
            // landed with only the answer lost.
            await applyLocally({ afterSend: true });
            onSubmitted();
            return;
          }
          if (!res.ok) {
            throw new Error(await parseApiError(res, 'Could not save'));
          }
        } else {
          let res: Response;
          try {
            res = await fetch(
              `/api/portal/items/${modal.layer.dataLayerId}/layers/${encodeURIComponent(
                modal.layer.layerKey,
              )}/features/${modal.featureId}`,
              {
                method: 'PATCH',
                headers: {
                  'content-type': 'application/json',
                  // Names the deployment, so the API applies its
                  // own-edit window to an author editing their own
                  // record (#973).
                  'x-data-collection-id': dataCollectionId,
                },
                body: JSON.stringify({
                  properties,
                  ...(baseObservationId ? { baseObservationId } : {}),
                }),
              },
            );
          } catch {
            await applyLocally({ afterSend: true });
            onSubmitted();
            return;
          }
          if (!res.ok) {
            throw new Error(await parseApiError(res, 'Could not save'));
          }
        }
        // The feature is on the server, so any photo captured while
        // this form was open can go now. The online path never touches
        // the queue, so without this the file would have had nothing
        // to ride along with and would have sat on the device
        // indefinitely. A failure here is deliberately not fatal: the
        // record saved, and the file stays queued for the sweep at the
        // end of the next drain rather than failing a submit that
        // actually succeeded. The reason is handed up so the header can
        // show it; dropping it left a photo that never uploaded with
        // no explanation anywhere.
        try {
          await uploadPendingBlobsForFeature(
            {
              dataCollectionId,
              dataLayerId: modal.layer.dataLayerId,
              layerKey: modal.layer.layerKey,
              globalId: featureId,
            },
            currentUserId,
          );
        } catch (err) {
          onLocalWriteApplied();
          onBlobUploadFailed(modal.layer.layerKey, replayErrorReason(err));
        }
      } else {
        // Offline path. The browser reports !navigator.onLine so we
        // know the network is down; skip the doomed fetch and go
        // straight to the queue. The user sees the same "submitted"
        // success state as online; the difference is the edit lives
        // in IndexedDB until sync runs.
        await applyLocally();
      }
      onSubmitted();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Submit failed.');
      throw err; // FormRuntime needs to know the submit failed so it doesn't render the success state
    }
  }

  return (
    <FieldSheet
      open
      onClose={requestCancel}
      ariaLabel={
        modal.mode === 'add'
          ? t('fieldCollect.addAria', { layer: modal.layer.layerLabel })
          : t('fieldCollect.editAria', { layer: modal.layer.layerLabel })
      }
      // Half of the map (the header hides while a form is open), so
      // the other half and the centre pin stay in view; expanding to
      // 95% is for long forms.
      snapPoints={[0.5, 0.95]}
      onCoveredHeightChange={onCoveredHeightChange}
      // A downward flick must not be able to throw away a filled-in
      // form. Dragging still moves between the two snap points.
      dismissOnDrag={false}
    >
      {/* #249: Field Maps-style three-section header for the active
          collect: Cancel and the layer name. Submit is in the
          footer, for one-handed use. It sits outside the FormRuntime
          tree and associates via the formId prop / HTML form
          attribute, so the click triggers the form's existing
          onSubmit + validation. */}
      {/* input and change both bubble, so one listener here sees any
          interaction anywhere in the form without FormRuntime having
          to report dirtiness. */}
      <div
        className="flex min-h-0 flex-1 flex-col"
        onInput={markDirty}
        onChange={markDirty}
      >
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-surface-1 px-2 py-2.5">
          <button
            type="button"
            onClick={requestCancel}
            className="inline-flex h-11 shrink-0 items-center justify-center rounded-md px-3 text-base font-medium text-accent hover:bg-surface-2 active:bg-surface-3"
          >
            {t('fieldCollect.cancel')}
          </button>
          <div className="min-w-0 flex-1 text-center">
            <h2 className="truncate text-base font-semibold text-ink-0">
              {modal.mode === 'add'
                ? t('fieldCollect.addTitle', { layer: modal.layer.layerLabel })
                : t('fieldCollect.editTitle', {
                    layer: modal.layer.layerLabel,
                  })}
            </h2>
            <p className="truncate text-xs text-muted">
              {modal.layer.dataLayerTitle}
            </p>
          </div>
          {/* Submit moved to the footer, within reach of a thumb.
              This keeps the title centered against Cancel. */}
          <span aria-hidden="true" className="invisible inline-flex h-11 shrink-0 px-3 text-base font-medium">
            {t('fieldCollect.cancel')}
          </span>
        </header>
        {/* A related record says which feature it belongs to. The key
            itself is never a field the collector sees or edits. */}
        {modal.relatedParent ? (
          <p className="flex shrink-0 items-center gap-1.5 truncate border-b border-border bg-accent/10 px-3 py-2 text-sm font-medium text-ink-0">
            <Link2 className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
            <span className="truncate">
              {t('fieldRuntime.relatedParentBanner', { title: modal.relatedParent.title })}
            </span>
          </p>
        ) : null}
        {/* #249: Field Maps-style location bar. Shows the current
            position of the feature (lat/lon); Update point moves it to
            the centre pin on the map, which follows GPS after the
            map's Locate button. Only meaningful for Point geometries; for polygons /
            lines the geometry is multi-vertex and "Update Point" has
            no clear semantics. Add-mode only -- on edit, the geometry
            of an existing row isn't changed from inside the attribute
            form (geometry editing has its own tool). */}
        {modal.mode === 'add' && modal.layer.geometryType === 'point' ? (
          <div className="flex shrink-0 items-center gap-3 border-b border-border bg-surface-0 px-3 py-2">
            <div className="min-w-0 flex-1">
              <p className="text-xs font-medium uppercase tracking-wide text-muted">
                {t('fieldRuntime.location')}
              </p>
              <p className="truncate font-mono text-sm tabular-nums text-ink-0">
                {(() => {
                  const coords =
                    activeGeometry &&
                    'coordinates' in activeGeometry &&
                    Array.isArray(activeGeometry.coordinates) &&
                    typeof activeGeometry.coordinates[0] === 'number' &&
                    typeof activeGeometry.coordinates[1] === 'number'
                      ? (activeGeometry.coordinates as [number, number])
                      : null;
                  if (!coords) return t('fieldRuntime.notSet');
                  const [lon, lat] = coords;
                  // Hemisphere from the sign, on the absolute value; a
                  // fixed N and W printed Berlin as west and California
                  // as a double negative.
                  return `${Math.abs(lat).toFixed(6)}°${lat < 0 ? 'S' : 'N'}  ${Math.abs(lon).toFixed(6)}°${lon < 0 ? 'W' : 'E'}`;
                })()}
              </p>
            </div>
            <button
              type="button"
              onClick={onUpdatePoint}
              title={
                pointPlaced
                  ? t('fieldRuntime.updatePointTitle')
                  : t('fieldRuntime.addPointTitle')
              }
              className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-md bg-accent px-3 text-sm font-semibold text-accent-foreground shadow-card hover:opacity-90 disabled:opacity-50"
            >
              <Crosshair className="h-4 w-4" />
              {pointPlaced ? t('fieldRuntime.updatePoint') : t('fieldRuntime.addPoint')}
            </button>
          </div>
        ) : null}
        {/* The same bar for a new line or polygon: its vertex count and
            length or area, then Undo, Update vertex (the last vertex to
            the pin) and Add vertex (the next one at the pin). */}
        {vertexControl ? (
          <div className="flex shrink-0 flex-col gap-2 border-b border-border bg-surface-0 px-3 py-2">
            <div className="min-w-0">
              <p className="text-xs font-medium uppercase tracking-wide text-muted">
                {t('fieldRuntime.shape')}
              </p>
              <p className="truncate text-sm text-ink-0">
                {`${t('fieldRuntime.vertexCountLabel', { count: vertexControl.count })}${
                  vertexControl.count < vertexControl.min
                    ? t('fieldRuntime.vertexNeedMoreSuffix', {
                        remaining: vertexControl.min - vertexControl.count,
                      })
                    : ''
                }`}
                {vertexControl.measure ? (
                  <>
                    <span className="text-muted"> · </span>
                    <span className="font-mono tabular-nums">{vertexControl.measure}</span>
                  </>
                ) : null}
              </p>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={vertexControl.onUndo}
                disabled={vertexControl.count === 0}
                title={t('fieldRuntime.undoVertexTitle')}
                aria-label={t('fieldRuntime.undoVertex')}
                className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-border bg-surface-1 text-ink-1 hover:bg-surface-2 disabled:opacity-50"
              >
                <Undo2 className="h-4 w-4" />
              </button>
              {vertexControl.count > 0 ? (
                <button
                  type="button"
                  onClick={vertexControl.onUpdate}
                  title={t('fieldRuntime.updateVertexTitle')}
                  className="inline-flex h-10 shrink-0 items-center rounded-md border border-accent bg-surface-1 px-2.5 text-sm font-semibold text-accent hover:bg-surface-2"
                >
                  {t('fieldRuntime.updateVertex')}
                </button>
              ) : null}
              <button
                type="button"
                onClick={vertexControl.onAdd}
                title={t('fieldRuntime.addVertexTitle')}
                className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-md bg-accent px-3 text-sm font-semibold text-accent-foreground shadow-card hover:opacity-90"
              >
                <Crosshair className="h-4 w-4" />
                {t('fieldRuntime.addVertex')}
              </button>
            </div>
          </div>
        ) : null}
        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          <FormRuntime
            form={form}
            initial={initial}
            onSubmit={handleSubmit}
            {...(modal.mode === 'add' ? { deriveValues } : {})}
            submitLabel={
              modal.mode === 'add'
                ? t('fieldRuntime.saveFeature')
                : t('fieldRuntime.saveChanges')
            }
            formId={`field-form-${modal.layer.layerKey}`}
            // #249.14: header already has a Submit button. The
            // FormRuntime's bottom Submit was reading as a duplicate
            // ("what's the difference between Save Feature and
            // Submit?" - Matt). Suppress the bottom button; the
            // small "Submitting..." indicator the runtime renders
            // in its place keeps in-flight feedback visible.
            hideSubmitButton
          />
          {error ? (
            <p
              role="alert"
              className="mt-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger"
            >
              {error}
            </p>
          ) : null}
          <ParentChoiceDialog
            open={parentAsk !== null}
            parentName={parentAsk?.parentName ?? ''}
            choice={parentAsk?.choice ?? null}
            onPick={(key) => {
              const picked = parentAsk?.choice.candidates.find((c) => c.key === key) ?? null;
              parentAsk?.answer(picked);
            }}
            onCancel={() => parentAsk?.answer(null)}
          />
          {accuracyWarning ? (
            <div
              role="alertdialog"
              aria-label={t('gpsRequirement.warnTitle')}
              className="mt-2 space-y-2 rounded-md border border-warn/40 bg-warn/10 px-3 py-3 text-sm text-ink-0"
            >
              <p className="font-semibold">{t('gpsRequirement.warnTitle')}</p>
              <p>
                {t('gpsRequirement.warnBody', {
                  accuracy: accuracyWarning.accuracyM.toFixed(1),
                  required: accuracyWarning.requiredM,
                })}
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => setAccuracyWarning(null)}
                  className="inline-flex h-10 items-center rounded-md bg-accent px-3 text-sm font-semibold text-accent-foreground hover:opacity-90"
                >
                  {t('gpsRequirement.wait')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    accuracyAcceptedRef.current = true;
                    setAccuracyWarning(null);
                    const f = document.getElementById(
                      `field-form-${modal.layer.layerKey}`,
                    ) as HTMLFormElement | null;
                    f?.requestSubmit();
                  }}
                  className="inline-flex h-10 items-center rounded-md border border-border bg-surface-1 px-3 text-sm font-medium text-ink-1 hover:bg-surface-2"
                >
                  {t('gpsRequirement.captureAnyway')}
                </button>
              </div>
            </div>
          ) : null}
          {/* Attachments, in BOTH modes and with or without signal.
              This used to be edit-mode and online-only: the endpoint
              is keyed by feature id, so a feature being created had
              nothing to attach to, and the upload needed a network.
              That put the camera one save-and-reopen away from the
              moment the collector is standing in front of the subject,
              and out of reach entirely with no bars. A captured file
              is queued against the client-generated globalId, which
              exists as soon as the form opens, and uploaded by the
              drain once the feature lands. See field-attachments. */}
          <div className={formTakesPhotos ? 'mt-3' : 'mt-5 border-t border-border pt-4'}>
            <FieldAttachments
              dataCollectionId={dataCollectionId}
              dataLayerId={modal.layer.dataLayerId}
              layerKey={modal.layer.layerKey}
              globalId={modal.featureId}
              currentUserId={currentUserId}
              featureExistsOnServer={modal.mode === 'edit'}
              isOnline={isOnline}
              attachmentsEnabled={
                modal.layer.attachmentsEnabled !== false && !formTakesPhotos
              }
              hideWhenEmpty={formTakesPhotos}
            />
          </div>
          {/* Related tables under this feature: count, the latest
              records, and "Add sampling visit". Edit mode only: a
              record being added has no id on the server for a child
              to point at yet. */}
          {modal.mode === 'edit' &&
          (modal.layer.childLayers ?? []).length > 0 ? (
            <div className="mt-5 border-t border-border pt-4">
              <p className="mb-2 text-sm font-semibold uppercase tracking-wide text-ink-1">
                {t('fieldRuntime.relatedRecordsHeading')}
              </p>
              <RelatedRecordsSection
                idPrefix="form"
                childLayers={modal.layer.childLayers ?? []}
                rowsByChild={relatedRowsByChild}
                resolveChild={(layerKey) => {
                  const found = editableLayers.find(
                    (e) =>
                      e.dataLayerId === modal.layer.dataLayerId &&
                      e.layerKey === layerKey,
                  );
                  // A child marked not editable stays listed, with its
                  // Add and Open buttons off; see canWriteLayer.
                  return canWriteLayer(found, currentUserId) ? found : undefined;
                }}
                onAdd={(child, link) =>
                  onAddRelated(child, link.parentFkColumn, modal.featureId)
                }
                onOpen={(child, row) => onOpenRelated(child, row)}
                justAddedLayerKey={modal.justAddedLayerKey ?? null}
              />
            </div>
          ) : null}
        </div>
        {/* Submit sits at the bottom of the sheet so it can be reached
            with the thumb of the hand holding the phone. A button at
            the top corner needs a second hand. */}
        <div className="shrink-0 border-t border-border bg-surface-1 px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
          <button
            type="submit"
            form={`field-form-${modal.layer.layerKey}`}
            disabled={submitting}
            aria-busy={submitting}
            className="inline-flex h-12 w-full items-center justify-center gap-2 rounded-md bg-accent px-4 text-base font-semibold text-accent-foreground shadow-card hover:opacity-90 active:opacity-80 disabled:opacity-50"
          >
            {submitting ? <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" /> : null}
            {t('fieldCollect.submit')}
          </button>
        </div>
      </div>
    </FieldSheet>
  );
}

/**
 * Locate-me FAB. Bottom-left of the canvas, opposite the layer-toggle
 * button at top-left so the worker's thumb stays in one corner per
 * action class. Three visual states tied to the GPS hook:
 *
 *   - idle / requesting / denied -> outlined icon, neutral tint
 *   - watching, follow=false     -> outlined icon, accent tint
 *   - follow=true                -> filled accent + small "live" pulse
 *
 * Tap behavior is controlled entirely by the parent (the runtime
 * decides whether to start, recenter, or toggle follow); this
 * component just renders the appropriate visual.
 */
function FieldLocateButton({
  gpsStatus,
  hasPosition,
  follow,
  accuracyM,
  sideClassName,
  bottom,
  onTap,
}: {
  gpsStatus: import('./use-geolocation').GpsStatus;
  hasPosition: boolean;
  follow: boolean;
  accuracyM: number | null;
  /** `right-4` or `left-4`, from the left-handed setting. */
  sideClassName: string;
  /** CSS `bottom`, so the button stacks above the + button. */
  bottom: string;
  onTap: () => void;
}) {
  const t = useT();
  const tone =
    gpsStatus === 'denied' || gpsStatus === 'unavailable'
      ? 'bg-surface-1 border-border text-muted'
      : follow
        ? 'bg-accent border-accent text-accent-foreground'
        : hasPosition
          ? 'bg-surface-1 border-border text-accent'
          : 'bg-surface-1 border-border text-accent';
  const label =
    gpsStatus === 'idle'
      ? t('fieldGps.showMyLocation')
      : gpsStatus === 'requesting'
        ? t('fieldGps.acquiringLocation')
        : gpsStatus === 'denied'
          ? t('fieldGps.permissionDenied')
          : gpsStatus === 'unavailable'
            ? t('fieldGps.locationUnavailable')
            : follow
              ? t('fieldGps.following')
              : hasPosition
                ? t('fieldGps.centerOnLocation', {
                    accuracy:
                      accuracyM === null
                        ? t('fieldGps.accuracyUnknown')
                        : accuracyM < 1
                          ? '<1'
                          : Math.round(accuracyM),
                  })
                : t('fieldGps.showMyLocation');
  return (
    <button
      type="button"
      onClick={onTap}
      title={label}
      aria-label={label}
      aria-pressed={follow}
      disabled={
        gpsStatus === 'requesting' ||
        gpsStatus === 'denied' ||
        gpsStatus === 'unavailable'
      }
      // #772: bottom corner, above the + button, side from the
      // left-handed setting. Kept a circle because the filled accent
      // state reads as "live tracking". h-12 at right-4 / left-4
      // centers it over the h-14 + button at right-3 / left-3.
      style={{ bottom }}
      className={`absolute ${sideClassName} z-10 inline-flex h-12 w-12 items-center justify-center rounded-full border shadow-card transition-colors disabled:opacity-50 ${tone}`}
    >
      {gpsStatus === 'requesting' ? (
        <Loader2 className="h-5 w-5 animate-spin" />
      ) : follow ? (
        <Crosshair className="h-5 w-5" />
      ) : (
        <LocateFixed className="h-5 w-5" />
      )}
    </button>
  );
}

/**
 * #253: Field-Maps-style feature popup. Bottom sheet rendered when
 * the user taps a feature on the canvas. Two modes:
 *
 *   - list: tapped a point with multiple overlapping features.
 *     Renders one row per hit with the layer label as a header
 *     group, the row's title (first non-system property), and a
 *     chevron. Tap a row to drill into detail.
 *   - detail: single feature view. Header has back arrow (when
 *     coming from a list), feature title, and X close. Body shows
 *     the full attribute table; an action bar at top has Edit /
 *     Copy / Delete (Delete is a follow-up).
 *
 * Two height states: default (~55vh) and expanded (~92vh). The
 * chevron in the header toggles. Tap-on-backdrop is intentionally
 * NOT a dismiss path -- a stray tap on the map shouldn't lose the
 * worker's feature context. X is the dismiss.
 */
function FieldFeaturePopupSheet({
  state,
  dataCollectionId,
  currentUserId,
  isOnline,
  editableLayers,
  onChangeState,
  onClose,
  onEdit,
  onCopy,
  onNavigate,
  onOpenRelated,
  onAddRelated,
  onCoveredHeightChange,
}: {
  state: NonNullable<FeatureSheetState>;
  /** #265: data_collection id for the offline-queue read in
   *  useRelatedRowsByChild. Same value that the runtime hands to the
   *  FormModal. */
  dataCollectionId: string;
  /** The account the queue and the pending files are read as: only
   *  this account's queued child rows and photos are shown. */
  currentUserId: string;
  /** #265: drives whether the related-records hook fetches from the
   *  API or only renders queued offline rows. */
  isOnline: boolean;
  /** #265: the runtime's full editable-layer list. The popup looks up
   *  a child layer key against this when the user taps a related row
   *  so the FormModal can open with the full EditableLayer (fields,
   *  form binding, etc.). */
  editableLayers: EditableLayer[];
  onChangeState: (next: FeatureSheetState) => void;
  onClose: () => void;
  onEdit: (hit: FeatureSheetHit) => void;
  onCopy: (hit: FeatureSheetHit) => void;
  onNavigate: (hit: FeatureSheetHit) => void;
  /** Reports how much of the map this sheet covers, so the runtime can
   *  pad the camera out from under it. */
  onCoveredHeightChange: (px: number) => void;
  /** #265: open a child related record straight from the popup. The
   *  runtime owns the FormModal so the popup just hands off the
   *  resolved (childLayer, feature) pair. */
  onOpenRelated: (
    childLayer: EditableLayer,
    feature: {
      id: string;
      properties: Record<string, unknown>;
      geometry: GeoJSON.Geometry | null;
    },
    parentTitle: string,
  ) => void;
  /** Add a related record under the feature shown. */
  onAddRelated: (
    childLayer: EditableLayer,
    parentFkColumn: string,
    parentFeatureId: string,
    parentGeometry: GeoJSON.Geometry | null,
    parentTitle: string,
  ) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const [attachmentCount, setAttachmentCount] = useState(0);
  // The cast that used to be here is gone: the props are the real
  // types now, so the sheet and the runtime are checked against the
  // same declaration instead of agreeing by convention.
  const concrete = state;

  const expanded = concrete.expanded;

  // #265: in detail mode, surface the parent feature's child-layer
  // rows under the attribute table. We pull the editable layer's
  // childLayers descriptor (the same one the FormModal uses) and
  // pass parentDataLayerId + parentId to the shared hook. Hook is
  // called unconditionally so React's rules-of-hooks stay happy in
  // list mode (the hook's first guard short-circuits on a null
  // parentId).
  const detailHit = concrete.mode === 'detail' ? concrete.hit : null;
  const hitWritable =
    concrete.mode === 'detail' &&
    canWriteLayer(concrete.hit.editable, currentUserId);
  const parentEditable =
    detailHit && detailHit.editable && detailHit.globalId
      ? detailHit.editable
      : null;
  const relatedRowsByChild = useRelatedRowsByChild({
    parentDataLayerId: parentEditable?.dataLayerId ?? null,
    parentId:
      parentEditable && detailHit?.globalId ? detailHit.globalId : null,
    childLayers: parentEditable?.childLayers,
    dataCollectionId,
    isOnline,
    currentUserId,
  });
  const parentTitle = detailHit
    ? (pickRowTitle(detailHit.properties) ?? detailHit.layerLabel)
    : '';
  const relatedChildren =
    parentEditable && detailHit?.globalId ? (parentEditable.childLayers ?? []) : [];
  const jumpTo = (id: string) => {
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    // The sheet covers the lower part of the canvas; everything above
    // it stays tappable, so a tap on the map queries new features and
    // replaces the sheet.
    <FieldSheet
      open
      onClose={onClose}
      ariaLabel={t('fieldRuntime.featureDetailsSheet')}
      snapPoints={[0.55, 0.92]}
      initialSnap={expanded ? 1 : 0}
      onCoveredHeightChange={onCoveredHeightChange}
      // The chevron in the header and a drag now do the same thing,
      // so the two cannot disagree about how tall the sheet is.
      onSnapChange={(index) => {
        onChangeState({ ...concrete, expanded: index === 1 });
      }}
    >
      <div className="flex min-h-0 flex-1 flex-col">
        {/* Header: back-or-X button on the left, title in the
            middle, expand-chevron + X on the right. The back button
            only appears when we drilled in from a list. */}
        <header className="flex shrink-0 items-center gap-2 border-b border-border bg-surface-1 px-2 py-2.5">
          {concrete.mode === 'detail' && concrete.from === 'list' ? (
            <button
              type="button"
              onClick={() => {
                onChangeState({
                  mode: 'list',
                  hits: concrete.listHits,
                  total: concrete.listTotal,
                  expanded: concrete.expanded,
                });
              }}
              aria-label={t('fieldRuntime.sheetBackToListAria')}
              className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-ink-1 hover:bg-surface-2 active:bg-surface-3"
            >
              <ArrowLeft className="h-5 w-5" />
            </button>
          ) : (
            <span className="h-10 w-10 shrink-0" aria-hidden="true" />
          )}
          <div className="min-w-0 flex-1 text-center">
            {concrete.mode === 'list' ? (
              <h2 className="truncate text-base font-semibold text-ink-0">
                {concrete.total !== undefined &&
                concrete.total > concrete.hits.length
                  ? t('fieldRuntime.recordsNearest', {
                      shown: concrete.hits.length,
                      total: concrete.total,
                    })
                  : t('fieldRuntime.sheetItemCount', {
                      count: concrete.hits.length,
                    })}
              </h2>
            ) : (
              <>
                <h2 className="truncate text-base font-semibold text-ink-0">
                  {pickRowTitle(concrete.hit.properties) ??
                    concrete.hit.layerLabel}
                </h2>
                <p className="truncate text-xs text-muted">
                  {concrete.hit.layerLabel}
                </p>
              </>
            )}
          </div>
          <button
            type="button"
            onClick={() => {
              onChangeState({
                ...concrete,
                expanded: !concrete.expanded,
              } as typeof concrete);
            }}
            aria-label={
              expanded
                ? t('fieldRuntime.sheetCollapseAria')
                : t('fieldRuntime.sheetExpandAria')
            }
            className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-ink-1 hover:bg-surface-2 active:bg-surface-3"
          >
            <ChevronUp
              className={`h-5 w-5 transition-transform ${
                expanded ? 'rotate-180' : ''
              }`}
            />
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('fieldRuntime.closeAria')}
            className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-ink-1 hover:bg-surface-2 active:bg-surface-3"
          >
            <X className="h-5 w-5" />
          </button>
        </header>

        {/* Action bar (detail mode only). Edit / Copy as primary;
            the More menu can land in a follow-up. */}
        {concrete.mode === 'detail' ? (
          <div className="flex shrink-0 items-center gap-2 border-b border-border bg-surface-0 px-3 py-2">
            <button
              type="button"
              disabled={!concrete.hit.geometry}
              onClick={() => onNavigate(concrete.hit)}
              className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-md border border-border bg-surface-1 px-3 text-sm font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50"
              title={t('fieldRuntime.sheetNavigateTitle')}
            >
              <Navigation className="h-4 w-4" />
              {t('fieldRuntime.sheetNavigate')}
            </button>
            <button
              type="button"
              disabled={!hitWritable || !concrete.hit.globalId}
              onClick={() => onEdit(concrete.hit)}
              className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-md border border-border bg-surface-1 px-3 text-sm font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50"
              title={
                hitWritable
                  ? t('fieldRuntime.sheetEditTitle')
                  : t('fieldRuntime.relatedNoEditAccess')
              }
            >
              <Crosshair className="h-4 w-4" />
              {t('fieldRuntime.sheetEdit')}
            </button>
            <button
              type="button"
              disabled={!hitWritable}
              onClick={() => onCopy(concrete.hit)}
              className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-md border border-border bg-surface-1 px-3 text-sm font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50"
              title={
                hitWritable
                  ? t('fieldRuntime.sheetCopyTitle')
                  : t('fieldRuntime.relatedNoEditAccess')
              }
            >
              <Plus className="h-4 w-4" />
              {t('fieldRuntime.sheetCopy')}
            </button>
          </div>
        ) : null}

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {concrete.mode === 'list' ? (
            concrete.hits.length === 0 ? (
              <p className="px-4 py-6 text-center text-base text-muted">
                {t('fieldRuntime.noRecordsInView')}
              </p>
            ) : (
            <ul className="divide-y divide-border">
              {concrete.hits.map((hit, i) => (
                <li key={`${hit.mapLayerId}-${hit.globalId ?? i}`}>
                  <button
                    type="button"
                    onClick={() => {
                      onChangeState({
                        mode: 'detail',
                        hit,
                        from: 'list',
                        listHits: concrete.hits,
                        listTotal: concrete.total,
                        expanded: concrete.expanded,
                      });
                    }}
                    className="flex w-full items-start gap-3 px-3 py-3 text-left hover:bg-surface-2"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-semibold uppercase tracking-wide text-muted">
                        {hit.layerLabel}
                      </p>
                      <p className="truncate text-base font-medium text-ink-0">
                        {pickRowTitle(hit.properties) ??
                          hit.globalId?.slice(0, 8) ??
                          t('fieldRuntime.sheetUnnamed')}
                      </p>
                    </div>
                    <ChevronUp
                      className="mt-1 h-4 w-4 shrink-0 rotate-90 text-muted"
                      aria-hidden="true"
                    />
                  </button>
                </li>
              ))}
            </ul>
            )
          ) : (
            <>
              {/* Jump chips: a long attribute list pushes the related
                  records and attachments far down, so they are named
                  up here too, with their counts. */}
              {parentEditable && detailHit?.globalId &&
              (relatedChildren.length > 0 || attachmentCount > 0) ? (
                <div className="flex flex-wrap gap-1.5 border-b border-border px-3 py-2">
                  {relatedChildren.map((c) => {
                    const rs = relatedRowsByChild[c.layerKey];
                    return (
                      <button
                        key={c.layerKey}
                        type="button"
                        onClick={() => jumpTo(relatedSectionId('sheet', c.layerKey))}
                        aria-label={t('fieldRuntime.relatedJumpTo', { section: c.layerLabel })}
                        className="inline-flex h-9 items-center gap-1.5 rounded-full border border-border bg-surface-1 px-3 text-sm font-medium text-ink-0 hover:bg-surface-2"
                      >
                        {c.layerLabel}
                        {rs && !rs.loading ? (
                          <span className="text-muted tabular-nums">{rs.rows.length}</span>
                        ) : null}
                      </button>
                    );
                  })}
                  {attachmentCount > 0 ? (
                    <button
                      type="button"
                      onClick={() => jumpTo('sheet-attachments')}
                      aria-label={t('fieldRuntime.relatedJumpTo', {
                        section: t('fieldAttachments.heading'),
                      })}
                      className="inline-flex h-9 items-center gap-1.5 rounded-full border border-border bg-surface-1 px-3 text-sm font-medium text-ink-0 hover:bg-surface-2"
                    >
                      <Paperclip className="h-3.5 w-3.5" aria-hidden="true" />
                      {t('fieldAttachments.heading')}
                      <span className="text-muted tabular-nums">{attachmentCount}</span>
                    </button>
                  ) : null}
                </div>
              ) : null}
              {isBelowGpsRequirement(concrete.hit.properties['gps_below_requirement']) ? (
                <p
                  role="note"
                  className="border-b border-border bg-warn/10 px-3 py-2 text-sm text-ink-0"
                >
                  {gpsBelowRequirementNote(
                    t,
                    locale,
                    concrete.hit.properties['gps_accuracy_m'],
                  )}
                </p>
              ) : null}
              <dl className="divide-y divide-border">
                {Object.entries(concrete.hit.properties).map(([k, v]) => (
                  <div key={k} className="px-3 py-2">
                    <dt className="text-xs uppercase tracking-wide text-muted">
                      {k}
                    </dt>
                    <dd className="mt-0.5 wrap-break-word text-sm text-ink-0">
                      {v === null || v === undefined || v === ''
                        ? (
                            <span className="text-muted">
                              {t('fieldRuntime.sheetEmptyValue')}
                            </span>
                          )
                        : typeof v === 'object'
                          ? JSON.stringify(v)
                          : (formatTimedValue(v, locale) ?? String(v))}
                    </dd>
                  </div>
                ))}
                {Object.keys(concrete.hit.properties).length === 0 ? (
                  <div className="px-3 py-4 text-sm text-muted">
                    {t('fieldRuntime.sheetNoAttributes')}
                  </div>
                ) : null}
              </dl>

              {/* #267: attachments, read-only. The popup is a read
                  view; capture lives behind its Edit action. Uses the
                  field component rather than the portal gallery so a
                  photo taken minutes ago and still waiting to upload
                  shows up here: offline the server list is empty by
                  definition, and an empty gallery over a feature the
                  collector has just photographed reads as the photo
                  having been lost. */}
              {parentEditable && detailHit?.globalId ? (
                <div
                  id="sheet-attachments"
                  className="scroll-mt-2 border-t border-border bg-surface-0/50 px-3 py-3"
                >
                  <FieldAttachments
                    onCountChange={setAttachmentCount}
                    dataCollectionId={dataCollectionId}
                    dataLayerId={parentEditable.dataLayerId}
                    layerKey={parentEditable.layerKey}
                    globalId={detailHit.globalId}
                    currentUserId={currentUserId}
                    featureExistsOnServer
                    isOnline={isOnline}
                    canCapture={false}
                    attachmentsEnabled={
                      parentEditable.attachmentsEnabled !== false
                    }
                  />
                </div>
              ) : null}

              {/* #265: related records under the attachments, with the
                  count, the latest few and "Add sampling visit", so a
                  collector learns what is there without opening
                  anything (Field Maps hides this behind "Related"). */}
              {parentEditable && detailHit?.globalId && relatedChildren.length > 0 ? (
                <div className="border-t border-border bg-surface-0/50 px-3 py-3">
                  <RelatedRecordsSection
                    idPrefix="sheet"
                    childLayers={relatedChildren}
                    rowsByChild={relatedRowsByChild}
                    resolveChild={(layerKey) => {
                      // Sublayer keys are unique only inside one data
                      // layer, so match the parent's data layer too.
                      const found = editableLayers.find(
                        (e) =>
                          e.dataLayerId === parentEditable.dataLayerId &&
                          e.layerKey === layerKey,
                      );
                      return canWriteLayer(found, currentUserId) ? found : undefined;
                    }}
                    onAdd={(child, link) =>
                      onAddRelated(
                        child,
                        link.parentFkColumn,
                        detailHit.globalId!,
                        detailHit.geometry,
                        parentTitle,
                      )
                    }
                    onOpen={(child, row) => onOpenRelated(child, row, parentTitle)}
                    justAddedLayerKey={
                      concrete.mode === 'detail' ? (concrete.justAddedLayerKey ?? null) : null
                    }
                  />
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>
    </FieldSheet>
  );
}

/**
 * #249.18: thin always-visible GPS accuracy strip rendered between
 * the field-runtime header and the canvas. Field Maps shows the
 * fix accuracy in a similar band so the worker doesn't have to be
 * mid-capture to know whether their position is trustworthy.
 *
 * States:
 *   - idle / requesting / denied / unavailable: nothing renders.
 *     The strip only surfaces once we have an actual fix.
 *   - watching with a fix: shows "GPS accuracy <N> m" with the
 *     band-tinted background (excellent/good = emerald, fair =
 *     amber, poor = rose) so a glance gives both the number and a
 *     fitness assessment.
 *
 * Two visual styles intentionally match: the during-collect banner
 * inside the canvas + this header strip use the same gpsAccuracyBand
 * helper so the worker sees the same color whether the form is open
 * or closed.
 */
function FieldGpsStrip({
  gpsStatus,
  accuracyM,
  gnss,
  receiverStatus,
}: {
  gpsStatus: import('./use-geolocation').GpsStatus;
  accuracyM: number | null;
  /** Receiver details when the fix came from an external receiver. */
  gnss: import('./use-geolocation').GnssDetails | null;
  receiverStatus: import('./use-geolocation').ExternalGnssStatus;
}) {
  const t = useT();
  if (receiverStatus === 'waiting' && !gnss) {
    return (
      <div
        aria-live="polite"
        className="flex shrink-0 items-center justify-center gap-1.5 border-b border-border bg-surface-1 px-3 py-2 text-sm font-semibold text-warn"
      >
        <LocateFixed className="h-4 w-4" aria-hidden="true" />
        {t('fieldGps.receiverWaiting')}
      </div>
    );
  }
  // A refused or missing fix has to be VISIBLE. It used to live only
  // in the locate button's `title` and `aria-label`, neither of which
  // a thumb can reach: the button greyed out, tapping it did nothing,
  // and the collector had no way to learn why or what to do. Every
  // stamped position on the deployment depends on this working, so it
  // is worth a line of the viewport.
  if (gpsStatus === 'denied' || gpsStatus === 'unavailable') {
    return (
      <div
        aria-live="polite"
        className="flex shrink-0 items-center justify-center gap-1.5 border-b border-warn/30 bg-warn/10 px-3 py-1.5 text-sm font-semibold text-warn"
      >
        <CircleSlash className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate">
          {gpsStatus === 'denied'
            ? t('fieldGps.denied')
            : t('fieldGps.unavailable')}
        </span>
      </div>
    );
  }
  if (gpsStatus !== 'watching' || accuracyM === null) return null;
  const band = gpsAccuracyBand(accuracyM);
  const tone =
    band === 'excellent' || band === 'good'
      ? 'text-success'
      : band === 'fair'
        ? 'text-warn'
        : 'text-danger';
  return (
    <div
      aria-live="polite"
      className={`flex shrink-0 items-center justify-center gap-1.5 border-b border-border bg-surface-1 px-3 py-2 text-sm font-semibold ${tone}`}
    >
      <LocateFixed className="h-4 w-4" aria-hidden="true" />
      {gnss
        ? t(gnss.accuracyFromReceiver ? 'fieldGps.receiverAccuracy' : 'fieldGps.receiverAccuracyEstimated', {
            fixType: gnss.fixTypeLabel,
            sats: gnss.satellites === null ? '?' : String(gnss.satellites),
            meters: formatReceiverMeters(accuracyM),
          })
        : t('fieldGps.accuracy', {
            meters: accuracyM < 1 ? '<1' : String(Math.round(accuracyM)),
          })}
    </div>
  );
}

/** Receiver accuracy: centimeters matter, so keep two decimals under 1 m. */
function formatReceiverMeters(m: number): string {
  if (m < 1) return m.toFixed(2);
  if (m < 10) return m.toFixed(1);
  return String(Math.round(m));
}

/**
 * #249.15: zoom in / zoom out / reset-north cluster. Replaces
 * MapLibre's built-in NavigationControl (29px buttons).
 *
 * The compass is an h-12 round button at the top of the thumb stack,
 * one step above Layers and on the hand's side, as in the Android and
 * iOS apps. Its needle (navigation-2, in the accent colour) rotates
 * with the map's bearing via map.on('rotate'). Tapping resets bearing
 * AND pitch to 0, so a 3D pitch caught from a two-finger drag unwinds
 * too.
 *
 * The zoom + / - pair sits top-right. It is visible when any pointer is
 * fine (mouse, trackpad) and visually hidden but still reachable for
 * screen readers otherwise, since touch screens zoom by pinch.
 */
function FieldNavCluster({
  mapRef,
  handedness,
  bottom,
}: {
  mapRef: React.MutableRefObject<maplibregl.Map | null>;
  handedness: Handedness;
  /** CSS bottom offset: the compass sits at the top of the thumb stack,
   *  one step above Layers, as in the Android and iOS apps. */
  bottom: string;
}) {
  const t = useT();
  const [bearing, setBearing] = useState(0);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return undefined;
    const update = () => {
      setBearing(map.getBearing());
    };
    update();
    map.on('rotate', update);
    return () => {
      map.off('rotate', update);
    };
  }, [mapRef]);

  const side = handedness === 'left' ? 'left-4' : 'right-4';
  return (
    <>
      {/* Zoom is by pinch on a touch screen, as in the native apps. The
          buttons stay visible for a mouse or trackpad (any-pointer: fine)
          and stay in the page, visually hidden, for screen readers. */}
      <div className="absolute right-3 top-3 z-10 flex flex-col overflow-hidden rounded-md border border-border bg-surface-1 shadow-card [@media(not_(any-pointer:fine))]:sr-only">
        <button
          type="button"
          onClick={() => mapRef.current?.zoomIn()}
          aria-label={t('fieldRuntime.zoomInAria')}
          className="inline-flex h-11 w-11 items-center justify-center hover:bg-surface-2"
        >
          <Plus className="h-6 w-6 text-accent" />
        </button>
        <button
          type="button"
          onClick={() => mapRef.current?.zoomOut()}
          aria-label={t('fieldRuntime.zoomOutAria')}
          className="inline-flex h-11 w-11 items-center justify-center border-t border-border hover:bg-surface-2"
        >
          <Minus className="h-6 w-6 text-accent" />
        </button>
      </div>
      {/* The compass, top of the thumb stack on the hand's side. */}
      <button
        type="button"
        onClick={() => {
          // #249.15: reset bearing AND pitch to 0 with one tap, so a
          // 3D pitch caught from a two-finger drag does not linger.
          mapRef.current?.easeTo({ bearing: 0, pitch: 0, duration: 300 });
        }}
        aria-label={t('fieldRuntime.resetBearingAria')}
        className={`absolute ${side} z-10 inline-flex h-12 w-12 items-center justify-center rounded-full border border-border bg-surface-1 shadow-card hover:bg-surface-2`}
        style={{ bottom }}
      >
        <Navigation2
          className="h-6 w-6 text-accent"
          // The needle points at north: MapLibre's bearing is the
          // camera's heading, so the rotation is its inverse.
          style={{ transform: `rotate(${-bearing}deg)` }}
        />
      </button>
    </>
  );
}

/**
 * The on/off switch drawn inside a role="switch" button: a 51x31 track
 * with a border, so the off state reads on a light surface (a white
 * knob on a plain grey track does not). One design for the More menu
 * settings and the layer rows, matching the native apps' switches.
 */
function FieldSwitch({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={`relative mt-0.5 inline-flex h-[31px] w-[51px] shrink-0 rounded-full border transition-colors ${
        checked ? 'border-accent bg-accent' : 'border-border bg-surface-2'
      }`}
    >
      <span
        className={`absolute top-[1px] h-[27px] w-[27px] rounded-full bg-white shadow-card transition-transform ${
          checked ? 'translate-x-[21px]' : 'translate-x-[1px]'
        }`}
      />
    </span>
  );
}

/**
 * Field-Maps-style "More" menu in the top-right of the field
 * runtime header. Replaces the connectivity pill / persistence
 * badge / download button / PWA install button cluster that used to
 * fill the right side. All of those affordances are still present;
 * they're just collected into one dropdown so the canvas isn't
 * crowded by chrome.
 *
 * The dropdown is a self-contained popover with a backdrop that
 * dismisses on outside-tap. Status rows in the menu are read-only;
 * actions (Refresh offline cache, Install app) are buttons.
 */
function FieldMoreMenu({
  mapTitle,
  isOnline,
  cachedAt,
  persistentState,
  downloadInFlight,
  hasCache,
  queueCount,
  parkedForOthers,
  gpsStatus,
  gpsAccuracyM,
  receiver,
  onConnectReceiver,
  onDisconnectReceiver,
  onDownload,
  onRemoveCache,
  onSaveCopy,
  onImportCopy,
  handedness,
  onHandednessChange,
  snapping,
  onToggleSnapping,
  gpsRequirement,
}: {
  /** The collection's accuracy requirement and this device's stricter
   *  one, when the collection sets any. */
  gpsRequirement?: {
    collectionM: number;
    userM: number | null;
    onChange: (m: number | null) => void;
  } | null;
  mapTitle: string;
  isOnline: boolean;
  cachedAt: string | null;
  persistentState: 'unknown' | 'persistent' | 'best-effort';
  downloadInFlight: boolean;
  hasCache: boolean;
  /** This account's unsynced edits and files. Drives the refresh
   *  warning and, with `parkedForOthers`, the remove warning. */
  queueCount: number;
  /** Unsynced rows and files another account left on this device.
   *  Not this account's to sync, so they stay out of the refresh
   *  warning, but removing the deployment destroys them too. */
  parkedForOthers: number;
  gpsStatus: import('./use-geolocation').GpsStatus;
  gpsAccuracyM: number | null;
  receiver: import('./use-geolocation').ExternalGnssState;
  onConnectReceiver: () => void;
  onDisconnectReceiver: () => void;
  onDownload: () => void;
  onRemoveCache: () => void;
  onSaveCopy: () => void;
  onImportCopy: (file: File) => Promise<string>;
  handedness: Handedness;
  onHandednessChange: (next: Handedness) => void;
  snapping: boolean;
  onToggleSnapping: () => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [importNote, setImportNote] = useState<string | null>(null);
  // Two-tap confirm for the destructive Remove action: first tap arms
  // the button (turns red, label flips to Confirm), second tap commits.
  // Cheaper than a full modal on mobile and stays inside the popover.
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  // Same two-tap pattern, but only triggered when the queue has
  // unsynced edits. Refresh itself is non-destructive (downloadDeployment
  // upserts cached features and never touches the queue store), but
  // the runtime renders from cached features, so after a refresh the
  // user sees server state and any locally-edited rows look "lost"
  // until the queue drains. Warning the user lets them sync first.
  const [confirmingRefresh, setConfirmingRefresh] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  // Outside-tap dismisses. Field workers expect tap-on-canvas to do
  // map work, not stay-trapped-in-menu, so a global listener wins
  // over an internal click handler.
  useEffect(() => {
    if (!open) return;
    function onDoc(e: MouseEvent) {
      if (!rootRef.current) return;
      if (rootRef.current.contains(e.target as Node)) return;
      setOpen(false);
    }
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  // Reset the armed-confirm states whenever the menu closes so the
  // next time the user opens it they see the safe label again.
  useEffect(() => {
    if (!open) {
      setConfirmingRemove(false);
      setConfirmingRefresh(false);
    }
  }, [open]);

  const connStatus = isOnline
    ? {
        label: t('fieldRuntime.connectionOnline'),
        tone: 'text-success' as const,
      }
    : hasCache
      ? {
          label: t('fieldRuntime.connectionOfflineCached'),
          tone: 'text-warn' as const,
        }
      : {
          label: t('fieldRuntime.connectionOfflineNoCache'),
          tone: 'text-danger' as const,
        };

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label={t('fieldRuntime.moreOptionsAria')}
        aria-expanded={open}
        className="inline-flex h-11 w-11 items-center justify-center rounded-full text-accent hover:bg-surface-2"
      >
        <MoreVertical className="h-6 w-6" strokeWidth={2.25} />
      </button>
      {open ? (
        <>
          {/* A tap on the map behind the sheet closes it, as before. */}
          <div
            aria-hidden="true"
            className="fixed inset-0 z-20 bg-black/30"
            onClick={() => setOpen(false)}
          />
          {/* A bottom sheet of 56 px rows, as in the Android and iOS
              apps: a small dropdown is hard to hit with gloves. */}
          <div
            role="menu"
            className="fixed inset-x-0 bottom-0 z-30 max-h-[85dvh] overflow-y-auto rounded-t-xl border-t border-border bg-surface-1 pb-[env(safe-area-inset-bottom)] shadow-overlay"
          >
          <div className="border-b border-border px-4 pb-3 pt-2">
            <div
              aria-hidden="true"
              className="mx-auto mb-2 h-1 w-10 rounded-full bg-border"
            />
            <p className="text-xs font-medium uppercase tracking-wide text-muted">
              {t('fieldRuntime.mapHeading')}
            </p>
            <p className="mt-0.5 truncate text-lg font-semibold text-ink-0">
              {mapTitle}
            </p>
          </div>
          <ul className="py-1 text-base">
            <li className="flex min-h-[44px] items-center justify-between gap-2 px-4 py-2 text-base">
              <span className="text-muted">
                {t('fieldRuntime.connection')}
              </span>
              <span className={`font-medium ${connStatus.tone}`}>
                {connStatus.label}
              </span>
            </li>
            {cachedAt ? (
              <li className="flex min-h-[44px] items-center justify-between gap-2 px-4 py-2 text-base">
                <span className="text-muted">
                  {t('fieldRuntime.lastCached')}
                </span>
                <span className="text-ink-1">
                  <RelativeTime value={cachedAt} />
                </span>
              </li>
            ) : null}
            {persistentState !== 'unknown' ? (
              <li className="flex min-h-[44px] items-center justify-between gap-2 px-4 py-2 text-base">
                <span className="text-muted">{t('fieldRuntime.storage')}</span>
                <span
                  className={
                    persistentState === 'persistent'
                      ? 'text-success'
                      : 'text-warn'
                  }
                >
                  {persistentState === 'persistent'
                    ? t('fieldRuntime.storagePersistent')
                    : t('fieldRuntime.storageBestEffort')}
                </span>
              </li>
            ) : null}
            {/* GPS row (Phase A5). Surfaces the watch state + the
                latest accuracy band so the worker can tell at a
                glance whether the next tap-to-add will be precise.
                Only renders when the watch is active or has been
                active; idle = the user hasn't asked for location yet
                and we shouldn't pretend to know anything. */}
            {gpsStatus !== 'idle' ? (
              <li className="flex min-h-[44px] items-center justify-between gap-2 px-4 py-2 text-base">
                <span className="text-muted">{t('fieldGps.label')}</span>
                <span
                  className={
                    gpsStatus === 'denied' || gpsStatus === 'unavailable'
                      ? 'text-danger'
                      : gpsStatus === 'requesting'
                        ? 'text-muted'
                        : (() => {
                            const band = gpsAccuracyBand(gpsAccuracyM);
                            return band === 'excellent' || band === 'good'
                              ? 'text-success'
                              : band === 'fair'
                                ? 'text-warn'
                                : 'text-danger';
                          })()
                  }
                >
                  {gpsStatus === 'denied'
                    ? t('fieldGps.statusDenied')
                    : gpsStatus === 'unavailable'
                      ? t('fieldGps.statusUnavailable')
                      : gpsStatus === 'requesting'
                        ? t('fieldGps.statusAcquiring')
                        : gpsStatus === 'error'
                          ? t('fieldGps.statusError')
                          : gpsAccuracyM === null
                            ? t('fieldGps.statusWatching')
                            : t('fieldGps.statusMeters', {
                                meters:
                                  gpsAccuracyM < 1
                                    ? '<1'
                                    : Math.round(gpsAccuracyM),
                              })}
                </span>
              </li>
            ) : null}
          </ul>
          <div className="border-t border-border py-1">
            {/* Refresh + queue safety: when the queue has unsynced
                edits, refreshing pulls server state and the locally
                edited rows look "lost" until the queue drains in the
                background. The records are still safe (downloadDeployment
                never touches the queue), but the visual gap rattles
                users. Two-tap arm/confirm with an inline warning gives
                them the option to sync first. With an empty queue,
                refresh runs straight through. */}
            {confirmingRefresh && hasCache && queueCount > 0 ? (
              <p className="px-2 pt-1 text-xs text-warn">
                {t('fieldOffline.refreshUnsyncedWarn', { count: queueCount })}
              </p>
            ) : null}
            <button
              type="button"
              onClick={() => {
                if (
                  hasCache &&
                  queueCount > 0 &&
                  !confirmingRefresh
                ) {
                  setConfirmingRefresh(true);
                  return;
                }
                setOpen(false);
                onDownload();
              }}
              disabled={downloadInFlight}
              className={`flex w-full items-center gap-2 min-h-[56px] rounded px-4 py-2 text-left text-base disabled:opacity-50 ${
                confirmingRefresh && hasCache && queueCount > 0
                  ? 'bg-warn/10 text-warn hover:bg-warn/20'
                  : 'text-ink-0 hover:bg-surface-2'
              }`}
            >
              {downloadInFlight ? (
                <Loader2 className="h-5 w-5 animate-spin text-muted" />
              ) : hasCache ? (
                <RefreshCw
                  className={`h-5 w-5 ${
                    confirmingRefresh && queueCount > 0
                      ? 'text-warn'
                      : 'text-muted'
                  }`}
                />
              ) : (
                <CloudDownload className="h-5 w-5 text-muted" />
              )}
              <span>
                {confirmingRefresh && hasCache && queueCount > 0
                  ? t('fieldOffline.confirmRefresh')
                  : hasCache
                    ? t('fieldOffline.refreshOfflineCache')
                    : t('fieldOffline.downloadForOffline')}
              </span>
            </button>
            <p className="px-2 pt-1 text-xs text-ink-1">
              {t('fieldOffline.deviceOnlyWarning')}
            </p>
            {/* External GNSS receiver over Web Serial. */}
            <div className="px-2 pt-2 text-xs font-semibold uppercase tracking-wide text-muted">
              {t('fieldGps.receiverTitle')}
            </div>
            {!receiver.supported ? (
              <p className="px-2 py-1 text-xs text-ink-1">{t('fieldGps.receiverUnsupported')}</p>
            ) : receiver.status === 'off' || receiver.status === 'error' || receiver.status === 'connecting' ? (
              <button
                type="button"
                disabled={receiver.status === 'connecting'}
                onClick={onConnectReceiver}
                className="flex w-full items-start gap-2 min-h-[56px] rounded px-4 py-2 text-left text-base text-ink-0 hover:bg-surface-2 disabled:opacity-50"
              >
                <LocateFixed className="mt-0.5 h-5 w-5 shrink-0 text-muted" aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className="block">
                    {receiver.status === 'connecting'
                      ? t('fieldGps.receiverConnecting')
                      : t('fieldGps.receiverConnect')}
                  </span>
                  <span className="block text-xs text-ink-1">{t('fieldGps.receiverConnectHint')}</span>
                  {receiver.status === 'error' && receiver.errorMessage ? (
                    <span className="block text-xs text-danger">
                      {t('fieldGps.receiverError', { message: receiver.errorMessage })}
                    </span>
                  ) : null}
                </span>
              </button>
            ) : (
              <button
                type="button"
                onClick={onDisconnectReceiver}
                className="flex w-full items-start gap-2 min-h-[56px] rounded px-4 py-2 text-left text-base text-ink-0 hover:bg-surface-2"
              >
                <LocateFixed className="mt-0.5 h-5 w-5 shrink-0 text-success" aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className="block">{t('fieldGps.receiverDisconnect')}</span>
                  <span className="block text-xs text-ink-1">
                    {receiver.status === 'waiting'
                      ? t('fieldGps.receiverWaiting')
                      : t('fieldGps.receiverInUse', { receiver: receiver.receiver ?? '' })}
                  </span>
                </span>
              </button>
            )}
            {/* #772: thumb controls on the left. Leaves the menu open
                so the collector sees the buttons move behind it. */}
            <button
              type="button"
              role="switch"
              aria-checked={handedness === 'left'}
              onClick={() =>
                onHandednessChange(handedness === 'left' ? 'right' : 'left')
              }
              className="flex w-full items-start gap-3 min-h-[56px] rounded px-4 py-2 text-left text-base text-ink-0 hover:bg-surface-2"
            >
              <span className="min-w-0 flex-1">
                <span className="block">{t('fieldRuntime.leftHandedControls')}</span>
                <span className="block text-xs text-ink-1">
                  {t('fieldRuntime.leftHandedControlsHint')}
                </span>
              </span>
              <FieldSwitch checked={handedness === 'left'} />
            </button>
            {/* Snapping for new points and vertices, kept on this
                device. Leaves the menu open, like the setting above. */}
            <button
              type="button"
              role="switch"
              aria-checked={snapping}
              onClick={onToggleSnapping}
              className="flex w-full items-start gap-3 min-h-[56px] rounded px-4 py-2 text-left text-base text-ink-0 hover:bg-surface-2"
            >
              <span className="min-w-0 flex-1">
                <span className="block">{t('fieldRuntime.snapToFeatures')}</span>
                <span className="block text-xs text-ink-1">
                  {t('fieldRuntime.snapToFeaturesHint')}
                </span>
              </span>
              <FieldSwitch checked={snapping} />
            </button>
            {gpsRequirement ? (
              <GpsRequirementControl
                collectionM={gpsRequirement.collectionM}
                userM={gpsRequirement.userM}
                onChange={gpsRequirement.onChange}
              />
            ) : null}
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onSaveCopy();
              }}
              disabled={queueCount === 0}
              className="flex w-full items-center gap-2 min-h-[56px] rounded px-4 py-2 text-left text-base text-ink-0 hover:bg-surface-2 disabled:opacity-50"
            >
              <span>{t('fieldOffline.saveUnsyncedCopy')}</span>
            </button>
            <label className="flex w-full cursor-pointer items-center gap-2 min-h-[56px] rounded px-4 py-2 text-left text-base text-ink-0 hover:bg-surface-2">
              <span>{t('fieldOffline.importSavedCopy')}</span>
              <input
                type="file"
                accept=".zip,application/zip"
                className="sr-only"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (!file) return;
                  void onImportCopy(file).then(setImportNote);
                }}
              />
            </label>
            {importNote ? <p className="px-2 pb-1 text-xs text-ink-2">{importNote}</p> : null}
            {/* Remove from device. Only meaningful when something is
                cached, and we want a hard confirm step because the
                action wipes the deployment's IDB rows. Two-tap pattern
                instead of a separate modal keeps the surface small on
                a phone screen. Queued edits are surfaced as a warning
                line; they will be lost on remove because the records
                are gone with the deployment, so the user gets one
                last chance to sync first. */}
            {hasCache ? (
              <>
                {confirmingRemove && queueCount + parkedForOthers > 0 ? (
                  <p className="px-2 pt-1 text-xs text-danger">
                    {t('fieldOffline.removeWillLose', {
                      count: queueCount + parkedForOthers,
                    })}
                    {parkedForOthers > 0
                      ? ` ${t('fieldOffline.removeWillLoseOthers', {
                          count: parkedForOthers,
                        })}`
                      : null}
                  </p>
                ) : null}
                <button
                  type="button"
                  onClick={() => {
                    if (!confirmingRemove) {
                      setConfirmingRemove(true);
                      return;
                    }
                    setOpen(false);
                    onRemoveCache();
                  }}
                  disabled={downloadInFlight}
                  className={`flex w-full items-center gap-2 min-h-[56px] rounded px-4 py-2 text-left text-base disabled:opacity-50 ${
                    confirmingRemove
                      ? 'bg-danger/10 text-danger hover:bg-danger/15'
                      : 'text-ink-0 hover:bg-surface-2'
                  }`}
                >
                  <Trash2
                    className={`h-5 w-5 ${
                      confirmingRemove ? 'text-danger' : 'text-muted'
                    }`}
                  />
                  <span>
                    {confirmingRemove
                      ? t('fieldRuntime.confirmRemoveFromDevice')
                      : t('fieldRuntime.removeFromDevice')}
                  </span>
                </button>
              </>
            ) : null}
            <div className="px-4 py-1">
              <PwaInstallButton variant="compact" />
            </div>
          </div>
          </div>
        </>
      ) : null}
    </div>
  );
}

/**
 * Queue badge + sync trigger (Slice 5). Renders only when there's
 * something queued; the field worker shouldn't see queue-related
 * chrome during normal online work. Three visual states:
 *
 *   - Online + queued: amber, clickable, runs sync on click.
 *   - Online + syncing: amber + spinner, click-disabled.
 *   - Offline + queued: muted gray, not clickable. Tooltip explains
 *     that sync is paused until reconnect.
 *
 * The count is the live queue depth (pending + failed records). A
 * failed record stays visible here until the next sync run resolves
 * it or the user explicitly drops it from the admin recovery view
 * (which lands later in this slice).
 */
function QueueBadge({
  count,
  syncing,
  isOnline,
  onSync,
}: {
  count: number;
  syncing: boolean;
  isOnline: boolean;
  onSync: () => void;
}) {
  const t = useT();
  if (!isOnline) {
    // Offline with records waiting: one chip, wifi-off and the count, in
    // the warning colour so no connection reads at a glance. The words
    // show from sm up; a phone keeps the title room.
    return (
      <span
        role="status"
        className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-warn/40 bg-warn/15 px-3 text-sm font-semibold text-warn"
        title={t('fieldOffline.waitingOfflineTitle', { count })}
        aria-label={`${t('fieldRuntime.offlineChip')}, ${t('fieldOffline.queuedCount', { count })}`}
      >
        <WifiOff className="h-4 w-4" />
        <span className="sm:hidden">{count}</span>
        <span className="hidden sm:inline">
          {t('fieldOffline.queuedCount', { count })}
        </span>
      </span>
    );
  }
  return (
    <button
      type="button"
      disabled={syncing}
      onClick={onSync}
      className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-warn/40 bg-warn/15 px-3 text-sm font-semibold text-warn hover:bg-warn/20 disabled:opacity-60"
      title={t('fieldOffline.waitingOnlineTitle', { count })}
    >
      {syncing ? (
        <Loader2 className="h-4 w-4 animate-spin" />
      ) : (
        <CloudDownload className="h-4 w-4 rotate-180" />
      )}
      {syncing
        ? t('fieldOffline.syncing')
        : t('fieldOffline.syncCount', { count })}
    </button>
  );
}


/**
 * Progress modal shown while a download is running and after it
 * finishes. The download manager reports per-phase status; we
 * mirror those phases as a simple list with an icon per state.
 */
function DownloadProgressModal({
  progress,
  onClose,
  onCancel,
}: {
  progress: DownloadProgress;
  onClose: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  const finished = progress.phase === 'done' || progress.phase === 'failed';
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) {
          if (finished) onClose();
          else onCancel();
        }
      }}
    >
      <DialogContent size="sm" className="p-4 shadow-overlay">
        <div className="flex items-center gap-2 pr-8">
          {progress.phase === 'failed' ? (
            <CircleSlash className="h-5 w-5 text-danger" />
          ) : finished ? (
            <Check className="h-5 w-5 text-success" />
          ) : (
            <Loader2 className="h-5 w-5 animate-spin text-accent" />
          )}
          <DialogTitle className="text-sm font-semibold text-ink-0">
            {progress.phase === 'failed'
              ? t('fieldOffline.downloadFailedTitle')
              : finished
                ? t('fieldOffline.readyForOfflineTitle')
                : t('fieldOffline.downloadingForOfflineTitle')}
          </DialogTitle>
        </div>
        <DialogDescription className="mt-2 text-sm text-muted">
          {formatOfflineMessage(t, progress.message)}
        </DialogDescription>
        {/* Layers leads the breakdown so the user sees a non-zero
            number even on a fresh deployment with no features yet.
            Features, Forms, and Pick lists below are secondary
            detail. */}
        <dl className="mt-3 grid grid-cols-4 gap-2 text-xs">
          <div className="rounded border border-border bg-surface-0 p-2 text-center">
            <dt className="text-muted">
              {t('fieldRuntime.downloadLayers')}
            </dt>
            <dd className="text-sm font-semibold text-ink-0">
              {progress.layerCount}
            </dd>
          </div>
          <div className="rounded border border-border bg-surface-0 p-2 text-center">
            <dt className="text-muted">
              {t('fieldRuntime.downloadFeatures')}
            </dt>
            <dd className="text-sm font-semibold text-ink-0">
              {progress.featuresFetched}
            </dd>
          </div>
          <div className="rounded border border-border bg-surface-0 p-2 text-center">
            <dt className="text-muted">
              {t('fieldRuntime.downloadForms')}
            </dt>
            <dd className="text-sm font-semibold text-ink-0">
              {progress.formsFetched}
            </dd>
          </div>
          <div className="rounded border border-border bg-surface-0 p-2 text-center">
            <dt className="text-muted">
              {t('fieldRuntime.downloadPickLists')}
            </dt>
            <dd className="text-sm font-semibold text-ink-0">
              {progress.pickListsFetched}
            </dd>
          </div>
        </dl>
        {progress.estimatedSize > 0 ? (
          <p className="mt-2 text-xs text-muted">
            {t('fieldOffline.cachedSizeApprox', {
              size: formatBytes(progress.estimatedSize),
            })}
          </p>
        ) : null}
        {progress.error ? (
          <p className="mt-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
            {progress.error}
          </p>
        ) : null}
        {/* A running download must be stoppable. This button used to
            read "Working..." and be disabled, which left a user who
            had accidentally started a large download with no way out
            short of killing the tab, and on a phone in the field that
            is a genuinely bad place to be. */}
        <DialogFooter className="mt-4 border-0 bg-transparent px-0 py-0">
          <button
            type="button"
            onClick={finished ? onClose : onCancel}
            className="h-9 rounded-md border border-border bg-surface-1 px-3 text-sm font-medium text-ink-1 hover:bg-surface-2"
          >
            {finished
              ? t('fieldRuntime.closeAria')
              : t('fieldCollect.cancel')}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Field-mode address search. Lightweight wrapper around the geocode
 * helper at /api/geocode -- no layer-attribute or arcgis-rest
 * search like the desktop SearchBar does, just place lookup so a
 * field worker can type "1234 Main St" and fly there. Per Matt's
 * test feedback (#223.3), this is what users reached for when they
 * mistook the global "Search items" bar for a map address search.
 *
 * Renders as a thin pill that grows on focus. Result selection
 * pans the map to the picked location and highlights it briefly.
 */
function FieldAddressSearch({
  mapRef,
  canvasRef,
  layers,
  isOnline = true,
  autoFocus,
  onClose,
}: {
  /** Online, v3 layers are searched on the server; see below. */
  isOnline?: boolean;
  mapRef: React.MutableRefObject<maplibregl.Map | null>;
  // #249.12: passing the canvas handle lets a feature pick reuse the
  // same fly-and-highlight animation the desktop SearchBar fires, so a
  // hit on Parcels by APN flashes the polygon exactly like clicking a
  // search result on the desktop map.
  canvasRef?: React.MutableRefObject<MapCanvasHandle | null>;
  // #249.12: layers + their per-layer search settings (search.enabled,
  // search.fields, search.labelTemplate). When omitted or empty the
  // bar falls back to address-only behaviour, matching the previous
  // shape so callers that don't have a map context still work.
  layers?: MapLayer[];
  // #249.11: when the parent renders this in collapsed/expanded mode,
  // it asks us to grab focus on mount so the user can start typing
  // immediately, and surfaces a close affordance via the trailing X
  // button (collapses back to the icon).
  autoFocus?: boolean;
  onClose?: () => void;
}) {
  const t = useT();
  const [query, setQuery] = useState('');
  // #249.12: place results (Nominatim) and feature results (layer
  // attributes) are tracked separately so the dropdown can render a
  // Features section ahead of a Places section. Place results keep
  // the previous shape (label / center / bbox); feature results carry
  // the full SearchResult so the picker has the layer id + GeoJSON
  // feature it needs for flyAndHighlight.
  const [placeResults, setPlaceResults] = useState<
    Array<{
      label: string;
      center: [number, number] | null;
      bbox: [number, number, number, number] | null;
    }>
  >([]);
  const [localFeatureResults, setLocalFeatureResults] = useState<
    MapSearchResult[]
  >([]);
  const [serverFeatureResults, setServerFeatureResults] = useState<
    MapSearchResult[]
  >([]);
  const featureResults = useMemo(
    () => [...localFeatureResults, ...serverFeatureResults],
    [localFeatureResults, serverFeatureResults],
  );
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  // #249.12: at least one layer in the deployment has search.enabled +
  // a non-empty fields list. Used to gate the section heading so we
  // don't render an empty Features header when the deployment author
  // hasn't configured any searchable layers.
  const anyLayerSearchable = (layers ?? []).some(
    (l) => l.search?.enabled && l.search.fields.length > 0,
  );

  // Auto-focus the input when the parent expands the bar from icon mode
  // (#249.11). Only fires once on mount; the parent unmounts us when
  // collapsing so a fresh expand always re-focuses.
  useEffect(() => {
    if (autoFocus) inputRef.current?.focus();
  }, [autoFocus]);

  // Close on outside click so the dropdown doesn't linger when the
  // user pans the map.
  useEffect(() => {
    function onDoc(e: MouseEvent) {
      if (!rootRef.current) return;
      if (rootRef.current.contains(e.target as Node)) return;
      setOpen(false);
    }
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);

  // #249.12: layer-attribute search over the map's loaded source
  // data, on every keystroke. This covers GeoJSON sources: the inline
  // copies used offline and legacy single-table layers. Online, v3
  // data layers are vector tiles, which querySourceFeatures cannot
  // read without a source layer and which never hold every feature
  // anyway; the effect after this one searches those on the server.
  useEffect(() => {
    const q = query.trim();
    if (q.length < 1 || !layers || layers.length === 0) {
      setLocalFeatureResults([]);
      return;
    }
    const map = mapRef.current;
    const featuresByLayer: Record<string, GeoJSON.FeatureCollection | null> =
      {};
    if (map) {
      for (const layer of layers) {
        if (!layer.search?.enabled) continue;
        if (layer.source.kind === 'arcgis-rest') continue;
        const sourceId = `gg:${layer.id}`;
        if (!map.getSource(sourceId)) continue;
        try {
          const features = map.querySourceFeatures(sourceId);
          featuresByLayer[layer.id] = {
            type: 'FeatureCollection',
            features,
          };
        } catch {
          /* style not ready yet for this source -- skip; the next
             keystroke after the source loads will pick it up */
        }
      }
    }
    setLocalFeatureResults(searchLayers(q, layers, featuresByLayer));
  }, [query, layers, mapRef]);

  // Online: search v3 data layers on the server, as the desktop search
  // bar does, debounced so a large layer is not queried per keystroke.
  // Offline the inline copies above already cover them.
  useEffect(() => {
    const q = query.trim();
    const v3Layers = (layers ?? []).filter(
      (l) => l.source.kind === 'data-layer' && l.search?.enabled,
    );
    if (!isOnline || q.length < 2 || v3Layers.length === 0) {
      setServerFeatureResults([]);
      return;
    }
    const controller = new AbortController();
    const handle = setTimeout(() => {
      searchV3Layers(q, v3Layers, controller.signal)
        .then((rows) => {
          if (!controller.signal.aborted) setServerFeatureResults(rows);
        })
        .catch(() => {
          /* aborted or offline mid-request; places still show */
        });
    }, 300);
    return () => {
      controller.abort();
      clearTimeout(handle);
    };
  }, [query, layers, isOnline]);

  // Debounced geocode. Match the desktop SearchBar's 250 ms delay
  // and 3-character minimum so we don't hammer Nominatim.
  useEffect(() => {
    const q = query.trim();
    if (q.length < 3) {
      setPlaceResults([]);
      return;
    }
    const ctrl = new AbortController();
    setLoading(true);
    const handle = setTimeout(() => {
      fetch(`/api/geocode?q=${encodeURIComponent(q)}&autocomplete=1`, {
        signal: ctrl.signal,
        headers: { Accept: 'application/json' },
      })
        .then((res) => (res.ok ? res.json() : []))
        .then(
          (
            rows: Array<{
              display_name?: string;
              lat?: string;
              lon?: string;
              boundingbox?: [string, string, string, string];
            }>,
          ) => {
            const mapped = rows.map((r) => {
              const lat = Number(r.lat);
              const lon = Number(r.lon);
              const bb = r.boundingbox;
              const bbox =
                bb && bb.length === 4
                  ? ([
                      Number(bb[2]),
                      Number(bb[0]),
                      Number(bb[3]),
                      Number(bb[1]),
                    ] as [number, number, number, number])
                  : null;
              return {
                label: r.display_name ?? '',
                center:
                  Number.isFinite(lat) && Number.isFinite(lon)
                    ? ([lon, lat] as [number, number])
                    : null,
                bbox,
              };
            });
            setPlaceResults(mapped);
            setLoading(false);
          },
        )
        .catch(() => {
          setLoading(false);
        });
    }, 250);
    return () => {
      ctrl.abort();
      clearTimeout(handle);
      setLoading(false);
    };
  }, [query]);

  function pickPlace(r: {
    bbox: [number, number, number, number] | null;
    center: [number, number] | null;
  }) {
    const m = mapRef.current;
    if (!m) return;
    if (r.bbox) {
      m.fitBounds(
        [
          [r.bbox[0], r.bbox[1]],
          [r.bbox[2], r.bbox[3]],
        ],
        { padding: 60, duration: 400 },
      );
    } else if (r.center) {
      m.flyTo({ center: r.center, zoom: 16, duration: 400 });
    }
    setOpen(false);
  }

  // #249.12: feature picks reuse the canvas's flyAndHighlight so the
  // hit feature briefly pulses, matching the desktop bar. Falls back
  // to a plain flyTo on the picked feature's bbox/center when the
  // canvas handle isn't available (shouldn't happen in field mode but
  // keeps the code robust if a caller wires the bar up without a
  // canvas).
  function pickFeature(r: MapSearchResult) {
    if (r.kind !== 'feature') return;
    const handle = canvasRef?.current;
    if (handle) {
      // exactOptionalPropertyTypes is strict in this repo, so we
      // build the args object without undefined-valued optional
      // props rather than letting them through as `prop: undefined`.
      const args: Parameters<MapCanvasHandle['flyAndHighlight']>[0] = {
        bbox: r.bbox,
        center: r.center,
        layerId: r.layerId,
      };
      const fid = r.feature.id as string | number | undefined;
      if (fid !== undefined) args.featureId = fid;
      if (r.feature.properties)
        args.featureProps = r.feature.properties as Record<string, unknown>;
      handle.flyAndHighlight(args);
    } else {
      pickPlace({ bbox: r.bbox, center: r.center });
    }
    setOpen(false);
  }

  return (
    <div ref={rootRef} className="relative w-full">
      <label className="relative block">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
        <input
          ref={inputRef}
          type="search"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onFocus={() => {
            if (query.trim().length >= 3) setOpen(true);
          }}
          placeholder={t('fieldRuntime.searchAddressPlaceholder')}
          className="h-9 w-full rounded-md border border-border bg-surface-0 pl-8 pr-8 text-sm text-ink-0 placeholder:text-muted focus:border-accent focus:outline-hidden"
          aria-label={t('fieldRuntime.searchAddressAria')}
        />
        {query || onClose ? (
          <button
            type="button"
            onClick={() => {
              // #249.11: when the parent owns expand/collapse state we
              // collapse on the trailing-X press, otherwise we just
              // clear the input. Either way wipe local state so a
              // re-expand starts clean.
              setQuery('');
              setPlaceResults([]);
              setLocalFeatureResults([]);
              setServerFeatureResults([]);
              setOpen(false);
              onClose?.();
            }}
            aria-label={
              onClose
                ? t('fieldRuntime.closeSearchAria')
                : t('fieldRuntime.clearSearchAria')
            }
            className="absolute right-2 top-1/2 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-muted hover:bg-surface-2"
          >
            <X className="h-3 w-3" />
          </button>
        ) : null}
      </label>
      {open &&
      (loading || featureResults.length > 0 || placeResults.length > 0) ? (
        <ul className="absolute left-0 right-0 top-full z-30 mt-1 max-h-72 overflow-y-auto rounded-md border border-border bg-surface-1 text-sm shadow-overlay">
          {/* #249.12: Features section -- only rendered when at least
              one searchable layer is configured AND we have hits. The
              hits are grouped by layer with the layer title as a sub-
              heading so a worker scanning for "SMITH" sees Parcels
              hits separately from Roads or Water Service hits. */}
          {anyLayerSearchable && featureResults.length > 0
            ? groupFeatureResultsByLayer(featureResults).map((group) => (
                <li key={`layer-${group.layerId}`}>
                  <div className="border-b border-border bg-surface-2 px-3 py-1 text-xs font-semibold uppercase tracking-wide text-muted">
                    {group.layerTitle}
                  </div>
                  {group.results.map((r, i) => (
                    <button
                      key={`${group.layerId}-${i}`}
                      type="button"
                      onClick={() => pickFeature(r)}
                      className="flex w-full items-start gap-2 px-3 py-2 text-left hover:bg-surface-2"
                    >
                      <Tag className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm text-ink-0">
                          {r.kind === 'feature' ? r.label : ''}
                        </div>
                        {r.kind === 'feature' && r.subtitle ? (
                          <div className="truncate text-xs text-muted">
                            {r.subtitle}
                          </div>
                        ) : null}
                      </div>
                    </button>
                  ))}
                </li>
              ))
            : null}
          {/* Places section -- the original Nominatim address path.
              Heading only renders when feature results sit above so
              the dropdown doesn't shout PLACES at a deployment that
              never had any layer search. */}
          {placeResults.length > 0 &&
          anyLayerSearchable &&
          featureResults.length > 0 ? (
            <li>
              <div className="border-b border-border bg-surface-2 px-3 py-1 text-xs font-semibold uppercase tracking-wide text-muted">
                {t('fieldRuntime.searchPlaces')}
              </div>
            </li>
          ) : null}
          {placeResults.map((r, i) => (
            <li key={`place-${r.label}-${i}`}>
              <button
                type="button"
                onClick={() => pickPlace(r)}
                className="flex w-full items-start gap-2 px-3 py-2 text-left hover:bg-surface-2"
              >
                <MapPin className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted" />
                <span className="min-w-0 flex-1 truncate text-sm text-ink-0">
                  {r.label}
                </span>
              </button>
            </li>
          ))}
          {loading && placeResults.length === 0 ? (
            <li className="px-3 py-2 text-sm text-muted">
              {t('fieldRuntime.searching')}
            </li>
          ) : null}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * #249.12: bucket SearchResult feature hits by their owning layer so
 * the dropdown can render a sub-heading per layer. Place results
 * (kind === 'place') aren't grouped here -- they live under their
 * own Places section in the dropdown. Order is preserved so the
 * relative ranking searchLayers() produces is honoured: the first
 * layer with hits stays first.
 */
function groupFeatureResultsByLayer(
  results: MapSearchResult[],
): Array<{ layerId: string; layerTitle: string; results: MapSearchResult[] }> {
  const out: Array<{
    layerId: string;
    layerTitle: string;
    results: MapSearchResult[];
  }> = [];
  const indexById = new Map<string, number>();
  for (const r of results) {
    if (r.kind !== 'feature') continue;
    let i = indexById.get(r.layerId);
    if (i === undefined) {
      i = out.length;
      indexById.set(r.layerId, i);
      out.push({ layerId: r.layerId, layerTitle: r.layerTitle, results: [] });
    }
    out[i]!.results.push(r);
  }
  return out;
}

/**
 * The list of what an offline download skipped, for the {missing}
 * slot of the fieldOffline.partial* sentences. Two names fit on the
 * one line a collector reads before leaving signal; the rest becomes
 * a count so the line never scrolls.
 *
 * The reasons are codes, not sentences, so they render in the reader's
 * language even though the download that recorded them may have run
 * weeks ago under a different account.
 */
function describeMissing(reasons: OfflineMessage[], t: Translator): string {
  const shown = reasons
    .slice(0, 2)
    .map((r) => formatOfflineMessage(t, r))
    .join(', ');
  return reasons.length > 2
    ? t('fieldOffline.partialMissingMore', {
        missing: shown,
        count: reasons.length - 2,
      })
    : shown;
}
