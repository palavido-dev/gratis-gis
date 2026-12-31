// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

/**
 * Draws one map book page at a time, for the worker that drives Chromium.
 *
 * The map is built once. The worker then calls
 * `window.__mapBook.showPage(i, credential)` for each page; the camera
 * moves to that page's centre at the zoom its own latitude needs, the
 * north axis correction is applied to the map layer (design section 6a),
 * the page's data layers are read for just that frame, and the promise
 * resolves when the map is idle. The worker prints the sheet to PDF after
 * each page. Furniture beyond the title strip and the footer line (cover,
 * overview, adjacent page labels, back index) is a later slice.
 */
import { useEffect, useRef, useState } from 'react';
import * as maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import {
  buildBackIndex,
  mapFrameInches,
  paginateIndex,
  scaleBar,
  scaleChoices,
  MAP_BOOK_MAX_INDEX_ENTRIES,
  type BackIndex,
  type IndexGeometry,
  type IndexLayerInput,
  type IndexSheet,
  type PageFrame,
  pageCamera,
  PX_PER_INCH,
  resolvePaperInches,
  effectiveLayerScale,
  layerHiddenAtZoom,
  type BasemapData,
  type LonLat,
  type MapData,
  type MapLayer,
  type PrintOrientation,
  type PrintPaperSize,
} from '@gratis-gis/shared-types';

import { transformBookRequest, transformStyleForPage } from '@/lib/map-request-transform';
import { basemapDataToStyle, ensureRasterProtocols } from '@/lib/custom-basemap';
import { syncDrawings } from '@/lib/drawings-overlay';
import { t } from '@/lib/i18n';
import { layerLegend } from '../../items/[id]/field/layer-legend';
import { bookLocale, pageScaleLabel, scaleBarLabel } from '@/lib/map-book-text';
import { ensureMapLibreWorker } from '@/lib/maplibre-runtime';
import {
  addGeoJsonSourceFromData,
  fetchLayerGeoJson,
  layerRequest,
} from '../../print-preview/[templateId]/map-snapshot';
import { addLabelLayer, addPaintForLayer, resolveLayerStyle } from '../../print-preview/[templateId]/snapshot-paint';

export interface MapBookPageSpec {
  page: number;
  id: string;
  label?: string;
  center: LonLat;
  bearing: number;
  scaleDen: number;
  ring: LonLat[];
  neighbours?: Partial<Record<'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'nw', number>>;
}

export interface SheetResult {
  failed: string[];
  /** Visible layers this page left out because its scale is outside their zoom range. */
  outOfRange?: string[];
  incomplete: boolean;
  noBasemap: boolean;
}

export interface MapBookBundle {
  jobId: string;
  title: string;
  userDisplayName: string;
  scaleLabel: string;
  scaleDen: number;
  system: 'imperial' | 'metric';
  paper: { size: PrintPaperSize; orientation: PrintOrientation };
  pages: MapBookPageSpec[];
  cover: { subtitle?: string; author?: string; date?: string };
  adjacentLabels: boolean;
  /** The language of the words the PDF prints. */
  locale?: string;
  index: null | {
    layout: 'merged' | 'per-layer' | 'auto';
    layers: Array<{ itemId: string; layerKey: string; field: string; name: string }>;
  };
  map: { id: string; title: string; data: MapData };
  basemap: BasemapData | null;
  /** The addresses the portal is served at; a style may name any of them. */
  publicOrigins?: string[];
}

export interface MapBookHandle {
  /** True once the map and its style have loaded. */
  ready: boolean;
  /** The title page. */
  showCover: () => Promise<SheetResult>;
  /** Read the index layers and lay the back index out. Resolves with how many index pages it makes. */
  prepareIndex: (
    credential: string,
    asOf?: Record<string, string>,
  ) => Promise<{
    sheets: number;
    listed: number;
    outside: number;
    asOf: Record<string, string>;
  }>;
  /** Show index page `i` (0-based), after prepareIndex. */
  showIndex: (i: number) => Promise<SheetResult>;
  /** The whole area with the page outlines and numbers. */
  showOverview: (credential: string) => Promise<SheetResult>;
  /**
   * Show map page `index` (0-based among the map pages). Resolves with the layers that failed
   * to load, whether the map was still loading tiles when it stopped waiting, and whether
   * the book has no basemap.
   */
  showPage: (index: number, credential: string) => Promise<SheetResult>;
}

declare global {
  interface Window {
    __mapBook?: MapBookHandle;
  }
}

const IDLE_CEILING_MS = 20_000;
/** Height of one line of the back index, CSS pixels. */
const INDEX_LINE_PX = 18;

