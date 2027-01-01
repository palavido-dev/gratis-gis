// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { mapAnswerText } from '@/lib/map-answer-text';
import { showLayerTotal } from './row-total';
import { formatTimedValue } from '@/lib/local-datetime';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Calculator,
  Download,
  FileIcon,
  Filter as FilterIcon,
  Focus,
  History,
  ImageIcon,
  Loader2,
  Map as MapIcon,
  Paperclip,
  Search,
  Table,
  X,
} from 'lucide-react';
// Client-side formats only: this menu converts rows already loaded
// in the table. The server-built GeoParquet export lives on the
// layer detail page's export menu.
import {
  EXPORT_FORMAT_LABEL_KEY,
  exportFeatures,
  type ClientExportFormat,
} from '@/lib/layer-export';
import { exportBundle } from '@/lib/bundle-export';
import { parseApiError } from '@/lib/api-error';
import { toast } from '@/lib/toast';
import {
  buildIdSelectionFilter,
  buildSelectionFilter,
  MAX_SELECTION_FILTER_CLAUSES,
} from '@/lib/selection-filter';
import {
  filterWithSourceIndex,
  rowIndexForKey,
  rowSelectionKey,
} from '@/lib/table-row-keys';
import { formatDateTime, useFormat } from '@/lib/i18n/format';
import { useT } from '@/lib/i18n/locale-context';
import { ExpressionBuilder } from '@/components/expression-builder';
import { PickListFromValuesDialog } from './pick-list-from-values-dialog';
import { PickListOutsideDialog } from './pick-list-outside-dialog';
import { DEFAULT_LOCALE, type SupportedLocale } from '@/lib/i18n/locales';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  andFilters,
  FILTER_IN_MAX_VALUES,
  fieldRefTypeFor,
  formatFieldNumber,
  matchesFilter,
} from '@gratis-gis/shared-types';
import type {
  FeatureField,
  MapLayer,
  PickListData,
  ResolvedVia,
  ScopedLayerFilter,
} from '@gratis-gis/shared-types';
import type { LayerMetadata } from './layer-metadata';
import { getCachedUserName, prefetchUserNames } from '@/lib/user-name-cache';
import { featuresBbox } from '@/lib/geo-bbox';
import { serverSublayerOf } from '@/lib/server-sublayer';

interface Props {
  open: boolean;
  layers: MapLayer[];
  /**
   * Cached feature collections keyed by layer id. The parent fetches
   * these lazily when the table opens so we don't refetch per render.
   */
  featuresByLayer: Record<string, GeoJSON.FeatureCollection | null>;
  metadata: Record<string, LayerMetadata>;
  canEdit: boolean;
  /**
   * Shared selection state owned by the editor. Keys are layer ids;
   * values are Sets of feature ids that match what setFeatureState
   * sees on the map: a row's `_global_id` UUID (string) for v3
   * data-layer sources (promoteId), or a sequential index (number)
   * for sources that fall back to generateId. The table treats both
   * uniformly when matching rows to selection state. (#318)
   */
  selection: Record<string, Set<number | string>>;
  setSelection: React.Dispatch<
    React.SetStateAction<Record<string, Set<number | string>>>
  >;
  onClose: () => void;
  /** Fly to a bbox in the map canvas. */
  onZoomTo: (bbox: [number, number, number, number]) => void;
  /** Replace the layer filter (used by "convert selection to filter"). */
  onPatchLayer: (layerId: string, patch: Partial<MapLayer>) => void;
  /**
   * When the parent calls "Open attribute table" from the per-layer
   * kebab (#72), this prop carries the chosen layer id. The table
   * focuses that layer instead of defaulting to the first visible
   * one. Resetting to null between opens is the parent's job; we
   * react to changes via useEffect.
   */
  focusLayerId?: string | null;
  /**
   * Inline row editing. When defined, cells on layers in
   * `editableLayerIds` become double-click-editable, and
   * confirming the edit calls this handler with the merged full
   * properties object (underscore-prefixed editor-tracking keys
   * stripped). The parent is expected to PATCH the row server-side
   * and refresh the layer's source so the change paints. When
   * undefined, the table stays read-only and the legacy footer
   * note is shown. featureId is the row's UUID, sourced from
   * `_global_id` (which the v3 service inlines into properties so
   * MapCanvas's generateId rewrite doesn't lose it).
   */
  onPatchFeature?: (
    layerId: string,
    featureId: string,
    properties: Record<string, unknown>,
  ) => Promise<void>;
  /**
   * Layers on which inline edit is allowed at all. Cells outside
   * this set render read-only even when `onPatchFeature` is wired.
   * Pairs with the editor runtime's per-target canEditAttributes
   * gate: only target layers with attribute editing turned on land
   * here. When `onPatchFeature` is wired but this prop is omitted,
   * we treat it as "no layer is editable" (defensive default).
   */
  editableLayerIds?: Set<string>;
  /**
   * Optional per-layer field allowlist. When a layer has an entry
   * here, only fields in the Set are double-click-editable;
   * everything else stays read-only. When the layer has no entry,
   * every field on an editable layer is treated as editable. This
   * mirrors the editor target's `editableFields` constraint.
   * Underscore-prefixed columns (editor tracking) are never
   * editable regardless of what's in here.
   */
  editableFieldsByLayer?: Record<string, Set<string>>;
  /**
   * Per-layer field schema. When provided, the inline cell editor
   * uses each field's `domain` (coded-value or coded-value-ref) to
   * render a `<select>` of permitted values rather than a freeform
   * text input, and `coerceDraft` uses the declared type rather than
   * guessing from the cell's current value. When omitted the editor
   * falls back to plain text. Indexed by layer id; missing layers
   * render text inputs. Supplied by both the editor runtime and the
   * map builder.
   */
  fieldsByLayer?: Record<string, FeatureField[]>;
  /**
   * Resolved pick lists keyed by pick_list item id. Used to
   * resolve `coded-value-ref` field domains in the inline editor.
   * Same shape AttributeForm consumes. The editor runtime fetches
   * these server-side; the map builder fetches them client-side for
   * the layers the viewer may edit.
   */
  pickLists?: Record<string, PickListData>;
  /**
   * Current map viewport bbox as `[minLng, minLat, maxLng, maxLat]`.
   * When provided and the active layer is a v3 data_layer sublayer,
   * the table switches to server-paged mode: it fetches rows from
   * `/items/:id/layers/:layerKey/features-page` instead of relying
   * on the parent-supplied `featuresByLayer` cache. Combined with
   * the "Records in map extent" toggle (default ON), this is what
   * makes the table usable on big layers like the 1.4M-row parcels
   * dataset (#115 P13). Null / undefined disables server-paged mode
   * and the legacy client-side path is used (which works fine for
   * geojson-url / arcgis-rest / inline sources).
   */
  mapBbox?: [number, number, number, number] | null;
  /**
   * When true, the table renders to fill its parent container
   * (`relative h-full w-full`) instead of overlaying the bottom 40%
   * of an `absolute` parent. The own close button is also hidden
   * and global Esc handling is skipped, on the assumption that the
   * parent (a ToolPopover, a modal dialog, etc.) owns those.
   *
   * This is what the Custom Web App designer's attribute-table
   * widget passes so it can drop the same component into a panel-
   * arrangement-positioned popover without the map-editor's
   * bottom-dock CSS fighting the popover's own sizing.
   */
  embedded?: boolean;
  /**
   * #87 -- optional bitemporal "as of" ISO timestamp.  When set, the
   * server-paged `/features-page` fetch threads `at=<ISO>` so the
   * table shows rows valid at that moment rather than current truth.
   * Null / undefined = "now" (default).  The Custom Web App runtime
   * passes its AppTimeContext value here so the table re-fetches
   * when the user scrubs the time slider.
   */
  asOfTime?: string | null;
  /**
   * #25 -- the resolved source scope, from the Custom Web App
   * runtime's `useSourceScope`. Applied only when the ACTIVE layer
   * is `scopeLayerId`: the scope narrates one source, and the other
   * layers in the picker are not that source.
   *
   * `scopeWhere` is ANDed with the active layer's own filter on the
   * server-paged fetch. `scopeVia` is the relate, serialized onto
   * the request the same way the aggregate sends it, so a related
   * table narrows with the charts beside it instead of listing the
   * whole layer.
   */
  scopeLayerId?: string | null;
  scopeWhere?: ScopedLayerFilter | null;
  scopeVia?: ResolvedVia | null;
  /**
   * Bump to refetch the server page. The Editor bumps it after a
   * save, undo or redo, so the rows show the new values without the
   * table having to watch the layer's source.
   */
  reloadToken?: number;
}

type SortDir = 'asc' | 'desc';

/**
 * Bottom-overlay attribute table. One layer at a time; the top-row
 * picker switches the focused layer. Rows are the layer's features;
 * columns are the layer's attribute fields.
 *
 * Interactions:
 *   - Click a column header to sort (click again to flip direction).
 *   - Click a row to toggle its selection; shift-click for a range.
 *   - Toolbar: Zoom to selection, text Query, "Use selection as filter".
 *   - Double-click a cell to edit it, on layers the caller marked
 *     editable. Editing is gated twice: `editableLayerIds` decides
 *     which layers offer it at all, and the server re-checks edit
 *     permission on the underlying layer for every PATCH, so a stale
 *     client that offers a cell it should not fails closed.
 */
