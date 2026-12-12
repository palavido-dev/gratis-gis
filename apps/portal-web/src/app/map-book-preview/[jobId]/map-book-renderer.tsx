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
  mapFrameInches,
  pageCamera,
  PX_PER_INCH,
  resolvePaperInches,
  effectiveLayerScale,
  type BasemapData,
  type LonLat,
  type MapData,
  type MapLayer,
  type PrintOrientation,
  type PrintPaperSize,
} from '@gratis-gis/shared-types';

import { basemapDataToStyle, ensureRasterProtocols } from '@/lib/custom-basemap';
import { syncDrawings } from '@/lib/drawings-overlay';
import { ensureMapLibreWorker } from '@/lib/maplibre-runtime';
import {
  addGeoJsonSourceFromData,
  fetchLayerGeoJson,
  layerRequest,
} from '../../print-preview/[templateId]/map-snapshot';
import { addLabelLayer, addPaintForLayer } from '../../print-preview/[templateId]/snapshot-paint';

export interface MapBookPageSpec {
  page: number;
  id: string;
  label?: string;
  center: LonLat;
  bearing: number;
  scaleDen: number;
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
  map: { id: string; title: string; data: MapData };
  basemap: BasemapData | null;
}

export interface MapBookHandle {
  /** True once the map and its style have loaded. */
  ready: boolean;
  /**
   * Show page `index` (0-based among the map pages). Resolves with the layers that failed
   * to load, whether the map was still loading tiles when it stopped waiting, and whether
   * the book has no basemap.
   */
  showPage: (
    index: number,
    credential: string,
  ) => Promise<{ failed: string[]; incomplete: boolean; noBasemap: boolean }>;
}

declare global {
  interface Window {
    __mapBook?: MapBookHandle;
  }
}

const IDLE_CEILING_MS = 20_000;

export function MapBookRenderer({ bundle }: { bundle: MapBookBundle }) {
  const mapEl = useRef<HTMLDivElement | null>(null);
  const [pageNo, setPageNo] = useState(0);
  const [label, setLabel] = useState('');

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
          layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#ffffff' } }],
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
      canvasContextAttributes: { preserveDrawingBuffer: true },
    });
    let sequence = 0;
    const handle: MapBookHandle = {
      ready: false,
      showPage: async () => ({ failed: [], incomplete: false, noBasemap: false }),
    };
    window.__mapBook = handle;
    map.on('load', () => {
      if (disposed) return;
      handle.ready = true;
    });

    handle.showPage = async (index, credential) => {
      const spec = bundle.pages[index];
      if (!spec) throw new Error(`No page ${index}`);
      // A newer call supersedes this one: it stops before it touches the style again.
      const mine = ++sequence;
      const superseded = () => mine !== sequence;
      const cam = pageCamera(spec, frameIn);
      setPageNo(spec.page);
      setLabel(spec.label ?? '');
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
      for (const l of map.getStyle().layers ?? []) {
        if (l.id.startsWith('pg:')) map.removeLayer(l.id);
      }
      for (const id of Object.keys(map.getStyle().sources ?? {})) {
        if (id.startsWith('pg:')) map.removeSource(id);
      }
      const failed = await loadPageLayers(map, bundle.map.data, credential, superseded);
      if (superseded()) throw new Error('superseded');
      syncDrawings(map, bundle.map.data.drawings ?? []);
      await settled(map);
      // Two frames so the canvas holds what the idle event reported.
      await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
      return { failed, incomplete: !map.areTilesLoaded(), noBasemap: bundle.basemap === null };
    };
    return () => {
      disposed = true;
      delete window.__mapBook;
      map.remove();
    };
    // The bundle is fixed for the life of the page.
  }, []);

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
          <span style={{ fontSize: 14, fontWeight: 400 }}>{label}</span>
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
          <div ref={mapEl} style={{ position: 'absolute' }} />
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
          <span>{bundle.scaleLabel}</span>
          <span>
            Page {pageNo} of {bundle.pages.length}
          </span>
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
): Promise<string[]> {
  const b = map.getBounds();
  const bbox: [number, number, number, number] = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
  const zoom = map.getZoom();
  const all = mapData.layers ?? [];
  const failures: string[] = [];
  const loads: Array<Promise<{ layer: MapLayer; data: GeoJSON.FeatureCollection } | null>> = [];
  for (const layer of all) {
    if (!layer.visible || layer.source.kind === 'group') continue;
    const scale = effectiveLayerScale(layer, all);
    if (scale.minZoom != null && zoom < scale.minZoom) continue;
    if (scale.maxZoom != null && zoom >= scale.maxZoom) continue;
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
  if (superseded()) return [];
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
  return Array.from(new Set(failures));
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
