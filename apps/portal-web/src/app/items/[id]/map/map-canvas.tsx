// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { layerRendererOrDefault, layerStyleOrDefault } from '@/lib/map-layer-paint';
import { applyPopupCodeLabels, loadPopupCodeLabels, popupHasInfo, popupNumberText, type PopupCodeLabels } from './popup-code-labels';
import { formatTimedValue } from '@/lib/local-datetime';
import { FeaturePanel, type FeaturePanelTarget } from './feature-panel';
import 'maplibre-gl/dist/maplibre-gl.css';
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import * as maplibregl from 'maplibre-gl';
import type {
  MapData,
  MapLayer,
  MapLayerExpression,
  MapLayerVia,
} from '@gratis-gis/shared-types';
import {
  combineFilter,
  timeBinsColorExpression,
} from '@/lib/map-layer-expressions';
import {
  buildPanelModel,
  ZOOM_MAX,
  ZOOM_MIN,
  dashArrayFor,
  effectiveLayerScale,
  encodeTileExpressions,
  EXPRESSION_FIELD_PREFIX,
  formatFieldNumber,
  sanitizeAttributionHtml,
  sanitizePopupHtml,
  scaledStyleExpression,
  TILE_INCLUDE_PARAM,
  TILE_LABEL_POINT_PROP,
  TILE_LABELS_LAYER,
  tileFieldRefs,
} from '@gratis-gis/shared-types';
import {
  customBasemapToStyle,
  ensureRasterProtocols,
  type CustomBasemap,
} from '@/lib/custom-basemap';
import {
  type DrawingSetForRender,
  raiseDrawingsLayers,
  syncDrawings,
} from '@/lib/drawings-overlay';
import { ensureMapLibreWorker } from '@/lib/maplibre-runtime';
import { retryRateLimitedTiles } from '@/lib/tile-retry';
import { t } from '@/lib/i18n';
import { peekCachedUserName } from '@/lib/user-name-cache';
import { loadPopupRelated, type PopupRelatedGroup } from '@/lib/popup-related';
import { formatDateTime, formatNumber } from '@/lib/i18n/format';
import { useLocale } from '@/lib/i18n/locale-context';
import { DEFAULT_LOCALE, type SupportedLocale } from '@/lib/i18n/locales';

// Register pmtiles:// and cog:// so raster tile layers and DEM-draped
// terrain can resolve their scheme. addProtocol writes a MODULE-GLOBAL
// registry inside maplibre-gl, which means it is shared state that any
// other surface in the SPA session can also write to or CLEAR.
//
// That sharing is what actually caused #209, after several wrong
// guesses at the bundler: the tile-layer item page registered the same
// two schemes on mount and called removeProtocol on unmount, so the
// moment you opened a hillshade item and then clicked "Add to map",
// the item page tore the schemes out from under the map on its way
// out. Every registration path then skipped re-adding them because
// each one guarded on its own "already registered" boolean, and those
// booleans still said true while the registry was empty. The item
// PREVIEW kept working (it registers on its own mount) which is why
// the bug always looked like "preview fine, map broken".
//
// So: never trust a cached flag for state we do not exclusively own.
// Re-assert on every call instead.
//
// The Protocol INSTANCE, though, must be the one shared instance in
// custom-basemap. This file used to hold its own, which meant two
// competing header caches for the same scheme and, worse, an instance
// that had never seen the offline field basemap's local archive: this
// function fires on every overlay sync, so a field map with a tile
// overlay swapped the archive-aware instance out moments after the
// offline style loaded, and the basemap went blank exactly when the
// device was offline. One instance, archives added to it, re-asserted
// freely by anyone (2026-08-24 review).
function registerMapProtocols(): void {
  ensureRasterProtocols();
}
registerMapProtocols();

/**
 * Absolute fallback MapLibre style. Used only when the map references a
 * basemap item that no longer exists in the org's library (e.g. the
 * author deleted it) AND the caller did not pass any basemaps. Built-in
 * basemaps are normally seeded per org and flow through the `basemaps`
 * prop; this inline OSM raster keeps the editor from crashing in the
 * edge case where the library is empty or unreachable.
 */
const FALLBACK_STYLE: maplibregl.StyleSpecification = {
  version: 8,
  sources: {
    raster: {
      type: 'raster',
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      attribution: '(c) OpenStreetMap contributors',
    },
  },
  layers: [{ id: 'raster-layer', type: 'raster', source: 'raster' }],
};
import {
  MAP_ICONS,
  iconImageId,
  iconSdfImageId,
  renderIconSvg,
  renderIconSvgForSdf,
} from './map-icons';
import { transformMapRequest, transformStyleForPage } from '@/lib/map-request-transform';
import { svgToSdf } from './sdf';
import {
  drawRoundedSquareBackground,
  drawMarkerComposite,
  rasterizeBitmapIcon,
  rasterizeSvgIcon,
} from './icon-raster';
import {
  ICON_IMAGE_PIXEL_RATIO,
  backgroundImageId,
  markerImageId,
  type PointBackgroundLayout,
  isRasterIconRef,
  pointBackgroundLayout,
} from '@/lib/map-point-symbol';
import {
  dataLayerKeepKey,
  dataLayerSourceZoom,
  dataLayerVectorSource,
  ensureSourceZooms,
} from '@/lib/tile-zoom';
import {
  syncPointCloudOverlay,
  teardownPointCloudOverlay,
} from './point-cloud-overlay';
import { fetchLayerBBox } from '@/lib/arcgis-rest';
import type { SelectToolMode } from './select-tool';
import {
  AreaScaleControl,
  scaleUnitForAreaUnit,
} from './area-scale-control';
import { isUnsafeApiUrl, isUuid } from '@/lib/api-path-guard';
import { v3SublayerOf } from '@/lib/layer-extent-url';
import { normalizeClassBreaks, uniqueCategories } from '@/lib/renderer-classes';

/**
 * An id from saved map JSON, safe to put in an API path. Anything that
 * is not a UUID becomes the nil UUID, which the API answers with 404,
 * so a crafted id cannot steer the viewer's request to another route.
 */
const NIL_UUID = '00000000-0000-0000-0000-000000000000';
function pathId(id: unknown): string {
  return isUuid(id) ? id : NIL_UUID;
}

/**
 * MapLibre 6 types the style setters per property key
 * (`setLayoutProperty<K>(id, name: K, value: AllLayoutProperties[K])`)
 * where 5.x took a plain string and `any`. Naming the setters' own
 * parameter types, rather than restating the key unions, keeps the
 * layer diff below tied to whatever MapLibre's style spec currently
 * says: a property the spec renames then lands here as a type error
 * instead of a setter call the map silently ignores at runtime.
 */
type LayoutKey = Parameters<maplibregl.Map['setLayoutProperty']>[1];
type LayoutValue = Parameters<maplibregl.Map['setLayoutProperty']>[2];
type PaintKey = Parameters<maplibregl.Map['setPaintProperty']>[1];
type PaintValue = Parameters<maplibregl.Map['setPaintProperty']>[2];

/**
 * `Object.keys` is typed `string[]` because a runtime object may carry
 * keys its declared type does not. Every object read through here comes
 * from a MapLibre `LayerSpecification`, whose layout and paint keys are
 * style-spec property names by construction, so recovering them at that
 * type is sound. Stated once here instead of at each setter call.
 */
function styleKeys<T extends object>(o: T | undefined): (keyof T)[] {
  return Object.keys(o ?? {}) as (keyof T)[];
}

interface Props {
  /** Controlled camera + basemap + layer list. */
  map: MapData;
  /**
   * Basemap items from the org's library (type=basemap in the item
   * model). The map references one of these by UUID through
   * `map.basemap`; if the referenced item is missing we fall back to
   * an inline OSM raster style so the canvas never fails to render.
   */
  basemaps?: CustomBasemap[];
  /**
   * Replaces the basemap entirely with a caller-supplied style.
   *
   * Added for the field runtime's offline basemap (#71), where the
   * style reads tiles out of an archive on the device and must not
   * be resolved from `map.basemap` at all: the referenced basemap
   * item points at a tile server the device cannot reach.
   *
   * `tag` identifies the style for the swap check below, which
   * compares against the loaded style rather than trusting React
   * identity. Change the tag when the style changes; an object with
   * the same tag is treated as the style already on the map.
   */
  styleOverride?: { tag: string; style: maplibregl.StyleSpecification } | null;
  /** Fired whenever the user pans, zooms, rotates, or pitches. */
  onCameraChange: (next: Pick<MapData, 'center' | 'zoom' | 'bearing' | 'pitch'>) => void;
  /**
   * Fired on every viewport-settled event (`moveend`, `zoomend`,
   * `rotateend`, `pitchend`) with the map's current geographic
   * bounding box as `[minLng, minLat, maxLng, maxLat]`. Unlike
   * `onCameraChange` which only fires for user-driven moves (it
   * filters on `e.originalEvent`), this fires for programmatic
   * fits + flyTo too, since downstream consumers (the attribute
   * table's "Records in map extent" toggle, #115 P13) need the
   * fresh bbox no matter how the camera moved. Optional so the
   * existing item-detail preview, which never opens the table,
   * doesn't have to wire a no-op handler.
   */
  onViewportChange?: (bbox: [number, number, number, number]) => void;
  /**
   * Per-layer sets of selected feature ids. The ids are passed
   * directly to MapLibre's setFeatureState as `id`; v3 data-layer
   * sources use promoteId so the id is the row's `_global_id` UUID
   * (string), and other sources fall through to `generateId: true`
   * which yields a sequential number. Hence the union (#318).
   */
  selection: Record<string, Set<number | string>>;
  /**
   * Active selection tool. When `'off'`, clicks show popups and drags
   * pan the camera (today's default). Any other mode suppresses popups
   * and re-routes pointer events into the selection handlers.
   */
  selectTool: SelectToolMode;
  /**
   * When true, suppress the canvas's default click-to-popup behavior
   * even when selectTool === 'off'. The parent owns the click event
   * (e.g. field-runtime opens its own form modal directly), and the
   * canvas's read-only popup just gets in the way. Default false
   * preserves existing behavior on the desktop map editor and the
   * item-detail map preview.
   */
  suppressPopup?: boolean;
  /**
   * Commit a new selection. Called by the click / rectangle / polygon
   * handlers once they resolve a feature set. The canvas never mutates
   * the selection state directly: parent owns the canonical copy.
   */
  onSelectionChange: (
    next: Record<string, Set<number | string>>,
  ) => void;
  /**
   * Optional callback fired with the underlying maplibregl.Map
   * instance once it is set up, and again with `null` on teardown.
   * Lets a parent attach overlays that need direct map access -- in
   * particular the Editor runtime uses this to mount terra-draw on
   * the same map without invading MapCanvas internals. Most callers
   * (the Map item editor) leave this unset.
   */
  onMapReady?: (map: maplibregl.Map | null) => void;
  /**
   * #249.15: when true, skip MapLibre's built-in NavigationControl
   * (zoom +/- + compass cluster). The field-runtime turns this on
   * and renders its own zoom / compass buttons at h-11 w-11 so they
   * line up with the rest of the field map controls (Layers, Search,
   * Locate, Add). Default false preserves existing behavior on the
   * desktop map editor and item-detail preview, which keep the
   * MapLibre defaults.
   */
  hideNavigationControl?: boolean;
  /**
   * Corner for the distance scale and area square. The field app
   * passes the corner opposite its thumb controls (#772), so the +
   * button never sits on the scale. Changing it moves the controls on
   * the live map. Default bottom-left.
   */
  scalePosition?: 'bottom-left' | 'bottom-right';
  /** Corner for the attribution. Moves on the live map like
   *  scalePosition. Default bottom-right. */
  attributionPosition?: 'bottom-left' | 'bottom-right';
  /**
   * #154 Drawings overlay. Each `DrawingSet` carries its own
   * color, visibility flag, and an array of pin features. The
   * canvas adds a single GeoJSON source named `drawings:overlay`
   * and a circle + symbol layer pair on top of all data layers
   * so markup always reads above the underlying map. Visibility
   * toggles flip the layer's `visibility` paint property without
   * tearing the source down.
   *
   * Pins, lines, polygons, text, arrows, and circles all share
   * this source; syncDrawings owns the MapLibre layer set.
   */
  drawings?: DrawingSetForRender[];
  /**
   * #87 -- bitemporal "as of" timestamp.  When set, every data-layer
   * source's MVT tile URL and editor-target GeoJSON fetch appends
   * `at=<ISO>` so MapLibre renders the engine's projection at that
   * point in time rather than current truth.  Null / undefined =
   * "now" (default).  The runtime threads this from AppTimeContext;
   * the standalone map editor leaves it unset.
   */
  asOfTime?: string | null;
  /**
   * #89 -- MapLayer ids the parent has claimed for in-place editing.
   * When a click hits a feature whose layer is in this set, the
   * canvas skips its default popup and calls `onEditClaimedClick`
   * instead so the parent can open its own edit form.  Other layers
   * keep their normal popup behavior.  Used by the Custom Web App
   * runtime's Edit-feature widget to intercept clicks on every
   * editable target in the bound map without disabling popups for
   * unrelated layers.
   */
  editClaimedLayerIds?: ReadonlySet<string>;
  /**
   * Map-layer ids whose click popup gets an Edit button (the viewer
   * may write to the layer). Pressing it calls `onPopupEdit`.
   */
  popupEditLayerIds?: ReadonlySet<string>;
  onPopupEdit?: (info: { layerId: string; featureId: string }) => void;
  /** Translated label for the popup Edit button. */
  popupEditLabel?: string;
  /**
   * #89 -- callback fired when a click lands on a layer in
   * `editClaimedLayerIds`.  Receives the hit layer id, the feature
   * id (the row's _global_id UUID for v3 data-layer sources, or a
   * generated id otherwise), and the feature properties at click
   * time.  The parent owns what to do with the click (open form,
   * mark for delete, etc.).
   */
  onEditClaimedClick?: (info: {
    layerId: string;
    featureId: string | number;
    properties: Record<string, unknown>;
    lngLat: { lng: number; lat: number };
  }) => void;
}

export interface MapCanvasHandle {
  /** Fly the camera to a bbox, padded so features aren't flush against the edges. */
  zoomTo: (bbox: [number, number, number, number]) => void;
  /**
   * Fly to a bbox or point and briefly highlight a specific feature on
   * the given layer. Used by the search bar so picking a result is
   * visually obvious even on dense maps.
   */
  flyAndHighlight: (args: {
    bbox: [number, number, number, number] | null;
    center: [number, number] | null;
    layerId?: string;
    featureId?: string | number;
    /** Feature properties used for best-effort match when no stable id. */
    featureProps?: Record<string, unknown>;
  }) => void;
  /**
   * Read the live camera. The editor's Save merges this into the
   * persisted MapData so the saved view is whatever is actually on
   * screen, regardless of whether the camera got there by hand or
   * programmatically (zoom-to-extent, search fly-to). The
   * event-driven fold in onCameraChange filters to user-driven
   * moves on purpose (initial fits must not dirty the map), which
   * is exactly why save-time capture has to read the map directly.
   */
  getCamera: () =>
    | Pick<MapData, 'center' | 'zoom' | 'bearing' | 'pitch'>
    | null;
  /** Put the camera back to a view captured with getCamera. */
  jumpToCamera: (
    camera: Pick<MapData, 'center' | 'zoom' | 'bearing' | 'pitch'>,
  ) => void;
  /**
   * Force a refetch of one MapLayer's GeoJSON source. Used by
   * editing surfaces (the field-mode runtime, the editor) after a
   * feature is added / updated / deleted so the map shows the
   * change without a full page reload. `setCenter` to the same
   * value is a no-op in MapLibre and won't refetch a URL-backed
   * source; calling `setData(url)` with the source's current URL
   * does. Pass the MapLayer.id of the layer whose underlying
   * features just changed.
   */
  refreshLayerSource: (layerId: string) => void;
}

/**
 * MapLibre canvas wired up to the declarative MapData shape.
 *
 * Why this is a "dumb" component: all editing actions (add layer,
 * restyle, reorder) happen outside this file. The canvas just mirrors
 * the current state: so a state update anywhere else always produces
 * a correct render with no hand-synced imperative code.
 *
 * The synchronization strategy stays a single reconcile pass: any
 * layer-list change re-runs syncOverlays. Sources keep their tile /
 * data caches when their data URL is unchanged (raster tile, MVT,
 * geojson-url; see the keep-alive blocks in syncOverlays) and their
 * style layers are updated in place; everything else is torn down
 * and rebuilt. The underlying basemap and camera survive either way,
 * so the user never sees a flash.
 */