export function MapBookRenderer({ bundle, portalOrigin }: { bundle: MapBookBundle; portalOrigin?: string }) {
  const mapEl = useRef<HTMLDivElement | null>(null);
  type Sheet =
    | { kind: 'cover' }
    | { kind: 'overview'; marks: Array<{ x: number; y: number; n: number }> }
    | { kind: 'map'; spec: MapBookPageSpec }
    | { kind: 'index'; sheet: IndexSheet; n: number; of: number };
  const [sheet, setSheet] = useState<Sheet>({ kind: 'cover' });
  /** The layers the current map page drew, with the kinds of shape each holds. */
  const [drawn, setDrawn] = useState<DrawnLayer[]>([]);

  const paperIn = resolvePaperInches({ ...bundle.paper, marginIn: 0 });
  const frameIn = mapFrameInches(bundle.paper);
  const frame = { w: frameIn.w * PX_PER_INCH, h: frameIn.h * PX_PER_INCH };
  const margin = 0.25 * PX_PER_INCH;
  const header = 0.6 * PX_PER_INCH;
  const footer = 0.35 * PX_PER_INCH;

  useEffect(() => {
    const el = mapEl.current;
    if (!el) return;
    let disposed = false;
    const first = bundle.pages[0];
    const style = bundle.basemap ? basemapDataToStyle(bundle.basemap) : null;
    const styleArg: maplibregl.StyleSpecification | string = style
      ? style.kind === 'url'
        ? style.url
        : (style.style as maplibregl.StyleSpecification)
      : // No basemap: draw the data on white. The public OpenStreetMap tile server
        // is never used for a book (its policy forbids bulk use); the worker records this.
        ({
          version: 8,
          sources: {},
          layers: [
            { id: 'background', type: 'background', paint: { 'background-color': '#ffffff' } },
          ],
        } as maplibregl.StyleSpecification);

    ensureRasterProtocols();
    ensureMapLibreWorker();
    const map = new maplibregl.Map({
      container: el,
      style: styleArg,
      center: first?.center ?? bundle.map.data.center,
      zoom: 10,
      interactive: false,
      attributionControl: false,
      fadeDuration: 0,
      transformStyle: transformStyleForPage,
      transformRequest: (url) => transformBookRequest(url, window.location.origin, [portalOrigin, ...(bundle.publicOrigins ?? [])]),
      canvasContextAttributes: { preserveDrawingBuffer: true },
    });
    let sequence = 0;
    const none: SheetResult = { failed: [], incomplete: false, noBasemap: false };
    const handle: MapBookHandle = {
      ready: false,
      showCover: async () => none,
      prepareIndex: async () => ({ sheets: 0, listed: 0, outside: 0, asOf: {} }),
      showIndex: async () => none,
      showOverview: async () => none,
      showPage: async () => none,
    };
    window.__mapBook = handle;
    map.on('load', () => {
      if (disposed) return;
      handle.ready = true;
    });

    const clearData = () => {
      for (const l of map.getStyle().layers ?? []) {
        if (l.id.startsWith('pg:')) map.removeLayer(l.id);
      }
      for (const id of Object.keys(map.getStyle().sources ?? {})) {
        if (id.startsWith('pg:')) map.removeSource(id);
      }
    };
    const paint = async () => {
      await settled(map);
      // Two frames so the canvas holds what the idle event reported.
      await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
    };
    // The print engine writes a WebGL canvas into the PDF without compression (several
    // megabytes a page). A JPEG of the same frame, shown over it, is carried into the PDF as
    // it is, which keeps a long book to a size that can be downloaded and joined.
    let snapshot: { img: HTMLImageElement; url: string } | null = null;
    const dropSnapshot = () => {
      if (!snapshot) return;
      snapshot.img.remove();
      map.getCanvas().style.visibility = '';
      URL.revokeObjectURL(snapshot.url);
      snapshot = null;
    };
    const freeze = async () => {
      dropSnapshot();
      const blob = await new Promise<Blob | null>((r) =>
        map.getCanvas().toBlob(r, 'image/jpeg', 0.9),
      );
      // On any failure the live canvas simply prints as it did before.
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.src = url;
      try {
        await img.decode();
      } catch {
        URL.revokeObjectURL(url);
        return;
      }
      img.style.cssText =
        'position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:5';
      el.appendChild(img);
      // The live canvas must not print under the picture, or the PDF carries both.
      map.getCanvas().style.visibility = 'hidden';
      snapshot = { img, url };
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
    };

    handle.showCover = async () => {
      sequence += 1;
      dropSnapshot();
      setSheet({ kind: 'cover' });
      await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
      return none;
    };

    let indexSheets: IndexSheet[] = [];
    handle.prepareIndex = async (credential, pinned = {}) => {
      if (!bundle.index) return { sheets: 0, listed: 0, outside: 0, asOf: {} };
      const inputs: IndexLayerInput[] = [];
      const snapshots: Record<string, string> = {};
      // Only features inside the book's pages can be listed, so only those are read.
      const ring = bundle.pages.flatMap((p) => p.ring);
      const bbox = [
        Math.min(...ring.map((p) => p[0])),
        Math.min(...ring.map((p) => p[1])),
        Math.max(...ring.map((p) => p[0])),
        Math.max(...ring.map((p) => p[1])),
      ].join(',');
      // A fresh credential for every request: a large index outlasts one.
      const freshCredential = async (): Promise<string> => {
        const ask = (window as unknown as { __mapBookCredential?: () => Promise<string> })
          .__mapBookCredential;
        return ask ? await ask() : credential;
      };
      for (const layer of bundle.index.layers) {
        const entries: IndexLayerInput['entries'] = [];
        let cursor: string | null = null;
        const snapKey = `${layer.itemId}:${layer.layerKey}`;
        let asOf: string | null = pinned[snapKey] ?? null;
        let read = 0;
        do {
          const q = new URLSearchParams({ limit: '1000', bbox });
          if (cursor) q.set('cursor', cursor);
          if (asOf) q.set('at', asOf);
          const res = await fetch(
            `/api/portal/items/${encodeURIComponent(layer.itemId)}/layers/${encodeURIComponent(layer.layerKey)}/geojson?${q.toString()}`,
            { headers: { 'x-print-read': await freshCredential() } },
          );
          if (!res.ok)
            throw new Error(`Could not read the index layer "${layer.name}" (${res.status}).`);
          const body = (await res.json()) as {
            features: Array<{
              geometry: IndexGeometry | null;
              properties: Record<string, unknown> | null;
            }>;
            nextCursor?: string | null;
            asOf?: string;
          };
          for (const f of body.features) {
            if (!f.geometry) continue;
            const v = f.properties?.[layer.field];
            entries.push({
              label: v === null || v === undefined ? '' : String(v),
              geometry: f.geometry,
            });
          }
          read += body.features.length;
          if (read > MAP_BOOK_MAX_INDEX_ENTRIES * 10) {
            throw new Error(
              `The index layer "${layer.name}" has too many features in the book area to read. Pick a layer with fewer features, or a smaller area.`,
            );
          }
          cursor = body.nextCursor ?? null;
          asOf = body.asOf ?? asOf;
        } while (cursor);
        if (asOf) snapshots[snapKey] = asOf;
        inputs.push({ layerKey: layer.layerKey, layerName: layer.name, entries });
      }
      // IndexTooLargeError carries a sentence to show as it is.
      const built: BackIndex = buildBackIndex(inputs, bundle.pages as unknown as PageFrame[], {
        layout: bundle.index.layout,
      });
      const layout =
        bundle.index.layout === 'auto'
          ? inputs.length <= 2
            ? 'merged'
            : 'per-layer'
          : bundle.index.layout;
      indexSheets = paginateIndex(built, {
        columns: frame.w >= 8 * PX_PER_INCH ? 3 : 2,
        linesPerColumn: Math.floor((frame.h - 16) / INDEX_LINE_PX),
        // About a third of a column is for the pages, at roughly 6 px a character.
        continuedText: (name) => t('mapBook.continuedEntry', { name }, bookLocale(bundle.locale)),
        pageTextChars: Math.max(
          8,
          Math.floor((frame.w / (frame.w >= 8 * PX_PER_INCH ? 3 : 2)) * 0.33 / 6),
        ),
        showLayerName: layout === 'merged' && inputs.length > 1,
      });
      return {
        sheets: indexSheets.length,
        listed: built.listed,
        outside: built.outside,
        asOf: snapshots,
      };
    };

    handle.showIndex = async (i) => {
      const sh = indexSheets[i];
      if (!sh) throw new Error(`No index page ${i}`);
      sequence += 1;
      dropSnapshot();
      setSheet({ kind: 'index', sheet: sh, n: i + 1, of: indexSheets.length });
      await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
      return none;
    };

    handle.showOverview = async (credential) => {
      const mine = ++sequence;
      const superseded = () => mine !== sequence;
      dropSnapshot();
      const pts = bundle.pages.flatMap((p) => p.ring);
      if (pts.length === 0) throw new Error('No pages to show');
      const lons = pts.map((p) => p[0]);
      const lats = pts.map((p) => p[1]);
      // The overview is not to scale: the frame as it is, fitted to the whole area.
      el.style.width = `${frame.w}px`;
      el.style.height = `${frame.h}px`;
      el.style.left = '0px';
      el.style.top = '0px';
      el.style.transform = 'none';
      map.resize();
      map.fitBounds(
        [
          [Math.min(...lons), Math.min(...lats)],
          [Math.max(...lons), Math.max(...lats)],
        ],
        { padding: 40, animate: false, bearing: 0, pitch: 0 },
      );
      clearData();
      // The overview shows how the pages fit on the basemap. It does not read the map's
      // data: a county-wide layer would hit the transfer limit, and the map pages report
      // their own layers.
      void credential;
      if (superseded()) throw new Error('superseded');
      map.addSource('pg:book-pages', {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: bundle.pages.map((p) => ({
            type: 'Feature',
            properties: {},
            geometry: { type: 'Polygon', coordinates: [[...p.ring, p.ring[0]!]] },
          })),
        },
      });
      map.addLayer({
        id: 'pg:book-pages-line',
        type: 'line',
        source: 'pg:book-pages',
        paint: { 'line-color': '#b91c1c', 'line-width': 1 },
      });
      // Past about 60 pages the numbers collide, so only the outlines are drawn.
      const marks =
        bundle.pages.length > 60
          ? []
          : bundle.pages.map((p) => {
              const c = map.project(p.center);
              return { x: c.x, y: c.y, n: p.page };
            });
      setSheet({ kind: 'overview', marks });
      await paint();
      return { failed: [], incomplete: !map.areTilesLoaded(), noBasemap: bundle.basemap === null };
    };

    handle.showPage = async (index, credential) => {
      const spec = bundle.pages[index];
      if (!spec) throw new Error(`No page ${index}`);
      // A newer call supersedes this one: it stops before it touches the style again.
      const mine = ++sequence;
      const superseded = () => mine !== sequence;
      const cam = pageCamera(spec, frameIn);
      setSheet({ kind: 'map', spec });
      setDrawn([]);
      // Size and tilt the map layer for this page, then let MapLibre notice.
      const m = cam.matrix;
      el.style.width = `${cam.canvas.w}px`;
      el.style.height = `${cam.canvas.h}px`;
      el.style.left = `${(cam.frame.w - cam.canvas.w) / 2}px`;
      el.style.top = `${(cam.frame.h - cam.canvas.h) / 2}px`;
      el.style.transformOrigin = '50% 50%';
      el.style.transform = `matrix(${m.a}, ${m.b}, ${m.c}, ${m.d}, 0, 0)`;
      map.resize();
      map.jumpTo({ center: cam.center, zoom: cam.zoom, bearing: cam.bearing, pitch: 0 });
      // Drop the previous page's data, then read this frame's.
      clearData();
      const { failed, outOfRange, drawn: drawnLayers } = await loadPageLayers(map, bundle.map.data, credential, superseded);
      if (superseded()) throw new Error('superseded');
      setDrawn(drawnLayers);
      syncDrawings(map, bundle.map.data.drawings ?? []);
      await paint();
      const incomplete = !map.areTilesLoaded();
      await freeze();
      return { failed, outOfRange, incomplete, noBasemap: bundle.basemap === null };
    };
    return () => {
      dropSnapshot();
      disposed = true;
      delete window.__mapBook;
      map.remove();
    };
    // The bundle is fixed for the life of the page.
  }, []);

  const loc = bookLocale(bundle.locale);
  const sheetW = paperIn.w * PX_PER_INCH;
  const sheetH = paperIn.h * PX_PER_INCH;
  return (
    <>
      <style>{`
        @page { size: ${paperIn.w}in ${paperIn.h}in; margin: 0; }
        html, body { margin: 0; padding: 0; background: white; }
        body { width: ${sheetW}px; height: ${sheetH}px; overflow: hidden; }
      `}</style>
      <div
        style={{
          position: 'relative',
          width: sheetW,
          height: sheetH,
          background: '#fff',
          fontFamily: 'system-ui, sans-serif',
          color: '#111',
        }}
      >
        {sheet.kind === 'cover' ? <Cover bundle={bundle} /> : null}
        <div style={{ visibility: sheet.kind === 'cover' ? 'hidden' : 'visible' }}>
          <div
            style={{
              position: 'absolute',
              left: margin,
              top: margin,
              width: frame.w,
              height: header,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              fontSize: 18,
              fontWeight: 600,
            }}
          >
            <span>{bundle.title}</span>
            <span style={{ fontSize: 14, fontWeight: 400 }}>
              {sheet.kind === 'map'
                ? (sheet.spec.label ?? '')
                : sheet.kind === 'overview'
                  ? t('mapBook.pdf.overview', undefined, loc)
                  : ''}
            </span>
          </div>
          <div
            style={{
              position: 'absolute',
              left: margin,
              top: margin + header,
              width: frame.w,
              height: frame.h,
              overflow: 'hidden',
              border: '1px solid #111',
              boxSizing: 'content-box',
            }}
          >
            <div
              ref={mapEl}
              style={{
                position: 'absolute',
                visibility: sheet.kind === 'index' ? 'hidden' : 'visible',
              }}
            />
            {sheet.kind === 'index' ? <IndexColumns sheet={sheet.sheet} /> : null}
            {sheet.kind === 'overview'
              ? sheet.marks.map((m) => (
                  <span
                    key={m.n}
                    style={{
                      position: 'absolute',
                      left: m.x,
                      top: m.y,
                      transform: 'translate(-50%, -50%)',
                      fontSize: 13,
                      fontWeight: 700,
                      color: '#b91c1c',
                      textShadow: '0 0 3px #fff, 0 0 3px #fff, 0 0 3px #fff',
                    }}
                  >
                    {m.n}
                  </span>
                ))
              : null}
            {sheet.kind === 'map' ? (
              <MapFurniture bundle={bundle} spec={sheet.spec} frame={frame} drawn={drawn} />
            ) : null}
          </div>
          <div
            style={{
              position: 'absolute',
              left: margin,
              top: margin + header + frame.h + 2,
              width: frame.w,
              height: footer,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              fontSize: 12,
            }}
          >
            <span>
              {sheet.kind === 'overview'
                ? t('mapBook.pdf.overviewNote', undefined, loc)
                : sheet.kind === 'index'
                  ? t('mapBook.pdf.indexNote', undefined, loc)
                  : sheet.kind === 'map'
                    ? t(
                        'mapBook.pdf.printAt100',
                        { scale: pageScaleText(bundle, sheet.spec.scaleDen) },
                        loc,
                      )
                    : t(
                        'mapBook.pdf.printAt100',
                        { scale: pageScaleText(bundle, bundle.scaleDen) },
                        loc,
                      )}
            </span>
            <span>
              {sheet.kind === 'map'
                ? t('mapBook.pdf.pageOf', { page: sheet.spec.page, total: bundle.pages.length }, loc)
                : sheet.kind === 'index'
                  ? t('mapBook.pdf.indexPageOf', { n: sheet.n, total: sheet.of }, loc)
                  : ''}
            </span>
          </div>
        </div>
      </div>
    </>
  );
}

