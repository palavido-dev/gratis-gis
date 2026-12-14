// SPDX-License-Identifier: AGPL-3.0-or-later
import type { OfflineAreaWithPackage } from '@gratis-gis/shared-types';

/**
 * The map for "download what I am looking at".
 *
 * The collector's own box goes to the portal, which builds one map file
 * for it (streets, from the portal's own tile file) the same way it builds
 * an owner's area. This module asks for that file and waits until it is
 * ready. It replaces warming tiles one by one from a provider that
 * usually forbids it.
 *
 * Everything here throws on a problem and the caller falls back to the
 * old path, so a portal without the feature (or an owner who has not
 * allowed it) costs nothing.
 */

export class PersonalAreaUnavailable extends Error {}

export interface PersonalAreaResult {
  areaId: string;
  packageId: string;
}

export interface PersonalAreaOptions {
  name: string;
  bbox: [number, number, number, number];
  maxZoom?: number;
  signal?: AbortSignal;
  /** Pause between checks, in milliseconds. */
  pollMs?: number;
  /** Give up waiting after this many milliseconds. */
  waitMs?: number;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The state of the streets package of a personal area. */
export function personalAreaState(
  entry: OfflineAreaWithPackage | undefined,
): 'ready' | 'waiting' | 'failed' | 'missing' {
  if (!entry) return 'missing';
  if (entry.current) return 'ready';
  if (entry.pending) return 'waiting';
  if (entry.lastFailure) return 'failed';
  return 'waiting';
}

export async function requestPersonalArea(
  itemId: string,
  opts: PersonalAreaOptions,
): Promise<PersonalAreaResult> {
  const f = opts.fetchFn ?? fetch;
  const sleep = opts.sleep ?? wait;
  const base = `/api/portal/items/${encodeURIComponent(itemId)}`;
  const res = await f(`${base}/offline-requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: opts.name,
      bbox: opts.bbox,
      maxZoom: opts.maxZoom ?? 14,
      basemapIds: [],
    }),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  if (res.status === 403 || res.status === 404) {
    throw new PersonalAreaUnavailable('The portal does not offer this area.');
  }
  if (!res.ok) throw new Error(`Could not request the map (${res.status}).`);
  const { area } = (await res.json()) as { area: OfflineAreaWithPackage };
  const areaId = area.area.id;

  const pollMs = opts.pollMs ?? 3000;
  const deadline = Date.now() + (opts.waitMs ?? 10 * 60 * 1000);
  let entry: OfflineAreaWithPackage | undefined = area;
  for (;;) {
    const state = personalAreaState(entry);
    if (state === 'ready') return { areaId, packageId: entry!.current!.id };
    if (state === 'failed') {
      throw new Error(entry?.lastFailure?.error ?? 'The portal could not build the map.');
    }
    if (state === 'missing') throw new Error('The portal no longer lists this area.');
    if (Date.now() > deadline) throw new Error('The map is taking too long to prepare.');
    await sleep(pollMs);
    if (opts.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const list = await f(`${base}/offline-areas`, opts.signal ? { signal: opts.signal } : {});
    if (!list.ok) continue;
    const body = (await list.json()) as { areas: OfflineAreaWithPackage[] };
    entry = body.areas.find((a) => a.area.id === areaId);
  }
}

export interface PersonalAreaEstimate {
  estimatedBytes: number;
  overLimit: boolean;
  /** West, south, east, north the streets file has tiles for; null when unlimited or unknown. */
  coverage: [number, number, number, number] | null;
}

export type StreetsCoverage = 'full' | 'partly' | 'outside';

/** How much of the box the portal's streets file has tiles for. No known limit means full. */
export function streetsCoverage(
  box: [number, number, number, number],
  coverage: [number, number, number, number] | null,
): StreetsCoverage {
  if (!coverage) return 'full';
  const overlaps =
    box[0] < coverage[2] && box[2] > coverage[0] && box[1] < coverage[3] && box[3] > coverage[1];
  if (!overlaps) return 'outside';
  const inside =
    box[0] >= coverage[0] && box[2] <= coverage[2] && box[1] >= coverage[1] && box[3] <= coverage[3];
  return inside ? 'full' : 'partly';
}

/** Above this the person is asked before the download starts. */
export const LARGE_DOWNLOAD_BYTES = 250 * 1024 * 1024;

/**
 * What the streets map for this box would cost, from the portal. Null when
 * the portal cannot say (older portal, offline, collectors not allowed), so
 * the caller just carries on.
 */
export async function estimatePersonalArea(
  itemId: string,
  bbox: [number, number, number, number],
  maxZoom = 14,
  fetchFn: typeof fetch = fetch,
): Promise<PersonalAreaEstimate | null> {
  try {
    const res = await fetchFn(`/api/portal/items/${encodeURIComponent(itemId)}/offline-estimate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bbox, minZoom: 0, maxZoom }),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      options: Array<{ basemapId: string | null; estimatedBytes: number; overLimit: boolean }>;
      coverage?: [number, number, number, number] | null;
    };
    const streets = body.options.find((o) => o.basemapId === null);
    return streets ? {
          estimatedBytes: streets.estimatedBytes,
          overLimit: streets.overLimit,
          coverage: Array.isArray(body.coverage) && body.coverage.length === 4 ? body.coverage : null,
        }
      : null;
  } catch {
    return null;
  }
}
