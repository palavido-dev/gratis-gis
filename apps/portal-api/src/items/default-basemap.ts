// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Which basemap a map gets when it does not name one.
 *
 * Used by ItemsService (resolving the wizard's empty-string sentinel
 * on create) and WebMapJsonService (a map whose basemap reference is
 * broken). Both used to prefer the seeded `positron` basemap, and the
 * fallback-of-the-fallback was "earliest created", which was also
 * Positron because it was seeded first. Carto now watermarks its
 * hosted raster tiles with "API KEY REQUIRED" unless a key is passed,
 * so on 2026-09-03 nine of the ten maps on the demo were rendering
 * that text across every tile. OpenStreetMap is the only seeded
 * basemap that needs no key and covers the world, so it is the
 * default; the seeded order then the earliest item are the fallbacks.
 */

import type { BuiltinBasemapSeedKey } from '@gratis-gis/shared-types';

export interface BasemapCandidate {
  id: string;
  data: unknown;
  /** Who can read it. A choice only counts while members can see it. */
  access?: string;
}

/** A basemap everyone in the org can read, so it is safe as a shared default. */
export function isSharedBasemapAccess(access: string | undefined): boolean {
  return access === undefined || access === 'org' || access === 'public';
}

// Typed against the seeded list so a key that no seeder ever writes
// cannot compile; untyped, a typo here would quietly demote every new
// map to the "any seeded" fallback.
export const DEFAULT_BASEMAP_SEED_KEY: BuiltinBasemapSeedKey = 'osm';

function seededKeyOf(c: BasemapCandidate): string | null {
  const k = (c.data as { seededKey?: unknown } | null)?.seededKey;
  return typeof k === 'string' ? k : null;
}

/**
 * `candidates` must already be ordered oldest first; the caller's
 * query does that so the "any seeded" and "anything" fallbacks are
 * deterministic.
 */
export function pickDefaultBasemap<T extends BasemapCandidate>(
  candidates: readonly T[],
  /** The organization's own choice (Admin > Branding). Used when it still exists. */
  preferredId?: string | null,
): T | null {
  if (candidates.length === 0) return null;
  const chosen = preferredId ? candidates.find((c) => c.id === preferredId && isSharedBasemapAccess(c.access)) : undefined;
  if (chosen) return chosen;
  return (
    candidates.find((c) => seededKeyOf(c) === DEFAULT_BASEMAP_SEED_KEY) ??
    candidates.find((c) => seededKeyOf(c) !== null) ??
    candidates[0]!
  );
}
