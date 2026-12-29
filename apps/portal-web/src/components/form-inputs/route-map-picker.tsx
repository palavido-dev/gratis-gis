// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

/**
 * Plan a route on a map, for the form: numbered stops and a way of travelling. The line between the stops is drawn by
 * the portal when the record is saved. Until then (and whenever the portal cannot draw one) the map shows straight
 * dashed segments, labelled as straight lines. "Show the road route" asks the portal for a preview that is never stored.
 *
 * Tap the map (or use the centre, or the device's location) to add a stop, drag a stop to move it, and use the list
 * under the map to move a stop up or down or remove it.
 */
import 'maplibre-gl/dist/maplibre-gl.css';
import { ArrowDown, ArrowUp, Crosshair, Loader2, LocateFixed, Route as RouteIcon, Trash2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type * as maplibregl from 'maplibre-gl';

import {
  addStop,
  answerToRoute,
  lineFigures,
  lineStateOf,
  previewStillFits,
  moveStop,
  removeStop,
  replaceStop,
  routeStopsProblem,
  routeToAnswer,
  straightLengthMeters,
  type LngLat,
  type RouteState,
} from '@/lib/route-draw';
import { formatMapLength, type MapMeasureSystem, type RouteProfile } from '@gratis-gis/form-schema';

export interface RouteLabels {
  mapLabel: string;
  hint: string;
  clear: string;
  useLocation: string;
  setCenter: string;
  offline: string;
  noStops: string;
  mapFailed: string;
  unreadable: string;
  /** "Stop {n}" */
  stop: (n: number) => string;
  moveUp: (n: number) => string;
  moveDown: (n: number) => string;
  /** "Move stop {n} to the centre" */
  moveToCenter: (n: number) => string;
  /** The list of stops, named apart from the map. */
  stopsLabel: string;
  remove: (n: number) => string;
  travelBy: string;
  profile: (p: RouteProfile) => string;
  preview: string;
  previewing: string;
  previewFailed: string;
  /** "Road route: {distance}, about {time}" */
  roadFigures: (distance: string, time: string) => string;
  /** "Straight lines between the stops: {distance}" */
  straightFigures: (distance: string) => string;
  /** The saved record's line was drawn on roads. */
  stateEngine: string;
  /** The saved record's road line is still to be drawn. */
  statePending: string;
  /** The saved record keeps straight segments (no road route could be drawn). */
  stateStraight: string;
  /** Said under the stops before the first save. */
  drawnOnSave: string;
  tooMany: (max: number) => string;
  accuracy: (accuracy: string) => string;
  minutes: (n: number) => string;
  hours: (h: number, m: number) => string;
}

interface Props {
  value: unknown;
  readOnly: boolean;
  onChange: (answer: unknown) => void;
  labels: RouteLabels;
  system: MapMeasureSystem;
  locale?: string;
  min: number;
  max: number;
  offered: RouteProfile[];
  startProfile: RouteProfile;
  /** Ask the portal for a road line (never stored); null when this form cannot ask. */
  preview: ((state: RouteState) => Promise<{ coordinates: LngLat[]; meters: number; seconds: number }>) | null;
  locate: () => Promise<{ point: LngLat; accuracyM?: number }>;
}

const OSM_STYLE: maplibregl.StyleSpecification = {
  version: 8,
  sources: {
    osm: {
      type: 'raster',
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      attribution: '© OpenStreetMap contributors',
      maxzoom: 19,
    },
  },
  layers: [{ id: 'osm', type: 'raster', source: 'osm' }],
};

const WORLD_CENTER: [number, number] = [0, 15];

function lines(stops: LngLat[], road: LngLat[] | null): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = [];
  if (stops.length >= 2) {
    features.push({ type: 'Feature', properties: { kind: 'straight' }, geometry: { type: 'LineString', coordinates: stops } });
  }
  if (road && road.length >= 2) {
    features.push({ type: 'Feature', properties: { kind: 'road' }, geometry: { type: 'LineString', coordinates: road } });
  }
  return { type: 'FeatureCollection', features };
}

function stopElement(n: number, draggable: boolean): HTMLElement {
  const box = document.createElement('div');
  box.style.cssText = `width:44px;height:44px;display:flex;align-items:center;justify-content:center;${draggable ? 'cursor:grab;touch-action:none;' : ''}`;
  const dot = document.createElement('div');
  dot.textContent = String(n);
  dot.style.cssText =
    'width:26px;height:26px;border-radius:9999px;border:3px solid #fff;box-shadow:0 0 0 1px rgba(0,0,0,.4);background:#2563eb;color:#fff;font:600 13px/20px system-ui,sans-serif;text-align:center;';
  box.appendChild(dot);
  return box;
}

