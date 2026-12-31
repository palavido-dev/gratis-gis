// SPDX-License-Identifier: AGPL-3.0-or-later
import type { DrawingFeature } from '@gratis-gis/shared-types';

/**
 * A value in a fixed form, to tell whether two copies differ: keys in
 * sorted order at every depth.
 */
export function valueCanon(v: unknown): string {
  const sort = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(sort);
    if (x && typeof x === 'object') {
      return Object.fromEntries(
        Object.entries(x as Record<string, unknown>)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, y]) => [k, sort(y)]),
      );
    }
    return x;
  };
  return JSON.stringify(sort(v) ?? null);
}

/**
 * A feature in a fixed form. Its own `updatedAt` (the time of the save) is
 * left out, and only at the top: the store stamps its own time on what it
 * saves. A property of that name deeper inside stays part of the feature.
 */
export function featureCanon(f: DrawingFeature): string {
  const { updatedAt: _stamp, ...rest } = f as DrawingFeature & { updatedAt?: string };
  return valueCanon(rest);
}
