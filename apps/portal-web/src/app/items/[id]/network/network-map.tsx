// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import 'maplibre-gl/dist/maplibre-gl.css';
import { useEffect, useRef } from 'react';
import * as maplibregl from 'maplibre-gl';
import { ensureMapLibreWorker } from '@/lib/maplibre-runtime';
import { createInitialFit, type InitialFit } from '@/lib/network-initial-fit';
import { useT } from '@/lib/i18n/locale-context';
import type { LayerRef, Spot, ValveOut } from './types';

const OSM_STYLE: maplibregl.StyleSpecification = {
  version: 8,
  sources: {
    osm: {
      type: 'raster',
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      attribution: '(c) OpenStreetMap contributors',
    },
  },
  layers: [{ id: 'osm', type: 'raster', source: 'osm' }],
};

/** ST_AsMVT names every layer 'features' (engine/data-layer.ts). */
const MVT_SOURCE_LAYER = 'features';
const EMPTY: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };

function tiles(ref: LayerRef): string {
  return (
    `${window.location.origin}/api/portal/items/${encodeURIComponent(ref.itemId)}` +
    `/layers/${encodeURIComponent(ref.layerKey)}/tile/{z}/{x}/{y}.mvt`
  );
}

function points(list: readonly ValveOut[], kind: string): GeoJSON.FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: list.map((v) => ({
      type: 'Feature',
      properties: { id: v.id, kind },
      geometry: { type: 'Point', coordinates: [v.lon, v.lat] },
    })),
  };
}

export interface MapState {
  highlight: GeoJSON.FeatureCollection | null;
  toClose: readonly ValveOut[];
  /** The number each valve has for the crew. */
  numbers: Readonly<Record<string, number>>;
  alreadyClosed: readonly ValveOut[];
  start: Spot | null;
  /** A spot to show and fly to, such as a checker finding. */
  focus: Spot | null;
}

interface Props {
  pipes: LayerRef;
  valves?: LayerRef | undefined;
  structures?: LayerRef | undefined;
  bbox: [number, number, number, number] | null;
  state: MapState;
  onPick: (spot: Spot) => void;
  version: string;
}

