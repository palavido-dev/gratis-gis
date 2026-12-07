// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The decisions behind the custom app's Feature list widget (#851):
 * what to ask the server for, how many rows to ask for next, what a
 * row is called, and where to zoom when one is clicked. The React side
 * is `FeatureListWidgetRender` in the custom app runtime.
 */
import { evaluateExpressionValue } from '@gratis-gis/shared-types';
import type { FeatureListWidgetConfig } from '@gratis-gis/shared-types';

/** The server's own ceiling on one `/features-page` read. */
export const FEATURE_LIST_SERVER_MAX = 5000;
export const FEATURE_LIST_DEFAULT_PAGE = 50;

export function clampPageSize(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return FEATURE_LIST_DEFAULT_PAGE;
  return Math.min(200, Math.max(10, Math.floor(raw)));
}

export interface FeatureListQuery {
  limit: number;
  bbox?: [number, number, number, number] | undefined;
  /** An already-serialized `where` predicate, as the other reads send it. */
  where?: string | undefined;
  /** An already-serialized relate. */
  via?: string | undefined;
  /** RFC 3339 instant when the app is time travelling. */
  asOf?: string | null | undefined;
  sortField?: string | undefined;
  sortDir?: 'asc' | 'desc' | undefined;
}

/** The query string for one `/features-page` read. */
export function buildFeatureListParams(q: FeatureListQuery): URLSearchParams {
  const p = new URLSearchParams();
  p.set('limit', String(Math.min(FEATURE_LIST_SERVER_MAX, Math.max(1, Math.floor(q.limit)))));
  if (q.bbox) p.set('bbox', q.bbox.join(','));
  if (q.where) p.set('where', q.where);
  if (q.via) p.set('via', q.via);
  if (q.asOf) p.set('at', q.asOf);
  if (q.sortField) {
    p.set('sort', q.sortField);
    p.set('dir', q.sortDir === 'desc' ? 'desc' : 'asc');
  }
  return p;
}

/**
 * The limit for the next read when the reader scrolls to the end, or
 * null when there is nothing more to load: the server said the list
 * ended, or the ceiling is reached.
 *
 * `/features-page` takes a limit and no offset, so loading "more"
 * re-reads from the top with a larger limit. That is cheap (attributes
 * only, no geometry) and bounded by the ceiling, and it keeps every row
 * read from one consistent snapshot. At the ceiling the list says so
 * (see `listFooter`) instead of stopping silently. The limit doubles on
 * each load (50, 100, 200 ... 5000), so the full list takes 8 reads.
 */
export function nextLimit(
  current: number,
  pageSize: number,
  truncated: boolean,
): number | null {
  if (!truncated) return null;
  if (current >= FEATURE_LIST_SERVER_MAX) return null;
  return Math.min(FEATURE_LIST_SERVER_MAX, Math.max(current + pageSize, current * 2));
}

export type ListFooter = 'none' | 'loading-more' | 'ceiling';

/** What the foot of the list shows. */
export function listFooter(args: {
  loading: boolean;
  rows: number;
  limit: number;
  truncated: boolean;
}): ListFooter {
  if (!args.truncated) return 'none';
  if (args.limit >= FEATURE_LIST_SERVER_MAX) return 'ceiling';
  return args.loading ? 'loading-more' : 'none';
}

/** The text a row shows, or null when nothing usable was found. */
export function rowTitle(
  cfg: Pick<FeatureListWidgetConfig, 'titleField' | 'titleExpression'>,
  properties: Record<string, unknown>,
): string | null {
  const expr = cfg.titleExpression?.trim();
  if (expr) {
    try {
      const value = evaluateExpressionValue(expr, {
        properties,
        // Types are not known here; an untyped field is only checked
        // for existing, which is what a list row needs.
        fields: Object.keys(properties).map((name) => ({ name, type: 'unknown' as const })),
        as: 'string',
      });
      const text = displayValue(value);
      if (text) return text;
    } catch {
      // A broken expression falls back to the field, never to a blank row.
    }
  }
  if (cfg.titleField) {
    const text = displayValue(properties[cfg.titleField]);
    if (text) return text;
  }
  return null;
}

export function rowSubtitle(
  cfg: Pick<FeatureListWidgetConfig, 'subtitleField'>,
  properties: Record<string, unknown>,
): string | null {
  return cfg.subtitleField ? displayValue(properties[cfg.subtitleField]) : null;
}

function displayValue(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v.trim() ? v : null;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return null;
}

/** [west, south, east, north] of a GeoJSON geometry, or null when empty. */
export function geometryBbox(
  geometry: GeoJSON.Geometry | null | undefined,
): [number, number, number, number] | null {
  if (!geometry) return null;
  let w = Infinity;
  let s = Infinity;
  let e = -Infinity;
  let n = -Infinity;
  const visit = (c: unknown): void => {
    if (!Array.isArray(c)) return;
    if (typeof c[0] === 'number' && typeof c[1] === 'number') {
      const [x, y] = c as [number, number];
      if (x < w) w = x;
      if (x > e) e = x;
      if (y < s) s = y;
      if (y > n) n = y;
      return;
    }
    for (const part of c) visit(part);
  };
  if (geometry.type === 'GeometryCollection') {
    for (const g of geometry.geometries) {
      const b = geometryBbox(g);
      if (b) {
        w = Math.min(w, b[0]);
        s = Math.min(s, b[1]);
        e = Math.max(e, b[2]);
        n = Math.max(n, b[3]);
      }
    }
  } else {
    visit(geometry.coordinates);
  }
  return Number.isFinite(w) ? [w, s, e, n] : null;
}

/**
 * Pad a bbox so a point (zero width) still gives the map a box to fly
 * to. About 0.002 degrees is roughly a street block.
 */
export function zoomBox(
  bbox: [number, number, number, number],
): [number, number, number, number] {
  const MIN = 0.002;
  const [w, s, e, n] = bbox;
  const padX = Math.max(0, (MIN - (e - w)) / 2);
  const padY = Math.max(0, (MIN - (n - s)) / 2);
  return [w - padX, s - padY, e + padX, n + padY];
}
