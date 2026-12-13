// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The most features one vector tile carries. The default is the shared
 * ceiling (5000). An operator with a dense polygon layer and enough
 * database headroom can raise it with GRATIS_TILE_MAX_FEATURES, up to
 * 50000; a value that is not a whole number of at least 1 is ignored.
 * A layer's own tile setting can still lower it, never raise it.
 *
 * Tiles already cached keep their old contents until they age out.
 */
export const TILE_CEILING_HARD_MAX = 50_000;

export function tileFeatureCeiling(
  fallback: number,
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.GRATIS_TILE_MAX_FEATURES?.trim();
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const n = Number(raw);
  if (n < 1) return fallback;
  return Math.min(n, TILE_CEILING_HARD_MAX);
}
