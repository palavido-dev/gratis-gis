// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

/**
 * What's Here (#796): pick an area on the map and see what every layer
 * has inside it.
 *
 * One panel, top to bottom in the order a person thinks: where (draw,
 * a point, an address, or picked features), how far around it, then
 * the answer. Results come in as soon as there is an area, with no
 * setup: every visible layer reports its count, and polygon and line
 * layers report how much of them lies inside the area. Any layer can
 * be broken down by a category, which is the site-screen answer
 * ("148 acres of row crop, 27 of rural residential").
 *
 * Shared by the map builder's toolbar and the app widget, the way the
 * elevation profile is.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type * as maplibregl from 'maplibre-gl';
import {
  BookmarkPlus,
  Circle as CircleIcon,
  Download,
  FileText,
  Hexagon,
  Link2,
  Loader2,
  MapPin,
  MousePointerClick,
  PenLine,
  RotateCcw,
  ScanSearch,
  Search,
  Square,
  Timer,
  Upload,
  X,
  ZoomIn,
} from 'lucide-react';
import {
  formatAreaAuto,
  type WhatsHereCountPart,
  type WhatsHereLayerSetting,
  formatAreaExact,
  formatAreaLocale,
  isImperialAreaUnit,
  type MapLayer,
} from '@gratis-gis/shared-types';

import { useLocale, useT } from '@/lib/i18n/locale-context';
import {
  appendToMarkup,
  MAX_MARKUP_VERTICES,
  vertexCount,
  type MarkupSaveContext,
} from '@/lib/markup-append';
import { importSpatialFile } from '@/lib/spatial-import';
import { clientUuid } from '@/lib/uuid';
import {
  AREA_UNIT_LABELS,
  DISTANCE_UNIT_LABELS,
  formatLengthIn,
  squareMetersPerAreaUnit,
  type AreaUnit,
  type DistanceUnit,
} from '@/lib/measure';
import {
  AreaExpiredError,
  DISTANCE_PRESETS,
  applyLayerSettings,
  formatTotal,
  figureCount,
  figureValue,
  figuresFor,
  initialSelections,
  type CountMethod,
  type Figure,
  type ScreenRow,
  usableBreakdowns,
  clearShareHash,
  decodeSharedArea,
  encodeSharedArea,
  readShareHash,
  shareUrl,
  MAX_DISTANCE_METERS,
  MAX_REPORT_LAYERS,
  MAX_SUM_FIELDS,
  POINT_DEFAULT_METERS,
  initialUnits,
  profileUnitSystem,
  rememberUnits,
  percentOfArea,
  pickedAreaGeometry,
  registerArea,
  requestReport,
  screenCsv,
  screenLayer,
  screenLayers,
  snapshotMap,
  toMeters,
  type LayerScreen,
  type ResolvedArea,
  type SharedArea,
  type UnitSystem,
} from '@/lib/whats-here';
import { fetchFeatureFromServer } from '../fetch-feature';
import { geocode, type SearchResult } from '../search-sources';
import {
  setDrawMode,
  startDraw,
  useCrosshairCursor,
  useTerraDraw,
  type DrawMode,
} from '../use-terra-draw';
import {
  DEFAULT_TRAVEL_MINUTES,
  fetchTravelAvailable,
  fetchTravelRings,
  TRAVEL_DIRECTIONS,
  type TravelDirection,
  parseCustomMinutes,
  travelRingSquareMeters,
  toggleMinutes,
  TRAVEL_BY,
  TRAVEL_MINUTES,
  travelAreaLabel,
  type TravelBy,
  type TravelOrigin,
  type TravelRing,
} from '@/lib/travel-time';
import { useScreenLayers, type ScreenLayerInfo } from './use-screen-layers';

// 'link' is an area that came in from outside the panel (a share link
// or an uploaded file): shown as is, not in the mode switch. Picking a
// mode starts over from there.
type AreaMode = 'draw' | 'point' | 'address' | 'features' | 'link' | 'travel';
type DrawShape = 'polygon' | 'rectangle' | 'circle' | 'freehand';

interface PickedFeature {
  key: string;
  layerTitle: string;
  label: string;
  geometry: GeoJSON.Geometry;
}

type LayerState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'done'; screen: LayerScreen };

export interface WhatsHereToolProps {
  map: maplibregl.Map | null;
  open: boolean;
  onClose: () => void;
  /** The map's layers. Visible data layers are screened. */
  mapLayers: MapLayer[];
  /** Fired while the tool owns map clicks, so the host disarms others. */
  onDrawActiveChange?: (active: boolean) => void;
  /** Metric or imperial. Defaults to the user's profile setting. */
  unitSystem?: UnitSystem;
  /** Author's default units (an app widget's settings). The user can
   *  still change them, and their own last choice wins next time. */
  defaultAreaUnit?: AreaUnit;
  defaultLengthUnit?: DistanceUnit;
  /** An area from a share link (useSharedWhatsHere). Applied once,
   *  the first time the panel is open with it. */
  shared?: SharedArea | null;
  /** Lets the area be saved to the map's markup. Left out where there
   *  is no markup to save to (apps, a signed-out viewer). */
  markup?: MarkupSaveContext | undefined;
  /** The public map or app this tool is on. Sent with the area so a
   *  hosted install can tell which organization it counts against. When
   *  left out, the first screened layer's item stands in. */
  itemId?: string | undefined;
  /** The author's totals ahead of time (an app widget's settings,
   *  #858): hidden layers, the number fields added up on open with
   *  their labels and formats, and the "Detail by" field. */
  layerSettings?: WhatsHereLayerSetting[] | undefined;
  /** When false the panel offers no checkboxes or "Detail by" and
   *  shows the author's totals only. Default true. */
  allowChangeTotals?: boolean | undefined;
}

/**
 * The area in the page's `#wh=` share link, once decoded. A host opens
 * the panel when this turns non-null and passes it on as `shared`.
 */
export function useSharedWhatsHere(): SharedArea | null {
  const [shared, setShared] = useState<SharedArea | null>(null);
  useEffect(() => {
    let live = true;
    const check = () => {
      const code = readShareHash();
      if (!code) return;
      void decodeSharedArea(code).then((area) => {
        if (!live) return;
        // A fresh object each time, so a link pasted into a tab that
        // already shows this map applies again.
        if (area) setShared({ ...area });
        else clearShareHash();
      });
    };
    check();
    window.addEventListener('hashchange', check);
    return () => {
      live = false;
      window.removeEventListener('hashchange', check);
    };
  }, []);
  return shared;
}

const OVERLAY_SOURCE = 'whats-here';
const OVERLAY_FILL = 'whats-here:fill';
const OVERLAY_LINE = 'whats-here:line';
const OVERLAY_CASING = 'whats-here:casing';
const OVERLAY_POINT = 'whats-here:point';
const PICKED_SOURCE = 'whats-here:picked';
const PICKED_FILL = 'whats-here:picked-fill';
const PICKED_LINE = 'whats-here:picked-line';
const AREA_COLOR = '#0284c7';
const PICK_COLOR = '#f59e0b';
/** Maps shorter than this get the full-height panel placement. */
const COMPACT_BELOW_PX = 600;
/** Shapes one uploaded file may bring in. A site screen is a handful;
 *  a county's parcels are a data layer, not an area. */
const MAX_UPLOAD_SHAPES = 2000;
const UPLOAD_ACCEPT = '.geojson,.json,.kml,.kmz,.zip,.gpkg';

function hasArea(g: GeoJSON.Geometry): boolean {
  if (g.type === 'GeometryCollection') return g.geometries.some(hasArea);
  return g.type === 'Polygon' || g.type === 'MultiPolygon';
}
/** Wait this long after the last edit before asking the server. */
const RERUN_DELAY_MS = 350;

const DRAW_MODE: Record<DrawShape, DrawMode> = {
  polygon: 'polygon',
  rectangle: 'rectangle',
  circle: 'circle',
  freehand: 'freehand',
};