export function NetworkMap({ pipes, valves, structures, bbox, state, onPick, version }: Props) {
  const t = useT();
  const container = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const loaded = useRef(false);
  const markers = useRef<maplibregl.Marker[]>([]);
  const initialFit = useRef<InitialFit | null>(null);
  const pickRef = useRef(onPick);
  pickRef.current = onPick;
  const bboxRef = useRef(bbox);
  bboxRef.current = bbox;
  const latest = useRef(state);
  latest.current = state;

  const refKey = [pipes, valves, structures].map((r) => (r ? `${r.itemId}/${r.layerKey}` : '')).join('|') + `|${version}`;

  useEffect(() => {
    const el = container.current;
    if (!el) return;
    ensureMapLibreWorker();
    const map = new maplibregl.Map({
      container: el,
      style: OSM_STYLE,
      center: bbox ? [(bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2] : [-98, 39],
      zoom: bbox ? 12 : 3,
      attributionControl: { compact: true },
    });
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
    mapRef.current = map;
    // The extent comes from a fetch that usually ends after this map is built: look at the pipes when both are ready.
    const fit = createInitialFit((b) => map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: 32, duration: 0, maxZoom: 17 }));
    initialFit.current = fit;
    fit.setExtent(bboxRef.current);
    // A move with an originating event is the person's; the view is theirs from then on.
    map.on('movestart', (e) => {
      if ((e as { originalEvent?: unknown }).originalEvent) fit.userMoved();
    });
    map.on('load', () => {
      map.addSource('pipes', { type: 'vector', tiles: [tiles(pipes) + `?v=${encodeURIComponent(version)}`], minzoom: 0, maxzoom: 22 });
      map.addLayer({ id: 'pipes-line', type: 'line', source: 'pipes', 'source-layer': MVT_SOURCE_LAYER, paint: { 'line-color': '#2563eb', 'line-width': 2 } });
      if (structures) {
        map.addSource('structures', { type: 'vector', tiles: [tiles(structures) + `?v=${encodeURIComponent(version)}`], minzoom: 0, maxzoom: 22 });
        map.addLayer({ id: 'structures-dot', type: 'circle', source: 'structures', 'source-layer': MVT_SOURCE_LAYER, paint: { 'circle-radius': 3.5, 'circle-color': '#ffffff', 'circle-stroke-color': '#475569', 'circle-stroke-width': 1.5 } });
      }
      if (valves) {
        map.addSource('valves', { type: 'vector', tiles: [tiles(valves) + `?v=${encodeURIComponent(version)}`], minzoom: 0, maxzoom: 22 });
        map.addLayer({ id: 'valves-dot', type: 'circle', source: 'valves', 'source-layer': MVT_SOURCE_LAYER, paint: { 'circle-radius': 3.5, 'circle-color': '#64748b', 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1 } });
      }
      map.addSource('result', { type: 'geojson', data: EMPTY });
      map.addLayer({ id: 'result-line', type: 'line', source: 'result', paint: { 'line-color': '#f97316', 'line-width': 6, 'line-opacity': 0.85 } });
      map.addSource('close', { type: 'geojson', data: EMPTY });
      map.addLayer({ id: 'close-dot', type: 'circle', source: 'close', paint: { 'circle-radius': 8, 'circle-color': '#16a34a', 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2 } });
      map.addSource('marker', { type: 'geojson', data: EMPTY });
      map.addLayer({ id: 'marker-dot', type: 'circle', source: 'marker', paint: { 'circle-radius': 7, 'circle-color': '#facc15', 'circle-stroke-color': '#111827', 'circle-stroke-width': 2 } });
      loaded.current = true;
      fit.mapLoaded();
      apply(map, latest.current, markers.current);
    });
    map.on('click', (e) => pickRef.current({ lon: e.lngLat.lng, lat: e.lngLat.lat }));
    const ro = new ResizeObserver(() => map.resize());
    ro.observe(el);
    return () => {
      ro.disconnect();
      loaded.current = false;
      for (const m of markers.current.splice(0)) m.remove();
      map.remove();
      mapRef.current = null;
      initialFit.current = null;
    };
    // The map is rebuilt only when the layers change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refKey]);

  // The extent arriving after the map was built.
  useEffect(() => {
    initialFit.current?.setExtent(bbox);
  }, [bbox]);

  useEffect(() => {
    const map = mapRef.current;
    if (map && loaded.current) apply(map, state, markers.current);
  }, [state]);

  return <div ref={container} role="img" aria-label={t('network.map.label')} className="h-[480px] w-full rounded-md border border-border" />;
}

function apply(map: maplibregl.Map, s: MapState, markers?: maplibregl.Marker[]) {
  if (markers) {
    for (const m of markers.splice(0)) m.remove();
    s.toClose.forEach((v, i) => {
      const el = document.createElement('div');
      el.textContent = String(s.numbers[v.id] ?? i + 1);
      el.style.cssText =
        'width:22px;height:22px;border-radius:9999px;background:#dc2626;color:#fff;border:2px solid #fff;font:600 12px/18px system-ui,sans-serif;text-align:center;box-shadow:0 1px 3px rgba(0,0,0,.4);pointer-events:none';
      markers.push(new maplibregl.Marker({ element: el }).setLngLat([v.lon, v.lat]).addTo(map));
    });
  }
  (map.getSource('result') as maplibregl.GeoJSONSource | undefined)?.setData(s.highlight ?? EMPTY);
  (map.getSource('close') as maplibregl.GeoJSONSource | undefined)?.setData(points(s.alreadyClosed, 'closed'));
  const marks: GeoJSON.Feature[] = [];
  for (const spot of [s.start, s.focus]) {
    if (spot) marks.push({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [spot.lon, spot.lat] } });
  }
  (map.getSource('marker') as maplibregl.GeoJSONSource | undefined)?.setData({ type: 'FeatureCollection', features: marks });
  if (s.focus) map.easeTo({ center: [s.focus.lon, s.focus.lat], zoom: Math.max(map.getZoom(), 18), duration: 400 });
}
