// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

/**
 * Pick a feature of another layer, for the form. The source layer is drawn on a map (tap a feature to pick it) and
 * can be searched by text (pick from the list). Only the reference is stored; the name shown here is looked up from
 * the layer with the reader's own access, so a feature the reader cannot see, or one that was deleted, reads as
 * "not available" and never leaks its values.
 */
import 'maplibre-gl/dist/maplibre-gl.css';
import { Loader2, Search, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type * as maplibregl from 'maplibre-gl';

import { featureLabel, isFeatureId, pickLayerPath, pickToAnswer, readPick, sourceLayerOf, type SourceLayer } from '@/lib/pick-feature';

export interface PickLabels {
  mapLabel: string;
  hint: string;
  searchLabel: string;
  searchPlaceholder: string;
  none: string;
  clear: string;
  noResults: string;
  /** "Feature (not available)": cannot be read by this person, or deleted. */
  unavailable: string;
  noSource: string;
  /** Shown when several features are under the tap. */
  several: string;
  sourceFailed: string;
  searchFailed: string;
  mapFailed: string;
  offline: string;
  /** "Chosen: {name}" */
  chosen: (name: string) => string;
  /** A feature with no readable name. */
  unnamed: string;
}

interface Props {
  value: unknown;
  readOnly: boolean;
  onChange: (answer: unknown) => void;
  labels: PickLabels;
  sourceItemId: string;
  sourceLayerKey?: string | undefined;
}

interface Hit {
  id: string;
  name: string;
  point: [number, number] | null;
}

/** ST_AsMVT names every layer 'features' (engine/data-layer.ts). */
const MVT_SOURCE_LAYER = 'features';
const ACCENT = '#2563eb';
const PICKED = '#16a34a';
const OSM_STYLE: maplibregl.StyleSpecification = {
  version: 8,
  sources: {
    osm: { type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], tileSize: 256, attribution: '© OpenStreetMap contributors', maxzoom: 19 },
  },
  layers: [{ id: 'osm', type: 'raster', source: 'osm' }],
};
const SEARCH_LIMIT = 8;

// Null when the item id or layer key is not in the form the portal uses: then nothing is fetched.
const layerBase = pickLayerPath;

