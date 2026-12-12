// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  bboxesOverlap,
  bboxOfPoints,
  lineTouchesRing,
  pointInRing,
  ringInsideHole,
  ringsOverlap,
  type BBox,
  type LonLat,
} from './geometry';
import { naturalCompare } from './feature-pages';
import type { PageFrame } from './grid';
import { MAP_BOOK_MAX_INDEX_ENTRIES } from './paper';
import { metersPerDegreeLat, metersPerDegreeLon } from './ellipsoid';

/** A feature's shape for the index: lon/lat, GeoJSON style. */
export type IndexGeometry =
  | { type: 'Point'; coordinates: LonLat }
  | { type: 'MultiPoint'; coordinates: LonLat[] }
  | { type: 'LineString'; coordinates: LonLat[] }
  | { type: 'MultiLineString'; coordinates: LonLat[][] }
  | { type: 'Polygon'; coordinates: LonLat[][] }
  | { type: 'MultiPolygon'; coordinates: LonLat[][][] };

export interface IndexLayerInput {
  layerKey: string;
  layerName: string;
  /** One field per layer; its value is the entry text. */
  entries: Array<{ label: string; geometry: IndexGeometry }>;
}

export class IndexTooLargeError extends Error {}

/** The sorted pages a feature appears on. Empty when it is outside every page. */
export function pagesForGeometry(g: IndexGeometry, frames: readonly PageFrame[]): number[] {
  const boxes = frames.map((f) => bboxOfPoints(f.ring));
  const hit = new Set<number>();
  const pointPage = (p: LonLat): void => {
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < frames.length; i++) {
      const b = boxes[i]!;
      if (p[0] < b[0] || p[0] > b[2] || p[1] < b[1] || p[1] > b[3]) continue;
      const f = frames[i]!;
      if (!pointInRing(p, f.ring)) continue;
      // Closest to the page centre, as a fraction of the page, measured along
      // the page's own axes (rotated by its bearing), so a point in an overlap
      // lands on the page where it has the most map around it.
      const east = (p[0] - f.center[0]) * metersPerDegreeLon(f.center[1]);
      const north = (p[1] - f.center[1]) * metersPerDegreeLat(f.center[1]);
      const t = (f.bearing * Math.PI) / 180;
      const right = east * Math.cos(t) - north * Math.sin(t);
      const up = east * Math.sin(t) + north * Math.cos(t);
      const d = Math.max(Math.abs(right) / (f.widthM / 2), Math.abs(up) / (f.heightM / 2));
      if (d < bestD - 1e-12) {
        bestD = d;
        best = i;
      }
    }
    if (best >= 0) hit.add(frames[best]!.page);
  };
  const lineHits = (line: LonLat[]): void => {
    const lb = bboxOfPoints(line);
    for (let i = 0; i < frames.length; i++) {
      if (bboxesOverlap(lb, boxes[i]!) && lineTouchesRing(line, frames[i]!.ring))
        hit.add(frames[i]!.page);
    }
  };
  const polyHits = (rings: LonLat[][]): void => {
    const outer = rings[0];
    if (!outer || outer.length < 3) return;
    const pb = bboxOfPoints(outer);
    for (let i = 0; i < frames.length; i++) {
      if (!bboxesOverlap(pb, boxes[i]!) || !ringsOverlap(outer, frames[i]!.ring)) continue;
      // A page that sits entirely inside a hole has none of the polygon on it.
      if (rings.slice(1).some((hole) => ringInsideHole(frames[i]!.ring, hole))) continue;
      hit.add(frames[i]!.page);
    }
  };
  switch (g.type) {
    case 'Point':
      pointPage(g.coordinates);
      break;
    case 'MultiPoint':
      g.coordinates.forEach(pointPage);
      break;
    case 'LineString':
      lineHits(g.coordinates);
      break;
    case 'MultiLineString':
      g.coordinates.forEach(lineHits);
      break;
    case 'Polygon':
      polyHits(g.coordinates);
      break;
    case 'MultiPolygon':
      g.coordinates.forEach(polyHits);
      break;
  }
  return [...hit].sort((a, b) => a - b);
}

/**
 * The pages as they print: "7", "7, 8", "7, 8, 12, 13", and "5 to 9" for a run of
 * three or more in a row, so "1, 3, 5 to 9, 12". Only pages that are really on the
 * list appear; a gap is never covered over.
 */
