// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

/**
 * Draw a path (geotrace) or an area (geoshape) on a map, for the form.
 *
 * Tap the map to add a point, drag a point to move it, undo or clear, or add the device's location as the next point.
 * The length (or area) reads live in the person's own units. The answer is a GeoJSON LineString or a closed Polygon
 * ring (see `lib/shape-draw.ts`), made as soon as there are enough points; with fewer the question has no answer, so a
 * required one still asks for more.
 *
 * MapLibre loads lazily, as in the point picker, so a form without one of these questions does not carry the map
 * engine. The controls and the readout do not need the map: when it cannot load, the person can still add points with
 * their location.
 */
import 'maplibre-gl/dist/maplibre-gl.css';
import { Crosshair, Loader2, LocateFixed, Trash2, Undo2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type * as maplibregl from 'maplibre-gl';

import {
  MAX_VERTICES,
  addVertex,
  answerToVertices,
  measureText,
  minVertices,
  moveVertex,
  undoVertex,
  verticesToAnswer,
  type LngLat,
  type ShapeKind,
} from '@/lib/shape-draw';
import type { MapMeasureSystem } from '@gratis-gis/form-schema';

export interface ShapeLabels {
  mapLabel: string;
  hint: string;
  undo: string;
  clear: string;
  useLocation: string;
  addCenter: string;
  offline: string;
  pointsText: (n: number) => string;
  noPoints: string;
  needMore: string;
  full: string;
  mapFailed: string;
}

interface Props {
  kind: ShapeKind;
  value: unknown;
  readOnly: boolean;
  onChange: (answer: unknown) => void;
  labels: ShapeLabels;
  system: MapMeasureSystem;
  locale?: string;
  /** The device's location as the next point, or a message why it cannot be had. */
  locate: () => Promise<LngLat>;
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

function shapeData(kind: ShapeKind, verts: readonly LngLat[]): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = [];
  if (verts.length >= 2) {
    features.push({
      type: 'Feature',
      properties: {},
      geometry: { type: 'LineString', coordinates: kind === 'geoshape' && verts.length >= 3 ? [...verts, verts[0] as LngLat] : [...verts] },
    });
  }
  if (kind === 'geoshape' && verts.length >= 3) {
    features.push({
      type: 'Feature',
      properties: {},
      geometry: { type: 'Polygon', coordinates: [[...verts, verts[0] as LngLat]] },
    });
  }
  return { type: 'FeatureCollection', features };
}

/** A point on the map: a dot to look at, inside a 44 px square to put a finger on. */
function pointElement(first: boolean, draggable: boolean): HTMLElement {
  const box = document.createElement('div');
  box.style.cssText = `width:44px;height:44px;display:flex;align-items:center;justify-content:center;${draggable ? 'cursor:grab;touch-action:none;' : ''}`;
  const dot = document.createElement('div');
  dot.style.cssText = `width:20px;height:20px;border-radius:9999px;border:3px solid #fff;box-shadow:0 0 0 1px rgba(0,0,0,.4);background:${first ? '#16a34a' : '#2563eb'};`;
  box.appendChild(dot);
  return box;
}

export function ShapeMapPicker({ kind, value, readOnly, onChange, labels, system, locale, locate }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const libRef = useRef<typeof maplibregl | null>(null);
  const markersRef = useRef<maplibregl.Marker[]>([]);
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const [verts, setVerts] = useState<LngLat[]>(() => answerToVertices(kind, value));
  const [busy, setBusy] = useState(false);
  // Offline there is no map background: the person is told, and can still draw.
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
  const [err, setErr] = useState<string | null>(null);

  const vertsRef = useRef(verts);
  vertsRef.current = verts;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const kindRef = useRef(kind);
  kindRef.current = kind;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  // What this control last handed to the form, so the form echoing it back is not mistaken for a change made elsewhere.
  const lastSent = useRef<string>(JSON.stringify(verticesToAnswer(kind, answerToVertices(kind, value))));

  function commit(next: LngLat[]) {
    const answer = verticesToAnswer(kindRef.current, next);
    lastSent.current = JSON.stringify(answer);
    setVerts(next);
    onChangeRef.current(answer);
  }

  // The form changed the answer (a cleared form, a loaded record): follow it.
  useEffect(() => {
    if (JSON.stringify(value ?? null) === lastSent.current) return;
    const next = answerToVertices(kind, value);
    lastSent.current = JSON.stringify(verticesToAnswer(kind, next));
    setVerts(next);
  }, [value, kind]);

  // Mount the map once.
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
        const start = vertsRef.current[0];
        const m = new lib.Map({
          container: el,
          style: OSM_STYLE,
          center: start ?? WORLD_CENTER,
          zoom: start ? 16 : 1,
          attributionControl: { compact: true },
          cooperativeGestures: true,
          // A double tap zooms on a map, and fires two clicks first: it would add two points where one zoom was meant.
          doubleClickZoom: false,
        });
        m.addControl(new lib.NavigationControl({ showCompass: false }), 'top-right');
        mapRef.current = m;
        m.on('load', () => {
          if (cancelled) return;
          m.addSource('shape', { type: 'geojson', data: shapeData(kindRef.current, vertsRef.current) });
          m.addLayer({ id: 'shape-fill', type: 'fill', source: 'shape', filter: ['==', '$type', 'Polygon'], paint: { 'fill-color': '#2563eb', 'fill-opacity': 0.2 } });
          m.addLayer({ id: 'shape-line', type: 'line', source: 'shape', filter: ['==', '$type', 'LineString'], paint: { 'line-color': '#2563eb', 'line-width': 3 } });
          setReady(true);
        });
        m.on('click', (e) => {
          if (readOnlyRef.current) return;
          const target = e.originalEvent.target as HTMLElement | null;
          if (target?.closest('.maplibregl-marker')) return;
          // The map draws copies of the world: a tap on one is brought back to the longitude range.
          const ll = e.lngLat.wrap();
          commit(addVertex(vertsRef.current, [ll.lng, ll.lat]));
        });
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      for (const mk of markersRef.current) mk.remove();
      markersRef.current = [];
      mapRef.current?.remove();
      mapRef.current = null;
    };
    // Mount-only; later changes are drawn by the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Draw the vertices: the line or the area, and one draggable marker per point.
  useEffect(() => {
    const m = mapRef.current;
    const lib = libRef.current;
    if (!m || !lib || !ready) return;
    (m.getSource('shape') as maplibregl.GeoJSONSource | undefined)?.setData(shapeData(kind, verts));
    for (const mk of markersRef.current) mk.remove();
    markersRef.current = verts.map((p, i) => {
      const mk = new lib.Marker({ element: pointElement(i === 0, !readOnly), draggable: !readOnly })
        .setLngLat(p)
        .addTo(m);
      mk.on('dragend', () => {
        const ll = mk.getLngLat().wrap();
        commit(moveVertex(vertsRef.current, i, [ll.lng, ll.lat]));
      });
      return mk;
    });
    // commit reads refs only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [verts, ready, readOnly, kind]);

  // Bring the drawing into view when a record loads with one.
  const fitted = useRef(false);
  useEffect(() => {
    const m = mapRef.current;
    const lib = libRef.current;
    if (!m || !lib || !ready || fitted.current || verts.length === 0) return;
    fitted.current = true;
    const b = new lib.LngLatBounds(verts[0], verts[0]);
    for (const p of verts) b.extend(p);
    m.fitBounds(b, { padding: 40, maxZoom: 18, duration: 0 });
  }, [verts, ready]);

  function addAtCenter() {
    const m = mapRef.current;
    if (!m) return;
    const c = m.getCenter().wrap();
    commit(addVertex(vertsRef.current, [c.lng, c.lat]));
  }

  async function addMyLocation() {
    setBusy(true);
    setErr(null);
    try {
      const p = await locate();
      commit(addVertex(vertsRef.current, p));
      mapRef.current?.easeTo({ center: p, zoom: Math.max(mapRef.current.getZoom(), 16) });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const min = minVertices(kind);
  const measured = measureText(kind, verts, system, locale);
  const full = verts.length >= MAX_VERTICES;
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
              <Crosshair
                aria-hidden="true"
                className="pointer-events-none absolute left-1/2 top-1/2 h-5 w-5 -translate-x-1/2 -translate-y-1/2 text-ink-1 opacity-70"
              />
            ) : null}
          </div>
          {!online ? <p className="text-xs text-muted">{labels.offline}</p> : null}
          {!readOnly ? <p className="text-2xs text-muted">{labels.hint}</p> : null}
        </div>
      )}
      <p className="text-sm text-ink-1" aria-live="polite">
        {verts.length === 0 ? (
          <span className="text-muted">{labels.noPoints}</span>
        ) : (
          <>
            {labels.pointsText(verts.length)}
            {measured ? ` · ${measured}` : ''}
            {verts.length < min ? <span className="text-muted">{` · ${labels.needMore}`}</span> : null}
          </>
        )}
      </p>
      {full ? <p className="text-2xs text-muted">{labels.full}</p> : null}
      {err ? <p className="text-xs text-danger">{err}</p> : null}
      {!readOnly ? (
        <div className="flex flex-wrap gap-2">
          <button type="button" className={btn} onClick={() => void addMyLocation()} disabled={busy || full}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <LocateFixed className="h-4 w-4" />}
            {labels.useLocation}
          </button>
          {!failed ? (
            <button type="button" className={btn} onClick={addAtCenter} disabled={full || !ready}>
              <Crosshair className="h-4 w-4" />
              {labels.addCenter}
            </button>
          ) : null}
          <button type="button" className={btn} onClick={() => commit(undoVertex(verts))} disabled={verts.length === 0}>
            <Undo2 className="h-4 w-4" />
            {labels.undo}
          </button>
          <button type="button" className={btn} onClick={() => commit([])} disabled={verts.length === 0}>
            <Trash2 className="h-4 w-4" />
            {labels.clear}
          </button>
        </div>
      ) : null}
    </div>
  );
}