export const MapCanvas = forwardRef<MapCanvasHandle, Props>(function MapCanvas(
  {
    map,
    basemaps = [],
    styleOverride = null,
    onCameraChange,
    onViewportChange,
    selection,
    selectTool,
    suppressPopup = false,
    onSelectionChange,
    onMapReady,
    asOfTime,
    editClaimedLayerIds,
    onEditClaimedClick,
    popupEditLayerIds,
    onPopupEdit,
    popupEditLabel,
    hideNavigationControl = false,
    scalePosition = 'bottom-left',
    attributionPosition = 'bottom-right',
    drawings,
  }: Props,
  ref,
) {
  const locale = useLocale();
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const containerRef = useRef<HTMLDivElement | null>(null);
  // Stable ref to the current basemaps array so the basemap-swap
  // effect can read the latest list without re-running on every
  // identity change of the prop.
  const basemapsRef = useRef<CustomBasemap[]>(basemaps);
  basemapsRef.current = basemaps;
  const mapRef = useRef<maplibregl.Map | null>(null);
  // The scale controls, so a scalePosition change can move them. The
  // ref holds the position they were last added at.
  const scaleControlsRef = useRef<{
    scale: maplibregl.IControl;
    area: maplibregl.IControl;
    at: 'bottom-left' | 'bottom-right';
  } | null>(null);
  const scalePositionRef = useRef(scalePosition);
  scalePositionRef.current = scalePosition;
  const attributionRef = useRef<{
    control: maplibregl.IControl;
    at: 'bottom-left' | 'bottom-right';
  } | null>(null);
  const attributionPositionRef = useRef(attributionPosition);
  attributionPositionRef.current = attributionPosition;
  const hoveredRef = useRef<{ sourceId: string; featureId: string | number } | null>(null);
  const popupRef = useRef<maplibregl.Popup | null>(null);
  // The feature panel (popup layout `panel`): docked beside the map instead of a floating popup.
  const [panelTarget, setPanelTarget] = useState<(FeaturePanelTarget & { lngLat: [number, number] }) | null>(null);
  // Hover popup (#74 follow-up). Separate from popupRef so a
  // hover preview doesn't fight with a pinned click popup. The
  // hover popup renders tile-side properties only (no per-cursor-
  // move API fetch) and disposes on mouseleave or when the hover
  // moves to a feature on a layer that doesn't have showOnHover.
  const hoverPopupRef = useRef<maplibregl.Popup | null>(null);
  const hoverPopupFeatureRef = useRef<{
    layerId: string;
    featureId: string | number;
  } | null>(null);
  // Mirror of map.layers so async callbacks (basemap swap's
  // styledata handler, deferred icon loads) see the latest layer
  // list without re-running their setup effect on every prop update.
  const layersRef = useRef<typeof map.layers>(map.layers);
  layersRef.current = map.layers;
  // #79: ref-shadowed copy of the map-level clip boundary so the
  // sourceData() callsites inside imperative refs and viewport-
  // driven refetches read the live value without remounting effects
  // when only the clip changes.
  const clipBoundaryRef = useRef<string | undefined>(map.clipBoundaryId);
  clipBoundaryRef.current = map.clipBoundaryId;
  // #87: ref-shadow of asOfTime so the basemap/style switch callback
  // and any other ref-read site sees the current value without
  // forcing a full source rebuild.  The proper rebuild on `at`
  // change happens via the dep array on the syncOverlays effect
  // below.
  const asOfTimeRef = useRef<string | null | undefined>(asOfTime);
  asOfTimeRef.current = asOfTime;
  // #186: ref-shadow of the terrain setting so the basemap-swap
  // path (setStyle wipes sources AND terrain) can re-apply the
  // current value without re-running its effect on terrain change.
  const terrainRef = useRef<MapData['terrain'] | undefined>(map.terrain);
  terrainRef.current = map.terrain;
  // #154: ref-shadow of the drawings prop for the same reason:
  // setStyle wipes the drawings overlay too, and the swap path must
  // restore it without re-running on every drawings change.
  const drawingsRef = useRef<DrawingSetForRender[] | undefined>(drawings);
  drawingsRef.current = drawings;
  // #89: ref-shadow the edit-claimed set + click callback so the
  // long-lived click handler (mounted once per map instance) reads
  // the current values without forcing a remount when the parent
  // toggles edit mode.
  const editClaimedLayerIdsRef = useRef<ReadonlySet<string> | undefined>(
    editClaimedLayerIds,
  );
  editClaimedLayerIdsRef.current = editClaimedLayerIds;
  const onEditClaimedClickRef = useRef<typeof onEditClaimedClick>(
    onEditClaimedClick,
  );
  onEditClaimedClickRef.current = onEditClaimedClick;
  const popupEditLayerIdsRef = useRef<ReadonlySet<string> | undefined>(popupEditLayerIds);
  popupEditLayerIdsRef.current = popupEditLayerIds;
  const onPopupEditRef = useRef<typeof onPopupEdit>(onPopupEdit);
  onPopupEditRef.current = onPopupEdit;
  const popupEditLabelRef = useRef<string | undefined>(popupEditLabel);
  popupEditLabelRef.current = popupEditLabel;
  // Refs the selection handlers read so we don't have to re-wire
  // mouse listeners every time the selection or tool changes.
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const selectToolRef = useRef<SelectToolMode>(selectTool);
  selectToolRef.current = selectTool;
  const onSelectionChangeRef = useRef(onSelectionChange);
  onSelectionChangeRef.current = onSelectionChange;
  // Latest onMapReady callback in a ref so it can fire from the
  // setup effect without forcing the effect to re-run on every
  // parent re-render. The effect runs once on mount and once on
  // unmount, which is what we want for terra-draw lifecycle.
  const onMapReadyRef = useRef(onMapReady);
  onMapReadyRef.current = onMapReady;

  // Select-tool local state. Refs mirror the state so the MapLibre
  // event handlers (which live in a useEffect closure) can read the
  // latest values without re-binding on every keystroke.
  const [rectDrag, setRectDrag] = useState<null | {
    startX: number;
    startY: number;
    curX: number;
    curY: number;
  }>(null);
  const rectDragRef = useRef(rectDrag);
  rectDragRef.current = rectDrag;
  const [polygonVerts, setPolygonVerts] = useState<Array<[number, number]>>([]);
  const polygonVertsRef = useRef(polygonVerts);
  polygonVertsRef.current = polygonVerts;
  const [polygonCursor, setPolygonCursor] = useState<
    [number, number] | null
  >(null);
  const [lassoPoints, setLassoPoints] = useState<Array<[number, number]>>([]);
  const lassoPointsRef = useRef(lassoPoints);
  lassoPointsRef.current = lassoPoints;

  // Tick that invalidates projected pixel positions for polygon
  // vertices whenever the camera moves. Vertices live in lng/lat so
  // they anchor to the map, but we render them in pixel space via
  // map.project(); bumping this ensures the render picks up fresh
  // projections after a pan/zoom. The 'move' listener that bumps it
  // is wired inside the map create effect with the other map-level
  // listeners: a standalone effect declared up here runs before the
  // create effect on mount (mapRef still null), so it never
  // attached and the vertex overlay went stale after every pan.
  const [projectTick, setProjectTick] = useState(0);

  useImperativeHandle(
    ref,
    () => ({
      getCamera: () => {
        const m = mapRef.current;
        if (!m) return null;
        const c = m.getCenter();
        return {
          center: [c.lng, c.lat] as [number, number],
          zoom: m.getZoom(),
          bearing: m.getBearing(),
          pitch: m.getPitch(),
        };
      },
      jumpToCamera: (camera) => {
        mapRef.current?.jumpTo({
          center: camera.center,
          zoom: camera.zoom,
          bearing: camera.bearing,
          pitch: camera.pitch,
        });
      },
      zoomTo: (bbox) => {
        const m = mapRef.current;
        if (!m) return;
        m.fitBounds(
          [
            [bbox[0], bbox[1]],
            [bbox[2], bbox[3]],
          ],
          { padding: 60, duration: 600, maxZoom: 16 },
        );
      },
      refreshLayerSource: (layerId) => {
        const m = mapRef.current;
        if (!m) return;
        const sourceId = `gg:${layerId}`;
        const src = m.getSource(sourceId);
        if (!src) return;
        // Look up the current MapLayer descriptor via the ref so the
        // closure stays stable but reads live state. layersRef tracks
        // every prop update.
        const layer = (layersRef.current ?? []).find((l) => l.id === layerId);
        if (!layer) return;
        // Two source shapes to refresh (#196):
        //
        //   - Vector (MVT) sources, which every data-layer overlay
        //     uses since #115 P12. MapLibre keys its tile cache on
        //     the URL template, so re-setting the tiles array with a
        //     bumped `refresh` serial drops every cached tile for
        //     this source and refetches the viewport. Without this,
        //     a just-saved or just-deleted feature only showed up
        //     after a zoom happened to cross a tile boundary. The
        //     server tile route ignores unknown query params, so the
        //     serial is free.
        //   - GeoJSON sources (inline FCs, tool-run results,
        //     editor targets): setData with the current URL / FC
        //     forces a refetch, as before.
        // Editor targets hold only the rows in view; their data URL
        // is the bbox read, so refresh by re-running it. Setting the
        // empty seed would blank the layer.
        if (layer.id.startsWith('editor-target:') && v3SublayerOf(layer.source)) {
          editorTargetRefetchRef.current?.();
          return;
        }
        if (src.type === 'vector') {
          const vectorSrc = src as maplibregl.VectorTileSource;
          const current = vectorSrc.tiles?.[0];
          if (!current) return;
          let base = current.replace(/[?&]refresh=\d+/, '');
          if (!base.includes('?') && base.includes('&')) {
            base = base.replace('&', '?');
          }
          const sep = base.includes('?') ? '&' : '?';
          vectorSrc.setTiles([`${base}${sep}refresh=${Date.now()}`]);
          return;
        }
        const data = sourceData(layer, clipBoundaryRef.current);
        if (data === null) return;
        (src as maplibregl.GeoJSONSource).setData(data);
      },
      flyAndHighlight: ({ bbox, center, layerId, featureId, featureProps }) => {
        const m = mapRef.current;
        if (!m) return;
        const moving = Boolean(bbox || center);
        if (bbox) {
          m.fitBounds(
            [
              [bbox[0], bbox[1]],
              [bbox[2], bbox[3]],
            ],
            { padding: 80, duration: 700, maxZoom: 18 },
          );
        } else if (center) {
          m.flyTo({ center, zoom: 17, duration: 700 });
        }
        // Hover-state highlight on the matched feature. `generateId`
        // assigns stable per-session ids to geojson sources, so we can
        // queryRenderedFeatures after the camera animation settles and
        // set feature-state.
        if (!layerId) return;
        const sourceId = `gg:${layerId}`;
        const handle = () => {
          if (mapRef.current !== m || !m.getSource(sourceId)) return;
          // A v3 `_global_id` is the feature-state key itself (those
          // sources promote it), so use it directly. Vector tiles carry
          // only that id and a few style fields, so matching on the
          // result's full properties could never find the feature.
          // Other ids are a source's own and not MapLibre's generated
          // ones, so they still go through the property match.
          let prevId: string | number | null = null;
          if (isUuid(featureId)) {
            prevId = featureId;
          } else {
            const isVector = m.getSource(sourceId)?.type === 'vector';
            const rendered = isVector
              ? m.querySourceFeatures(sourceId, { sourceLayer: 'features' })
              : m.querySourceFeatures(sourceId);
            const match = featureProps
              ? rendered.find((f) => propertiesMatch(f.properties, featureProps))
              : rendered[0];
            if (match && match.id !== undefined) {
              prevId = match.id as string | number;
            }
          }
          if (prevId === null) return;
          m.setFeatureState(featureStateRef(m, sourceId, prevId), { hover: true });
          // Clear after a couple seconds so the pulse feels temporary.
          setTimeout(() => {
            // The canvas can unmount during the pulse; touching a
            // removed map instance throws inside MapLibre.
            if (mapRef.current !== m) return;
            m.setFeatureState(featureStateRef(m, sourceId, prevId), { hover: false });
          }, 2500);
        };
        // Only wait for a move that was started here. With neither a
        // bbox nor a center, a pending once('moveend') fired on the
        // user's next unrelated pan.
        if (moving) m.once('moveend', handle);
        else handle();
      },
    }),
    [],
  );

  // Tick bumped whenever a batch of icons finishes registering, so the
  // layer-sync effect can re-run and pick up the new images.
  const [iconsTick, setIconsTick] = useState(0);
  // Bumped when a data layer's tile zoom range arrives (tile-zoom.ts),
  // so the overlay sync rebuilds that source with the right range.
  const [tileZoomTick, setTileZoomTick] = useState(0);
  // True while a tile in view was cut off at its feature cap.
  const [tilesCapped, setTilesCapped] = useState(false);

  // Remember the last selection we applied to MapLibre's feature-state,
  // so we know which ids to clear when the selection shrinks. A bare
  // ref is enough: we don't need this in React state.
  const appliedSelectionRef = useRef<Record<string, Set<number | string>>>(
    {},
  );

  // #115 P12: setFeatureState on a vector source MUST include the
  // sourceLayer name; on a geojson source it must NOT. We pick the
  // right shape at call time by inspecting the source type. Without
  // this, every mousemove over an MVT data_layer hit threw
  // "The sourceLayer parameter must be provided for vector source
  // types" and the console-error storm dropped the page to <5 fps.
  const featureStateRef = useCallback(
    (
      m: maplibregl.Map,
      sourceId: string,
      id: string | number,
    ): {
      source: string;
      id: string | number;
      sourceLayer?: string;
    } => {
      const src = m.getSource(sourceId);
      if (src && (src.type as unknown as string) === 'vector') {
        return { source: sourceId, id, sourceLayer: 'features' };
      }
      return { source: sourceId, id };
    },
    [],
  );

  // Sync shared selection state → MapLibre feature-state. Diffs against
  // the previously-applied map so we only touch what changed rather
  // than walking every feature on every render.
  useEffect(() => {
    const m = mapRef.current;
    if (!m) return;
    const prevApplied = appliedSelectionRef.current;
    const nextApplied: Record<string, Set<number | string>> = {};

    for (const layerId of new Set([
      ...Object.keys(prevApplied),
      ...Object.keys(selection),
    ])) {
      const sourceId = `gg:${layerId}`;
      // If the source isn't in the style (layer was deleted or still
      // loading), skip: the next syncOverlays will handle it.
      if (!m.getSource(sourceId)) continue;

      const prev = prevApplied[layerId] ?? new Set<number | string>();
      const next = selection[layerId] ?? new Set<number | string>();
      nextApplied[layerId] = next;

      for (const id of prev) {
        if (!next.has(id)) {
          m.setFeatureState(featureStateRef(m, sourceId, id), { selected: false });
        }
      }
      for (const id of next) {
        if (!prev.has(id)) {
          m.setFeatureState(featureStateRef(m, sourceId, id), { selected: true });
        }
      }
    }
    appliedSelectionRef.current = nextApplied;
  }, [selection, iconsTick]);

  // Wrap the callback in a ref so the stable effect below doesn't need
  // to re-bind listeners every render.
  const onCameraChangeRef = useRef(onCameraChange);
  useEffect(() => {
    onCameraChangeRef.current = onCameraChange;
  }, [onCameraChange]);

  // Same ref pattern for the viewport-bbox callback. Optional so the
  // ref may be holding `undefined`; the firing site null-checks
  // before calling it.
  const onViewportChangeRef = useRef(onViewportChange);
  useEffect(() => {
    onViewportChangeRef.current = onViewportChange;
  }, [onViewportChange]);

  // Resolve the MapLibre style for the current MapData. `map.basemap`
  // is a UUID referencing a basemap item in the org's library. If
  // that item is present, materialize its BasemapData into a MapLibre
  // style (vector style URL or inline raster/WMS). If the reference
  // is empty or dangling, fall back to the inline OSM raster so the
  // canvas never fails to render. MapLibre's setStyle() accepts
  // either a StyleSpecification or a URL string.
  function resolveStyle(): maplibregl.StyleSpecification | string {
    // An override wins outright. The field runtime uses it to draw a
    // basemap held on the device, where consulting `map.basemap`
    // would resolve to a tile server that is not reachable.
    if (styleOverride) return styleOverride.style;
    if (map.basemap) {
      const row = basemapsRef.current.find((b) => b.id === map.basemap);
      if (row) {
        const cs = customBasemapToStyle(row);
        return cs.kind === 'url' ? cs.url : cs.style;
      }
    }
    return FALLBACK_STYLE;
  }

  // Create the map once; tear down on unmount.
  useEffect(() => {
    if (mapRef.current || !containerRef.current) return;
    // Re-assert pmtiles:// and cog:// on this module's maplibregl right
    // before building the map, so the initial style's basemap and every
    // raster/DEM source can resolve its scheme. Registration also runs
    // at module load above; this is the idempotent belt-and-suspenders
    // (see registerMapProtocols for the #209 history).
    registerMapProtocols();
    ensureMapLibreWorker();
    const m = new maplibregl.Map({
      container: containerRef.current,
      style: resolveStyle(),
      center: map.center,
      zoom: map.zoom,
      bearing: map.bearing,
      pitch: map.pitch,
      // 3D layers (point clouds, attribute-extruded polygons) need
      // to look across the scene, and MapLibre's default 60 reads
      // flat for terrain. Raised canvas-wide: 2D users only notice
      // if they deliberately tilt, and one constant beats managing
      // per-layer-kind pitch state.
      maxPitch: 85,
      attributionControl: false,
      // #101 print snapshot: `canvas.toDataURL()` returns a blank
      // PNG when the WebGL context has cleared its drawing buffer
      // (the default for performance).  Preserving the buffer is
      // a tiny perf cost but enables the Print widget to grab the
      // live map exactly as the user sees it, no off-screen
      // re-render needed.  Documented in the MapLibre FAQ as the
      // recommended toggle when you need toDataURL snapshots.
      // MapLibre 5 moved this option onto `canvasContextAttributes`
      // alongside the rest of the WebGL context flags.
      canvasContextAttributes: { preserveDrawingBuffer: true },
      // #115 P12: tile fetches (data_layer MVT) go through the
      // same-origin /api/portal/ BFF and need the Keycloak session
      // cookie to authenticate. MapLibre's tile worker does NOT
      // include credentials by default, so tile requests come back
      // as 401 silently. transformRequest is the documented hook
      // to fix this without leaking cookies to external tile hosts.
      //
      // Important: MapLibre runs the tile fetch in a Web Worker
      // (no `window` global). `new Request('/relative/path')` in
      // a worker throws "Failed to construct 'Request': Failed to
      // parse URL" because the worker has no base URL context.
      // We resolve relative URLs to absolute here on the main
      // thread (where `window.location` IS available) before
      // handing them to the worker.
      transformRequest: (url) => transformMapRequest(url, window.location.origin),
      // Applies to every later setStyle too (#1502).
      transformStyle: transformStyleForPage,
    });
    if (!hideNavigationControl) {
      m.addControl(new maplibregl.NavigationControl({ showCompass: true }), 'top-right');
    }
    // Distance scale + area square share bottom-left. MapLibre
    // prepends bottom-corner controls (new control becomes the
    // first DOM child). With bottom:0 + normal block flow the
    // *last* DOM sibling sits on the map edge — so add the scale
    // bar first, then the area square: area ends up above, scale
    // stays on the edge. Clicking the square cycles
    // acres/hectares/m²/… and keeps the linear bar in the same
    // metric/imperial family.
    const scaleControl = new maplibregl.ScaleControl({ unit: 'metric' });
    const areaScale = new AreaScaleControl({
      ariaLabel: t('mapAreaScale.ariaLabel', undefined, localeRef.current),
      title: t('mapAreaScale.title', undefined, localeRef.current),
      onUnitChange: (unit) => {
        scaleControl.setUnit(scaleUnitForAreaUnit(unit));
      },
    });
    const scaleAt = scalePositionRef.current;
    m.addControl(scaleControl, scaleAt);
    m.addControl(areaScale, scaleAt);
    scaleControlsRef.current = { scale: scaleControl, area: areaScale, at: scaleAt };
    const attribution = new maplibregl.AttributionControl({ compact: true });
    const attributionAt = attributionPositionRef.current;
    m.addControl(attribution, attributionAt);
    attributionRef.current = { control: attribution, at: attributionAt };

    const markCamera = (e: { originalEvent?: unknown }) => {
      if (!e.originalEvent) return;
      const c = m.getCenter();
      onCameraChangeRef.current({
        center: [c.lng, c.lat],
        zoom: m.getZoom(),
        bearing: m.getBearing(),
        pitch: m.getPitch(),
      });
    };
    m.on('moveend', markCamera);
    m.on('zoomend', markCamera);
    m.on('rotateend', markCamera);
    m.on('pitchend', markCamera);

    /*
     * Viewport bbox notifier. Fires on every settled camera move
     * regardless of whether the move came from the user or from
     * programmatic flyTo/fitBounds, because consumers like the
     * attribute table's extent-only fetch need the fresh bbox
     * every time the visible area changes. Idle is the right
     * MapLibre event for "the world has stopped moving": it
     * fires after every animation completes and after every
     * user gesture settles, so we don't have to listen to
     * moveend / zoomend / rotateend / pitchend separately.
     */
    const fireViewport = () => {
      const cb = onViewportChangeRef.current;
      if (!cb) return;
      const b = m.getBounds();
      cb([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]);
    };
    m.on('moveend', fireViewport);
    m.on('zoomend', fireViewport);
    // A tile that hit its feature cap carries a one-point `meta` layer.
    // After the map settles, any such tile in view raises one chip.
    const checkCapped = () => {
      let capped = false;
      try {
        const sources = m.getStyle()?.sources ?? {};
        for (const id of Object.keys(sources)) {
          if (sources[id]?.type !== 'vector') continue;
          if (m.querySourceFeatures(id, { sourceLayer: 'meta' }).length > 0) {
            capped = true;
            break;
          }
        }
      } catch {
        // Style mid-swap: leave the chip as it was.
        return;
      }
      setTilesCapped(capped);
    };
    m.on('idle', checkCapped);
    // Initial fire once the map is ready so consumers don't have
    // to wait for the user to pan before they get a bbox.
    m.once('load', fireViewport);

    // Camera-move tick for the polygon-select vertex overlay (see
    // the projectTick declaration for why it lives here).
    const onProjectMove = () => setProjectTick((t) => t + 1);
    m.on('move', onProjectMove);

    // Register the default icon library. Layer sync waits on this via
    // the `iconsTick` state: each time a batch of icons finishes
    // registering we bump the tick so the sync effect re-runs and any
    // symbol layers that were waiting on their images finally render.
    //
    // Registration is idempotent per-id, so basemap swaps that replay
    // this via 'styledata' don't duplicate images. We track a ref to
    // the tick setter so the async load callback doesn't capture a
    // stale React state function.
    let cancelled = false;
    const kickLoadIfReady = () => {
      if (!styleSheetReady(m)) return;
      // Bump the tick ONLY when new icons actually registered.
      // syncOverlays mutations fire 'styledata', which lands back
      // here; an unconditional bump therefore re-ran the sync
      // effect in a permanent loop (styledata -> tick -> sync ->
      // styledata), tearing every feature source down before its
      // deferred tile/data load completed. Newly added layers
      // never drew (user report) while the keep-alive raster
      // survived. The pre-#185 isStyleLoaded gate masked this by
      // rarely passing; the fix is to make the bump conditional,
      // not to restore the freeze-prone gate.
      void loadAllIcons(m).then((added) => {
        if (!cancelled && added) setIconsTick((t) => t + 1);
      });
    };
    m.on('load', kickLoadIfReady);
    m.on('styledata', kickLoadIfReady);
    kickLoadIfReady();

    // #868: a tile the API refused with 429 is asked for again later
    // instead of staying blank until the next pan.
    const stopTileRetry = retryRateLimitedTiles(m);

    mapRef.current = m;
    // Notify the parent that the map is ready, so callers like the
    // Editor runtime can mount draw overlays (terra-draw) on the
    // same instance. Read via a ref so a callback identity change
    // doesn't trigger the setup effect's deps and tear the map down.
    onMapReadyRef.current?.(m);
    return () => {
      cancelled = true;
      onMapReadyRef.current?.(null);
      m.off('move', onProjectMove);
      stopTileRetry();
      // #179: stop point-cloud streaming + drop the control before
      // the map dies so in-flight node fetches don't land on a
      // removed instance.
      teardownPointCloudOverlay(m);
      m.remove();
      mapRef.current = null;
      scaleControlsRef.current = null;
      attributionRef.current = null;
    };
    // We intentionally create the map from initial props only; updates
    // are handled by the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Move the scale controls when scalePosition changes (the field
  // app's left-handed setting). Scale first, then area, as at setup.
  useEffect(() => {
    const m = mapRef.current;
    const c = scaleControlsRef.current;
    if (!m || !c || c.at === scalePosition) return;
    m.removeControl(c.area);
    m.removeControl(c.scale);
    m.addControl(c.scale, scalePosition);
    m.addControl(c.area, scalePosition);
    scaleControlsRef.current = { ...c, at: scalePosition };
  }, [scalePosition]);

  useEffect(() => {
    const m = mapRef.current;
    const a = attributionRef.current;
    if (!m || !a || a.at === attributionPosition) return;
    m.removeControl(a.control);
    m.addControl(a.control, attributionPosition);
    attributionRef.current = { ...a, at: attributionPosition };
  }, [attributionPosition]);


  // Basemap swap. Preserves camera + overlays so it feels seamless.
  //
  // Polling isStyleLoaded on a short interval turned out to be more
  // reliable than hooking `styledata`: when MapLibre falls back to
  // "rebuild from scratch" (which the console warning flagged),
  // `styledata` events can fire in a state where `isStyleLoaded`
  // briefly returns true but the style isn't really ready for
  // addSource/addLayer. Polling plus an explicit `idle` event as
  // the "fully done" signal catches both fast and slow basemaps.
  useEffect(() => {
    const m = mapRef.current;
    if (!m) return;
    // Tag for the loaded style so we can tell when a new basemap
    // choice needs a reset. Uses the basemap item UUID directly (or
    // a 'none' sentinel when the map has no basemap set and is
    // rendering against the fallback style).
    const desiredTag = styleOverride
      ? `override:${styleOverride.tag}`
      : `basemap:${map.basemap || 'none'}`;
    const current = (
      m.getStyle() as { metadata?: { basemapTag?: string } } | null
    )?.metadata?.basemapTag;
    if (current === desiredTag) return;

    for (const name of Object.keys(MAP_ICONS)) {
      const plainId = iconImageId(name);
      const sdfId = iconSdfImageId(name);
      if (m.hasImage(plainId)) m.removeImage(plainId);
      if (m.hasImage(sdfId)) m.removeImage(sdfId);
    }

    const resolved = resolveStyle();
    if (typeof resolved === 'string') {
      // Vector style.json URL: MapLibre fetches it. We can't tag the
      // style object directly, so fall back to marking after it loads.
      // eslint-disable-next-line no-console
      console.debug('[basemap] setStyle URL →', desiredTag);
      m.setStyle(resolved);
      m.once('styledata', () => {
        // Best-effort tag so the `current !== desired` check above
        // short-circuits on subsequent renders.
        const s = m.getStyle() as { metadata?: Record<string, unknown> } | null;
        if (s) {
          (s.metadata ??= {}).basemapTag = desiredTag;
        }
      });
    } else {
      const style = {
        ...resolved,
        metadata: { ...(resolved.metadata ?? {}), basemapTag: desiredTag },
      };
      // eslint-disable-next-line no-console
      console.debug('[basemap] setStyle →', desiredTag);
      m.setStyle(style);
    }

    let cancelled = false;
    let done = false;
    const applyOverlays = async () => {
      if (cancelled || done) return;
      done = true;
      // eslint-disable-next-line no-console
      console.debug('[basemap] applying overlays for', map.basemap);
      // No camera restore here. setStyle leaves the camera alone, so
      // jumping back to where it was when the swap started only ever
      // undid a pan the user made while the new style loaded.
      await loadAllIcons(m);
      if (cancelled) return;
      syncOverlays(
        m,
        layersRef.current,
        hoveredRef,
        clipBoundaryRef.current,
        asOfTimeRef.current,
        appliedSelectionRef,
      );
      // #154: setStyle wiped the drawings overlay too; restore it
      // here or markup vanishes on basemap switch until the panel
      // next mutates the drawings prop. After syncOverlays, so the
      // markup layers land back above the re-added data layers.
      syncDrawings(m, drawingsRef.current ?? []);
      // #186: setStyle wiped the raster-dem source and the terrain
      // setting along with everything else; restore them.
      applyTerrain(m, terrainRef.current);
      setIconsTick((t) => t + 1);
    };

    // Primary trigger: `idle` fires once everything: style, tiles,
    // pending data: has settled. MapLibre emits it on style swaps
    // reliably, so it's the right "fully ready" signal.
    const onIdle = () => {
      m.off('idle', onIdle);
      void applyOverlays();
    };
    m.on('idle', onIdle);

    // Safety net: if `idle` doesn't fire within a reasonable window
    // (e.g., a slow raster basemap where a tile stays pending), poll
    // isStyleLoaded and proceed anyway. Overlays live above tiles,
    // so we don't need raster tiles to be done.
    const pollHandle = window.setInterval(() => {
      if (done || cancelled) {
        window.clearInterval(pollHandle);
        return;
      }
      if (styleSheetReady(m)) {
        window.clearInterval(pollHandle);
        m.off('idle', onIdle);
        void applyOverlays();
      }
    }, 120);

    return () => {
      cancelled = true;
      window.clearInterval(pollHandle);
      m.off('idle', onIdle);
    };
    // Re-run when the chosen basemap item id changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    // The override's tag, not the object: the field runtime rebuilds
    // the style object on every render that touches its state, and
    // depending on identity would re-run the whole swap (which wipes
    // and re-applies every overlay) for no reason.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map.basemap, styleOverride?.tag]);

  // Keep overlay layers (everything after the basemap) in sync with
  // props. Depends on iconsTick so the sync re-runs once each icon
  // batch finishes registering: otherwise a symbol layer can be
  // added referencing an image that MapLibre hasn't received yet,
  // and it silently renders nothing.
  //
  // When the style is mid-load we listen on `styledata` rather than
  // `load`; `load` does not reliably fire on subsequent setStyle
  // calls, so the basemap-swap path wouldn't unstick itself without
  // this.
  useEffect(() => {
    const m = mapRef.current;
    if (!m) return;
    if (!styleSheetReady(m)) {
      const once = () => {
        if (!styleSheetReady(m)) return;
        m.off('styledata', once);
        syncOverlays(
          m,
          map.layers,
          hoveredRef,
          map.clipBoundaryId,
          asOfTime,
          appliedSelectionRef,
        );
      };
      m.on('styledata', once);
      return () => {
        m.off('styledata', once);
      };
    }
    syncOverlays(
      m,
      map.layers,
      hoveredRef,
      map.clipBoundaryId,
      asOfTime,
      appliedSelectionRef,
    );
    // Also re-sync when the map-level clip changes so existing
    // overlay sources pick up / drop the ?clip query param without
    // the user needing to reload (#79).  #87 adds asOfTime as a
    // sync trigger: every MVT source needs its URL rebuilt when
    // the runtime scrubs back in time so MapLibre re-fetches tiles
    // tagged with the new `at` value.
  }, [map.layers, map.clipBoundaryId, iconsTick, asOfTime, tileZoomTick]);

  // Learn each data layer's tile zoom range so its vector source can
  // overzoom past the deepest zoom its tiles are built for.
  useEffect(() => {
    const sources: Array<{ itemId: string; layerKey?: string }> = [];
    for (const l of map.layers) {
      if (l.source.kind === 'data-layer') sources.push(l.source);
    }
    ensureSourceZooms(sources, () => setTileZoomTick((t) => t + 1));
  }, [map.layers]);

  // #186: 3D terrain. Registers a raster-dem source from the map's
  // elevation layer (a dem tile_layer COG served through the cog
  // protocol's #dem mode) and hands it to MapLibre's setTerrain,
  // which drapes EVERY layer (basemap, imagery overlays, features)
  // over the ground surface. The source id deliberately does NOT
  // start with `gg:` so syncOverlays' teardown never removes it out
  // from under the active terrain; this effect owns it exclusively.
  useEffect(() => {
    const m = mapRef.current;
    if (!m) return;
    const apply = () => {
      if (!styleSheetReady(m)) return;
      applyTerrain(m, map.terrain);
    };
    if (!styleSheetReady(m)) {
      const once = () => {
        if (!styleSheetReady(m)) return;
        m.off('styledata', once);
        apply();
      };
      m.on('styledata', once);
      return () => {
        m.off('styledata', once);
      };
    }
    apply();
  }, [map.terrain]);

  // #179 unit 3: 3D point-cloud layers. Separate manager from
  // syncOverlays on purpose -- these are deck.gl-backed streaming
  // overlays keyed by layer id, not MapLibre sources, and the 3D
  // stack lazy-loads inside the manager only when a map actually
  // has a visible point-cloud layer. Style-loaded gating is not
  // needed (the control doesn't touch the MapLibre style), so this
  // effect stays minimal.
  useEffect(() => {
    const m = mapRef.current;
    if (!m) return;
    syncPointCloudOverlay(m, map.layers);
  }, [map.layers]);

  // #154 Drawings overlay sync. Runs on every change to the
  // `drawings` prop and keeps the canvas's `drawings:overlay`
  // source + layers aligned with the panel's state. Idempotent:
  // a no-op pass when drawings is empty or unchanged still
  // results in a clean canvas.
  useEffect(() => {
    const m = mapRef.current;
    if (!m) return;
    const apply = () => {
      if (!styleSheetReady(m)) return;
      syncDrawings(m, drawings ?? []);
    };
    if (!styleSheetReady(m)) {
      const once = () => {
        if (!styleSheetReady(m)) return;
        m.off('styledata', once);
        apply();
      };
      m.on('styledata', once);
      return () => {
        m.off('styledata', once);
      };
    }
    apply();
  }, [drawings]);

  // Live bbox-driven refetch for ArcGIS REST layers. Runs after
  // syncOverlays (same dep array, later in the file), so the sources
  // those layers registered are already in place when we try to
  // setData on them. Abort in-flight requests on camera churn so we
  // don't race; cap at ~5000 features per bbox to keep the browser
  // responsive on dense services. Users can pull-to-local as a
  // separate flow when they want the full dataset.
  const arcgisControllers = useRef<Record<string, AbortController>>({});
  useEffect(() => {
    const m = mapRef.current;
    if (!m) return;
    const arcgisLayers = map.layers.filter(
      (l) => l.visible && l.source.kind === 'arcgis-rest',
    );
    // Drop any controllers for layers that are no longer in the list.
    for (const id of Object.keys(arcgisControllers.current)) {
      if (!arcgisLayers.some((l) => l.id === id)) {
        arcgisControllers.current[id]?.abort();
        delete arcgisControllers.current[id];
      }
    }
    if (arcgisLayers.length === 0) return;

    const refetchAll = () => {
      const b = m.getBounds();
      const bbox: [number, number, number, number] = [
        b.getWest(),
        b.getSouth(),
        b.getEast(),
        b.getNorth(),
      ];
      for (const layer of arcgisLayers) {
        const src = m.getSource(`gg:${layer.id}`) as
          | maplibregl.GeoJSONSource
          | undefined;
        if (!src) continue;
        arcgisControllers.current[layer.id]?.abort();
        const controller = new AbortController();
        arcgisControllers.current[layer.id] = controller;
        const arc = layer.source as {
          kind: 'arcgis-rest';
          url: string;
          layerId: number;
          /** Proxy URL from #36 when the source item requires auth. */
          proxyUrl?: string;
        };
        // Route through the portal-api proxy when the source item is
        // credentialed (#36); fall back to the direct upstream URL
        // for public services. Both shapes accept the same /<layerId>
        // /query?... sub-path: the proxy treats everything after
        // /proxy/ as the path appended to item.data.url server-side.
        const queryUrl = arc.proxyUrl ?? arc.url;
        fetchLayerBBox(queryUrl, arc.layerId, bbox, {
          signal: controller.signal,
        })
          .then(({ featureCollection }) => {
            if (controller.signal.aborted) return;
            src.setData(featureCollection);
          })
          .catch((err) => {
            if ((err as Error)?.name === 'AbortError') return;
            // Surface errors via console: a user-facing banner can
            // land with the item detail page rather than scattering
            // fetch notifications across the canvas.
            // eslint-disable-next-line no-console
            console.warn(`[arcgis] ${layer.title}:`, (err as Error).message);
          });
      }
    };
    refetchAll();
    m.on('moveend', refetchAll);
    return () => {
      m.off('moveend', refetchAll);
      // Abort in-flight fetches: a late response would setData on a
      // source that the re-run just rebuilt (or on a removed map
      // after unmount). The re-run's immediate refetchAll re-issues
      // whatever is still wanted.
      for (const c of Object.values(arcgisControllers.current)) c.abort();
      arcgisControllers.current = {};
    };
  }, [map.layers, iconsTick]);

  // #158: bbox-driven refetch for postgis-live layers. Same
  // shape as the arcgis-rest effect above: filter visible layers
  // by source.kind, abort any in-flight fetches on camera move,
  // POST the new bbox to the portal-api endpoint, hand the
  // returned FeatureCollection to MapLibre's source.setData.
  // The server caps each response at 5000 features so a
  // dense table at low zoom degrades gracefully rather than
  // burning the browser.
  const postgisControllers = useRef<Record<string, AbortController>>({});
  useEffect(() => {
    const m = mapRef.current;
    if (!m) return;
    const pgLayers = map.layers.filter(
      (l) => l.visible && l.source.kind === 'postgis-live',
    );
    for (const id of Object.keys(postgisControllers.current)) {
      if (!pgLayers.some((l) => l.id === id)) {
        postgisControllers.current[id]?.abort();
        delete postgisControllers.current[id];
      }
    }
    if (pgLayers.length === 0) return;
    const refetchAll = () => {
      const b = m.getBounds();
      const bbox: [number, number, number, number] = [
        b.getWest(),
        b.getSouth(),
        b.getEast(),
        b.getNorth(),
      ];
      for (const layer of pgLayers) {
        const src = m.getSource(`gg:${layer.id}`) as
          | maplibregl.GeoJSONSource
          | undefined;
        if (!src) continue;
        postgisControllers.current[layer.id]?.abort();
        const controller = new AbortController();
        postgisControllers.current[layer.id] = controller;
        const pg = layer.source as {
          kind: 'postgis-live';
          serviceItemId: string;
          tableName: string;
          whereClause?: string;
        };
        const body: Record<string, unknown> = {
          tableName: pg.tableName,
          bbox,
        };
        if (pg.whereClause) body.whereClause = pg.whereClause;
        // #158 Phase 1.5: send the structured layer filter so the
        // server can narrow the SELECT to matching rows instead of
        // streaming the bbox-wide result and filtering it in
        // MapLibre. The MapLibre filter expression still runs as a
        // belt-and-braces client check (combineFilter at addLayer
        // time), but the over-the-wire payload is smaller.
        if (layer.filter && layer.filter.clauses.length > 0) {
          body.filter = layer.filter;
        }
        fetch(`/api/portal/postgis-live/${pathId(pg.serviceItemId)}/features`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: controller.signal,
        })
          .then((r) => {
            if (!r.ok) throw new Error(`${r.status}: ${r.statusText}`);
            return r.json();
          })
          .then((data: { type: string; features: unknown[] }) => {
            if (controller.signal.aborted) return;
            src.setData(data as GeoJSON.FeatureCollection);
          })
          .catch((err) => {
            if ((err as Error)?.name === 'AbortError') return;
            // eslint-disable-next-line no-console
            console.warn(
              `[postgis-live] ${layer.title}:`,
              (err as Error).message,
            );
          });
      }
    };
    refetchAll();
    m.on('moveend', refetchAll);
    return () => {
      m.off('moveend', refetchAll);
      // Same as the arcgis effect: abort so late responses cannot
      // land on rebuilt sources or a removed map.
      for (const c of Object.values(postgisControllers.current)) c.abort();
      postgisControllers.current = {};
    };
  }, [map.layers, iconsTick]);

  // Live bbox-driven refetch for portal data-layer sources. Mirrors
  // the arcgis-rest effect above. The default `sourceData()` for
  // data-layer returns the unscoped /geojson URL, which is fine
  // for small layers but breaks at scale: the server caps the
  // response, and on a 800k-polygon table those capped rows almost
  // never include the user's current viewport, so the map renders
  // blank.
  //
  // This effect fetches `/geojson?bbox=<viewport>` on every camera
  // settle and replaces the source data. The server hits the GIST
  // index on `geom` so the query returns only intersecting rows,
  // typically dozens to low thousands at city/neighborhood zoom,
  // well below the cap. Same pattern hosted feature services use:
  // spatial index + bbox-clipped reads. Small layers see no
  // behaviour change.
  const dataLayerControllers = useRef<Record<string, AbortController>>({});
  // The current bbox refetch for editor targets, for refreshLayerSource.
  const editorTargetRefetchRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    const m = mapRef.current;
    if (!m) return;
    // #115 P12: data-layer sources now render via MVT vector tiles
    // (see syncOverlays). MapLibre fetches tiles itself, bbox-bound
    // to the viewport, so the legacy bbox-fetch-and-setData effect
    // is a no-op for data-layer. Editor-target layers still need
    // the GeoJSON + setData path because the editor reads full
    // attrs from the source feature. buildEditorMapData makes them
    // `geojson-url` sources pointing at the sublayer's /geojson, so
    // they are matched by id prefix and sublayer, not by kind. This
    // used to require the data-layer kind, matched nothing, and let
    // MapLibre download every target layer whole.
    const dataLayers = map.layers.filter(
      (l) =>
        l.visible &&
        l.id.startsWith('editor-target:') &&
        v3SublayerOf(l.source) !== null,
    );
    for (const id of Object.keys(dataLayerControllers.current)) {
      if (!dataLayers.some((l) => l.id === id)) {
        dataLayerControllers.current[id]?.abort();
        delete dataLayerControllers.current[id];
      }
    }
    if (dataLayers.length === 0) return;

    const refetchAll = () => {
      const b = m.getBounds();
      const bbox = `${b.getWest()},${b.getSouth()},${b.getEast()},${b.getNorth()}`;
      for (const layer of dataLayers) {
        const src = m.getSource(`gg:${layer.id}`) as
          | maplibregl.GeoJSONSource
          | undefined;
        if (!src) continue;
        const sub = v3SublayerOf(layer.source);
        if (!sub) continue;
        dataLayerControllers.current[layer.id]?.abort();
        const controller = new AbortController();
        dataLayerControllers.current[layer.id] = controller;
        const base = `/api/portal/items/${pathId(sub.itemId)}/layers/${encodeURIComponent(sub.layerKey)}/geojson`;
        // A bounded page: the same 5,000-row ceiling the ArcGIS and
        // PostGIS Live viewport reads use, and installs that refuse
        // unpaged reads (GRATIS_FEATURE_QUERY_PAGE=required) accept it.
        const params = new URLSearchParams({ bbox, limit: '5000' });
        // Per-layer boundary wins over the map-level clip, as in
        // sourceData.
        const clip = layer.boundaryFilterItemId ?? map.clipBoundaryId ?? null;
        if (clip) params.set('clip', clip);
        // #87 -- bitemporal "as of" passthrough.  When the runtime
        // has scrubbed to a past moment, every data-layer fetch
        // asks the engine for that snapshot rather than current
        // truth.  Engine's CTE filter does the heavy lifting.
        if (asOfTime) {
          params.set('at', asOfTime);
        }
        fetch(`${base}?${params}`, {
          signal: controller.signal,
          cache: 'no-store',
        })
          .then((res) => {
            if (!res.ok) throw new Error(`${res.status}`);
            return res.json();
          })
          .then((featureCollection: GeoJSON.FeatureCollection) => {
            if (controller.signal.aborted) return;
            src.setData(featureCollection);
          })
          .catch((err) => {
            if ((err as Error)?.name === 'AbortError') return;
            // eslint-disable-next-line no-console
            console.warn(`[data-layer] ${layer.title}:`, (err as Error).message);
          });
      }
    };
    refetchAll();
    editorTargetRefetchRef.current = refetchAll;
    m.on('moveend', refetchAll);
    return () => {
      m.off('moveend', refetchAll);
      if (editorTargetRefetchRef.current === refetchAll) {
        editorTargetRefetchRef.current = null;
      }
      // Same as the arcgis effect: abort so late responses cannot
      // land on rebuilt sources or a removed map.
      for (const c of Object.values(dataLayerControllers.current)) c.abort();
      dataLayerControllers.current = {};
    };
    // #87: include asOfTime so scrubbing back in time triggers a
    // full refetch with the new `at` parameter -- without this dep,
    // editor-target GeoJSON sources would keep showing current
    // truth until the user pans the camera.
  }, [map.layers, iconsTick, asOfTime, map.clipBoundaryId]);

  // Click handlers for popups, hover handlers for highlight + cursor.
  // Attached once, dispatches dynamically based on the current layer set.
  useEffect(() => {
    const m = mapRef.current;
    if (!m) return;

    // Only query layer ids that actually exist in the current style.
    // Asking MapLibre to filter by an unknown layer silently returns
    // zero hits, which made popups and hover appear totally dead when
    // a layer's optional variants (e.g. `-label`) weren't registered.
    // Only layers whose effective permissions allow querying should
    // participate in hover / popup / click-select. Server-filtered
    // maps (viewer-only access) set `effective.query === false` on
    // layers the matrix narrowed to view-only; leaving them out of
    // queryRenderedFeatures keeps the cursor from turning into a
    // "clickable" pointer and stops hover highlight from firing on
    // data the user isn't cleared to read.
    //
    // Cached rather than computed per event: the previous closure
    // ran m.getStyle(), which serializes the entire style, on every
    // mousemove and click. The candidate set only changes when this
    // effect re-runs (map.layers dep) or when the style itself
    // mutates (overlay sync, basemap swap), and every style
    // mutation fires 'styledata', so recompute exactly there.
    let interactiveIds: string[] = [];
    const recomputeInteractiveIds = () => {
      // getStyle() can return undefined before the initial style load
      // completes and during style transitions. Fall back to an empty
      // list: the hover / popup / click paths all no-op cleanly when
      // there are no interactive layer ids to query.
      const style = m.getStyle();
      if (!style) {
        interactiveIds = [];
        return;
      }
      const existing = new Set((style.layers ?? []).map((sl) => sl.id));
      const queryable = map.layers.filter(
        (l) => l.effective === undefined || l.effective.query !== false,
      );
      interactiveIds = queryable
        .flatMap((l) => overlayLayerIds(l.id))
        .filter((id) => existing.has(id));
    };
    recomputeInteractiveIds();
    m.on('styledata', recomputeInteractiveIds);

    function onMouseMove(e: maplibregl.MapMouseEvent) {
      // Skip the hover + "pointer over feature" cursor while any
      // selection tool is active. Otherwise the cursor flickers
      // between the tool indicator and the pointer as the user
      // passes over features, and hover highlights fire mid-drag
      // of a box/polygon/lasso.
      if (selectToolRef.current !== 'off') {
        const cur = hoveredRef.current;
        if (cur) {
          m!.setFeatureState(
            featureStateRef(m!, cur.sourceId, cur.featureId),
            { hover: false },
          );
          hoveredRef.current = null;
        }
        return;
      }

      const hits = m!.queryRenderedFeatures(e.point, {
        layers: interactiveIds,
      });
      m!.getCanvas().style.cursor = hits.length > 0 ? 'pointer' : '';

      // Clear previous hover state, then set the new one.
      const cur = hoveredRef.current;
      if (cur) {
        m!.setFeatureState(
          featureStateRef(m!, cur.sourceId, cur.featureId),
          { hover: false },
        );
        hoveredRef.current = null;
      }
      const hit = hits[0];
      if (hit && hit.id !== undefined) {
        // feature-state needs ids; GeoJSON features have `id` only if
        // the source was added with generateId: true (we do).
        m!.setFeatureState(
          featureStateRef(m!, hit.source, hit.id as string | number),
          { hover: true },
        );
        hoveredRef.current = {
          sourceId: hit.source,
          featureId: hit.id as string | number,
        };
      }

      // Hover popup (#74 follow-up). When the cursor lands on a
      // feature whose layer has `popup.showOnHover`, render a
      // preview popup at the cursor. Updates in place when the
      // cursor moves to a different feature on the same layer
      // (instead of remove+create, which would flicker). Disposes
      // when the cursor leaves all hover-popup layers.
      const layerForHover = hit
        ? map.layers.find((l) =>
            overlayLayerIds(l.id).some((id) => id === hit.layer.id),
          )
        : null;
      const hoverWanted =
        !!layerForHover &&
        layerForHover.popup.showOnHover === true &&
        !(layerForHover.effective && layerForHover.effective.query === false);
      if (!hoverWanted || !hit) {
        if (hoverPopupRef.current) {
          hoverPopupRef.current.remove();
          hoverPopupRef.current = null;
          hoverPopupFeatureRef.current = null;
        }
      } else if (hit.id !== undefined && layerForHover) {
        const featureKey = {
          layerId: layerForHover.id,
          featureId: hit.id as string | number,
        };
        const prev = hoverPopupFeatureRef.current;
        const sameFeature =
          prev !== null &&
          prev.layerId === featureKey.layerId &&
          prev.featureId === featureKey.featureId;
        if (hoverPopupRef.current && sameFeature) {
          // Same feature, just track cursor: update position so
          // the popup follows the pointer through the feature.
          // The HTML depends only on the feature, so skip the
          // rebuild too (it used to run on every mousemove).
          hoverPopupRef.current.setLngLat(e.lngLat);
        } else {
          const html = renderPopupHtml(
            layerForHover,
            hit.properties ?? {},
            localeRef.current,
          );
          // Different feature (or first show): create / re-target.
          hoverPopupRef.current?.remove();
          hoverPopupRef.current = new maplibregl.Popup({
            closeOnClick: false,
            closeButton: false,
            maxWidth: '320px',
            offset: 10,
          })
            .setLngLat(e.lngLat)
            .setHTML(html)
            .addTo(m!);
          hoverPopupFeatureRef.current = featureKey;
          // Swap stored codes for pick-list labels once they are known
          // (cached per layer, so only the first hover waits).
          if (layerForHover.source.kind === 'data-layer') {
            const hoverProps = hit.properties ?? {};
            void loadPopupCodeLabels(
              layerForHover.source.itemId,
              layerForHover.source.layerKey,
            ).then((labels) => {
              if (hoverPopupFeatureRef.current !== featureKey) return;
              if (!popupHasInfo(labels)) return;
              hoverPopupRef.current?.setHTML(
                renderPopupHtml(layerForHover, hoverProps, localeRef.current, labels),
              );
            });
          }
          // Add a stable class so CSS can distinguish hover
          // popups (e.g. subtler styling) from click popups.
          const el = hoverPopupRef.current.getElement();
          if (el) el.classList.add('gg-hover-popup');
        }
      }
    }
    function onMouseLeave() {
      const cur = hoveredRef.current;
      if (cur && m) {
        m.setFeatureState(
          featureStateRef(m, cur.sourceId, cur.featureId),
          { hover: false },
        );
        hoveredRef.current = null;
        m.getCanvas().style.cursor = '';
      }
      // Hover popup follows the cursor: clear it whenever the
      // cursor leaves the canvas so a stray popup doesn't linger
      // when the user moves to another part of the page.
      if (hoverPopupRef.current) {
        hoverPopupRef.current.remove();
        hoverPopupRef.current = null;
        hoverPopupFeatureRef.current = null;
      }
    }
    function onClick(e: maplibregl.MapMouseEvent) {
      const tool = selectToolRef.current;
      // Rectangle, polygon and lasso tools have their own handlers: a
      // plain click should never compete with their drag/vertex logic
      // or open a popup.
      if (tool === 'rectangle' || tool === 'polygon' || tool === 'lasso') return;
      const hits = m!.queryRenderedFeatures(e.point, {
        layers: interactiveIds,
      });

      if (tool === 'click') {
        const hit = hits[0];
        const layer = hit
          ? map.layers.find((l) =>
              overlayLayerIds(l.id).some((id) => id === hit.layer.id),
            )
          : null;
        applySelectionMutation({
          current: selectionRef.current,
          layers: map.layers,
          hit:
            hit && layer && layer.interactions.selectable !== false
              ? {
                  layerId: layer.id,
                  // #318: hit.id is the row's UUID (string) for v3
                  // promoteId sources, or a number for generateId
                  // sources. Pass through as-is.
                  featureId: hit.id as number | string,
                }
              : null,
          mods: {
            shift: (e.originalEvent as MouseEvent).shiftKey,
            meta:
              (e.originalEvent as MouseEvent).ctrlKey ||
              (e.originalEvent as MouseEvent).metaKey,
          },
          apply: onSelectionChangeRef.current,
        });
        // Fall through to the popup branch below so click-select
        // also opens the inspect popup -- this matches AGOL's
        // Select / Identify behavior where a click both highlights
        // the feature and shows its attributes. Skip the popup
        // only when suppressPopup is set (e.g. during measure /
        // edit, where the parent owns the click).
      }

      const hit = hits[0];
      const layer = hit
        ? map.layers.find((l) =>
            overlayLayerIds(l.id).some((id) => id === hit.layer.id),
          )
        : undefined;
      // Edit-claimed layers intercept the click and forward to the
      // parent's onEditClaimedClick instead of opening a popup: with
      // an edit tool armed, a click on an editable layer is a pick,
      // not an inspect. This runs BEFORE the suppressPopup check on
      // purpose. The map builder sets both at once (it suppresses the
      // popup for the whole time a tool is armed), and when the
      // suppress check came first the pick never fired, so Edit shape
      // and Delete could not select anything. We resolve the matched
      // layer first because the claim is keyed by the MapLayer.id our
      // parent supplied, not the raw maplibre paint-layer id (which
      // has e.g. -hover suffixes the parent doesn't know about).
      if (
        hit &&
        layer &&
        editClaimedLayerIdsRef.current &&
        editClaimedLayerIdsRef.current.has(layer.id)
      ) {
        popupRef.current?.remove();
        popupRef.current = null;
        const cb = onEditClaimedClickRef.current;
        if (cb) {
          const featureId =
            (hit.id as string | number | undefined) ??
            (hit.properties as Record<string, unknown> | undefined)
              ?._global_id;
          if (
            featureId !== undefined &&
            (typeof featureId === 'string' || typeof featureId === 'number')
          ) {
            cb({
              layerId: layer.id,
              featureId,
              properties: (hit.properties as Record<string, unknown>) ?? {},
              lngLat: { lng: e.lngLat.lng, lat: e.lngLat.lat },
            });
          }
        }
        return;
      }
      // tool === 'off' → popup behaviour, unless the parent told
      // us to skip (field-runtime opens its own form modal on tap).
      if (suppressPopup || !hit) {
        popupRef.current?.remove();
        popupRef.current = null;
        setPanelTarget(null);
        return;
      }
      // Honour server-computed permissions when present: viewers
      // get `effective.query === false` for any layer the access
      // matrix narrowed to view-only, and popups should stay closed.
      if (!layer || !layer.popup.enabled) return;
      if (layer.effective && layer.effective.query === false) return;
      popupRef.current?.remove();
      // Popup layout `panel`: open the docked feature panel instead of a floating popup.
      if (
        layer.popup.mode === 'panel' &&
        layer.source.kind === 'data-layer' &&
        !layer.id.startsWith('editor-target:')
      ) {
        const panelFeatureId =
          (hit.id as string | number | undefined) ??
          (hit.properties as Record<string, unknown> | undefined)?._global_id;
        if (typeof panelFeatureId === 'string' || typeof panelFeatureId === 'number') {
          popupRef.current = null;
          setPanelTarget({
            layer,
            featureId: String(panelFeatureId),
            fallbackProps: (hit.properties as Record<string, unknown>) ?? {},
            lngLat: [e.lngLat.lng, e.lngLat.lat],
          });
          return;
        }
      }
      setPanelTarget(null);

      // #115 P12: data-layer features now render from MVT, so the
      // tile only carries `_global_id`. Render the popup with a
      // brief loading note, then fetch the full feature attrs and
      // patch the popup HTML in place. For non-data-layer sources
      // and editor-target layers (which keep the GeoJSON path) the
      // tile/source already carries every property and the fetch
      // is unnecessary.
      const isMvtFeature =
        layer.source.kind === 'data-layer' &&
        !layer.id.startsWith('editor-target:');
      const fallbackProps = hit.properties ?? {};
      // Sets the popup body, then adds the Edit button when the viewer
      // may edit this layer. setHTML rebuilds the content, so the
      // button is added again after every call.
      const canPopupEdit =
        !!popupEditLayerIdsRef.current?.has(layer.id) &&
        layer.source.kind === 'data-layer' &&
        !!layer.source.layerKey &&
        !layer.id.startsWith('editor-target:');
      const popupFeatureId = String(
        (hit.properties as Record<string, unknown> | undefined)?._global_id ?? '',
      );
      const paint = (p: maplibregl.Popup, html: string) => {
        p.setHTML(html);
        if (!canPopupEdit || !popupFeatureId) return;
        const content = p.getElement()?.querySelector('.maplibregl-popup-content');
        if (!content) return;
        const row = document.createElement('div');
        row.className = 'gg-popup-actions';
        row.style.cssText = 'padding:6px 8px 8px;';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'gg-popup-edit';
        btn.textContent = popupEditLabelRef.current ?? 'Edit';
        btn.style.cssText =
          'cursor:pointer;border:1px solid #888;border-radius:6px;padding:3px 12px;font-size:12px;background:#fff;color:#111;';
        btn.addEventListener('click', () => {
          p.remove();
          onPopupEditRef.current?.({ layerId: layer.id, featureId: popupFeatureId });
        });
        row.appendChild(btn);
        content.appendChild(row);
      };
      popupRef.current = new maplibregl.Popup({ closeOnClick: true, maxWidth: '320px' })
        .setLngLat(e.lngLat)
        .setHTML('')
        .addTo(m!);
      paint(
        popupRef.current,
        isMvtFeature
          ? '<div class="gg-popup-loading" style="padding:8px;color:#666;font-size:12px;">Loading…</div>'
          : renderPopupHtml(layer, fallbackProps, localeRef.current),
      );

      if (isMvtFeature && layer.source.kind === 'data-layer') {
        const popup = popupRef.current;
        const featureId =
          (hit.id as string | number | undefined) ??
          (fallbackProps as Record<string, unknown>)._global_id;
        if (typeof featureId !== 'string' && typeof featureId !== 'number') {
          // No id to look up; show the limited tile-side properties.
          paint(popup, renderPopupHtml(layer, fallbackProps, localeRef.current));
        } else {
          const dataSource = layer.source;
          const url = dataSource.layerKey
            ? `/api/portal/items/${pathId(dataSource.itemId)}/layers/${encodeURIComponent(dataSource.layerKey)}/features?entity=${encodeURIComponent(String(featureId))}`
            : `/api/portal/items/${pathId(dataSource.itemId)}/features?entity=${encodeURIComponent(String(featureId))}`;
          const labelsP = loadPopupCodeLabels(dataSource.itemId, dataSource.layerKey);
          fetch(url, { cache: 'no-store' })
            .then((res) => (res.ok ? res.json() : null))
            .then(async (fc: { features?: Array<{ properties?: Record<string, unknown> }> } | null) => {
              const labels = await labelsP;
              if (popupRef.current !== popup) return; // user already closed / moved on
              const fetched = fc?.features?.[0]?.properties ?? fallbackProps;
              // Expression fields come only from the tile; the
              // feature read carries stored attributes.
              const props: Record<string, unknown> = { ...fetched };
              for (const [k, v] of Object.entries(fallbackProps as Record<string, unknown>)) {
                if (k.startsWith(EXPRESSION_FIELD_PREFIX)) props[k] = v;
              }
              paint(popup, renderPopupHtml(layer, props, localeRef.current, labels));
              // The related records (a request's work log) arrive a
              // moment later and are added in place, so the attributes
              // never wait on them.
              if (dataSource.layerKey) {
                const related = await loadPopupRelated(
                  dataSource.itemId,
                  dataSource.layerKey,
                  String(featureId),
                  localeRef.current,
                );
                if (related.length > 0 && popupRef.current === popup) {
                  paint(popup, renderPopupHtml(layer, props, localeRef.current, labels, related));
                }
              }
            })
            .catch(() => {
              if (popupRef.current === popup) {
                paint(popup, renderPopupHtml(layer, fallbackProps, localeRef.current));
              }
            });
        }
      }
    }

    m.on('mousemove', onMouseMove);
    // Map-level 'mouseleave' never fires in MapLibre 5 (that name is
    // reserved for layer-scoped delegated listeners); the canvas-exit
    // event at map level is 'mouseout'. Binding the wrong name left
    // hover state, the pointer cursor, and hover popups stuck when
    // the cursor left the canvas.
    m.on('mouseout', onMouseLeave);
    m.on('click', onClick);
    return () => {
      m.off('styledata', recomputeInteractiveIds);
      m.off('mousemove', onMouseMove);
      m.off('mouseout', onMouseLeave);
      m.off('click', onClick);
    };
  }, [map.layers, suppressPopup]);

  // Rectangle-select tool. Disables pan while active so drag starts
  // a box; on mouseup we queryRenderedFeatures against the pixel
  // bbox and turn the result into per-layer id sets. Shift extends
  // the current selection; no modifier replaces.
  useEffect(() => {
    const m = mapRef.current;
    if (!m) return;
    if (selectTool !== 'rectangle') return;

    m.dragPan.disable();
    m.boxZoom.disable();
    const canvas = m.getCanvas();

    const toPixel = (ev: MouseEvent): [number, number] => {
      const rect = canvas.getBoundingClientRect();
      return [ev.clientX - rect.left, ev.clientY - rect.top];
    };

    let localDrag:
      | { startX: number; startY: number; curX: number; curY: number }
      | null = null;

    const onMouseDown = (ev: MouseEvent) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      const [x, y] = toPixel(ev);
      localDrag = { startX: x, startY: y, curX: x, curY: y };
      setRectDrag({ ...localDrag });
    };
    const onMouseMove = (ev: MouseEvent) => {
      if (!localDrag) return;
      const [x, y] = toPixel(ev);
      localDrag.curX = x;
      localDrag.curY = y;
      setRectDrag({ ...localDrag });
    };
    const onMouseUp = (ev: MouseEvent) => {
      if (!localDrag) return;
      const box = localDrag;
      localDrag = null;
      setRectDrag(null);
      if (
        Math.abs(box.curX - box.startX) < 3 &&
        Math.abs(box.curY - box.startY) < 3
      ) {
        return;
      }
      const bbox: [[number, number], [number, number]] = [
        [Math.min(box.startX, box.curX), Math.min(box.startY, box.curY)],
        [Math.max(box.startX, box.curX), Math.max(box.startY, box.curY)],
      ];
      const picked = collectFeaturesInBbox(m, layersRef.current, bbox);
      applyShiftOrReplace(picked, ev.shiftKey);
    };

    canvas.addEventListener('mousedown', onMouseDown);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      canvas.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      m.dragPan.enable();
      m.boxZoom.enable();
      setRectDrag(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectTool]);

  // Polygon-select tool. Click adds a vertex; clicking near the
  // first vertex (within ~10 px) or pressing Enter closes the shape
  // and runs the selection. Escape discards the in-progress polygon.
  // Pan stays enabled so authors can pan the map mid-draw if they
  // need to reach far vertices.
  useEffect(() => {
    const m = mapRef.current;
    if (!m) return;
    if (selectTool !== 'polygon') return;

    m.doubleClickZoom.disable();

    const closePolygon = (shift: boolean) => {
      const verts = polygonVertsRef.current;
      if (verts.length < 3) return;
      const picked = collectFeaturesInPolygon(m, layersRef.current, verts);
      applyShiftOrReplace(picked, shift);
      setPolygonVerts([]);
    };

    const onClick = (e: maplibregl.MapMouseEvent) => {
      const verts = polygonVertsRef.current;
      if (verts.length >= 3) {
        const first = verts[0]!;
        const firstPx = m.project(first);
        const dx = firstPx.x - e.point.x;
        const dy = firstPx.y - e.point.y;
        if (dx * dx + dy * dy < 12 * 12) {
          closePolygon((e.originalEvent as MouseEvent).shiftKey);
          return;
        }
      }
      setPolygonVerts([...verts, [e.lngLat.lng, e.lngLat.lat]]);
    };
    const onDblClick = (e: maplibregl.MapMouseEvent) => {
      if (polygonVertsRef.current.length < 3) return;
      e.preventDefault();
      closePolygon((e.originalEvent as MouseEvent).shiftKey);
    };
    const onMouseMove = (e: maplibregl.MapMouseEvent) => {
      setPolygonCursor([e.point.x, e.point.y]);
    };
    const onMouseLeave = () => setPolygonCursor(null);
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setPolygonVerts([]);
      } else if (ev.key === 'Enter') {
        closePolygon(ev.shiftKey);
      }
    };

    m.on('click', onClick);
    m.on('dblclick', onDblClick);
    m.on('mousemove', onMouseMove);
    // 'mouseout' is the map-level canvas-exit event; 'mouseleave'
    // only fires for layer-scoped listeners (see the popup effect).
    m.on('mouseout', onMouseLeave);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      m.off('click', onClick);
      m.off('dblclick', onDblClick);
      m.off('mousemove', onMouseMove);
      m.off('mouseout', onMouseLeave);
      m.doubleClickZoom.enable();
      window.removeEventListener('keydown', onKeyDown);
      setPolygonVerts([]);
      setPolygonCursor(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectTool]);

  // Tool-cursor bridge. Each select tool gets a cursor cut from its
  // toolbar icon so authors always know which mode they're in just
  // by looking at the pointer. Applied as a data-URI SVG cursor on
  // the MapLibre canvas; off-mode restores whatever the canvas was
  // doing (pointer on feature hover, grab during pan).
  useEffect(() => {
    const m = mapRef.current;
    if (!m) return;
    const canvas = m.getCanvas();
    const prev = canvas.style.cursor;
    canvas.style.cursor = toolCursor(selectTool);
    return () => {
      canvas.style.cursor = prev;
    };
  }, [selectTool]);

  // Freehand lasso tool. Mouse-down starts the stroke, move appends
  // lng/lat points, mouseup closes the loop and runs the polygon
  // selection (same centroid-based filter). Like rectangle we
  // disable pan so drag is unambiguously the lasso gesture.
  useEffect(() => {
    const m = mapRef.current;
    if (!m) return;
    if (selectTool !== 'lasso') return;

    m.dragPan.disable();
    m.boxZoom.disable();
    const canvas = m.getCanvas();

    let drawing = false;

    const onMouseDown = (ev: MouseEvent) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      drawing = true;
      const rect = canvas.getBoundingClientRect();
      const px = ev.clientX - rect.left;
      const py = ev.clientY - rect.top;
      const ll = m.unproject([px, py]);
      setLassoPoints([[ll.lng, ll.lat]]);
    };
    const onMouseMove = (ev: MouseEvent) => {
      if (!drawing) return;
      const rect = canvas.getBoundingClientRect();
      const px = ev.clientX - rect.left;
      const py = ev.clientY - rect.top;
      const ll = m.unproject([px, py]);
      // Throttle point count: skip points closer than ~2 px to the
      // last one so the path stays smooth without exploding state
      // on fast drags.
      const last = lassoPointsRef.current[lassoPointsRef.current.length - 1];
      if (last) {
        const lp = m.project(last);
        const dx = lp.x - px;
        const dy = lp.y - py;
        if (dx * dx + dy * dy < 4) return;
      }
      setLassoPoints([...lassoPointsRef.current, [ll.lng, ll.lat]]);
    };
    const onMouseUp = (ev: MouseEvent) => {
      if (!drawing) return;
      drawing = false;
      const pts = lassoPointsRef.current;
      setLassoPoints([]);
      if (pts.length < 3) return;
      const picked = collectFeaturesInPolygon(m, layersRef.current, pts);
      applyShiftOrReplace(picked, ev.shiftKey);
    };

    canvas.addEventListener('mousedown', onMouseDown);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      canvas.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      m.dragPan.enable();
      m.boxZoom.enable();
      setLassoPoints([]);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectTool]);

  // Helper: either replace the selection wholesale (plain click) or
  // merge into it (shift click). Used by both rectangle and polygon
  // closers so modifier handling stays consistent.
  function applyShiftOrReplace(
    picked: Record<string, Set<number | string>>,
    shift: boolean,
  ): void {
    if (!shift) {
      onSelectionChangeRef.current(picked);
      return;
    }
    const merged = { ...selectionRef.current };
    for (const [lid, ids] of Object.entries(picked)) {
      const cur = merged[lid] ?? new Set<number | string>();
      const next = new Set<number | string>(cur);
      for (const id of ids) next.add(id);
      merged[lid] = next;
    }
    onSelectionChangeRef.current(merged);
  }

  // Camera sync: only push external camera changes into MapLibre, don't
  // fight the user's pan/zoom gestures.
  const externalCamera = useMemo(
    () => ({
      center: map.center,
      zoom: map.zoom,
      bearing: map.bearing,
      pitch: map.pitch,
    }),
    [map.center, map.zoom, map.bearing, map.pitch],
  );
  useEffect(() => {
    const m = mapRef.current;
    if (!m) return;
    const c = m.getCenter();
    const sameCenter =
      Math.abs(c.lng - externalCamera.center[0]) < 1e-9 &&
      Math.abs(c.lat - externalCamera.center[1]) < 1e-9;
    if (
      sameCenter &&
      m.getZoom() === externalCamera.zoom &&
      m.getBearing() === externalCamera.bearing &&
      m.getPitch() === externalCamera.pitch
    ) {
      return;
    }
    // Reset: programmatic moves shouldn't echo as user changes.
    m.jumpTo({
      center: externalCamera.center,
      zoom: externalCamera.zoom,
      bearing: externalCamera.bearing,
      pitch: externalCamera.pitch,
    });
  }, [externalCamera]);

  // Compute projected pixel positions for the in-progress polygon so
  // the SVG overlay can render vertex handles + the closing edge.
  // Depends on projectTick so camera moves repaint the vertices at
  // their new screen positions.
  const projectedVerts = useMemo(() => {
    const m = mapRef.current;
    if (!m) return [] as Array<{ x: number; y: number }>;
    return polygonVerts.map((v) => m.project(v));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [polygonVerts, projectTick]);
  const firstVertHover =
    polygonCursor && projectedVerts.length >= 3
      ? (() => {
          const f = projectedVerts[0]!;
          const dx = f.x - polygonCursor[0];
          const dy = f.y - polygonCursor[1];
          return dx * dx + dy * dy < 12 * 12;
        })()
      : false;

  return (
    <div className="relative h-full w-full" data-feature-panel-open={panelTarget ? 'true' : undefined}>
      <div
        ref={containerRef}
        className="h-full w-full overflow-hidden rounded-lg border border-border shadow-card"
      />
      {panelTarget ? (
        <FeaturePanel
          target={panelTarget}
          canEdit={
            !!popupEditLayerIds?.has(panelTarget.layer.id) &&
            panelTarget.layer.source.kind === 'data-layer' &&
            !!panelTarget.layer.source.layerKey
          }
          onEdit={() => {
            const target = panelTarget;
            setPanelTarget(null);
            onPopupEdit?.({ layerId: target.layer.id, featureId: target.featureId });
          }}
          onZoom={() => {
            const m = mapRef.current;
            if (m) {
              // The panel covers the left 350px (plus its margin) on a desktop and the lower 72% on a phone, so the
              // feature is centered in what is left.
              const desktop = window.matchMedia('(min-width: 768px)').matches;
              // An offset moves the target for this one move only; padding would stay on the camera after the panel closes.
              const offset: [number, number] = desktop
                ? [362 / 2, 0]
                : [0, -Math.round(m.getContainer().clientHeight * 0.72) / 2];
              m.easeTo({ center: panelTarget.lngLat, zoom: Math.max(m.getZoom(), 17), offset });
            }
          }}
          onClose={() => setPanelTarget(null)}
        />
      ) : null}
      {tilesCapped ? (
        <div
          role="status"
          data-testid="map-dense-tiles-chip"
          className="pointer-events-none absolute left-1/2 top-3 -translate-x-1/2 rounded-full border border-border bg-surface-1 px-3 py-1 text-xs text-muted shadow-card"
        >
          {t('mapDenseTiles.zoomIn', undefined, locale)}
        </div>
      ) : null}
      {/* Rectangle drag overlay. Rendered only while an active drag
          is happening so it doesn't catch pointer events otherwise. */}
      {rectDrag ? (
        <div
          className="pointer-events-none absolute rounded-sm border-2 border-accent bg-accent/10"
          style={{
            left: Math.min(rectDrag.startX, rectDrag.curX),
            top: Math.min(rectDrag.startY, rectDrag.curY),
            width: Math.abs(rectDrag.curX - rectDrag.startX),
            height: Math.abs(rectDrag.curY - rectDrag.startY),
          }}
        />
      ) : null}
      {/* Polygon in-progress overlay. Vertices are re-projected on
          every camera move via projectTick so they stay anchored to
          the map. A rubber-band edge tracks the cursor until the
          polygon closes. */}
      {/* Lasso in-progress path. Uses the same project-on-render
          trick as polygon so the path stays anchored to the map
          while drawing. */}
      {lassoPoints.length > 1 ? (
        <svg className="pointer-events-none absolute inset-0 h-full w-full">
          <polyline
            points={lassoPoints
              .map((p) => {
                const xy = mapRef.current?.project(p);
                return xy ? `${xy.x},${xy.y}` : '';
              })
              .filter(Boolean)
              .join(' ')}
            fill="rgba(37,99,235,0.08)"
            stroke="hsl(var(--accent))"
            strokeWidth={2}
            strokeLinejoin="round"
          />
        </svg>
      ) : null}
      {polygonVerts.length > 0 ? (
        <svg
          className="pointer-events-none absolute inset-0 h-full w-full"
          viewBox={undefined}
        >
          {/* Edge path including rubber-band to cursor */}
          <polyline
            points={[
              ...projectedVerts.map((p) => `${p.x},${p.y}`),
              polygonCursor ? `${polygonCursor[0]},${polygonCursor[1]}` : '',
            ]
              .filter(Boolean)
              .join(' ')}
            fill="none"
            stroke="hsl(var(--accent))"
            strokeWidth={2}
            strokeDasharray="4 3"
          />
          {/* Closing segment preview when the cursor nears the first vertex */}
          {firstVertHover && polygonCursor ? (
            <line
              x1={polygonCursor[0]}
              y1={polygonCursor[1]}
              x2={projectedVerts[0]!.x}
              y2={projectedVerts[0]!.y}
              stroke="hsl(var(--accent))"
              strokeWidth={2}
            />
          ) : null}
          {projectedVerts.map((p, i) => (
            <circle
              key={i}
              cx={p.x}
              cy={p.y}
              r={i === 0 && firstVertHover ? 7 : 4}
              fill={i === 0 && firstVertHover ? 'hsl(var(--accent))' : 'white'}
              stroke="hsl(var(--accent))"
              strokeWidth={2}
            />
          ))}
        </svg>
      ) : null}
    </div>
  );
});

