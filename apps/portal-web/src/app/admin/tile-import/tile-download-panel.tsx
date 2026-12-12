// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import 'maplibre-gl/dist/maplibre-gl.css';
import { useCallback, useEffect, useRef, useState } from 'react';
import * as maplibregl from 'maplibre-gl';
import { Loader2, Square, X } from 'lucide-react';

import { formatBytes } from '@/lib/format-bytes';
import { useT } from '@/lib/i18n/locale-context';
import { ensureMapLibreWorker } from '@/lib/maplibre-runtime';
import { RegionMap } from '../geocoding/region-map';

export type Bbox = [number, number, number, number];

export interface TileDownloadJob {
  id: string;
  fileName: string;
  bbox: Bbox;
  maxZoom: number;
  state: 'downloading' | 'done' | 'failed' | 'cancelled';
  percent: number;
  sizeBytes: number;
  importWhenDone: boolean;
  note: string | null;
  error: string | null;
}

export interface TileDownloadOverview {
  enabled: boolean;
  reason: 'not-configured' | 'read-only' | null;
  freeBytes: number | null;
  totalBytes: number | null;
  maxBytes: number;
  maxZoom: { default: number; limit: number };
  sourceHost: string;
  attribution: string;
  jobs: TileDownloadJob[];
}

interface Estimate {
  tiles: number;
  bytes: number;
  requiredFreeBytes: number;
  freeBytes: number | null;
  ok: boolean;
  reason: string | null;
}

const API = '/api/portal/admin/tile-download';

const inputClass =
  'h-9 w-full rounded-md border border-border bg-surface-1 px-2 text-sm focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30';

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

async function readJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { message?: string | string[] };
      if (body.message) msg = Array.isArray(body.message) ? body.message.join(' ') : body.message;
    } catch {
      /* keep the status */
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

function polygon(b: Bbox | null): GeoJSON.FeatureCollection {
  if (!b) return { type: 'FeatureCollection', features: [] };
  const [w, s, e, n] = b;
  return {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: {},
        geometry: {
          type: 'Polygon',
          coordinates: [
            [
              [w, s],
              [e, s],
              [e, n],
              [w, n],
              [w, s],
            ],
          ],
        },
      },
    ],
  };
}

function normalize(a: maplibregl.LngLat, b: maplibregl.LngLat): Bbox {
  const clampLat = (v: number) => Math.max(-85, Math.min(85, v));
  const clampLng = (v: number) => Math.max(-180, Math.min(180, v));
  return [
    Number(clampLng(Math.min(a.lng, b.lng)).toFixed(4)),
    Number(clampLat(Math.min(a.lat, b.lat)).toFixed(4)),
    Number(clampLng(Math.max(a.lng, b.lng)).toFixed(4)),
    Number(clampLat(Math.max(a.lat, b.lat)).toFixed(4)),
  ];
}