/** Read each visible layer for the page's frame and draw it, the way the print does. Returns the titles that failed. */
async function loadPageLayers(
  map: maplibregl.Map,
  mapData: MapData,
  credential: string,
  superseded: () => boolean,
): Promise<{ failed: string[]; outOfRange: string[]; drawn: DrawnLayer[] }> {
  const b = map.getBounds();
  const bbox: [number, number, number, number] = [
    b.getWest(),
    b.getSouth(),
    b.getEast(),
    b.getNorth(),
  ];
  const zoom = map.getZoom();
  const all = mapData.layers ?? [];
  const failures: string[] = [];
  const outOfRange: string[] = [];
  const loads: Array<Promise<{ layer: MapLayer; data: GeoJSON.FeatureCollection } | null>> = [];
  for (const layer of all) {
    if (!layer.visible || layer.source.kind === 'group') continue;
    // A layer the map hides at this scale stays off the page, and the book says so.
    if (layerHiddenAtZoom(layer, all, zoom)) {
      outOfRange.push(layer.title);
      continue;
    }
    const req = layerRequest(layer, bbox, mapData);
    if (!req) {
      failures.push(layer.title);
      continue;
    }
    loads.push(
      fetchLayerGeoJson(req.href, req.init, credential)
        .then((data) => {
          if ((data as { exceededTransferLimit?: unknown }).exceededTransferLimit) {
            failures.push(layer.title);
          }
          return { layer, data };
        })
        .catch(() => {
          failures.push(layer.title);
          return null;
        }),
    );
  }
  const loaded = (await Promise.all(loads)).filter(
    (r): r is { layer: MapLayer; data: GeoJSON.FeatureCollection } => r !== null,
  );
  if (superseded()) return { failed: [], outOfRange: [], drawn: [] };
  for (const { layer, data } of loaded) {
    const sourceId = `pg:${layer.id}`;
    addGeoJsonSourceFromData(map, sourceId, data);
    if (!addPaintForLayer(map, sourceId, layer.id, layer)) failures.push(layer.title);
  }
  for (const { layer } of loaded) {
    const scale = effectiveLayerScale(layer, all);
    if (scale.labelsMinZoom != null && zoom < scale.labelsMinZoom) continue;
    if (scale.labelsMaxZoom != null && zoom >= scale.labelsMaxZoom) continue;
    if (!addLabelLayer(map, `pg:${layer.id}`, layer.id, layer)) failures.push(layer.title);
  }
  const drawn: DrawnLayer[] = loaded
    .filter(({ layer }) => !failures.includes(layer.title))
    // A layer with nothing in this page's frame stays out of the legend.
    .filter(({ data }) => (data.features?.length ?? 0) > 0)
    .map(({ layer, data }) => ({ layer, family: dominantFamily(data) }));
  return { failed: Array.from(new Set(failures)), outOfRange: Array.from(new Set(outOfRange)), drawn };
}