/**
 * Per-map in-flight guard for loadAllIcons. MapLibre's `styledata`
 * event fires many times during a basemap load and each fire used
 * to spawn a concurrent loadAllIcons; with hasImage() returning
 * false during that window, every concurrent call rasterized every
 * icon, producing thousands of redundant Blob -> ObjectURL ->
 * Image -> canvas trips that pegged the main thread for tens of
 * seconds (visible as a flood of blob:http://... GETs in dev tools).
 *
 * WeakMap keys on the map instance so multiple maps in the same
 * page (e.g. data_layer preview thumbnails alongside the editor)
 * don't share state. Cleared automatically when the map is GC'd.
 */
const iconsInFlight = new WeakMap<maplibregl.Map, boolean>();

/**
 * Register every bundled icon (plain + SDF variant) with the map.
 * Idempotent via `hasImage` checks: caller is free to invoke this
 * on every basemap swap or style event without risking duplicates.
 * Failures are per-icon and silent so one bad SVG doesn't kill the
 * whole batch. Module-scoped so the init useEffect and the basemap
 * swap share a single implementation.
 *
 * Two short-circuits keep this cheap on hot paths:
 *   1. If a load is already in flight for this map, return
 *      immediately. Concurrent callers piggyback off the in-flight
 *      run instead of doing their own redundant rasterising.
 *   2. If every icon is already registered, return without firing
 *      Promise.all. styledata events post-load fall through this
 *      path so they cost only one Object.keys + N hasImage checks.
 */
