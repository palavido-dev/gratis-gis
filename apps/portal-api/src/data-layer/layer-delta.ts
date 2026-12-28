// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash } from 'node:crypto';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { SourceRef } from '@gratis-gis/engine';

/** Build the SourceRef that stamps a write batch's syncVersion onto
 *  every observation in that batch. Delta reads filter on this path. */
export function syncVersionSource(syncVersion: number): SourceRef {
  return {
    kind: 'data_layer:write',
    details: { syncVersion },
  };
}

/** `?since=` for /delta: non-negative integer, default 0. */
export function parseSinceParam(raw: string | undefined): number {
  if (raw === undefined || raw === '') return 0;
  if (!/^\d+$/.test(raw)) {
    throw new BadRequestException(
      'since must be a non-negative integer (layer syncVersion cursor).',
    );
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new BadRequestException(
      'since must be a non-negative integer (layer syncVersion cursor).',
    );
  }
  return n;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `?after=` for /delta: the `nextAfter` observation id from the
 * previous truncated page. Absent or empty means start of `since`.
 */
export function parseDeltaAfterParam(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (!UUID_RE.test(raw)) {
    throw new BadRequestException(
      'after must be the nextAfter observation id from a truncated delta page.',
    );
  }
  return raw.toLowerCase();
}

/**
 * `?bbox=west,south,east,north` for /delta: the area the client's cache
 * covers, in WGS84. Absent or empty means the whole layer. A device that
 * downloaded one town of a statewide layer otherwise pulled every change
 * in the state.
 */
export function parseDeltaBboxParam(
  raw: string | undefined,
): [number, number, number, number] | undefined {
  if (raw === undefined || raw === '') return undefined;
  const parts = raw.split(',');
  const nums = parts.map((p) => (p.trim() === '' ? Number.NaN : Number(p)));
  if (
    nums.length !== 4 ||
    !nums.every((n) => Number.isFinite(n)) ||
    nums[0]! > nums[2]! ||
    nums[1]! > nums[3]!
  ) {
    throw new BadRequestException(
      'bbox must be west,south,east,north in degrees, with west <= east and south <= north.',
    );
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

export const DELTA_DEFAULT_LIMIT = 1000;
export const DELTA_MAX_LIMIT = 10000;

/** `?limit=` for /delta. */
export function parseDeltaLimit(raw: string | undefined): number {
  if (raw === undefined || raw === '') return DELTA_DEFAULT_LIMIT;
  if (!/^\d+$/.test(raw)) {
    throw new BadRequestException(
      `limit must be an integer between 1 and ${DELTA_MAX_LIMIT}.`,
    );
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > DELTA_MAX_LIMIT) {
    throw new BadRequestException(
      `limit must be an integer between 1 and ${DELTA_MAX_LIMIT}.`,
    );
  }
  return n;
}

/**
 * A short hash of the parents a reader of a child table can see (the
 * parent features inside the share's area). A delta of a child table
 * cannot see a parent moving into or out of the area, or the share's area
 * being edited, because no child row changes. The delta response carries
 * this fingerprint instead; a client that stored a different one pulls the
 * table in full and stores the new one. Order does not matter.
 */
export function parentClipFingerprint(parentIds: readonly string[]): string {
  const sorted = [...parentIds].map((i) => i.toLowerCase()).sort();
  return createHash('sha256').update(sorted.join('\n')).digest('hex').slice(0, 16);
}

/**
 * A fingerprint of what this person may read of a layer: the share's area limit, whether they see only their own rows
 * (and whose), and the parents an area-limited table is read through. A delta only reports rows that CHANGED, so a row
 * that left the person's reach (an area tightened, own-rows-only switched on, the share narrowed) never comes back as a
 * delete. A client that keeps a copy asks for this value (`?access=fingerprint`), stores it with its cursor, and reads
 * the layer whole when it differs. Nothing else goes in: a change to anything else must not force a full read.
 */
/**
 * The area as text, with the parts of a collection sorted: several area shares reach us in whatever order the query
 * returned them, and the same reach must always give the same text.
 */
function stableGeoLimit(limit: unknown): string {
  const g = limit as { type?: unknown; geometries?: unknown } | null;
  if (g && g.type === 'GeometryCollection' && Array.isArray(g.geometries)) {
    const parts = g.geometries.map((x) => stableGeoLimit(x)).sort();
    return JSON.stringify({ type: 'GeometryCollection', geometries: parts });
  }
  return JSON.stringify(limit);
}

export function accessFingerprint(scope: {
  geoLimit?: unknown;
  ownRowsUserId?: string;
  parentIds?: readonly string[];
}): string {
  const parts = [
    scope.geoLimit === undefined ? '' : stableGeoLimit(scope.geoLimit),
    scope.ownRowsUserId === undefined ? 'all' : `own:${scope.ownRowsUserId.toLowerCase()}`,
    scope.parentIds === undefined ? '' : parentClipFingerprint(scope.parentIds),
  ];
  return createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16);
}

/**
 * The code a read refusal carries: `layer_not_readable` on a 403 (this person may no longer read the layer) and
 * `layer_not_found` on a 404 (it is gone). Other errors, and refusals that already carry a code, pass as they were.
 */
export function tagLayerRefusal(e: unknown): unknown {
  if (e instanceof ForbiddenException || e instanceof NotFoundException) {
    const r = e.getResponse();
    const body = typeof r === 'string' ? { message: r } : (r as Record<string, unknown>);
    if (typeof body.code === 'string') return e;
    const code = e instanceof ForbiddenException ? 'layer_not_readable' : 'layer_not_found';
    return e instanceof ForbiddenException
      ? new ForbiddenException({ ...body, code })
      : new NotFoundException({ ...body, code });
  }
  return e;
}
