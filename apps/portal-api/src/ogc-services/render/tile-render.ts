// SPDX-License-Identifier: AGPL-3.0-or-later
import { gunzipSync } from 'node:zlib';

import { createCanvas } from '@napi-rs/canvas';
// @mapbox/vector-tile and pbf are ESM only. This CommonJS build loads them with
// require(), which needs Node 24 (the image is pinned to it); do not run on Node 20.
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';

/**
 * Draw one cached MVT tile as a PNG, for WMTS and WMS.
 *
 * The tile comes from the same mvtTile pipeline the web map uses, so
 * every clip, cap and share rule has already been applied. This file
 * only turns geometry into pixels. It is a drawing API, not markup:
 * nothing from the data can reach a URL, a file path or an XML parser.
 *
 * Styling is the curated per geometry default that OGC API Styles
 * serves (a data layer carries no paint of its own), so every surface
 * agrees on how a plain data layer looks.
 */

export interface TileStyle {
  fillColor: string;
  fillOpacity: number;
  outlineColor: string;
  outlineWidth: number;
  lineColor: string;
  lineWidth: number;
  pointColor: string;
  pointRadius: number;
  pointOutlineColor: string;
  pointOutlineWidth: number;
}

/** Same values as the polygon, line and point styles in public/ogc/styles.controller.ts. */
export const DEFAULT_TILE_STYLE: TileStyle = {
  fillColor: '#4f46e5',
  fillOpacity: 0.35,
  outlineColor: '#1e1b4b',
  outlineWidth: 1.5,
  lineColor: '#4f46e5',
  lineWidth: 2,
  pointColor: '#4f46e5',
  pointRadius: 5,
  pointOutlineColor: '#1e1b4b',
  pointOutlineWidth: 1,
};

export interface TileRenderOptions {
  /** Pixel size of the square output. WMTS uses 256. */
  size?: number;
  style?: TileStyle;
  /** Stop drawing after this many features, so one tile cannot run away. */
  maxFeatures?: number;
  /** MVT layers to draw. Default: only `features`; `labels` and `meta` are for the web map. */
  layers?: readonly string[];
}

export const MAX_TILE_SIZE = 1024;
export const DEFAULT_MAX_FEATURES = 20_000;

function isGzip(b: Uint8Array): boolean {
  return b.length > 2 && b[0] === 0x1f && b[1] === 0x8b;
}

export function validColor(c: string): boolean {
  return /^#[0-9a-fA-F]{6}$/.test(c);
}

/** The PNG for a tile. An empty or feature-less tile gives a fully transparent PNG. */
export async function renderMvtToPng(mvt: Uint8Array, opts: TileRenderOptions = {}): Promise<Buffer> {
  const size = opts.size ?? 256;
  if (!Number.isInteger(size) || size < 16 || size > MAX_TILE_SIZE) throw new RangeError('Invalid tile size');
  const style = opts.style ?? DEFAULT_TILE_STYLE;
  for (const c of [style.fillColor, style.outlineColor, style.lineColor, style.pointColor, style.pointOutlineColor]) {
    if (!validColor(c)) throw new RangeError('Invalid style colour');
  }
  const maxFeatures = opts.maxFeatures ?? DEFAULT_MAX_FEATURES;
  const wanted = new Set(opts.layers ?? ['features']);

  const canvas = createCanvas(size, size);
  const g = canvas.getContext('2d');
  if (mvt.length > 0) {
    const bytes = isGzip(mvt) ? gunzipSync(mvt) : mvt;
    const tile = new VectorTile(new PbfReader(bytes));
    drawTile(g, tile, size, style, maxFeatures, wanted);
  }
  return canvas.encode('png');
}

export type Ctx = ReturnType<ReturnType<typeof createCanvas>['getContext']>;
export type Pt = { x: number; y: number };

function drawTile(g: Ctx, tile: VectorTile, size: number, style: TileStyle, maxFeatures: number, wanted: Set<string>): void {
  const polygons: Pt[][][] = [];
  const lines: Pt[][] = [];
  const points: Pt[] = [];
  let count = 0;
  for (const [name, layer] of Object.entries(tile.layers)) {
    if (!wanted.has(name)) continue;
    const k = size / layer.extent;
    for (let i = 0; i < layer.length && count < maxFeatures; i++, count++) {
      const f = layer.feature(i);
      const parts = f.loadGeometry().map((ring) => ring.map((p) => ({ x: p.x * k, y: p.y * k })));
      if (f.type === 3) polygons.push(parts);
      else if (f.type === 2) for (const part of parts) lines.push(part);
      else if (f.type === 1) for (const part of parts) for (const p of part) points.push(p);
    }
  }

  drawShapes(g, { polygons, lines, points }, style);
}

/** Shapes in pixel coordinates, ready to draw. */
export interface Shapes {
  polygons: Pt[][][];
  lines: Pt[][];
  points: Pt[];
}

/** Draw shapes with a style: polygons (even-odd, holes cut out), then lines, then points. */
export function drawShapes(g: Ctx, shapes: Shapes, style: TileStyle): void {
  const { polygons, lines, points } = shapes;
  g.lineJoin = 'round';
  g.lineCap = 'round';

  // Polygons. Each feature is filled alone with the even-odd rule so its
  // holes cut out and two overlapping features do not cut each other.
  g.globalAlpha = style.fillOpacity;
  g.fillStyle = style.fillColor;
  for (const rings of polygons) {
    g.beginPath();
    for (const ring of rings) tracePath(g, ring, true);
    g.fill('evenodd');
  }
  g.globalAlpha = 1;
  g.strokeStyle = style.outlineColor;
  g.lineWidth = style.outlineWidth;
  g.beginPath();
  for (const rings of polygons) for (const ring of rings) tracePath(g, ring, true);
  g.stroke();

  g.strokeStyle = style.lineColor;
  g.lineWidth = style.lineWidth;
  g.beginPath();
  for (const part of lines) tracePath(g, part, false);
  g.stroke();

  g.fillStyle = style.pointColor;
  g.strokeStyle = style.pointOutlineColor;
  g.lineWidth = style.pointOutlineWidth;
  g.beginPath();
  for (const p of points) {
    g.moveTo(p.x + style.pointRadius, p.y);
    g.arc(p.x, p.y, style.pointRadius, 0, Math.PI * 2);
  }
  g.fill();
  g.stroke();
}

function tracePath(g: Ctx, pts: Pt[], close: boolean): void {
  if (pts.length === 0) return;
  g.moveTo(pts[0]!.x, pts[0]!.y);
  for (let i = 1; i < pts.length; i++) g.lineTo(pts[i]!.x, pts[i]!.y);
  if (close) g.closePath();
}