/**
 * `m.hasImage(id)`, or true once the map has no style: it was removed
 * (the component unmounted) or a basemap swap is between styles.
 *
 * Icon loading awaits rasterising, SDF building and fetches between
 * these checks, and the map can go away in the meantime. hasImage then
 * reads `style.getImage` off an undefined style and throws ("Cannot
 * read properties of undefined (reading 'getImage')"). Answering true
 * makes every remaining step skip its addImage, so a late load just
 * stops; the next styledata pass reloads icons on the new style.
 */
function hasImageOrGone(m: maplibregl.Map, id: string): boolean {
  if (!m.style) return true;
  return m.hasImage(id);
}

/**
 * Returns whether any icon registration WORK happened. Callers use
 * this to decide whether a re-sync is needed; the fast path (all
 * registered already) must return false or the caller's tick bump
 * loops forever through the styledata events the re-sync emits.
 */
async function loadAllIcons(m: maplibregl.Map): Promise<boolean> {
  if (iconsInFlight.get(m)) return false;
  // Fast path: every icon is already registered. Avoids the
  // Promise.all + per-icon try/catch overhead on every styledata
  // tick after the initial load.
  // A bundled icon that failed to rasterise once is not retried: it
  // would miss this fast path forever, and each retry re-ran the sync
  // whose styledata events call back in here.
  const failed = iconsFailed.get(m);
  let allLoaded = true;
  for (const name of Object.keys(MAP_ICONS)) {
    if (failed?.has(name)) continue;
    if (!hasImageOrGone(m, iconImageId(name)) || !hasImageOrGone(m, iconSdfImageId(name))) {
      allLoaded = false;
      break;
    }
  }
  if (allLoaded) return false;
  iconsInFlight.set(m, true);
  try {
    // Report work only when an image was actually registered.
    return (await loadAllIconsImpl(m)) > 0;
  } finally {
    iconsInFlight.delete(m);
  }
}

/**
 * True while an icon is expected to register soon: a bundled icon that
 * has not failed, or an uploaded icon while the upload list is still
 * being read. False once it is registered, failed, or unknown (a name
 * that is neither bundled nor uploaded keeps the circles).
 */
function iconLoading(m: maplibregl.Map, name: string | null | undefined): boolean {
  if (!name) return false;
  if (hasImageOrGone(m, iconImageId(name))) return false;
  if (Object.prototype.hasOwnProperty.call(MAP_ICONS, name)) {
    return !iconsFailed.get(m)?.has(name);
  }
  if (name.startsWith('upload:')) {
    if (uploadsSettled.get(m) === true) return false;
    uploadsHeld.add(m);
    return true;
  }
  return false;
}

/**
 * True while any icon the layer's point style or its category overrides
 * names is still loading. The layer then draws nothing: circles first and
 * baked markers a moment later, or the layer's own icon for a category
 * whose icon has not arrived, read as a flash.
 */
function layerIconsLoading(
  m: maplibregl.Map,
  layer: MapLayer,
  layerIconName: string | null | undefined,
): boolean {
  if (iconLoading(m, layerIconName)) return true;
  const r = layerRendererOrDefault(layer);
  if (r.kind !== 'unique-values') return false;
  return r.categories.some((c) => iconLoading(m, c.iconName));
}

/** Per map: true once the uploaded icon list has been read (or failed). */
const uploadsSettled = new WeakMap<maplibregl.Map, boolean>();
/** Maps with a layer held back for uploaded icons, which need a re-sync when the read ends. */
const uploadsHeld = new WeakSet<maplibregl.Map>();

/** Bundled icon names that failed to rasterise, per map. */
const iconsFailed = new WeakMap<maplibregl.Map, Set<string>>();

function noteIconFailed(m: maplibregl.Map, name: string): void {
  let set = iconsFailed.get(m);
  if (!set) {
    set = new Set();
    iconsFailed.set(m, set);
  }
  set.add(name);
}

