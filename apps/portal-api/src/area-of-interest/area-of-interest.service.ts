// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  GoneException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';

import { validateGeoJson } from '../common/geometry-validation.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { parseAreaInput, parseAreaId } from './area-input.js';

/** Rows nobody has used for this long go on the next registration. */
const UNUSED_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A row that was registered and never read back (never touched, never
 * registered a second time) goes much sooner. A real screen reads its
 * area within seconds of registering it, and a client whose row is gone
 * gets a 410 and registers again, so waiting a week buys nothing.
 */
export const NEVER_READ_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * Whole-table ceilings. The table has no org id, so nobody's storage
 * limit counts it. These keep it from filling the shared database
 * whatever a caller does. Past either one a new shape is refused with
 * a 503; a shape already stored is still served. Override with
 * AOI_MAX_ROWS and AOI_MAX_BYTES.
 */
export const DEFAULT_MAX_ROWS = 50_000;
export const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;

function envLimit(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export interface ResolvedArea {
  /** Name for this area on the aggregate reads (`?area=`). */
  id: string;
  /** The area as the reads use it: unioned, made valid, buffered. */
  geometry: Record<string, unknown>;
  /** Ground area in square meters. 0 for a point or a line. */
  squareMeters: number;
  bbox: [number, number, number, number];
}

/**
 * Areas of interest for What's Here (#796).
 *
 * A screen asks the same area of eight or twelve layers, again on
 * every edit. Sending the polygon with each read would put up to
 * 256 KiB in every URL, which proxies refuse long before that, and
 * would mean the public (GET only) aggregate mirror could not take
 * part. So the area is resolved once here: picked features unioned,
 * the shape made valid, the distance applied on the geography so it
 * is true meters. The reads then name it by id.
 *
 * The id is a hash of the resolved geometry, so the same area is one
 * row however many people screen it. A row holds a shape and nothing
 * else: no feature data, no owner, no org. Registering one reveals
 * nothing, and a read that names one still runs under the caller's
 * own access to each layer.
 */
@Injectable()
export class AreaOfInterestService {
  private readonly log = new Logger(AreaOfInterestService.name);

  constructor(private readonly prisma: PrismaService) {}

  async register(body: unknown): Promise<ResolvedArea> {
    const { geometry, distanceMeters } = parseAreaInput(body);
    validateGeoJson(geometry);
    const json = JSON.stringify(geometry);
    // ST_UnaryUnion merges picked parcels into one shape, so a
    // feature touching two of them is counted once and shared edges
    // do not double the area. ST_MakeValid first, because a drawn
    // shape that crosses itself is the common case, not the edge
    // case, and an invalid polygon makes the later ST_Intersection
    // throw. Seven decimals is about a centimeter. Sixteen segments
    // per quarter circle keeps a buffered point within 0.2% of a true
    // circle's area; the default eight is 0.6% short.
    const rows = await this.prisma.$queryRaw<
      Array<{
        geojson: string | null;
        m2: number | null;
        w: number | null;
        s: number | null;
        e: number | null;
        n: number | null;
        empty: boolean | null;
      }>
    >`
      WITH src AS (
        SELECT ST_UnaryUnion(
          ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON(${json}::text), 4326))
        ) AS g
      ), aoi AS (
        SELECT CASE WHEN ${distanceMeters}::double precision > 0
          THEN ST_Buffer(g::geography, ${distanceMeters}::double precision, 'quad_segs=16')::geometry
          ELSE g
        END AS g
        FROM src
      )
      SELECT ST_AsGeoJSON(g, 7) AS geojson,
             ST_Area(g::geography) AS m2,
             ST_XMin(g) AS w, ST_YMin(g) AS s, ST_XMax(g) AS e, ST_YMax(g) AS n,
             ST_IsEmpty(g) AS empty
      FROM aoi
    `;
    const row = rows[0];
    if (!row || row.empty !== false || !row.geojson) {
      throw new BadRequestException(
        'That area is empty. Draw a shape, or set a distance around a point or line.',
      );
    }
    const resolved = JSON.parse(row.geojson) as Record<string, unknown>;
    // The resolved shape is what the reads intersect with, so it is
    // held to the same limits as any geometry a caller sends. A buffer
    // can add vertices; this keeps the stored row inside the bound.
    validateGeoJson(resolved);
    const id = createHash('sha256').update(row.geojson).digest('hex').slice(0, 32);
    const squareMeters = Number(row.m2 ?? 0);
    await this.assertRoom(id);
    await this.prisma.$executeRaw`
      INSERT INTO area_of_interest (id, geom, square_meters)
      VALUES (
        ${id},
        ST_SetSRID(ST_GeomFromGeoJSON(${row.geojson}::text), 4326),
        ${squareMeters}
      )
      ON CONFLICT (id) DO UPDATE SET last_used_at = now()
    `;
    // Prune here rather than adding a cron, the same way upload grants
    // are pruned on the next presign. Best effort: a failure leaves a
    // few stale rows for the next registration to clear.
    void this.prune().catch((e: unknown) =>
      this.log.warn(`area_of_interest prune failed: ${String(e)}`),
    );
    return {
      id,
      geometry: resolved,
      squareMeters,
      bbox: [Number(row.w), Number(row.s), Number(row.e), Number(row.n)],
    };
  }

  /** Drop rows past their time. Returns how many went. */
  async prune(): Promise<number> {
    const now = Date.now();
    return this.prisma.$executeRaw`
      DELETE FROM area_of_interest
      WHERE last_used_at < ${new Date(now - UNUSED_TTL_MS)}
         OR (last_used_at = created_at
             AND created_at < ${new Date(now - NEVER_READ_TTL_MS)})
    `;
  }

  /**
   * Refuse a new shape when the table is at its ceiling. A shape that
   * is already stored costs nothing, so it always passes. When full,
   * prune first: expired rows are the usual reason.
   */
  private async assertRoom(id: string): Promise<void> {
    const maxRows = envLimit('AOI_MAX_ROWS', DEFAULT_MAX_ROWS);
    const maxBytes = envLimit('AOI_MAX_BYTES', DEFAULT_MAX_BYTES);
    const full = async () => {
      const [r] = await this.prisma.$queryRaw<
        Array<{ present: boolean; n: number; bytes: number }>
      >`
        SELECT EXISTS (SELECT 1 FROM area_of_interest WHERE id = ${id}) AS present,
               count(*)::int AS n,
               coalesce(sum(pg_column_size(geom)), 0)::float8 AS bytes
        FROM area_of_interest
      `;
      if (r?.present) return false;
      return (r?.n ?? 0) >= maxRows || (r?.bytes ?? 0) >= maxBytes;
    };
    if (!(await full())) return;
    await this.prune();
    if (!(await full())) return;
    this.log.warn('area_of_interest is at its ceiling; refusing a new shape');
    throw new ServiceUnavailableException(
      'Areas cannot be saved right now. Try again in a few minutes.',
    );
  }

  /**
   * Check an `?area=` id before a read uses it, and mark it used.
   *
   * A read whose area row has gone would intersect with NULL, match
   * nothing, and report zero for every layer: a confident wrong
   * answer. 410 tells the client to register the shape again, which
   * it can, because it still holds the shape.
   */
  async touch(raw: unknown): Promise<string | undefined> {
    const id = parseAreaId(raw);
    if (id === undefined) return undefined;
    // Mark the row used only when that is news: the first read, or the
    // last mark is over an hour old. Every layer of a What's Here
    // screen reads the same area, and an indexed column cannot take a
    // HOT update, so marking on each read would be a write per layer
    // per pan. An hour is far inside both expiry windows.
    const [hit] = await this.prisma.$queryRaw<Array<{ n: number }>>`
      WITH hit AS (
        SELECT id FROM area_of_interest WHERE id = ${id}
      ), mark AS (
        UPDATE area_of_interest SET last_used_at = now()
        WHERE id = ${id}
          AND (last_used_at = created_at
               OR last_used_at < now() - interval '1 hour')
        RETURNING id
      )
      SELECT count(*)::int AS n FROM hit
    `;
    if (!hit || hit.n === 0) {
      throw new GoneException('This area has expired. Pick it again.');
    }
    return id;
  }
}
