// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Smallest feature extent worth a place among a tile's candidates, in
 * degrees.
 *
 * A vector tile has 4096 units across. ST_AsMVTGeom drops a polygon or
 * line that collapses to nothing at that grid, so a feature much
 * smaller than one unit never reaches the tile. Such features used to
 * count against the per-tile feature cap anyway, and in a dense tile
 * they pushed visible features out. Skipping them before the cap
 * changes nothing on screen.
 *
 * The factor leaves room for the narrower north to south unit (a
 * Mercator unit spans fewer degrees of latitude than of longitude),
 * so only features that are surely invisible are skipped.
 */
export const TILE_EXTENT_UNITS = 4096;
const SAFETY = 0.3;

export function tileMinSpanDegrees(z: number): number {
  return ((360 / 2 ** z) / TILE_EXTENT_UNITS) * SAFETY;
}
