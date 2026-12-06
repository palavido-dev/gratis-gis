// SPDX-License-Identifier: AGPL-3.0-or-later
type Fix = { lon: number; lat: number; accuracyM: number | null };
type PointLike = { type: string; coordinates?: unknown } | null | undefined;

export interface PlacedFix<F extends Fix = Fix> {
  /** The point as it was last placed. */
  coordinates: unknown;
  /** The GPS fix the point was placed at, or null when it was not put at a fix. */
  fix: F | null;
}

/**
 * How the point was put where it is. 'gps' when the person asked for the
 * GPS position (the map was following the fix when they tapped Update
 * point), 'hand' when they placed it themselves. The same rule as the
 * Android app: only a point placed by intent at the fix is judged and
 * stamped, however close a hand-placed point happens to be to where they
 * stand.
 */
export type PlacementIntent = 'gps' | 'hand';

/**
 * The fix a new point was placed at, kept while the point stays where
 * it is. The live fix keeps moving while a form is open; judging and
 * stamping the point against the live fix would record an accuracy it
 * was not placed at. Call it when the geometry changes: an unmoved point
 * keeps its fix, a moved or new one takes the live fix when it was put
 * there on purpose.
 */
export function nextPlacedFix<F extends Fix>(
  prev: PlacedFix<F> | null,
  geometry: PointLike,
  live: F | null,
  intent: PlacementIntent = 'hand',
): PlacedFix<F> | null {
  if (!geometry || geometry.type !== 'Point') return null;
  const same =
    prev !== null &&
    JSON.stringify(prev.coordinates) === JSON.stringify(geometry.coordinates);
  if (same) return prev;
  return {
    coordinates: geometry.coordinates,
    fix: intent === 'gps' ? live : null,
  };
}