export function PickFeaturePicker({ value, readOnly, onChange, labels, sourceItemId, sourceLayerKey }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const libRef = useRef<typeof maplibregl | null>(null);
  const [layer, setLayer] = useState<SourceLayer | null>(null);
  const [sourceState, setSourceState] = useState<'loading' | 'ready' | 'missing' | 'failed'>(sourceItemId ? 'loading' : 'missing');
  const [mapReady, setMapReady] = useState(false);
  const [mapFailed, setMapFailed] = useState(false);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchFailed, setSearchFailed] = useState(false);
  const [online, setOnline] = useState(true);
  // The name of the feature now picked, looked up with this person's access: undefined while it loads, null when unreadable.
  const [name, setName] = useState<string | null | undefined>(undefined);
  const pick = readPick(value);
  const pickedId = pick?.featureId ?? null;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const chooseRef = useRef<(id: string) => void>(() => undefined);
  const offerRef = useRef<(ids: string[]) => void>(() => undefined);
  // Features under one tap: the person picks which.
  const [candidates, setCandidates] = useState<Hit[] | null>(null);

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

  // The layer the question reads from.
  useEffect(() => {
    if (!sourceItemId) {
      setSourceState('missing');
      return;
    }
    const controller = new AbortController();
    setSourceState('loading');
    void (async () => {
      try {
        const res = await fetch(`/api/portal/items/${encodeURIComponent(sourceItemId)}`, { signal: controller.signal });
        if (res.status === 403 || res.status === 404) return setSourceState('missing');
        if (!res.ok) return setSourceState('failed');
        const found = sourceLayerOf(await res.json(), sourceLayerKey);
        setLayer(found);
        setSourceState(found ? 'ready' : 'missing');
      } catch (e) {
        if ((e as Error)?.name !== 'AbortError') setSourceState('failed');
      }
    })();
    return () => controller.abort();
  }, [sourceItemId, sourceLayerKey]);

  chooseRef.current = (id: string) => {
    if (readOnlyRef.current || !layer) return;
    setCandidates(null);
    onChange(pickToAnswer(sourceItemId, layer.key, id));
  };
  offerRef.current = (ids: string[]) => {
    if (!layer) return;
    const base = layerBase(sourceItemId, layer.key);
    if (!base || !ids.every(isFeatureId)) return;
    setCandidates(ids.map((id) => ({ id, name: '…', point: null })));
    void (async () => {
      try {
        const res = await fetch(`${base}/features-page?entityIds=${ids.map(encodeURIComponent).join(',')}&limit=${ids.length}`);
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as { features?: Array<{ id?: string; properties?: Record<string, unknown> }> };
        const names = new Map<string, string>();
        for (const f of body.features ?? []) if (f.id) names.set(f.id, featureLabel(f.properties, layer.fields) ?? labels.unnamed);
        setCandidates(ids.filter((id) => names.has(id)).map((id) => ({ id, name: names.get(id)!, point: null })));
      } catch {
        setCandidates(ids.map((id) => ({ id, name: labels.unnamed, point: null })));
      }
    })();
  };

  // The name of the picked feature, read through the layer the SAVED answer points to (the question's source may have been
  // changed since), with this person's access.
  const nameItem = pick?.itemId || sourceItemId;
  const nameKey = pick?.layerKey || layer?.key || '';
  useEffect(() => {
    if (!pickedId || !nameItem || !nameKey) {
      setName(undefined);
      return;
    }
    const base = layerBase(nameItem, nameKey);
    if (pick?.unavailable || !base || !isFeatureId(pickedId)) {
      setName(null);
      return;
    }
    const controller = new AbortController();
    setName(undefined);
    void (async () => {
      try {
        const res = await fetch(`${base}/features-page?entityIds=${encodeURIComponent(pickedId)}&limit=1`, { signal: controller.signal });
        if (!res.ok) return setName(null);
        const body = (await res.json()) as { features?: Array<{ properties?: Record<string, unknown> }> };
        const found = body.features?.[0];
        // The field order of the layer the saved answer points to (the question's own source may have been changed since).
        let order = nameItem === sourceItemId && nameKey === layer?.key ? (layer?.fields ?? []) : [];
        if (found && order.length === 0) {
          try {
            const itemRes = await fetch(`/api/portal/items/${encodeURIComponent(nameItem)}`, { signal: controller.signal });
            if (itemRes.ok) order = sourceLayerOf(await itemRes.json(), nameKey)?.fields ?? [];
          } catch (e) {
            if ((e as Error)?.name === 'AbortError') throw e;
          }
        }
        setName(found ? (featureLabel(found.properties, order) ?? labels.unnamed) : null);
      } catch (e) {
        if ((e as Error)?.name !== 'AbortError') setName(null);
      }
    })();
    return () => controller.abort();
    // The label strings do not change what is looked up.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickedId, nameItem, nameKey, pick?.unavailable]);

  // The list: the first features of the layer, or the ones matching what was typed.
  useEffect(() => {
    if (!layer) return;
    const controller = new AbortController();
    const q = query.trim();
    const timer = setTimeout(
      () => {
        setSearching(true);
        setSearchFailed(false);
        void (async () => {
          try {
            const base = layerBase(sourceItemId, layer.key);
            if (!base) throw new Error('layer');
            const url =
              q.length === 0
                ? `${base}/features-page?limit=${SEARCH_LIMIT}`
                : `${base}/features-search?q=${encodeURIComponent(q)}&limit=${SEARCH_LIMIT}`;
            const res = await fetch(url, { signal: controller.signal });
            if (!res.ok) throw new Error(String(res.status));
            const body = (await res.json()) as {
              features?: Array<{ id?: string; properties?: Record<string, unknown> }>;
              results?: Array<{ id: string; properties?: Record<string, unknown>; point?: [number, number] | null }>;
            };
            const out: Hit[] = [];
            for (const f of body.results ?? []) out.push({ id: f.id, name: featureLabel(f.properties, layer.fields) ?? labels.unnamed, point: f.point ?? null });
            for (const f of body.features ?? []) if (f.id) out.push({ id: f.id, name: featureLabel(f.properties, layer.fields) ?? labels.unnamed, point: null });
            setHits(out);
          } catch (e) {
            if ((e as Error)?.name === 'AbortError') return;
            setHits([]);
            setSearchFailed(true);
          } finally {
            if (!controller.signal.aborted) setSearching(false);
          }
        })();
      },
      q.length === 0 ? 0 : 300,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, layer, sourceItemId]);

  // The map: the source layer's tiles, a tap picks the feature under it.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !layer || layer.geometry === 'none') return;
    let cancelled = false;
    void (async () => {
      try {
        const lib = await import('maplibre-gl');
        const { ensureMapLibreWorker } = await import('@/lib/maplibre-runtime');
        if (cancelled || !containerRef.current) return;
        ensureMapLibreWorker();
        libRef.current = lib;
        const bbox = layer.bbox;
        const m = new lib.Map({
          container: el,
          style: OSM_STYLE,
          center: bbox ? [(bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2] : [0, 15],
          zoom: bbox ? 4 : 1,
          attributionControl: { compact: true },
          cooperativeGestures: true,
        });
        m.addControl(new lib.NavigationControl({ showCompass: false }), 'top-right');
        mapRef.current = m;
        m.on('load', () => {
          if (cancelled) return;
          const base = layerBase(sourceItemId, layer.key);
          if (!base) return;
          m.addSource('source', {
            type: 'vector',
            tiles: [`${window.location.origin}${base}/tile/{z}/{x}/{y}.mvt`],
            minzoom: 0,
            maxzoom: 22,
          });
          const common = { source: 'source', 'source-layer': MVT_SOURCE_LAYER } as const;
          const none: maplibregl.FilterSpecification = ['==', ['get', '_global_id'], ''];
          if (layer.geometry === 'polygon') {
            m.addLayer({ ...common, id: 'src-fill', type: 'fill', paint: { 'fill-color': ACCENT, 'fill-opacity': 0.25 } });
            m.addLayer({ ...common, id: 'src-line', type: 'line', paint: { 'line-color': ACCENT, 'line-width': 1 } });
            m.addLayer({ ...common, id: 'picked-fill', type: 'fill', filter: none, paint: { 'fill-color': PICKED, 'fill-opacity': 0.5 } });
            m.addLayer({ ...common, id: 'picked-line', type: 'line', filter: none, paint: { 'line-color': PICKED, 'line-width': 3 } });
          } else if (layer.geometry === 'line') {
            m.addLayer({ ...common, id: 'src-line', type: 'line', paint: { 'line-color': ACCENT, 'line-width': 2 } });
            m.addLayer({ ...common, id: 'picked-line', type: 'line', filter: none, paint: { 'line-color': PICKED, 'line-width': 5 } });
          } else {
            m.addLayer({ ...common, id: 'src-circle', type: 'circle', paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 4, 3, 14, 7], 'circle-color': ACCENT, 'circle-opacity': 0.8, 'circle-stroke-width': 1, 'circle-stroke-color': '#ffffff' } });
            m.addLayer({ ...common, id: 'picked-circle', type: 'circle', filter: none, paint: { 'circle-radius': 10, 'circle-color': PICKED, 'circle-stroke-width': 2, 'circle-stroke-color': '#ffffff' } });
          }
          if (bbox) m.fitBounds([[bbox[0], bbox[1]], [bbox[2], bbox[3]]], { padding: 24, duration: 0, maxZoom: 14 });
          setMapReady(true);
        });
        m.on('click', (e) => {
          if (readOnlyRef.current) return;
          // A finger covers more than a mouse pointer does.
          const r = window.matchMedia?.('(pointer: coarse)').matches ? 22 : 8;
          const hits = m.queryRenderedFeatures(
            [[e.point.x - r, e.point.y - r], [e.point.x + r, e.point.y + r]],
            { layers: ['src-fill', 'src-line', 'src-circle'].filter((id) => m.getLayer(id)) },
          );
          const ids: string[] = [];
          for (const h of hits) {
            const id = h.properties?._global_id;
            if (typeof id === 'string' && id.length > 0 && !ids.includes(id)) ids.push(id);
          }
          if (ids.length === 1) chooseRef.current(ids[0]!);
          else if (ids.length > 1) offerRef.current(ids.slice(0, 8));
          else setCandidates(null);
        });
        m.on('error', (ev) => {
          if ((ev as { sourceId?: string }).sourceId) return;
          setMapFailed(true);
        });
      } catch {
        if (!cancelled) setMapFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      mapRef.current?.remove();
      mapRef.current = null;
      setMapReady(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layer, sourceItemId]);

  // Show the picked feature on the map.
  useEffect(() => {
    const m = mapRef.current;
    if (!m || !mapReady) return;
    const f: maplibregl.FilterSpecification = ['==', ['get', '_global_id'], pickedId ?? ''];
    for (const id of ['picked-fill', 'picked-line', 'picked-circle']) if (m.getLayer(id)) m.setFilter(id, f);
  }, [pickedId, mapReady]);

  const hasMap = layer !== null && layer.geometry !== 'none' && !mapFailed;
  const notReady = sourceState !== 'ready' || !layer;
  const shown = !pickedId ? labels.none : name === undefined ? '…' : name === null ? labels.unavailable : labels.chosen(name);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm text-ink-1" role="status" data-testid="pick-feature-chosen">{shown}</p>
        {!readOnly && pickedId ? (
          <button
            type="button"
            onClick={() => onChange(null)}
            className="inline-flex h-9 items-center gap-1 rounded-md border border-border bg-surface-1 px-2 text-xs font-medium text-ink-1 hover:bg-surface-2"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            {labels.clear}
          </button>
        ) : null}
      </div>
      {sourceState === 'loading' ? (
        <p className="flex items-center gap-2 text-xs text-muted"><Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" /></p>
      ) : sourceState === 'failed' ? (
        <p className="text-xs text-muted">{labels.sourceFailed}</p>
      ) : notReady ? (
        <p className="text-xs text-muted" role="status">{labels.noSource}</p>
      ) : null}
      {!notReady && candidates && candidates.length > 0 && !readOnly ? (
        <div className="rounded-md border border-border p-2">
          <p className="mb-1 text-xs text-muted">{labels.several}</p>
          <ul className="divide-y divide-border">
            {candidates.map((c) => (
              <li key={c.id}>
                <button type="button" onClick={() => chooseRef.current(c.id)} className="flex min-h-11 w-full items-center px-2 text-left text-sm hover:bg-surface-2">
                  {c.name}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {notReady ? null : hasMap ? (
        <div className="space-y-1">
          <div ref={containerRef} role="region" aria-label={labels.mapLabel} className="h-72 w-full overflow-hidden rounded-md border border-border bg-surface-2" />
          {!online ? <p className="text-xs text-muted">{labels.offline}</p> : null}
          {!readOnly ? <p className="text-2xs text-muted">{labels.hint}</p> : null}
        </div>
      ) : mapFailed ? (
        <p className="text-xs text-muted">{labels.mapFailed}</p>
      ) : null}
      {!readOnly && !notReady ? (
        <div className="space-y-1">
          <label className="relative block">
            <span className="sr-only">{labels.searchLabel}</span>
            <Search className="pointer-events-none absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={labels.searchPlaceholder}
              className="h-11 w-full rounded-md border border-border bg-surface-1 pl-8 pr-2 text-sm text-ink-1"
            />
          </label>
          {searchFailed ? <p className="text-xs text-danger">{labels.searchFailed}</p> : null}
          {hits !== null && hits.length === 0 && !searching && !searchFailed ? <p className="text-xs text-muted">{labels.noResults}</p> : null}
          {hits && hits.length > 0 ? (
            <ul className="divide-y divide-border rounded-md border border-border">
              {hits.map((h) => (
                <li key={h.id}>
                  <button
                    type="button"
                    aria-pressed={h.id === pickedId}
                    onClick={() => {
                      chooseRef.current(h.id);
                      if (h.point) mapRef.current?.easeTo({ center: h.point, zoom: Math.max(mapRef.current.getZoom(), 15) });
                    }}
                    className={`flex min-h-11 w-full items-center px-3 text-left text-sm hover:bg-surface-2 ${h.id === pickedId ? 'bg-surface-2 font-medium' : ''}`}
                  >
                    {h.name}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