/** Registers what is missing; returns how many images it added. */
async function loadAllIconsImpl(m: maplibregl.Map): Promise<number> {
  uploadsSettled.set(m, false);
  let added = 0;
  try {
    added = await loadAllIconsWork(m);
  } finally {
    // Read or failed, uploaded icons stop holding their layers back.
    uploadsSettled.set(m, true);
  }
  // The caller re-syncs layers on a non-zero count. A layer that waited
  // for uploads needs that even when nothing was added (a failed read
  // lets its circles through). Only a waiting layer asks for it, so the
  // styledata events the re-sync causes do not loop.
  return added + (uploadsHeld.delete(m) ? 1 : 0);
}

async function loadAllIconsWork(m: maplibregl.Map): Promise<number> {
  let added = 0;
  // Bundled lucide-derived icons (#73).
  await Promise.all(
    Object.keys(MAP_ICONS).map(async (name) => {
      const plainId = iconImageId(name);
      const sdfId = iconSdfImageId(name);
      if (!hasImageOrGone(m, plainId)) {
        try {
          const svg = renderIconSvg(name);
          if (svg) {
            const img = await rasterizeSvgIcon(svg);
            if (!hasImageOrGone(m, plainId)) {
              added += 1;
              m.addImage(plainId, img, { pixelRatio: ICON_IMAGE_PIXEL_RATIO });
            }
          }
        } catch {
          noteIconFailed(m, name);
        }
      }
      if (!hasImageOrGone(m, sdfId)) {
        try {
          const svg = renderIconSvgForSdf(name);
          if (svg) {
            const sdf = await svgToSdf(svg);
            if (!hasImageOrGone(m, sdfId)) {
              added += 1;
              m.addImage(sdfId, sdf, {
                pixelRatio: ICON_IMAGE_PIXEL_RATIO,
                sdf: true,
              });
            }
          }
        } catch {
          noteIconFailed(m, name);
        }
      }
    }),
  );
  // User-uploaded icons (#73, #686). The picker stores
  // `upload:<storageKey>` in the layer style; the renderer fetches
  // the stored file from the per-org map-icons list and rasterizes it
  // into the same square box as the bundled glyphs. SVG uploads get a
  // plain and an SDF variant. PNG uploads (JPEG is re-encoded to PNG
  // on the server) get only the plain variant, because a photo or a
  // colored logo cannot be tinted; the layer code falls back to the
  // plain image for them. Done after the bundled pass so a slow
  // upload list doesn't delay the always-cached bundled icons.
  try {
    const resp = await fetch('/api/portal/map-icons');
    if (!resp.ok) return added;
    const rows = (await resp.json()) as Array<{
      storageKey: string;
      storageUrl: string;
    }>;
    await Promise.all(
      rows.map(async (row) => {
        const refName = `upload:${row.storageKey}`;
        const plainId = iconImageId(refName);
        const sdfId = iconSdfImageId(refName);
        const raster = isRasterIconRef(refName);
        if (hasImageOrGone(m, plainId) && (raster || hasImageOrGone(m, sdfId))) return;
        try {
          const fileResp = await fetch(row.storageUrl, { cache: 'no-store' });
          if (!fileResp.ok) return;
          if (raster) {
            const img = await rasterizeBitmapIcon(await fileResp.blob());
            if (!hasImageOrGone(m, plainId)) {
              added += 1;
              m.addImage(plainId, img, { pixelRatio: ICON_IMAGE_PIXEL_RATIO });
            }
            return;
          }
          const svgText = await fileResp.text();
          if (!hasImageOrGone(m, plainId)) {
            const img = await rasterizeSvgIcon(svgText);
            if (!hasImageOrGone(m, plainId)) {
              added += 1;
              m.addImage(plainId, img, { pixelRatio: ICON_IMAGE_PIXEL_RATIO });
            }
          }
          if (!hasImageOrGone(m, sdfId)) {
            // SVGs uploaded as inline color don't tint cleanly
            // when SDF-rendered; the renderer falls back to the
            // plain image when SDF isn't available. We still
            // generate one so iconTint works for icons that
            // were authored with currentColor strokes.
            const sdf = await svgToSdf(svgText);
            if (!hasImageOrGone(m, sdfId)) {
              added += 1;
              m.addImage(sdfId, sdf, {
                pixelRatio: ICON_IMAGE_PIXEL_RATIO,
                sdf: true,
              });
            }
          }
        } catch {
          /* non-fatal; missing icon falls through to circle */
        }
      }),
    );
  } catch {
    /* non-fatal */
  }
  return added;
}

/**
 * Shallow property-match. Used only for search highlight fallback
 * where feature ids aren't stable across fetches. We compare the
 * stringified primitives of the subset we care about (search result
 * carries the exact properties the result was built from).
 */
function propertiesMatch(
  a: Record<string, unknown> | null | undefined,
  b: Record<string, unknown>,
): boolean {
  if (!a) return false;
  for (const [k, v] of Object.entries(b)) {
    if (v === undefined || v === null) continue;
    if (String(a[k]) !== String(v)) return false;
  }
  return true;
}

/**
 * Apply a single-feature click to the current selection with modifier
 * keys honored.
 *
 *   - No modifiers, miss: clear all layers (drags the "click empty
 *     space to deselect" convention from most GIS apps).
 *   - No modifiers, hit:  replace selection with just this feature.
 *   - Shift + hit:        add this feature to existing selection.
 *   - Ctrl/Cmd + hit:     toggle this feature in/out of selection.
 *
 * Pure function that dispatches via the caller's `apply` callback.
 * Placed at module scope so the canvas's click handler can stay tiny.
 */
function applySelectionMutation({
  current,
  hit,
  mods,
  apply,
}: {
  current: Record<string, Set<number | string>>;
  layers: MapLayer[];
  hit: { layerId: string; featureId: number | string } | null;
  mods: { shift: boolean; meta: boolean };
  apply: (next: Record<string, Set<number | string>>) => void;
}): void {
  if (!hit) {
    if (!mods.shift && !mods.meta) apply({});
    return;
  }
  const { layerId, featureId } = hit;
  const cur = current[layerId] ?? new Set<number | string>();
  if (mods.meta) {
    const set = new Set<number | string>(cur);
    if (set.has(featureId)) set.delete(featureId);
    else set.add(featureId);
    const next = { ...current };
    if (set.size === 0) delete next[layerId];
    else next[layerId] = set;
    apply(next);
    return;
  }
  if (mods.shift) {
    const next = { ...current };
    next[layerId] = new Set<number | string>([...cur, featureId]);
    apply(next);
    return;
  }
  apply({ [layerId]: new Set<number | string>([featureId]) });
}

/**
 * Ask MapLibre which features intersect a pixel bbox, then group the
 * hits by MapLayer id. Skips layers whose `interactions.selectable`
 * is explicitly false. Feature ids come from the source's generateId
 * setting: matches the indexes the attribute table uses.
 */
/**
 * Layers the drag-select tools may pick from: selectable, and not
 * narrowed to view-only for this viewer. Click-select, hover and
 * popups already skip `effective.query === false` layers; the box,
 * polygon and lasso tools did not, so they selected features the
 * viewer could not click.
 */
function selectableQueryableLayers(layers: MapLayer[]): MapLayer[] {
  return layers.filter(
    (l) =>
      l.interactions.selectable !== false &&
      (l.effective === undefined || l.effective.query !== false),
  );
}

function collectFeaturesInBbox(
  m: maplibregl.Map,
  layers: MapLayer[],
  bbox: [[number, number], [number, number]],
): Record<string, Set<number | string>> {
  const wanted = selectableQueryableLayers(layers).flatMap((l) =>
    overlayLayerIds(l.id),
  );
  // Guard against getStyle() returning undefined during style transitions.
  const style = m.getStyle();
  if (!style) return {};
  const existing = new Set((style.layers ?? []).map((sl) => sl.id));
  const mapLayerIds = wanted.filter((id) => existing.has(id));
  const hits = m.queryRenderedFeatures(bbox, { layers: mapLayerIds });
  return hitsByLayer(hits, layers);
}

/**
 * Pick features whose geometry centroid lies inside a polygon (vertex
 * list is lng/lat). We bbox-query MapLibre first to narrow the
 * candidate set, then ray-cast each candidate's centroid. Using the
 * centroid is a deliberate simplification: it doesn't distinguish a
 * feature straddling the polygon's edge from one fully inside, but
 * it lands within a few percent of the right answer on typical
 * parcel/building datasets and keeps us out of the turf.js size
 * budget. Swap in a real intersection test when the inaccuracy bites.
 */
function collectFeaturesInPolygon(
  m: maplibregl.Map,
  layers: MapLayer[],
  polygon: Array<[number, number]>,
): Record<string, Set<number | string>> {
  if (polygon.length < 3) return {};
  // Project every vertex and take the pixel box around them. Projecting
  // only the two corners of the lng/lat box is the screen box only when
  // the map is neither rotated nor pitched; rotated, the two points can
  // land almost on one vertical line and the query box collapses.
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const vertex of polygon) {
    const p = m.project(vertex);
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const bbox: [[number, number], [number, number]] = [
    [minX, minY],
    [maxX, maxY],
  ];
  const wanted = selectableQueryableLayers(layers).flatMap((l) =>
    overlayLayerIds(l.id),
  );
  // Guard against getStyle() returning undefined during style transitions.
  const style = m.getStyle();
  if (!style) return {};
  const existing = new Set((style.layers ?? []).map((sl) => sl.id));
  const mapLayerIds = wanted.filter((id) => existing.has(id));
  const hits = m.queryRenderedFeatures(bbox, { layers: mapLayerIds });
  const filtered = hits.filter((h) => {
    const c = geometryCentroid(h.geometry);
    return c !== null && pointInRing(c, polygon);
  });
  return hitsByLayer(filtered, layers);
}

function hitsByLayer(
  hits: maplibregl.MapGeoJSONFeature[],
  layers: MapLayer[],
): Record<string, Set<number | string>> {
  const result: Record<string, Set<number | string>> = {};
  for (const hit of hits) {
    if (hit.id === undefined || hit.id === null) continue;
    const layer = layers.find((l) =>
      overlayLayerIds(l.id).includes(hit.layer.id),
    );
    if (!layer || layer.interactions.selectable === false) continue;
    // #318: hit.id is a number for generateId sources and a string
    // (UUID) for v3 promoteId sources. Pass it through; setFeatureState
    // accepts string | number directly.
    const fid: number | string =
      typeof hit.id === 'number' || typeof hit.id === 'string'
        ? hit.id
        : Number(hit.id);
    if (typeof fid === 'number' && !Number.isFinite(fid)) continue;
    const set = result[layer.id] ?? new Set<number | string>();
    set.add(fid);
    result[layer.id] = set;
  }
  return result;
}

/**
 * Classic ray-casting point-in-polygon. Polygon is a flat vertex
 * ring (no holes for now: selection polygons are user-drawn, always
 * simple). 1e-12 epsilon avoids divide-by-zero on horizontal edges.
 */
