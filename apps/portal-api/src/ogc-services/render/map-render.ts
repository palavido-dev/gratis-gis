// SPDX-License-Identifier: AGPL-3.0-or-later
import { createCanvas } from '@napi-rs/canvas';

import { DEFAULT_TILE_STYLE, drawShapes, validColor, type Pt, type Shapes, type TileStyle } from './tile-render.js';

/**
 * Draw GeoJSON features into one image for WMS GetMap and GetLegendGraphic.
 *
 * The features come from the same query service as WFS and FeatureServer,
 * already in the request's coordinate system and already clipped for the
 * caller, so this file only turns coordinates into pixels. Like the tile
 * drawing it is a drawing API: nothing from the data reaches a URL, a path
 * or a parser.
 */

export interface DrawGeometry {
  type: string;
  coordinates?: unknown;
  geometries?: unknown;
}

export interface MapLayerPart {
  geometries: DrawGeometry[];
  style: TileStyle;
}

/** One layer: geometries in one style, or several parts (one per colour class) that share the layer's opacity. */
export interface MapLayerDraw {
  geometries?: DrawGeometry[];
  style?: TileStyle;
  parts?: MapLayerPart[];
  /** 0 to 1, applied to the layer as a whole. Default 1. */
  opacity?: number;
}

export interface MapRenderJob {
  width: number;
  height: number;
  /** minx, miny, maxx, maxy in the coordinate system of the geometries. */
  bbox: [number, number, number, number];
  /** Bottom layer first. */
  layers: MapLayerDraw[];
  transparent: boolean;
  /** `#RRGGBB`, used when not transparent. */
  background: string;
  format: 'png' | 'jpeg';
}

export const MAX_MAP_PIXELS = 16_000_000;
export const MAX_MAP_SIDE = 4096;

type Pos = number[];

function isPos(p: unknown): p is Pos {
  return Array.isArray(p) && p.length >= 2 && typeof p[0] === 'number' && typeof p[1] === 'number';
}

/** Collect the pieces of a GeoJSON geometry as pixel shapes. Unknown or malformed pieces are skipped. */
function collect(geom: DrawGeometry, project: (p: Pos) => Pt, out: Shapes, depth = 0): void {
  if (depth > 4) return;
  const c = geom.coordinates;
  const ring = (r: unknown): Pt[] => (Array.isArray(r) ? r.filter(isPos).map(project) : []);
  switch (geom.type) {
    case 'Point':
      if (isPos(c)) out.points.push(project(c));
      break;
    case 'MultiPoint':
      if (Array.isArray(c)) for (const p of c) if (isPos(p)) out.points.push(project(p));
      break;
    case 'LineString':
      out.lines.push(ring(c));
      break;
    case 'MultiLineString':
      if (Array.isArray(c)) for (const l of c) out.lines.push(ring(l));
      break;
    case 'Polygon':
      if (Array.isArray(c)) out.polygons.push(c.map(ring));
      break;
    case 'MultiPolygon':
      if (Array.isArray(c)) for (const poly of c) if (Array.isArray(poly)) out.polygons.push(poly.map(ring));
      break;
    case 'GeometryCollection':
      if (Array.isArray(geom.geometries)) for (const g of geom.geometries) collect(g as DrawGeometry, project, out, depth + 1);
      break;
    default:
  }
}

/** The PNG or JPEG for a map request. */
export async function renderMapToImage(job: MapRenderJob): Promise<Buffer> {
  const { width, height } = job;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > MAX_MAP_SIDE || height > MAX_MAP_SIDE || width * height > MAX_MAP_PIXELS) {
    throw new RangeError('Invalid image size');
  }
  const [minx, miny, maxx, maxy] = job.bbox;
  if (![minx, miny, maxx, maxy].every(Number.isFinite) || maxx <= minx || maxy <= miny) throw new RangeError('Invalid bounding box');
  if (!validColor(job.background)) throw new RangeError('Invalid background colour');
  const canvas = createCanvas(width, height);
  const g = canvas.getContext('2d');
  if (!job.transparent || job.format === 'jpeg') {
    g.fillStyle = job.background;
    g.fillRect(0, 0, width, height);
  }
  const kx = width / (maxx - minx);
  const ky = height / (maxy - miny);
  const project = (p: Pos): Pt => ({ x: (p[0]! - minx) * kx, y: (maxy - p[1]!) * ky });
  for (const layer of job.layers) {
    const parts: MapLayerPart[] = layer.parts ?? [{ geometries: layer.geometries ?? [], style: layer.style ?? DEFAULT_TILE_STYLE }];
    const opacity = layer.opacity === undefined ? 1 : Math.min(1, Math.max(0, layer.opacity));
    if (opacity === 0) continue;
    // A layer with some opacity is drawn on its own canvas and laid over the map, so
    // overlapping features of the same layer do not show through each other.
    const own = opacity < 1 ? createCanvas(width, height) : null;
    const target = own ? own.getContext('2d') : g;
    for (const part of parts) {
      const style = part.style;
      for (const c of [style.fillColor, style.outlineColor, style.lineColor, style.pointColor, style.pointOutlineColor]) {
        if (!validColor(c)) throw new RangeError('Invalid style colour');
      }
      const shapes: Shapes = { polygons: [], lines: [], points: [] };
      for (const geom of part.geometries) collect(geom, project, shapes);
      drawShapes(target, shapes, style);
    }
    if (own) {
      g.globalAlpha = opacity;
      g.drawImage(own, 0, 0);
      g.globalAlpha = 1;
    }
  }
  return job.format === 'jpeg' ? canvas.encode('jpeg', 85) : canvas.encode('png');
}
