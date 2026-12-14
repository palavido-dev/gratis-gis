// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  basemapOfflineVerdict,
  tilePrefetchPolicy,
  type BasemapData,
} from '@gratis-gis/shared-types';

/**
 * Which basemap a map book draws on (#1489).
 *
 * A book asks the basemap for every tile of every page. Some free
 * providers forbid that (OpenStreetMap's public tile server, Carto's
 * free styles). A map still starts on OpenStreetMap, so instead of
 * refusing the book, it falls back to a basemap that allows it:
 *
 *   1. one the organization hosts itself (a tile layer on this portal),
 *   2. one whose owner confirmed the provider allows bulk download,
 *   3. the built-in USGS Satellite, only where the map is in the US
 *      (it draws nothing elsewhere).
 *
 * Never OpenStreetMap or any host known to forbid it. When nothing
 * qualifies the caller refuses the book with the usual sentence.
 */

export interface BasemapChoice {
  id: string;
  title: string;
  data: BasemapData | null;
}

export type BookBasemap =
  | { kind: 'as-is' }
  | { kind: 'fallback'; to: BasemapChoice; fromHost: string }
  | { kind: 'refused'; host: string };

/** Rough boxes (west, south, east, north) for where USGS imagery has coverage. */
const US_BOXES: Array<[number, number, number, number]> = [
  [-125.5, 24, -66, 49.6],
  [-170, 51, -129, 72],
  [-161, 18.5, -154, 22.5],
  [-68, 17.5, -65, 18.7],
];

export function inUnitedStates(center: [number, number] | null | undefined): boolean {
  if (!center) return false;
  const [lng, lat] = center;
  return US_BOXES.some(([w, s, e, n]) => lng >= w && lng <= e && lat >= s && lat <= n);
}

function urlOf(data: BasemapData | null | undefined): string | null {
  return data?.tileUrl ?? data?.styleUrl ?? null;
}

/**
 * `current` is the map's own basemap (null when it has none or it could
 * not be read); `candidates` are the organization's basemap items the
 * person may read, with their data.
 */
export function chooseBookBasemap(
  current: BasemapChoice | null,
  candidates: readonly BasemapChoice[],
  mapCenter: [number, number] | null | undefined,
): BookBasemap {
  const url = urlOf(current?.data);
  if (!url) return { kind: 'as-is' };
  const policy = tilePrefetchPolicy(url);
  if (policy.verdict !== 'prohibited') return { kind: 'as-is' };

  const allowed = candidates.filter(
    (c) => c.id !== current?.id && basemapOfflineVerdict(c.data).allowed,
  );
  const own = allowed.find(
    (c) => c.data?.tileUrl && tilePrefetchPolicy(c.data.tileUrl).host === 'self',
  );
  if (own) return { kind: 'fallback', to: own, fromHost: policy.host };
  const confirmed = allowed.find((c) => c.data?.offlineAllowed === true);
  if (confirmed) return { kind: 'fallback', to: confirmed, fromHost: policy.host };
  if (inUnitedStates(mapCenter)) {
    const usgs = allowed.find((c) => (c.data as { seededKey?: unknown } | null)?.seededKey === 'satellite');
    if (usgs) return { kind: 'fallback', to: usgs, fromHost: policy.host };
  }
  return { kind: 'refused', host: policy.host };
}
