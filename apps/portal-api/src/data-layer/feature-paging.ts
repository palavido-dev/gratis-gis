// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

/**
 * Query-parameter handling for the keyset-paginated feature reads
 * (#220). Shared by the authenticated controller and its public
 * mirror: two copies of this validation would drift, and the pair that
 * drifted would be the security-relevant one.
 */

/** Largest page a caller may request. The engine clamps to 50 000
 *  internally; rejecting loudly above that is better than silently
 *  handing back fewer rows than were asked for, which a client would
 *  reasonably read as end-of-data. */
export const MAX_PAGE_SIZE = 50_000;
export const DEFAULT_PAGE_SIZE = 1000;

/** Shape of a stable feature / cursor id: a UUID. */
const CURSOR_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface FeaturePaging {
  pageSize: number;
  after: string | null;
}

/**
 * Decide whether a request is a paged read, and validate it if so.
 * Returns null when the caller asked for neither `limit` nor `cursor`,
 * meaning "serve the historical whole-collection response".
 *
 * A malformed limit is refused rather than defaulted. `limit=abc`
 * quietly returning an entire 1.4M-feature layer is exactly the
 * behaviour that made the un-paged endpoint dangerous: the caller
 * believes it is holding a bounded read and finds out otherwise in
 * production.
 */
/**
 * When GRATIS_FEATURE_QUERY_PAGE=required, an unpaged feature read is
 * refused instead of streamed. Unset keeps the historical full stream.
 * The csv and geoparquet routes remain the full export.
 */
export function unpagedFeatureReadAllowed(
  raw = process.env.GRATIS_FEATURE_QUERY_PAGE,
): boolean {
  return raw !== 'required';
}

/** Bounds on one unpaged feature stream. `null` means no bound. */
export interface FeatureStreamBudget {
  maxBytes: number | null;
  maxMs: number | null;
}

/** Defaults for an anonymous (public) unpaged read. */
export const PUBLIC_FEATURE_STREAM_BYTES = 64 * 1024 * 1024;
export const PUBLIC_FEATURE_STREAM_MS = 60_000;

/** `undefined` when unset or malformed, `null` for `0` (no bound). */
function readBound(raw: string | undefined): number | null | undefined {
  const text = raw?.trim();
  if (text === undefined || text === '') return undefined;
  if (text === '0') return null;
  if (!/^\d+$/.test(text)) return undefined;
  const n = Number(text);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/**
 * Bound for one audience.
 *
 * Signed-in: GRATIS_FEATURE_QUERY_MAX_<X>, unbounded when unset.
 *
 * Public: GRATIS_PUBLIC_FEATURE_QUERY_MAX_<X> sets it outright (`0`
 * lifts it). Without that, the public bound is the default or the
 * shared setting, whichever is smaller, so tightening the signed-in
 * limit tightens the public one too but loosening it never loosens
 * the anonymous one.
 */
function audienceBound(
  audience: 'public' | 'signed-in',
  suffix: 'BYTES' | 'MS',
  fallback: number,
  env: NodeJS.ProcessEnv,
): number | null {
  const shared = readBound(env[`GRATIS_FEATURE_QUERY_MAX_${suffix}`]);
  if (audience === 'signed-in') return shared === undefined ? null : shared;
  const own = readBound(env[`GRATIS_PUBLIC_FEATURE_QUERY_MAX_${suffix}`]);
  if (own !== undefined) return own;
  return typeof shared === 'number' ? Math.min(fallback, shared) : fallback;
}

/**
 * Byte and time bounds for an unpaged feature stream (a read with
 * neither `limit` nor `cursor`). Unset, an anonymous read on the public
 * routes stops at 64 MiB or 60 seconds, and a signed-in read is not
 * bounded, because the portal's own editor and data-layer views still
 * load some layers whole. Paged reads and the csv and geoparquet
 * exports never use this.
 */
export function featureStreamBudget(
  audience: 'public' | 'signed-in',
  env: NodeJS.ProcessEnv = process.env,
): FeatureStreamBudget {
  return {
    maxBytes: audienceBound(audience, 'BYTES', PUBLIC_FEATURE_STREAM_BYTES, env),
    maxMs: audienceBound(audience, 'MS', PUBLIC_FEATURE_STREAM_MS, env),
  };
}

export const FEATURE_BUDGET_MESSAGE =
  'This layer is larger than an unpaged read may return. Pass limit and cursor, or download the csv or geoparquet export.';

export function parsePagingParams(
  limit: string | undefined,
  cursor: string | undefined,
): FeaturePaging | null {
  if (limit === undefined && cursor === undefined) return null;

  let pageSize = DEFAULT_PAGE_SIZE;
  if (limit !== undefined) {
    const n = Number(limit);
    if (!Number.isInteger(n) || n < 1 || n > MAX_PAGE_SIZE) {
      throw new BadRequestException(
        `Limit must be a whole number between 1 and ${MAX_PAGE_SIZE}.`,
      );
    }
    pageSize = n;
  }

  let after: string | null = null;
  if (cursor !== undefined && cursor !== '') {
    // The cursor is cast through ::uuid in the engine's SQL. Checking
    // the shape here turns a database error into a clear message.
    if (!CURSOR_SHAPE.test(cursor)) {
      throw new BadRequestException(
        'That page marker is not valid. Start the read again without a page marker.',
      );
    }
    after = cursor;
  }

  return { pageSize, after };
}
