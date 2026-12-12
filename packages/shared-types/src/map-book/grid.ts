// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  meridianDistance,
  metersPerDegreeLat,
  metersPerDegreeLon,
  moveNorth,
  scaleDriftPercent,
  MAX_SCALE_DRIFT_PERCENT,
} from './ellipsoid';
import type { BBox, LonLat } from './geometry';
import { MAP_BOOK_MAX_PAGES } from './paper';
import { AreaPolygon } from './area-index';

/**
 * One page of a map book: a rectangle of true ground size, drawn north up
 * (strip map pages carry a bearing). `ring` is its four corners in lon/lat,
 * northwest first, clockwise.
 */
export interface PageFrame {
  /** 1-based number in the book, among the map pages. */
  page: number;
  /** Stable id: "r{row}c{col}" for grids, a feature id for feature pages. */
  id: string;
  center: LonLat;
  ring: LonLat[];
  /** Compass direction that points up the page. 0 for grids and feature pages. */
  bearing: number;
  scaleDen: number;
  /** Ground size east to west and north to south, metres. */
  widthM: number;
  heightM: number;
  row?: number;
  col?: number;
}

export type Compass = 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'nw';

export interface GridPage extends PageFrame {
  row: number;
  col: number;
  /** Page numbers of the neighbours that exist in the book. */
  neighbours: Partial<Record<Compass, number>>;
}

export interface GridOptions {
  /** The area: polygons as [outer ring, ...holes], lon/lat. */
  area: LonLat[][][];
  scaleDen: number;
  /** Ground size of one page's map frame, metres (see frameGroundMeters). */
  frameMeters: { w: number; h: number };
  /** Share of the page that overlaps its neighbour, 0 to 0.3. Default 0.1. */
  overlap?: number;
  /** Ids ("r2c3") the user clicked off in the preview. */
  exclude?: ReadonlySet<string>;
  /** Extra filter, for "leave out pages with no data". Gets the unnumbered frame. */
  keep?: (frame: Omit<PageFrame, 'page'>) => boolean;
  /** Stop and report instead of building more pages than this. Default 250. */
  maxPages?: number;
  /** Give up with a MapBookTimeoutError after this long. Default 10 seconds. */
  maxMillis?: number;
}

export interface GridPlan {
  rows: number;
  cols: number;
  /** Rows times columns over the bounding box, before the area test. */
  candidates: number;
  /** Pages the book would have. */
  pageCount: number;
  /** True when pageCount is over maxPages; `pages` is then empty. */
  overCap: boolean;
  pages: GridPage[];
  /** Worst scale drift across a page, percent, and whether it is over the warning limit. */
  driftPercent: number;
  driftWarning: boolean;
}

/** A rectangle (axis aligned in lon/lat) as a ring, northwest first, clockwise. */
function rectRing(lon: number, lat: number, hwDeg: number, hhDeg: number): LonLat[] {
  return [
    [lon - hwDeg, lat + hhDeg],
    [lon + hwDeg, lat + hhDeg],
    [lon + hwDeg, lat - hhDeg],
    [lon - hwDeg, lat - hhDeg],
  ];
}

export class MapBookAreaError extends Error {}

/** The planning took longer than its time limit; the caller should ask for a simpler area. */
export class MapBookTimeoutError extends Error {}

function checkArea(area: LonLat[][][]): BBox {
  // A loop, not push(...ring): spreading a ring of 100,000 points overflows the call stack.
  let count = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const poly of area) {
    const outer = poly[0];
    if (!outer || outer.length < 3) continue;
    for (const [x, y] of outer) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new MapBookAreaError('The area has a point that is not a number.');
      }
      count++;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  if (count === 0) throw new MapBookAreaError('The area has no polygon.');
  const bbox: BBox = [minX, minY, maxX, maxY];
  if (bbox[3] > 84 || bbox[1] < -84) {
    throw new MapBookAreaError('Map books do not cover the polar regions (past 84 degrees).');
  }
  if (bbox[2] - bbox[0] > 180) {
    throw new MapBookAreaError(
      'The area crosses the 180th meridian or is wider than half the world.',
    );
  }
  return bbox;
}

const COMPASS_STEPS: Array<[Compass, number, number]> = [
  ['n', -1, 0],
  ['ne', -1, 1],
  ['e', 0, 1],
  ['se', 1, 1],
  ['s', 1, 0],
  ['sw', 1, -1],
  ['w', 0, -1],
  ['nw', -1, -1],
];

/**
 * Plan a grid of pages over an area at a true printed scale.
 *
 * Pages are laid out along the real meridians and parallels in ground metres
 * (WGS84 ellipsoid), so each page is exactly one frame of ground tall and
 * wide, and "10 percent overlap" is ground overlap. Rows count from the
 * north, columns from the west, and pages are numbered row by row.
 */