type GeometryFamily = 'point' | 'line' | 'polygon';

/** A layer a page drew, and the kind of shape it mostly holds. */
interface DrawnLayer {
  layer: MapLayer;
  family: GeometryFamily;
}

/** Points win over lines, lines over polygons, as the portal map legend does; no features reads as polygon. */
function dominantFamily(data: GeoJSON.FeatureCollection): GeometryFamily {
  let line = false;
  for (const f of data.features ?? []) {
    const type = f.geometry?.type;
    if (type === 'Point' || type === 'MultiPoint') return 'point';
    if (type === 'LineString' || type === 'MultiLineString') line = true;
  }
  return line ? 'line' : 'polygon';
}

/** Resolve when the map has nothing left to load, or after a ceiling. */
function settled(map: maplibregl.Map): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      window.clearTimeout(ceiling);
      resolve();
    };
    const ceiling = window.setTimeout(done, IDLE_CEILING_MS);
    map.once('idle', done);
    // A map that is already idle fires nothing, so nudge it.
    map.triggerRepaint();
  });
}

function Cover({ bundle }: { bundle: MapBookBundle }) {
  const { cover } = bundle;
  const pages = bundle.pages.length;
  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        textAlign: 'center',
        padding: 96,
        gap: 14,
      }}
    >
      <div style={{ fontSize: 44, fontWeight: 700, lineHeight: 1.15 }}>{bundle.title}</div>
      {cover.subtitle ? <div style={{ fontSize: 22, color: '#444' }}>{cover.subtitle}</div> : null}
      <div style={{ marginTop: 28, fontSize: 16 }}>
        {cover.author ?? bundle.userDisplayName}
        {cover.date ? `, ${cover.date}` : ''}
      </div>
      <div style={{ marginTop: 28, fontSize: 13, color: '#555' }}>
        {t('mapBook.pdf.pageCount', { count: pages }, bookLocale(bundle.locale))},{' '}
        {new Set(bundle.pages.map((p) => p.scaleDen)).size > 1
          ? t('mapBook.pdf.scaleVaries', undefined, bookLocale(bundle.locale))
          : t(
              'mapBook.pdf.scaleIs',
              { scale: pageScaleText(bundle, bundle.pages[0]?.scaleDen ?? bundle.scaleDen) },
              bookLocale(bundle.locale),
            )}
      </div>
    </div>
  );
}