function pointInRing(
  pt: [number, number],
  ring: Array<[number, number]>,
): boolean {
  const [x, y] = pt;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    const intersect =
      yi > y !== yj > y &&
      x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Cheap geometry centroid: bbox mid for anything that isn't a Point.
 * Not a true geometric centroid, but the tradeoff is consistency
 * across geometry types and a tiny constant-time pass per feature.
 */
function geometryCentroid(
  geom: GeoJSON.Geometry | null | undefined,
): [number, number] | null {
  if (!geom) return null;
  if (geom.type === 'Point') {
    const [x, y] = geom.coordinates as number[];
    return typeof x === 'number' && typeof y === 'number' ? [x, y] : null;
  }
  const all: Array<[number, number]> = [];
  const visit = (v: unknown): void => {
    if (Array.isArray(v)) {
      if (
        v.length >= 2 &&
        typeof v[0] === 'number' &&
        typeof v[1] === 'number'
      ) {
        all.push([v[0] as number, v[1] as number]);
      } else {
        for (const c of v) visit(c);
      }
    }
  };
  if ('coordinates' in geom) visit(geom.coordinates);
  if (all.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of all) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return [(minX + maxX) / 2, (minY + maxY) / 2];
}

/** Ids of the MapLibre style-layers this MapLayer may contribute. */
function overlayLayerIds(layerId: string): string[] {
  return [
    `gg:${layerId}-fill`,
    `gg:${layerId}-poly-line`,
    `gg:${layerId}-line`,
    // #686: the marker background is part of the point, so a click
    // on it selects the feature like a click on the icon does.
    `gg:${layerId}-icon-bg`,
    `gg:${layerId}-icon-halo`,
    `gg:${layerId}-circle`,
    `gg:${layerId}-label`,
    `gg:${layerId}-label-pt`,
  ];
}

/**
 * Cursor definitions for each select tool. Each entry is an inline
 * SVG + the (x, y) hot-spot in SVG pixel coords. Rendered as a
 * data-URI cursor so the browser handles the rest: no asset files,
 * no preload timing. Cursor size is capped at 24px which is the
 * largest all major browsers render reliably.
 *
 * White fill + black stroke makes the cursor readable on both light
 * (positron) and dark (carto-dark) basemaps without a backdrop.
 */
const TOOL_CURSORS: Record<
  Exclude<SelectToolMode, 'off'>,
  { svg: string; hx: number; hy: number }
> = {
  click: {
    svg: `<svg xmlns='http://www.w3.org/2000/svg' width='24' height='24' viewBox='0 0 24 24' fill='white' stroke='black' stroke-width='1.5' stroke-linejoin='round'><path d='M4 2 L4 18 L8 14 L11 21 L13.5 20 L10.5 13 L16 13 Z'/></svg>`,
    hx: 4,
    hy: 2,
  },
  rectangle: {
    svg: `<svg xmlns='http://www.w3.org/2000/svg' width='24' height='24' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round'><rect x='4' y='4' width='16' height='16' stroke-dasharray='3 2' fill='white'/><line x1='12' y1='9' x2='12' y2='15' stroke='black'/><line x1='9' y1='12' x2='15' y2='12' stroke='black'/></svg>`,
    hx: 12,
    hy: 12,
  },
  polygon: {
    svg: `<svg xmlns='http://www.w3.org/2000/svg' width='24' height='24' viewBox='0 0 24 24' fill='white' stroke='black' stroke-width='2' stroke-linejoin='round'><polygon points='12,3 22,10 18,21 6,21 2,10' stroke-dasharray='3 2'/><circle cx='12' cy='12' r='1.5' fill='black'/></svg>`,
    hx: 12,
    hy: 12,
  },
  lasso: {
    svg: `<svg xmlns='http://www.w3.org/2000/svg' width='24' height='24' viewBox='0 0 24 24' fill='white' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M5 18 C 4 6 20 4 20 13 Q 20 20 13 19 Q 5 18 8 12'/><circle cx='5' cy='18' r='1.5' fill='black'/></svg>`,
    hx: 5,
    hy: 18,
  },
};

function toolCursor(mode: SelectToolMode): string {
  if (mode === 'off') return '';
  const def = TOOL_CURSORS[mode];
  const encoded = encodeURIComponent(def.svg).replace(/'/g, '%27');
  return `url("data:image/svg+xml;utf8,${encoded}") ${def.hx} ${def.hy}, crosshair`;
}

/** Owned exclusively by the terrain effect; see #186 note there. */
const TERRAIN_SOURCE_ID = 'gg-terrain-dem';

/**
 * "Getting the 3D ground ready..." chip (#186 follow-up). Reading
 * the elevation file's first tiles takes real time (tens of seconds
 * for a large survey, and again after every basemap switch since
 * setStyle rebuilds terrain), during which the map renders black
 * with no feedback (user report). Same visual pattern as the point
 * cloud loading chip; hidden when the map settles or after a
 * safety window.
 */
const terrainChips = new WeakMap<
  maplibregl.Map,
  { el: HTMLDivElement; cleanup: () => void }
>();

function documentLocale(): SupportedLocale {
  const lang = document.documentElement.lang;
  if (
    lang === 'es' ||
    lang === 'fr' ||
    lang === 'de' ||
    lang === 'pt-BR'
  ) {
    return lang;
  }
  return DEFAULT_LOCALE;
}

function showTerrainChip(m: maplibregl.Map): void {
  if (terrainChips.has(m)) return;
  const el = document.createElement('div');
  el.className =
    'pointer-events-none absolute bottom-8 left-1/2 z-10 -translate-x-1/2 rounded-full border border-border bg-surface-1/95 px-3 py-1.5 text-xs text-ink-1 shadow-raised backdrop-blur-xs';
  el.setAttribute('role', 'status');
  el.textContent = t(
    'mapLayerPanel.terrain.gettingReady',
    undefined,
    documentLocale(),
  );
  m.getContainer().appendChild(el);
  const hide = () => hideTerrainChip(m);
  m.once('idle', hide);
  const timer = window.setTimeout(hide, 45000);
  terrainChips.set(m, {
    el,
    cleanup: () => {
      m.off('idle', hide);
      window.clearTimeout(timer);
    },
  });
}

function hideTerrainChip(m: maplibregl.Map): void {
  const entry = terrainChips.get(m);
  if (!entry) return;
  terrainChips.delete(m);
  entry.cleanup();
  entry.el.remove();
}

/**
 * Apply or clear 3D terrain (#186, #211). Idempotent; also called
 * from the basemap-swap path because setStyle wipes sources and
 * terrain.
 *
 * #211: the terrain setting is an ordered elevation stack. A single
 * entry keeps the original client-side path (the cog protocol's
 * #dem mode turns the elevation COG into terrain tiles in the
 * browser, costing the server nothing). Two or more entries switch
 * the source to the server's elevation-mosaic endpoint, which
 * composes the stack per pixel (first entry wins, nodata falls
 * through) into terrarium tiles; one mesh per map is a MapLibre
 * constraint, the mosaic is how several DEMs share it. The stack
 * ids ride in the tile URL, so any stack edit changes the URL and
 * busts both MapLibre's and the browser's tile caches naturally.
 */
function applyTerrain(
  m: maplibregl.Map,
  terrain: MapData['terrain'] | undefined,
): void {
  try {
    // Legacy single-source maps behave as a stack of one; the
    // settings UI keeps itemId/tileUrl mirrored to stack[0].
    // `enabled: false` renders flat while PRESERVING the stack
    // (user feedback: peeking at 2D must not wipe the ordering);
    // absent means on.
    const stack =
      terrain?.enabled === false
        ? []
        : terrain?.stack && terrain.stack.length > 0
          ? terrain.stack
          : terrain?.tileUrl
            ? [{ itemId: terrain.itemId, tileUrl: terrain.tileUrl }]
            : [];
    if (stack.length > 0) {
      let signature: string;
      let desired: maplibregl.SourceSpecification;
      if (stack.length === 1) {
        const demUrl = `${isUnsafeApiUrl(stack[0]!.tileUrl) ? '' : stack[0]!.tileUrl}#dem`;
        signature = demUrl;
        desired = { type: 'raster-dem', url: demUrl, tileSize: 256 };
      } else {
        const ids = stack.map((e) => pathId(e.itemId)).join(',');
        const tileUrl = `/api/portal/elevation-mosaic/{z}/{x}/{y}.png?stack=${ids}`;
        signature = tileUrl;
        // Beyond the finest stamped native zoom MapLibre upscales
        // parent tiles itself instead of asking the server to
        // upsample; entries without a stamped maxZoom leave the
        // source unclamped.
        const known = stack
          .map((e) => ('maxZoom' in e ? e.maxZoom : undefined))
          .filter((v): v is number => typeof v === 'number');
        desired = {
          type: 'raster-dem',
          tiles: [tileUrl],
          encoding: 'terrarium',
          tileSize: 256,
          ...(known.length === stack.length && known.length > 0
            ? { maxzoom: Math.max(...known) }
            : {}),
        };
      }
      const existing = m.getSource(TERRAIN_SOURCE_ID) as
        | maplibregl.RasterDEMTileSource
        | undefined;
      // A different stack must rebuild the source: keeping the old
      // source and only updating exaggeration leaves MapLibre
      // silently rendering the previous stack's tiles. The source's
      // own url / tile template is the ground truth for what is
      // currently applied.
      const existingSignature = existing
        ? (existing.url ?? existing.tiles?.[0])
        : undefined;
      if (existing && existingSignature !== signature) {
        m.setTerrain(null);
        m.removeSource(TERRAIN_SOURCE_ID);
      }
      const fresh = !m.getSource(TERRAIN_SOURCE_ID);
      if (fresh) {
        m.addSource(TERRAIN_SOURCE_ID, desired);
      }
      m.setTerrain({
        source: TERRAIN_SOURCE_ID,
        exaggeration: terrain?.exaggeration ?? 1,
      });
      if (fresh) showTerrainChip(m);
    } else {
      hideTerrainChip(m);
      if (m.getTerrain()) m.setTerrain(null);
      if (m.getSource(TERRAIN_SOURCE_ID)) {
        m.removeSource(TERRAIN_SOURCE_ID);
      }
    }
  } catch (err) {
    // Terrain is an enhancement; a failure must never take down the
    // 2D map.
    console.warn('terrain apply failed', err);
  }
}

/**
 * Whether the map's STYLESHEET is parsed and safe to mutate with
 * addSource / addLayer / removeLayer. Deliberately NOT
 * m.isStyleLoaded(): that also waits for every source's TILES, and a
 * hung or rate-limited tile (e.g. the public OSM basemap returning
 * 504s under load) keeps it false indefinitely -- which froze every
 * layer add / remove / visibility toggle until a page reload (user
 * report: "additional layers do not draw"). Style mutations only
 * need the style object ready; tiles can keep streaming. The field
 * is private but has been stable across MapLibre majors, hence the
 * narrow cast.
 */
function styleSheetReady(m: maplibregl.Map): boolean {
  return Boolean(
    (m as unknown as { style?: { _loaded?: boolean } }).style?._loaded,
  );
}

/**
 * Canonical MVT tile URL template for a data-layer source, with the
 * clip boundary and bitemporal `at` params baked in.
 *
 * #87: MVT URLs accept an `at` query string in addition to the
 * {z}/{x}/{y} template. MapLibre treats the whole string as the tile
 * URL template, so the query string just rides along on every
 * per-tile fetch. Building the URL here means every visible tile
 * asks for the engine's projection at that moment; MapLibre's cache
 * keys on the full URL so swapping `at` invalidates the cache
 * automatically.
 *
 * Shared by the keep-alive decision and the addSource call inside
 * syncOverlays so both always agree on what "the URL" is. If the two
 * drifted, keep-alive would either keep a source whose params
 * changed (stale data) or flush the tile cache it exists to protect.
 */
function dataLayerTileUrl(
  source: { itemId: string; layerKey?: string; via?: MapLayerVia },
  boundaryFilterItemId: string | null | undefined,
  mapClipBoundaryId: string | undefined,
  asOfTime: string | null | undefined,
  /**
   * The attribute fields this layer reads from its tiles (tileFieldRefs:
   * renderer, labels, filter, hover popup). An owner can trim the
   * fields a layer's tiles carry; the server always adds back the ones
   * named here, so this map's own styling keeps working. A layer with
   * no tile field setting ignores the param, so its tiles and cache
   * are unchanged. Changing the style's fields changes the URL, which
   * refetches the tiles with the new set, as it must.
   */
  include: string[] = [],
  /**
   * The layer's expression fields. The server computes them into the
   * tile as `expr.<name>` properties, which is what lets labels,
   * styling and popups use values a MapLibre expression cannot work
   * out (a related table's latest date, the nearest hydrant).
   */
  expressions?: MapLayerExpression[],
): string {
  const base = source.layerKey
    ? `/api/portal/items/${pathId(source.itemId)}/layers/${encodeURIComponent(source.layerKey)}/tile/{z}/{x}/{y}.mvt`
    : `/api/portal/items/${pathId(source.itemId)}/tile/{z}/{x}/{y}.mvt`;
  // #79: the per-layer boundary wins over the map-level clip so a
  // layer can opt into a tighter scope.
  const effectiveClip = boundaryFilterItemId ?? mapClipBoundaryId ?? null;
  const tileParams: string[] = [];
  if (effectiveClip) {
    tileParams.push(`clip=${encodeURIComponent(effectiveClip)}`);
  }
  if (asOfTime) {
    tileParams.push(`at=${encodeURIComponent(asOfTime)}`);
  }
  // A relate cannot be a MapLibre expression: it is a semi-join
  // against keys the tile does not carry. So it goes to the server
  // and lands in the URL, which means MapLibre re-fetches when the
  // relate changes. That is correct and it is also why only a
  // slow-moving scope belongs here; a reader's per-click filter stays
  // an expression over the tile already in cache.
  if (source.via) {
    tileParams.push(`via=${encodeURIComponent(JSON.stringify(source.via))}`);
  }
  if (include.length > 0) {
    tileParams.push(
      `${TILE_INCLUDE_PARAM}=${include.map(encodeURIComponent).join(',')}`,
    );
  }
  const expr = encodeTileExpressions(expressions);
  if (expr) tileParams.push(`expr=${expr}`);
  return tileParams.length > 0 ? `${base}?${tileParams.join('&')}` : base;
}

/**
 * Reconcile overlay sources + layers with the current layer list.
 * Stable identifiers keep the bookkeeping mechanical. Sources whose
 * data URL is unchanged this pass (raster tile, data-layer MVT,
 * geojson-url) survive with their tile / data caches intact and only
 * get in-place style-layer updates; everything else is torn down and
 * rebuilt.
 */
/** Baked marker image ids the current style uses, per map. */
const markerImagesInUse = new WeakMap<maplibregl.Map, Set<string>>();
/** Past this many categories the marker images are too many to bake. */
const MARKER_MAX_CATEGORIES = 64;

function syncOverlays(
  m: maplibregl.Map,
  layers: MapLayer[],
  hoveredRef: React.MutableRefObject<{ sourceId: string; featureId: string | number } | null>,
  /**
   * #79: optional map-level clip boundary that applies to every
   * data-layer source unless the layer carries its own
   * boundaryFilterItemId. UX-level scope only; the trust posture
   * lives on MapData.clipBoundaryId.
   */
  mapClipBoundaryId?: string,
  /**
   * #87: optional bitemporal "as of" timestamp.  When set, MVT
   * data-layer sources append `at=<ISO>` to every tile URL so the
   * engine returns the projection at that moment.  Undefined / null
   * = "now" (default).  The dep array on the calling effect also
   * includes asOfTime so swapping it triggers a full source rebuild
   * and MapLibre refetches tiles with the new URL.
   */
  asOfTime?: string | null,
  /**
   * #318 follow-up: the canvas's bookkeeping of which feature ids
   * currently carry `selected` feature-state. Rebuilding a source
   * here wipes MapLibre's feature-state while this ref still lists
   * the ids, so the diffing selection effect saw nothing to change
   * and the highlight silently vanished (toolbar count intact).
   * When passed, the tail of this function re-applies the selected
   * state on every source that exists after the rebuild.
   */
  appliedSelectionRef?: React.MutableRefObject<
    Record<string, Set<number | string>>
  >,
) {
  markerImagesInUse.set(m, new Set());
  // Remove previously-added overlay layers. Everything we own starts
  // with `gg:` so we can distinguish from basemap layers.
  //
  // #185 exception: raster tile sources survive the rebuild when the
  // same layer is still wanted with the same tile URL. Tearing one
  // down forces an async refetch of every visible tile, so a paint
  // change like the opacity slider never visibly settled (each tick
  // rebuilt the source and the tiles were still loading when the
  // next tick tore it down again). Surviving layers get repositioned
  // and re-painted in the add loop below.
  const keepTileUrl = new Map<string, string>();
  for (const l of layers) {
    if (l.visible && l.source.kind === 'tile') {
      keepTileUrl.set(`gg:${l.id}`, l.source.tileUrl);
    }
  }

  // Same idea for vector (MVT) data-layer sources and geojson-url
  // sources: rebuilding one flushes MapLibre's tile / data cache for
  // that source, so a paint-only change (the opacity slider, a color
  // pick) made the layer blank out and refetch every visible tile,
  // worst on county-scale MVT layers. A source survives the pass
  // when the layer is still visible, still wants the same source
  // type, and resolves to the same data URL (tiles template with
  // clip / time params baked in, or the geojson URL). Everything the
  // URL does NOT capture (paint, layout, client-side attribute
  // filters, zoom ranges, stacking order) is updated in place on the
  // surviving style layers in the add loop below.
  //
  // The canonical URL is stamped on the layer's `-fill` style layer
  // metadata at add time (mirroring the raster ggTileUrl pattern)
  // rather than read from the live source, because the live source
  // mutates underneath us: a GeoJSON source swaps its `data` to the
  // fetched FeatureCollection once loaded, and refreshLayerSource
  // appends a refresh serial to live MVT tile URLs after edits.
  //
  // Deliberately NOT kept: geojson-inline (an inline FC has no URL
  // identity), arcgis-rest / postgis-live (added empty and filled
  // imperatively by the moveend effects), and editor targets (their
  // live data is replaced by bbox fetches). Those keep the
  // rebuild-every-pass behavior.
  const keepDataUrl = new Map<
    string,
    { url: string; type: 'vector' | 'geojson'; key: string }
  >();
  for (const l of layers) {
    if (!l.visible) continue;
    if (
      l.source.kind === 'data-layer' &&
      !l.id.startsWith('editor-target:')
    ) {
      const url = dataLayerTileUrl(
        l.source,
        l.boundaryFilterItemId,
        mapClipBoundaryId,
        asOfTime,
        tileFieldRefs(l),
        l.expressions,
      );
      keepDataUrl.set(`gg:${l.id}`, {
        url,
        type: 'vector',
        key: dataLayerKeepKey(url, dataLayerSourceZoom(l.source)),
      });
    } else if (
      l.source.kind === 'geojson-url' &&
      !l.id.startsWith('editor-target:')
    ) {
      keepDataUrl.set(`gg:${l.id}`, {
        url: l.source.url,
        type: 'geojson',
        key: l.source.url,
      });
    }
  }

  const style = m.getStyle();
  // Serialized specs of every overlay layer from the previous pass.
  // Read twice: by the keep-alive decision just below (the -fill
  // layer carries the URL stamp) and by the add loop's in-place
  // updates (union-diffing paint / layout keys so dropped properties
  // get reset instead of lingering).
  const priorSpecs = new Map<string, maplibregl.LayerSpecification>();
  if (style?.layers) {
    for (const l of style.layers) {
      if (l.id.startsWith('gg:')) priorSpecs.set(l.id, l);
    }
  }
  // Resolve which candidates actually survive. The source must still
  // exist with the desired type (a basemap swap wipes every source)
  // and the URL recorded by the prior pass must match this pass's.
  // Any miss falls back to a full rebuild, which also self-heals
  // styles built before the metadata stamp existed.
  const keptDataSources = new Set<string>();
  for (const [srcId, want] of keepDataUrl) {
    const src = m.getSource(srcId);
    if (!src || (src.type as unknown as string) !== want.type) continue;
    const priorUrl = (
      priorSpecs.get(`${srcId}-fill`)?.metadata as
        | { ggDataUrl?: string }
        | undefined
    )?.ggDataUrl;
    if (priorUrl && priorUrl === want.key) keptDataSources.add(srcId);
  }

  if (style?.layers) {
    for (const l of style.layers) {
      if (!l.id.startsWith('gg:')) continue;
      if (l.id.endsWith(':raster')) {
        const srcId = l.id.slice(0, -':raster'.length);
        const priorUrl = (l.metadata as { ggTileUrl?: string } | undefined)
          ?.ggTileUrl;
        if (priorUrl && keepTileUrl.get(srcId) === priorUrl) continue;
      }
      // Style layers reading from a kept source survive teardown so
      // the source is never left layer-less (removeSource refuses
      // that anyway). The add loop reconciles them in place, swaps
      // individual ones whose type flipped, and prunes any that are
      // no longer wanted.
      const specSource = (l as { source?: string }).source;
      if (specSource && keptDataSources.has(specSource)) continue;
      m.removeLayer(l.id);
    }
  }
  if (style?.sources) {
    for (const id of Object.keys(style.sources)) {
      if (id.startsWith('gg:')) {
        if (keepTileUrl.has(id) && m.getLayer(`${id}:raster`)) continue;
        if (keptDataSources.has(id)) continue;
        try {
          m.removeSource(id);
        } catch {
          // Ignore races; a subsequent render will fix it.
        }
      }
    }
  }
  // Hover feature-state used to die with the rebuilt source; on a
  // kept source it would linger with no mousemove to clear it (the
  // pointer is typically on a panel slider, not the canvas, when a
  // sync fires). Clear it explicitly so the highlight resets exactly
  // as it always did; the next mousemove re-applies it.
  const hovered = hoveredRef.current;
  if (hovered && keptDataSources.has(hovered.sourceId)) {
    const hoverSrc = m.getSource(hovered.sourceId);
    m.setFeatureState(
      hoverSrc && (hoverSrc.type as unknown as string) === 'vector'
        ? {
            source: hovered.sourceId,
            sourceLayer: 'features',
            id: hovered.featureId,
          }
        : { source: hovered.sourceId, id: hovered.featureId },
      { hover: false },
    );
  }
  hoveredRef.current = null;

  // Layer-ordering convention: array[0] = top of render stack (the
  // layer the user sees ON TOP of the map) = top of the LayerList.
  // MapLibre stacks each new layer ABOVE the previous one, so we
  // iterate the array in REVERSE here: the last element added to
  // MapLibre wins the top of the stack, and that's array[0].
  // This matches the universal layered-graphics mental model
  // (QGIS, ArcGIS, Photoshop, Figma -- top of layer list = drawn
  // on top) and Esri's WebMap operationalLayers spec
  // (https://developers.arcgis.com/web-map-specification/objects/operationalLayers/
  // "lowest indexed layer rendered on top"), so importing /
  // exporting WebMap JSON is a direct mapping with no reversal.
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i]!;
    if (!layer.visible) continue;
    const sourceId = `gg:${layer.id}`;
    // #185: tile layers (uploaded imagery, hillshade results) render
    // as raster overlays via the pmtiles/cog protocols registered in
    // @/lib/custom-basemap (imported by this module's basemap path).
    // The protocol returns a tile-JSON document for the source `url`,
    // so no {z}/{x}/{y} template is involved.
    if (layer.source.kind === 'tile') {
      const src = layer.source;
      // A saved tile source with no tileUrl reached addSource below as
      // `{ type: 'raster', url: undefined }`. MapLibre then reads
      // `.length` off undefined while building the tile URL and throws
      // inside _updateSources, on EVERY animation frame. That aborts
      // the render pass before any later source is touched, so one
      // malformed layer takes the entire map down with it -- the
      // other layers never get a tile manager and never request a
      // tile, and the canvas stays empty. Seen in production on the
      // "Elkins in 3D" map, whose buildings layer was blamed for
      // months of "3D is broken" when the hillshade layer beside it
      // was the thing crashing the loop.
      //
      // The MapLayerSource type marks tileUrl required and the only
      // builder (buildTileLayer in portal-item-layers.ts) always sets
      // it, so this cannot come from the add-layer flow. It comes from
      // maps written straight to the API, which validates item data as
      // `@IsObject()` and nothing more. Skip the layer and say so
      // rather than letting it kill everything else.
      if (typeof src.tileUrl !== 'string' || src.tileUrl.length === 0) {
        // eslint-disable-next-line no-console
        console.warn(
          `[map] tile layer ${layer.id} (item ${src.itemId}) has no tileUrl ` +
            'on its saved source; skipping it. Re-add the layer to the map ' +
            'to repair the saved source.',
        );
        continue;
      }
      // Last line of defense: a layer can be added to an already-open
      // map long after the create effect ran, so re-assert the schemes
      // immediately before the source that needs them (#209).
      registerMapProtocols();
      const rasterId = `gg:${layer.id}:raster`;
      if (m.getLayer(rasterId)) {
        // Survived the teardown (same tile URL): reposition to this
        // pass's stacking slot (moveLayer with no beforeId appends
        // to the top, which is exactly where this iteration's layer
        // belongs) and update paint in place. No source rebuild, so
        // opacity changes render immediately from loaded tiles.
        m.moveLayer(rasterId);
        m.setPaintProperty(rasterId, 'raster-opacity', layer.opacity ?? 1);
        continue;
      }
      m.addSource(sourceId, {
        type: 'raster',
        url: src.tileUrl,
        tileSize: 256,
        // Stamped onto the map's saved layer at add time from the
        // tile_layer item, which lifted it out of an uploaded PMTiles
        // header. portal-api cleans both on write; this pass covers
        // maps saved before it did. MapLibre renders attribution as
        // HTML through a sanitizer that is bypassable on the 5.24 line
        // (GHSA-jrc7-96c5-q579).
        ...(src.attribution
          ? { attribution: sanitizeAttributionHtml(src.attribution) }
          : {}),
      });
      m.addLayer({
        id: rasterId,
        type: 'raster',
        source: sourceId,
        metadata: { ggTileUrl: src.tileUrl },
        paint: {
          'raster-opacity': layer.opacity ?? 1,
        },
      });
      continue;
    }
    const data = sourceData(layer, mapClipBoundaryId);
    if (!data) continue;
    // #318: v3 data-layer sources use `promoteId: '_global_id'` so
    // MapLibre's runtime feature.id pulls from the row's stable UUID
    // column. The default `generateId: true` reassigns sequential
    // ids 0..N every time setData runs, and we re-fetch by viewport
    // on every moveend (the bbox-driven effect below). With
    // generateId, "feature.id 5 = the parcel I selected" only holds
    // until the user pans; after that, feature.id 5 is whatever
    // feature now happens to be 5th in the new bbox-filtered
    // result, and the selection highlight jumps to a different
    // feature on the map. promoteId pins the runtime id to the
    // row's UUID, which doesn't move with the viewport.
    //
    // Other source kinds (arcgis-rest, geojson-url, basemap-as-data)
    // keep generateId: true since we don't have a guaranteed stable
    // property to promote. Selection on those sources still drifts
    // on pan, but those sources are a smaller share of real use and
    // a future slice can extend the per-kind id mapping (OBJECTID
    // for ArcGIS, etc.).
    //
    // Editor-target layers are a special case: their source.kind is
    // 'geojson-url' (the editor builds them as a synthesized URL
    // pointing at the v3 features endpoint), but the underlying data
    // is v3 data and carries `_global_id` on every row. Without
    // promoteId here, the runtime feature.id is a sequential number
    // and the AttributeTable's _global_id-keyed selection set
    // can't match the map's selection. Detect by the layer id
    // prefix and promote to the stable id.
    const isEditorTarget = layer.id.startsWith('editor-target:');
    const useStableId =
      layer.source.kind === 'data-layer' || isEditorTarget;

    // #115 P12: data-layer sources now render via vector tiles
    // instead of one giant GeoJSON FeatureCollection. The api
    // emits MVT bytes per z/x/y and MapLibre handles bbox-bound
    // tile fetching natively as the user pans. This is the
    // architectural fix for the "1.4M parcels melt the browser"
    // problem: each tile is a few KB instead of hundreds of MB
    // for the whole layer.
    //
    // Tradeoff: MVT carries `_global_id` only -- the popup +
    // renderer attribute access path fetches full attrs via the
    // /features/:id endpoint on demand. Renderers that read
    // attribute values (unique-value coloring, etc.) fall back
    // to the layer's base style on the MVT path; that's a known
    // limitation tracked for follow-up.
    //
    // Editor-target layers stay on the GeoJSON path because the
    // editor needs full attrs in-feature to drive forms +
    // table-mode editing.
    const isMvt =
      layer.source.kind === 'data-layer' && !isEditorTarget;

    // Keep-alive verdict, decided against the live style before the
    // teardown pass. When kept, the source (and MapLibre's tile /
    // data cache for it) stays put and applyLayer below updates the
    // style layers in place instead of re-adding them. keepUrl is
    // this layer's canonical data URL; it doubles as the metadata
    // stamp the NEXT pass's keep decision compares against, so it is
    // written onto the -fill layer spec further down.
    const kept = keptDataSources.has(sourceId);
    const keepUrl = keepDataUrl.get(sourceId)?.url;
    const keepKey = keepDataUrl.get(sourceId)?.key;

    if (isMvt && layer.source.kind === 'data-layer') {
      if (!kept) {
        // #87 / #79: the clip and as-of params are baked into the
        // tile URL template by dataLayerTileUrl (see its docstring),
        // so MapLibre's URL-keyed tile cache invalidates itself
        // whenever either changes. keepUrl is that same URL; the
        // fallback recompute only runs if the precompute ever skips
        // a layer this branch sees, which would be a logic bug.
        const tileUrl =
          keepUrl ??
          dataLayerTileUrl(
            layer.source,
            layer.boundaryFilterItemId,
            mapClipBoundaryId,
            asOfTime,
            tileFieldRefs(layer),
            layer.expressions,
          );
        // The layer's tile zoom range (from its TileJSON): past the
        // deepest built zoom MapLibre overzooms instead of drawing the
        // server's empty tiles, so a layer with maxZoom 14 stays
        // visible at z15+.
        m.addSource(
          sourceId,
          dataLayerVectorSource(tileUrl, dataLayerSourceZoom(layer.source)),
        );
      }
    } else if (!kept) {
      m.addSource(sourceId, {
        type: 'geojson',
        data,
        ...(useStableId
          ? { promoteId: '_global_id' }
          : { generateId: true }),
      });
    }

    // Vector sources require 'source-layer' on every paint layer
    // that draws from them. Geojson sources don't accept the
    // property at all -- supplying it on a geojson source throws.
    // We spread sourceLayerProp into every addLayer call below.
    const sourceLayerProp = isMvt ? { 'source-layer': 'features' as const } : {};

    // Ids this pass wants for THIS source, in add order. Drives the
    // stale-layer prune at the end of the iteration on the kept path.
    const wantedIds = new Set<string>();
    /**
     * Add-or-update one style layer. On a rebuilt source this is a
     * plain addLayer, exactly as before. On a kept source the layer
     * is updated in place (filter, zoom range, layout, paint) and
     * repositioned with moveLayer the same way the raster keep-alive
     * block above does, so a paint-only change like the opacity
     * slider reduces to setPaintProperty and the source's already
     * loaded tiles keep rendering throughout. MapLibre's setters
     * no-op internally (deepEqual) when a value is unchanged, so the
     * untouched properties cost nothing and dirty nothing.
     *
     * A kept source can still need a structural swap of a single
     * style layer: the point layer flips between circle and symbol
     * when icons finish registering, fill flips to fill-extrusion.
     * A type change can't be patched in place, so just that one
     * layer is re-added; the source, and every other layer reading
     * from it, stays put.
     */
    const applyLayer = (specInput: maplibregl.AddLayerObject): void => {
      const spec = specInput as unknown as {
        id: string;
        type: string;
        filter?: unknown;
        minzoom?: number;
        maxzoom?: number;
        layout?: Partial<Record<LayoutKey, LayoutValue>>;
        paint?: Partial<Record<PaintKey, PaintValue>>;
      };
      wantedIds.add(spec.id);
      const prior = kept
        ? (priorSpecs.get(spec.id) as unknown as typeof spec | undefined)
        : undefined;
      if (!prior || prior.type !== spec.type) {
        // On the kept path the old layer survived teardown and
        // addLayer throws on a duplicate id, so drop it first.
        if (prior && m.getLayer(spec.id)) m.removeLayer(spec.id);
        m.addLayer(specInput);
        return;
      }
      // Only touch the filter when either side has one: setFilter
      // treats null as an explicit clear even when nothing was set,
      // which would dirty the style every pass for the filterless
      // label case.
      if (spec.filter !== undefined || prior.filter !== undefined) {
        m.setFilter(
          spec.id,
          (spec.filter ?? null) as maplibregl.FilterSpecification | null,
        );
      }
      m.setLayerZoomRange(
        spec.id,
        spec.minzoom ?? ZOOM_MIN,
        spec.maxzoom ?? ZOOM_MAX,
      );
      // Union of prior + next keys so properties the new spec drops
      // (the dash array on a now-solid stroke, icon-color when tint
      // turns off) are reset to defaults instead of lingering.
      const layoutKeys = new Set<LayoutKey>([
        ...styleKeys(prior.layout),
        ...styleKeys(spec.layout),
      ]);
      for (const key of layoutKeys) {
        m.setLayoutProperty(spec.id, key, spec.layout?.[key]);
      }
      const paintKeys = new Set<PaintKey>([
        ...styleKeys(prior.paint),
        ...styleKeys(spec.paint),
      ]);
      for (const key of paintKeys) {
        m.setPaintProperty(spec.id, key, spec.paint?.[key]);
      }
      // Reposition to this pass's stacking slot: moveLayer with no
      // beforeId appends to the top, which is exactly where this
      // iteration's layer belongs (same convention as the raster
      // keep path above).
      m.moveLayer(spec.id);
    };

    const op = layer.opacity;
    const s = layerStyleOrDefault(layer);
    const rend = layerRendererOrDefault(layer);
    const hover = layer.interactions.hoverHighlight;
    // Effective scale is the leaf's own MapLayerScale intersected
    // with every group ancestor's (#69). A group with minZoom 8 will
    // hide its children below z8 even if a child set its own minZoom
    // to 4. Same for the upper bound. This matches how AGO authors
    // expect group visibility ranges to behave: a group is a soft
    // floor and ceiling for everything inside.
    const scale = effectiveLayerScale(layer, layers);
    const minzoom = scale.minZoom ?? ZOOM_MIN;
    const maxzoom = scale.maxZoom ?? ZOOM_MAX;
    const labelsMinzoom = scale.labelsMinZoom ?? minzoom;
    const labelsMaxzoom = scale.labelsMaxZoom ?? maxzoom;
    const zoomScaling = scale.scaleWithZoom !== false;

    // Colors may be driven by an attribute (unique-value renderer). The
    // helper returns either a MapLibre match expression or the plain
    // hex we were using before. For polyStroke / lineColor / pointFill
    // the call sites below build the zoom-step on the outside via
    // scaledStepCase, so we only need the un-scaled rendererColor for
    // properties that DON'T sit inside a stateCase (`fill-color`,
    // `circle-color`, `icon-color`).
    //
    // #114: fill-color and the point colors compose the zoom step via
    // scaledStyleExpression because they're never wrapped in another
    // expression that would duplicate the step (no stateCase here).
    const polyFill = rendererColor(
      layer,
      scaledStyleExpression(layer, (st) => st.polygon.fillColor),
    );
    const pointFill = rendererColor(
      layer,
      scaledStyleExpression(layer, (st) => st.point.color),
    );

    // #114 follow-up: opacity / width are now scaled too. Single-
    // class sliders for those values had no visible effect before
    // because the canvas was reading from layer.style scalars.
    //
    // MapLibre constraint we have to respect: a single paint
    // expression may contain only ONE zoom-based subexpression
    // (`step` or `interpolate` on `['zoom']`). The naive shape --
    // wrap a `step(zoom)` in a `case(selected, ...)` that repeats
    // the step in multiple branches -- fails validation with
    // "Only one zoom-based 'step' or 'interpolate' subexpression
    // may be used in an expression" and the whole paint layer
    // never registers, which presents as "outlines just vanish"
    // when scaled classes are added to a hover-highlighting layer.
    //
    // The fix is to hoist the zoom-step to the OUTSIDE: one
    // top-level `step` whose branches each carry a `case` over
    // feature-state. The case only references literals (the
    // per-class value plus SEL_ACCENT), so the whole expression
    // has exactly one zoom-step.
    //
    // Point radius and point.strokeWidth stay scalar for now --
    // they ride a separate zoom-curve interpolation
    // (zoomScaleState) that needs its own composition pass.

    // Tiny helpers for arithmetic-in-expression form. When the
    // operands are scalars, MapLibre folds these at parse time
    // -- no runtime cost.
    const mul = (a: unknown, b: unknown): unknown => ['*', a, b];
    const add = (a: unknown, b: unknown): unknown => ['+', a, b];
    const min1 = (a: unknown): unknown => ['min', 1, a];

    /**
     * Build an outer-step-of-cases expression. `buildPerClass`
     * receives the resolved style for each scaled symbology class
     * (or the layer's base style when no classes are present) and
     * returns the value for THAT zoom band. The resulting top-level
     * shape is `['step', ['zoom'], <case@band0>, zoomA, <case@band1>, ...]`
     * which keeps the zoom-step on the outside and lets each case
     * contain only literals from the resolved per-class style.
     *
     * Without scaled classes, returns the buildPerClass output for
     * the layer's base style directly (no step wrap needed).
     */
    function scaledStepCase(
      buildPerClass: (st: import('@gratis-gis/shared-types').MapLayerStyle) => unknown,
    ): unknown {
      const classes = layer.scaledSymbology ?? [];
      if (classes.length === 0) return buildPerClass(s);
      // Same sort + transition logic as scaledStyleExpression, but
      // applied to the buildPerClass output instead of a single
      // picked value.
      const sorted = [...classes]
        .map((c, i) => ({ i, c, start: c.minZoom ?? 0 }))
        .sort((a, b) => a.start - b.start);
      const transitions: Array<{ zoom: number; value: unknown }> = [];
      for (let i = 0; i < sorted.length; i += 1) {
        const entry = sorted[i];
        if (!entry) continue;
        const c = entry.c;
        transitions.push({ zoom: c.minZoom ?? 0, value: buildPerClass(c.style) });
        if (c.maxZoom !== undefined && c.maxZoom !== null) {
          const nextEntry = sorted[i + 1];
          const nextStart = nextEntry?.c.minZoom ?? -1;
          if (nextStart !== c.maxZoom) {
            transitions.push({ zoom: c.maxZoom, value: buildPerClass(s) });
          }
        }
      }
      if (transitions.length === 0) return buildPerClass(s);
      let defaultValue: unknown = buildPerClass(s);
      let stops = transitions;
      if (stops[0]!.zoom <= 0) {
        defaultValue = stops[0]!.value;
        stops = stops.slice(1);
      }
      // Mirror the scaledStyleExpression fix in shared-types: a step
      // expression with zero stops fails MapLibre validation and
      // silently drops the whole paint property, presenting as the
      // class's polygons rendering with no fill / line. Return the
      // resolved value directly when there are no stops left.
      if (stops.length === 0) return defaultValue;
      const expr: unknown[] = ['step', ['zoom'], defaultValue];
      for (const s of stops) {
        expr.push(s.zoom, s.value);
      }
      return expr;
    }

    // Build a state-aware "case" expression. `selected` beats `hover`
    // which beats the base value. Includes an optional hover branch
    // only when hover highlighting is enabled on the layer, so we
    // don't bloat the expression when nobody's hovering anywhere.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stateCase = (base: any, selectedValue: any, hoverValue: any): any => {
      const expr: any[] = ['case'];
      expr.push(['boolean', ['feature-state', 'selected'], false], selectedValue);
      if (hover) {
        expr.push(['boolean', ['feature-state', 'hover'], false], hoverValue);
      }
      expr.push(base);
      return expr;
    };

    // High-contrast bright orange (Tailwind orange-500). Was previously
    // a blue (#2563eb) which rendered selected features invisible when
    // the layer's own fill was also blue (very common for default
    // point symbology). Orange stands out against virtually every
    // basemap and any blue/green/red layer color, so the selection
    // feedback (SEL_ACCENT stroke ring + thicker line) is visible
    // regardless of what color the layer normally paints with.
    const SEL_ACCENT = '#f97316';

    // Point sizes grow smoothly with zoom so features don't dominate
    // the view at continent-level zooms and stay legible at street
    // level. Baseline at zoom 14 (roughly neighbourhood scale) with
    // gentle shrink below and mild growth above: tuned to match the
    // "feels right" curve most web map styles ship. When the layer
    // opts out of zoom scaling, the helpers return the flat value.
    const ZOOM_SCALE_STOPS: Array<[number, number]> = [
      [3, 0.3],
      [8, 0.6],
      [14, 1.0],
      [18, 1.3],
    ];

    // Interpolate a single numeric base across the zoom curve. Used
    // for layout properties (icon-size) where feature-state expressions
    // aren't allowed.
    const zoomScaleNumber = (base: number): unknown => {
      if (!zoomScaling) return base;
      const expr: unknown[] = ['interpolate', ['linear'], ['zoom']];
      for (const [z, k] of ZOOM_SCALE_STOPS) expr.push(z, base * k);
      return expr;
    };

    // Interpolate across zoom while preserving feature-state branches
    // at each stop. Used for circle-radius and icon-halo radius, where
    // hover/selected values share the same zoom curve.
    const zoomScaleState = (
      base: number,
      selectedValue: number,
      hoverValue: number,
    ): unknown => {
      if (!zoomScaling) return stateCase(base, selectedValue, hoverValue);
      const expr: unknown[] = ['interpolate', ['linear'], ['zoom']];
      for (const [z, k] of ZOOM_SCALE_STOPS) {
        expr.push(z, stateCase(base * k, selectedValue * k, hoverValue * k));
      }
      return expr;
    };

    // Polygon rendering: flat fill by default, or MapLibre's native
    // fill-extrusion when the style opts into 3D by attribute
    // (building footprints with a height field, etc.). Extrusion
    // replaces the flat fill (both at once z-fight); the outline
    // layer below stays either way. fill-extrusion-opacity only
    // accepts a constant, so the extruded branch uses the resolved
    // base opacity without the hover/selection bumps.
    const extrusion = s.polygon.extrusion;
    if (extrusion?.enabled && extrusion.heightField) {
      applyLayer({
        id: `gg:${layer.id}-fill`,
        type: 'fill-extrusion',
        source: sourceId,
        ...sourceLayerProp,
        // Canonical data URL stamp the next pass's keep-alive
        // decision reads (see keepDataUrl up top). Only present for
        // source kinds that participate in keep-alive.
        ...(keepKey ? { metadata: { ggDataUrl: keepKey } } : {}),
        minzoom,
        maxzoom,
        filter: combineFilter(
          ['==', ['geometry-type'], 'Polygon'],
          layer.filter,
        ),
        paint: {
          'fill-extrusion-color': polyFill as unknown as string,
          'fill-extrusion-opacity': Math.min(
            1,
            s.polygon.fillOpacity * op,
          ),
          // to-number with a 0 fallback: features missing the field
          // or carrying non-numeric values render flat instead of
          // breaking the layer. Clamped at zero because negative
          // extrusion heights are a MapLibre error.
          'fill-extrusion-height': [
            'max',
            0,
            [
              '*',
              ['to-number', ['get', extrusion.heightField], 0],
              extrusion.heightMultiplier ?? 1,
            ],
          ] as unknown as number,
          'fill-extrusion-base': extrusion.base ?? 0,
        },
      });
    } else {
      // Selection bumps opacity so picked polygons read as
      // highlighted even against a translucent base style.
      applyLayer({
        id: `gg:${layer.id}-fill`,
        type: 'fill',
        source: sourceId,
        ...sourceLayerProp,
        // URL stamp for keep-alive; twin of the extrusion branch.
        ...(keepKey ? { metadata: { ggDataUrl: keepKey } } : {}),
        minzoom,
        maxzoom,
        filter: combineFilter(
          ['==', ['geometry-type'], 'Polygon'],
          layer.filter,
        ),
        paint: {
          'fill-color': polyFill,
          'fill-opacity': scaledStepCase((st) =>
            stateCase(
              mul(st.polygon.fillOpacity, op),
              mul(min1(add(st.polygon.fillOpacity, 0.4)), op),
              mul(min1(add(st.polygon.fillOpacity, 0.25)), op),
            ),
          ) as unknown as number,
        },
      });
    }

    // Polygon outline (separate layer so paint rules stay simple).
    // Selected polygons get an accent color and a thicker outline so
    // the pick is obvious without repainting the fill.
    //
    // Dash / cap / join (#73): the dash array is in line-width
    // units, so the same preset reads visually identical across
    // line widths. Cap + join move into the `layout` block (where
    // MapLibre wants them); they're constants because feature-
    // state can't drive layout properties. The current resolved
    // style picks them at render time; switching the polygon's
    // strokeDashStyle re-runs this addLayer.
    const polyDashArr = dashArrayFor(s.polygon.strokeDashStyle);
    applyLayer({
      id: `gg:${layer.id}-poly-line`,
      type: 'line',
      source: sourceId,
      ...sourceLayerProp,
      minzoom,
      maxzoom,
      filter: combineFilter(['==', ['geometry-type'], 'Polygon'], layer.filter),
      layout: {
        'line-cap': s.polygon.strokeCap ?? 'round',
        'line-join': s.polygon.strokeJoin ?? 'round',
      },
      paint: {
        // scaledStepCase puts the case inside each zoom-step branch
        // so the expression has exactly one zoom-step (see helper
        // docstring up top). The per-class case references only
        // literals from the resolved style + SEL_ACCENT.
        'line-color': scaledStepCase((st) =>
          stateCase(
            rendererColor(layer, st.polygon.strokeColor),
            SEL_ACCENT,
            rendererColor(layer, st.polygon.strokeColor),
          ),
        ) as unknown as string,
        'line-width': scaledStepCase((st) =>
          stateCase(
            st.polygon.strokeWidth,
            add(st.polygon.strokeWidth, 2),
            add(st.polygon.strokeWidth, 1),
          ),
        ) as unknown as number,
        'line-opacity': op,
        // Empty array reads as "solid" and is skipped so MapLibre
        // doesn't waste cycles in the dash-resolve pass.
        ...(polyDashArr.length > 0
          ? { 'line-dasharray': polyDashArr }
          : {}),
      },
    });

    // LineString geometries.
    const lineDashArr = dashArrayFor(s.line.dashStyle);
    applyLayer({
      id: `gg:${layer.id}-line`,
      type: 'line',
      source: sourceId,
      ...sourceLayerProp,
      minzoom,
      maxzoom,
      filter: combineFilter(['==', ['geometry-type'], 'LineString'], layer.filter),
      layout: {
        'line-cap': s.line.cap ?? 'round',
        'line-join': s.line.join ?? 'round',
      },
      paint: {
        'line-color': scaledStepCase((st) =>
          stateCase(
            rendererColor(layer, st.line.color),
            SEL_ACCENT,
            rendererColor(layer, st.line.color),
          ),
        ) as unknown as string,
        'line-width': scaledStepCase((st) =>
          stateCase(
            st.line.width,
            add(st.line.width, 2),
            add(st.line.width, 1),
          ),
        ) as unknown as number,
        'line-opacity': op,
        ...(lineDashArr.length > 0
          ? { 'line-dasharray': lineDashArr }
          : {}),
      },
    });

    // Point geometries. When the layer's point style picks an icon
    // symbol, render a MapLibre symbol layer with the right image
    // variant. Two variants are registered per icon: a plain raster
    // (renders in the icon's shipped color) and an SDF copy (takes
    // the layer's fill via MapLibre's `icon-color` paint property).
    // We prefer the SDF when iconTint is on AND the SDF image is
    // registered; otherwise we fall back to the plain raster. If
    // even the plain image isn't registered yet, we fall through to
    // the circle renderer so the feature stays visible.
    const wantsIcon = s.point.symbol === 'icon' && !!s.point.iconName;
    // #686: PNG and JPEG uploads have no SDF variant and cannot be
    // tinted. MapLibre also cannot mix SDF and plain images in one
    // symbol layer, so one raster icon anywhere in the layer (the
    // layer icon or a category override) turns tinting off for the
    // whole layer.
    const rasterInLayer =
      isRasterIconRef(s.point.iconName) ||
      (rend.kind === 'unique-values' &&
        rend.categories.some((c) => isRasterIconRef(c.iconName)));
    const tint = s.point.iconTint !== false && !rasterInLayer; // default true
    const sdfId = wantsIcon ? iconSdfImageId(s.point.iconName) : '';
    const plainId = wantsIcon ? iconImageId(s.point.iconName) : '';
    const useSdf = tint && wantsIcon && m.hasImage(sdfId);
    const preferredId = useSdf ? sdfId : plainId;
    const iconReady = wantsIcon && m.hasImage(preferredId);
    const iconsPending = wantsIcon && layerIconsLoading(m, layer, s.point.iconName);
    if (iconReady && !iconsPending) {
      // #146: optional background shape behind the icon, the AGO /
      // Google Maps "marker with icon" look. Skipped when
      // backgroundShape is 'none' (the default) so existing layers
      // don't change appearance.
      //
      // #686: the background and the icon are sized together from
      // pointBackgroundLayout, and both are anchored on the point
      // itself. Before this the icon kept its pin-style bottom anchor
      // and its full 48 px box while the circle was 22 px across, so
      // the icon stood above the circle and spilled past it.
      const bgShape = s.point.backgroundShape ?? 'none';
      const bgFill = s.point.backgroundFill ?? '#ffffff';
      const bgStroke = s.point.backgroundStrokeColor ?? '#111827';
      const bgWidth = typeof s.point.backgroundStrokeWidth === 'number'
        ? s.point.backgroundStrokeWidth
        : 1.5;
      const bg = bgShape === 'none'
        ? null
        : pointBackgroundLayout(s.point.iconSize, bgShape, bgWidth);
      const pointFilter = combineFilter(
        ['==', ['geometry-type'], 'Point'],
        layer.filter,
      );
      // One image per marker, background and icon together, so a
      // neighbouring marker covers this one whole instead of every
      // background painting under every icon. Needs a literal color
      // (a simple or unique-value renderer); a color that depends on
      // zoom or a numeric class keeps the two-layer drawing below.
      const baseFill = scaledStyleExpression(layer, (st) => st.point.color);
      const compositeIcon =
        bg && (bgShape === 'circle' || bgShape === 'rounded-square') && typeof baseFill === 'string'
          ? markerIconImage(
              m,
              layer,
              bg,
              bgShape,
              bgFill,
              bgStroke,
              bgWidth,
              tint ? baseFill : null,
              plainId,
              typeof s.point.iconName === 'string' ? s.point.iconName : '',
            )
          : null;
      if (compositeIcon) {
        applyLayer({
          id: `gg:${layer.id}-icon-halo`,
          type: 'circle',
          source: sourceId,
          ...sourceLayerProp,
          minzoom,
          maxzoom,
          filter: pointFilter,
          paint: {
            'circle-color': 'rgba(37, 99, 235, 0.25)',
            'circle-radius': zoomScaleState(0, bg!.haloRadius, 0) as unknown as number,
            'circle-stroke-color': SEL_ACCENT,
            'circle-stroke-width': stateCase(0, 2, 0) as unknown as number,
            'circle-opacity': op,
          },
        });
        applyLayer({
          id: `gg:${layer.id}-circle`,
          type: 'symbol',
          source: sourceId,
          ...sourceLayerProp,
          minzoom,
          maxzoom,
          filter: pointFilter,
          layout: {
            'icon-image': compositeIcon,
            'icon-size': zoomScaleNumber(1) as unknown as number,
            'icon-allow-overlap': true,
            'icon-ignore-placement': true,
            'icon-anchor': 'center',
          },
          paint: { 'icon-opacity': op },
        });
      } else if (bg && bgShape === 'circle') {
        applyLayer({
          id: `gg:${layer.id}-icon-bg`,
          type: 'circle',
          source: sourceId,
          ...sourceLayerProp,
          minzoom,
          maxzoom,
          filter: pointFilter,
          paint: {
            'circle-color': bgFill,
            'circle-radius': zoomScaleNumber(bg.circleRadius) as unknown as number,
            'circle-stroke-color': bgStroke,
            'circle-stroke-width': bgWidth,
            'circle-opacity': op,
            'circle-stroke-opacity': op,
          },
        });
      } else if (bg && bgShape === 'rounded-square') {
        // MapLibre has no rounded rectangle primitive, so the shape
        // is baked into an image at its on-screen size and drawn as
        // a centered symbol. The pixel ratio follows the screen so
        // the edge stays sharp on a high-DPI display.
        const bgImageId = backgroundImageId(bg.diameter, bgFill, bgStroke, bgWidth);
        const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        const bgRatio = Math.min(4, Math.max(2, Math.ceil(dpr)));
        if (!m.hasImage(bgImageId)) {
          try {
            m.addImage(
              bgImageId,
              drawRoundedSquareBackground(bg, bgFill, bgStroke, bgWidth, bgRatio),
              { pixelRatio: bgRatio },
            );
          } catch {
            /* non-fatal; the icon still draws without its background */
          }
        }
        applyLayer({
          id: `gg:${layer.id}-icon-bg`,
          type: 'symbol',
          source: sourceId,
          ...sourceLayerProp,
          minzoom,
          maxzoom,
          filter: pointFilter,
          layout: {
            'icon-image': bgImageId,
            'icon-size': zoomScaleNumber(1) as unknown as number,
            'icon-allow-overlap': true,
            'icon-ignore-placement': true,
            'icon-anchor': 'center',
          },
          paint: { 'icon-opacity': op },
        });
      }
      if (!compositeIcon) {
      // Selection halo under the icon. Rendered as a separate circle
      // layer so it reads through whatever the symbol shows on top
      // works for both SDF and plain icon variants.
      const haloRadius = bg ? bg.haloRadius : 14 * s.point.iconSize;
      applyLayer({
        id: `gg:${layer.id}-icon-halo`,
        type: 'circle',
        source: sourceId,
        ...sourceLayerProp,
        minzoom,
        maxzoom,
        filter: pointFilter,
        paint: {
          'circle-color': 'rgba(37, 99, 235, 0.25)',
          'circle-radius': zoomScaleState(
            0,
            haloRadius,
            0,
          ) as unknown as number,
          'circle-stroke-color': SEL_ACCENT,
          'circle-stroke-width': stateCase(0, 2, 0) as unknown as number,
          'circle-opacity': op,
        },
      });
      applyLayer({
        id: `gg:${layer.id}-circle`,
        type: 'symbol',
        source: sourceId,
        ...sourceLayerProp,
        minzoom,
        maxzoom,
        filter: pointFilter,
        layout: {
          // #78: per-category icon override for unique-value
          // renderers. The helper builds a match expression on the
          // renderer field; categories without an override fall
          // back to the layer-level icon. Reuses the SDF / plain
          // decision the layer made so a tinted layer keeps its
          // overrides tinted.
          'icon-image': rendererIconImage(layer, preferredId, (name) =>
            useSdf ? iconSdfImageId(name) : iconImageId(name),
          ),
          // Zoom-interpolated size. Feature-state expressions aren't
          // allowed in layout properties, so the halo circle above
          // carries selected/hover: this property only tracks zoom.
          // With a background the icon shrinks to fit inside it.
          'icon-size': zoomScaleNumber(
            bg ? bg.iconScale : s.point.iconSize,
          ) as unknown as number,
          'icon-allow-overlap': true,
          'icon-ignore-placement': true,
          // A bare icon keeps its pin-style bottom anchor so saved
          // maps look the same. Inside a background it is centered
          // on the point, like the shape under it.
          'icon-anchor': bg ? 'center' : 'bottom',
        },
        paint: {
          'icon-opacity': op,
          // icon-color only takes effect when the image was registered
          // with sdf: true. For the plain variant this paint property
          // is silently ignored, so emitting it only matters when we
          // actually resolved to the SDF image.
          ...(useSdf ? { 'icon-color': pointFill } : {}),
        },
      });
      }
    } else if (!iconsPending) {
      // While an icon is still loading the layer draws nothing:
      // circles now and baked markers a moment later read as a flash.
      // An icon that failed or does not exist keeps the circles, so a
      // bad icon never hides a layer.
      applyLayer({
        id: `gg:${layer.id}-circle`,
        type: 'circle',
        source: sourceId,
        ...sourceLayerProp,
        minzoom,
        maxzoom,
        filter: combineFilter(['==', ['geometry-type'], 'Point'], layer.filter),
        paint: {
          'circle-color': pointFill,
          'circle-radius': zoomScaleState(
            s.point.radius,
            s.point.radius + 3,
            s.point.radius + 2,
          ) as unknown as number,
          'circle-stroke-color': stateCase(
            s.point.strokeColor,
            SEL_ACCENT,
            s.point.strokeColor,
          ) as unknown as string,
          'circle-stroke-width': stateCase(
            s.point.strokeWidth,
            s.point.strokeWidth + 2,
            s.point.strokeWidth,
          ) as unknown as number,
          'circle-opacity': op,
          'circle-stroke-opacity': op,
        },
      });
    }

    // Text labels. Only add the symbol layer when enabled + a non-
    // empty template is present; an empty text-field renders as blank
    // symbols and still incurs MapLibre's layout cost.
    const labels = layer.labels;
    if (labels?.enabled && labels.template) {
      const textExpr = templateToExpression(labels.template);
      const symbolLayer: maplibregl.SymbolLayerSpecification = {
        id: `gg:${layer.id}-label`,
        type: 'symbol',
        source: sourceId,
        ...sourceLayerProp,
        minzoom: labelsMinzoom,
        maxzoom: labelsMaxzoom,
        layout: {
          'text-field': textExpr as unknown as maplibregl.DataDrivenPropertyValueSpecification<string>,
          'text-size': labels.size,
          'text-anchor': labels.anchor,
          'text-offset': [labels.offsetX, labels.offsetY],
          'text-allow-overlap': false,
          'text-ignore-placement': false,
          'text-padding': 2,
          'text-font': ['Noto Sans Regular'],
          'symbol-placement': labels.placement === 'line' ? 'line' : 'point',
        },
        paint: {
          'text-color': labels.color,
          'text-halo-color': labels.haloColor,
          'text-halo-width': labels.haloWidth,
          'text-opacity': op,
        },
      };
      // Label points (the data layer's tile setting `labelPoints`).
      // MapLibre labels a line or polygon once per tile piece, so a
      // parcel that crosses a tile edge gets two labels and a long road
      // gets one per tile. When the server sends a `labels` layer, each
      // line and polygon carries `_label_point: true` in `features` and
      // exactly one point in `labels`, in the one tile that contains
      // it. So: label the geometry only where it is NOT marked, and
      // label the marked ones from their point. A layer without the
      // setting has no marks and no `labels` layer, so this draws
      // exactly what it always did. Along-the-line placement keeps
      // labelling the geometry, because a point cannot follow a line.
      const usePoints = isMvt && labels.placement !== 'line';
      if (usePoints) {
        symbolLayer.filter = combineFilter(
          ['!=', ['get', TILE_LABEL_POINT_PROP], true],
          layer.filter,
        ) as maplibregl.FilterSpecification;
      } else if (layer.filter) {
        symbolLayer.filter = combineFilter(
          ['all'],
          layer.filter,
        ) as maplibregl.FilterSpecification;
      }
      applyLayer(symbolLayer);
      if (usePoints) {
        const pointLabels: maplibregl.SymbolLayerSpecification = {
          ...symbolLayer,
          id: `gg:${layer.id}-label-pt`,
          'source-layer': TILE_LABELS_LAYER,
          layout: { ...symbolLayer.layout, 'symbol-placement': 'point' },
        };
        if (layer.filter) {
          pointLabels.filter = combineFilter(
            ['all'],
            layer.filter,
          ) as maplibregl.FilterSpecification;
        } else {
          delete pointLabels.filter;
        }
        applyLayer(pointLabels);
      }
    }

    // Kept sources skip the global teardown, so prune any of their
    // style layers this pass no longer wants (labels toggled off,
    // the icon background removed) here instead.
    if (kept) {
      for (const [priorId, priorSpec] of priorSpecs) {
        if ((priorSpec as { source?: string }).source !== sourceId) continue;
        if (wantedIds.has(priorId)) continue;
        if (m.getLayer(priorId)) m.removeLayer(priorId);
      }
    }
  }

  // Force every operational gg: layer to the top of the stack (#279).
  // We add layers without a `beforeId`, which normally puts them at
  // the end of the layer list (= visually on top). But during a
  // basemap swap, two useEffects can race: this function may run
  // before MapLibre has finished applying the new basemap's style,
  // so the basemap's own raster/vector layers can land *above* our
  // overlays, hiding them entirely. moveLayer(id) with no beforeId
  // re-asserts the gg: layer at the very end of the stack, which is
  // idempotent and survives whatever order the basemap swap finished
  // in. The cost is negligible: a few moveLayer calls per render.
  const finalStyle = m.getStyle();
  if (finalStyle?.layers) {
    for (const l of finalStyle.layers) {
      if (l.id.startsWith('gg:')) {
        try {
          m.moveLayer(l.id);
        } catch {
          // Ignore: a layer may have been removed by a concurrent
          // sync; the next render will fix it.
        }
      }
    }
    // #154 invariant: markup always reads above the data layers.
    // The force-to-top pass above just raised every gg: layer over
    // the drawings stack, burying markup, so re-assert every
    // drawings layer (pins, lines, polygons) at the very top.
    raiseDrawingsLayers(m);
  }

  // Re-apply selection feature-state on rebuilt sources (see the
  // appliedSelectionRef param doc). setFeatureState before tiles /
  // data arrive is fine: MapLibre stores the state per id and
  // applies it as features load. Raster sources have no feature
  // state, so only vector / geojson sources qualify (a selection
  // can only ever reference those anyway).
  if (appliedSelectionRef) {
    for (const [layerId, ids] of Object.entries(
      appliedSelectionRef.current,
    )) {
      const sourceId = `gg:${layerId}`;
      const src = m.getSource(sourceId);
      if (!src) continue;
      const srcType = src.type as unknown as string;
      if (srcType !== 'vector' && srcType !== 'geojson') continue;
      for (const id of ids) {
        // Same shape rule as featureStateRef in the component:
        // vector sources need the sourceLayer, geojson must omit it.
        m.setFeatureState(
          srcType === 'vector'
            ? { source: sourceId, sourceLayer: 'features', id }
            : { source: sourceId, id },
          { selected: true },
        );
      }
    }
  }
  // Baked marker images from an earlier style no longer in use (a color
  // or icon was edited) are dropped so they do not pile up.
  const used = markerImagesInUse.get(m);
  if (used) {
    for (const id of m.listImages()) {
      if (id.startsWith('gg:marker:') && !used.has(id)) {
        try {
          m.removeImage(id);
        } catch {
          /* already gone */
        }
      }
    }
  }
}