export function planGrid(opts: GridOptions): GridPlan {
  // The time limit covers preparing the area too, not only walking the rows.
  const started = Date.now();
  const bbox = checkArea(opts.area);
  const overlap = Math.min(Math.max(opts.overlap ?? 0.1, 0), 0.3);
  const maxPages = opts.maxPages ?? MAP_BOOK_MAX_PAGES;
  const { w: fw, h: fh } = opts.frameMeters;
  if (!(fw > 0 && fh > 0) || !(opts.scaleDen > 0)) {
    throw new MapBookAreaError('The page size and scale must be positive.');
  }
  const stepW = fw * (1 - overlap);
  const stepH = fh * (1 - overlap);
  const midLat = (bbox[1] + bbox[3]) / 2;
  const midLon = (bbox[0] + bbox[2]) / 2;

  // Ground extent of the area, north to south and (at the middle) east to west.
  const areaH = meridianDistance(bbox[1], bbox[3]);
  // The widest parallel in reach is the one nearest the equator (the equator
  // itself when the area crosses it), so that is where whole pages must fit.
  const reachLo = Math.max(-84, bbox[1] - fh / metersPerDegreeLat(bbox[1]));
  const reachHi = Math.min(84, bbox[3] + fh / metersPerDegreeLat(bbox[3]));
  const widestLat =
    reachLo <= 0 && reachHi >= 0 ? 0 : Math.min(Math.abs(reachLo), Math.abs(reachHi));
  const areaW = (bbox[2] - bbox[0]) * metersPerDegreeLon(widestLat);
  // A hair of margin: stepping 20 rows north with moveNorth drifts about half a metre.
  const areaHCover = areaH * (1 + 1e-6) + 0.01;
  const rows = Math.max(1, Math.ceil((areaHCover - fh) / stepH) + 1);
  const cols = Math.max(1, Math.ceil((areaW - fw) / stepW) + 1);
  const candidates = rows * cols;
  const driftPercent = scaleDriftPercent(
    Math.max(Math.abs(bbox[1]), Math.abs(bbox[3]), Math.abs(midLat)),
    fh / 2,
  );
  const driftWarning = driftPercent > MAX_SCALE_DRIFT_PERCENT;

  const empty = (pageCount: number, overCap: boolean): GridPlan => ({
    rows,
    cols,
    candidates,
    pageCount,
    overCap,
    pages: [],
    driftPercent,
    driftWarning,
  });
  // Never build a huge grid just to count it.
  if (candidates > maxPages * 50) return empty(candidates, true);

  // Centre the grid on the area; the slack is shared between the two ends.
  const spanH = fh + (rows - 1) * stepH;
  const slackH = spanH - areaH;
  const topEdgeLat = moveNorth(bbox[3], slackH / 2);
  let rowLat = moveNorth(topEdgeLat, -fh / 2);

  const polygons = opts.area
    .filter((poly) => poly[0] && poly[0].length >= 3)
    .map((poly) => new AreaPolygon(poly));
  const maxMillis = opts.maxMillis ?? 10_000;
  if (Date.now() - started > maxMillis) {
    throw new MapBookTimeoutError(
      'The area is too detailed to plan in time. Use a simpler boundary or a larger scale.',
    );
  }

  const kept: Array<Omit<PageFrame, 'page'> & { row: number; col: number }> = [];
  for (let r = 0; r < rows; r++) {
    if (Date.now() - started > maxMillis) {
      throw new MapBookTimeoutError(
        'The area is too detailed to plan in time. Use a simpler boundary or a larger scale.',
      );
    }
    const mLon = metersPerDegreeLon(rowLat);
    const hhDeg = fh / 2 / metersPerDegreeLat(rowLat);
    const hwDeg = fw / 2 / mLon;
    const stepDeg = stepW / mLon;
    const firstLon = midLon - ((cols - 1) / 2) * stepDeg;
    const rowEdges = polygons.map((p) => p.row(rowLat - hhDeg, rowLat + hhDeg));
    for (let c = 0; c < cols; c++) {
      const lon = firstLon + c * stepDeg;
      const ring = rectRing(lon, rowLat, hwDeg, hhDeg);
      const id = `r${r}c${c}`;
      if (opts.exclude?.has(id)) continue;
      const rect: [number, number, number, number] = [
        lon - hwDeg,
        rowLat - hhDeg,
        lon + hwDeg,
        rowLat + hhDeg,
      ];
      if (!polygons.some((p, i) => p.touches(rect, rowEdges[i]!))) continue;
      const frame = {
        id,
        center: [lon, rowLat] as LonLat,
        ring,
        bearing: 0,
        scaleDen: opts.scaleDen,
        widthM: fw,
        heightM: fh,
        row: r,
        col: c,
      };
      if (opts.keep && !opts.keep(frame)) continue;
      kept.push(frame);
    }
    rowLat = moveNorth(rowLat, -stepH);
  }

  if (kept.length > maxPages) return empty(kept.length, true);

  const byCell = new Map<string, number>();
  kept.forEach((f, i) => byCell.set(`${f.row},${f.col}`, i + 1));
  const pages: GridPage[] = kept.map((f, i) => {
    const neighbours: Partial<Record<Compass, number>> = {};
    for (const [name, dr, dc] of COMPASS_STEPS) {
      const n = byCell.get(`${f.row + dr},${f.col + dc}`);
      if (n !== undefined) neighbours[name] = n;
    }
    return { ...f, page: i + 1, neighbours };
  });
  return {
    rows,
    cols,
    candidates,
    pageCount: pages.length,
    overCap: false,
    pages,
    driftPercent,
    driftWarning,
  };
}
