// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Reusing a finished imagery package instead of building the same
 * ground again. Collections of one org that cover the same area (a
 * bio survey, a compliance survey, a wetland delineation) each get
 * their own build. When a ready package for the same basemap already
 * covers the new request at an equal or deeper zoom and is recent
 * enough, its bytes are copied to the new package, which is seconds
 * instead of an hour of tile fetching and spares the tile service.
 *
 * Plain functions so the choice can be tested without a database.
 */

/** Imagery changes slowly; a package up to this old stands in for a fresh build (Matt, Dec 19). */
export const REUSE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

/** A source may hold at most this many times the tiles the new area needs, so a state-wide file never stands in for a park. */
export const REUSE_MAX_TILE_RATIO = 3;

export interface ReuseCandidate {
  id: string;
  itemId: string;
  areaId: string;
  bbox: number[];
  minZoom: number;
  maxZoom: number;
  tileCount: number | null;
  skippedTiles: number;
  sizeBytes: number | null;
  storageKey: string | null;
  finishedAt: Date | null;
}

export interface ReuseRequest {
  itemId: string;
  areaId: string;
  bbox: number[];
  minZoom: number;
  maxZoom: number;
  /** Tiles the new build would fetch. */
  tileCount: number;
}

const EPS = 1e-9;

function contains(outer: number[], inner: number[]): boolean {
  return (
    outer.length === 4 &&
    inner.length === 4 &&
    outer[0]! <= inner[0]! + EPS &&
    outer[1]! <= inner[1]! + EPS &&
    outer[2]! >= inner[2]! - EPS &&
    outer[3]! >= inner[3]! - EPS
  );
}

/**
 * The best ready package to copy, or null. It must cover the box and
 * zoom range, be complete (no blank tiles), recent, and not be the
 * request's own area (a refresh of an area always rebuilds). Among
 * those the smallest file wins, then the newest.
 */
export function pickReusablePackage(
  candidates: ReuseCandidate[],
  req: ReuseRequest,
  now: Date = new Date(),
): ReuseCandidate | null {
  const eligible = candidates.filter((c) => {
    if (!c.storageKey || c.sizeBytes === null || c.sizeBytes <= 0 || !c.finishedAt) return false;
    if (c.itemId === req.itemId && c.areaId === req.areaId) return false;
    if (c.skippedTiles > 0) return false;
    if (now.getTime() - c.finishedAt.getTime() > REUSE_MAX_AGE_MS) return false;
    if (c.minZoom > req.minZoom || c.maxZoom < req.maxZoom) return false;
    if (!contains(c.bbox, req.bbox)) return false;
    if (c.tileCount !== null && c.tileCount > req.tileCount * REUSE_MAX_TILE_RATIO) return false;
    return true;
  });
  eligible.sort(
    (a, b) =>
      (a.sizeBytes ?? 0) - (b.sizeBytes ?? 0) ||
      (b.finishedAt?.getTime() ?? 0) - (a.finishedAt?.getTime() ?? 0),
  );
  return eligible[0] ?? null;
}
