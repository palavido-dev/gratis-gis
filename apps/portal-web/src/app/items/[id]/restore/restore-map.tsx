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
  filterQuery,
  representativePoint,
  type Change,
  type SearchFilters,
} from '@/lib/restore-flow';

/**
 * The map of a frozen restore search. It draws the same records as the list
 * (the tiles take the list's filters), counted groups when zoomed out and
 * the records themselves when zoomed in. A record that was moved shows a
 * ring at its old place. Records the person has chosen are drawn on top.
 */

const GREY_BASEMAP: maplibregl.StyleSpecification = {
  version: 8,
  sources: {},
  layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#e8eaed' } }],
};

const kindColor = (): maplibregl.ExpressionSpecification =>
  [
    'match',
    ['get', 'kind'],
    ...KIND_ORDER.flatMap((k) => [k, KIND_COLOR[k]]),
    '#6b7280',
  ] as unknown as maplibregl.ExpressionSpecification;

type Bbox = [number, number, number, number];

export function RestoreMap(props: {
  itemId: string;
  layerId: string;
  searchId: string;
  filters: SearchFilters;
  /** Records the person has chosen, drawn on top. */
  chosen: Change[];
  /** Draw everything that is not chosen in grey (the review screen). */
  dimOthers?: boolean;
  /** Where to start: the layer's extent. */
  fit: Bbox | null;
  /** A record to fly to (the person clicked its row). */
  focus: { point: [number, number]; at: number } | null;
  /** Told where the map is, so "use this view" can take it as the area. */
  onView?: (bbox: Bbox) => void;
  height?: number;
  className?: string;
}) {
  const { itemId, layerId, searchId, filters, chosen, dimOthers, fit, focus, onView } = props;
  const box = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const loaded = useRef(false);
  const [failed, setFailed] = useState(false);
  const onViewRef = useRef(onView);
  onViewRef.current = onView;

  const tileUrl = () => {
    const q = filterQuery(dimOthers ? {} : filters);
    return (
      `${window.location.origin}/api/portal/items/${itemId}/layers/${encodeURIComponent(layerId)}` +
      `/restore/searches/${searchId}/tiles/{z}/{x}/{y}.mvt${q ? `?${q}` : ''}`
    );
  };

  const addLayers = (map: maplibregl.Map) => {
    map.addSource('restore', { type: 'vector', tiles: [tileUrl()], minzoom: 0, maxzoom: 22 });
    const dim = dimOthers === true;
    map.addLayer({
      id: 'restore-groups',
      type: 'circle',
      source: 'restore',
      'source-layer': 'restore_groups',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['get', 'n'], 1, 6, 50, 14, 500, 24],
        'circle-color': dim ? '#b6bcc6' : kindColor(),
        'circle-opacity': 0.55,
        'circle-stroke-width': 1,
        'circle-stroke-color': dim ? '#9aa1ad' : kindColor(),
      },
    });
    map.addLayer({
      id: 'restore-group-count',
      type: 'symbol',
      source: 'restore',
      'source-layer': 'restore_groups',
      layout: { 'text-field': ['to-string', ['get', 'n']], 'text-size': 11 },
      paint: { 'text-color': '#111827' },
    });
    map.addLayer({
      id: 'restore-prev',
      type: 'circle',
      source: 'restore',
      'source-layer': 'restore_prev',
      paint: {
        'circle-radius': 4,
        'circle-color': '#ffffff',
        'circle-stroke-width': 1.5,
        'circle-stroke-color': KIND_COLOR.moved,
      },
    });
    map.addLayer({
      id: 'restore-points',
      type: 'circle',
      source: 'restore',
      'source-layer': 'restore',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 3, 18, 7],
        'circle-color': dim ? '#b6bcc6' : kindColor(),
        'circle-opacity': dim ? 0.7 : 0.85,
        'circle-stroke-width': 0.8,
        'circle-stroke-color': '#ffffff',
      },
    });
    map.addSource('chosen', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({
      id: 'chosen-halo',
      type: 'circle',
      source: 'chosen',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 4, 6, 16, 11],
        'circle-color': 'rgba(0,0,0,0)',
        'circle-stroke-width': 2.5,
        'circle-stroke-color': '#111827',
      },
    });
    map.addLayer({
      id: 'chosen-dot',
      type: 'circle',
      source: 'chosen',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 4, 3, 16, 7],
        'circle-color': dim ? '#1f7a5c' : kindColor(),
        'circle-stroke-width': 1,
        'circle-stroke-color': '#ffffff',
      },
    });
  };

  // Make the map once.
  useEffect(() => {
    const container = box.current;
    if (!container) return;
    ensureMapLibreWorker();
    let map: maplibregl.Map;
    try {
      map = new maplibregl.Map({
        container,
        style: GREY_BASEMAP,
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

  // The chosen records.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const apply = () => {
      const src = map.getSource('chosen') as maplibregl.GeoJSONSource | undefined;
      if (!src) return;
      src.setData({
        type: 'FeatureCollection',
        features: chosen.flatMap((c) => {
          const p = representativePoint(c.location) ?? representativePoint(c.previousLocation);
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
    };
    if (loaded.current) apply();
    else map.once('load', apply);
  }, [chosen]);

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
      <div className="pointer-events-none absolute bottom-2 left-2 rounded border border-border bg-surface-0/95 px-2 py-1 text-2xs text-ink-1">
        {dimOthers ? (
          <span className="inline-flex items-center gap-3">
            <Dot color="#1f7a5c" /> Chosen <Dot color="#b6bcc6" /> Not chosen
          </span>
        ) : (
          <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-0.5">
            {KIND_ORDER.filter((k) => k !== 'unknown_before').map((k) => (
              <span key={k} className="inline-flex items-center gap-1">
                <Dot color={KIND_COLOR[k]} />
                {k === 'deleted' ? 'Deleted (where it was)' : KIND_LABEL[k]}
              </span>
            ))}
          </span>
        )}
      </div>
    </div>
  );
}

function Dot({ color }: { color: string }) {
  return (
    <span
      className="inline-block h-2.5 w-2.5 rounded-full"
      style={{ backgroundColor: color }}
      aria-hidden
    />
  );
}