/** A map where an area is drawn by dragging a rectangle. */
function AreaMap({
  bbox,
  drawing,
  fitSignal,
  onBbox,
  onDone,
}: {
  bbox: Bbox | null;
  drawing: boolean;
  fitSignal: number;
  onBbox: (b: Bbox) => void;
  onDone: () => void;
}) {
  const t = useT();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const [ready, setReady] = useState(false);
  // Latest props for the map's own event handlers, which are made once.
  const live = useRef({ drawing, onBbox, onDone });
  live.current = { drawing, onBbox, onDone };

  useEffect(() => {
    if (!containerRef.current) return;
    ensureMapLibreWorker();
    const map = new maplibregl.Map({
      container: containerRef.current,
      style: OSM_STYLE,
      center: [-98, 39],
      zoom: 3,
      attributionControl: { compact: true },
    });
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
    mapRef.current = map;
    map.on('load', () => {
      map.addSource('area', { type: 'geojson', data: polygon(null) });
      map.addLayer({ id: 'area-fill', type: 'fill', source: 'area', paint: { 'fill-color': '#0ea5e9', 'fill-opacity': 0.2 } });
      map.addLayer({ id: 'area-line', type: 'line', source: 'area', paint: { 'line-color': '#0369a1', 'line-width': 2 } });
      setReady(true);
    });
    let start: maplibregl.LngLat | null = null;
    const down = (e: maplibregl.MapMouseEvent | maplibregl.MapTouchEvent) => {
      if (!live.current.drawing) return;
      start = e.lngLat;
    };
    const move = (e: maplibregl.MapMouseEvent | maplibregl.MapTouchEvent) => {
      if (!start) return;
      (map.getSource('area') as maplibregl.GeoJSONSource | undefined)?.setData(polygon(normalize(start, e.lngLat)));
    };
    const up = (e: maplibregl.MapMouseEvent | maplibregl.MapTouchEvent) => {
      if (!start) return;
      const b = normalize(start, e.lngLat);
      start = null;
      // A click with no drag is not an area.
      if (b[2] - b[0] > 0.0005 && b[3] - b[1] > 0.0005) live.current.onBbox(b);
      live.current.onDone();
    };
    map.on('mousedown', down);
    map.on('mousemove', move);
    map.on('mouseup', up);
    map.on('touchstart', down);
    map.on('touchmove', move);
    map.on('touchend', up);
    return () => {
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Drawing takes over dragging the map.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (drawing) {
      map.dragPan.disable();
      map.getCanvas().style.cursor = 'crosshair';
    } else {
      map.dragPan.enable();
      map.getCanvas().style.cursor = '';
    }
  }, [drawing, ready]);

  const key = bbox ? bbox.join(',') : '';
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    (map.getSource('area') as maplibregl.GeoJSONSource | undefined)?.setData(polygon(bbox));
     
  }, [ready, key]);

  // Zoom to the area when it was set from outside the map (a typed value or a region).
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map || !bbox || fitSignal === 0) return;
    map.fitBounds(
      [
        [bbox[0], bbox[1]],
        [bbox[2], bbox[3]],
      ],
      { padding: 30, duration: 400 },
    );
     
  }, [ready, fitSignal]);

  return (
    <div
      ref={containerRef}
      className="h-80 w-full overflow-hidden rounded-md border border-border"
      role="application"
      aria-label={t('adminTileDownload.mapLabel')}
    />
  );
}

/**
 * Admin > Import a big tile file > Get street map data: pick an area, see
 * the size, and have the server fetch just that area into the import
 * folder (plan/tile-download-design.md).
 */
