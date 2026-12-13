// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

import { AREA_ID_RE } from '../area-of-interest/area-input.js';
import { parseAggregateQuery, type AggSpec } from '../data-layer/aggregate-params.js';

/**
 * The body of POST /whats-here/aggregate: every per-layer aggregate the
 * What's Here panel needs for one area, in one request.
 *
 * Without it a 49 layer screening map sends 49 or more requests on
 * every area change, which the public mirror's 60 a minute limit turns
 * into 429s for anonymous visitors. Each entry is the same question the
 * single layer route answers (`?agg=...&groupBy=...&limit=...`), in the
 * same `op:field[:weight]` strings, parsed by the same code, so the two
 * cannot drift apart on what an op means.
 */

/** Entries per request. The panel needs one per layer plus one per
 *  Detail by, and real maps run to dozens of layers (49 in #796). */
export const MAX_BATCH_ENTRIES = 120;
/** Aggregates per entry: the engine's own per request limit. */
export const MAX_BATCH_AGGS = 8;
/** Fields one breakdown groups by. */
export const MAX_BATCH_GROUP_FIELDS = 2;
/** Breakdown rows per entry. */
export const MAX_BATCH_GROUP_LIMIT = 200;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface BatchEntry {
  itemId: string;
  layerKey: string;
  aggs: AggSpec[];
  /** The Detail by fields, one or two, the most the panel asks for. */
  groupBy?: string[];
  limit?: number;
}

export interface BatchRequest {
  areaId: string;
  entries: BatchEntry[];
}

export function parseBatchRequest(body: unknown): BatchRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestException('The request body must be a JSON object.');
  }
  const b = body as Record<string, unknown>;
  if (typeof b.areaId !== 'string' || !AREA_ID_RE.test(b.areaId)) {
    throw new BadRequestException('areaId is missing or is not an area id.');
  }
  if (!Array.isArray(b.requests) || b.requests.length === 0) {
    throw new BadRequestException('requests must be a non-empty list.');
  }
  if (b.requests.length > MAX_BATCH_ENTRIES) {
    throw new BadRequestException(`At most ${MAX_BATCH_ENTRIES} requests per call.`);
  }
  const entries = b.requests.map((raw, i): BatchEntry => {
    const at = `requests[${i}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new BadRequestException(`${at} must be an object.`);
    }
    const r = raw as Record<string, unknown>;
    if (typeof r.itemId !== 'string' || !UUID_RE.test(r.itemId)) {
      throw new BadRequestException(`${at}.itemId is not an item id.`);
    }
    if (typeof r.layerKey !== 'string' || r.layerKey.length === 0 || r.layerKey.length > 128) {
      throw new BadRequestException(`${at}.layerKey is missing or too long.`);
    }
    if (
      !Array.isArray(r.aggs) ||
      r.aggs.length === 0 ||
      r.aggs.length > MAX_BATCH_AGGS ||
      !r.aggs.every((a) => typeof a === 'string')
    ) {
      throw new BadRequestException(
        `${at}.aggs must be 1 to ${MAX_BATCH_AGGS} strings like "count" or "sum:acres".`,
      );
    }
    if (
      r.groupBy !== undefined &&
      (typeof r.groupBy !== 'string' ||
        r.groupBy.length === 0 ||
        r.groupBy.split(',').length > MAX_BATCH_GROUP_FIELDS ||
        r.groupBy.split(',').some((n) => n.length === 0))
    ) {
      throw new BadRequestException(`${at}.groupBy must be one or two field names, separated by a comma.`);
    }
    if (
      r.limit !== undefined &&
      (!Number.isInteger(r.limit) || (r.limit as number) < 1 || (r.limit as number) > MAX_BATCH_GROUP_LIMIT)
    ) {
      throw new BadRequestException(`${at}.limit must be 1 to ${MAX_BATCH_GROUP_LIMIT}.`);
    }
    // The single layer route's own parser, so an op means the same here.
    let parsed;
    try {
      parsed = parseAggregateQuery({
        agg: r.aggs,
        ...(r.groupBy !== undefined ? { groupBy: r.groupBy } : {}),
      });
    } catch (e) {
      throw new BadRequestException(`${at}: ${(e as Error).message}`);
    }
    return {
      itemId: r.itemId,
      layerKey: r.layerKey,
      aggs: parsed.aggs,
      ...(parsed.groupBy.length > 0 ? { groupBy: parsed.groupBy } : {}),
      ...(r.limit !== undefined ? { limit: r.limit as number } : {}),
    };
  });
  return { areaId: b.areaId, entries };
}