export function RouteMapPicker({ value, readOnly, onChange, labels, system, locale, min, max, offered, startProfile, preview, locate }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const libRef = useRef<typeof maplibregl | null>(null);
  const markersRef = useRef<maplibregl.Marker[]>([]);
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const [state, setState] = useState<RouteState | null>(() => answerToRoute(value, startProfile));
  // The way of travelling chosen before any stop exists is kept, so the first stop uses it.
  const [profile, setProfile] = useState(() => answerToRoute(value, startProfile)?.profile ?? startProfile);
  const [road, setRoad] = useState<{ coordinates: LngLat[]; meters: number; seconds: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [online, setOnline] = useState(true);
  useEffect(() => {
    setOnline(navigator.onLine);
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);

  const stateRef = useRef(state);
  stateRef.current = state;
  const profileRef = useRef(profile);
  profileRef.current = profile;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const lastSent = useRef<string>(JSON.stringify(routeToAnswer(answerToRoute(value, startProfile))));

  function commit(next: RouteState | null) {
    const answer = routeToAnswer(next);
    lastSent.current = JSON.stringify(answer);
    setState(next);
    // Any change to the stops or the way of travelling makes an earlier preview wrong.
    setRoad(null);
    onChangeRef.current(answer);
  }

  function add(p: LngLat) {
    const cur = stateRef.current ?? { stops: [], profile: profileRef.current };
    if (cur.stops.length >= max) {
      setNote(labels.tooMany(max));
      return;
    }
    setNote(null);
    commit(addStop(cur, p, max));
  }
  // The map's handlers are made once, so they call the latest version.
  const addRef = useRef(add);
  addRef.current = add;
  const moveRef = useRef((i: number, p: LngLat) => {
    if (stateRef.current) commit(replaceStop(stateRef.current, i, p));
  });
  moveRef.current = (i, p) => {
    if (stateRef.current) commit(replaceStop(stateRef.current, i, p));
  };

  // The form changed the answer (cleared, or a record loaded): follow it.
  useEffect(() => {
    const next = answerToRoute(value, startProfile);
    if (JSON.stringify(routeToAnswer(next)) === lastSent.current) return;
    lastSent.current = JSON.stringify(routeToAnswer(next));
    setState(next);
    setRoad(null);
    if (next) setProfile(next.profile);
  }, [value, startProfile]);

  useEffect(() => {
    let cancelled = false;
    const el = containerRef.current;
    if (!el) return;
    void (async () => {
      try {
        const lib = await import('maplibre-gl');
        const { ensureMapLibreWorker } = await import('@/lib/maplibre-runtime');
        if (cancelled || !containerRef.current) return;
        ensureMapLibreWorker();
        libRef.current = lib;
        const start = stateRef.current?.stops[0];
        const m = new lib.Map({
          container: el,
          style: OSM_STYLE,
          center: start ?? WORLD_CENTER,
          zoom: start ? 12 : 1,
          attributionControl: { compact: true },
          cooperativeGestures: true,
          doubleClickZoom: false,
        });
        m.addControl(new lib.NavigationControl({ showCompass: false }), 'top-right');
        mapRef.current = m;
        m.on('load', () => {
          if (cancelled) return;
          m.addSource('route', { type: 'geojson', data: lines([], null) });
          m.addLayer({
            id: 'route-straight',
            type: 'line',
            source: 'route',
            filter: ['==', ['get', 'kind'], 'straight'],
            paint: { 'line-color': '#2563eb', 'line-width': 2, 'line-dasharray': [2, 2] },
          });
          m.addLayer({
            id: 'route-road',
            type: 'line',
            source: 'route',
            filter: ['==', ['get', 'kind'], 'road'],
            paint: { 'line-color': '#1d4ed8', 'line-width': 4 },
          });
          setReady(true);
        });
        m.on('click', (e) => {
          if (readOnlyRef.current) return;
          const target = e.originalEvent.target as HTMLElement | null;
          if (target?.closest('.maplibregl-marker')) return;
          const ll = e.lngLat.wrap();
          addRef.current([ll.lng, ll.lat]);
        });
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      markersRef.current.forEach((mk) => mk.remove());
      markersRef.current = [];
      mapRef.current?.remove();
      mapRef.current = null;
    };
    // Mount-only; later changes are drawn by the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The road line to draw: the one just previewed, else the one the portal saved with the record.
  const savedRoad = (() => {
    const g = (value as { geometry?: { type?: unknown; coordinates?: unknown } } | null | undefined)?.geometry;
    return g && g.type === 'LineString' && Array.isArray(g.coordinates) && lineStateOf(value) === 'engine' ? (g.coordinates as LngLat[]) : null;
  })();
  const drawn = road?.coordinates ?? (state && JSON.stringify(routeToAnswer(state)?.waypoints) === JSON.stringify(routeToAnswer(answerToRoute(value))?.waypoints) ? savedRoad : null);

  useEffect(() => {
    const m = mapRef.current;
    const lib = libRef.current;
    if (!m || !lib || !ready) return;
    (m.getSource('route') as maplibregl.GeoJSONSource | undefined)?.setData(lines(state?.stops ?? [], drawn));
    markersRef.current.forEach((mk) => mk.remove());
    markersRef.current = [];
    (state?.stops ?? []).forEach((p, i) => {
      const mk = new lib.Marker({ element: stopElement(i + 1, !readOnly), draggable: !readOnly }).setLngLat(p).addTo(m);
      mk.on('dragend', () => {
        const ll = mk.getLngLat().wrap();
        moveRef.current(i, [ll.lng, ll.lat]);
      });
      markersRef.current.push(mk);
    });
    // The handlers read refs only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, drawn, ready, readOnly]);

  // Bring the stops into view when a record loads with some.
  const fitted = useRef(false);
  useEffect(() => {
    const m = mapRef.current;
    const lib = libRef.current;
    if (!m || !lib || !ready || fitted.current || !state || state.stops.length === 0) return;
    fitted.current = true;
    const b = new lib.LngLatBounds(state.stops[0]!, state.stops[0]!);
    for (const p of state.stops) b.extend(p);
    m.fitBounds(b, { padding: 50, maxZoom: 16, duration: 0 });
  }, [state, ready]);

  function moveStopToCenter(i: number) {
    const m = mapRef.current;
    if (!m || !stateRef.current) return;
    const c = m.getCenter().wrap();
    commit(replaceStop(stateRef.current, i, [c.lng, c.lat]));
  }

  function setCenterStop() {
    const m = mapRef.current;
    if (!m) return;
    const c = m.getCenter().wrap();
    add([c.lng, c.lat]);
  }

  async function useMyLocation() {
    setBusy(true);
    setErr(null);
    try {
      const fix = await locate();
      add(fix.point);
      setNote(fix.accuracyM !== undefined ? labels.accuracy(formatMapLength(fix.accuracyM, system, locale)) : null);
      mapRef.current?.easeTo({ center: fix.point, zoom: Math.max(mapRef.current.getZoom(), 14) });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  function chooseProfile(p: RouteProfile) {
    setProfile(p);
    if (stateRef.current) commit({ ...stateRef.current, profile: p });
  }

  async function showRoad() {
    if (!preview || !state) return;
    setPreviewing(true);
    setErr(null);
    // The stops and travel mode this answer is for. If either changed while it was out, it is dropped, not drawn.
    const asked = state;
    const stillAsked = () => previewStillFits(asked, stateRef.current);
    try {
      const answer = await preview(state);
      if (stillAsked()) setRoad(answer);
    } catch (e) {
      if (stillAsked()) {
        setRoad(null);
        setErr(e instanceof Error && e.message ? e.message : labels.previewFailed);
      }
    } finally {
      setPreviewing(false);
    }
  }

  function time(seconds: number): string {
    const minutes = Math.max(1, Math.round(seconds / 60));
    return minutes < 60 ? labels.minutes(minutes) : labels.hours(Math.floor(minutes / 60), minutes % 60);
  }

  const problem = routeStopsProblem(state, min, max, offered);
  // The form holds an answer this picker cannot read (no usable stops): it is kept, and said so.
  const unreadable = !state && value !== null && value !== undefined;
  const lineState = lineStateOf(value);
  const figures = road ? { meters: road.meters, seconds: road.seconds } : lineFigures(value);
  const btn =
    'inline-flex h-11 items-center gap-2 rounded-md border border-border bg-surface-1 px-3 text-sm font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50';
  const small = 'inline-flex h-11 w-11 items-center justify-center rounded-md border border-border bg-surface-1 text-ink-1 hover:bg-surface-2 disabled:opacity-40';

  return (
    <div className="space-y-2">
      {failed ? (
        <p className="text-xs text-muted">{labels.mapFailed}</p>
      ) : (
        <div className="space-y-1">
          <div className="relative">
            <div
              ref={containerRef}
              role="region"
              aria-label={labels.mapLabel}
              className="h-72 w-full overflow-hidden rounded-md border border-border bg-surface-2"
            />
            {!readOnly && ready ? (
              <Crosshair aria-hidden="true" className="pointer-events-none absolute left-1/2 top-1/2 h-5 w-5 -translate-x-1/2 -translate-y-1/2 text-ink-1 opacity-70" />
            ) : null}
          </div>
          {!online ? <p className="text-xs text-muted">{labels.offline}</p> : null}
          {!readOnly ? <p className="text-2xs text-muted">{labels.hint}</p> : null}
        </div>
      )}

      {offered.length > 1 ? (
        <div role="radiogroup" aria-label={labels.travelBy} className="flex flex-wrap gap-2">
          {offered.map((p) => (
            <button
              key={p}
              type="button"
              role="radio"
              aria-checked={profile === p}
              disabled={readOnly}
              onClick={() => chooseProfile(p)}
              className={`${btn} ${profile === p ? 'border-accent bg-accent/10 text-accent' : ''}`}
            >
              {labels.profile(p)}
            </button>
          ))}
        </div>
      ) : null}

      {state && state.stops.length > 0 ? (
        <ol className="space-y-1" aria-label={labels.stopsLabel}>
          {state.stops.map((p, i) => (
            <li key={`${i}-${p[0]}-${p[1]}`} className="flex flex-wrap items-center gap-2 text-sm text-ink-1">
              <span className="w-16 shrink-0 font-medium">{labels.stop(i + 1)}</span>
              <span className="min-w-[8rem] flex-1 text-xs text-muted">
                {p[1].toFixed(5)}, {p[0].toFixed(5)}
              </span>
              {!readOnly ? (
                <>
                  <button type="button" className={small} aria-label={labels.moveToCenter(i + 1)} title={labels.moveToCenter(i + 1)} disabled={!ready} onClick={() => moveStopToCenter(i)}>
                    <Crosshair className="h-4 w-4" />
                  </button>
                  <button type="button" className={small} aria-label={labels.moveUp(i + 1)} disabled={i === 0} onClick={() => commit(moveStop(state, i, i - 1))}>
                    <ArrowUp className="h-4 w-4" />
                  </button>
                  <button type="button" className={small} aria-label={labels.moveDown(i + 1)} disabled={i === state.stops.length - 1} onClick={() => commit(moveStop(state, i, i + 1))}>
                    <ArrowDown className="h-4 w-4" />
                  </button>
                  <button type="button" className={small} aria-label={labels.remove(i + 1)} onClick={() => commit(removeStop(state, i).stops.length === 0 ? null : removeStop(state, i))}>
                    <X className="h-4 w-4" />
                  </button>
                </>
              ) : null}
            </li>
          ))}
        </ol>
      ) : (
        <p className="text-sm text-muted">{labels.noStops}</p>
      )}

      {state && state.stops.length >= 2 ? (
        <p className="text-sm text-ink-1" aria-live="polite">
          {figures
            ? labels.roadFigures(formatMapLength(figures.meters, system, locale), time(figures.seconds))
            : labels.straightFigures(formatMapLength(straightLengthMeters(state), system, locale))}
        </p>
      ) : null}
      {state && state.stops.length >= 2 && !figures ? (
        <p className="text-2xs text-muted">
          {lineState === 'pending' ? labels.statePending : lineState === 'straight' ? labels.stateStraight : labels.drawnOnSave}
        </p>
      ) : null}
      {figures && !road && lineState === 'engine' ? <p className="text-2xs text-muted">{labels.stateEngine}</p> : null}
      {unreadable ? <p className="text-xs text-muted">{labels.unreadable}</p> : null}
      {problem && state && state.stops.length >= min ? <p className="text-xs text-danger">{problem}</p> : null}
      {note ? <p className="text-xs text-muted" role="status">{note}</p> : null}
      {err ? <p className="text-xs text-danger" role="alert">{err}</p> : null}

      {!readOnly ? (
        <div className="flex flex-wrap gap-2">
          <button type="button" className={btn} onClick={() => void useMyLocation()} disabled={busy || (state?.stops.length ?? 0) >= max}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <LocateFixed className="h-4 w-4" />}
            {labels.useLocation}
          </button>
          {!failed ? (
            <button type="button" className={btn} onClick={setCenterStop} disabled={!ready || (state?.stops.length ?? 0) >= max}>
              <Crosshair className="h-4 w-4" />
              {labels.setCenter}
            </button>
          ) : null}
          {preview ? (
            <button type="button" className={btn} onClick={() => void showRoad()} disabled={previewing || !state || state.stops.length < 2 || problem !== null || !online}>
              {previewing ? <Loader2 className="h-4 w-4 animate-spin" /> : <RouteIcon className="h-4 w-4" />}
              {previewing ? labels.previewing : labels.preview}
            </button>
          ) : null}
          <button type="button" className={btn} onClick={() => commit(null)} disabled={!state}>
            <Trash2 className="h-4 w-4" />
            {labels.clear}
          </button>
        </div>
      ) : null}
    </div>
  );
}