export function WhatsHereTool({
  map,
  open,
  onClose,
  mapLayers,
  onDrawActiveChange,
  unitSystem,
  defaultAreaUnit,
  defaultLengthUnit,
  layerSettings,
  allowChangeTotals,
  shared,
  markup,
  itemId,
}: WhatsHereToolProps) {
  const t = useT();
  const locale = useLocale();
  const [system] = useState<UnitSystem>(() => unitSystem ?? profileUnitSystem(locale));
  const [mode, setMode] = useState<AreaMode>('draw');
  const [shape, setShape] = useState<DrawShape>('polygon');
  // The shape as the user made it, before the distance.
  const [source, setSource] = useState<GeoJSON.Geometry | null>(null);
  const [distanceMeters, setDistanceMeters] = useState(0);
  const [customOpen, setCustomOpen] = useState(false);
  const [customValue, setCustomValue] = useState('');
  const [customUnit, setCustomUnit] = useState<DistanceUnit>(
    system === 'metric' ? 'meters' : 'feet',
  );
  const [area, setArea] = useState<ResolvedArea | null>(null);
  const [areaError, setAreaError] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const [results, setResults] = useState<Record<string, LayerState>>({});
  // The author's choices open the panel; a viewer may change them
  // unless the author said not to.
  const [rawBreakdowns, setBreakdowns] = useState<Record<string, string>>(
    () => initialSelections(layerSettings).breakdowns,
  );
  // How each polygon layer's amounts are counted, and which number
  // fields are amounts to scale (#862).
  const [parts, setParts] = useState<Record<string, WhatsHereCountPart>>(
    () => initialSelections(layerSettings).parts,
  );
  const [amounts, setAmounts] = useState<Record<string, string[]>>(
    () => initialSelections(layerSettings).amounts,
  );
  // Map layer id to the number fields its results add up.
  const [sums, setSums] = useState<Record<string, string[]>>(
    () => initialSelections(layerSettings).sums,
  );
  const [units, setUnits] = useState(() =>
    initialUnits({
      system,
      author: { areaUnit: defaultAreaUnit, lengthUnit: defaultLengthUnit },
    }),
  );
  const { areaUnit, lengthUnit } = units;
  const changeUnits = (patch: Partial<typeof units>) => {
    const next = { ...units, ...patch };
    setUnits(next);
    rememberUnits(next);
  };
  const [picked, setPicked] = useState<PickedFeature[]>([]);
  const [pickError, setPickError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [places, setPlaces] = useState<SearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [placeLabel, setPlaceLabel] = useState<string | null>(null);
  const [reporting, setReporting] = useState(false);
  const [reportError, setReportError] = useState<string | null>(null);
  const [linkNote, setLinkNote] = useState<string | null>(null);
  const [linkFallback, setLinkFallback] = useState<string | null>(null);
  // What the 'link' mode says about where its area came from.
  const [givenNote, setGivenNote] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const uploadRef = useRef<HTMLInputElement | null>(null);
  const [savingMarkup, setSavingMarkup] = useState(false);
  const [markupNote, setMarkupNote] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  // Travel time (#857): where from, how, and for how long. The area
  // that is screened is one of the drawn rings (travelShown).
  const [travelAvailable, setTravelAvailable] = useState(false);
  const [travelOrigin, setTravelOrigin] = useState<TravelOrigin | null>(null);
  const [travelOriginBy, setTravelOriginBy] = useState<'map' | 'address'>('map');
  const [travelBy, setTravelBy] = useState<TravelBy>('auto');
  const [travelDirection, setTravelDirection] = useState<TravelDirection>('from');
  const [travelTimes, setTravelTimes] = useState<number[]>([...DEFAULT_TRAVEL_MINUTES]);
  const [travelRings, setTravelRings] = useState<TravelRing[] | null>(null);
  const [customMinutes, setCustomMinutes] = useState('');
  const [travelShown, setTravelShown] = useState<number | null>(null);
  const [travelWorking, setTravelWorking] = useState(false);
  const [travelError, setTravelError] = useState<string | null>(null);
  const modeRef = useRef<AreaMode>(mode);
  modeRef.current = mode;
  // What the area is, for the PDF, the CSV, a saved outline and a
  // share link: the place an address named, or the travel time.
  const travelLabelFor = (minutes: number): string | null =>
    travelOrigin
      ? travelAreaLabel(
          travelBy,
          minutes,
          travelOrigin,
          {
            by: {
              auto: t('whatsHere.travelBy.auto'),
              pedestrian: t('whatsHere.travelBy.pedestrian'),
              bicycle: t('whatsHere.travelBy.bicycle'),
            },
            minutes: t('whatsHere.travelWordMinutes'),
            from: t('whatsHere.travelWordFrom'),
            to: t('whatsHere.travelWordTo'),
            here: t('whatsHere.travelWordHere'),
            estimate: t('whatsHere.travelWordEstimate'),
          },
          travelDirection,
        )
      : null;
  const areaLabel =
    mode === 'travel' && travelShown !== null
      ? travelLabelFor(travelShown)
      : (mode === 'address' || mode === 'link') && placeLabel
        ? placeLabel
        : null;

  const { layers: loadedLayers, loading: layersLoading } = useScreenLayers(mapLayers, open);
  const layers = useMemo(
    () => applyLayerSettings(loadedLayers, layerSettings),
    [loadedLayers, layerSettings],
  );
  const orgItemIdRef = useRef<string | undefined>(undefined);
  orgItemIdRef.current = itemId ?? layers[0]?.itemId;
  // A "Detail by" field the layer no longer has (the author's default,
  // or a shared link's) is dropped, not shown as one empty category.
  const breakdowns = useMemo(
    () => usableBreakdowns(rawBreakdowns, layers),
    [rawBreakdowns, layers],
  );
  const layersRef = useRef(layers);
  layersRef.current = layers;

  useEffect(() => {
    onDrawActiveChange?.(open);
  }, [open, onDrawActiveChange]);

  // The Travel time mode is offered only when the install has built
  // travel time data and its engine answers.
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void fetchTravelAvailable(controller.signal).then((yes) => {
      if (!controller.signal.aborted) setTravelAvailable(yes);
    });
    return () => controller.abort();
  }, [open]);

  // ---- Drawing --------------------------------------------------------

  const drawing =
    open &&
    (mode === 'draw' || mode === 'point' || (mode === 'travel' && travelOriginBy === 'map'));
  const { draw, ready } = useTerraDraw(drawing ? map : null, { snapping: false });
  const [finished, setFinished] = useState(false);
  useCrosshairCursor(map, open && ((drawing && !finished) || mode === 'features'));

  // Freehand is press and drag, so a drag must draw, not pan. Turn the
  // map's drag panning off until the shape is finished.
  const freehandDrawing = open && mode === 'draw' && shape === 'freehand' && !finished;
  useEffect(() => {
    if (!map || !freehandDrawing) return;
    const wasOn = map.dragPan.isEnabled();
    map.dragPan.disable();
    return () => {
      if (wasOn) map.dragPan.enable();
    };
  }, [map, freehandDrawing]);

  useEffect(() => {
    if (!draw || !ready || !drawing) return;
    startDraw(draw);
    setDrawMode(draw, mode === 'draw' ? DRAW_MODE[shape] : 'point');
  }, [draw, ready, drawing, mode, shape]);

  // A finished shape stays selected so it can be dragged and reshaped;
  // every change after that reruns the screen.
  useEffect(() => {
    if (!draw || !ready || !drawing) return;
    const readShape = () => {
      const snap = draw.getSnapshot();
      for (let i = snap.length - 1; i >= 0; i--) {
        const f = snap[i]!;
        const m = f.properties?.mode;
        if (m === 'select' || !f.geometry) continue;
        const g = f.geometry as GeoJSON.Geometry;
        if (g.type === 'Point' || g.type === 'Polygon') return g;
      }
      return null;
    };
    // In Travel time the drawn point is where from, not the area.
    const applyDrawn = (g: GeoJSON.Geometry | null) => {
      if (modeRef.current === 'travel') {
        if (g?.type === 'Point')
          setTravelOrigin({ lon: g.coordinates[0]!, lat: g.coordinates[1]! });
        return;
      }
      setSource(g);
    };
    const onFinish = (id: string | number, context?: { action?: string }) => {
      if (context?.action && context.action !== 'draw') return;
      window.setTimeout(() => {
        try {
          if (!draw.hasFeature(id)) return;
          // One shape at a time: drop any earlier one.
          for (const f of draw.getSnapshot()) {
            if (f.id !== id && f.properties?.mode !== 'select') draw.removeFeatures([f.id!]);
          }
          setDrawMode(draw, 'select');
          draw.selectFeature(id);
          setFinished(true);
          applyDrawn(readShape());
        } catch {
          /* tool closed in the meantime */
        }
      }, 0);
    };
    const onChange = (_ids: Array<string | number>, type: string) => {
      if (type === 'delete') return;
      if (!finished) return;
      const g = readShape();
      if (g) applyDrawn(g);
    };
    draw.on('finish', onFinish);
    draw.on('change', onChange);
    return () => {
      try {
        draw.off('finish', onFinish);
        draw.off('change', onChange);
      } catch {
        /* unmount race */
      }
    };
  }, [draw, ready, drawing, finished]);

  const clearDrawing = useCallback(() => {
    try {
      draw?.clear();
    } catch {
      /* not started */
    }
    setFinished(false);
    if (draw && drawing) setDrawMode(draw, mode === 'draw' ? DRAW_MODE[shape] : 'point');
  }, [draw, drawing, mode, shape]);

  // In Travel time, once the start point is placed, a click elsewhere on
  // the map moves it there. The point can still be dragged; without this
  // a new click did nothing until Start over was pressed (#946).
  useEffect(() => {
    if (!open || !map || !draw || !ready) return;
    if (mode !== 'travel' || travelOriginBy !== 'map' || !finished) return;
    const onClick = (e: maplibregl.MapMouseEvent) => {
      try {
        const point = draw
          .getSnapshot()
          .find((f) => f.geometry.type === 'Point' && f.properties?.mode !== 'select');
        if (!point || point.id === undefined) return;
        const { lng, lat } = e.lngLat;
        draw.updateFeatureGeometry(point.id, { type: 'Point', coordinates: [lng, lat] });
        // Keep it selected so it stays draggable.
        draw.selectFeature(point.id);
        setTravelOrigin({ lon: lng, lat });
      } catch {
        /* tool closed in the meantime */
      }
    };
    map.on('click', onClick);
    return () => {
      map.off('click', onClick);
    };
  }, [open, map, draw, ready, mode, travelOriginBy, finished]);

  // ---- Picking features ----------------------------------------------

  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  useEffect(() => {
    if (!open || !map || mode !== 'features') return;
    const onClick = (e: maplibregl.MapMouseEvent) => {
      const byId = new Map(layersRef.current.map((l) => [`gg:${l.mapLayerId}`, l]));
      const hits = map.queryRenderedFeatures(e.point).filter((h) => byId.has(h.source));
      const hit = hits[0];
      if (!hit) return;
      const layer = byId.get(hit.source)!;
      const id = String(hit.properties?._global_id ?? hit.id ?? '');
      if (!id) return;
      const key = `${layer.mapLayerId}:${id}`;
      if (pickedRef.current.some((p) => p.key === key)) {
        setPicked((cur) => cur.filter((p) => p.key !== key));
        return;
      }
      setPickError(null);
      // The tile copy of a shape is cut at tile edges and simplified,
      // so the screen asks for the stored geometry.
      void fetchFeatureFromServer(layer.itemId, layer.layerKey, id, t('whatsHere.pickFailed'))
        .then((f) => {
          if (!f) return;
          const raw = layer.labelField ? f.properties[layer.labelField] : null;
          const label =
            raw !== null && raw !== undefined && String(raw).trim() !== ''
              ? String(raw)
              : t('whatsHere.unnamedFeature');
          setPicked((cur) =>
            cur.some((p) => p.key === key)
              ? cur
              : [...cur, { key, layerTitle: layer.title, label, geometry: f.geometry }],
          );
        })
        .catch((err: unknown) =>
          setPickError(err instanceof Error ? err.message : t('whatsHere.pickFailed')),
        );
    };
    map.on('click', onClick);
    return () => {
      map.off('click', onClick);
    };
  }, [open, map, mode, t]);

  useEffect(() => {
    if (mode !== 'features') return;
    setSource(pickedAreaGeometry(picked.map((p) => p.geometry)));
  }, [mode, picked]);

  // ---- Address --------------------------------------------------------

  const addressSearching =
    mode === 'address' || (mode === 'travel' && travelOriginBy === 'address');
  useEffect(() => {
    if (!addressSearching) return;
    const q = query.trim();
    if (q.length < 3) {
      setPlaces([]);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setSearching(true);
      geocode(q, controller.signal)
        .then((rows) => setPlaces(rows.filter((r) => r.center !== null).slice(0, 6)))
        .catch(() => setPlaces([]))
        .finally(() => setSearching(false));
    }, 300);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [addressSearching, query]);

  // An address is usually somewhere off screen; show it once its area
  // has resolved. Drawn and picked areas are already in view.
  const flyOnResolveRef = useRef(false);

  function choosePlace(p: SearchResult) {
    if (!p.center) return;
    flyOnResolveRef.current = true;
    setPlaceLabel(p.label);
    setPlaces([]);
    setQuery(p.label);
    if (mode === 'travel') {
      // The starting point of a travel time, not an area to screen.
      setTravelOrigin({ lon: p.center[0], lat: p.center[1], label: p.label });
      return;
    }
    // An address is a spot; without a distance it finds only what is
    // under that spot. Offer a sensible radius the first time.
    if (distanceMeters === 0) setDistanceMeters(POINT_DEFAULT_METERS[system]);
    setSource({ type: 'Point', coordinates: p.center });
  }

  // A tapped point with no distance only finds what lies under it,
  // which is rarely the question. Default it once.
  useEffect(() => {
    if (mode === 'point' && source?.type === 'Point' && distanceMeters === 0) {
      setDistanceMeters(POINT_DEFAULT_METERS[system]);
    }
    // Only when a point first appears.
  }, [mode, source?.type]);

  // ---- Travel time ----------------------------------------------------

  useEffect(() => {
    if (!open || mode !== 'travel') return;
    if (!travelOrigin) {
      setTravelRings(null);
      setTravelShown(null);
      setTravelError(null);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setTravelWorking(true);
      setTravelError(null);
      fetchTravelRings(
        travelOrigin,
        travelBy,
        travelTimes,
        t('whatsHere.travelFailed'),
        controller.signal,
        t('whatsHere.travelBusy'),
        travelDirection,
      )
        .then((rings) => {
          if (controller.signal.aborted) return;
          setTravelRings(rings);
          // Keep the ring being looked at when it is still there;
          // otherwise start with the largest.
          setTravelShown((cur) =>
            cur !== null && rings.some((r) => r.minutes === cur)
              ? cur
              : rings[rings.length - 1]!.minutes,
          );
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          setTravelRings(null);
          setTravelShown(null);
          setTravelError(err instanceof Error ? err.message : t('whatsHere.travelFailed'));
        })
        .finally(() => {
          if (!controller.signal.aborted) setTravelWorking(false);
        });
    }, RERUN_DELAY_MS);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      setTravelWorking(false);
    };
  }, [open, mode, travelOrigin, travelBy, travelDirection, travelTimes, t]);

  // The ring being looked at is the area the layers are screened against.
  useEffect(() => {
    if (mode !== 'travel') return;
    const ring = travelRings?.find((r) => r.minutes === travelShown);
    setSource(ring ? ring.geometry : null);
  }, [mode, travelRings, travelShown]);

  // ---- Screening ------------------------------------------------------

  const runRef = useRef(0);
  const areaRef = useRef<ResolvedArea | null>(null);
  const breakdownsRef = useRef(breakdowns);
  breakdownsRef.current = breakdowns;
  const sumsRef = useRef(sums);
  sumsRef.current = sums;
  const partsRef = useRef(parts);
  partsRef.current = parts;
  const amountsRef = useRef(amounts);
  amountsRef.current = amounts;
  const methodOf = (id: string): CountMethod => ({
    part: partsRef.current[id] ?? 'whole',
    amounts: amountsRef.current[id] ?? [],
  });

  const screenAll = useCallback(
    async (resolved: ResolvedArea, run: number, signal: AbortSignal) => {
      const current = layersRef.current;
      // A map with no data layers has nothing to screen; the area is still measured.
      if (current.length === 0) return;
      // Keep the last answer on screen while the new one comes in, so
      // dragging a vertex does not blank every card on each step.
      setResults((cur) =>
        Object.fromEntries(
          current.map((l): [string, LayerState] => {
            const prev = cur[l.mapLayerId];
            return [l.mapLayerId, prev?.status === 'done' ? prev : { status: 'loading' }];
          }),
        ),
      );
      // One combined request for every layer, so a big screening map
      // does not spend the public mirror's 60 a minute on one area.
      let answers: Array<LayerScreen | Error>;
      try {
        answers = await screenLayers(
          current.map((layer) => ({
            layer,
            breakdownField: breakdownsRef.current[layer.mapLayerId] ?? null,
            sumFields: sumsRef.current[layer.mapLayerId] ?? [],
            method: methodOf(layer.mapLayerId),
          })),
          resolved.id,
          signal,
        );
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof AreaExpiredError) throw err;
        const message = err instanceof Error ? err.message : t('whatsHere.layerFailed');
        answers = current.map(() => new Error(message));
      }
      if (runRef.current !== run) return;
      setResults(
        Object.fromEntries(
          current.map((layer, i): [string, LayerState] => {
            const a = answers[i]!;
            return [
              layer.mapLayerId,
              a instanceof Error
                ? { status: 'error', message: a.message || t('whatsHere.layerFailed') }
                : { status: 'done', screen: a },
            ];
          }),
        ),
      );
    },
    [t],
  );

  useEffect(() => {
    if (!open) return;
    if (!source) {
      areaRef.current = null;
      setArea(null);
      setResults({});
      return;
    }
    // No data layers still has an area to measure (it showed a dash, #946); screenAll over no layers does nothing.
    const run = ++runRef.current;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void (async () => {
        setResolving(true);
        setAreaError(null);
        try {
          let resolved = await registerArea(
            source,
            distanceMeters,
            t('whatsHere.areaFailed'),
            controller.signal,
            orgItemIdRef.current,
          );
          if (runRef.current !== run) return;
          areaRef.current = resolved;
          setArea(resolved);
          if (flyOnResolveRef.current && map) {
            flyOnResolveRef.current = false;
            const [w, s, e, n] = resolved.bbox;
            map.fitBounds(
              [
                [w, s],
                [e, n],
              ],
              { padding: 80, maxZoom: 17, duration: 800 },
            );
          }
          try {
            await screenAll(resolved, run, controller.signal);
          } catch (err) {
            if (!(err instanceof AreaExpiredError)) throw err;
            // Pruned between register and read: register once more.
            resolved = await registerArea(
              source,
              distanceMeters,
              t('whatsHere.areaFailed'),
              controller.signal,
              orgItemIdRef.current,
            );
            areaRef.current = resolved;
            setArea(resolved);
            await screenAll(resolved, run, controller.signal);
          }
        } catch (err) {
          if (controller.signal.aborted || runRef.current !== run) return;
          setAreaError(err instanceof Error ? err.message : t('whatsHere.areaFailed'));
        } finally {
          if (runRef.current === run) setResolving(false);
        }
      })();
    }, RERUN_DELAY_MS);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [open, map, source, distanceMeters, layers, screenAll, t]);

  // With several travel times, each layer also gets a table with one row
  // per band (0 to 5 min, 5 to 10 min, ...) and a total for the longest
  // time. The bands do not overlap: each cuts out the shorter time, so
  // the rows add up to the total.
  const [bandScreens, setBandScreens] = useState<
    Record<
      string,
      {
        bands: Array<{ from: number; to: number; screen: LayerScreen }>;
        total: LayerScreen;
        totalMinutes: number;
      }
    >
  >({});
  // The registered areas behind those tables, for the PDF.
  const [bandAreas, setBandAreas] = useState<{
    bands: Array<{ from: number; to: number; areaId?: string }>;
    totalAreaId: string;
    totalMinutes: number;
  } | null>(null);
  const bandKey = JSON.stringify([
    (travelRings ?? []).map((r) => r.minutes),
    layers.map((l) => l.mapLayerId),
    sums,
    parts,
    amounts,
    distanceMeters,
  ]);
  useEffect(() => {
    const rings =
      mode === 'travel' ? [...(travelRings ?? [])].sort((a, b) => a.minutes - b.minutes) : [];
    if (!open || rings.length < 2 || layersRef.current.length === 0) {
      setBandScreens({});
      setBandAreas(null);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const current = layersRef.current;
          const areaIds: Array<{ from: number; to: number; areaId?: string }> = [];
          const items = current.map((layer) => ({
            layer,
            breakdownField: null,
            sumFields: sumsRef.current[layer.mapLayerId] ?? [],
            method: methodOf(layer.mapLayerId),
          }));
          const bandAnswers: Array<{ from: number; to: number; answers: Array<LayerScreen | Error> }> = [];
          for (let i = 0; i < rings.length; i++) {
            const ring = rings[i]!;
            const previous = i > 0 ? rings[i - 1]! : null;
            let resolved: { id: string } | null = null;
            try {
              resolved = await registerArea(
                ring.geometry,
                distanceMeters,
                t('whatsHere.areaFailed'),
                controller.signal,
                orgItemIdRef.current,
                previous?.geometry,
              );
            } catch (e) {
              // Identical rings leave nothing in this band: a zero row.
              // Only the server's "area is empty" answer is a zero row;
              // any other failure is a real error and must not read 0.
              const emptyAnswer = e instanceof Error && e.message.startsWith('That area is empty');
              if (controller.signal.aborted || !previous || !emptyAnswer) throw e;
            }
            const from = previous?.minutes ?? 0;
            if (!resolved) {
              areaIds.push({ from, to: ring.minutes });
              bandAnswers.push({
                from,
                to: ring.minutes,
                answers: items.map(() => ({ total: { value: null, count: 0, measure: null } })),
              });
              continue;
            }
            areaIds.push({ from, to: ring.minutes, areaId: resolved.id });
            bandAnswers.push({
              from,
              to: ring.minutes,
              answers: await screenLayers(items, resolved.id, controller.signal),
            });
          }
          const outer = rings[rings.length - 1]!;
          const outerArea = await registerArea(
            outer.geometry,
            distanceMeters,
            t('whatsHere.areaFailed'),
            controller.signal,
            orgItemIdRef.current,
          );
          const totals = await screenLayers(items, outerArea.id, controller.signal);
          if (controller.signal.aborted) return;
          const out: typeof bandScreens = {};
          current.forEach((layer, i) => {
            const total = totals[i];
            if (!total || total instanceof Error) return;
            const bands: Array<{ from: number; to: number; screen: LayerScreen }> = [];
            for (const b of bandAnswers) {
              const a = b.answers[i];
              if (a && !(a instanceof Error)) bands.push({ from: b.from, to: b.to, screen: a });
            }
            if (bands.length === bandAnswers.length) {
              out[layer.mapLayerId] = { bands, total, totalMinutes: outer.minutes };
            }
          });
          setBandScreens(out);
          setBandAreas({ bands: areaIds, totalAreaId: outerArea.id, totalMinutes: outer.minutes });
        } catch {
          // The table is an extra. The main answer for the shown time stands.
          if (!controller.signal.aborted) {
            setBandScreens({});
            setBandAreas(null);
          }
        }
      })();
    }, RERUN_DELAY_MS + 400);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [open, mode, bandKey, t]);

  // Changing one layer's breakdown reruns that layer only.
  // Rerun one layer after its breakdown or its added-up fields change.
  const rescreenLayer = useCallback(
    (
      layer: ScreenLayerInfo,
      breakdownField: string | null,
      sumFields: string[],
      method?: CountMethod,
    ) => {
      const resolved = areaRef.current;
      if (!resolved) return;
      const run = runRef.current;
      setResults((cur) => ({ ...cur, [layer.mapLayerId]: { status: 'loading' } }));
      screenLayer({
        layer,
        areaId: resolved.id,
        breakdownField,
        sumFields,
        method: method ?? methodOf(layer.mapLayerId),
      })
        .then((screen) => {
          if (runRef.current === run) {
            setResults((cur) => ({ ...cur, [layer.mapLayerId]: { status: 'done', screen } }));
          }
        })
        .catch((err: unknown) => {
          if (runRef.current !== run) return;
          if (err instanceof AreaExpiredError) {
            // Nudge the main effect to register again.
            setSource((s) => (s ? structuredClone(s) : s));
            return;
          }
          setResults((cur) => ({
            ...cur,
            [layer.mapLayerId]: {
              status: 'error',
              message: err instanceof Error ? err.message : t('whatsHere.layerFailed'),
            },
          }));
        });
    },
    [t],
  );

  const setBreakdown = useCallback(
    (layer: ScreenLayerInfo, field: string) => {
      setBreakdowns((cur) => {
        const next = { ...cur };
        if (field) next[layer.mapLayerId] = field;
        else delete next[layer.mapLayerId];
        return next;
      });
      rescreenLayer(layer, field || null, sumsRef.current[layer.mapLayerId] ?? []);
    },
    [rescreenLayer],
  );

  const setSumFields = useCallback(
    (layer: ScreenLayerInfo, fields: string[]) => {
      setSums((cur) => {
        const next = { ...cur };
        if (fields.length > 0) next[layer.mapLayerId] = fields;
        else delete next[layer.mapLayerId];
        return next;
      });
      rescreenLayer(layer, breakdownsRef.current[layer.mapLayerId] ?? null, fields);
    },
    [rescreenLayer],
  );

  const setPart = useCallback(
    (layer: ScreenLayerInfo, part: WhatsHereCountPart) => {
      setParts((cur) => ({ ...cur, [layer.mapLayerId]: part }));
      rescreenLayer(
        layer,
        breakdownsRef.current[layer.mapLayerId] ?? null,
        sumsRef.current[layer.mapLayerId] ?? [],
        { part, amounts: amountsRef.current[layer.mapLayerId] ?? [] },
      );
    },
    [rescreenLayer],
  );

  const setAmountFields = useCallback(
    (layer: ScreenLayerInfo, fields: string[]) => {
      setAmounts((cur) => ({ ...cur, [layer.mapLayerId]: fields }));
      rescreenLayer(
        layer,
        breakdownsRef.current[layer.mapLayerId] ?? null,
        sumsRef.current[layer.mapLayerId] ?? [],
        { part: partsRef.current[layer.mapLayerId] ?? 'whole', amounts: fields },
      );
    },
    [rescreenLayer],
  );

  // ---- Map overlay ----------------------------------------------------

  // What the overlay should show right now. The effect that adds the
  // sources reads this, so a source created after the area resolved
  // still starts with the area in it.
  const overlayRef = useRef<{
    area: GeoJSON.FeatureCollection;
    picked: GeoJSON.FeatureCollection;
  }>({
    area: { type: 'FeatureCollection', features: [] },
    picked: { type: 'FeatureCollection', features: [] },
  });

  useEffect(() => {
    if (!map || !open) return;
    const empty: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };
    const add = () => {
      // Before the first style has loaded there is nowhere to add to;
      // the 'styledata' and 'idle' listeners below come back here.
      if (!map.style) return;
      if (!map.getSource(OVERLAY_SOURCE)) {
        map.addSource(OVERLAY_SOURCE, { type: 'geojson', data: empty });
        map.addLayer({
          id: OVERLAY_FILL,
          type: 'fill',
          source: OVERLAY_SOURCE,
          filter: ['==', ['geometry-type'], 'Polygon'],
          paint: { 'fill-color': AREA_COLOR, 'fill-opacity': 0.12 },
        });
        // A white casing under a solid, full-strength line keeps the outline
        // readable over any basemap or fill.
        map.addLayer({
          id: OVERLAY_CASING,
          type: 'line',
          source: OVERLAY_SOURCE,
          paint: { 'line-color': '#ffffff', 'line-width': 5.5, 'line-opacity': 0.9 },
        });
        map.addLayer({
          id: OVERLAY_LINE,
          type: 'line',
          source: OVERLAY_SOURCE,
          paint: { 'line-color': AREA_COLOR, 'line-width': 3, 'line-opacity': 1 },
        });
        map.addLayer({
          id: OVERLAY_POINT,
          type: 'circle',
          source: OVERLAY_SOURCE,
          filter: ['==', ['geometry-type'], 'Point'],
          paint: {
            'circle-radius': 6,
            'circle-color': AREA_COLOR,
            'circle-stroke-color': '#ffffff',
            'circle-stroke-width': 2,
          },
        });
      }
      if (!map.getSource(PICKED_SOURCE)) {
        map.addSource(PICKED_SOURCE, { type: 'geojson', data: empty });
        map.addLayer({
          id: PICKED_FILL,
          type: 'fill',
          source: PICKED_SOURCE,
          filter: ['==', ['geometry-type'], 'Polygon'],
          paint: { 'fill-color': PICK_COLOR, 'fill-opacity': 0.3 },
        });
        map.addLayer({
          id: PICKED_LINE,
          type: 'line',
          source: PICKED_SOURCE,
          paint: { 'line-color': PICK_COLOR, 'line-width': 2 },
        });
      }
      (map.getSource(OVERLAY_SOURCE) as maplibregl.GeoJSONSource | undefined)?.setData(
        overlayRef.current.area,
      );
      (map.getSource(PICKED_SOURCE) as maplibregl.GeoJSONSource | undefined)?.setData(
        overlayRef.current.picked,
      );
    };
    // Not gated on isStyleLoaded(): that stays false while any tile is
    // still loading, and waiting for a 'load' that already fired left
    // the area outline off the map. Adding needs only the style.
    try {
      add();
    } catch {
      /* style mid-swap; a listener below retries */
    }
    // A basemap switch replaces the style and drops these; put them back.
    const retry = () => {
      try {
        add();
      } catch {
        /* next event */
      }
    };
    map.on('styledata', retry);
    map.once('idle', retry);
    return () => {
      map.off('styledata', retry);
      map.off('idle', retry);
      for (const id of [
        OVERLAY_POINT,
        OVERLAY_LINE,
        OVERLAY_CASING,
        OVERLAY_FILL,
        PICKED_LINE,
        PICKED_FILL,
      ]) {
        if (map.getLayer(id)) map.removeLayer(id);
      }
      for (const id of [OVERLAY_SOURCE, PICKED_SOURCE]) {
        if (map.getSource(id)) map.removeSource(id);
      }
    };
  }, [map, open]);

  useEffect(() => {
    if (!map || !open) return;
    const features: GeoJSON.Feature[] = [];
    // The resolved area is what was screened, so that is the outline.
    // An address point stays visible as the spot it was measured from.
    if (area) features.push({ type: 'Feature', geometry: area.geometry, properties: {} });
    if ((mode === 'address' || mode === 'link') && source?.type === 'Point') {
      features.push({ type: 'Feature', geometry: source, properties: {} });
    }
    if (mode === 'travel') {
      // The other times stay outlined, so the nested areas read together.
      for (const r of travelRings ?? []) {
        if (r.minutes !== travelShown)
          features.push({ type: 'Feature', geometry: r.geometry, properties: {} });
      }
      if (travelOrigin) {
        features.push({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [travelOrigin.lon, travelOrigin.lat] },
          properties: {},
        });
      }
    }
    overlayRef.current = {
      area: { type: 'FeatureCollection', features },
      picked: {
        type: 'FeatureCollection',
        features:
          mode === 'features'
            ? picked.map((p) => ({ type: 'Feature', geometry: p.geometry, properties: {} }))
            : [],
      },
    };
    (map.getSource(OVERLAY_SOURCE) as maplibregl.GeoJSONSource | undefined)?.setData(
      overlayRef.current.area,
    );
    (map.getSource(PICKED_SOURCE) as maplibregl.GeoJSONSource | undefined)?.setData(
      overlayRef.current.picked,
    );
  }, [map, open, area, picked, mode, source, travelRings, travelShown, travelOrigin]);

  // ---- Reset ------------------------------------------------------------

  const startOver = useCallback(() => {
    runRef.current++;
    clearDrawing();
    setSource(null);
    setPicked([]);
    setPickError(null);
    setQuery('');
    setPlaces([]);
    setPlaceLabel(null);
    setTravelOrigin(null);
    setTravelRings(null);
    setTravelShown(null);
    setTravelError(null);
    setArea(null);
    setAreaError(null);
    setResults({});
    setLinkNote(null);
    setLinkFallback(null);
    setGivenNote(null);
    setUploadError(null);
    setMarkupNote(null);
  }, [clearDrawing]);

  function switchMode(next: AreaMode) {
    if (next === mode) return;
    startOver();
    // A travel time area has no distance around it.
    if (next === 'travel') setDistanceMeters(0);
    setMode(next);
  }

  function switchShape(next: DrawShape) {
    if (next === shape) return;
    clearDrawing();
    setSource(null);
    setShape(next);
  }

  useEffect(() => {
    if (!open) {
      startOver();
      setMode('draw');
      setDistanceMeters(0);
      setCustomOpen(false);
    }
    // startOver is stable enough; this is the close transition only.
  }, [open]);

  // ---- Share links ----------------------------------------------------

  const appliedShareRef = useRef<SharedArea | null>(null);
  useEffect(() => {
    if (!open || !shared || appliedShareRef.current === shared) return;
    appliedShareRef.current = shared;
    startOver();
    setMode('link');
    setDistanceMeters(shared.distanceMeters);
    setPlaceLabel(shared.place ?? null);
    setGivenNote(t('whatsHere.linkArea'));
    setBreakdowns(shared.breakdowns ?? {});
    setSums(shared.sums ?? {});
    // The receiver's map opens wherever it was saved: show the area.
    flyOnResolveRef.current = true;
    setSource(shared.geometry);
    clearShareHash();
  }, [open, shared, startOver, t]);

  async function uploadShape(file: File) {
    setUploading(true);
    setUploadError(null);
    try {
      const { geojson } = await importSpatialFile(file);
      const shapes = geojson.features
        .map((f) => f.geometry)
        .filter((g): g is GeoJSON.Geometry => !!g);
      if (shapes.length === 0) throw new Error(t('whatsHere.uploadEmpty'));
      if (shapes.length > MAX_UPLOAD_SHAPES) {
        throw new Error(t('whatsHere.uploadTooMany', { max: MAX_UPLOAD_SHAPES }));
      }
      const geometry = pickedAreaGeometry(shapes)!;
      startOver();
      setMode('link');
      setGivenNote(t('whatsHere.uploadedFrom', { name: file.name }));
      // Points and lines cover no ground on their own: give them the
      // same first distance a tapped point gets.
      if (!hasArea(geometry) && distanceMeters === 0) {
        setDistanceMeters(POINT_DEFAULT_METERS[system]);
      }
      flyOnResolveRef.current = true;
      setSource(geometry);
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : t('whatsHere.uploadFailed'));
    } finally {
      setUploading(false);
    }
  }

  async function copyLink() {
    if (!source) return;
    setLinkFallback(null);
    const code = await encodeSharedArea({
      geometry: source,
      distanceMeters,
      ...(areaLabel ? { place: areaLabel } : {}),
      breakdowns,
      sums,
    });
    if (!code) {
      setLinkNote(t('whatsHere.linkTooBig'));
      return;
    }
    const url = shareUrl(code);
    try {
      await navigator.clipboard.writeText(url);
      setLinkNote(t('whatsHere.linkCopied'));
      window.setTimeout(() => setLinkNote(null), 3000);
    } catch {
      // No clipboard (an insecure origin, or permission refused): show
      // the link so it can be copied by hand.
      setLinkNote(t('whatsHere.linkCopyByHand'));
      setLinkFallback(url);
    }
  }

  // ---- Panel placement ------------------------------------------------

  const [compact, setCompact] = useState(false);
  useEffect(() => {
    if (!map || !open) return;
    const el = map.getContainer();
    const measure = () => setCompact(el.clientHeight < COMPACT_BELOW_PX);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [map, open]);

  // ---- Derived ----------------------------------------------------------

  const areaPerUnit = squareMetersPerAreaUnit(areaUnit);
  const settled = layers.filter((l) => results[l.mapLayerId]?.status === 'done');
  const found = settled.filter((l) => {
    const r = results[l.mapLayerId];
    return r?.status === 'done' && r.screen.total.count > 0;
  });
  const empty = settled.filter((l) => {
    const r = results[l.mapLayerId];
    return r?.status === 'done' && r.screen.total.count === 0;
  });
  const pending = layers.filter((l) => results[l.mapLayerId]?.status === 'loading');
  const failed = layers.filter((l) => results[l.mapLayerId]?.status === 'error');

  const presets = DISTANCE_PRESETS[system];
  const presetKey = useMemo(() => {
    const p = presets.find((d) => Math.abs(d.meters - distanceMeters) < 0.001);
    return p ? p.key : 'custom';
  }, [distanceMeters, presets]);

  function applyCustom() {
    const n = Number(customValue.replace(',', '.'));
    if (!Number.isFinite(n) || n < 0) return;
    setDistanceMeters(Math.min(MAX_DISTANCE_METERS, toMeters(n, customUnit)));
  }

  function exportCsv() {
    if (!area) return;
    const csv = screenCsv({
      area: { squareMeters: area.squareMeters, distanceMeters },
      layers: layers.flatMap((layer) => {
        const r = results[layer.mapLayerId];
        if (r?.status !== 'done') return [];
        const b = bandScreens[layer.mapLayerId];
        return [
          {
            layer,
            screen: withLabels(r.screen, layer),
            ...(b
              ? {
                  bands: [
                    ...b.bands.map((x) => ({
                      label: t('whatsHere.bandsRange', { from: x.from, to: x.to }),
                      row: x.screen.total,
                    })),
                    {
                      label: t('whatsHere.bandsTotal', { count: b.totalMinutes }),
                      row: b.total.total,
                    },
                  ],
                }
              : {}),
          },
        ];
      }),
      areaUnit,
      lengthUnit,
      areaPerUnit,
      headline: { locale, system: isImperialAreaUnit(areaUnit) ? 'imperial' : 'metric' },
      ...(areaLabel ? { context: { header: t('whatsHere.csvAreaIs'), value: areaLabel } } : {}),
      headers: {
        areaLabel: t('whatsHere.csvAreaLabel'),
        areaExact: t('whatsHere.csvAreaExact'),
        layer: t('whatsHere.csvLayer'),
        category: t('whatsHere.csvCategory'),
        count: t('whatsHere.csvCount'),
        area: t('whatsHere.csvArea'),
        length: t('whatsHere.csvLength'),
        percent: t('whatsHere.csvPercent'),
        sum: (label) => t('whatsHere.csvSum', { label }),
        stat: (stat, label, weight) => {
          const base = t(
            stat === 'average'
              ? 'whatsHere.csvAverage'
              : stat === 'min'
                ? 'whatsHere.csvMin'
                : 'whatsHere.csvMax',
            { label },
          );
          return weight ? `${base} ${t('whatsHere.weightedBy', { weight })}` : base;
        },
        valuesOf: (label) => t('whatsHere.csvValuesOf', { label }),
        method: t('whatsHere.csvMethod'),
        insideShare: t('whatsHere.csvInsideShare'),
        methodWhole: t('whatsHere.csvMethodWhole'),
        methodInside: t('whatsHere.csvMethodInside'),
      },
    });
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${t('whatsHere.fileName')}.csv`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function makeReport() {
    if (!map || !area || !source) return;
    setReporting(true);
    setReportError(null);
    try {
      const mapImage = await snapshotMap(map, area.bbox);
      const body = (areaId: string) => ({
        areaId,
        distanceMeters,
        layers: layers.slice(0, MAX_REPORT_LAYERS).map((l) => {
          const field = breakdowns[l.mapLayerId];
          const added = sums[l.mapLayerId] ?? [];
          // The author's label and format per total, so the PDF
          // prints what the panel does.
          const fields = added.flatMap((name) => {
            const label = l.numberFields.find((n) => n.name === name)?.label;
            const format = l.numberFormats?.[name];
            const stats = l.fieldStats?.[name]?.stats;
            const weightBy = l.fieldStats?.[name]?.weightBy;
            const amount = (amounts[l.mapLayerId] ?? []).includes(name);
            return label || format || stats || weightBy || amount
              ? [
                  {
                    name,
                    ...(label ? { label } : {}),
                    ...(format ? { format } : {}),
                    ...(stats ? { stats } : {}),
                    ...(weightBy ? { weightBy } : {}),
                    ...(amount ? { amount: true } : {}),
                  },
                ]
              : [];
          });
          return {
            itemId: l.itemId,
            layerKey: l.layerKey,
            title: l.title,
            ...(field ? { breakdownField: field } : {}),
            ...(added.length > 0 ? { sumFields: added } : {}),
            ...(fields.length > 0 ? { fields } : {}),
            ...(parts[l.mapLayerId] === 'inside' && l.geometry === 'polygon'
              ? { countPart: 'inside' as const }
              : {}),
          };
        }),
        areaUnit,
        lengthUnit,
        // Letter where people print on it, A4 everywhere else.
        paper: locale === 'en' ? ('letter' as const) : ('a4' as const),
        locale,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        labels: {
          title: t('whatsHere.report.title'),
          generated: t('whatsHere.report.generated'),
          area: t('whatsHere.areaLabel'),
          distance: t('whatsHere.distanceHeading'),
          onlyInside: t('whatsHere.distance.none'),
          place: t('whatsHere.report.place'),
          picked: t('whatsHere.report.picked'),
          layer: t('whatsHere.csvLayer'),
          count: t('whatsHere.csvCount'),
          areaCol: t('whatsHere.csvArea'),
          lengthCol: t('whatsHere.csvLength'),
          percentCol: t('whatsHere.csvPercent'),
          nothingIn: t('whatsHere.report.nothingIn'),
          breakdownBy: t('whatsHere.report.by'),
          noValue: t('whatsHere.noValue'),
          unavailable: t('whatsHere.report.unavailable'),
          truncated: t(
            Object.values(breakdownsRef.current).some((f) => f?.includes(','))
              ? 'whatsHere.breakdownTruncatedPairs'
              : 'whatsHere.breakdownTruncated',
          ),
          totalOf: t('whatsHere.report.totalOf'),
          sumNote: t('whatsHere.report.sumNote'),
          averageOf: t('whatsHere.report.averageOf'),
          minOf: t('whatsHere.report.minOf'),
          maxOf: t('whatsHere.report.maxOf'),
          weightedBy: t('whatsHere.weightedBy'),
          nOfM: t('whatsHere.nOfM'),
          insideLayer: t('whatsHere.report.insideLayer'),
          insideNote: t('whatsHere.report.insideNote'),
          bandsTime: t('whatsHere.bandsTime'),
          bandsRange: t('whatsHere.bandsRange'),
          bandsTotal: t('whatsHere.bandsTotal'),
        },
        ...(areaLabel ? { place: areaLabel } : {}),
        ...(bandAreas && bandAreas.bands.length > 1
          ? {
              bands: bandAreas.bands,
              bandsTotal: { areaId: bandAreas.totalAreaId, minutes: bandAreas.totalMinutes },
            }
          : {}),
        picked:
          mode === 'features'
            ? picked.slice(0, 200).map((p) => `${p.label} (${p.layerTitle})`)
            : [],
        ...(mapImage ? { mapImage } : {}),
      });
      let blob: Blob;
      try {
        blob = await requestReport(body(area.id), t('whatsHere.report.failed'));
      } catch (err) {
        if (!(err instanceof AreaExpiredError)) throw err;
        const again = await registerArea(
          source,
          distanceMeters,
          t('whatsHere.areaFailed'),
          undefined,
          orgItemIdRef.current,
        );
        areaRef.current = again;
        setArea(again);
        blob = await requestReport(body(again.id), t('whatsHere.report.failed'));
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${t('whatsHere.fileName')}.pdf`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setReportError(err instanceof Error ? err.message : t('whatsHere.report.failed'));
    } finally {
      setReporting(false);
    }
  }

  /** The area as checked (distance included) as a markup shape, with
   *  its size shown in the middle in the panel's area unit. */
  async function saveToMarkup() {
    if (!markup || !area) return;
    if (vertexCount(area.geometry) > MAX_MARKUP_VERTICES) {
      setMarkupNote({ tone: 'error', text: t('whatsHere.markupTooDetailed') });
      return;
    }
    setSavingMarkup(true);
    setMarkupNote(null);
    try {
      const now = new Date().toISOString();
      const label = areaLabel ?? undefined;
      const set = await appendToMarkup(markup, {
        id: clientUuid(),
        kind: 'polygon',
        geometry: area.geometry,
        ...(label ? { label: label.slice(0, 200) } : {}),
        dimensions: { area: true, areaUnit },
        createdAt: now,
        updatedAt: now,
      });
      setMarkupNote({ tone: 'ok', text: t('whatsHere.markupSaved', { title: set.title }) });
    } catch {
      setMarkupNote({ tone: 'error', text: t('whatsHere.markupFailed') });
    } finally {
      setSavingMarkup(false);
    }
  }

  /** The area as screened (distance included), as GeoJSON to keep, to
   *  open in desktop GIS, or to upload here again later. */
  function downloadArea() {
    if (!area) return;
    // A travel time with several times exports every ring, one feature
    // each with its minutes, so the bands stay separate and can be
    // styled by time. Largest first, so smaller ones draw on top.
    const rings = mode === 'travel' ? (travelRings ?? []) : [];
    const fc: GeoJSON.FeatureCollection =
      rings.length > 1
        ? {
            type: 'FeatureCollection',
            features: [...rings]
              .sort((a, b) => b.minutes - a.minutes)
              .map((r) => ({
                type: 'Feature' as const,
                geometry: r.geometry,
                properties: {
                  minutes: r.minutes,
                  travel_by: travelBy,
                  direction: travelDirection,
                  area_m2: Math.round(travelRingSquareMeters(r.geometry) * 100) / 100,
                  place: travelLabelFor(r.minutes) ?? '',
                },
              })),
          }
        : {
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                geometry: area.geometry,
                properties: {
                  distance_m: distanceMeters,
                  area_m2: Math.round(area.squareMeters * 100) / 100,
                  ...(mode === 'travel' && travelShown !== null
                    ? { minutes: travelShown, travel_by: travelBy, direction: travelDirection }
                    : {}),
                  ...(areaLabel ? { place: areaLabel } : {}),
                },
              },
            ],
          };
    const blob = new Blob([JSON.stringify(fc)], { type: 'application/geo+json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${t('whatsHere.fileName')}-area.geojson`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function zoomToArea() {
    if (!map || !area) return;
    const [w, s, e, n] = area.bbox;
    map.fitBounds(
      [
        [w, s],
        [e, n],
      ],
      { padding: 60, maxZoom: 18, duration: 600 },
    );
  }

  const container = map?.getContainer() ?? null;
  if (!open || !container) return null;

  // A map in an app can be a short strip. There the panel takes the
  // map's full height from the top; on a tall map it sits low, clear
  // of the search bar and select toolbar.
  const placement = compact ? 'left-2 top-2 bottom-2' : 'bottom-28 left-3 max-h-[calc(100%-14rem)]';

  const modeButton = (m: AreaMode, Icon: typeof PenLine, label: string) => (
    <button
      type="button"
      role="radio"
      aria-checked={mode === m}
      onClick={() => switchMode(m)}
      className={`flex min-h-11 flex-1 flex-col items-center justify-center gap-0.5 rounded-md px-1 py-1.5 text-xs ${
        mode === m ? 'bg-accent/15 font-medium text-ink-0' : 'text-muted hover:bg-surface-2'
      }`}
    >
      <Icon className="h-4 w-4" />
      {label}
    </button>
  );

  const shapeButton = (s: DrawShape, Icon: typeof PenLine, label: string) => (
    <button
      type="button"
      role="radio"
      aria-checked={shape === s}
      onClick={() => switchShape(s)}
      title={label}
      className={`inline-flex h-8 flex-1 items-center justify-center gap-1 rounded text-xs ${
        shape === s ? 'bg-accent/15 font-medium text-ink-0' : 'text-muted hover:bg-surface-2'
      }`}
    >
      <Icon className="h-3.5 w-3.5" />
      {label}
    </button>
  );

  return createPortal(
    <div
      className={`absolute ${placement} z-30 flex w-[min(24rem,calc(100%-5.5rem))] flex-col rounded-md border border-border bg-surface-0/95 shadow-lg backdrop-blur-xs`}
      role="dialog"
      aria-label={t('whatsHere.title')}
    >
      <div className="flex items-center gap-2 border-b border-border px-3 py-1.5">
        <ScanSearch className="h-4 w-4 text-accent" />
        <span className="text-sm font-medium text-ink-0">{t('whatsHere.title')}</span>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('whatsHere.close')}
          className="ml-auto rounded-md p-1 text-muted hover:bg-surface-1 hover:text-ink-0"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3">
        {/* 1. Where */}
        <section>
          <p className="mb-1 text-xs font-medium text-ink-1">{t('whatsHere.whereHeading')}</p>
          <div
            role="radiogroup"
            aria-label={t('whatsHere.whereHeading')}
            className="flex gap-1 rounded-md border border-border bg-surface-1 p-1"
          >
            {modeButton('draw', PenLine, t('whatsHere.modeDraw'))}
            {modeButton('point', MapPin, t('whatsHere.modePoint'))}
            {modeButton('address', Search, t('whatsHere.modeAddress'))}
            {modeButton('features', MousePointerClick, t('whatsHere.modeFeatures'))}
            {travelAvailable || mode === 'travel'
              ? modeButton('travel', Timer, t('whatsHere.modeTravel'))
              : null}
          </div>
          <div className="mt-1 flex items-center gap-2">
            <button
              type="button"
              onClick={() => uploadRef.current?.click()}
              disabled={uploading}
              title={t('whatsHere.uploadHint')}
              className="inline-flex h-7 items-center gap-1 rounded px-1.5 text-xs text-accent hover:bg-surface-2 disabled:opacity-50"
            >
              {uploading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Upload className="h-3.5 w-3.5" />
              )}
              {t('whatsHere.upload')}
            </button>
            <input
              ref={uploadRef}
              type="file"
              accept={UPLOAD_ACCEPT}
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) void uploadShape(file);
              }}
            />
          </div>
          {uploadError ? (
            <p role="alert" className="text-2xs text-danger">
              {uploadError}
            </p>
          ) : null}

          {mode === 'draw' ? (
            <div className="mt-2 space-y-1">
              <div role="radiogroup" aria-label={t('whatsHere.shapeAria')} className="flex gap-1">
                {shapeButton('polygon', Hexagon, t('whatsHere.shapePolygon'))}
                {shapeButton('rectangle', Square, t('whatsHere.shapeRectangle'))}
                {shapeButton('circle', CircleIcon, t('whatsHere.shapeCircle'))}
                {shapeButton('freehand', PenLine, t('whatsHere.shapeFreehand'))}
              </div>
              <p className="text-2xs text-muted">
                {finished ? t('whatsHere.hintEditShape') : t(`whatsHere.hintDraw.${shape}`)}
              </p>
            </div>
          ) : null}

          {mode === 'point' ? (
            <p className="mt-2 text-2xs text-muted">
              {finished ? t('whatsHere.hintMovePoint') : t('whatsHere.hintPoint')}
            </p>
          ) : null}

          {mode === 'travel' ? (
            <div className="mt-2 space-y-2">
              <p className="text-2xs text-muted">
                {travelOriginBy === 'map' && !travelOrigin
                  ? t('whatsHere.travelHintMoveMap')
                  : t('whatsHere.travelHint')}
              </p>
              <div
                role="radiogroup"
                aria-label={t('whatsHere.whereHeading')}
                className="flex gap-1"
              >
                {(['map', 'address'] as const).map((o) => (
                  <button
                    key={o}
                    type="button"
                    role="radio"
                    aria-checked={travelOriginBy === o}
                    onClick={() => {
                      if (travelOriginBy === o) return;
                      clearDrawing();
                      setTravelOrigin(null);
                      setPlaceLabel(null);
                      setQuery('');
                      setTravelOriginBy(o);
                    }}
                    className={`inline-flex h-8 flex-1 items-center justify-center rounded text-xs ${
                      travelOriginBy === o
                        ? 'bg-accent/15 font-medium text-ink-0'
                        : 'text-muted hover:bg-surface-2'
                    }`}
                  >
                    {o === 'map'
                      ? t('whatsHere.travelOriginMap')
                      : t('whatsHere.travelOriginAddress')}
                  </button>
                ))}
              </div>
              <div
                role="radiogroup"
                aria-label={t('whatsHere.travelHeading')}
                className="flex gap-1"
              >
                {TRAVEL_BY.map((b) => (
                  <button
                    key={b}
                    type="button"
                    role="radio"
                    aria-checked={travelBy === b}
                    onClick={() => setTravelBy(b)}
                    className={`inline-flex h-8 flex-1 items-center justify-center rounded border text-xs ${
                      travelBy === b
                        ? 'border-accent bg-accent/15 font-medium text-ink-0'
                        : 'border-border text-ink-1 hover:bg-surface-2'
                    }`}
                  >
                    {t(`whatsHere.travelBy.${b}`)}
                  </button>
                ))}
              </div>
              <div>
                <p className="mb-1 text-2xs text-muted">{t('whatsHere.travelDirectionHeading')}</p>
                <div
                  role="radiogroup"
                  aria-label={t('whatsHere.travelDirectionHeading')}
                  className="flex gap-1"
                >
                  {TRAVEL_DIRECTIONS.map((d) => (
                    <button
                      key={d}
                      type="button"
                      role="radio"
                      aria-checked={travelDirection === d}
                      onClick={() => setTravelDirection(d)}
                      className={`inline-flex h-8 flex-1 items-center justify-center rounded border px-1 text-xs ${
                        travelDirection === d
                          ? 'border-accent bg-accent/15 font-medium text-ink-0'
                          : 'border-border text-ink-1 hover:bg-surface-2'
                      }`}
                    >
                      {t(
                        d === 'from'
                          ? 'whatsHere.travelDirectionFrom'
                          : 'whatsHere.travelDirectionTo',
                      )}
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <p className="mb-1 text-2xs text-muted">{t('whatsHere.travelMinutesHeading')}</p>
                <div className="flex flex-wrap gap-1">
                  {[...new Set([...TRAVEL_MINUTES, ...travelTimes])]
                    .sort((a, b) => a - b)
                    .map((m) => (
                      <button
                        key={m}
                        type="button"
                        aria-pressed={travelTimes.includes(m)}
                        onClick={() => setTravelTimes((cur) => toggleMinutes(cur, m))}
                        className={`h-8 rounded-full border px-3 text-xs ${
                          travelTimes.includes(m)
                            ? 'border-accent bg-accent/15 font-medium text-ink-0'
                            : 'border-border text-ink-1 hover:bg-surface-2'
                        }`}
                      >
                        {t('whatsHere.travelMinutes', { count: m })}
                      </button>
                    ))}
                </div>
                <form
                  className="mt-1.5 flex flex-wrap items-center gap-1"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const n = parseCustomMinutes(customMinutes);
                    if (n === null) return;
                    setTravelTimes((cur) => (cur.includes(n) ? cur : toggleMinutes(cur, n)));
                    setCustomMinutes('');
                  }}
                >
                  <label htmlFor="travel-custom-minutes" className="w-full text-2xs text-muted">
                    {t('whatsHere.travelCustomLabel')}
                  </label>
                  <input
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={60}
                    step={1}
                    value={customMinutes}
                    onChange={(e) => setCustomMinutes(e.target.value)}
                    id="travel-custom-minutes"
                    placeholder={t('whatsHere.travelCustomHint')}
                    className="h-8 w-36 rounded border border-border bg-surface-1 px-2 text-xs text-ink-0"
                  />
                  <button
                    type="submit"
                    disabled={parseCustomMinutes(customMinutes) === null || travelTimes.length >= 4}
                    className="h-8 rounded border border-border px-3 text-xs text-ink-1 hover:bg-surface-2 disabled:opacity-50"
                  >
                    {t('whatsHere.travelCustomAdd')}
                  </button>
                  {customMinutes.trim() !== '' && parseCustomMinutes(customMinutes) === null ? (
                    <p role="status" className="w-full text-2xs text-danger">
                      {t('whatsHere.travelCustomInvalid')}
                    </p>
                  ) : null}
                </form>
              </div>
              <p className="text-2xs text-muted">{t('whatsHere.travelEstimate')}</p>
              {travelWorking ? (
                <p className="flex items-center gap-1 text-2xs text-muted">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  {t('whatsHere.travelDrawing')}
                </p>
              ) : null}
              {travelError ? (
                <p role="alert" className="text-2xs text-danger">
                  {travelError}
                </p>
              ) : null}
            </div>
          ) : null}

          {mode === 'address' || (mode === 'travel' && travelOriginBy === 'address') ? (
            <div className="relative mt-2">
              <input
                type="search"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setPlaceLabel(null);
                }}
                placeholder={t('whatsHere.addressPlaceholder')}
                aria-label={t('whatsHere.addressPlaceholder')}
                className="h-9 w-full rounded border border-border bg-surface-1 px-2 text-sm focus:border-accent focus:outline-hidden focus:ring-1 focus:ring-accent/30"
              />
              {searching ? (
                <Loader2 className="absolute right-2 top-2.5 h-4 w-4 animate-spin text-muted" />
              ) : null}
              {places.length > 0 && placeLabel === null ? (
                <ul className="mt-1 max-h-48 overflow-y-auto rounded border border-border bg-surface-1 text-sm">
                  {places.map((p) => (
                    <li key={`${p.label}-${p.center?.join(',')}`}>
                      <button
                        type="button"
                        onClick={() => choosePlace(p)}
                        className="block w-full px-2 py-1.5 text-left hover:bg-surface-2"
                      >
                        <span className="block truncate text-ink-0">{p.label}</span>
                        {p.subtitle ? (
                          <span className="block truncate text-2xs text-muted">{p.subtitle}</span>
                        ) : null}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}

          {mode === 'link' ? (
            <p className="mt-2 text-xs text-muted">
              {placeLabel ? `${placeLabel}. ` : ''}
              {givenNote}
            </p>
          ) : null}

          {mode === 'features' ? (
            <div className="mt-2 space-y-1">
              <p className="text-2xs text-muted">{t('whatsHere.hintFeatures')}</p>
              {picked.length > 0 ? (
                <div className="flex flex-wrap gap-1">
                  {picked.map((p) => (
                    <button
                      key={p.key}
                      type="button"
                      onClick={() => setPicked((cur) => cur.filter((x) => x.key !== p.key))}
                      title={t('whatsHere.removePicked', { name: p.label })}
                      className="inline-flex max-w-full items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-2xs text-amber-900 hover:bg-amber-100 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200 dark:hover:bg-amber-900"
                    >
                      <span className="truncate">{p.label}</span>
                      <X className="h-3 w-3 shrink-0" />
                    </button>
                  ))}
                </div>
              ) : null}
              {pickError ? <p className="text-2xs text-danger">{pickError}</p> : null}
            </div>
          ) : null}
        </section>

        {/* 2. How far around it (not for a travel time, which has its own times) */}
        {mode === 'travel' ? null : (
          <section>
            <p className="mb-1 text-xs font-medium text-ink-1">{t('whatsHere.distanceHeading')}</p>
            <div className="flex flex-wrap gap-1">
              {presets.map((p) => (
                <button
                  key={p.key}
                  type="button"
                  aria-pressed={presetKey === p.key}
                  onClick={() => {
                    setCustomOpen(false);
                    setDistanceMeters(p.meters);
                  }}
                  className={`h-8 rounded-full border px-3 text-xs ${
                    presetKey === p.key
                      ? 'border-accent bg-accent/15 font-medium text-ink-0'
                      : 'border-border text-ink-1 hover:bg-surface-2'
                  }`}
                >
                  {t(`whatsHere.distance.${p.key}`)}
                </button>
              ))}
              <button
                type="button"
                aria-pressed={presetKey === 'custom' || customOpen}
                onClick={() => setCustomOpen((v) => !v)}
                className={`h-8 rounded-full border px-3 text-xs ${
                  presetKey === 'custom'
                    ? 'border-accent bg-accent/15 font-medium text-ink-0'
                    : 'border-border text-ink-1 hover:bg-surface-2'
                }`}
              >
                {presetKey === 'custom'
                  ? formatLengthIn(distanceMeters, customUnit)
                  : t('whatsHere.distance.custom')}
              </button>
            </div>
            {customOpen ? (
              <form
                className="mt-2 flex gap-1"
                onSubmit={(e) => {
                  e.preventDefault();
                  applyCustom();
                }}
              >
                <input
                  type="text"
                  inputMode="decimal"
                  value={customValue}
                  onChange={(e) => setCustomValue(e.target.value)}
                  aria-label={t('whatsHere.customDistanceAria')}
                  className="h-8 min-w-0 flex-1 rounded border border-border bg-surface-1 px-2 text-xs"
                />
                <select
                  value={customUnit}
                  onChange={(e) => setCustomUnit(e.target.value as DistanceUnit)}
                  aria-label={t('whatsHere.customUnitAria')}
                  className="h-8 rounded border border-border bg-surface-1 px-1 text-xs"
                >
                  {(Object.keys(DISTANCE_UNIT_LABELS) as DistanceUnit[]).map((u) => (
                    <option key={u} value={u}>
                      {DISTANCE_UNIT_LABELS[u]}
                    </option>
                  ))}
                </select>
                <button
                  type="submit"
                  className="h-8 rounded-md border border-border bg-surface-1 px-3 text-xs font-medium text-ink-1 hover:bg-surface-2"
                >
                  {t('whatsHere.apply')}
                </button>
              </form>
            ) : null}
          </section>
        )}

        {/* 3. The answer */}
        <section aria-live="polite">
          {!source ? (
            <p className="rounded-md border border-dashed border-border px-3 py-4 text-center text-xs text-muted">
              {t('whatsHere.emptyState')}
            </p>
          ) : areaError ? (
            <p role="alert" className="text-xs text-danger">
              {areaError}
            </p>
          ) : (
            <>
              {mode === 'travel' && travelRings && travelRings.length > 1 ? (
                <div
                  role="radiogroup"
                  aria-label={t('whatsHere.travelRingsAria')}
                  className="mb-2 flex gap-1"
                >
                  {travelRings.map((r) => (
                    <button
                      key={r.minutes}
                      type="button"
                      role="radio"
                      aria-checked={travelShown === r.minutes}
                      onClick={() => setTravelShown(r.minutes)}
                      className={`inline-flex h-8 flex-1 items-center justify-center rounded border text-xs ${
                        travelShown === r.minutes
                          ? 'border-accent bg-accent/15 font-medium text-ink-0'
                          : 'border-border text-ink-1 hover:bg-surface-2'
                      }`}
                    >
                      {t('whatsHere.travelRing', { count: r.minutes })}
                    </button>
                  ))}
                </div>
              ) : null}
              <div className="flex items-center gap-2 rounded-md bg-surface-1 px-2 py-1.5">
                <div className="min-w-0 flex-1">
                  <p className="text-2xs uppercase tracking-wide text-muted">
                    {t('whatsHere.areaLabel')}
                  </p>
                  <p
                    className="font-mono text-sm font-semibold text-ink-0"
                    title={area ? formatAreaExact(area.squareMeters, locale) : undefined}
                  >
                    {area
                      ? formatAreaAuto(
                          area.squareMeters,
                          isImperialAreaUnit(areaUnit) ? 'imperial' : 'metric',
                          locale,
                        )
                      : '…'}
                  </p>
                </div>
                {resolving ? <Loader2 className="h-4 w-4 animate-spin text-muted" /> : null}
                {markup ? (
                  <button
                    type="button"
                    onClick={() => void saveToMarkup()}
                    disabled={!area || savingMarkup}
                    aria-label={t('whatsHere.saveToMarkup')}
                    title={t('whatsHere.saveToMarkup')}
                    className="inline-flex h-8 w-8 items-center justify-center rounded-md text-ink-1 hover:bg-surface-2 disabled:opacity-50"
                  >
                    {savingMarkup ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <BookmarkPlus className="h-3.5 w-3.5" />
                    )}
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={downloadArea}
                  disabled={!area}
                  aria-label={t('whatsHere.downloadArea')}
                  title={t('whatsHere.downloadArea')}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-md text-ink-1 hover:bg-surface-2 disabled:opacity-50"
                >
                  <Download className="h-3.5 w-3.5" />
                </button>
              </div>
              {markupNote ? (
                <p
                  role={markupNote.tone === 'error' ? 'alert' : 'status'}
                  className={`mt-1 text-2xs ${markupNote.tone === 'error' ? 'text-danger' : 'text-success'}`}
                >
                  {markupNote.text}
                </p>
              ) : null}
              {/* Both units in one place: they apply to every card and to
                  the spreadsheet, and each user's choice is remembered. */}
              <div className="mt-1 flex gap-1">
                <label className="flex min-w-0 flex-1 items-center gap-1 text-2xs text-muted">
                  {t('whatsHere.areaUnitLabel')}
                  <select
                    value={areaUnit}
                    onChange={(e) => changeUnits({ areaUnit: e.target.value as AreaUnit })}
                    className="h-7 min-w-0 flex-1 rounded border border-border bg-surface-0 px-1 text-xs text-ink-1"
                  >
                    {(Object.keys(AREA_UNIT_LABELS) as AreaUnit[]).map((u) => (
                      <option key={u} value={u}>
                        {AREA_UNIT_LABELS[u]}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex min-w-0 flex-1 items-center gap-1 text-2xs text-muted">
                  {t('whatsHere.lengthUnitLabel')}
                  <select
                    value={lengthUnit}
                    onChange={(e) => changeUnits({ lengthUnit: e.target.value as DistanceUnit })}
                    className="h-7 min-w-0 flex-1 rounded border border-border bg-surface-0 px-1 text-xs text-ink-1"
                  >
                    {(Object.keys(DISTANCE_UNIT_LABELS) as DistanceUnit[]).map((u) => (
                      <option key={u} value={u}>
                        {DISTANCE_UNIT_LABELS[u]}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              {layersLoading ? (
                <p className="mt-2 text-xs text-muted">{t('whatsHere.loadingLayers')}</p>
              ) : layers.length === 0 ? (
                <p className="mt-2 text-xs text-muted">{t('whatsHere.noLayers')}</p>
              ) : null}

              <ul className="mt-2 space-y-2">
                {found.map((layer) => (
                  <LayerCard
                    key={layer.mapLayerId}
                    layer={layer}
                    screen={withLabels(
                      (results[layer.mapLayerId] as { status: 'done'; screen: LayerScreen }).screen,
                      layer,
                    )}
                    areaSqm={area?.squareMeters ?? 0}
                    areaUnit={areaUnit}
                    lengthUnit={lengthUnit}
                    breakdown={breakdowns[layer.mapLayerId] ?? ''}
                    onBreakdown={(f) => setBreakdown(layer, f)}
                    sumFields={sums[layer.mapLayerId] ?? []}
                    onSumFields={(f) => setSumFields(layer, f)}
                    locked={allowChangeTotals === false}
                    part={parts[layer.mapLayerId] ?? 'whole'}
                    onPart={(p) => setPart(layer, p)}
                    amounts={amounts[layer.mapLayerId] ?? []}
                    onAmounts={(f) => setAmountFields(layer, f)}
                    bands={bandScreens[layer.mapLayerId] ?? null}
                  />
                ))}
                {pending.map((layer) => (
                  <li
                    key={layer.mapLayerId}
                    className="flex items-center gap-2 rounded-md border border-border px-2 py-2 text-xs text-muted"
                  >
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    {layer.title}
                  </li>
                ))}
                {failed.map((layer) => (
                  <li
                    key={layer.mapLayerId}
                    className="rounded-md border border-border px-2 py-2 text-xs"
                  >
                    <span className="font-medium text-ink-0">{layer.title}</span>
                    <span className="block text-danger">
                      {(results[layer.mapLayerId] as { status: 'error'; message: string }).message}
                    </span>
                  </li>
                ))}
              </ul>

              {empty.length > 0 ? (
                <p className="mt-2 text-xs text-muted">
                  {t('whatsHere.nothingIn', { layers: empty.map((l) => l.title).join(', ') })}
                </p>
              ) : null}
            </>
          )}
        </section>
      </div>

      {linkNote ? (
        <div role="status" className="border-t border-border px-3 py-1.5 text-xs text-ink-1">
          {linkNote}
          {linkFallback ? (
            <input
              readOnly
              value={linkFallback}
              onFocus={(e) => e.currentTarget.select()}
              aria-label={t('whatsHere.copyLink')}
              className="mt-1 block w-full rounded border border-border bg-surface-1 px-1.5 py-1 text-2xs"
            />
          ) : null}
        </div>
      ) : null}
      {reportError ? (
        <p role="alert" className="border-t border-border px-3 py-1.5 text-xs text-danger">
          {reportError}
        </p>
      ) : null}
      <div className="flex items-center gap-1 border-t border-border px-2 py-1.5">
        <button
          type="button"
          onClick={exportCsv}
          disabled={!area || settled.length === 0}
          className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-xs text-ink-1 hover:bg-surface-2 disabled:opacity-50"
        >
          <Download className="h-3.5 w-3.5" />
          {t('whatsHere.exportCsv')}
        </button>
        <button
          type="button"
          onClick={() => void makeReport()}
          disabled={!area || settled.length === 0 || reporting}
          aria-busy={reporting}
          className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-xs text-ink-1 hover:bg-surface-2 disabled:opacity-50"
        >
          {reporting ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <FileText className="h-3.5 w-3.5" />
          )}
          {t('whatsHere.report.button')}
        </button>
        <button
          type="button"
          onClick={() => void copyLink()}
          disabled={!source}
          title={t('whatsHere.copyLinkHint')}
          className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-xs text-ink-1 hover:bg-surface-2 disabled:opacity-50"
        >
          <Link2 className="h-3.5 w-3.5" />
          {t('whatsHere.copyLink')}
        </button>
        <button
          type="button"
          onClick={zoomToArea}
          disabled={!area}
          aria-label={t('whatsHere.zoomTo')}
          title={t('whatsHere.zoomTo')}
          className="inline-flex h-8 w-8 items-center justify-center rounded-md text-ink-1 hover:bg-surface-2 disabled:opacity-50"
        >
          <ZoomIn className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={startOver}
          disabled={!source}
          className="ml-auto inline-flex h-8 items-center gap-1 rounded-md px-2 text-xs text-ink-1 hover:bg-surface-2 disabled:opacity-50"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          {t('whatsHere.startOver')}
        </button>
      </div>
    </div>,
    container,
  );
}

/** Swap stored codes for their pick-list labels. */
function withLabels(screen: LayerScreen, layer: ScreenLayerInfo): LayerScreen {
  if (!screen.breakdown) return screen;
  const names = screen.breakdown.field.split(',');
  if (names.length > 1) {
    return {
      ...screen,
      breakdown: {
        ...screen.breakdown,
        rows: screen.breakdown.rows.map((r) => {
          if (!r.parts) return r;
          const labelled = r.parts.map((p, i) =>
            p === null ? null : (layer.codeLabels[names[i]!]?.[p] ?? p),
          );
          return {
            ...r,
            value: labelled.every((p) => p === null) ? null : labelled.map((p) => p ?? '').join(' · '),
          };
        }),
      },
    };
  }
  const labels = layer.codeLabels[screen.breakdown.field];
  if (!labels) return screen;
  return {
    ...screen,
    breakdown: {
      ...screen.breakdown,
      rows: screen.breakdown.rows.map((r) => ({
        ...r,
        value: r.value !== null ? (labels[r.value] ?? r.value) : null,
      })),
    },
  };
}

function LayerCard({
  layer,
  screen,
  areaSqm,
  areaUnit,
  lengthUnit,
  breakdown,
  onBreakdown,
  sumFields,
  onSumFields,
  locked,
  part,
  onPart,
  amounts,
  onAmounts,
  bands,
}: {
  layer: ScreenLayerInfo;
  screen: LayerScreen;
  areaSqm: number;
  areaUnit: AreaUnit;
  lengthUnit: DistanceUnit;
  breakdown: string;
  onBreakdown: (field: string) => void;
  sumFields: string[];
  onSumFields: (fields: string[]) => void;
  /** The author fixed the totals: no checkboxes, no "Detail by". */
  locked: boolean;
  /** How this polygon layer's amounts are counted (#862). */
  part: WhatsHereCountPart;
  onPart: (part: WhatsHereCountPart) => void;
  /** Number fields that are amounts, scaled when counting the part inside. */
  amounts: string[];
  onAmounts: (fields: string[]) => void;
  /** One screen per travel time band, plus the total, when there are several. */
  bands: {
    bands: Array<{ from: number; to: number; screen: LayerScreen }>;
    total: LayerScreen;
    totalMinutes: number;
  } | null;
}) {
  const t = useT();
  const locale = useLocale();
  const amount = (v: number | null | undefined, field?: string) =>
    formatTotal(v, field ? layer.numberFormats?.[field] : undefined, locale);
  // Shown sums follow the last answer, not the checkboxes, so a
  // number never sits beside a field it was not computed for.
  const labelOf = (name: string) => layer.numberFields.find((f) => f.name === name)?.label ?? name;
  const insideShare =
    screen.part === 'inside' && screen.total.measure !== null && screen.total.wholeMeasure
      ? Math.min(100, (screen.total.measure / screen.total.wholeMeasure) * 100)
      : null;
  const shownSums = figuresFor(layer, screen.sumFields ?? [], {
    part: screen.part ?? 'whole',
    amounts: screen.amounts ?? [],
  }).map((fig) => {
    const label = labelOf(fig.field);
    const key =
      fig.stat === 'average'
        ? 'whatsHere.averageOf'
        : fig.stat === 'min'
          ? 'whatsHere.minOf'
          : fig.stat === 'max'
            ? 'whatsHere.maxOf'
            : 'whatsHere.totalOf';
    return {
      fig,
      name: fig.key,
      field: fig.field,
      label: fig.weightBy
        ? t('whatsHere.averageWeightedOf', { label, weight: labelOf(fig.weightBy) })
        : t(key, { label }),
    };
  });
  // "14 of 16": features with a number, out of those found.
  const countNote = (row: ScreenRow, fig: Figure) => {
    const n = figureCount(row, fig);
    return n === null ? '' : ` (${t('whatsHere.nOfM', { n, m: row.count })})`;
  };
  const toggleSum = (name: string, on: boolean) => {
    const next = on
      ? [...sumFields.filter((f) => f !== name), name].slice(0, MAX_SUM_FIELDS)
      : sumFields.filter((f) => f !== name);
    onSumFields(next);
  };
  const measure = (m: number | null) =>
    m === null
      ? null
      : layer.geometry === 'polygon'
        ? formatAreaLocale(m, areaUnit, locale)
        : formatLengthIn(m, lengthUnit);
  const pct = (m: number | null) => {
    const p = percentOfArea(m, areaSqm, layer.geometry);
    return p === null ? null : `${p < 0.1 && p > 0 ? '<0.1' : p.toFixed(p < 10 ? 1 : 0)}%`;
  };
  const total = screen.total;
  const breakdownFields = breakdown.split(',').filter(Boolean);
  return (
    <li className="rounded-md border border-border bg-surface-1 px-2 py-2">
      <div className="flex items-baseline gap-2">
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink-0">
          {layer.title}
        </span>
        <span className="shrink-0 rounded-full bg-accent/15 px-2 text-2xs font-medium text-ink-0">
          {t('whatsHere.count', { count: total.count })}
        </span>
      </div>
      {total.measure !== null ? (
        <p className="mt-0.5 font-mono text-xs text-ink-1">
          {measure(total.measure)}
          {pct(total.measure) ? (
            <span className="text-muted">
              {' '}
              · {t('whatsHere.ofArea', { pct: pct(total.measure)! })}
            </span>
          ) : null}
        </p>
      ) : null}
      {insideShare !== null ? (
        <p className="mt-0.5 text-2xs text-muted">
          {t('whatsHere.insideNote', { pct: Math.round(insideShare) })}
        </p>
      ) : null}
      {shownSums.length > 0 ? (
        <ul className="mt-0.5 space-y-0.5 text-xs text-ink-1">
          {shownSums.map((f) => (
            <li key={f.name}>
              {f.label}{' '}
              <span className="font-mono">
                {amount(figureValue(total, f.fig), f.field)}
                {countNote(total, f.fig)}
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      {!locked && layer.categoryFields.length > 0 ? (
        <>
          <label className="mt-1.5 flex items-center gap-1 text-2xs text-muted">
            {t('whatsHere.breakDownBy')}
            <select
              value={breakdownFields[0] ?? ''}
              onChange={(e) =>
                onBreakdown(
                  e.target.value === ''
                    ? ''
                    : [e.target.value, breakdownFields[1]]
                        .filter((x): x is string => !!x && x !== e.target.value)
                        .join(','),
                )
              }
              className="h-6 min-w-0 flex-1 rounded border border-border bg-surface-0 px-1 text-2xs text-ink-1"
            >
              <option value="">{t('whatsHere.noBreakdown')}</option>
              {layer.categoryFields.map((f) => (
                <option key={f.name} value={f.name}>
                  {f.label}
                </option>
              ))}
            </select>
          </label>
          {breakdownFields[0] ? (
            <label className="mt-1 flex items-center gap-1 text-2xs text-muted">
              {t('whatsHere.thenBy')}
              <select
                value={breakdownFields[1] ?? ''}
                onChange={(e) =>
                  onBreakdown([breakdownFields[0]!, e.target.value].filter(Boolean).join(','))
                }
                className="h-6 min-w-0 flex-1 rounded border border-border bg-surface-0 px-1 text-2xs text-ink-1"
              >
                <option value="">{t('whatsHere.noSecondBreakdown')}</option>
                {layer.categoryFields
                  .filter((f) => f.name !== breakdownFields[0])
                  .map((f) => (
                    <option key={f.name} value={f.name}>
                      {f.label}
                    </option>
                  ))}
              </select>
            </label>
          ) : null}
        </>
      ) : null}

      {!locked && layer.geometry === 'polygon' && layer.numberFields.length > 0 ? (
        <label className="mt-1.5 flex items-center gap-1 text-2xs text-muted">
          {t('whatsHere.countHow')}
          <select
            value={part}
            onChange={(e) => onPart(e.target.value as WhatsHereCountPart)}
            className="h-6 min-w-0 flex-1 rounded border border-border bg-surface-0 px-1 text-2xs text-ink-1"
          >
            <option value="whole">{t('whatsHere.countWhole')}</option>
            <option value="inside">{t('whatsHere.countInside')}</option>
          </select>
        </label>
      ) : null}

      {!locked && layer.numberFields.length > 0 ? (
        <details className="mt-1.5 text-2xs text-muted">
          <summary className="cursor-pointer select-none">
            {t('whatsHere.addUp')}
            {sumFields.length > 0 ? ` (${sumFields.length})` : ''}
          </summary>
          <p className="mt-1 leading-snug">{t('whatsHere.addUpHint')}</p>
          <div className="mt-1 grid grid-cols-2 gap-x-2 gap-y-0.5">
            {layer.numberFields.map((f) => (
              <label key={f.name} className="flex min-w-0 items-center gap-1 text-ink-1">
                <input
                  type="checkbox"
                  checked={sumFields.includes(f.name)}
                  disabled={!sumFields.includes(f.name) && sumFields.length >= MAX_SUM_FIELDS}
                  onChange={(e) => toggleSum(f.name, e.target.checked)}
                />
                <span className="truncate">{f.label}</span>
                {part === 'inside' && sumFields.includes(f.name) ? (
                  <button
                    type="button"
                    aria-pressed={amounts.includes(f.name)}
                    title={t('whatsHere.amountHint')}
                    onClick={() =>
                      onAmounts(
                        amounts.includes(f.name)
                          ? amounts.filter((x) => x !== f.name)
                          : [...amounts, f.name],
                      )
                    }
                    className={`shrink-0 rounded border px-1 text-2xs ${
                      amounts.includes(f.name)
                        ? 'border-accent bg-accent/15 text-ink-0'
                        : 'border-border text-muted'
                    }`}
                  >
                    {t('whatsHere.amountToggle')}
                  </button>
                ) : null}
              </label>
            ))}
          </div>
        </details>
      ) : null}

      {bands && bands.bands.length > 1 ? (
        <div className="mt-1.5 overflow-x-auto">
          <table className="w-full text-2xs" aria-label={t('whatsHere.bandsAria')}>
            <thead>
              <tr className="text-left text-muted">
                <th className="py-0.5 pr-2 font-normal">{t('whatsHere.bandsTime')}</th>
                <th className="py-0.5 pr-2 text-right font-normal">{t('whatsHere.bandsCount')}</th>
                {total.measure !== null ? (
                  <th className="py-0.5 text-right font-normal">
                    {layer.geometry === 'polygon' ? t('whatsHere.bandsArea') : t('whatsHere.bandsLength')}
                  </th>
                ) : null}
                {shownSums.map((f) => (
                  <th key={f.name} className="py-0.5 pl-2 text-right font-normal" title={f.label}>
                    {f.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {bands.bands.map((b) => (
                <tr key={`${b.from}-${b.to}`} className="border-t border-border/60">
                  <td className="py-0.5 pr-2 text-ink-1">
                    {t('whatsHere.bandsRange', { from: b.from, to: b.to })}
                  </td>
                  <td className="py-0.5 pr-2 text-right font-mono text-ink-1">{b.screen.total.count}</td>
                  {total.measure !== null ? (
                    <td className="py-0.5 text-right font-mono text-ink-1">
                      {measure(b.screen.total.measure)}
                    </td>
                  ) : null}
                  {shownSums.map((f) => (
                    <td key={f.name} className="py-0.5 pl-2 text-right font-mono text-ink-1">
                      {amount(figureValue(b.screen.total, f.fig), f.field)}
                    </td>
                  ))}
                </tr>
              ))}
              <tr className="border-t border-border font-medium">
                <td className="py-0.5 pr-2 text-ink-0">
                  {t('whatsHere.bandsTotal', { count: bands.totalMinutes })}
                </td>
                <td className="py-0.5 pr-2 text-right font-mono text-ink-0">{bands.total.total.count}</td>
                {total.measure !== null ? (
                  <td className="py-0.5 text-right font-mono text-ink-0">
                    {measure(bands.total.total.measure)}
                  </td>
                ) : null}
                {shownSums.map((f) => (
                  <td key={f.name} className="py-0.5 pl-2 text-right font-mono text-ink-0">
                    {amount(figureValue(bands.total.total, f.fig), f.field)}
                  </td>
                ))}
              </tr>
            </tbody>
          </table>
          <p className="mt-0.5 text-2xs text-muted">{t('whatsHere.bandsNote')}</p>
        </div>
      ) : null}
      {screen.breakdown && screen.breakdown.rows.length > 0 ? (
        <table className="mt-1.5 w-full text-2xs">
          <tbody>
            {screen.breakdown.rows.map((r) => (
              <tr key={r.value ?? '\u0000'} className="border-t border-border/60">
                <td className="py-0.5 pr-2 text-ink-1">
                  {r.value ?? <span className="italic text-muted">{t('whatsHere.noValue')}</span>}
                </td>
                <td className="py-0.5 pr-2 text-right font-mono text-muted">{r.count}</td>
                {r.measure !== null ? (
                  <td className="py-0.5 text-right font-mono text-ink-1">
                    {measure(r.measure)}
                    {pct(r.measure) ? (
                      <span className="text-muted"> · {pct(r.measure)}</span>
                    ) : null}
                  </td>
                ) : null}
                {shownSums.map((f) => (
                  <td
                    key={f.name}
                    className="py-0.5 pl-2 text-right font-mono text-ink-1"
                    title={f.label}
                  >
                    {amount(figureValue(r, f.fig), f.field)}
                    {countNote(r, f.fig)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {screen.breakdown?.truncated ? (
        <p className="mt-1 text-2xs text-muted">
          {t(screen.breakdown.field.includes(',') ? 'whatsHere.breakdownTruncatedPairs' : 'whatsHere.breakdownTruncated')}
        </p>
      ) : null}
    </li>
  );
}