export function formatPageList(pages: readonly number[]): string {
  const out: string[] = [];
  let i = 0;
  while (i < pages.length) {
    let j = i;
    while (j + 1 < pages.length && pages[j + 1] === pages[j]! + 1) j += 1;
    if (j - i >= 2) out.push(`${pages[i]} to ${pages[j]}`);
    else for (let k = i; k <= j; k += 1) out.push(String(pages[k]));
    i = j + 1;
  }
  return out.join(', ');
}

export interface BackIndexEntry {
  label: string;
  layerName: string;
  pages: number[];
  /** The page list as printed. */
  pageText: string;
}
export interface BackIndexGroup {
  heading: string;
  entries: BackIndexEntry[];
}
export interface BackIndexSection {
  /** Layer name for per-layer sections, none for the merged list. */
  title?: string;
  groups: BackIndexGroup[];
}
export interface BackIndex {
  sections: BackIndexSection[];
  /** Entries listed. */
  listed: number;
  /** Features that fall outside every page (not listed). */
  outside: number;
  total: number;
}

function headingFor(label: string): string {
  const ch = label.trim().normalize('NFD').replace(/\p{M}/gu, '').charAt(0).toUpperCase();
  return /\p{L}/u.test(ch) ? ch : '#';
}

function groupSorted(entries: BackIndexEntry[]): BackIndexGroup[] {
  const sorted = [...entries].sort(
    (a, b) => naturalCompare(a.label, b.label) || naturalCompare(a.layerName, b.layerName),
  );
  const groups: BackIndexGroup[] = [];
  for (const e of sorted) {
    const h = headingFor(e.label);
    const last = groups[groups.length - 1];
    if (last && last.heading === h) last.entries.push(e);
    else groups.push({ heading: h, entries: [e] });
  }
  return groups;
}

export interface BackIndexOptions {
  /** 'auto': one merged list for two layers or fewer, a section per layer for more. */
  layout?: 'merged' | 'per-layer' | 'auto';
  maxEntries?: number;
}

/** Build the back-of-book index across any number of layers, one field each. */
export function buildBackIndex(
  layers: readonly IndexLayerInput[],
  frames: readonly PageFrame[],
  opts: BackIndexOptions = {},
): BackIndex {
  const max = opts.maxEntries ?? MAP_BOOK_MAX_INDEX_ENTRIES;
  const total = layers.reduce((n, l) => n + l.entries.length, 0);
  const layout =
    opts.layout === 'auto' || !opts.layout
      ? layers.length <= 2
        ? 'merged'
        : 'per-layer'
      : opts.layout;
  let outside = 0;
  const perLayer: BackIndexEntry[][] = layers.map((layer) => {
    // Features of one layer with the same text (seven benches called "Bench") are one
    // line, with every page any of them is on.
    const byLabel = new Map<string, BackIndexEntry>();
    for (const e of layer.entries) {
      if (e.label.trim() === '') continue;
      const pages = pagesForGeometry(e.geometry, frames);
      if (pages.length === 0) {
        outside++;
        continue;
      }
      const key = e.label.trim();
      const seen = byLabel.get(key);
      if (seen) {
        seen.pages = [...new Set([...seen.pages, ...pages])].sort((x, y) => x - y);
        seen.pageText = formatPageList(seen.pages);
      } else {
        byLabel.set(key, {
          label: key,
          layerName: layer.layerName,
          pages,
          pageText: formatPageList(pages),
        });
      }
    }
    return [...byLabel.values()];
  });
  const listed = perLayer.reduce((n, l) => n + l.length, 0);
  // The limit is on what the index would list, not on what the layers hold.
  if (listed > max) {
    throw new IndexTooLargeError(
      `The index would have ${listed.toLocaleString('en-US')} entries; the limit is ${max.toLocaleString('en-US')}.`,
    );
  }
  const sections: BackIndexSection[] =
    layout === 'merged'
      ? [{ groups: groupSorted(perLayer.flat()) }]
      : layers.map((layer, i) => ({ title: layer.layerName, groups: groupSorted(perLayer[i]!) }));
  return { sections, listed, outside, total };
}

export type { BBox };
