// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

/**
 * Place an area buffer on a map, for the form: one point and a distance. The circle drawn here is a preview, labelled
 * "about"; the polygon that is stored is drawn by the server when the record is saved.
 *
 * Tap the map (or use the centre, or the device's location) to set the point, drag the point to move it, and set the
 * distance with the slider or by typing it. A question that locks the distance shows it without the slider.
 */
import 'maplibre-gl/dist/maplibre-gl.css';
import { Crosshair, Loader2, LocateFixed, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type * as maplibregl from 'maplibre-gl';

import {
  answerToBuffer,
  bufferProblem,
  bufferToAnswer,
  distanceForPlacement,
  metersToSlider,
  parseDistance,
  previewRing,
  sliderToMeters,
  type BufferState,
  type LngLat,
} from '@/lib/buffer-draw';
import { formatMapLength, type MapMeasureSystem } from '@gratis-gis/form-schema';

export interface BufferLabels {
  mapLabel: string;
  hint: string;
  clear: string;
  useLocation: string;
  setCenter: string;
  offline: string;
  noPoint: string;
  /** "About {distance} around the point" */
  aboutText: (distance: string) => string;
  distance: string;
  distanceUnit: (system: MapMeasureSystem) => string;
  mapFailed: string;
  /** The saved answer cannot be read here (kept as it is when other things are saved). */
  unreadable: string;
  /** The typed distance was more than the question allows: "At most {max}". */
  tooFar: (max: string) => string;
  tooNear: (min: string) => string;
  badDistance: string;
  /** "The distance is now {distance}, which this question fixes." */
  lockedChanged: (distance: string) => string;
  /** "Location accurate to about {accuracy}" */
  accuracy: (accuracy: string) => string;
}

interface Props {
  value: unknown;
  readOnly: boolean;
  onChange: (answer: unknown) => void;
  labels: BufferLabels;
  system: MapMeasureSystem;
  locale?: string;
  /** The question's starting distance (already within [1, max]). */
  startMeters: number;
  maxMeters: number;
  lockDistance: boolean;
  /** The one distance a locked question allows (0.1 m), or null. */
  lockedMeters: number | null;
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
const FEET = 0.3048;

function circleData(state: BufferState | null): GeoJSON.FeatureCollection {
  if (!state) return { type: 'FeatureCollection', features: [] };
  const ring = previewRing(state);
  return {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring] } },
      { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: ring } },
    ],
  };
}

function pointElement(draggable: boolean): HTMLElement {
  const box = document.createElement('div');
  box.style.cssText = `width:44px;height:44px;display:flex;align-items:center;justify-content:center;${draggable ? 'cursor:grab;touch-action:none;' : ''}`;
  const dot = document.createElement('div');
  dot.style.cssText = 'width:20px;height:20px;border-radius:9999px;border:3px solid #fff;box-shadow:0 0 0 1px rgba(0,0,0,.4);background:#16a34a;';
  box.appendChild(dot);
  return box;
}