const EDGE_TAGS: Array<{
  k: 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'nw';
  x: number;
  y: number;
}> = [
  { k: 'n', x: 0.5, y: 0 },
  { k: 'ne', x: 1, y: 0 },
  { k: 'e', x: 1, y: 0.5 },
  { k: 'se', x: 1, y: 1 },
  { k: 's', x: 0.5, y: 1 },
  { k: 'sw', x: 0, y: 1 },
  { k: 'w', x: 0, y: 0.5 },
  { k: 'nw', x: 0, y: 0 },
];

/** North arrow, scale bar and, for grids, the "to page N" tags at the page edges. */
function MapFurniture({
  bundle,
  spec,
  frame,
  drawn,
}: {
  bundle: MapBookBundle;
  spec: MapBookPageSpec;
  frame: { w: number; h: number };
  drawn: DrawnLayer[];
}) {
  const bar = scaleBar(spec.scaleDen, bundle.system, Math.min(frame.w * 0.3, 2.5 * PX_PER_INCH));
  const box = {
    position: 'absolute' as const,
    background: 'rgba(255,255,255,0.88)',
    border: '1px solid #111',
    fontSize: 10,
    lineHeight: 1.2,
  };
  return (
    <>
      <div style={{ ...box, right: 10, top: 40, padding: 4, width: 34, textAlign: 'center' }}>
        <svg
          width="26"
          height="30"
          viewBox="-13 -15 26 30"
          style={{ transform: `rotate(${-spec.bearing}deg)` }}
        >
          <polygon points="0,-13 7,11 0,6 -7,11" fill="#111" />
        </svg>
        <div>N</div>
      </div>
      <div style={{ ...box, left: 10, bottom: 40, padding: '4px 8px' }}>
        {/* A line from 0 to the bar's width, ticks centred on their positions, so end tick to end tick is the label. */}
        <svg width={bar.widthPx + 2} height={10} viewBox={`-1 0 ${bar.widthPx + 2} 10`}>
          <line x1={0} y1={6} x2={bar.widthPx} y2={6} stroke="#111" strokeWidth={2} />
          {bar.ticks.map((t) => (
            <line
              key={t}
              x1={t * bar.widthPx}
              y1={1}
              x2={t * bar.widthPx}
              y2={9}
              stroke="#111"
              strokeWidth={1}
            />
          ))}
        </svg>
        <div style={{ marginTop: 2 }}>{scaleBarLabel(bar.length, bar.unit, bookLocale(bundle.locale))}</div>
      </div>
      <MapLegend bundle={bundle} frame={frame} drawn={drawn} />
      {bundle.adjacentLabels
        ? EDGE_TAGS.filter((tag) => spec.neighbours?.[tag.k] !== undefined).map((tag) => (
            <span
              key={tag.k}
              style={{
                ...box,
                left: tag.x * frame.w,
                top: tag.y * frame.h,
                transform: `translate(${-tag.x * 100}%, ${-tag.y * 100}%)`,
                padding: '1px 6px',
                fontWeight: 600,
                whiteSpace: 'nowrap',
              }}
            >
              {t('mapBook.pdf.toPage', { n: spec.neighbours?.[tag.k] ?? '' }, bookLocale(bundle.locale))}
            </span>
          ))
        : null}
    </>
  );
}