export function AttributeTable({
  open,
  layers,
  featuresByLayer,
  metadata,
  canEdit,
  selection,
  setSelection,
  onClose,
  onZoomTo,
  onPatchLayer,
  focusLayerId,
  onPatchFeature,
  editableLayerIds,
  editableFieldsByLayer,
  fieldsByLayer,
  pickLists,
  mapBbox,
  embedded = false,
  asOfTime,
  scopeLayerId,
  scopeWhere,
  scopeVia,
  reloadToken = 0,
}: Props) {
  const t = useT();
  const fmt = useFormat();
  const [activeLayerId, setActiveLayerId] = useState<string | null>(null);
  const [lastPicked, setLastPicked] = useState<number | null>(null);
  const [sortBy, setSortBy] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<SortDir>('asc');
  const [query, setQuery] = useState('');
  /**
   * Inline-edit cell state. Identifies the cell currently in
   * <input> mode + its draft string. We keep the original value
   * around so Esc cancels cleanly without an extra read out of
   * featuresByLayer. Saving toggles `saving` so concurrent
   * keystrokes cannot trigger a second PATCH while the first is
   * still in flight.
   */
  const [editingCell, setEditingCell] = useState<{
    layerId: string;
    idx: number;
    /** The record being edited. The row index is only where it was
     *  drawn: a refetch (pan, auto-zoom) can put another feature at
     *  that index while the editor is open, so the commit and the
     *  cell match on this id, never on idx. */
    featureId: string;
    field: string;
  } | null>(null);
  const [draftValue, setDraftValue] = useState<string>('');
  const [originalValue, setOriginalValue] = useState<unknown>(null);
  const [savingCell, setSavingCell] = useState<{
    layerId: string;
    idx: number;
    featureId: string;
    field: string;
  } | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  // Editor ref. The cell editor is sometimes a text <input> and
  // sometimes a <select> (when the field has a coded-value or
  // coded-value-ref domain). HTMLElement covers both for focus and
  // selection-on-mount.
  const editInputRef = useRef<HTMLInputElement | HTMLSelectElement | null>(null);
  // Editor tracking columns toggle (#39). Off by default so the
  // table reads as the layer's actual schema; flip on when the
  // author wants to audit who-touched-what. The four columns are
  // sourced from underscore-prefixed properties (_created_by,
  // _created_at, _edited_by, _edited_at) the API surfaces alongside
  // the user-defined attributes.
  const [showEditorTracking, setShowEditorTracking] = useState(false);
  // Show-only-selected toggle. When on, visibleIndexes is restricted
  // to rows whose key is in activeSelection -- useful when a user has
  // picked a few features on the map out of thousands of rows and
  // wants to focus the table on just those. Off by default so the
  // table opens with everything visible. Resets when the active layer
  // changes (each layer's selection is independent).
  const [showOnlySelected, setShowOnlySelected] = useState(false);
  // #102 followup: auto-zoom-on-select toggle.  When ON, clicking a
  // row in the table immediately zooms the map to the resulting
  // selection.  Default ON to preserve the previous unconditional
  // client-mode auto-zoom behavior AND give server-paged users
  // (parcels-style layers) the same convenience without a per-row
  // click on "Zoom to".  Toggling OFF disables both paths so users
  // who prefer click-then-zoom can opt out.
  const [autoZoomOnSelect, setAutoZoomOnSelect] = useState(true);

  // #83: Calculate Field modal state.  Right-clicking a user-field
  // column header opens this; null means closed.  Only meaningful
  // when the active layer is a v3 data_layer sublayer (serverMode);
  // we don't bother showing the menu for legacy geojson layers.
  const [calcFieldFor, setCalcFieldFor] = useState<string | null>(null);
  // Right-click on a column header with more than one thing to offer opens
  // this small menu at the pointer; "Convert to pick list" opens its dialog.
  const [headerMenu, setHeaderMenu] = useState<{ field: string; x: number; y: number } | null>(null);
  const [pickListFor, setPickListFor] = useState<string | null>(null);
  const [outsideFor, setOutsideFor] = useState<string | null>(null);

  /**
   * "Records in map extent" toggle, default ON (#115 P13). When the
   * active layer is a v3 data_layer sublayer and mapBbox is wired
   * through from the canvas, the table switches to server-paged
   * mode and only asks for rows whose geometry intersects the map's
   * current viewport. This is the elegant primary mechanism for
   * making big layers (1.4M-row parcels datasets) usable in the
   * attribute table: the user already has the right rows on screen,
   * the table just shows them. Off means "all rows in this layer",
   * capped at 5,000 with a truncation banner.
   *
   * Persisted nowhere yet -- per-session is enough for v1. A user
   * pref would land alongside other per-user table prefs in a
   * later pass.
   */
  const [extentOnly, setExtentOnly] = useState(true);

  /**
   * Debounced search query for the server-paged fetch. Decoupling
   * the URL's `q` from every keystroke prevents a request storm
   * while typing; 300ms is the standard "feels instant but settles
   * before fetch" delay we use elsewhere (search bar, item list
   * filter). The legacy client-side path uses the raw `query`
   * directly because filtering an already-loaded array is free.
   */
  const [debouncedQuery, setDebouncedQuery] = useState('');
  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedQuery(query), 300);
    return () => window.clearTimeout(t);
  }, [query]);

  /**
   * Server-paged results. Populated when the active layer is a v3
   * data_layer sublayer and we hit /features-page; null otherwise.
   * The shape matches the controller's return: an array of
   * `{ id, properties }` plus a count + truncation flag. We don't
   * receive geometry, so zoom-to-selection in this mode falls back
   * to a no-op (the row is still highlighted on the map via the
   * shared selection state + MVT setFeatureState path).
   */
  // Bumped to force the server-paged fetch to run again with the same
  // inputs, for example after Calculate Field changed the rows.
  const [reloadNonce, setReloadNonce] = useState(0);
  const [serverPage, setServerPage] = useState<{
    features: Array<{ id: string; properties: Record<string, unknown> }>;
    count: number;
    truncated: boolean;
  } | null>(null);
  // Rows in the whole layer (same filter, no map area) while the table is
  // limited to the map area, so "155 of 188" can say what it is out of.
  const [layerTotal, setLayerTotal] = useState<number | null>(null);
  const [serverLoading, setServerLoading] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  // Only layers the viewer is allowed to query belong in the table.
  // `effective.query === false` is the server's signal (from the
  // access matrix) that this layer's attributes are off-limits for
  // the current user. Group rows are excluded outright -- a group
  // is a UI-only organising header with no features, so listing it
  // in the picker would only frustrate the user. Filtering at the
  // picker level keeps both the dropdown and the auto-selected
  // "first visible" layer honest.
  const queryableLayers = useMemo(
    () =>
      layers.filter(
        (l) =>
          l.source.kind !== 'group' &&
          (l.effective === undefined || l.effective.query !== false),
      ),
    [layers],
  );

  // The active layer's selection; the table only ever shows one
  // layer at a time, so we read a single slice off the shared map.
  // Selection keys are either the row's `_global_id` UUID (string)
  // for v3 sources that use promoteId, or a numeric array index for
  // sources that fall back to generateId. Helpers below handle both.
  const activeSelection: Set<number | string> =
    (activeLayerId && selection[activeLayerId]) ||
    new Set<number | string>();

  // Default to the top visible queryable layer whenever the list
  // changes. Also resets the active layer if the currently-active one
  // just had its query permission revoked (e.g. matrix edit on an
  // editor-side map viewer refresh).
  // When the parent passes `focusLayerId` (the per-layer kebab's
  // "Open attribute table" action, #72) we honour that pick once
  // each time it transitions to a new value. The focus prop stays
  // sticky on the parent after the kebab click; if we re-applied
  // it on every render the dropdown's "Switch layer" pick would
  // snap right back the moment the effect re-ran. Track the last
  // focus we already honoured and only re-apply when it changes.
  const lastAppliedFocusRef = useRef<string | null>(null);
  useEffect(() => {
    if (!open) return;
    // Honour a fresh focusLayerId from the parent (kebab click).
    // Only when it differs from the last value we already applied,
    // so the user's own dropdown picks aren't reverted.
    if (
      focusLayerId &&
      focusLayerId !== lastAppliedFocusRef.current &&
      queryableLayers.some((l) => l.id === focusLayerId)
    ) {
      lastAppliedFocusRef.current = focusLayerId;
      setActiveLayerId(focusLayerId);
      setLastPicked(null);
      setSortBy(null);
      return;
    }
    // Track focus going back to null so the next non-null value
    // counts as a fresh transition.
    if (!focusLayerId) lastAppliedFocusRef.current = null;
    if (
      activeLayerId &&
      queryableLayers.some((l) => l.id === activeLayerId)
    ) {
      return;
    }
    const first =
      queryableLayers.find((l) => l.visible) ?? queryableLayers[0] ?? null;
    setActiveLayerId(first?.id ?? null);
    setLastPicked(null);
    setSortBy(null);
    setQuery('');
    setShowOnlySelected(false);
    // Note: we deliberately don't clear the shared selection here
    // switching layers should preserve the picks on other layers.
  }, [open, queryableLayers, activeLayerId, focusLayerId]);

  /** Replace the active layer's slice; leave other layers untouched. */
  function updateActiveSelection(next: Set<number | string>) {
    if (!activeLayerId) return;
    setSelection((prev) => ({ ...prev, [activeLayerId]: next }));
  }

  /**
   * Stable key for a row in the shared selection set. v3 promoteId
   * sources expose `_global_id` in properties; we prefer that so the
   * selection survives the bbox-driven setData refresh that happens on
   * every map pan (#318). Sources without a stable property fall back
   * to the row's array index, which is fine when the source data isn't
   * being reshuffled. Returning the same value MapCanvas's setFeatureState
   * will receive lets the table's row-checkmark match the map highlight
   * one-for-one.
   */
  function featureKeyAt(idx: number): number | string {
    return rowSelectionKey(activeFeatures, idx, activeSrcIdx);
  }

  /**
   * Resolve a stored selection key back to a row index in the active
   * feature collection. Numeric keys are used as-is; string keys hunt
   * for a row with a matching `_global_id`. Returns -1 when no match
   * (the selected feature isn't currently in the table's view, e.g.
   * the user selected something on the map that's outside the table's
   * filter / sort window).
   */
  function indexForKey(key: number | string): number {
    return rowIndexForKey(activeFeatures, key, activeSrcIdx);
  }

  /** Set membership check using the row's stable key. */
  function isRowSelected(idx: number): boolean {
    return activeSelection.has(featureKeyAt(idx));
  }

  const activeLayer = layers.find((l) => l.id === activeLayerId) ?? null;

  /**
   * Server-paged mode is on when the active layer reads a v3 sublayer:
   * a `data-layer` source with a layerKey, or an Editor target (a
   * `geojson-url` source under the editor-target id). The /features-
   * page endpoint only exists for that path; for legacy geojson-url /
   * arcgis-rest / geojson-inline sources we fall back to the parent-
   * fed featuresByLayer cache + client-side filter/sort, which works
   * fine for those source sizes. (#115 P13)
   *
   * Editor targets joined this path because the Editor no longer
   * downloads them whole: the canvas holds only the rows in view, so
   * there is no full collection for the client path to list.
   */
  const serverDataLayerSource = serverSublayerOf(activeLayer);
  const serverItemId = serverDataLayerSource?.itemId ?? null;
  const serverLayerKey = serverDataLayerSource?.layerKey ?? null;
  const serverMode = Boolean(serverItemId && serverLayerKey);

  /**
   * Stable serialization of entityIds for the server-paged fetch.
   * "Show selected" in server mode maps to the `entityIds` query
   * param (UUIDs only -- numeric-index keys can't be queried by
   * entity). Capped at 1000 to match the server-side validation.
   * Returns null when the selection wouldn't usefully constrain the
   * query (mode off, empty selection, or no UUID-shaped keys).
   */
  const entityIdsForServer = useMemo<string | null>(() => {
    if (!serverMode || !showOnlySelected) return null;
    if (activeSelection.size === 0) return null;
    const ids: string[] = [];
    for (const k of activeSelection) {
      if (typeof k === 'string' && UUID_RE.test(k)) {
        ids.push(k);
        if (ids.length >= MAX_IDS_IN_QUERY) break;
      }
    }
    return ids.length > 0 ? ids.join(',') : null;
  }, [serverMode, showOnlySelected, activeSelection]);
  // True when "Show selected" lists only part of a large selection.
  const showSelectedCapped =
    serverMode && showOnlySelected && activeSelection.size > MAX_IDS_IN_QUERY;

  /**
   * The active layer's own attribute filter, serialized for the
   * server-paged fetch.
   *
   * The table listed unfiltered rows for a long time, which read as a
   * different bug depending on where you met it: an author filters a
   * layer to "active wells" and the map draws active wells while the
   * table lists all of them; a dashboard cross-filter narrows the map
   * and the chart while the table beside them does not move. The
   * sharpest version was the toolbar's own "Use as filter" button,
   * which writes this exact filter onto the layer and then had no
   * effect on the rows in front of you.
   *
   * Stringified rather than passed by reference because it is a fetch
   * dependency, and the layer object is rebuilt on every map state
   * change; comparing the JSON keeps a pan from re-fetching.
   */
  const scopeApplies = Boolean(
    scopeLayerId && activeLayer && activeLayer.id === scopeLayerId,
  );
  const whereForServer = useMemo<string | null>(() => {
    // The layer's filter may carry a cross-filter selection in `and`.
    const f: ScopedLayerFilter | null | undefined = activeLayer?.filter;
    const own = f && f.clauses && f.clauses.length > 0 ? f : null;
    // #25: the source scope's predicate joins the layer's own filter
    // on the fetch. A scope narrows what the layer shows, it never
    // widens it, and a "match any" on either side stays an OR
    // (andFilters, review 64-1). In the rare case the two cannot be
    // said in one request, everything is flattened under 'all', which
    // can only list fewer rows, never more.
    const extra =
      scopeApplies && scopeWhere && scopeWhere.clauses.length > 0
        ? scopeWhere
        : null;
    if (own && extra) {
      return JSON.stringify(
        andFilters(own, extra) ?? {
          combinator: 'all' as const,
          clauses: [
            ...own.clauses,
            ...(own.and?.clauses ?? []),
            ...extra.clauses,
            ...(extra.and?.clauses ?? []),
          ],
        },
      );
    }
    if (extra) return JSON.stringify(extra);
    if (own) return JSON.stringify(own);
    return null;
  }, [activeLayer?.filter, scopeApplies, scopeWhere]);

  /**
   * The relate, serialized exactly as `fetchAggregate` sends it, so
   * the table and the chart reading the same related source cannot
   * disagree about what the relate means. Applied only to the scope
   * layer; a picker-switched layer is not the scoped source.
   */
  const viaForServer = useMemo<string | null>(() => {
    if (!scopeApplies || !scopeVia) return null;
    return JSON.stringify(scopeVia);
  }, [scopeApplies, scopeVia]);

  /**
   * Drive the server-paged fetch. Re-runs whenever any URL input
   * changes: active layer, debounced query, sort col/dir,
   * extent-only toggle + bbox (when on), the active layer's filter,
   * or the entityIds slice for show-selected. Aborts the previous
   * in-flight request so a rapid pan or sort flip doesn't paint
   * stale rows.
   *
   * The +1-row LIMIT trick on the server returns `truncated:true`
   * without a separate COUNT scan; we surface that as the banner
   * above the table.
   */
  useEffect(() => {
    // A closed table renders nothing, so it must not keep fetching up
    // to 5,000 rows on every pan. The component stays mounted and
    // keeps its active layer after close, which used to leave this
    // effect armed for the rest of the session.
    if (!open || !serverMode || !serverItemId || !serverLayerKey) {
      setServerPage(null);
      setServerLoading(false);
      setServerError(null);
      return;
    }
    const ctrl = new AbortController();
    let abort = false;
    const params = new URLSearchParams();
    // Cap mirrors the server clamp -- explicit so a future change
    // to either side is loud.
    params.set('limit', '5000');
    if (extentOnly && mapBbox) {
      params.set(
        'bbox',
        `${mapBbox[0]},${mapBbox[1]},${mapBbox[2]},${mapBbox[3]}`,
      );
    }
    const q = debouncedQuery.trim();
    if (q.length > 0) params.set('q', q);
    if (sortBy) {
      params.set('sort', sortBy);
      params.set('dir', sortDir);
    }
    if (entityIdsForServer) params.set('entityIds', entityIdsForServer);
    if (whereForServer) params.set('where', whereForServer);
    if (viaForServer) params.set('via', viaForServer);
    // #87 -- bitemporal "as of" pass-through.  When the host runtime
    // is in time-travel mode, fetch the snapshot at the chosen
    // moment so the table matches what the map is rendering.
    if (asOfTime) params.set('at', asOfTime);
    setServerLoading(true);
    setServerError(null);
    void (async () => {
      try {
        const res = await fetch(
          `/api/portal/items/${encodeURIComponent(serverItemId)}/layers/${encodeURIComponent(serverLayerKey)}/features-page?${params.toString()}`,
          { signal: ctrl.signal },
        );
        if (!res.ok) {
          const message = await parseApiError(res, t('mapAttributeTable.couldNotLoadRows'));
          if (!abort) {
            setServerPage({ features: [], count: 0, truncated: false });
            setServerError(message);
          }
          return;
        }
        const data = (await res.json()) as {
          features: Array<{ id: string; properties: Record<string, unknown> }>;
          count: number;
          truncated: boolean;
        };
        if (!abort) setServerPage(data);
      } catch (err) {
        if (abort) return;
        if (err instanceof Error && err.name === 'AbortError') return;
        setServerError(err instanceof Error ? err.message : t('mapAttributeTable.fetchFailed'));
        setServerPage({ features: [], count: 0, truncated: false });
      } finally {
        if (!abort) setServerLoading(false);
      }
    })();
    return () => {
      abort = true;
      ctrl.abort();
    };
  }, [
    open,
    serverMode,
    serverItemId,
    serverLayerKey,
    reloadNonce,
    reloadToken,
    extentOnly,
    mapBbox,
    debouncedQuery,
    sortBy,
    sortDir,
    entityIdsForServer,
    whereForServer,
    viaForServer,
    asOfTime,
  ]);

  // The count does not depend on where the map is, so panning does not ask
  // again: only whether there is a map area at all, the filter and the data.
  const hasMapBbox = mapBbox !== null && mapBbox !== undefined;
  // The whole-layer count, asked only while the table is limited to the map
  // area and nothing narrows it further that the count route cannot take.
  useEffect(() => {
    setLayerTotal(null);
    if (
      !open ||
      !serverMode ||
      !serverItemId ||
      !serverLayerKey ||
      !extentOnly ||
      !hasMapBbox ||
      debouncedQuery.trim().length > 0 ||
      entityIdsForServer
    ) {
      return;
    }
    const ctrl = new AbortController();
    const params = new URLSearchParams({ agg: 'count' });
    if (whereForServer) params.set('where', whereForServer);
    if (viaForServer) params.set('via', viaForServer);
    if (asOfTime) params.set('at', asOfTime);
    void (async () => {
      try {
        const res = await fetch(
          `/api/portal/items/${encodeURIComponent(serverItemId)}/layers/${encodeURIComponent(serverLayerKey)}/aggregate?${params.toString()}`,
          { signal: ctrl.signal, headers: { accept: 'application/json' } },
        );
        if (!res.ok) return;
        const body = (await res.json()) as {
          groups?: Array<{ values?: Record<string, number> }>;
        };
        const n = body.groups?.[0]?.values?.count;
        if (typeof n === 'number') setLayerTotal(n);
      } catch {
        /* the plain count is shown instead */
      }
    })();
    return () => ctrl.abort();
  }, [
    open,
    serverMode,
    serverItemId,
    serverLayerKey,
    reloadNonce,
    reloadToken,
    extentOnly,
    hasMapBbox,
    debouncedQuery,
    entityIdsForServer,
    whereForServer,
    viaForServer,
    asOfTime,
  ]);

  // Drop any cached server page when the layer changes or the table
  // closes, so the next open shows a clean loading state instead of
  // briefly flashing the previous layer's rows.
  useEffect(() => {
    if (!serverMode) setServerPage(null);
  }, [serverMode, activeLayerId]);

  // #352: AGO-style Attachments column. Surfaces the v3
  // feature_attachment rows for any attribute table sourced from a
  // v3 data_layer sublayer (the same layers that use server-paged
  // mode, Editor targets included). Other source kinds (legacy
  // geojson-url / arcgis-rest / inline) skip the column entirely
  // since the v3 attachments controller is the only path today.
  // The drawer below renders the same thumbnails-or-file-rows the
  // FormView Attachments section ships for the Response Viewer
  // (#351), so the visual shape is consistent across surfaces.
  const attachmentsItemId = serverItemId;
  const attachmentsLayerKey = serverLayerKey;
  const showAttachmentsColumn = Boolean(
    attachmentsItemId && attachmentsLayerKey,
  );
  // The drawer that pops up on click. featureId is the row's
  // _global_id (UUID); attachments=null while loading, [] when no
  // attachments exist.
  const [attachmentDrawer, setAttachmentDrawer] = useState<{
    featureId: string;
  } | null>(null);
  const [drawerAttachments, setDrawerAttachments] = useState<
    AttributeAttachmentRow[] | null
  >(null);
  useEffect(() => {
    if (
      !attachmentDrawer ||
      !attachmentsItemId ||
      !attachmentsLayerKey
    ) {
      setDrawerAttachments(null);
      return;
    }
    let abort = false;
    setDrawerAttachments(null);
    void (async () => {
      try {
        const res = await fetch(
          `/api/portal/items/${encodeURIComponent(attachmentsItemId)}/layers/${encodeURIComponent(attachmentsLayerKey)}/features/${encodeURIComponent(attachmentDrawer.featureId)}/attachments`,
        );
        if (!res.ok) {
          if (!abort) setDrawerAttachments([]);
          return;
        }
        const rows = (await res.json()) as AttributeAttachmentRow[];
        if (!abort) setDrawerAttachments(rows);
      } catch {
        if (!abort) setDrawerAttachments([]);
      }
    })();
    return () => {
      abort = true;
    };
  }, [attachmentDrawer, attachmentsItemId, attachmentsLayerKey]);

  // Filter the underscore-prefixed system fields out of the
  // default render. Editor-tracking fields are surfaced (formatted)
  // by the "Edit history" toggle; _global_id is a system UUID with
  // no user-facing purpose. Both are HIDDEN_SYSTEM_FIELDS.
  //
  // In server-paged mode (#115 P13) the metadata probe might still
  // be hammering the legacy /geojson endpoint on a 1.4M-row layer
  // and never settle, so we fall back to deriving the column set
  // from the first page of /features-page results. That keeps the
  // attribute table usable while the metadata probe is in flight.
  const activeFields = useMemo(() => {
    const fromMetadata =
      activeLayer && metadata[activeLayer.id]?.fields.length
        ? metadata[activeLayer.id]!.fields
        : [];
    if (fromMetadata.length > 0) {
      return fromMetadata.filter((f) => !HIDDEN_SYSTEM_FIELDS.has(f));
    }
    if (serverMode && serverPage && serverPage.features.length > 0) {
      const set = new Set<string>();
      // Sample the first ~50 rows to catch sparse columns without
      // walking the full 5000-row payload. JSONB-on-postgres rows
      // tend to share a shape so 50 is overkill, but cheap.
      const sample = serverPage.features.slice(0, 50);
      for (const f of sample) {
        for (const k of Object.keys(f.properties ?? {})) {
          if (!HIDDEN_SYSTEM_FIELDS.has(k)) set.add(k);
        }
      }
      return [...set].sort();
    }
    return [];
  }, [activeLayer, metadata, serverMode, serverPage]);

  /**
   * Unified feature array used by every downstream render and
   * handler. In server mode we wrap `/features-page` rows in a
   * Feature-shaped object (no geometry, since the endpoint doesn't
   * ship geometry to keep response size in check on 5k-row pages);
   * in legacy mode we use the parent-fed cache as before. The
   * absence of geometry in server mode is handled gracefully by
   * `bboxOfFeatures` (it skips features without geometry) and by
   * the row-click auto-zoom (gated below).
   */
  const activeRows = useMemo<{
    features: GeoJSON.Feature[];
    srcIdx: number[] | null;
  }>(() => {
    if (serverMode) {
      if (!serverPage) return { features: [], srcIdx: null };
      const features = serverPage.features.map(
        (f): GeoJSON.Feature => ({
          type: 'Feature',
          // Cast satisfies TS without leaking a fake-geometry into
          // any handler that actually reads it: those callsites
          // null-check first.
          geometry: null as unknown as GeoJSON.Geometry,
          properties: f.properties,
          id: f.id,
        }),
      );
      return { features, srcIdx: null };
    }
    const cached =
      (activeLayer ? featuresByLayer[activeLayer.id] : null)?.features ?? [];
    // Client-fed layers (geojson-url, arcgis-rest, inline) are cached
    // unfiltered, because the map applies the layer's filter as a
    // MapLibre expression on what is already loaded. The table has to
    // apply the same predicate itself or it lists rows the map is
    // hiding. Server mode is filtered by `where` on the request above.
    // The map keys these rows by their position in the unfiltered
    // source, so the filtered rows keep that position alongside.
    const filter = activeLayer?.filter;
    if (!filter || filter.clauses.length === 0) {
      return { features: cached, srcIdx: null };
    }
    const kept = filterWithSourceIndex(cached, (feat) =>
      matchesFilter(feat.properties as Record<string, unknown> | null, filter),
    );
    return { features: kept.items, srcIdx: kept.srcIdx };
  }, [serverMode, serverPage, activeLayer, featuresByLayer]);
  const activeFeatures = activeRows.features;
  const activeSrcIdx = activeRows.srcIdx;

  // Field-domain lookup. Returns the configured options when the
  // field for the active layer carries a coded-value or
  // coded-value-ref domain. Used by the inline cell editor to
  // render a `<select>` of permitted values rather than a freeform
  // text input. Returns null when the field has no domain or when
  // fieldsByLayer wasn't threaded through (e.g. the map editor's
  // attribute-table use).
  function resolveFieldDomainOptions(
    fieldName: string,
  ): Array<{ code: string | number; label: string }> | null {
    if (!activeLayer || !fieldsByLayer) return null;
    const fields = fieldsByLayer[activeLayer.id];
    if (!fields) return null;
    const f = fields.find((x) => x.name === fieldName);
    if (!f || !f.domain) return null;
    if (f.domain.type === 'coded-value') {
      return f.domain.values.map((v) => ({ code: v.code, label: v.label }));
    }
    if (f.domain.type === 'coded-value-ref') {
      const list = pickLists?.[f.domain.pickListItemId];
      if (!list) return null;
      return list.entries.map((e) => ({ code: e.code, label: e.label }));
    }
    return null;
  }

  // #355: prefetch display names for every UUID-shaped value in the
  // user-id columns, then nudge a re-render once the cache is warm.
  // The metadata probe (#discoverLayerMetadata) already prefetches
  // names for popups, but it only walks _created_by / _edited_by --
  // form-mirrored rows also carry _submitted_by / submitted_by /
  // created_by / edited_by, so we cast a wider net here. The single
  // 250ms tick covers the cache fill window (50ms debounce + a
  // round-trip) without polling forever.
  const [, setNameTick] = useState(0);
  useEffect(() => {
    if (activeFeatures.length === 0) return;
    const ids: string[] = [];
    for (const f of activeFeatures) {
      const props = (f?.properties ?? {}) as Record<string, unknown>;
      for (const key of USER_ID_FIELDS) {
        const v = props[key];
        if (typeof v === 'string' && UUID_RE.test(v)) ids.push(v);
      }
    }
    if (ids.length === 0) return;
    prefetchUserNames(ids);
    const t = window.setTimeout(() => setNameTick((n) => n + 1), 250);
    return () => window.clearTimeout(t);
  }, [activeFeatures]);

  // Apply query + sort + selected-only filter. Indexes into
  // `activeFeatures`, not flattened, so selection indices always
  // line up with the source array. Selected-only is the toggle
  // exposed on the toolbar; it filters down to rows whose key is
  // in activeSelection, which is the natural follow-up to picking
  // features on the map (especially with thousands of rows).
  //
  // In server-paged mode (#115 P13) all three are already applied
  // server-side -- the bbox, the q, the sort, and the entityIds
  // for show-selected -- so we hand back identity indexes. This
  // matches the design choice spelled out in the commit body:
  // sort is a JS pass over the bounded result set when needed,
  // but we let the controller do the work when we can.
  const visibleIndexes = useMemo(() => {
    if (serverMode) {
      return activeFeatures.map((_, i) => i);
    }
    const q = query.trim().toLowerCase();
    let idxs = activeFeatures.map((_, i) => i);
    if (showOnlySelected && activeSelection.size > 0) {
      idxs = idxs.filter((i) =>
        activeSelection.has(rowSelectionKey(activeFeatures, i, activeSrcIdx)),
      );
    }
    if (q.length > 0) {
      idxs = idxs.filter((i) => {
        const props = (activeFeatures[i]?.properties ?? {}) as Record<
          string,
          unknown
        >;
        for (const v of Object.values(props)) {
          if (v === null || v === undefined) continue;
          if (String(v).toLowerCase().includes(q)) return true;
        }
        return false;
      });
    }
    if (sortBy) {
      idxs.sort((a, b) => {
        const av = ((activeFeatures[a]?.properties ?? {}) as Record<string, unknown>)[
          sortBy
        ];
        const bv = ((activeFeatures[b]?.properties ?? {}) as Record<string, unknown>)[
          sortBy
        ];
        const cmp = compareValues(av, bv);
        return sortDir === 'asc' ? cmp : -cmp;
      });
    }
    return idxs;
  }, [
    serverMode,
    activeFeatures,
    activeSrcIdx,
    query,
    sortBy,
    sortDir,
    showOnlySelected,
    activeSelection,
  ]);

  function onHeaderClick(field: string) {
    if (sortBy === field) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortBy(field);
      setSortDir('asc');
    }
  }

  function onRowClick(displayIdx: number, shift: boolean) {
    // Respect the layer's Selectable toggle. The row still highlights
    // locally via lastPicked for shift-range anchoring, but we don't
    // mutate the shared selection that drives the map.
    if (activeLayer && activeLayer.interactions?.selectable === false) return;
    const idx = visibleIndexes[displayIdx];
    if (idx === undefined) return;
    // #318: store the stable feature key (UUID for v3, index otherwise)
    // so the map highlight survives the bbox-driven setData refresh.
    const rowKey = featureKeyAt(idx);
    const next = new Set<number | string>(activeSelection);
    if (shift && lastPicked !== null) {
      const a = Math.min(displayIdx, lastPicked);
      const b = Math.max(displayIdx, lastPicked);
      for (let i = a; i <= b; i += 1) {
        const ix = visibleIndexes[i];
        if (ix === undefined) continue;
        next.add(featureKeyAt(ix));
      }
    } else {
      if (next.has(rowKey)) next.delete(rowKey);
      else next.add(rowKey);
    }
    updateActiveSelection(next);
    setLastPicked(displayIdx);
    // #335 / #102 followup: auto-zoom on row click, gated on the
    // user-facing toggle.  Default ON preserves the previous
    // unconditional client-mode behavior and adds server-paged
    // auto-zoom via the /selection-extent endpoint -- so a user
    // browsing a 1.4M-row parcels layer can step through rows and
    // see each one zoom in automatically.  Toggle OFF returns to
    // click-then-zoom for users who prefer that.
    if (autoZoomOnSelect) {
      zoomToKeys(next);
    }
  }

  /**
   * Compute the union bbox of every feature whose stable key is in
   * the given set. Skips keys that resolve to a missing feature or
   * to a feature without geometry (e.g. a non-spatial table layer).
   * Returns null when the bbox would be degenerate; callers fall
   * back to no-op rather than zoom into an empty rect.
   */
  function bboxOfKeySet(
    keys: Set<number | string>,
  ): [number, number, number, number] | null {
    if (keys.size === 0) return null;
    const features = [...keys]
      .map((key) => {
        const idx = indexForKey(key);
        return idx >= 0 ? activeFeatures[idx] : null;
      })
      .filter((f): f is GeoJSON.Feature => Boolean(f && f.geometry));
    if (features.length === 0) return null;
    return bboxOfFeatures(features);
  }

  function zoomToKeys(keys: Set<number | string>) {
    // Two paths.  In client-mode the AttributeTable already has the
    // features (with geometry) in memory, so bboxOfKeySet computes
    // the union without a round-trip.  In server-paged mode the
    // /features-page response strips geometry to keep payloads
    // small, so we hit the dedicated /selection-extent endpoint
    // which runs ST_Extent against the entities in PostGIS and
    // returns the bbox.  Either way: if the bbox resolves, fly
    // there; if not, no-op (server-side may return null when the
    // selected features are all non-spatial).
    //
    // Takes the key set as an explicit parameter so callers (eg
    // onRowClick, which has the post-mutation `next` set ready
    // before React commits) can avoid the stale-state race that
    // reading `activeSelection` here would expose.
    if (keys.size === 0) return;
    const localBbox = bboxOfKeySet(keys);
    if (localBbox) {
      onZoomTo(localBbox);
      return;
    }
    if (!serverMode || !serverItemId || !serverLayerKey) return;
    // Selection in server-paged mode is a Set keyed by entity uuid
    // (string).  Filter for the uuid-shaped entries so a stray
    // numeric key (from a mixed-mode flow) doesn't slip past
    // request validation. Capped so the query string fits the
    // server's request header limit (see MAX_IDS_IN_QUERY); a large
    // selection zooms to the extent of its first rows.
    const ids = [...keys]
      .filter((v): v is string => typeof v === 'string' && UUID_RE.test(v))
      .slice(0, MAX_IDS_IN_QUERY)
      .join(',');
    if (ids.length === 0) return;
    void (async () => {
      try {
        const res = await fetch(
          `/api/portal/items/${encodeURIComponent(serverItemId)}/layers/${encodeURIComponent(serverLayerKey)}/selection-extent?entityIds=${encodeURIComponent(ids)}`,
          { cache: 'no-store' },
        );
        if (!res.ok) return;
        const body = (await res.json()) as {
          bbox: [number, number, number, number] | null;
        };
        if (body.bbox) onZoomTo(body.bbox);
      } catch {
        // Best-effort: a network blip should not derail the table.
      }
    })();
  }
  function zoomToSelection() {
    zoomToKeys(activeSelection);
  }

  /**
   * May this person write features to the layer currently shown?
   *
   * Distinct from the `canEdit` prop, which is about the MAP. A map
   * you own can draw a layer you may only read, so gating a write on
   * `canEdit` offers an action the server will refuse.
   */
  const canEditActiveLayer = Boolean(
    onPatchFeature && activeLayer && editableLayerIds?.has(activeLayer.id),
  );

  /**
   * Columns a bulk write may target on the active layer: the declared
   * fields, minus anything the per-layer allowlist excludes, minus
   * editor-tracking columns, minus types the expression language has
   * no result for (a date or a list cannot come out of `{{a}} * 2`).
   *
   * Calculate Field used to offer every column and honour none of
   * this, so an author restricted to two fields could bulk-write any
   * of them, and picking a date column produced a run where every row
   * came back an error.
   */
  const calculableFields = useMemo(() => {
    if (!activeLayer) return [] as string[];
    const allow = editableFieldsByLayer?.[activeLayer.id];
    const defs = fieldsByLayer?.[activeLayer.id];
    return activeFields.filter((f) => {
      if (f.startsWith('_')) return false;
      if (allow && !allow.has(f)) return false;
      const def = defs?.find((d) => d.name === f);
      if (def && def.type !== 'number' && def.type !== 'string' && def.type !== 'boolean') {
        return false;
      }
      return true;
    });
  }, [activeLayer, activeFields, editableFieldsByLayer, fieldsByLayer]);

  /**
   * Text columns that can become a pick list: declared as text, no list or range yet, and the
   * per-layer allowlist (if any) lets this person write them. The server decides who may change
   * the layer's fields and says so in the dialog when the answer is no.
   */
  const pickListableFields = useMemo(() => {
    const out = new Set<string>();
    if (!activeLayer) return out;
    const allow = editableFieldsByLayer?.[activeLayer.id];
    for (const d of fieldsByLayer?.[activeLayer.id] ?? []) {
      if (d.type !== 'string' || d.domain || d.name.startsWith('_')) continue;
      if (allow && !allow.has(d.name)) continue;
      if (activeFields.includes(d.name)) out.add(d.name);
    }
    return out;
  }, [activeLayer, activeFields, editableFieldsByLayer, fieldsByLayer]);

  /** Text columns whose pick list was built from their values: the owner can review values outside it. */
  const reviewableFields = useMemo(() => {
    const out = new Set<string>();
    if (!activeLayer) return out;
    for (const d of fieldsByLayer?.[activeLayer.id] ?? []) {
      if (d.type === 'string' && d.domain?.type === 'coded-value' && d.domain.fromValues === true && activeFields.includes(d.name)) {
        out.add(d.name);
      }
    }
    return out;
  }, [activeLayer, activeFields, fieldsByLayer]);

  /**
   * Inline-edit predicate. A cell is editable iff:
   *   - the parent wired `onPatchFeature` (turns the feature on)
   *   - the active layer is in `editableLayerIds`
   *   - the field is not underscore-prefixed (editor tracking)
   *   - the parent didn't restrict the layer's editable fields,
   *     or the field is in the per-layer allowlist
   *   - the row carries a `_global_id` (without it we can't PATCH)
   */
  // Built once per layer: canInlineEditField runs for every cell on
  // every render, and a linear search of the field list per cell was
  // a large share of the cost of typing into a big table.
  const multiSelectFields = useMemo(() => {
    const out = new Set<string>();
    const defs = activeLayerId ? fieldsByLayer?.[activeLayerId] : undefined;
    for (const f of defs ?? []) {
      if (f.type === 'multi_select') out.add(f.name);
    }
    return out;
  }, [fieldsByLayer, activeLayerId]);

  const activeFieldDefs = useMemo(() => {
    const defs = activeLayerId ? fieldsByLayer?.[activeLayerId] : undefined;
    return defs ? new Map(defs.map((d) => [d.name, d])) : undefined;
  }, [fieldsByLayer, activeLayerId]);
  // The owner's display name for a column; the stored name when none.
  function headerLabel(name: string): string {
    const l = activeFieldDefs?.get(name)?.label?.trim();
    return l ? l : name;
  }

  function canInlineEditField(field: string, idx: number): boolean {
    if (!onPatchFeature || !activeLayer) return false;
    if (!editableLayerIds || !editableLayerIds.has(activeLayer.id))
      return false;
    if (field.startsWith('_')) return false;
    const allow = editableFieldsByLayer?.[activeLayer.id];
    if (allow && !allow.has(field)) return false;
    const props = (activeFeatures[idx]?.properties ?? {}) as Record<
      string,
      unknown
    >;
    if (typeof props['_global_id'] !== 'string') return false;
    // multi_select doesn't fit a single-cell inline editor (a checkbox
    // group needs more vertical space than the cell affords). Disable
    // inline edit for these fields and let the user edit them through
    // the row's full attribute form, where AttributeForm renders the
    // checkbox group properly.
    if (multiSelectFields.has(field)) return false;
    return true;
  }

  function startEditCell(idx: number, field: string, current: unknown) {
    if (!activeLayer) return;
    if (!canInlineEditField(field, idx)) return;
    setEditError(null);
    const startProps = (activeFeatures[idx]?.properties ?? {}) as Record<string, unknown>;
    const startId = startProps['_global_id'];
    if (typeof startId !== 'string') return;
    setEditingCell({ layerId: activeLayer.id, idx, featureId: startId, field });
    setOriginalValue(current);
    // Render the value as a string the user can edit. JSON-stringify
    // objects so they round-trip; primitives go through String().
    setDraftValue(
      current === null || current === undefined
        ? ''
        : typeof current === 'object'
          ? JSON.stringify(current)
          : String(current),
    );
  }

  function cancelEditCell() {
    setEditingCell(null);
    setDraftValue('');
    setOriginalValue(null);
    setEditError(null);
  }

  /**
   * Commit the in-progress edit. The draft string is coerced to the
   * column's declared type (see `coerceDraft`), so a number column
   * stays numeric even when the cell being edited was empty. Blanking
   * a non-text column sends null so the column can clear; on a text
   * column the empty string is preserved.
   *
   * The server validates and coerces this again against the same
   * schema, so a value the column cannot hold comes back as a 400
   * with the field named, and `editError` shows it under the table.
   */
  async function commitEditCell() {
    if (!editingCell || !activeLayer || !onPatchFeature) return;
    const featureId = editingCell.featureId;
    const coerced = coerceDraft(
      draftValue,
      originalValue,
      fieldsByLayer?.[activeLayer.id]?.find((f) => f.name === editingCell.field),
    );
    // No-op edits (same value typed back in) shouldn't fire a
    // server round-trip; quietly close out the editor.
    if (sameValue(coerced, originalValue)) {
      cancelEditCell();
      return;
    }
    setSavingCell({ ...editingCell });
    setEditError(null);
    try {
      // The v3 PATCH merges `properties` into the stored row, so send
      // only the edited field. Sending the whole row put back any
      // value another editor changed since this page loaded, and was
      // refused outright on targets that allow only some fields.
      await onPatchFeature(activeLayer.id, featureId, {
        [editingCell.field]: coerced,
      });
      // Success: drop edit state. Parent's refresh will repaint
      // the new value once its re-fetch lands (the Editor bumps
      // reloadToken, which refetches the server page). Until then
      // the cell briefly shows the stale value, which is fine
      // (sub-second on local; the parent should refresh quickly).
      cancelEditCell();
    } catch (err) {
      setEditError(
        err instanceof Error ? err.message : t('mapAttributeTable.saveFailed'),
      );
    } finally {
      setSavingCell(null);
    }
  }

  // Auto-focus the cell input when entering edit mode so users can
  // type immediately without an extra click. Selecting the existing
  // text matches Excel/Google Sheets behavior: typing replaces, but
  // the user can also arrow-key into the existing text if they only
  // want a small change.
  useEffect(() => {
    if (!editingCell) return;
    // Defer to next tick so the input has mounted.
    const id = window.requestAnimationFrame(() => {
      const el = editInputRef.current;
      if (el) {
        el.focus();
        try {
          // .select() exists on text inputs but not on selects. Cast
          // and feature-detect; on a select this is a no-op.
          if ('select' in el && typeof (el as HTMLInputElement).select === 'function') {
            (el as HTMLInputElement).select();
          }
        } catch {
          /* hidden inputs can throw on select; ignore */
        }
      }
    });
    return () => window.cancelAnimationFrame(id);
  }, [editingCell]);

  // Bail out of edit mode if the active layer changes underneath
  // us (layer dropdown, focusLayerId update, etc). Otherwise the
  // editor would be applied to the wrong row when the user comes
  // back. Same idea for the table closing.
  useEffect(() => {
    if (!open) cancelEditCell();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  useEffect(() => {
    if (editingCell && editingCell.layerId !== activeLayerId) {
      cancelEditCell();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeLayerId]);
  // A refetch that drops the record being edited ends the edit, so a
  // half-typed value is never left with nowhere to show.
  useEffect(() => {
    if (!editingCell) return;
    const stillHere = activeFeatures.some(
      (f) => (f.properties as Record<string, unknown> | null)?.['_global_id'] === editingCell.featureId,
    );
    if (!stillHere) cancelEditCell();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeFeatures]);

  function selectionToFilter() {
    if (!activeLayer || activeSelection.size === 0) return;
    // A v3 layer keys rows by `_global_id`, so the selection names
    // the features themselves: one `in` clause on that id matches
    // exactly them, including rows not on the loaded page.
    const byId = buildIdSelectionFilter(activeSelection);
    if (byId) {
      if (!byId.ok) {
        toast.error(
          t('mapAttributeTable.useAsFilterTooMany', { max: FILTER_IN_MAX_VALUES }),
        );
        return;
      }
      onPatchLayer(activeLayer.id, { filter: byId.filter });
      return;
    }
    // #318: selection keys are heterogeneous (UUID for v3 promoteId,
    // numeric idx otherwise). Resolve to numeric indexes here; keys
    // that are not on the loaded page resolve to -1 and are counted
    // as missing rather than silently dropped.
    const idxSet = new Set<number>();
    for (const key of activeSelection) {
      const i = indexForKey(key);
      if (i >= 0) idxSet.add(i);
    }
    // Refuse with a message rather than write a filter that matches
    // other rows, or one the server will reject (see
    // buildSelectionFilter).
    const result = buildSelectionFilter(
      activeFields,
      activeFeatures,
      idxSet,
      activeSelection.size,
    );
    if (!result.ok) {
      toast.error(
        result.reason === 'too-many'
          ? t('mapAttributeTable.useAsFilterTooMany', {
              max: MAX_SELECTION_FILTER_CLAUSES,
            })
          : result.reason === 'not-loaded'
            ? t('mapAttributeTable.useAsFilterNotLoaded')
            : t('mapAttributeTable.useAsFilterNoId'),
      );
      return;
    }
    onPatchLayer(activeLayer.id, { filter: result.filter });
  }

  if (!open) return null;

  return (
    <div
      className={
        embedded
          ? // Embedded: fill the parent (a ToolPopover content area in
            // the Custom Web App, etc.). The parent owns positioning,
            // sizing, and chrome.
            'relative flex h-full w-full flex-col bg-surface-1'
          : // Default: bottom dock over a relatively-positioned canvas
            // parent (the map editor's pattern). 40% of the canvas
            // height, full width.
            'absolute bottom-0 left-0 right-0 z-20 flex h-[40%] min-h-[240px] flex-col border-t border-border bg-surface-1 shadow-overlay max-md:h-[46dvh] max-md:min-h-0'
      }
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <h3 className="inline-flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted">
          <Table className="h-3.5 w-3.5" />
          Attribute table
        </h3>
        {queryableLayers.length > 0 ? (
          <select
            value={activeLayerId ?? ''}
            onChange={(e) => {
              setActiveLayerId(e.target.value);
              // Preserve selection across layer switches: picks on
              // other layers keep their highlight on the map. The
              // show-only-selected and Edit-history toggles, the
              // search query, and the sort are all per-layer view
              // state and reset. Extent-only flips back to its
              // default ON so a switch to a big layer doesn't trip
              // the no-cap fallback the user disabled for a small
              // layer they were on.
              setQuery('');
              setSortBy(null);
              setLastPicked(null);
              setShowOnlySelected(false);
              setExtentOnly(true);
              setServerPage(null);
              setServerError(null);
            }}
            className="h-7 min-w-0 rounded border border-border bg-surface-1 px-2 text-xs text-ink-1 focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30"
          >
            {queryableLayers.map((l) => (
              <option key={l.id} value={l.id}>
                {l.title}
              </option>
            ))}
          </select>
        ) : null}
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 max-md:w-full max-md:flex-none">
          <label className="relative block min-w-[9rem] max-w-xs flex-1">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('mapAttributeTable.queryPlaceholder')}
              className="h-7 w-full rounded border border-border bg-surface-1 pl-7 pr-2 text-xs text-ink-1 focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30"
            />
          </label>
          <span className="whitespace-nowrap text-2xs text-muted">
            {serverLoading
              ? t('mapAttributeTable.loading')
              : showLayerTotal({
                    serverMode,
                    extentOnly,
                    layerTotal,
                    truncated: serverPage?.truncated === true,
                    shown: visibleIndexes.length,
                  })
                ? t('mapAttributeTable.rowsOfLayer', {
                    count: visibleIndexes.length,
                    total: layerTotal ?? 0,
                  })
                : t('mapAttributeTable.rows', {
                    count: visibleIndexes.length,
                  })}
            {serverMode && serverPage?.truncated ? '+' : ''}
            {activeSelection.size > 0
              ? t('mapAttributeTable.selectedSuffix', {
                  count: activeSelection.size,
                })
              : ''}
          </span>
          {/* "Records in map extent" toggle (#115 P13). Default ON
              for data-layer sources so opening the table on a big
              layer (1.4M parcels) only loads rows the user can see.
              Toggle off to query all rows -- still capped at 5,000
              with a truncation banner. Hidden for legacy sources
              (geojson-url / arcgis-rest / inline) since the client-
              side path doesn't have a meaningful "in-extent" notion
              right now. */}
          {serverMode ? (
            <button
              type="button"
              onClick={() => setExtentOnly((v) => !v)}
              aria-pressed={extentOnly}
              disabled={!mapBbox}
              title={
                !mapBbox
                  ? t('mapAttributeTable.extentUnavailable')
                  : extentOnly
                    ? t('mapAttributeTable.extentShowAll')
                    : t('mapAttributeTable.extentShowOnly')
              }
              className={`inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded border px-2 text-2xs transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                extentOnly
                  ? 'border-accent bg-accent/10 text-accent'
                  : 'border-border bg-surface-1 text-muted hover:text-ink-1'
              }`}
            >
              <MapIcon className="h-3 w-3" />
              {t('mapAttributeTable.inExtent')}
            </button>
          ) : null}
          {/* "Show selected" toggle: when a layer has thousands of
              rows, finding the few selected ones by scrolling is
              painful. This filters visibleIndexes down to just the
              rows whose key is in activeSelection. Disabled when
              nothing is selected (the toggle would be a no-op). */}
          <button
            type="button"
            onClick={() => setShowOnlySelected((v) => !v)}
            aria-pressed={showOnlySelected}
            disabled={activeSelection.size === 0}
            title={
              activeSelection.size === 0
                ? t('mapAttributeTable.selectOnMapFirst')
                : showOnlySelected
                  ? t('mapAttributeTable.showAllRows')
                  : t('mapAttributeTable.showOnlySelected')
            }
            className={`inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded border px-2 text-2xs transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
              showOnlySelected
                ? 'border-accent bg-accent/10 text-accent'
                : 'border-border bg-surface-1 text-muted hover:text-ink-1'
            }`}
          >
            <FilterIcon className="h-3 w-3" />
            {t('mapAttributeTable.showSelected')}
          </button>
          {/* "Edit history" toggle: surfaces the who-edited-when
              audit columns (Created / Created by / Edited /
              Edited by) in a properly-formatted view. Hidden in
              read-only contexts (Viewer / Survey templates pass
              canEdit=false). The button is a display toggle; the
              underlying tracking data is always being captured by
              the API regardless of whether this is on. The label
              used to read "Track edits" but that read as a verb
              that turned tracking on/off; "Edit history" reads
              correctly as a display affordance. */}
          {canEdit ? (
            <button
              type="button"
              onClick={() => setShowEditorTracking((v) => !v)}
              aria-pressed={showEditorTracking}
              title={
                showEditorTracking
                  ? t('mapAttributeTable.hideEditHistory')
                  : t('mapAttributeTable.showEditHistory')
              }
              className={`inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded border px-2 text-2xs transition-colors ${
                showEditorTracking
                  ? 'border-accent bg-accent/10 text-accent'
                  : 'border-border bg-surface-1 text-muted hover:text-ink-1'
              }`}
            >
              <History className="h-3 w-3" />
              {t('mapAttributeTable.editHistory')}
            </button>
          ) : null}
        </div>
        <button
          type="button"
          onClick={() => {
            // #102 followup: split-mode button.
            //   - One-time click with selection + toggle OFF:
            //     zooms to the current selection AND turns the
            //     toggle ON so subsequent row clicks auto-zoom.
            //   - Click again with toggle ON: turns it OFF (no
            //     extra zoom; the user just wanted to stop the
            //     auto-zoom behavior).
            //   - No selection + toggle OFF: still flips ON so
            //     the next row click zooms.
            // Net effect: button is a toggle that ALSO performs a
            // one-shot zoom when you turn it on with a selection
            // already in place.  Matches what most users expect
            // from a "sticky" zoom-to button.
            if (autoZoomOnSelect) {
              setAutoZoomOnSelect(false);
            } else {
              setAutoZoomOnSelect(true);
              if (activeSelection.size > 0) zoomToSelection();
            }
          }}
          aria-pressed={autoZoomOnSelect}
          className={`inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded border px-2 text-xs font-medium transition-colors ${
            autoZoomOnSelect
              ? 'border-accent bg-accent/10 text-accent'
              : 'border-border bg-surface-1 text-ink-1 hover:bg-surface-2'
          }`}
          title={
            autoZoomOnSelect
              ? t('mapAttributeTable.autoZoomOn')
              : t('mapAttributeTable.autoZoomOff')
          }
        >
          <Focus className="h-3.5 w-3.5" />
          {t('mapAttributeTable.zoomTo')}
        </button>
        <button
          type="button"
          onClick={selectionToFilter}
          disabled={activeSelection.size === 0 || !activeLayer}
          className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded border border-border bg-surface-1 px-2 text-xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50"
          title={t('mapAttributeTable.useAsFilterTitle')}
        >
          <FilterIcon className="h-3.5 w-3.5" />
          {t('mapAttributeTable.useAsFilter')}
        </button>
        {/* Calculate Field had one entry point: right-clicking a
            column header. Nothing in the UI said so, so a feature
            that exists for exactly this job was effectively hidden.
            The button is the discoverable route; the context menu
            stays because it preselects the column you clicked. */}
        {serverMode && canEditActiveLayer ? (
          <button
            type="button"
            onClick={() => setCalcFieldFor('')}
            className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded border border-border bg-surface-1 px-2 text-xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50"
            title={t('mapAttributeTable.calculateTitle')}
          >
            <Calculator className="h-3.5 w-3.5" />
            {t('mapAttributeTable.calculate')}
          </button>
        ) : null}
        {/* #108: export the currently-displayed feature set to CSV
            or Excel.  Scope follows the table's existing scope
            controls: "all rows" exports activeFeatures; with a
            selection + the dropdown's "Selected rows" option
            we export only those.  Bundle (related tables +
            attachments) is the bigger sibling tracked as #109. */}
        <AttrTableExportMenu
          features={activeFeatures}
          fields={
            activeLayer && fieldsByLayer
              ? fieldsByLayer[activeLayer.id] ?? null
              : null
          }
          layerTitle={activeLayer?.title ?? 'layer'}
          dataLayerItemId={serverItemId}
          dataLayerLayerKey={serverLayerKey}
          activeSelection={activeSelection}
          featureKeyAt={featureKeyAt}
          extentOnly={extentOnly}
          disabled={activeFeatures.length === 0 || !activeLayer}
        />
        {/* The own close button is hidden when embedded: the parent
            (a ToolPopover in the Custom Web App, etc.) owns close. */}
        {embedded ? null : (
          <button
            type="button"
            onClick={onClose}
            aria-label={t('mapAttributeTable.closeAria')}
            className="inline-flex h-7 w-7 items-center justify-center rounded text-muted hover:bg-surface-2"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {serverMode && serverPage?.truncated ? (
        <div className="flex items-center gap-2 border-b border-warn/30 bg-warn/10 px-3 py-1.5 text-2xs text-warn">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>
            {t('mapAttributeTable.truncatedBanner', {
              extent: extentOnly
                ? t('mapAttributeTable.truncatedInExtent')
                : '',
              extentHint: extentOnly
                ? ''
                : t('mapAttributeTable.truncatedEnableExtent'),
            })}
          </span>
        </div>
      ) : null}
      {showSelectedCapped ? (
        <div className="flex items-center gap-2 border-b border-warn/30 bg-warn/10 px-3 py-1.5 text-2xs text-warn">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>
            {t('mapAttributeTable.showSelectedCapped', {
              max: MAX_IDS_IN_QUERY,
            })}
          </span>
        </div>
      ) : null}
      {!activeLayer ? (
        <div className="flex flex-1 items-center justify-center text-sm text-muted">
          {t('mapAttributeTable.noLayer')}
        </div>
      ) : serverMode && serverLoading && activeFeatures.length === 0 ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t('mapAttributeTable.loadingFeatures')}
        </div>
      ) : activeFeatures.length === 0 ? (
        <div className="flex flex-1 items-center justify-center text-sm text-muted">
          {serverError
            ? t('mapAttributeTable.loadFailed', { error: serverError })
            : serverMode
              ? extentOnly
                ? t('mapAttributeTable.noFeaturesInExtent')
                : t('mapAttributeTable.noFeatures')
              : metadata[activeLayer.id]?.loading
                ? t('mapAttributeTable.loadingFeatures')
                : t('mapAttributeTable.noFeatures')}
        </div>
      ) : (
        <div className="flex-1 overflow-auto">
          <table className="min-w-full border-collapse text-xs">
            <thead className="sticky top-0 z-10 bg-surface-2">
              <tr>
                <th className="w-8 border-b border-border px-2 py-1.5" />
                {activeFields.map((f) => (
                  <th
                    key={f}
                    onClick={() => onHeaderClick(f)}
                    onContextMenu={(e) => {
                      // Right-click on a column of a v3 data_layer sublayer
                      // (serverMode; the legacy geojson client-cache path
                      // cannot write back per-row). A column that can only
                      // be calculated opens Calculate Field directly; one
                      // that can also become a pick list gets a small menu.
                      //
                      // Gated on the LAYER's edit right, not the map's
                      // (map-builder editing): this writes rows in the data layer, so
                      // offering it to someone who merely owns the map
                      // is offering a 403.
                      if (!serverMode || !canEditActiveLayer) return;
                      const calc = calculableFields.includes(f);
                      const pick = pickListableFields.has(f) || reviewableFields.has(f);
                      if (!calc && !pick) return;
                      e.preventDefault();
                      if (calc && !pick) setCalcFieldFor(f);
                      else setHeaderMenu({ field: f, x: e.clientX, y: e.clientY });
                    }}
                    title={
                      serverMode &&
                      canEditActiveLayer &&
                      (calculableFields.includes(f) || pickListableFields.has(f) || reviewableFields.has(f))
                        ? t('mapAttributeTable.sortAndMenu')
                        : headerLabel(f) !== f
                          ? f
                          : undefined
                    }
                    className="cursor-pointer border-b border-border px-3 py-1.5 text-left font-medium text-ink-1 hover:bg-surface-1"
                  >
                    <span className="inline-flex items-center gap-1">
                      {headerLabel(f)}
                      {sortBy === f ? (
                        sortDir === 'asc' ? (
                          <ArrowUp className="h-3 w-3" />
                        ) : (
                          <ArrowDown className="h-3 w-3" />
                        )
                      ) : (
                        <ArrowUpDown className="h-3 w-3 text-muted/50" />
                      )}
                    </span>
                  </th>
                ))}
                {showEditorTracking
                  ? EDITOR_TRACKING_COLUMNS.map((col) => (
                      <th
                        key={col.key}
                        onClick={() => onHeaderClick(col.key)}
                        className="cursor-pointer border-b border-border bg-surface-1 px-3 py-1.5 text-left font-medium italic text-muted hover:text-ink-1"
                        title={t(col.tooltipKey)}
                      >
                        <span className="inline-flex items-center gap-1">
                          {t(col.labelKey)}
                          {sortBy === col.key ? (
                            sortDir === 'asc' ? (
                              <ArrowUp className="h-3 w-3" />
                            ) : (
                              <ArrowDown className="h-3 w-3" />
                            )
                          ) : (
                            <ArrowUpDown className="h-3 w-3 text-muted/50" />
                          )}
                        </span>
                      </th>
                    ))
                  : null}
                {showAttachmentsColumn ? (
                  <th
                    className="border-b border-border bg-surface-1 px-3 py-1.5 text-left font-medium text-muted"
                    title={t('mapAttributeTable.attachmentsColumnTitle')}
                  >
                    <span className="inline-flex items-center gap-1">
                      <Paperclip className="h-3 w-3" />
                      {t('mapAttributeTable.attachments')}
                    </span>
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {visibleIndexes.map((idx, displayIdx) => {
                const feature = activeFeatures[idx];
                if (!feature) return null;
                const props = (feature.properties ?? {}) as Record<
                  string,
                  unknown
                >;
                const selected = isRowSelected(idx);
                return (
                  <tr
                    key={idx}
                    onClick={(e) => onRowClick(displayIdx, e.shiftKey)}
                    className={`cursor-pointer border-b border-border ${
                      selected
                        ? 'bg-accent/10 hover:bg-accent/15'
                        : 'hover:bg-surface-2'
                    }`}
                  >
                    <td className="px-2 py-1">
                      <input
                        type="checkbox"
                        readOnly
                        checked={selected}
                        className="pointer-events-none h-3 w-3 rounded border-border text-accent"
                      />
                    </td>
                    {activeFields.map((field) => {
                      const v = props[field];
                      const rowId = props['_global_id'];
                      const isEditing =
                        editingCell !== null &&
                        editingCell.layerId === activeLayer.id &&
                        editingCell.featureId === rowId &&
                        editingCell.field === field;
                      const isSaving =
                        savingCell !== null &&
                        savingCell.layerId === activeLayer.id &&
                        savingCell.featureId === rowId &&
                        savingCell.field === field;
                      const editable = canInlineEditField(field, idx);
                      return (
                        <td
                          key={field}
                          // Double-click matches Excel/Sheets: a
                          // single click still toggles row select
                          // (the row's onClick), and only an
                          // intentional double-click promotes the
                          // cell to edit mode. Saves us having to
                          // stopPropagation on every cell click.
                          onDoubleClick={(e) => {
                            if (!editable) return;
                            e.stopPropagation();
                            startEditCell(idx, field, v);
                          }}
                          title={
                            editable && !isEditing
                              ? t('mapAttributeTable.doubleClickEdit')
                              : undefined
                          }
                          className={`whitespace-nowrap px-3 py-1 text-ink-1 ${
                            editable && !isEditing
                              ? 'cursor-text hover:bg-accent/5'
                              : ''
                          } ${isEditing ? 'bg-accent/10 p-0' : ''}`}
                        >
                          {isEditing
                            ? (() => {
                                const domainOpts =
                                  resolveFieldDomainOptions(field);
                                if (domainOpts) {
                                  // Pick-list / coded-value field:
                                  // render a <select> of the
                                  // configured choices so the user
                                  // can't type an arbitrary value
                                  // that wouldn't match the domain.
                                  return (
                                    <select
                                      ref={editInputRef as React.Ref<HTMLSelectElement>}
                                      value={draftValue}
                                      disabled={isSaving}
                                      onChange={(e) => {
                                        setDraftValue(e.target.value);
                                      }}
                                      onClick={(e) => e.stopPropagation()}
                                      onKeyDown={(e) => {
                                        e.stopPropagation();
                                        if (e.key === 'Enter') {
                                          e.preventDefault();
                                          void commitEditCell();
                                        } else if (e.key === 'Escape') {
                                          e.preventDefault();
                                          cancelEditCell();
                                        }
                                      }}
                                      onBlur={() => {
                                        if (savingCell) return;
                                        void commitEditCell();
                                      }}
                                      className="w-full rounded border border-accent bg-surface-1 px-2 py-0.5 text-xs text-ink-1 focus:outline-hidden focus:ring-1 focus:ring-accent/40"
                                    >
                                      {/* Empty option lets the user
                                          clear the field without
                                          having to retype. The
                                          server treats an empty
                                          string as null on
                                          coerce. */}
                                      <option value="">(none)</option>
                                      {domainOpts.map((o) => (
                                        <option
                                          key={String(o.code)}
                                          value={String(o.code)}
                                        >
                                          {o.label}
                                        </option>
                                      ))}
                                    </select>
                                  );
                                }
                                return (
                                  <input
                                    ref={editInputRef as React.Ref<HTMLInputElement>}
                                    type="text"
                                    value={draftValue}
                                    disabled={isSaving}
                                    onChange={(e) => setDraftValue(e.target.value)}
                                    // Stop propagation so typing
                                    // space etc doesn't toggle the
                                    // row's selection.
                                    onClick={(e) => e.stopPropagation()}
                                    onKeyDown={(e) => {
                                      e.stopPropagation();
                                      if (e.key === 'Enter') {
                                        e.preventDefault();
                                        void commitEditCell();
                                      } else if (e.key === 'Escape') {
                                        e.preventDefault();
                                        cancelEditCell();
                                      }
                                    }}
                                    onBlur={() => {
                                      // Commit on blur unless
                                      // we're already saving
                                      // (avoids the second commit
                                      // when Enter both fires
                                      // commit + blur). The save
                                      // handler is idempotent on a
                                      // no-op anyway.
                                      if (savingCell) return;
                                      void commitEditCell();
                                    }}
                                    className="w-full rounded border border-accent bg-surface-1 px-2 py-0.5 text-xs text-ink-1 focus:outline-hidden focus:ring-1 focus:ring-accent/40"
                                  />
                                );
                              })()
                            : formatCell(v, field, fmt.locale, activeFieldDefs?.get(field))}
                        </td>
                      );
                    })}
                    {showEditorTracking
                      ? EDITOR_TRACKING_COLUMNS.map((col) => (
                          <td
                            key={col.key}
                            className="whitespace-nowrap px-3 py-1 text-muted italic"
                          >
                            {col.format(props[col.key], fmt.locale)}
                          </td>
                        ))
                      : null}
                    {showAttachmentsColumn ? (
                      <td className="whitespace-nowrap px-3 py-1">
                        {(() => {
                          const fid = props['_global_id'];
                          if (typeof fid !== 'string' || !fid) {
                            // No stable id on this row -- can't query
                            // attachments. Show a muted dash so the
                            // column doesn't visually break.
                            return <span className="text-muted">-</span>;
                          }
                          return (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setAttachmentDrawer({ featureId: fid });
                              }}
                              className="inline-flex items-center gap-1 rounded border border-border bg-surface-1 px-2 py-0.5 text-2xs text-ink-1 hover:border-accent/40 hover:bg-surface-2"
                              title={t('mapAttributeTable.viewAttachments')}
                            >
                              <Paperclip className="h-3 w-3 text-muted" />
                              View
                            </button>
                          );
                        })()}
                      </td>
                    ) : null}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Keyed on the LAYER's edit right, not the map's. In the map
          builder the two diverge by design, and a person who may edit
          the layer but not the map was getting editable cells with no
          hint and, worse, no place for a rejected save to show up. */}
      {canEdit || canEditActiveLayer ? (
        onPatchFeature && canEditActiveLayer ? (
          <div className="flex items-center justify-between border-t border-border px-3 py-1.5 text-2xs">
            <span className="text-muted">
              {t('mapAttributeTable.editFooterHint')}
            </span>
            {savingCell ? (
              <span className="text-accent">
                {t('mapAttributeTable.savingCell')}
              </span>
            ) : editError ? (
              <span className="text-danger" role="alert">
                {editError}
              </span>
            ) : null}
          </div>
        ) : (
          <div className="border-t border-border px-3 py-1.5 text-2xs text-muted">
            {t('mapAttributeTable.readOnlyHere')}
          </div>
        )
      ) : null}
      {/* #352 attachment drawer. Shared global state: only one row's
          attachments are visible at a time. Sits at the bottom-right
          of the table so it overlaps the canvas as little as
          possible while staying visible alongside the row that
          opened it. */}
      {attachmentDrawer ? (
        <AttachmentDrawer
          attachments={drawerAttachments}
          onClose={() => setAttachmentDrawer(null)}
        />
      ) : null}
      {headerMenu ? (
        <>
          <div
            className="fixed inset-0 z-50"
            onClick={() => setHeaderMenu(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              setHeaderMenu(null);
            }}
          />
          <div
            role="menu"
            className="fixed z-50 min-w-48 rounded-md border border-border bg-surface-1 py-1 text-xs shadow-raised"
            style={{ left: headerMenu.x, top: headerMenu.y }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setHeaderMenu(null);
            }}
          >
            {calculableFields.includes(headerMenu.field) ? (
              <button
                type="button"
                role="menuitem"
                className="block w-full px-3 py-1.5 text-left text-ink-1 hover:bg-surface-2"
                onClick={() => {
                  setCalcFieldFor(headerMenu.field);
                  setHeaderMenu(null);
                }}
              >
                {t('mapAttributeTable.columnMenuCalculate')}
              </button>
            ) : null}
            {reviewableFields.has(headerMenu.field) ? (
              <button
                type="button"
                role="menuitem"
                className="block w-full px-3 py-1.5 text-left text-ink-1 hover:bg-surface-2"
                onClick={() => {
                  setOutsideFor(headerMenu.field);
                  setHeaderMenu(null);
                }}
              >
                {t('mapAttributeTable.columnMenuOutside')}
              </button>
            ) : null}
            {pickListableFields.has(headerMenu.field) ? (
              <button
                type="button"
                role="menuitem"
                className="block w-full px-3 py-1.5 text-left text-ink-1 hover:bg-surface-2"
                onClick={() => {
                  setPickListFor(headerMenu.field);
                  setHeaderMenu(null);
                }}
              >
                {t('mapAttributeTable.columnMenuPickList')}
              </button>
            ) : null}
          </div>
        </>
      ) : null}
      {outsideFor !== null && serverItemId && serverLayerKey ? (
        <PickListOutsideDialog
          itemId={serverItemId}
          layerKey={serverLayerKey}
          field={outsideFor}
          fieldLabel={headerLabel(outsideFor)}
          onClose={() => setOutsideFor(null)}
          onDone={() => {
            setOutsideFor(null);
            window.location.reload();
          }}
        />
      ) : null}
      {pickListFor !== null && serverItemId && serverLayerKey ? (
        <PickListFromValuesDialog
          itemId={serverItemId}
          layerKey={serverLayerKey}
          field={pickListFor}
          fieldLabel={headerLabel(pickListFor)}
          onClose={() => setPickListFor(null)}
          onDone={() => {
            setPickListFor(null);
            // The table reads the layer's schema once; reload so the list is in effect.
            window.location.reload();
          }}
        />
      ) : null}
      {calcFieldFor !== null && serverItemId && serverLayerKey ? (
        <CalculateFieldModal
          itemId={serverItemId}
          layerKey={serverLayerKey}
          initialFieldName={calcFieldFor || (calculableFields[0] ?? '')}
          availableFields={calculableFields}
          referenceFields={activeFields.filter((f) => !f.startsWith('_'))}
          fieldDefs={
            activeLayer ? fieldsByLayer?.[activeLayer.id] : undefined
          }
          selectedIds={(() => {
            // The selection set carries client + UUID ids depending
            // on the layer; the calculate-field server endpoint only
            // accepts UUID entity ids.  Filter + cap at 1000 (same
            // bound the selection-extent endpoint uses).
            const UUID_RE =
              /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
            return [...activeSelection]
              .filter((v): v is string => typeof v === 'string' && UUID_RE.test(v))
              .slice(0, 1000);
          })()}
          onClose={() => setCalcFieldFor(null)}
          onApplied={() => {
            setCalcFieldFor(null);
            // Force a server-paged refetch so the new values land in
            // the visible rows without the user toggling a filter.
            // Clearing serverPage alone did not do it: the fetch
            // effect does not watch serverPage, so the table sat
            // empty until the map moved.
            setReloadNonce((n) => n + 1);
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * Calculate Field modal (#83).  Right-click on a column header
 * opens this against the chosen column.  The user writes an
 * expression in the same {{field}} grammar as the derived-layer
 * filter/calc-field steps; the server evaluates it per row,
 * returns a 5-row preview on dry-run, and writes one update
 * observation per row on apply.
 *
 * Scoping: "all rows" hits every feature in the sublayer (up to
 * the server cap of 10k); "N selected" passes the current
 * selection's entity ids.  The user picks via the radio toggle.
 *
 * No grouped-undo wire yet (each observation lands as an
 * individual undoable entry); that's the v2 polish on this
 * feature.  Today, if the user makes a mistake, they re-run the
 * calculation with a corrective expression.
 */
/**
 * #108: Export dropdown for the attribute table.  Two formats
 * today (CSV / XLSX) plus a "scope" toggle: by default we export
 * activeFeatures (whatever the table is showing); with a non-empty
 * selection the user gets a second option to export selected
 * rows only.
 *
 * Why "what the table shows" instead of always re-fetching: the
 * table is already filtered / scoped via its own controls (server
 * filter, viewport-only, hide-unselected).  Exporting that exact
 * set means "what you see is what you get", which is the least
 * surprising behavior and avoids a second round-trip for big
 * layers.  Bundle export (parent + related + attachments) is the
 * sibling tracked as #109.
 */
function AttrTableExportMenu({
  features,
  fields,
  layerTitle,
  dataLayerItemId,
  dataLayerLayerKey,
  activeSelection,
  featureKeyAt,
  extentOnly,
  disabled,
}: {
  features: GeoJSON.Feature[];
  fields: FeatureField[] | null;
  layerTitle: string;
  /** True when the table is limited to the current map area, so the
   *  export covers only those rows and the menu has to say so. */
  extentOnly: boolean;
  /** When the active layer is sourced from a v3 data_layer item,
   *  these are populated and the Bundle option becomes available.
   *  External / inline / ArcGIS-REST sources don't support bundles
   *  (no portal-side schema, no attachments, no related tables).
   *  Null in those cases. */
  dataLayerItemId: string | null;
  dataLayerLayerKey: string | null;
  activeSelection: Set<number | string>;
  featureKeyAt: (idx: number) => number | string;
  disabled: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const hasSelection = activeSelection.size > 0;
  const canBundle = !!(dataLayerItemId && dataLayerLayerKey);
  const [bundleOpen, setBundleOpen] = useState(false);
  const [bundleScope, setBundleScope] = useState<'all' | 'selection'>('all');
  const [bundleIncludeRelated, setBundleIncludeRelated] = useState(true);
  const [bundleIncludeAttachments, setBundleIncludeAttachments] = useState(true);
  const [bundleRunning, setBundleRunning] = useState(false);
  const [bundleProgress, setBundleProgress] = useState<string>('');
  const [bundleError, setBundleError] = useState<string | null>(null);

  async function runBundle(): Promise<void> {
    if (!dataLayerItemId || !dataLayerLayerKey) return;
    setBundleError(null);
    setBundleRunning(true);
    setBundleProgress(t('mapAttributeTable.bundleLoadingSchema'));
    try {
      // Fetch the data_layer item on-demand so the bundle helper
      // can enumerate related tables.  AttributeTable doesn't keep
      // the full data_layer schema in props -- its layers prop has
      // MapLayer entries, not the parent item's sublayer list.
      const itemRes = await fetch(
        `/api/portal/items/${encodeURIComponent(dataLayerItemId)}`,
        { cache: 'no-store' },
      );
      if (!itemRes.ok) {
        throw new Error(`Could not load data_layer schema: ${itemRes.status}`);
      }
      const item = (await itemRes.json()) as {
        data?: {
          layers?: Array<{
            id: string;
            label?: string;
            name?: string;
            fields?: Array<{ name: string; label?: string }>;
            parentLayerId?: string;
            parentFkColumn?: string;
          }>;
        };
      };
      const allLayers = (item.data?.layers ?? []).map((l) => ({
        id: l.id,
        label: l.label ?? l.id,
        name: l.name ?? l.id,
        fields: (l.fields ?? []).map((f) => ({
          name: f.name,
          ...(f.label && f.label !== f.name ? { label: f.label } : {}),
        })),
        ...(l.parentLayerId ? { parentLayerId: l.parentLayerId } : {}),
        ...(l.parentFkColumn ? { parentFkColumn: l.parentFkColumn } : {}),
      }));

      // Scope -> featureIdsAllowlist.  For 'all' we pass nothing.
      // For 'selection' we collect the currently-selected feature
      // global ids by walking activeSelection through featureKeyAt.
      let allowlist: Set<string> | undefined;
      if (bundleScope === 'selection') {
        allowlist = new Set<string>();
        for (let i = 0; i < features.length; i += 1) {
          const key = featureKeyAt(i);
          if (activeSelection.has(key)) {
            const f = features[i];
            const id = f?.id;
            if (typeof id === 'string') allowlist.add(id);
            else if (typeof id === 'number') allowlist.add(String(id));
          }
        }
        if (allowlist.size === 0) {
          throw new Error(t('mapAttributeTable.noSelectedFeatures'));
        }
      }

      const filename = (layerTitle || 'layer')
        .trim()
        .replace(/[^\w.\- ]+/g, '_')
        .replace(/\s+/g, '_')
        .slice(0, 60) || 'layer';
      const result = await exportBundle({
        itemId: dataLayerItemId,
        layerKey: dataLayerLayerKey,
        filename,
        layers: allLayers,
        includeRelatedTables: bundleIncludeRelated,
        includeAttachments: bundleIncludeAttachments,
        ...(allowlist ? { featureIdsAllowlist: allowlist } : {}),
        onProgress: (msg) => setBundleProgress(msg),
      });
      setBundleProgress(
        t('mapAttributeTable.bundleDone', {
          layers: `${result.layerCount} layer${result.layerCount === 1 ? '' : 's'}`,
          features: `${result.featureCount} feature${result.featureCount === 1 ? '' : 's'}`,
          attachments: `${result.attachmentCount} attachment${result.attachmentCount === 1 ? '' : 's'}`,
          mb: (result.bytes / 1024 / 1024).toFixed(1),
        }),
      );
      if (result.attachmentFailures > 0) {
        // Keep the dialog open: a ZIP missing photos must not read
        // as a complete export.
        setBundleError(
          t('mapAttributeTable.bundleAttachmentsMissing', {
            count: result.attachmentFailures,
          }),
        );
        setBundleRunning(false);
        return;
      }
      setTimeout(() => {
        setBundleOpen(false);
        setBundleRunning(false);
      }, 1500);
    } catch (err) {
      setBundleError(err instanceof Error ? err.message : String(err));
      setBundleRunning(false);
    }
  }

  function run(format: ClientExportFormat, onlySelection: boolean): void {
    setOpen(false);
    const source = onlySelection
      ? features.filter((_, i) => activeSelection.has(featureKeyAt(i)))
      : features;
    if (source.length === 0) {
      toast.error(
        onlySelection
          ? t('layerExport.nothingSelected')
          : t('layerExport.nothingLoaded'),
      );
      return;
    }
    const filename = (layerTitle || 'layer')
      .trim()
      .replace(/[^\w.\- ]+/g, '_')
      .replace(/\s+/g, '_')
      .slice(0, 60) || 'layer';
    // Build options inline so we only set `fields` when we actually
    // have a schema -- exactOptionalPropertyTypes refuses
    // `fields: undefined` because the type declares it as
    // `fields?: T[]` not `fields?: T[] | undefined`.
    const fieldHints = fields?.map((fld) => ({
      name: fld.name,
      ...(fld.label && fld.label !== fld.name ? { label: fld.label } : {}),
    }));
    exportFeatures(
      source.map((f) => ({
        // GeoJSON.Feature can carry an `id` field at the top level;
        // when it's a number cast to string for the exporter's
        // generic id shape.
        ...(f.id !== undefined ? { id: String(f.id) } : {}),
        // attribute-table server mode parks geometry as null (the
        // server-paged path drops geometry to keep response sizes
        // tractable), so just pass through whatever the feature has.
        geometry: f.geometry,
        properties: (f.properties ?? null) as Record<string, unknown> | null,
      })),
      format,
      {
        filename,
        ...(fieldHints ? { fields: fieldHints } : {}),
        // XLSX gets a WKT geometry column for desktop-GIS round-
        // trip; CSV stays text-only by convention.  In server-paged
        // mode geometry will be empty/null, so the column lands as
        // empty strings -- acceptable for v1.
        includeGeometryWkt: format === 'xlsx',
      },
    )
      // Same silent-download problem as the data-layer browser: an
      // anchor click on a blob URL leaves nothing on screen, so a
      // working export and a dead button look the same.
      .then(() => {
        toast.success(
          t('layerExport.exported', {
            count: source.length,
            format: t(EXPORT_FORMAT_LABEL_KEY[format]),
          }),
        );
      })
      .catch((err: unknown) => {
        toast.error(
          err instanceof Error
            ? err.message
            : t('layerExport.failed', { format: t(EXPORT_FORMAT_LABEL_KEY[format]) }),
        );
      });
  }

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        disabled={disabled}
        className="inline-flex h-7 items-center gap-1 rounded border border-border bg-surface-1 px-2 text-xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50"
        title={
          disabled
            ? t('layerExport.noRows')
            : t('layerExport.exportRows', { count: features.length })
        }
      >
        <Download className="h-3.5 w-3.5" />
        {t('mapAttributeTable.export')}
      </button>
      {open ? (
        <>
          <div
            className="fixed inset-0 z-30"
            aria-hidden
            onClick={() => setOpen(false)}
          />
          <div className="absolute right-0 top-8 z-40 w-56 rounded-md border border-border bg-surface-0 py-1 text-xs shadow-lg">
            <div className="px-3 py-1 text-2xs uppercase tracking-wide text-muted">
              {extentOnly
                ? t('mapAttributeTable.exportExtentRows', { count: features.length })
                : t('mapAttributeTable.exportAllRows', { count: features.length })}
            </div>
            <button
              type="button"
              onClick={() => run('xlsx', false)}
              className="block w-full px-3 py-1.5 text-left hover:bg-surface-2"
            >
              {t('mapAttributeTable.exportExcel')}
            </button>
            <button
              type="button"
              onClick={() => run('csv', false)}
              className="block w-full px-3 py-1.5 text-left hover:bg-surface-2"
            >
              {t('mapAttributeTable.exportCsv')}
            </button>
            {hasSelection ? (
              <>
                <div className="my-1 border-t border-border" />
                <div className="px-3 py-1 text-2xs uppercase tracking-wide text-muted">
                  {t('mapAttributeTable.exportSelectedRows', {
                    count: activeSelection.size,
                  })}
                </div>
                <button
                  type="button"
                  onClick={() => run('xlsx', true)}
                  className="block w-full px-3 py-1.5 text-left hover:bg-surface-2"
                >
                  {t('mapAttributeTable.exportExcel')}
                </button>
                <button
                  type="button"
                  onClick={() => run('csv', true)}
                  className="block w-full px-3 py-1.5 text-left hover:bg-surface-2"
                >
                  {t('mapAttributeTable.exportCsv')}
                </button>
              </>
            ) : null}
            {canBundle ? (
              <>
                <div className="my-1 border-t border-border" />
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    setBundleScope(hasSelection ? 'selection' : 'all');
                    setBundleOpen(true);
                  }}
                  className="block w-full px-3 py-1.5 text-left hover:bg-surface-2"
                >
                  {t('mapAttributeTable.exportBundle')}
                </button>
              </>
            ) : null}
          </div>
        </>
      ) : null}
      {canBundle ? (
        <Dialog
          open={bundleOpen}
          onOpenChange={(next) => {
            if (!next && !bundleRunning) setBundleOpen(false);
          }}
        >
          <DialogContent
            size="md"
            className="overflow-hidden bg-surface-0 p-0 shadow-2xl"
          >
            <header className="border-b border-border px-4 py-3 pr-12">
              <DialogTitle className="text-sm font-semibold text-ink-0">
                {t('mapAttributeTable.bundleTitle')}
              </DialogTitle>
              <DialogDescription className="mt-1 text-xs text-muted">
                {t('mapAttributeTable.bundleDescription', { layer: layerTitle })}
              </DialogDescription>
            </header>
            <div className="space-y-3 px-4 py-3 text-xs">
              <div>
                <label className="block text-2xs font-medium uppercase tracking-wide text-muted">
                  {t('mapAttributeTable.bundleScope')}
                </label>
                <div className="mt-1 inline-flex rounded-md border border-border bg-surface-2 p-0.5">
                  <button
                    type="button"
                    disabled={bundleRunning}
                    onClick={() => setBundleScope('all')}
                    className={`px-3 py-1 text-2xs ${
                      bundleScope === 'all'
                        ? 'rounded bg-surface-1 text-ink-0 shadow-xs'
                        : 'text-muted'
                    }`}
                  >
                    {t('mapAttributeTable.bundleScopeAll', {
                      count: features.length,
                    })}
                  </button>
                  <button
                    type="button"
                    disabled={bundleRunning || !hasSelection}
                    onClick={() => setBundleScope('selection')}
                    title={
                      hasSelection
                        ? t('mapAttributeTable.bundleScopeSelectedTitle', {
                            count: activeSelection.size,
                          })
                        : t('mapAttributeTable.bundleScopeNeedSelection')
                    }
                    className={`px-3 py-1 text-2xs ${
                      bundleScope === 'selection'
                        ? 'rounded bg-surface-1 text-ink-0 shadow-xs'
                        : 'text-muted'
                    } disabled:opacity-50`}
                  >
                    {t('mapAttributeTable.bundleScopeSelected', {
                      count: activeSelection.size,
                    })}
                  </button>
                </div>
              </div>
              <label className="flex items-start gap-2 text-ink-1">
                <input
                  type="checkbox"
                  disabled={bundleRunning}
                  checked={bundleIncludeRelated}
                  onChange={(e) =>
                    setBundleIncludeRelated(e.target.checked)
                  }
                  className="mt-0.5"
                />
                <span>{t('mapAttributeTable.bundleIncludeRelated')}</span>
              </label>
              <label className="flex items-start gap-2 text-ink-1">
                <input
                  type="checkbox"
                  disabled={bundleRunning}
                  checked={bundleIncludeAttachments}
                  onChange={(e) =>
                    setBundleIncludeAttachments(e.target.checked)
                  }
                  className="mt-0.5"
                />
                <span>{t('mapAttributeTable.bundleIncludeAttachments')}</span>
              </label>
            </div>
            {bundleProgress || bundleError ? (
              <div
                className={`mx-4 mb-3 rounded-md border px-3 py-2 text-2xs ${
                  bundleError
                    ? 'border-danger/40 bg-danger/10 text-danger'
                    : 'border-border bg-surface-2 text-ink-1'
                }`}
              >
                {bundleError ?? bundleProgress}
              </div>
            ) : null}
            <DialogFooter>
              <button
                type="button"
                disabled={bundleRunning}
                onClick={() => setBundleOpen(false)}
                className="inline-flex h-8 items-center rounded-md border border-border bg-surface-1 px-3 text-xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50"
              >
                {t('mapAttributeTable.closeAria')}
              </button>
              <button
                type="button"
                disabled={bundleRunning}
                onClick={() => void runBundle()}
                className="inline-flex h-8 items-center gap-1 rounded-md bg-accent px-3 text-xs font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
              >
                {bundleRunning ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Download className="h-3 w-3" />
                )}
                {bundleRunning
                  ? t('mapAttributeTable.bundleBuilding')
                  : t('mapAttributeTable.bundleExport')}
              </button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}

function CalculateFieldModal({
  itemId,
  layerKey,
  initialFieldName,
  availableFields,
  referenceFields,
  fieldDefs,
  selectedIds,
  onClose,
  onApplied,
}: {
  itemId: string;
  layerKey: string;
  /**
   * Target column to preselect. The column-header entry point knows
   * which one; the toolbar button does not and passes the first
   * available field, which the picker below can change.
   */
  initialFieldName: string;
  /** Columns the calculation may WRITE to. Already filtered by the caller. */
  availableFields: string[];
  /**
   * Columns an expression may READ. A superset of `availableFields`:
   * a formula can reference a date column or one outside the write
   * allowlist without being allowed to overwrite it.
   */
  referenceFields: string[];
  /**
   * Declared schema for the layer, when the caller has it. Used to
   * fix the output type to what the target column actually is: the
   * server validates the computed value against the column, so
   * letting someone pick String for a number column would produce a
   * run where every row is reported as an error.
   */
  fieldDefs?: FeatureField[] | undefined;
  /** Filtered (UUID-only, capped at 1000) selection from the table.
   *  Length == 0 disables the "Selected rows" scope option. */
  selectedIds: string[];
  onClose: () => void;
  onApplied: () => void;
}) {
  const t = useT();
  const selectionCount = selectedIds.length;
  const [fieldName, setFieldName] = useState(initialFieldName);
  // Write into a field the layer has, or create the destination here.
  const [destination, setDestination] = useState<'existing' | 'new'>(
    availableFields.length > 0 ? 'existing' : 'new',
  );
  const [newName, setNewName] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const creating = destination === 'new';
  const targetName = creating ? newName : fieldName;
  const [expression, setExpression] = useState('');
  const declaredType = creating ? null : (() => {
    const t = fieldDefs?.find((f) => f.name === fieldName)?.type;
    return t === 'number' || t === 'string' || t === 'boolean' ? t : null;
  })();
  const [pickedType, setPickedType] = useState<'number' | 'string' | 'boolean'>(
    'number',
  );
  const outputType = declaredType ?? pickedType;
  const [scope, setScope] = useState<'all' | 'selection'>(
    selectionCount > 0 ? 'selection' : 'all',
  );
  const [preview, setPreview] = useState<{
    totalRows: number;
    sample: Array<{ id: string; oldValue: unknown; newValue: unknown; reason?: string }>;
    errors: number;
  } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);


  async function callServer(dryRun: boolean) {
    setError(null);
    setSubmitting(true);
    try {
      const res = await fetch(
        `/api/portal/items/${itemId}/layers/${layerKey}/features/calculate-field`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            expression,
            outputName: targetName,
            outputType,
            ...(creating
              ? {
                  createField: true,
                  ...(newLabel.trim() ? { fieldLabel: newLabel.trim() } : {}),
                }
              : {}),
            scope,
            ...(scope === 'selection' && selectionCount > 0
              ? { selectedIds }
              : {}),
            dryRun,
          }),
        },
      );
      if (!res.ok) {
        setError(await parseApiError(res, t('mapAttributeTable.calculationFailed')));
        return;
      }
      const data = (await res.json()) as {
        totalRows: number;
        appliedRows: number;
        sample: Array<{ id: string; oldValue: unknown; newValue: unknown; reason?: string }>;
        errors: number;
      };
      if (dryRun) {
        setPreview({
          totalRows: data.totalRows,
          sample: data.sample,
          errors: data.errors,
        });
      } else {
        onApplied();
        // A new field changes the layer's schema, which the open table
        // reads once; reload so the column shows up.
        if (creating) window.location.reload();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('mapAttributeTable.requestFailed'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !submitting) onClose();
      }}
    >
      <DialogContent
        size="lg"
        className="overflow-hidden p-0 shadow-raised"
      >
        <header className="border-b border-border bg-surface-2 px-4 py-3 pr-12">
          <DialogTitle className="text-sm font-medium text-ink-0">
            {t('mapAttributeTable.calculateModalTitle')}
          </DialogTitle>
          <DialogDescription className="space-y-2 text-xs text-muted">
            <span className="flex items-center gap-3">
              {availableFields.length > 0 ? (
                <label className="inline-flex items-center gap-1">
                  <input
                    type="radio"
                    name="calc-dest"
                    checked={!creating}
                    onChange={() => {
                      setDestination('existing');
                      setPreview(null);
                    }}
                  />
                  {t('mapAttributeTable.calculateDestExisting')}
                </label>
              ) : null}
              <label className="inline-flex items-center gap-1">
                <input
                  type="radio"
                  name="calc-dest"
                  checked={creating}
                  onChange={() => {
                    setDestination('new');
                    setPreview(null);
                  }}
                />
                {t('mapAttributeTable.calculateDestNew')}
              </label>
            </span>
            {creating ? (
              <span className="grid gap-2">
                <span className="flex items-center gap-2">
                  <span className="w-32 shrink-0">{t('mapAttributeTable.calculateNewName')}</span>
                  <input
                    value={newName}
                    onChange={(e) => {
                      setNewName(e.target.value.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 63));
                      setPreview(null);
                    }}
                    placeholder="pop_density"
                    className="h-7 flex-1 rounded border border-border bg-surface-1 px-2 font-mono text-2xs text-ink-1 focus:border-accent focus:outline-hidden"
                  />
                </span>
                <span className="flex items-center gap-2">
                  <span className="w-32 shrink-0">{t('mapAttributeTable.calculateNewLabel')}</span>
                  <input
                    value={newLabel}
                    onChange={(e) => setNewLabel(e.target.value)}
                    className="h-7 flex-1 rounded border border-border bg-surface-1 px-2 text-2xs text-ink-1 focus:border-accent focus:outline-hidden"
                  />
                </span>
                <span className="text-2xs">{t('mapAttributeTable.calculateNewNameHint')}</span>
                <span className="text-2xs">{t('mapAttributeTable.calculateNewNote')}</span>
              </span>
            ) : (
              <span className="flex items-center gap-1">
                {t('mapAttributeTable.calculateUpdatesPrefix')}
                <select
                  value={fieldName}
                  onChange={(e) => {
                    setFieldName(e.target.value);
                    setPreview(null);
                  }}
                  className="h-6 rounded border border-border bg-surface-1 px-1 font-mono text-2xs text-ink-1 focus:border-accent focus:outline-hidden"
                >
                  {availableFields.map((f) => (
                    <option key={f} value={f}>
                      {f}
                    </option>
                  ))}
                </select>
                {t('mapAttributeTable.calculateUpdatesSuffix')}
              </span>
            )}
          </DialogDescription>
        </header>

        <div className="space-y-4 p-4">
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-2xs uppercase tracking-wide text-muted">
                {t('mapAttributeTable.expression')}
              </span>
              {declaredType ? (
                <span
                  className="text-2xs text-muted"
                  title={t('mapAttributeTable.resultTypeTitle')}
                >
                  {t('mapAttributeTable.resultLabel')}{' '}
                  <span className="font-medium text-ink-1">
                    {declaredType === 'number'
                      ? t('mapAttributeTable.typeNumber')
                      : declaredType === 'boolean'
                        ? t('mapAttributeTable.typeYesNo')
                        : t('mapAttributeTable.typeText')}
                  </span>
                </span>
              ) : (
                <select
                  value={pickedType}
                  onChange={(e) =>
                    setPickedType(
                      e.target.value as 'number' | 'string' | 'boolean',
                    )
                  }
                  className="h-7 rounded border border-border bg-surface-1 px-2 text-2xs focus:border-accent focus:outline-hidden"
                >
                  <option value="number">
                    {t('mapAttributeTable.typeNumber')}
                  </option>
                  <option value="string">
                    {t('mapAttributeTable.typeString')}
                  </option>
                  <option value="boolean">
                    {t('mapAttributeTable.typeBoolean')}
                  </option>
                </select>
              )}
            </div>
            <ExpressionBuilder
              value={expression}
              onChange={(v) => {
                setExpression(v);
                setPreview(null);
              }}
              hint={t('mapAttributeTable.expressionHelp')}
              fields={referenceFields.map((name) => {
                const def = fieldDefs?.find((f) => f.name === name);
                return def
                  ? { name, type: fieldRefTypeFor(def.type), label: def.label }
                  : { name, type: 'unknown' as const };
              })}
              layer={{ itemId, layerId: layerKey }}
              expect={outputType === 'string' ? 'any' : outputType}
              placeholder={
                outputType === 'number'
                  ? 'round({{acres}} * 0.4047, 2)'
                  : outputType === 'string'
                    ? "{{first_name}} + ' ' + {{last_name}}"
                    : '{{population}} > 1000'
              }
            />
          </div>

          <div className="space-y-1">
            <p className="text-2xs uppercase tracking-wide text-muted">
              {t('mapAttributeTable.applyTo')}
            </p>
            <div className="flex flex-col gap-1">
              <label className="inline-flex items-center gap-2 text-xs">
                <input
                  type="radio"
                  name="calc-scope"
                  value="all"
                  checked={scope === 'all'}
                  onChange={() => setScope('all')}
                />
                <span>{t('mapAttributeTable.allRowsInSublayer')}</span>
              </label>
              <label
                className={`inline-flex items-center gap-2 text-xs ${
                  selectionCount === 0 ? 'opacity-50' : ''
                }`}
              >
                <input
                  type="radio"
                  name="calc-scope"
                  value="selection"
                  checked={scope === 'selection'}
                  onChange={() => setScope('selection')}
                  disabled={selectionCount === 0}
                />
                <span>
                  {t('mapAttributeTable.selectedRowsFeatures', {
                    count: selectionCount,
                  })}
                </span>
              </label>
            </div>
          </div>

          {preview ? (
            <div className="rounded-md border border-border bg-surface-2 p-3 text-xs">
              <p className="mb-2 font-medium text-ink-0">
                {t('mapAttributeTable.previewSummary', {
                  count: preview.totalRows,
                  errors:
                    preview.errors > 0
                      ? t('mapAttributeTable.previewErrors', {
                          count: preview.errors,
                        })
                      : '',
                })}
              </p>
              <table className="w-full">
                <thead>
                  <tr className="text-left text-2xs uppercase tracking-wide text-muted">
                    <th className="pb-1 pr-3">
                      {t('mapAttributeTable.previewColRow')}
                    </th>
                    <th className="pb-1 pr-3">
                      {t('mapAttributeTable.previewColOld')}
                    </th>
                    <th className="pb-1">
                      {t('mapAttributeTable.previewColNew')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {preview.sample.map((row) => (
                    <tr key={row.id} className="font-mono text-2xs">
                      <td className="pr-3 text-muted">
                        {row.id.slice(0, 8)}
                      </td>
                      <td className="pr-3 text-muted">
                        {formatCellValue(row.oldValue)}
                      </td>
                      <td className="text-ink-0">
                        {row.reason ? (
                          <span className="text-danger" title={row.reason}>
                            {row.reason}
                          </span>
                        ) : (
                          formatCellValue(row.newValue)
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}

          {error ? (
            <p className="rounded border border-danger/30 bg-danger/5 px-3 py-2 text-xs text-danger">
              {error}
            </p>
          ) : null}
        </div>

        <DialogFooter className="bg-surface-2">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="inline-flex h-8 items-center rounded-md border border-border bg-surface-1 px-3 text-xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50"
          >
            {t('mapAttributeTable.cancel')}
          </button>
          <button
            type="button"
            onClick={() => callServer(true)}
            disabled={submitting || expression.trim().length === 0 || (creating && newName.length === 0)}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-surface-1 px-3 text-xs font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50"
          >
            {submitting ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : null}
            {t('mapAttributeTable.preview')}
          </button>
          <button
            type="button"
            onClick={() => callServer(false)}
            disabled={submitting || expression.trim().length === 0 || preview === null || (creating && newName.length === 0)}
            title={
              preview === null
                ? t('mapAttributeTable.previewFirstTitle')
                : t('mapAttributeTable.applyValuesTitle')
            }
            className="inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-medium text-accent-foreground hover:bg-accent/90 disabled:opacity-50"
          >
            {submitting ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : null}
            {t('mapAttributeTable.apply')}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function formatCellValue(v: unknown, locale?: SupportedLocale): string {
  if (v === null || v === undefined) return '∅';
  if (typeof v === 'object') return mapAnswerText(v, undefined, locale) ?? JSON.stringify(v);
  return String(v);
}

interface AttributeAttachmentRow {
  id: string;
  fileName: string;
  mime: string;
  sizeBytes: number;
  storageUrl: string | null;
  createdAt: string;
  createdBy: string;
}

/**
 * AGO-style attachments drawer (#352). Renders thumbnails for image
 * MIME types and labeled file rows for everything else, mirroring
 * the FormView attachments section so the visual shape is
 * consistent across surfaces. Anchored bottom-right so it overlaps
 * the table least; clicking outside or pressing Escape closes it.
 */
function AttachmentDrawer({
  attachments,
  onClose,
}: {
  attachments: AttributeAttachmentRow[] | null;
  onClose: () => void;
}) {
  const t = useT();
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div
      role="dialog"
      aria-label={t('mapAttributeTable.attachments')}
      className="absolute bottom-3 right-3 z-30 flex max-h-80 w-80 flex-col overflow-hidden rounded-lg border border-border bg-surface-1 shadow-overlay max-md:left-3 max-md:right-3 max-md:w-auto"
    >
      <header className="flex shrink-0 items-center gap-1.5 border-b border-border bg-surface-2/40 px-3 py-1.5">
        <Paperclip className="h-3.5 w-3.5 text-muted" />
        <span className="text-xs font-semibold text-ink-0">
          {t('mapAttributeTable.attachments')}
        </span>
        {attachments && attachments.length > 0 ? (
          <span className="rounded-full bg-violet-100 dark:bg-violet-950 px-1.5 py-0.5 text-2xs font-normal text-violet-800 dark:text-violet-300">
            {attachments.length}
          </span>
        ) : null}
        <button
          type="button"
          onClick={onClose}
          className="ml-auto inline-flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-surface-1 hover:text-ink-0"
          aria-label={t('mapAttributeTable.closeAria')}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-auto p-2">
        {attachments === null ? (
          <p className="inline-flex items-center gap-1 px-1 py-2 text-xs italic text-muted">
            <Loader2 className="h-3 w-3 animate-spin" />{' '}
            {t('mapAttributeTable.attachmentsLoading')}
          </p>
        ) : attachments.length === 0 ? (
          <p className="px-1 py-2 text-xs italic text-muted">
            {t('mapAttributeTable.attachmentsEmpty')}
          </p>
        ) : (
          <div className="grid grid-cols-2 gap-2">
            {attachments.map((a) => (
              <AttachmentDrawerTile key={a.id} attachment={a} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function AttachmentDrawerTile({
  attachment,
}: {
  attachment: AttributeAttachmentRow;
}) {
  const isImage = attachment.mime.startsWith('image/');
  const url = attachment.storageUrl ?? null;
  if (isImage && url) {
    return (
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        title={attachment.fileName}
        className="group block overflow-hidden rounded-md border border-border bg-surface-2 hover:border-accent/40"
      >
        <img
          src={url}
          alt={attachment.fileName}
          className="h-24 w-full object-cover"
          loading="lazy"
        />
        <div className="truncate px-1.5 py-1 text-2xs text-muted group-hover:text-ink-1">
          {attachment.fileName}
        </div>
      </a>
    );
  }
  return (
    <a
      href={url ?? '#'}
      target="_blank"
      rel="noreferrer"
      title={attachment.fileName}
      className="flex flex-col gap-1 rounded-md border border-border bg-surface-2 p-2 hover:border-accent/40"
    >
      <div className="flex h-10 items-center justify-center rounded bg-surface-1">
        {isImage ? (
          <ImageIcon className="h-5 w-5 text-muted" />
        ) : (
          <FileIcon className="h-5 w-5 text-muted" />
        )}
      </div>
      <div className="truncate text-2xs text-ink-1" title={attachment.fileName}>
        {attachment.fileName}
      </div>
      <div className="text-2xs text-muted">
        {Math.max(1, Math.round(attachment.sizeBytes / 1024))} KB
      </div>
    </a>
  );
}

/**
 * Coerce the user's draft string to the type the column DECLARES,
 * falling back to the type the cell happened to hold when the layer
 * has no schema.
 *
 * The declared type has to win. Reading the type off the current
 * value means an empty cell in a number column is `null`, matches
 * none of the branches, and the typed digits persist as text: the
 * column then holds numbers on most rows and a string on the one
 * that was blank, and every numeric filter quietly skips it. The
 * server validator coerces this correctly too, but the optimistic
 * value the table paints should agree with what gets stored.
 *
 * An empty draft clears to null on any non-text column; on a text
 * column the empty string is preserved, since a user might genuinely
 * want '' there.
 */
function coerceDraft(
  draft: string,
  original: unknown,
  field?: FeatureField | undefined,
): unknown {
  const trimmed = draft.trim();
  if (field) {
    if (trimmed === '' && field.type !== 'string') return null;
    switch (field.type) {
      case 'number': {
        const n = Number(trimmed);
        return Number.isFinite(n) ? n : draft;
      }
      case 'boolean': {
        const lower = trimmed.toLowerCase();
        if (lower === 'true' || lower === '1' || lower === 'yes' || lower === 'on')
          return true;
        if (lower === 'false' || lower === '0' || lower === 'no' || lower === 'off')
          return false;
        return draft;
      }
      case 'string':
      case 'date':
        return draft;
      default:
        break;
    }
  }
  if (typeof original === 'number') {
    if (trimmed === '') return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : draft;
  }
  if (typeof original === 'boolean') {
    if (trimmed === '') return null;
    const lower = trimmed.toLowerCase();
    if (lower === 'true' || lower === '1' || lower === 'yes' || lower === 'on')
      return true;
    if (
      lower === 'false' ||
      lower === '0' ||
      lower === 'no' ||
      lower === 'off'
    )
      return false;
    return draft;
  }
  if (typeof original === 'object' && original !== null) {
    if (trimmed === '') return null;
    try {
      return JSON.parse(draft);
    } catch {
      return draft;
    }
  }
  // Fallback (string, null, undefined): if the original was
  // non-string and the draft is empty, clear with null; otherwise
  // pass through as a plain string.
  if (trimmed === '' && original !== null && typeof original !== 'string') {
    return null;
  }
  return draft;
}

/** Cheap structural-equality check for the no-op-edit guard. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a !== typeof b) return false;
  if (typeof a === 'object') {
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch {
      return false;
    }
  }
  return false;
}

function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

function formatCell(
  v: unknown,
  fieldName?: string,
  locale?: string,
  def?: Pick<FeatureField, 'type' | 'display'>,
): string {
  if (v === null || v === undefined) return '';
  const num = formatFieldNumber(v, def, locale);
  if (num !== null) return num;
  // multi_select values land here as arrays of codes. Render as a
  // human-friendly comma-separated list rather than the raw
  // JSON.stringify "[\"a\",\"b\"]" the object branch below would
  // produce. The full chip-strip with resolved labels is a polish
  // that lives in the cell renderer; this keeps the row readable
  // while the editor handles real codes-to-labels.
  if (Array.isArray(v)) {
    return v
      .filter((x) => x !== null && x !== undefined)
      .map((x) => String(x))
      .join(', ');
  }
  if (typeof v === 'object') return mapAnswerText(v, undefined, locale as SupportedLocale | undefined) ?? JSON.stringify(v);
  const timed = formatTimedValue(v, locale);
  if (timed !== null) return timed;
  // #355: route user-id-shaped fields through the cached name
  // resolver. Any field whose name matches the known
  // user-tracking columns (#39 / #329) and whose value is a
  // UUID-looking string gets a display name where possible. Falls
  // back to the truncated UUID prefix that getCachedUserName
  // returns until the prefetch flight lands -- the table picks
  // up the resolved name on the next render after that.
  if (
    typeof v === 'string' &&
    fieldName &&
    USER_ID_FIELDS.has(fieldName) &&
    UUID_RE.test(v)
  ) {
    return getCachedUserName(v);
  }
  return String(v);
}

const USER_ID_FIELDS = new Set([
  '_created_by',
  '_edited_by',
  '_submitted_by',
  'submitted_by',
  'created_by',
  'edited_by',
]);

/**
 * Most entity ids the table puts in one GET query string. A UUID plus
 * its comma is 37 characters, and Node refuses a request head over
 * 16 KB (431), cookies included. 1,000 ids came to about 37 KB, so a
 * large "Show selected" or zoom to selection failed outright. 300 ids
 * is about 11 KB, which leaves room for the session cookie.
 */
const MAX_IDS_IN_QUERY = 300;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Underscore-prefixed system fields that the default
 * attribute-table view filters out. The four editor-tracking
 * fields (_created_at, _created_by, _edited_at, _edited_by) are
 * surfaced in the formatted "Edit history" toggle when the user
 * wants them. _global_id is a UUID we use internally for PATCH /
 * DELETE keying and has no user-facing meaning, so it's hidden
 * unconditionally; the popup and (later) the field-app surface
 * the same row through more meaningful identifiers.
 */
const HIDDEN_SYSTEM_FIELDS = new Set([
  '_created_at',
  '_created_by',
  '_edited_at',
  '_edited_by',
  '_global_id',
  // The head observation id a client echoes back as baseObservationId
  // on PATCH / DELETE. Same story as _global_id: meaningless to read.
  '_observation_id',
]);

/**
 * Optional columns rendered when the user toggles "Edit history".
 * Sourced from underscore-prefixed properties the API surfaces on
 * every PostGIS-backed feature (#39). When the layer is not backed
 * by PostGIS (raw GeoJSON, ArcGIS service), these cells render
 * empty: harmless, not an error.
 */
const EDITOR_TRACKING_COLUMNS: Array<{
  key: string;
  labelKey:
    | 'mapAttributeTable.createdBy'
    | 'mapAttributeTable.createdAt'
    | 'mapAttributeTable.editedBy'
    | 'mapAttributeTable.editedAt';
  tooltipKey:
    | 'mapAttributeTable.createdByTooltip'
    | 'mapAttributeTable.createdAtTooltip'
    | 'mapAttributeTable.editedByTooltip'
    | 'mapAttributeTable.editedAtTooltip';
  format: (v: unknown, locale?: SupportedLocale) => string;
}> = [
  {
    key: '_created_by',
    labelKey: 'mapAttributeTable.createdBy',
    tooltipKey: 'mapAttributeTable.createdByTooltip',
    // Resolved via the module-level user-name cache populated by
    // the metadata probe; falls back to a truncated uuid when the
    // resolver hasn't filled the cache yet (rare; the probe runs
    // at layer load).
    format: (v) => (typeof v === 'string' && v ? getCachedUserName(v) : ''),
  },
  {
    key: '_created_at',
    labelKey: 'mapAttributeTable.createdAt',
    tooltipKey: 'mapAttributeTable.createdAtTooltip',
    format: formatTimestamp,
  },
  {
    key: '_edited_by',
    labelKey: 'mapAttributeTable.editedBy',
    tooltipKey: 'mapAttributeTable.editedByTooltip',
    format: (v) => (typeof v === 'string' && v ? getCachedUserName(v) : ''),
  },
  {
    key: '_edited_at',
    labelKey: 'mapAttributeTable.editedAt',
    tooltipKey: 'mapAttributeTable.editedAtTooltip',
    format: formatTimestamp,
  },
];

function formatTimestamp(
  v: unknown,
  locale: SupportedLocale = DEFAULT_LOCALE,
): string {
  if (v === null || v === undefined) return '';
  if (typeof v !== 'string') return String(v);
  try {
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return v;
    return formatDateTime(d, locale);
  } catch {
    return v;
  }
}

/** Bounding box across the selected features, or null when none
 *  has a valid geometry. */
function bboxOfFeatures(
  features: GeoJSON.Feature[],
): [number, number, number, number] | null {
  return featuresBbox(features);
}

