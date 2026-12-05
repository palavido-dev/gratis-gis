// SPDX-License-Identifier: AGPL-3.0-or-later
import { placedAtGpsFix } from '@gratis-gis/shared-types';

type Fix = { lon: number; lat: number; accuracyM: number | null };
type PointLike = { type: string; coordinates?: unknown } | null | undefined;

export interface PlacedFix<F extends Fix = Fix> {
  /** The point as it was last placed. */
  coordinates: unknown;
  /** The GPS fix the point was placed at, or null when it was not put at a fix. */
  fix: F | null;
}

/**
 * The fix a new point was placed at, kept while the point stays where
 * it is. The live fix keeps moving while a form is open; judging and
 * stamping the point against the live fix would record an accuracy it
 * was not placed at (or skip the flag when the fix wandered off). Call
 * it when the geometry changes: an unmoved point keeps its fix, a moved
 * or new one takes the live fix if it was put there.
 */
export function nextPlacedFix<F extends Fix>(
  prev: PlacedFix<F> | null,
  geometry: PointLike,
  live: F | null,
): PlacedFix<F> | null {
  if (!geometry || geometry.type !== 'Point') return null;
  const same =
    prev !== null &&
    JSON.stringify(prev.coordinates) === JSON.stringify(geometry.coordinates);
  if (same) return prev;
  return {
    coordinates: geometry.coordinates,
    fix: placedAtGpsFix(geometry, live) ? live : null,
  };
}