const LEGEND_MAX_CLASSES = 6;

type LegendRow = {
  key: string;
  label: string;
  /** A layer title above its classes; no swatch. */
  header?: boolean;
  family: GeometryFamily;
  color: string;
};

/** The colour a layer paints with when it has no classes. */
function simpleColor(layer: MapLayer, family: GeometryFamily): string {
  const st = resolveLayerStyle(layer.style);
  if (family === 'point') return st.point.color;
  if (family === 'line') return st.line.color;
  return st.polygon.fillColor;
}

/** One row per drawn layer, or a title and one row per class when a layer is coloured by value. */
function legendRows(drawn: DrawnLayer[], otherLabel: string, moreLabel: (n: number) => string): LegendRow[][] {
  const blocks: LegendRow[][] = [];
  for (const { layer, family } of drawn) {
    const rows: LegendRow[] = [];
    blocks.push(rows);
    const { classes } = layerLegend(layer, otherLabel);
    if (classes.length === 0) {
      rows.push({ key: layer.id, label: layer.title, family, color: simpleColor(layer, family) });
      continue;
    }
    rows.push({ key: `${layer.id}:h`, label: layer.title, header: true, family, color: '' });
    classes.slice(0, LEGEND_MAX_CLASSES).forEach((c, i) => {
      rows.push({
        key: `${layer.id}:${i}`,
        label: c.label,
        family,
        color: c.color || simpleColor(layer, family),
      });
    });
    if (classes.length > LEGEND_MAX_CLASSES) {
      rows.push({
        key: `${layer.id}:more`,
        label: moreLabel(classes.length - LEGEND_MAX_CLASSES),
        header: true,
        family,
        color: '',
      });
    }
  }
  return blocks;
}