export function BufferMapPicker({ value, readOnly, onChange, labels, system, locale, startMeters, maxMeters, lockDistance, lockedMeters, locate }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const libRef = useRef<typeof maplibregl | null>(null);
  const markerRef = useRef<maplibregl.Marker | null>(null);
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const [state, setState] = useState<BufferState | null>(() => answerToBuffer(value));
  // The distance chosen before a point exists is kept, so placing the point then uses it.
  const [meters, setMeters] = useState<number>(() => answerToBuffer(value)?.meters ?? startMeters);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [fixNote, setFixNote] = useState<string | null>(null);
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

  // The box holds what the person types; it is read when they leave it (or press Enter), never on each key.
  const imperial = system === 'imperial';
  const shownOf = (m: number) => String(imperial ? Math.round(m / FEET) : Math.round(m * 10) / 10);
  const [text, setText] = useState(() => shownOf(answerToBuffer(value)?.meters ?? startMeters));
  const [typed, setTyped] = useState(false);
  const [distanceNote, setDistanceNote] = useState<string | null>(null);
  // Follow the distance when it changes by the slider or another answer, but not while the person is typing.
  useEffect(() => {
    if (!typed) setText(shownOf(meters));
    // shownOf reads system only
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meters, system, typed]);

  const stateRef = useRef(state);
  stateRef.current = state;
  const metersRef = useRef(meters);
  metersRef.current = meters;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const lastSent = useRef<string>(JSON.stringify(bufferToAnswer(answerToBuffer(value))));

  function commit(next: BufferState | null) {
    const answer = bufferToAnswer(next);
    lastSent.current = JSON.stringify(answer);
    setState(next);
    if (next) setMeters(next.meters);
    onChangeRef.current(answer);
  }

  // Placing the point (a tap, a drag, the centre, a location, or placing it again after Clear) keeps the distance, unless
  // the question fixes it or lowered its maximum since: then the distance becomes what the question allows, and says so.
  function placeAt(p: LngLat) {
    const { meters: m, note } = distanceForPlacement(metersRef.current, lockedMeters, maxMeters);
    setDistanceNote(
      note === 'locked'
        ? labels.lockedChanged(formatMapLength(m, system, locale))
        : note === 'max'
          ? labels.tooFar(formatMapLength(m, system, locale))
          : null,
    );
    commit({ point: p, meters: m });
  }
  // The map's handlers are made once, so they call the latest version.
  const placeAtRef = useRef(placeAt);
  placeAtRef.current = placeAt;

  // The form changed the answer (cleared, or a record loaded): follow it.
  useEffect(() => {
    const next = answerToBuffer(value);
    if (JSON.stringify(bufferToAnswer(next)) === lastSent.current) return;
    lastSent.current = JSON.stringify(bufferToAnswer(next));
    setState(next);
    if (next) setMeters(next.meters);
  }, [value]);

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
        const start = stateRef.current?.point;
        const m = new lib.Map({
          container: el,
          style: OSM_STYLE,
          center: start ?? WORLD_CENTER,
          zoom: start ? 14 : 1,
          attributionControl: { compact: true },
          cooperativeGestures: true,
          doubleClickZoom: false,
        });
        m.addControl(new lib.NavigationControl({ showCompass: false }), 'top-right');
        mapRef.current = m;
        m.on('load', () => {
          if (cancelled) return;
          m.addSource('buffer', { type: 'geojson', data: circleData(stateRef.current) });
          m.addLayer({ id: 'buffer-fill', type: 'fill', source: 'buffer', filter: ['==', '$type', 'Polygon'], paint: { 'fill-color': '#2563eb', 'fill-opacity': 0.2 } });
          m.addLayer({ id: 'buffer-line', type: 'line', source: 'buffer', filter: ['==', '$type', 'LineString'], paint: { 'line-color': '#2563eb', 'line-width': 2, 'line-dasharray': [2, 2] } });
          setReady(true);
        });
        m.on('click', (e) => {
          if (readOnlyRef.current) return;
          const target = e.originalEvent.target as HTMLElement | null;
          if (target?.closest('.maplibregl-marker')) return;
          const ll = e.lngLat.wrap();
          placeAtRef.current([ll.lng, ll.lat]);
        });
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      markerRef.current?.remove();
      markerRef.current = null;
      mapRef.current?.remove();
      mapRef.current = null;
    };
    // Mount-only; later changes are drawn by the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const m = mapRef.current;
    const lib = libRef.current;
    if (!m || !lib || !ready) return;
    (m.getSource('buffer') as maplibregl.GeoJSONSource | undefined)?.setData(circleData(state));
    markerRef.current?.remove();
    markerRef.current = null;
    if (!state) return;
    const mk = new lib.Marker({ element: pointElement(!readOnly), draggable: !readOnly }).setLngLat(state.point).addTo(m);
    mk.on('dragend', () => {
      const ll = mk.getLngLat().wrap();
      placeAtRef.current([ll.lng, ll.lat]);
    });
    markerRef.current = mk;
    // placeAt reads refs only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, ready, readOnly]);

  // Bring the circle into view when a record loads with one, and when a point is first set.
  const fitted = useRef(false);
  useEffect(() => {
    const m = mapRef.current;
    const lib = libRef.current;
    if (!m || !lib || !ready || fitted.current || !state) return;
    fitted.current = true;
    const ring = previewRing(state);
    const b = new lib.LngLatBounds(ring[0] as LngLat, ring[0] as LngLat);
    for (const p of ring) b.extend(p);
    m.fitBounds(b, { padding: 40, maxZoom: 18, duration: 0 });
  }, [state, ready]);

  function setDistance(next: number) {
    const clamped = Math.max(1, Math.min(maxMeters, next));
    setMeters(clamped);
    setDistanceNote(null);
    if (stateRef.current) commit({ point: stateRef.current.point, meters: clamped });
  }

  /** Read the typed distance: an unusable one goes back to what it was, a too-large one is pulled in and says so. */
  function settleText() {
    setTyped(false);
    const parsed = parseDistance(text, imperial, maxMeters);
    if (!parsed) {
      setText(shownOf(meters));
      setDistanceNote(labels.badDistance);
      return;
    }
    setDistance(parsed.meters);
    setText(shownOf(parsed.meters));
    if (parsed.clamped === 'max') setDistanceNote(labels.tooFar(formatMapLength(maxMeters, system, locale)));
    else if (parsed.clamped === 'min') setDistanceNote(labels.tooNear(formatMapLength(1, system, locale)));
  }

  function setAtCenter() {
    const m = mapRef.current;
    if (!m) return;
    const c = m.getCenter().wrap();
    placeAt([c.lng, c.lat]);
  }

  async function useMyLocation() {
    setBusy(true);
    setErr(null);
    try {
      const fix = await locate();
      placeAt(fix.point);
      setFixNote(fix.accuracyM !== undefined ? labels.accuracy(formatMapLength(fix.accuracyM, system, locale)) : null);
      mapRef.current?.easeTo({ center: fix.point, zoom: Math.max(mapRef.current.getZoom(), 14) });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const problem = bufferProblem(state);
  // The form holds an answer this picker cannot read (a distance of 0 or less, say): it is kept, and said so.
  const unreadable = !state && value !== null && value !== undefined;
  const btn =
    'inline-flex h-11 items-center gap-2 rounded-md border border-border bg-surface-1 px-3 text-sm font-medium text-ink-1 hover:bg-surface-2 disabled:opacity-50';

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
      <p className="text-sm text-ink-1" aria-live="polite">
        {state ? labels.aboutText(formatMapLength(state.meters, system, locale)) : <span className="text-muted">{labels.noPoint}</span>}
      </p>
      {unreadable ? <p className="text-xs text-muted">{labels.unreadable}</p> : null}
      {problem ? <p className="text-xs text-danger">{problem}</p> : null}
      {distanceNote ? <p className="text-xs text-muted" role="status">{distanceNote}</p> : null}
      {fixNote ? <p className="text-2xs text-muted">{fixNote}</p> : null}
      {err ? <p className="text-xs text-danger">{err}</p> : null}
      {!readOnly && !lockDistance ? (
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex flex-1 items-center gap-2 text-sm text-ink-1">
            <span>{labels.distance}</span>
            <input
              type="range"
              min={0}
              max={1}
              step={0.001}
              value={metersToSlider(meters, maxMeters)}
              onChange={(e) => {
                setTyped(false);
                setDistance(sliderToMeters(Number(e.target.value), maxMeters, imperial));
              }}
              className="min-w-32 flex-1"
              aria-label={labels.distance}
            />
          </label>
          <label className="flex items-center gap-1 text-sm text-ink-1">
            <input
              type="text"
              inputMode="decimal"
              value={text}
              onChange={(e) => {
                setTyped(true);
                setText(e.target.value);
              }}
              onBlur={settleText}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  settleText();
                }
              }}
              className="h-11 w-24 rounded-md border border-border bg-surface-1 px-2 text-sm"
              aria-label={`${labels.distance} (${labels.distanceUnit(system)})`}
            />
            <span className="text-muted">{labels.distanceUnit(system)}</span>
          </label>
        </div>
      ) : null}
      {!readOnly ? (
        <div className="flex flex-wrap gap-2">
          <button type="button" className={btn} onClick={() => void useMyLocation()} disabled={busy}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <LocateFixed className="h-4 w-4" />}
            {labels.useLocation}
          </button>
          {!failed ? (
            <button type="button" className={btn} onClick={setAtCenter} disabled={!ready}>
              <Crosshair className="h-4 w-4" />
              {labels.setCenter}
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