/**
 * Translate a Handlebars-lite template into a MapLibre text-field
 * expression. `"Pop: {{pop | number}}"` becomes
 * `['concat', 'Pop: ', <to-string get pop>]`; `"{{name}}"` becomes a
 * straight `to-string(get(name))`. Formatter pipes are honored
 * client-side at layout time by concatenating a formatted value into
 * the text; we keep the vocabulary aligned with popup formatters so
 * authors only have to learn one mental model.
 *
 * If the template has no tokens, the whole string renders as literal
 * text, which MapLibre accepts directly.
 */
function templateToExpression(template: string): unknown {
  const re = /\{\{\s*([\w.-]+)\s*(?:\|\s*([\w.-]+)(?:\s*:\s*([^}]+))?\s*)?\}\}/g;
  const parts: unknown[] = [];
  let lastIndex = 0;
  for (
    let match = re.exec(template);
    match !== null;
    match = re.exec(template)
  ) {
    const [full, field, formatter, arg] = match;
    if (match.index > lastIndex) {
      parts.push(template.slice(lastIndex, match.index));
    }
    parts.push(formatterExpression(field!, formatter, arg));
    lastIndex = match.index + full.length;
  }
  if (lastIndex < template.length) {
    parts.push(template.slice(lastIndex));
  }
  if (parts.length === 0) return '';
  if (parts.length === 1 && typeof parts[0] === 'string') return parts[0];
  return ['concat', ...parts];
}