/** Estimated height of one legend row in px (10px text, line height 1.25, 2px gap, a little spare). */
const LEGEND_ROW_PX = 15;

/** The map legend on each map page: the layers the page drew, and their classes. */
function MapLegend({
  bundle,
  frame,
  drawn,
}: {
  bundle: MapBookBundle;
  frame: { w: number; h: number };
  drawn: DrawnLayer[];
}) {
  const loc = bookLocale(bundle.locale);
  const blocks = legendRows(
    drawn,
    t('mapBook.pdf.legendOther', undefined, loc),
    (n) => t('mapBook.pdf.legendMore', { n }, loc),
  );
  if (blocks.length === 0) return null;
  // Stay below the "to page" tag on the east edge (at half the frame height), which the
  // legend would otherwise cover. Whole layers are kept or dropped, never cut in half.
  const budget = frame.h * 0.5 - 40 - 24;
  const room = Math.max(0, Math.floor((budget - 2 * LEGEND_ROW_PX - 8) / LEGEND_ROW_PX));
  const rows: LegendRow[] = [];
  let used = 0;
  let kept = 0;
  for (const block of blocks) {
    // Keep room for the "+ N more layers" line unless this is the last layer and it fits.
    const reserve = kept + 1 < blocks.length ? 1 : 0;
    if (used + block.length + reserve > room && kept > 0) break;
    rows.push(...block);
    used += block.length;
    kept += 1;
  }
  const hidden = blocks.length - kept;
  if (hidden > 0) {
    rows.push({
      key: 'more-layers',
      label: t('mapBook.pdf.legendMoreLayers', { n: hidden }, loc),
      header: true,
      family: 'polygon',
      color: '',
    });
  }
  return (
    <div
      style={{
        position: 'absolute',
        right: 10,
        bottom: 40,
        maxWidth: Math.min(frame.w * 0.28, 2.6 * PX_PER_INCH),
        overflow: 'hidden',
        padding: '4px 8px',
        background: 'rgba(255,255,255,0.88)',
        border: '1px solid #111',
        fontSize: 10,
        lineHeight: 1.25,
      }}
    >
      <div style={{ fontWeight: 700, marginBottom: 3 }}>{t('mapBook.pdf.legend', undefined, loc)}</div>
      {rows.map((row) =>
        row.header ? (
          <div
            key={row.key}
            style={{
              fontWeight: 600,
              marginTop: 2,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {row.label}
          </div>
        ) : (
          <div key={row.key} style={{ display: 'flex', alignItems: 'center', gap: 5, marginTop: 2 }}>
            <span
              style={{
                flexShrink: 0,
                width: row.family === 'line' ? 14 : 11,
                height: row.family === 'line' ? 3 : 11,
                borderRadius: row.family === 'point' ? '50%' : 0,
                background: row.color,
                border: row.family === 'line' ? 'none' : '1px solid rgba(0,0,0,0.45)',
              }}
            />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{row.label}</span>
          </div>
        ),
      )}
    </div>
  );
}

/** "1 inch = 400 ft (1:4,800)" for a page drawn at 1:`scaleDen`. */
function pageScaleText(bundle: MapBookBundle, scaleDen: number): string {
  const choice = scaleChoices(bundle.system).find((c) => c.scaleDen === scaleDen);
  return pageScaleLabel(bundle.system, choice?.units ?? null, scaleDen, bookLocale(bundle.locale));
}

function IndexColumns({ sheet }: { sheet: IndexSheet }) {
  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        display: 'flex',
        gap: 24,
        padding: 8,
        background: '#fff',
      }}
    >
      {sheet.columns.map((col, ci) => (
        <div key={ci} style={{ flex: 1, minWidth: 0 }}>
          {col.map((line, li) => {
            if (line.kind === 'section') {
              return (
                <div key={li} style={{ height: INDEX_LINE_PX, fontSize: 13, fontWeight: 700 }}>
                  {line.text}
                </div>
              );
            }
            if (line.kind === 'more') {
              return (
                <div
                  key={li}
                  style={{
                    height: INDEX_LINE_PX,
                    fontSize: 11,
                    textAlign: 'right',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {line.text}
                </div>
              );
            }
            if (line.kind === 'continued') {
              return (
                <div
                  key={li}
                  style={{ height: INDEX_LINE_PX, fontSize: 11, fontStyle: 'italic', color: '#555' }}
                >
                  {line.text}
                </div>
              );
            }
            if (line.kind === 'group') {
              return (
                <div
                  key={li}
                  style={{ height: INDEX_LINE_PX, fontSize: 12, fontWeight: 700, color: '#555' }}
                >
                  {line.text}
                </div>
              );
            }
            return (
              <div
                key={li}
                style={{
                  height: INDEX_LINE_PX,
                  display: 'flex',
                  alignItems: 'baseline',
                  fontSize: 11,
                }}
              >
                <span
                  style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
                >
                  {line.label}
                  {line.layerName ? (
                    <span style={{ color: '#888', fontSize: 9, marginLeft: 4 }}>
                      {line.layerName}
                    </span>
                  ) : null}
                </span>
                <span style={{ flex: 1, borderBottom: '1px dotted #888', margin: '0 4px' }} />
                <span style={{ whiteSpace: 'nowrap' }}>{line.pageText}</span>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}