export function TileDownloadPanel({
  initial,
  onSettled,
}: {
  initial: TileDownloadOverview;
  /** Called when a download ends, so the page can list the new file and any import it started. */
  onSettled: () => void;
}) {
  const t = useT();
  const [view, setView] = useState(initial);
  const [bbox, setBbox] = useState<Bbox | null>(null);
  const [text, setText] = useState<[string, string, string, string]>(['', '', '', '']);
  const [drawing, setDrawing] = useState(false);
  const [tab, setTab] = useState<'draw' | 'region'>('draw');
  const [fitSignal, setFitSignal] = useState(0);
  const [maxZoom, setMaxZoom] = useState(initial.maxZoom.default);
  const [name, setName] = useState('');
  const [importWhenDone, setImportWhenDone] = useState(true);
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  const [estimating, setEstimating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(initial.jobs.some((j) => j.state === 'downloading'));

  const running = view.jobs.some((j) => j.state === 'downloading');
  const wasRunning = useRef(running);

  const reload = useCallback(async () => {
    try {
      setView(await readJson<TileDownloadOverview>(await fetch(API)));
    } catch {
      /* keep what is shown */
    }
  }, []);

  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void reload(), 2000);
    return () => clearInterval(timer);
  }, [running, reload]);

  // A download just ended: let the page pick up the file and any import.
  useEffect(() => {
    if (wasRunning.current && !running) onSettled();
    wasRunning.current = running;
  }, [running, onSettled]);

  function setArea(b: Bbox | null, fit: boolean) {
    setBbox(b);
    setEstimate(null);
    setError(null);
    setText(b ? (b.map((n) => String(Number(n.toFixed(4)))) as [string, string, string, string]) : ['', '', '', '']);
    if (fit) setFitSignal((n) => n + 1);
  }

  function typed(i: number, value: string) {
    const next = [...text] as [string, string, string, string];
    next[i] = value;
    setText(next);
    setEstimate(null);
    const nums = next.map((v) => Number(v));
    if (next.every((v) => v.trim() !== '') && nums.every((n) => Number.isFinite(n))) {
      setBbox(nums as Bbox);
      setFitSignal((n) => n + 1);
    } else {
      setBbox(null);
    }
  }

  async function check() {
    if (!bbox) return;
    setEstimating(true);
    setError(null);
    try {
      setEstimate(
        await readJson<Estimate>(
          await fetch(`${API}/estimate`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ bbox, maxZoom, importWhenDone }),
          }),
        ),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setEstimating(false);
    }
  }

  async function start() {
    if (!bbox) return;
    setBusy(true);
    setError(null);
    try {
      await readJson(
        await fetch(API, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ bbox, maxZoom, importWhenDone, ...(name.trim() ? { name: name.trim(), title: name.trim() } : {}) }),
        }),
      );
      setEstimate(null);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function cancel(id: string) {
    try {
      await readJson(await fetch(`${API}/${id}/cancel`, { method: 'POST' }));
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const free = view.freeBytes !== null ? formatBytes(view.freeBytes) : null;

  return (
    <section className="rounded-lg border border-border">
      <button
        type="button"
        className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span>
          <span className="block text-sm font-semibold">{t('adminTileDownload.title')}</span>
          <span className="block text-xs text-muted">{t('adminTileDownload.intro')}</span>
        </span>
        <span className="text-xs text-accent">{open ? t('adminTileDownload.hide') : t('adminTileDownload.show')}</span>
      </button>
      {open ? (
        <div className="space-y-4 border-t border-border px-4 py-4">
          {!view.enabled ? (
            <div className="rounded-md border border-border bg-surface-1 px-3 py-3 text-sm">
              <p className="font-medium">
                {view.reason === 'read-only' ? t('adminTileDownload.readOnly') : t('adminTileDownload.off')}
              </p>
              <p className="mt-1 text-muted">
                {view.reason === 'read-only' ? t('adminTileDownload.readOnlyHelp') : t('adminTileDownload.offHelp')}
              </p>
            </div>
          ) : (
            <>
              <div role="tablist" className="flex gap-4 border-b border-border text-sm">
                {(['draw', 'region'] as const).map((id) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={tab === id}
                    onClick={() => setTab(id)}
                    className={`-mb-px border-b-2 px-1 pb-2 ${tab === id ? 'border-accent font-medium' : 'border-transparent text-muted'}`}
                  >
                    {id === 'draw' ? t('adminTileDownload.tabDraw') : t('adminTileDownload.tabRegion')}
                  </button>
                ))}
              </div>

              <div className={tab === 'draw' ? '' : 'hidden'}>
                <div className="mb-2 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setDrawing((v) => !v)}
                    className={`inline-flex h-8 items-center gap-1 rounded-md border px-2 text-xs ${drawing ? 'border-accent bg-accent/10' : 'border-border bg-surface-1'}`}
                  >
                    <Square className="h-3.5 w-3.5" />
                    {drawing ? t('adminTileDownload.drawing') : t('adminTileDownload.draw')}
                  </button>
                  {bbox ? (
                    <button
                      type="button"
                      onClick={() => setArea(null, false)}
                      className="inline-flex h-8 items-center gap-1 rounded-md border border-border bg-surface-1 px-2 text-xs"
                    >
                      <X className="h-3.5 w-3.5" />
                      {t('adminTileDownload.clear')}
                    </button>
                  ) : null}
                  <span className="text-xs text-muted">{t('adminTileDownload.drawHelp')}</span>
                </div>
                <AreaMap
                  bbox={bbox}
                  drawing={drawing}
                  fitSignal={fitSignal}
                  onBbox={(b) => setArea(b, false)}
                  onDone={() => setDrawing(false)}
                />
                <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {(['west', 'south', 'east', 'north'] as const).map((side, i) => (
                    <label key={side} className="block text-xs text-muted">
                      {t(`adminTileDownload.${side}`)}
                      <input
                        className={`${inputClass} mt-1`}
                        inputMode="decimal"
                        value={text[i]}
                        onChange={(e) => typed(i, e.target.value)}
                      />
                    </label>
                  ))}
                </div>
              </div>

              <div className={tab === 'region' ? '' : 'hidden'}>
                <RegionMap
                  pickedIds={[]}
                  useLabel={t('adminTileDownload.useRegion')}
                  onUse={(r) => {
                    setArea(r.bbox, true);
                    setName((n) => n || r.name);
                    setTab('draw');
                  }}
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <label className="block text-sm">
                  <span className="mb-1 block text-xs text-muted">{t('adminTileDownload.detail')}</span>
                  <select
                    className={inputClass}
                    value={maxZoom}
                    onChange={(e) => {
                      setMaxZoom(Number(e.target.value));
                      setEstimate(null);
                    }}
                  >
                    {[10, 12, 13, 14, 15]
                      .filter((z) => z <= view.maxZoom.limit)
                      .map((z) => (
                        <option key={z} value={z}>
                          {t(`adminTileDownload.zoom${z}`)}
                        </option>
                      ))}
                  </select>
                </label>
                <label className="block text-sm sm:col-span-2">
                  <span className="mb-1 block text-xs text-muted">{t('adminTileDownload.nameLabel')}</span>
                  <input
                    className={inputClass}
                    value={name}
                    maxLength={120}
                    placeholder={t('adminTileDownload.namePlaceholder')}
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
              </div>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={importWhenDone}
                  onChange={(e) => {
                    setImportWhenDone(e.target.checked);
                    setEstimate(null);
                  }}
                />
                {t('adminTileDownload.importWhenDone')}
              </label>

              {estimate ? (
                <div
                  className={`rounded-md border px-3 py-2 text-sm ${estimate.ok ? 'border-border bg-surface-2' : 'border-danger/30 bg-danger/5 text-danger'}`}
                >
                  <p>
                    {t('adminTileDownload.estimate', { size: formatBytes(estimate.bytes), tiles: estimate.tiles.toLocaleString() })}
                    {free ? ` ${t('adminTileDownload.free', { free })}` : ''}
                  </p>
                  {estimate.reason ? <p className="mt-1">{estimate.reason}</p> : null}
                </div>
              ) : null}
              {error ? <p className="text-sm text-danger">{error}</p> : null}
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={!bbox || estimating || busy || running}
                  onClick={() => void check()}
                  className="inline-flex h-9 items-center gap-2 rounded-md border border-border bg-surface-1 px-3 text-sm disabled:opacity-50"
                >
                  {estimating ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                  {estimating ? t('adminTileDownload.checking') : t('adminTileDownload.check')}
                </button>
                <button
                  type="button"
                  disabled={!bbox || !estimate?.ok || busy || running}
                  onClick={() => void start()}
                  className="inline-flex h-9 items-center gap-2 rounded-md bg-accent px-3 text-sm font-medium text-accent-fg disabled:opacity-50"
                >
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                  {busy ? t('adminTileDownload.starting') : t('adminTileDownload.start')}
                </button>
              </div>
              <p className="text-xs text-muted">
                {t('adminTileDownload.source', { host: view.sourceHost })} {view.attribution}.
              </p>
            </>
          )}

          {view.jobs.length > 0 ? (
            <ul className="space-y-3">
              {view.jobs.map((j) => (
                <li key={j.id} className="rounded-lg border border-border px-4 py-3 text-sm">
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-mono text-xs">{j.fileName}</span>
                    <span className={j.state === 'failed' ? 'text-danger' : 'text-muted'}>
                      {t(`adminTileDownload.state_${j.state}`)}
                    </span>
                  </div>
                  {j.state === 'downloading' ? (
                    <div className="mt-2">
                      <div className="h-2 overflow-hidden rounded-full bg-surface-2">
                        <div className="h-full bg-accent" style={{ width: `${j.percent}%` }} />
                      </div>
                      <div className="mt-1 flex items-center justify-between text-xs text-muted">
                        <span>{t('adminTileDownload.progress', { percent: String(j.percent), size: formatBytes(j.sizeBytes) })}</span>
                        <button type="button" className="text-accent hover:underline" onClick={() => void cancel(j.id)}>
                          {t('adminTileDownload.cancel')}
                        </button>
                      </div>
                    </div>
                  ) : null}
                  {j.state === 'failed' && j.error ? <p className="mt-1 text-xs text-danger">{j.error}</p> : null}
                  {j.state === 'done' ? (
                    <p className="mt-1 text-xs text-muted">
                      {j.note === 'importing'
                        ? t('adminTileDownload.doneImporting')
                        : (j.note ?? t('adminTileDownload.doneInFolder'))}
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
