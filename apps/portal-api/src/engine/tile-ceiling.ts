// SPDX-License-Identifier: AGPL-3.0-or-later
import { runAsSystem } from '../common/tenant-context.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * The most features one vector tile carries.
 *
 * The built-in default is the shared ceiling (5000). An admin on a
 * single-organization install can raise it under Admin > Operations (a
 * `map_tiles` row in system_setting). GRATIS_TILE_MAX_FEATURES sets the
 * starting value for an install that has not saved one. A layer's own
 * tile setting can still lower it, never raise it.
 *
 * Tiles already cached keep their old contents until they age out.
 */
export const TILE_CEILING_HARD_MAX = 50_000;
export const TILE_CEILING_MIN = 1000;
export const TILE_SETTING_KEY = 'map_tiles';

/** The env value, or the fallback when it is unset or not a whole number of at least 1. */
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

/** A saved value, or null when it is not a whole number in range. */
export function parseSavedCeiling(v: unknown): number | null {
  const n = (v as { maxFeatures?: unknown } | null | undefined)?.maxFeatures;
  return typeof n === 'number' && Number.isInteger(n) && n >= TILE_CEILING_MIN && n <= TILE_CEILING_HARD_MAX
    ? n
    : null;
}

/** How long a replica trusts its copy of the saved value. */
export const TILE_CEILING_CACHE_MS = 30_000;
let cached: { at: number; value: number | null } | null = null;

/** Forget the copy, so a save is seen at once on this replica. */
export function forgetSavedCeiling(): void {
  cached = null;
}

/** The ceiling in force: the saved value, else the env value, else the default. */
export async function effectiveTileCeiling(prisma: PrismaService, fallback: number): Promise<number> {
  if (!cached || Date.now() - cached.at > TILE_CEILING_CACHE_MS) {
    let value: number | null = null;
    try {
      const row = await runAsSystem('tile-ceiling-read', async () => await
        prisma.systemSetting.findFirst({ where: { key: TILE_SETTING_KEY } }),
      );
      value = row ? parseSavedCeiling(row.value) : null;
    } catch {
      // A failed read must not break map tiles; use the env or default value.
    }
    cached = { at: Date.now(), value };
  }
  return cached.value ?? tileFeatureCeiling(fallback);
}
