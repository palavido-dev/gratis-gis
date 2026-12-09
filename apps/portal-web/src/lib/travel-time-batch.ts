// SPDX-License-Identifier: AGPL-3.0-or-later
import { parseApiError } from '@/lib/api-error';
import type { TravelBy, TravelDirection } from '@/lib/travel-time';

/**
 * Travel time areas for many places at once (#1359): the browser side.
 * The places are read here from a layer the person can see and sent
 * with the request; portal-api draws them in the background. No React.
 */

/** Most places in one batch, matching the server. */
export const MAX_BATCH_PLACES = 200;

export interface BatchPlace {
  id: string;
  label: string;
  lon: number;
  lat: number;
}

export type BatchState =
  | 'queued'
  | 'running'
  | 'cancel_requested'
  | 'cancelled'
  | 'failed'
  | 'succeeded';

export interface BatchJob {
  id: string;
  state: BatchState;
  title: string;
  total: number;
  processed: number;
  drawn: number;
  skipped: { outside: number; failed: number };
  targetItemId: string | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export const isBatchActive = (state: BatchState): boolean =>
  state === 'queued' || state === 'running' || state === 'cancel_requested';

/** How far along, 0 to 100. */
export function batchPercent(job: Pick<BatchJob, 'total' | 'processed'>): number {
  if (job.total <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((job.processed / job.total) * 100)));
}

const finite = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

export interface PlaceSource {
  /** Property to name each place by. */
  labelField?: string | undefined;
  /** For a table: the properties that hold the position. */
  lonField?: string | undefined;
  latField?: string | undefined;
}

interface FeatureLike {
  id?: unknown;
  geometry?: { type?: string; coordinates?: unknown } | null;
  properties?: Record<string, unknown> | null;
}

/** The position of one feature, or null when it has none the engine could use. */
export function placeFromFeature(
  f: FeatureLike,
  index: number,
  src: PlaceSource = {},
): BatchPlace | null {
  let lon: number | null = null;
  let lat: number | null = null;
  const g = f.geometry;
  // A MultiPoint of one point is a point stored the long way.
  const single =
    g && g.type === 'MultiPoint' && Array.isArray(g.coordinates) && g.coordinates.length === 1
      ? (g.coordinates[0] as unknown)
      : g && g.type === 'Point'
        ? g.coordinates
        : null;
  if (Array.isArray(single)) {
    lon = finite(single[0]);
    lat = finite(single[1]);
  } else if (src.lonField && src.latField) {
    lon = finite(f.properties?.[src.lonField]);
    lat = finite(f.properties?.[src.latField]);
  }
  if (lon === null || lat === null) return null;
  if (lon < -180 || lon > 180 || lat < -90 || lat > 90) return null;
  if (lon === 0 && lat === 0) return null;
  const raw = src.labelField ? f.properties?.[src.labelField] : undefined;
  const label = raw === null || raw === undefined ? '' : String(raw).trim().slice(0, 200);
  const id = f.id === null || f.id === undefined || f.id === '' ? String(index + 1) : String(f.id);
  return { id: id.slice(0, 100), label, lon, lat };
}

/** All places that can be drawn, and how many features had no usable position. */
export function placesFromFeatures(
  features: readonly FeatureLike[],
  src: PlaceSource = {},
): { places: BatchPlace[]; withoutPosition: number } {
  const places: BatchPlace[] = [];
  let withoutPosition = 0;
  features.forEach((f, i) => {
    const p = placeFromFeature(f, i, src);
    if (p) places.push(p);
    else withoutPosition += 1;
  });
  return { places, withoutPosition };
}

// Not easting and northing: those are usually projected metres, not degrees.
const LON_NAMES = ['lon', 'long', 'lng', 'longitude', 'x', 'xcoord', 'x_coord'];
const LAT_NAMES = ['lat', 'latitude', 'y', 'ycoord', 'y_coord'];

interface FieldLike {
  name: string;
  type: string;
}

/** The numeric fields of a table that look like longitude and latitude. */
export function guessCoordinateFields(fields: readonly FieldLike[]): {
  lon: string | undefined;
  lat: string | undefined;
} {
  const numeric = fields.filter((f) => f.type === 'number');
  const pick = (names: string[]) =>
    numeric.find((f) => names.includes(f.name.toLowerCase()))?.name;
  return { lon: pick(LON_NAMES), lat: pick(LAT_NAMES) };
}

/** The text field most likely to name a place, if any. */
export function guessLabelField(fields: readonly FieldLike[]): string | undefined {
  const strings = fields.filter((f) => f.type === 'string');
  return (
    strings.find((f) => /^(name|title|label|site|station|address)$/i.test(f.name))?.name ??
    strings[0]?.name
  );
}

export type ReadPlacesResult =
  | { ok: true; places: BatchPlace[]; withoutPosition: number }
  | { ok: false; reason: 'tooMany' | 'none' };

/** Read up to 200 places from a layer the person can see. Throws a readable error when the read fails. */
export async function readLayerPlaces(
  itemId: string,
  layerKey: string,
  src: PlaceSource,
  failure: string,
  signal?: AbortSignal,
): Promise<ReadPlacesResult> {
  const res = await fetch(
    `/api/portal/items/${itemId}/layers/${layerKey}/geojson?limit=${MAX_BATCH_PLACES + 1}`,
    signal ? { signal } : undefined,
  );
  if (!res.ok) throw new Error(await parseApiError(res, failure));
  const body = (await res.json()) as { features?: FeatureLike[]; nextCursor?: string | null };
  const features = Array.isArray(body.features) ? body.features : [];
  if (features.length > MAX_BATCH_PLACES || body.nextCursor) return { ok: false, reason: 'tooMany' };
  const { places, withoutPosition } = placesFromFeatures(features, src);
  if (places.length === 0) return { ok: false, reason: 'none' };
  return { ok: true, places, withoutPosition };
}

export interface StartBatchInput {
  title: string;
  mode: TravelBy;
  direction: TravelDirection;
  minutes: readonly number[];
  points: readonly BatchPlace[];
}

export class BatchBusyError extends Error {}

/** Queue a batch. Throws BatchBusyError when the organization already has one going. */
export async function startBatch(
  input: StartBatchInput,
  failure: string,
): Promise<{ job: BatchJob; targetItemId: string }> {
  const res = await fetch('/api/portal/travel-time-jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (res.status === 409) throw new BatchBusyError(await parseApiError(res, failure));
  if (!res.ok) throw new Error(await parseApiError(res, failure));
  return (await res.json()) as { job: BatchJob; targetItemId: string };
}

export async function fetchBatch(id: string): Promise<BatchJob | null> {
  const res = await fetch(`/api/portal/travel-time-jobs/${id}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(String(res.status));
  return (await res.json()) as BatchJob;
}

/** The person's recent batches, newest first. */
export async function fetchRecentBatches(): Promise<BatchJob[]> {
  const res = await fetch('/api/portal/travel-time-jobs');
  if (!res.ok) return [];
  const body = (await res.json()) as { jobs?: BatchJob[] };
  return Array.isArray(body.jobs) ? body.jobs : [];
}

export async function cancelBatch(id: string): Promise<BatchJob | null> {
  const res = await fetch(`/api/portal/travel-time-jobs/${id}/cancel`, { method: 'POST' });
  if (!res.ok) return null;
  return (await res.json()) as BatchJob;
}
