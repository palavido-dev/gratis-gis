// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import 'maplibre-gl/dist/maplibre-gl.css';
import { useEffect, useRef, useState } from 'react';
import * as maplibregl from 'maplibre-gl';
import { ensureMapLibreWorker } from '@/lib/maplibre-runtime';
import {
  KIND_COLOR,
  KIND_LABEL,
  KIND_ORDER,
  KIND_SHAPE,
  centerPoint,
  filterQuery,
  type Change,
  type DrawnArea,
  type RestoreKind,
  type SearchFilters,
} from '@/lib/restore-flow';
import { KindGlyph, SHAPE_PATH } from './kind-glyph';

/**
 * The map of a frozen restore search. It draws the same records as the list
 * (the tiles take the list's filters): counted groups when zoomed out and
 * the records themselves when zoomed in, as points, lines or polygons
 * depending on the layer. A moved record also shows its old place. Each kind
 * of change has its own shape (points and groups) or dash pattern (lines and
 * outlines) as well as its own colour. Records the person has chosen are
 * drawn on top, and chosen records that will be left alone as a grey ring.
 */

/** The same basemap the layer's own preview uses, lightened so the records stand out. */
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
  layers: [
    {
      id: 'osm',
      type: 'raster',
      source: 'osm',
      paint: { 'raster-saturation': -0.6, 'raster-opacity': 0.9 },
    },
  ],
};

const GREY = '#8b93a1';

/** Dash pattern per kind for lines and outlines; solid for changed. */
const DASH: Record<RestoreKind, number[] | null> = {
  deleted: [2, 2],
  changed: null,
  moved: [5, 2, 1, 2],
  added: [1, 1.6],
  unknown_before: [3, 3],
};

type Bbox = [number, number, number, number];

/** A kind's shape in its colour (or grey) with a white edge, as map image data. */
function shapeImage(kind: RestoreKind, grey: boolean): ImageData | null {
  const px = 44;
  const canvas = document.createElement('canvas');
  canvas.width = px;
  canvas.height = px;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.scale(px / 12, px / 12);
  const path = new Path2D(SHAPE_PATH[KIND_SHAPE[kind]]);
  ctx.lineJoin = 'round';
  ctx.lineWidth = 1.6;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke(path);
  ctx.fillStyle = grey ? GREY : KIND_COLOR[kind];
  ctx.fill(path);
  return ctx.getImageData(0, 0, px, px);
}

const kindIcon = (prefix: string): maplibregl.ExpressionSpecification =>
  [
    'match',
    ['get', 'kind'],
    ...KIND_ORDER.flatMap((k) => [k, `${prefix}${k}`]),
    `${prefix}changed`,
  ] as unknown as maplibregl.ExpressionSpecification;

const kindColor = (): maplibregl.ExpressionSpecification =>
  [
    'match',
    ['get', 'kind'],
    ...KIND_ORDER.flatMap((k) => [k, KIND_COLOR[k]]),
    '#6b7280',
  ] as unknown as maplibregl.ExpressionSpecification;

