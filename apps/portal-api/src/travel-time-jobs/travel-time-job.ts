// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Pure parts of the travel time batch (#1359): checking a request, the
 * layer the result is saved into, and turning drawn areas into the file
 * the import queue reads. No database, no HTTP.
 */
import { randomUUID } from 'node:crypto';

import {
  IsochroneInputError,
  parseIsochroneInput,
  type IsochroneDirection,
  type IsochroneRing,
} from '../routing/isochrone.js';
import type { RoutingMode } from '../routing/routing-settings.js';

/** Most places in one batch. */
export const MAX_BATCH_PLACES = 200;
/**
 * Engine calls one batch makes at once. The routing engine has two
 * threads by default and What's Here shares them, and the API's own
 * limit of four calls is counted apart from the worker's, so a batch
 * takes one call at a time unless an operator with a bigger engine
 * raises TRAVEL_TIME_BATCH_CONCURRENCY (1 to 4).
 */
export const DEFAULT_BATCH_CONCURRENCY = 1;
export function batchConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number.parseInt(env.TRAVEL_TIME_BATCH_CONCURRENCY ?? '', 10);
  if (!Number.isFinite(n)) return DEFAULT_BATCH_CONCURRENCY;
  return Math.min(4, Math.max(1, n));
}

export interface BatchPlace {
  /** The caller's own id for the place (a feature id), carried into the result. */
  id: string;
  /** A name to show, if the caller has one. */
  label: string;
  lon: number;
  lat: number;
}

export interface TravelTimeJobParams {
  title: string;
  mode: RoutingMode;
  direction: IsochroneDirection;
  minutes: number[];
  /** The id of the one layer in the result item. */
  layerId: string;
  points: BatchPlace[];
}

export interface BatchRequest {
  title: string;
  mode: RoutingMode;
  direction: IsochroneDirection;
  minutes: number[];
  points: BatchPlace[];
}

/** Check a request body. Throws IsochroneInputError with a sentence the person can read. */
export function parseBatchRequest(body: unknown): BatchRequest {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (!Array.isArray(b.points) || b.points.length === 0 || b.points.length > MAX_BATCH_PLACES) {
    throw new IsochroneInputError(`Give 1 to ${MAX_BATCH_PLACES} places.`);
  }
  // The same checks as one place, so the rules cannot drift apart.
  const shared = parseIsochroneInput({
    lon: 0,
    lat: 0,
    mode: b.mode,
    direction: b.direction,
    minutes: b.minutes,
  });
  const seen = new Set<string>();
  const points = b.points.map((raw, i): BatchPlace => {
    const p = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const one = parseIsochroneInput({
      lon: p.lon,
      lat: p.lat,
      mode: shared.mode,
      minutes: shared.minutes,
    });
    let id = p.id === undefined || p.id === null ? String(i + 1) : String(p.id).slice(0, 100);
    if (seen.has(id)) id = `${id}#${i + 1}`;
    seen.add(id);
    const label = typeof p.label === 'string' ? p.label.trim().slice(0, 200) : '';
    return { id, label, lon: one.lon, lat: one.lat };
  });
  const rawTitle = typeof b.title === 'string' ? b.title.trim() : '';
  const title = (rawTitle || 'Travel time areas').slice(0, 200);
  return { title, mode: shared.mode, direction: shared.direction, minutes: shared.minutes, points };
}

export const RESULT_LAYER_NAME = 'travel_time_areas';

/** The data layer the result goes into, made when the batch is queued. */
export function resultLayerData(layerId: string): Record<string, unknown> {
  return {
    version: 3,
    storageType: 'postgis',
    layers: [
      {
        id: layerId,
        label: 'Travel time areas',
        name: RESULT_LAYER_NAME,
        geometryType: 'polygon',
        fields: [
          { name: 'source_id', type: 'string', label: 'Place id', nullable: true },
          { name: 'source_label', type: 'string', label: 'Place name', nullable: true },
          { name: 'minutes', type: 'number', label: 'Minutes', nullable: false },
          { name: 'travel_by', type: 'string', label: 'Travel by', nullable: false },
          { name: 'direction', type: 'string', label: 'Direction', nullable: false },
        ],
        editingEnabled: false,
        attachmentsEnabled: false,
      },
    ],
  };
}

export function newLayerId(): string {
  return randomUUID();
}

export interface DrawnPlace {
  place: BatchPlace;
  rings: IsochroneRing[];
}

/**
 * One feature per place per time, largest area first so the smaller
 * ones draw on top when the layer is shown. The areas nest: the 15
 * minute area contains the 10 and the 5.
 */
export function resultFeatureCollection(
  drawn: DrawnPlace[],
  params: Pick<TravelTimeJobParams, 'mode' | 'direction'>,
): { type: 'FeatureCollection'; features: unknown[] } {
  const features = drawn.flatMap(({ place, rings }) =>
    [...rings]
      .sort((a, b) => b.minutes - a.minutes)
      .map((r) => ({
        type: 'Feature' as const,
        geometry: r.geometry,
        properties: {
          source_id: place.id,
          source_label: place.label || null,
          minutes: r.minutes,
          travel_by: params.mode,
          direction: params.direction,
        },
      })),
  );
  return { type: 'FeatureCollection', features };
}

/** A sentence for the person: what happened to the places that were not drawn. */
export function skippedSummary(skipped: { outside?: number; failed?: number }): string | null {
  const parts: string[] = [];
  if (skipped.outside) {
    parts.push(
      `${skipped.outside} ${skipped.outside === 1 ? 'place was' : 'places were'} outside the areas travel time was built for, or had no road nearby`,
    );
  }
  if (skipped.failed) {
    parts.push(
      `${skipped.failed} ${skipped.failed === 1 ? 'place' : 'places'} could not be drawn because the routing service did not answer`,
    );
  }
  return parts.length ? `${parts.join('; ')}.` : null;
}