/**
 * Per-token MapLibre expression. Formatters that map cleanly to
 * MapLibre's expression language (upper/lower/number with locale
 * coercion) are inlined; formatters MapLibre can't express
 * (currency with a specific locale, date with a style) fall back to
 * plain to-string with a comment: the popup renderer still honors
 * them on click, this just means the *label* won't format them.
 */
function formatterExpression(
  field: string,
  formatter?: string,
  _arg?: string,
): unknown {
  const base = ['to-string', ['get', field]];
  switch (formatter?.toLowerCase()) {
    case 'upper':
      return ['upcase', base];
    case 'lower':
      return ['downcase', base];
    case 'number': {
      // MapLibre has `number-format`; we coerce to number first so
      // string-valued numerics still format.
      return [
        'number-format',
        ['to-number', ['get', field]],
        { 'min-fraction-digits': 0 },
      ];
    }
    default:
      return base;
  }
}

/**
 * Build a MapLibre paint color for a given style slot, honoring the
 * layer's renderer. Simple renderer → raw hex. Unique-values renderer
 * → a `match` expression against the field, defaulting to the simple
 * color for anything unlisted.
 *
 * Returns `any` because MapLibre paint values are typed as massive
 * unions; TS check isn't losing much here and gains a lot of
 * readability.
 */
// Return type is MapLibre's DataDrivenPropertyValueSpecification<string>
// in practice, but that union is huge. Use `any` at this boundary to
// keep the call sites clean; the runtime shape is exactly what the
// paint-property validator expects.
function rendererColor(
  layer: MapLayer,
  // `fallback` widened (#114) so call sites can pass a zoom-scaled
  // step expression instead of a flat hex.  MapLibre's match / step
  // wrappers accept an expression for their default value too, so
  // this composes naturally: when the layer has a unique-value
  // renderer AND scaled classes, features whose attribute doesn't
  // match any category fall back to the zoom-scaled value.
  fallback: string | unknown[],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): any {
  const r = layerRendererOrDefault(layer);
  if (r.kind === 'simple') return fallback;

  if (r.kind === 'unique-values') {
    if (r.categories.length === 0 || !r.field) return fallback;
    const matchExpr: unknown[] = ['match', ['to-string', ['get', r.field]]];
    // MapLibre rejects a match with a repeated label, so a saved
    // renderer with duplicate values would draw nothing; first wins.
    for (const cat of uniqueCategories(r.categories)) {
      matchExpr.push(cat.value, cat.color);
    }
    matchExpr.push(fallback); // default
    return matchExpr;
  }

  // class-breaks. MapLibre `step(input, out0, stop1, out1, stop2, out2, ...)`
  // returns out0 when input < stop1, out1 when stop1 <= input < stop2, etc.
  // We need one more color than stops; fall back to the simple color if
  // the editor hasn't finished wiring this up.
  if (r.kind === 'class-breaks') {
    // step needs strictly ascending stops or MapLibre rejects the
    // paint; sort and drop repeats (saved renderers may hold either).
    const classes = r.field ? normalizeClassBreaks(r.stops, r.colors) : null;
    if (!classes) return fallback;
    const input = ['to-number', ['get', r.field]];
    const stepExpr: unknown[] = ['step', input, classes.colors[0]];
    for (let i = 0; i < classes.stops.length; i += 1) {
      stepExpr.push(classes.stops[i]);
      stepExpr.push(classes.colors[i + 1]);
    }
    return stepExpr;
  }

  // time-bins (#59): shared with the print snapshot.
  if (r.kind === 'time-bins') return timeBinsColorExpression(r) ?? fallback;

  return fallback;
}

/**
 * Register the baked marker images a point layer needs (background and
 * icon in one) and return the icon-image value for the layer: one id,
 * or a match on the unique-value field. Null when the icon pixels are
 * not available, so the caller keeps the two-layer drawing.
 */
function markerIconImage(
  m: maplibregl.Map,
  layer: MapLayer,
  bg: PointBackgroundLayout,
  shape: 'circle' | 'rounded-square',
  fill: string,
  stroke: string,
  strokeWidth: number,
  tintColor: string | null,
  layerPlainId: string,
  layerIconName: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): any {
  // Baked at 4x so a marker the zoom scale enlarges (high zoom) stays sharp on a
  // 2x screen. The images are small, a few per layer.
  const ratio = 4;
  const make = (plainId: string, color: string | null): string | null => {
    if (!m.hasImage(plainId)) return null;
    const id = markerImageId(plainId, color, shape, bg.diameter, fill, stroke, strokeWidth);
    markerImagesInUse.get(m)?.add(id);
    if (m.hasImage(id)) return id;
    try {
      const got = m.getImage(plainId);
      const px = got?.data as unknown as { width: number; height: number; data: Uint8ClampedArray };
      if (!px || !px.data || !px.width) return null;
      m.addImage(
        id,
        drawMarkerComposite(bg, shape, fill, stroke, strokeWidth, px, color, ratio),
        { pixelRatio: ratio },
      );
      return id;
    } catch {
      return null;
    }
  };
  void layerIconName;
  const r = layerRendererOrDefault(layer);
  const base = make(layerPlainId, tintColor);
  if (!base) return null;
  if (r.kind === 'simple') return base;
  if (r.kind !== 'unique-values' || !r.field || r.categories.length === 0) {
    return r.kind === 'unique-values' ? base : null;
  }
  if (r.categories.length > MARKER_MAX_CATEGORIES) return null;
  const matchExpr: unknown[] = ['match', ['to-string', ['get', r.field]]];
  for (const cat of uniqueCategories(r.categories)) {
    const plain =
      typeof cat.iconName === 'string' && cat.iconName.length > 0
        ? iconImageId(cat.iconName)
        : layerPlainId;
    const color = tintColor === null ? null : typeof cat.color === 'string' ? cat.color : tintColor;
    matchExpr.push(cat.value, make(plain, color) ?? base);
  }
  matchExpr.push(base);
  return matchExpr;
}

/**
 * #78: build the icon-image MapLibre expression for a layer.
 * When the renderer is unique-values AND any category carries an
 * `iconName` override, returns a match expression mapping each
 * category value to the right registered image id. The category
 * falls back to the layer-level fallback id if its iconName isn't
 * a registered image (e.g. typo, icon not yet loaded), and any
 * value not in the categories list also lands on the fallback.
 *
 * Returns the literal fallback id (not an expression) when no
 * override is in play -- preserves the simple-icon fast path
 * MapLibre uses for static icon-image properties.
 *
 * `imageIdFor` lets the caller pick SDF vs plain variant per
 * iconName; the layer-level decision (tint enabled + SDF
 * registered) is reused for each category override.
 */
function rendererIconImage(
  layer: MapLayer,
  fallbackImageId: string,
  imageIdFor: (iconName: string) => string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): any {
  const r = layerRendererOrDefault(layer);
  if (r.kind !== 'unique-values') return fallbackImageId;
  if (r.categories.length === 0 || !r.field) return fallbackImageId;
  const anyOverride = r.categories.some(
    (c) => typeof c.iconName === 'string' && c.iconName.length > 0,
  );
  if (!anyOverride) return fallbackImageId;
  const matchExpr: unknown[] = ['match', ['to-string', ['get', r.field]]];
  for (const cat of uniqueCategories(r.categories)) {
    const id =
      typeof cat.iconName === 'string' && cat.iconName.length > 0
        ? imageIdFor(cat.iconName)
        : fallbackImageId;
    matchExpr.push(cat.value, id);
  }
  matchExpr.push(fallbackImageId); // default
  return matchExpr;
}

/**
 * Resolve a layer source into something MapLibre can chew on:
 *   - `geojson-url` returns the URL as-is.
 *   - `geojson-inline` returns the inline collection as-is.
 *   - `feature-service` returns the portal API URL that serves the
 *     referenced item; an upstream cookie-bearing request resolves to
 *     the GeoJSON inside the item's dataJson.
 *
 * Returning a URL for feature-service means MapLibre handles the fetch
 * (and its own cache / cancellation). The API route passes through
 * our auth, so no credentials juggling client-side.
 */
function sourceData(
  layer: MapLayer,
  /**
   * #79: optional map-level clip boundary that applies to every
   * layer in the map when the layer doesn't already carry its own
   * `boundaryFilterItemId`. UX-level scope (not access control); see
   * MapData.clipBoundaryId for the trust posture. The per-layer
   * boundary still wins so a layer can opt into a tighter scope.
   */
  mapClipBoundaryId?: string,
): GeoJSON.FeatureCollection | string | null {
  // Editor targets start empty: the viewport effect fills them with
  // the rows in view. Handing MapLibre the bare /geojson URL streams
  // the whole layer, or fails outright where paging is required.
  if (
    layer.id.startsWith('editor-target:') &&
    v3SublayerOf(layer.source) !== null
  ) {
    return { type: 'FeatureCollection', features: [] };
  }
  if (layer.source.kind === 'geojson-url') return layer.source.url;
  if (layer.source.kind === 'geojson-inline') {
    return layer.source.geojson as GeoJSON.FeatureCollection;
  }
  if (layer.source.kind === 'data-layer') {
    // Two endpoints depending on the data_layer item version:
    //   - v1/v2 (single-table, no sublayers): `/items/:id/geojson` --
    //     the legacy item-level endpoint that returns the FC
    //     directly. layer.source.layerKey is omitted in this case.
    //   - v3 (multi-layer): `/items/:id/layers/:layerKey/geojson` --
    //     the per-sublayer v3 endpoint. layer.source.layerKey
    //     carries the sublayer id; the Add Layer dialog generates
    //     one MapLayer per sublayer with this set so each sublayer
    //     renders as its own MapLibre source (correct per-geometry
    //     symbology, no point-and-polygon-in-one-FC mixup).
    // Layer-level boundary clip (#34) is forwarded via ?clip=<id>;
    // the server resolves the geo_boundary and ANDs an ST_Intersects
    // into the SELECT so the wire payload is already trimmed. Honored
    // for data-layer sources only -- external sources (geojson-url,
    // arcgis-rest) are out of our control and would need a client-
    // side MapLibre filter for the same effect.
    const base = layer.source.layerKey
      ? `/api/portal/items/${pathId(layer.source.itemId)}/layers/${encodeURIComponent(layer.source.layerKey)}/geojson`
      : `/api/portal/items/${pathId(layer.source.itemId)}/geojson`;
    // #79: per-layer boundary wins over the map-level clip; if the
    // layer didn't set one, fall back to the map's clipBoundaryId
    // so every layer reads through the same view-scope polygon.
    const effectiveClip =
      layer.boundaryFilterItemId ?? mapClipBoundaryId ?? null;
    if (effectiveClip) {
      const qs = new URLSearchParams({ clip: effectiveClip });
      return `${base}?${qs}`;
    }
    return base;
  }
  if (layer.source.kind === 'arcgis-rest') {
    // Start with an empty collection. The camera-driven refetch
    // effect below calls setData once the initial viewport query
    // resolves; this keeps syncOverlays synchronous (no awaits in
    // the hot path) and lets MapLibre add the source immediately
    // so downstream paint / hover / click layers attach.
    return { type: 'FeatureCollection', features: [] };
  }
  if (layer.source.kind === 'postgis-live') {
    // #158: same pattern as arcgis-rest. The camera-driven effect
    // (postgisLiveControllers below) issues a POST against the
    // portal-api postgis-live/:serviceItemId/features endpoint on
    // every moveend and replaces the source data.
    return { type: 'FeatureCollection', features: [] };
  }
  return null;
}

/**
 * Build popup HTML from a feature's properties. Honors popup.fields
 * (order + subset) when non-empty; otherwise shows everything.
 * Renders as a definition list for screen readers.
 *
 * Values are HTML-escaped because they're user-provided data.
 */
export function renderPopupHtml(
  layer: MapLayer,
  props: Record<string, unknown>,
  locale: SupportedLocale = DEFAULT_LOCALE,
  codeLabels?: PopupCodeLabels,
  related?: PopupRelatedGroup[],
): string {
  // Pick-list fields show their label; the stored code is untouched.
  const rawProps = props;
  props = applyPopupCodeLabels(props, codeLabels?.codes);
  // Number fields follow the owner's decimals / separator setting and
  // the viewer's language; the field's display name replaces its code name.
  const fieldInfo = codeLabels?.fields;
  const numberText = (k: string, v: unknown): string | null =>
    popupNumberText(codeLabels, rawProps, k, v, locale);
  // renderTemplate already HTML-escapes interpolated values, so the
  // template branch is safe to drop in raw.  The fallback branch uses
  // the layer's display title, which is plain text from the layer
  // config, so escape it here.  Without this split, the template
  // branch double-escaped (e.g. "Erickson's" rendered as
  // "Erickson&#39;s" in the popup heading).
  const title = layer.popup.titleTemplate
    ? sanitizePopupHtml(renderTemplate(layer.popup.titleTemplate, props, locale, numberText))
    : escapeHtml(layer.title);

  // Body shape depends on mode. Template mode passes through author
  // markup with values HTML-escaped; picked / all render as a
  // definition list so unstyled layers still look decent. The 'all'
  // path filters out underscore-prefixed properties (system metadata
  // like _created_by, _edited_at) so they don't pollute the body --
  // the dedicated metadata footer renders them explicitly.
  // Popup layout `panel`: the small hover preview shows the title and the key facts only.
  // The click opens the docked panel instead (see FeaturePanel).
  if (layer.popup.mode === 'panel') {
    const fields = Object.entries(fieldInfo ?? {}).map(([name, f]) => ({
      name,
      type: f.type,
      label: f.label,
      nullable: true,
      ...(f.display ? { display: f.display } : {}),
    }));
    // The panel model needs the viewer's time zone. A browser that gives none (or throws) gets the
    // layer's name alone, which is still a working hover.
    let model: ReturnType<typeof buildPanelModel> | null = null;
    try {
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (timeZone) {
        // `props` already carries pick-list labels in place of stored codes.
        model = buildPanelModel({
          popup: layer.popup,
          fields,
          props,
          layerTitle: layer.title || layer.id,
          locale,
          timeZone,
        });
      }
    } catch {
      model = null;
    }
    if (!model) return `<div class="gg-popup"><div class="gg-popup-title">${escapeHtml(layer.title)}</div></div>`;
    const facts = model.keyFacts
      .map((k) => `<div class="gg-popup-row"><dt>${escapeHtml(k.label)}</dt><dd>${escapeHtml(k.value)}</dd></div>`)
      .join('');
    return `<div class="gg-popup"><div class="gg-popup-title">${escapeHtml(model.title)}</div>${facts ? `<dl>${facts}</dl>` : ''}</div>`;
  }
  let body: string;
  if (layer.popup.mode === 'template' && layer.popup.bodyTemplate) {
    body = `<div class="gg-popup-body">${sanitizePopupHtml(
      renderTemplate(layer.popup.bodyTemplate, props, locale, numberText),
    )}</div>`;
  } else {
    const keys =
      layer.popup.mode === 'picked'
        ? layer.popup.fields
        : Object.keys(props)
            .filter((k) => !k.startsWith('_'))
            .sort();
    const exprLabels = new Map(
      (layer.expressions ?? []).map((x) => [`${EXPRESSION_FIELD_PREFIX}${x.name}`, x.label || x.name]),
    );
    const rows = keys
      .map((k) => {
        const v = props[k];
        if (v === null || v === undefined || v === '') return '';
        return `
          <div class="gg-popup-row">
            <dt>${escapeHtml(exprLabels.get(k) ?? popupFieldName(fieldInfo, k))}</dt>
            <dd>${escapeHtml(numberText(k, v) ?? formatTimedValue(v, locale) ?? String(v))}</dd>
          </div>
        `;
      })
      .filter(Boolean)
      .join('');
    body = `<dl>${rows || '<div class="gg-popup-empty">No properties</div>'}</dl>`;
  }

  // Editor-tracking footer (#39). Renders only when at least one of
  // the four metadata fields is present on the feature, so plain
  // (non-PostGIS) layers and external services don't get an empty
  // footer. Created-by and edited-by show as user ids today; a
  // follow-up can resolve them to display names.
  const metaFooter = renderEditorFooter(props, locale);

  return `
    <div class="gg-popup">
      <div class="gg-popup-title">${title}</div>
      ${body}
      ${renderRelatedHtml(related)}
      ${metaFooter}
    </div>
  `;
}

/** The related records under a popup's attributes: one short list per related table. */
/** A field's display name, or its stored name when it has none. */
function popupFieldName(info: PopupCodeLabels['fields'] | undefined, key: string): string {
  const label = info?.[key]?.label?.trim();
  return label ? label : key;
}

function renderRelatedHtml(groups: PopupRelatedGroup[] | undefined): string {
  if (!groups || groups.length === 0) return '';
  return groups
    .map((g) => {
      const items = g.lines.map((l) => `<li>${escapeHtml(l)}</li>`).join('');
      const count = g.capped ? `${g.count}+` : String(g.count);
      return `<div class="gg-popup-related"><div class="gg-popup-related-title">${escapeHtml(g.label)} (${count})</div><ul>${items}</ul></div>`;
    })
    .join('');
}

/**
 * Build the "Created by X on Y, last edited by Z on W" footer from
 * the underscore-prefixed editor metadata that v2 / v3 features
 * surface. Returns an empty string when none of the four fields are
 * present so the popup stays compact for layers that don't have
 * editor tracking.
 */
function renderEditorFooter(
  props: Record<string, unknown>,
  locale: SupportedLocale = DEFAULT_LOCALE,
): string {
  const createdBy = props._created_by;
  const createdAt = props._created_at;
  const editedBy = props._edited_by;
  const editedAt = props._edited_at;
  if (!createdBy && !createdAt && !editedBy && !editedAt) return '';

  const parts: string[] = [];
  if (createdBy || createdAt) {
    // An id that does not resolve (a signed-out visitor cannot read user
    // names) is left out; a shortened id means nothing to a reader.
    const who = createdBy ? resolvedUserOrNull(createdBy) : null;
    const when = createdAt ? formatPopupDate(createdAt, locale) : 'unknown';
    parts.push(who ? `Created by ${who} on ${when}` : `Created on ${when}`);
  }
  // Only show "last edited" when the timestamps differ -- if a row
  // has only ever been created (created_at === edited_at), surfacing
  // the same line twice is noise.
  if (
    (editedBy || editedAt) &&
    !(editedAt === createdAt && editedBy === createdBy)
  ) {
    const who = editedBy ? resolvedUserOrNull(editedBy) : null;
    const when = editedAt ? formatPopupDate(editedAt, locale) : 'unknown';
    parts.push(who ? `Last edited by ${who} on ${when}` : `Last edited on ${when}`);
  }

  return `<div class="gg-popup-meta">${parts.join('<br />')}</div>`;
}

/**
 * The display name of an editor-tracking principal, HTML-escaped, or
 * null while it cannot be resolved (not looked up yet, or not readable
 * by this viewer). The lookup is queued as a side effect, so the next
 * popup shows the name. Non-string values pass through stringified.
 */
function resolvedUserOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return escapeHtml(String(value));
  const name = peekCachedUserName(value);
  return name ? escapeHtml(name) : null;
}

function formatPopupDate(
  value: unknown,
  locale: SupportedLocale = DEFAULT_LOCALE,
): string {
  if (typeof value !== 'string') return escapeHtml(String(value));
  try {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return escapeHtml(value);
    return escapeHtml(formatDateTime(d, locale));
  } catch {
    return escapeHtml(value);
  }
}

/**
 * Handlebars-lite interpolation.
 *
 *   {{field}}               → raw value
 *   {{field | upper}}       → uppercased
 *   {{field | lower}}       → lowercased
 *   {{price | number}}      → locale-formatted number
 *   {{price | currency}}    → locale currency (user's default)
 *   {{date | date}}         → locale-formatted date/time
 *   {{date | date:short}}   → short date
 *
 * Template literals are rendered as HTML so authors can use small
 * markup (`<br>`, `<strong>`). Values are always HTML-escaped, so a
 * property containing `<script>` can't inject behavior.
 */
function renderTemplate(
  template: string,
  props: Record<string, unknown>,
  locale: SupportedLocale = DEFAULT_LOCALE,
  numberText?: (key: string, value: unknown) => string | null,
): string {
  return template.replace(
    /\{\{\s*([\w.-]+)\s*(?:\|\s*([\w.-]+)(?:\s*:\s*([^}]+))?\s*)?\}\}/g,
    (_, key: string, formatter?: string, arg?: string) => {
      const raw = props[key];
      if (raw === undefined || raw === null) return '';
      const formatted =
        (!formatter ? numberText?.(key, raw) : null) ?? applyFormatter(raw, formatter, arg, locale);
      return escapeHtml(formatted);
    },
  );
}

function applyFormatter(
  raw: unknown,
  formatter: string | undefined,
  arg: string | undefined,
  locale: SupportedLocale = DEFAULT_LOCALE,
): string {
  const str = String(raw);
  if (!formatter) return str;
  switch (formatter.toLowerCase()) {
    case 'upper':
      return str.toUpperCase();
    case 'lower':
      return str.toLowerCase();
    case 'number': {
      const n = Number(str);
      if (Number.isNaN(n)) return str;
      return formatNumber(n, locale);
    }
    case 'currency': {
      const n = Number(str);
      if (Number.isNaN(n)) return str;
      const currency = arg?.trim() || 'USD';
      try {
        return formatNumber(n, locale, { style: 'currency', currency });
      } catch {
        return formatNumber(n, locale);
      }
    }
    case 'date': {
      const d = new Date(str);
      if (Number.isNaN(d.getTime())) return str;
      const style = (arg?.trim() as 'short' | 'long' | 'full' | undefined) ?? 'medium';
      try {
        return new Intl.DateTimeFormat(locale, { dateStyle: style }).format(d);
      } catch {
        return formatDateTime(d, locale);
      }
    }
    default:
      return str;
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