export function RestoreMap(props: {
  itemId: string;
  layerId: string;
  searchId: string;
  filters: SearchFilters;
  /** Records the person has chosen (or that will be restored), drawn on top. */
  chosen: Change[];
  /** Chosen records that nothing will happen to, drawn as a grey ring. */
  leftAlone?: Change[];
  /** Draw everything that is not chosen in grey (the review screen). */
  dimOthers?: boolean;
  /** Where to start: the layer's extent. */
  fit: Bbox | null;
  /** A record to fly to (the person clicked its row). */
  focus: { point: [number, number]; at: number } | null;
  /** Drawing an area: each click on the map is a corner; the corners so far are shown. */
  drawing?: boolean;
  corners?: Array<[number, number]>;
  onCorner?: (p: [number, number]) => void;
  /** The area the search is limited to, drawn as an outline. */
  area?: DrawnArea | null;
  /** Told where the map is, so "use this view" can take it as the area. */
  onView?: (bbox: Bbox) => void;
  height?: number;
  className?: string;
}) {
  const { itemId, layerId, searchId, filters, chosen, leftAlone, dimOthers, fit, focus } = props;
  const box = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const loaded = useRef(false);
  const [failed, setFailed] = useState(false);
  const onViewRef = useRef(props.onView);
  onViewRef.current = props.onView;
  const drawingRef = useRef(false);
  drawingRef.current = props.drawing === true;
  const onCornerRef = useRef(props.onCorner);
  onCornerRef.current = props.onCorner;

  const tileUrl = () => {
    const q = filterQuery(dimOthers ? {} : filters);
    return (
      `${window.location.origin}/api/portal/items/${itemId}/layers/${encodeURIComponent(layerId)}` +
      `/restore/searches/${searchId}/tiles/{z}/{x}/{y}.mvt${q ? `?${q}` : ''}`
    );
  };

  const addLayers = (map: maplibregl.Map) => {
    const dim = dimOthers === true;
    for (const k of KIND_ORDER) {
      for (const grey of [false, true]) {
        const img = shapeImage(k, grey);
        if (img) map.addImage(`${grey ? 'grey-' : 'kind-'}${k}`, img, { pixelRatio: 2 });
      }
    }
    const prefix = dim ? 'grey-' : 'kind-';
    const colour = dim ? GREY : kindColor();
    map.addSource('restore', { type: 'vector', tiles: [tileUrl()], minzoom: 0, maxzoom: 22 });

    // Polygons: a light fill; the outline is drawn with the lines below.
    map.addLayer({
      id: 'restore-fill',
      type: 'fill',
      source: 'restore',
      'source-layer': 'restore',
      filter: ['==', ['geometry-type'], 'Polygon'],
      paint: { 'fill-color': colour, 'fill-opacity': 0.22 },
    });
    // Lines and outlines: a white casing, then one coloured layer per kind so each has its own dashes.
    map.addLayer({
      id: 'restore-casing',
      type: 'line',
      source: 'restore',
      'source-layer': 'restore',
      filter: ['!=', ['geometry-type'], 'Point'],
      paint: { 'line-color': '#ffffff', 'line-width': 5.5, 'line-opacity': 0.9 },
    });
    for (const k of KIND_ORDER) {
      const dash = DASH[k];
      map.addLayer({
        id: `restore-line-${k}`,
        type: 'line',
        source: 'restore',
        'source-layer': 'restore',
        filter: ['all', ['!=', ['geometry-type'], 'Point'], ['==', ['get', 'kind'], k]],
        paint: {
          'line-color': dim ? GREY : KIND_COLOR[k],
          'line-width': 3,
          ...(dash ? { 'line-dasharray': dash } : {}),
        },
      });
    }
    // The old place of a record that was moved.
    map.addLayer({
      id: 'restore-prev-line',
      type: 'line',
      source: 'restore',
      'source-layer': 'restore_prev',
      filter: ['!=', ['geometry-type'], 'Point'],
      paint: { 'line-color': KIND_COLOR.moved, 'line-width': 2, 'line-dasharray': [1, 2] },
    });
    map.addLayer({
      id: 'restore-prev',
      type: 'circle',
      source: 'restore',
      'source-layer': 'restore_prev',
      filter: ['==', ['geometry-type'], 'Point'],
      paint: {
        'circle-radius': 5,
        'circle-color': '#ffffff',
        'circle-stroke-width': 2,
        'circle-stroke-color': KIND_COLOR.moved,
      },
    });
    // Counted groups, in the shape of their commonest kind.
    map.addLayer({
      id: 'restore-groups',
      type: 'symbol',
      source: 'restore',
      'source-layer': 'restore_groups',
      layout: {
        'icon-image': kindIcon(prefix),
        'icon-size': ['interpolate', ['linear'], ['get', 'n'], 1, 1, 50, 1.7, 500, 2.4],
        'icon-allow-overlap': true,
        // A single record is just its shape; only a real group shows a count.
        'text-field': ['case', ['>', ['get', 'n'], 1], ['to-string', ['get', 'n']], ''],
        'text-size': 11,
        'text-allow-overlap': true,
      },
      paint: {
        'text-color': '#ffffff',
        'text-halo-color': 'rgba(17,24,39,0.85)',
        'text-halo-width': 1.2,
      },
    });
    // The records themselves, as points.
    map.addLayer({
      id: 'restore-points',
      type: 'symbol',
      source: 'restore',
      'source-layer': 'restore',
      filter: ['==', ['geometry-type'], 'Point'],
      layout: {
        'icon-image': kindIcon(prefix),
        'icon-size': ['interpolate', ['linear'], ['zoom'], 10, 0.75, 18, 1.3],
        'icon-allow-overlap': true,
      },
    });

    // The area the search is limited to, and the corners being drawn.
    map.addSource('area', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({
      id: 'area-fill',
      type: 'fill',
      source: 'area',
      filter: ['==', ['geometry-type'], 'Polygon'],
      paint: { 'fill-color': '#2563eb', 'fill-opacity': 0.08 },
    });
    map.addLayer({
      id: 'area-line',
      type: 'line',
      source: 'area',
      paint: { 'line-color': '#1d4ed8', 'line-width': 2, 'line-dasharray': [3, 2] },
    });
    map.addLayer({
      id: 'area-corners',
      type: 'circle',
      source: 'area',
      filter: ['==', ['geometry-type'], 'Point'],
      paint: {
        'circle-radius': 5,
        'circle-color': '#ffffff',
        'circle-stroke-width': 2,
        'circle-stroke-color': '#1d4ed8',
      },
    });
    map.addSource('chosen', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({
      id: 'chosen-halo',
      type: 'circle',
      source: 'chosen',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 4, 8, 16, 13],
        'circle-color': 'rgba(0,0,0,0)',
        'circle-stroke-width': 2.5,
        'circle-stroke-color': '#111827',
      },
    });
    map.addLayer({
      id: 'chosen-shape',
      type: 'symbol',
      source: 'chosen',
      layout: {
        'icon-image': kindIcon('kind-'),
        'icon-size': ['interpolate', ['linear'], ['zoom'], 4, 0.8, 16, 1.2],
        'icon-allow-overlap': true,
      },
    });
    map.addSource('left-alone', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
    map.addLayer({
      id: 'left-alone-ring',
      type: 'circle',
      source: 'left-alone',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 4, 7, 16, 11],
        'circle-color': '#ffffff',
        'circle-opacity': 0.9,
        'circle-stroke-width': 2,
        'circle-stroke-color': '#4b5563',
      },
    });
  };

  // The chosen and left-alone records, drawn at the middle of each one.
  const setOverlays = () => {
    const map = mapRef.current;
    if (!map || !loaded.current) return;
    const points = (list: Change[]) => ({
      type: 'FeatureCollection' as const,
      features: list.flatMap((c) => {
        const p = centerPoint(c.location) ?? centerPoint(c.previousLocation);
        return p
          ? [
              {
                type: 'Feature' as const,
                properties: { kind: c.kind, id: c.id },
                geometry: { type: 'Point' as const, coordinates: p },
              },
            ]
          : [];
      }),
    });
    (map.getSource('chosen') as maplibregl.GeoJSONSource | undefined)?.setData(points(chosen));
    (map.getSource('left-alone') as maplibregl.GeoJSONSource | undefined)?.setData(
      points(leftAlone ?? []),
    );
  };
  const setArea = () => {
    const map = mapRef.current;
    if (!map || !loaded.current) return;
    const features: GeoJSON.Feature[] = [];
    const corners = props.corners ?? [];
    if (props.drawing) {
      for (const c of corners) {
        features.push({
          type: 'Feature',
          properties: {},
          geometry: { type: 'Point', coordinates: c },
        });
      }
      if (corners.length >= 2) {
        features.push({
          type: 'Feature',
          properties: {},
          geometry: { type: 'LineString', coordinates: corners },
        });
      }
    } else if (props.area) {
      features.push({ type: 'Feature', properties: {}, geometry: props.area });
    }
    (map.getSource('area') as maplibregl.GeoJSONSource | undefined)?.setData({
      type: 'FeatureCollection',
      features,
    });
  };
  const setAreaRef = useRef(setArea);
  setAreaRef.current = setArea;
  const setOverlaysRef = useRef(setOverlays);
  setOverlaysRef.current = setOverlays;

  // Make the map once per search and layer.
  useEffect(() => {
    const container = box.current;
    if (!container) return;
    ensureMapLibreWorker();
    let map: maplibregl.Map;
    try {
      map = new maplibregl.Map({
        container,
        style: OSM_STYLE,
        center: fit ? [(fit[0] + fit[2]) / 2, (fit[1] + fit[3]) / 2] : [0, 20],
        zoom: fit ? 4 : 1.5,
        attributionControl: { compact: true },
      });
    } catch {
      setFailed(true);
      return;
    }
    mapRef.current = map;
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
    map.on('error', (e) => {
      if ((e as { sourceId?: string }).sourceId) return;
      setFailed(true);
    });
    map.on('load', () => {
      loaded.current = true;
      addLayers(map);
      if (fit) {
        map.fitBounds(
          [
            [fit[0], fit[1]],
            [fit[2], fit[3]],
          ],
          { padding: 32, duration: 0, maxZoom: 15 },
        );
      }
      const report = () => {
        const b = map.getBounds();
        onViewRef.current?.([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]);
      };
      map.on('moveend', report);
      report();
      setOverlaysRef.current();
      setAreaRef.current();
      map.on('click', (e) => {
        if (drawingRef.current) onCornerRef.current?.([e.lngLat.wrap().lng, e.lngLat.lat]);
      });
    });
    const ro = new ResizeObserver(() => map.resize());
    ro.observe(container);
    return () => {
      ro.disconnect();
      map.remove();
      mapRef.current = null;
      loaded.current = false;
    };
    // The map is made once per search and layer; filters and choices update it below.
  }, [itemId, layerId, searchId]);

  // Start from the layer's extent when it arrives after the map.
  const fitKey = fit ? fit.join(',') : '';
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loaded.current || !fit) return;
    map.fitBounds(
      [
        [fit[0], fit[1]],
        [fit[2], fit[3]],
      ],
      { padding: 32, duration: 0, maxZoom: 15 },
    );
  }, [fitKey]);

  // New filters: new tile URL.
  const filterKey = filterQuery(filters) + (dimOthers ? '|dim' : '');
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loaded.current) return;
    const src = map.getSource('restore') as maplibregl.VectorTileSource | undefined;
    if (src && typeof src.setTiles === 'function') src.setTiles([tileUrl()]);
  }, [filterKey]);

  // Chosen and left-alone records change.
  useEffect(() => {
    setOverlays();
  }, [chosen, leftAlone]);

  // The area and the corners being drawn.
  useEffect(() => {
    setArea();
    const map = mapRef.current;
    if (map) {
      map.getCanvas().style.cursor = props.drawing ? 'crosshair' : '';
      if (props.drawing) map.doubleClickZoom.disable();
      else map.doubleClickZoom.enable();
    }
  }, [props.drawing, props.corners, props.area]);

  // Fly to a record.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !focus) return;
    map.flyTo({ center: focus.point, zoom: Math.max(map.getZoom(), 15), duration: 600 });
  }, [focus?.at]);

  return (
    <div
      className={`relative overflow-hidden rounded-md border border-border ${props.className ?? ''}`}
    >
      <div
        ref={box}
        role="img"
        aria-label="Map of the records in this search"
        style={{ height: props.height ?? 420 }}
        className="w-full"
      />
      {failed ? (
        <div className="absolute inset-0 flex items-center justify-center bg-surface-2/90 text-xs text-muted">
          The map failed to load. The list still works.
        </div>
      ) : null}
      <div className="pointer-events-none absolute bottom-8 left-2 max-w-[calc(100%-1rem)] rounded border border-border bg-surface-0/95 px-2 py-1 text-2xs text-ink-1">
        {dimOthers ? (
          <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-0.5">
            <span className="inline-flex items-center gap-1">
              <KindGlyph kind="changed" /> Restored (the shape is the kind of change)
            </span>
            <span className="inline-flex items-center gap-1">
              <span
                className="inline-block h-2.5 w-2.5 rounded-full border-2 border-[#4b5563] bg-white"
                aria-hidden
              />
              Left alone
            </span>
            <span className="inline-flex items-center gap-1">
              <span
                className="inline-block h-2.5 w-2.5 rounded-full"
                style={{ backgroundColor: GREY }}
                aria-hidden
              />
              Not chosen
            </span>
          </span>
        ) : (
          <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-0.5">
            {KIND_ORDER.filter((k) => k !== 'unknown_before').map((k) => (
              <span key={k} className="inline-flex items-center gap-1">
                <KindGlyph kind={k} />
                {k === 'deleted' ? 'Deleted (where it was)' : KIND_LABEL[k]}
              </span>
            ))}
            <span className="inline-flex items-center gap-1">
              <span
                className="inline-block h-2.5 w-2.5 rounded-full border-2 bg-white"
                style={{ borderColor: KIND_COLOR.moved }}
                aria-hidden
              />
              Old place
            </span>
          </span>
        )}
      </div>
    </div>
  );
}
