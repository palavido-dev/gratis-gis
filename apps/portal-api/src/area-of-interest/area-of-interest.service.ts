// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  GoneException,
  NotFoundException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';

import { Prisma } from '@prisma/client';

import { validateGeoJson } from '../common/geometry-validation.js';
import { currentHost } from '../common/tenant-host.js';
import { isMultiTenant } from '../common/tenancy.js';
import {
  currentTenant,
  runAsOrg,
  runAsSystem,
  tenantOrgId,
} from '../common/tenant-context.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { parseAreaInput, parseAreaId, parseAreaItemId } from './area-input.js';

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
 * Whole-table ceilings, for rows that carry no org (single mode). A row
 * on a many-org install is held to its own org's ceilings below instead,
 * so the orgs cannot stop each other by filling the table. Past either one a new shape is refused with
 * a 503; a shape already stored is still served. Override with
 * AOI_MAX_ROWS and AOI_MAX_BYTES.
 */
export const DEFAULT_MAX_ROWS = 50_000;
export const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;

/**
 * Per-org ceilings (many-org mode). One org's public map, however it is
 * hammered, can fill only its own share, so What's Here keeps working
 * for every other org. A shape the org already holds always passes.
 * Override with AOI_MAX_ROWS_PER_ORG and AOI_MAX_BYTES_PER_ORG.
 */
export const DEFAULT_MAX_ROWS_PER_ORG = 5_000;
export const DEFAULT_MAX_BYTES_PER_ORG = 32 * 1024 * 1024;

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
 * row however many people screen it. In many-org mode the org is part
 * of the hash, so two orgs drawing the same shape hold two rows. A row
 * holds a shape and the org it counts against, and nothing else: no
 * feature data, no owner. Registering one reveals nothing, and a read
 * that names one still runs under the caller's own access to each layer.
 *
 * Which org: a signed-in caller's own. An anonymous caller on an org's
 * own address, that address's org. Otherwise the org of the public
 * item the request names (`itemId`), which must be public and live.
 * Single mode tags nothing.
 */
@Injectable()
export class AreaOfInterestService {
  private readonly log = new Logger(AreaOfInterestService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Run `fn` as `orgId` when the caller is not already stamped as an
   * org (a signed-out caller). The area rows are locked to the org they
   * count against, so a signed-out write or read of one has to name it.
   * Keep `fn` to the area table alone: it runs with that org's full
   * member visibility, which a signed-out caller must not borrow for
   * anything wider.
   */
  private asOrg<T>(orgId: string, fn: () => T): T {
    if (tenantOrgId(currentTenant()) !== undefined) return fn();
    return runAsOrg(orgId, fn);
  }

  /**
   * The org of a public, live map, app, dashboard or data layer, or
   * undefined. Many-org mode only. Only these types: a stranger may
   * name a public item to say which org an area is for, and the types
   * a What's Here screen is shown on are the ones that make sense.
   */
  private async publicOrgOf(itemId: string | undefined): Promise<string | undefined> {
    if (!isMultiTenant() || itemId === undefined) return undefined;
    const item = await this.prisma.item.findFirst({
      where: {
        id: itemId,
        access: 'public',
        deletedAt: null,
        type: { in: ['map', 'web_app', 'dashboard', 'data_layer'] },
      },
      select: { orgId: true },
    });
    return item?.orgId;
  }

  /** The org a new shape counts against; null when rows carry none (single mode). */
  private async orgForNewShape(itemId: string | undefined): Promise<string | null> {
    if (!isMultiTenant()) return null;
    const own = tenantOrgId(currentTenant());
    if (own !== undefined) return own;
    const host = currentHost();
    if (host !== undefined) return host.orgId;
    if (itemId === undefined) {
      throw new BadRequestException(
        'Send itemId: the id of the public map or app this area is for.',
      );
    }
    const orgId = await this.publicOrgOf(itemId);
    if (orgId === undefined) throw new NotFoundException('That map is not public.');
    return orgId;
  }

  async register(body: unknown): Promise<ResolvedArea> {
    const { geometry, distanceMeters, excludeGeometry } = parseAreaInput(body);
    const orgId = await this.orgForNewShape(parseAreaItemId(body));
    validateGeoJson(geometry);
    if (excludeGeometry) validateGeoJson(excludeGeometry);
    const json = JSON.stringify(geometry);
    const excludeJson = excludeGeometry ? JSON.stringify(excludeGeometry) : null;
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
      ), aoi0 AS (
        SELECT CASE WHEN ${distanceMeters}::double precision > 0
          THEN ST_Buffer(g::geography, ${distanceMeters}::double precision, 'quad_segs=16')::geometry
          ELSE g
        END AS g0
        FROM src
      ), aoi AS (
        -- A shape to cut out (the smaller travel times): makes the rings
        -- of a travel time separate bands that add up to the largest.
        SELECT CASE WHEN ${excludeJson}::text IS NULL THEN g0
          ELSE ST_Difference(
            g0,
            ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON(${excludeJson}::text), 4326))
          )
        END AS g
        FROM aoi0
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
    // The org is part of the hash, so one org cannot name (or keep
    // alive) another org's row, and each org's copy counts for itself.
    const id = createHash('sha256')
      .update(orgId === null ? row.geojson : `${orgId}\n${row.geojson}`)
      .digest('hex')
      .slice(0, 32);
    const squareMeters = Number(row.m2 ?? 0);
    const geojson = row.geojson;
    const anonymous = tenantOrgId(currentTenant()) === undefined;
    const store = async (): Promise<void> => {
      await this.assertRoom(id, orgId, anonymous);
      await this.prisma.$executeRaw`
        WITH g AS (
          SELECT ST_SetSRID(ST_GeomFromGeoJSON(${geojson}::text), 4326) AS geom
        )
        INSERT INTO area_of_interest (id, org_id, geom, square_meters, bytes)
        SELECT ${id}, ${orgId}::uuid, geom, ${squareMeters}, pg_column_size(geom)
        FROM g
        ON CONFLICT (id) DO UPDATE SET last_used_at = now()
      `;
    };
    // An anonymous caller is not stamped as any org; the row is locked
    // to the org it counts against, so write it as that org.
    await (orgId === null ? store() : this.asOrg(orgId, store));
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
    // Expiry is install-wide work (it covers every org's rows, and
    // rows from before the table carried an org), so it runs as system.
    return runAsSystem('aoi-prune', async () => await this.prisma.$executeRaw`
      DELETE FROM area_of_interest
      WHERE last_used_at < ${new Date(now - UNUSED_TTL_MS)}
         OR (last_used_at = created_at
             AND created_at < ${new Date(now - NEVER_READ_TTL_MS)})
    `);
  }

  /** Drop one org's expired rows, so its own ceiling frees up first. */
  private async pruneOrg(orgId: string): Promise<void> {
    const now = Date.now();
    await this.prisma.$executeRaw`
      DELETE FROM area_of_interest
      WHERE org_id = ${orgId}::uuid
        AND (last_used_at < ${new Date(now - UNUSED_TTL_MS)}
             OR (last_used_at = created_at
                 AND created_at < ${new Date(now - NEVER_READ_TTL_MS)}))
    `;
  }

  /**
   * Refuse a new shape when the table, or this org's share of it, is at
   * its ceiling. A shape that is already stored costs nothing, so it
   * always passes. When full, prune first: expired rows are the usual
   * reason. The org check comes first, so an org that has filled its
   * own share is told so, and is not blamed on the table.
   */
  private async assertRoom(id: string, orgId: string | null, anonymous: boolean): Promise<void> {
    if (orgId !== null) {
      await this.assertOrgRoom(id, orgId, anonymous);
      // A row with an org is bounded by that org's own ceiling, so it
      // is not also held to the install-wide one: ten orgs filling
      // their shares must not stop every org. The install-wide ceiling
      // is for rows with no org (single mode).
      return;
    }
    const maxRows = envLimit('AOI_MAX_ROWS', DEFAULT_MAX_ROWS);
    const maxBytes = envLimit('AOI_MAX_BYTES', DEFAULT_MAX_BYTES);
    // The whole table, every org: system work.
    const full = () =>
      runAsSystem('aoi-room', async () => {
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
      });
    if (!(await full())) return;
    await this.prune();
    if (!(await full())) return;
    this.log.warn('area_of_interest is at its ceiling; refusing a new shape');
    throw new ServiceUnavailableException(
      'Areas cannot be saved right now. Try again in a few minutes.',
    );
  }

  private async assertOrgRoom(id: string, orgId: string, anonymous: boolean): Promise<void> {
    // A signed-out caller may use half of the org's room, so a stranger
    // who names the org's public map cannot starve its own members.
    const share = anonymous ? 0.5 : 1;
    const maxRows = Math.floor(envLimit('AOI_MAX_ROWS_PER_ORG', DEFAULT_MAX_ROWS_PER_ORG) * share);
    const maxBytes = Math.floor(envLimit('AOI_MAX_BYTES_PER_ORG', DEFAULT_MAX_BYTES_PER_ORG) * share);
    const full = async () => {
      const [r] = await this.prisma.$queryRaw<
        Array<{ present: boolean; n: number; bytes: number }>
      >`
        SELECT bool_or(id = ${id}) AS present,
               count(*)::int AS n,
               coalesce(sum(bytes), 0)::float8 AS bytes
        FROM area_of_interest
        WHERE org_id = ${orgId}::uuid
      `;
      if (r?.present) return false;
      return (r?.n ?? 0) >= maxRows || (r?.bytes ?? 0) >= maxBytes;
    };
    if (!(await full())) return;
    await this.pruneOrg(orgId);
    if (!(await full())) return;
    this.log.warn(`area_of_interest is at its ceiling for org ${orgId}; refusing a new shape`);
    throw new ServiceUnavailableException(
      'This organization has saved as many areas as it can for now. Try again in a few minutes.',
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
    // Many-org mode: the area must belong to the org the caller is
    // acting for. Another org's id reads as expired.
    const orgId = isMultiTenant() ? (tenantOrgId(currentTenant()) ?? null) : undefined;
    if (orgId === null) throw new GoneException('This area has expired. Pick it again.');
    const orgMatch = orgId === undefined ? Prisma.empty : Prisma.sql`AND org_id = ${orgId}::uuid`;
    // Mark the row used only when that is news: the first read, or the
    // last mark is over an hour old. Every layer of a What's Here
    // screen reads the same area, and an indexed column cannot take a
    // HOT update, so marking on each read would be a write per layer
    // per pan. An hour is far inside both expiry windows.
    const [hit] = await this.prisma.$queryRaw<Array<{ n: number }>>`
      WITH hit AS (
        SELECT id FROM area_of_interest WHERE id = ${id} ${orgMatch}
      ), mark AS (
        UPDATE area_of_interest SET last_used_at = now()
        WHERE id = ${id} ${orgMatch}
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

  /**
   * Check an `?area=` id for a read and mark it used, and for a signed-out
   * reader on a many-org install also hand back the area's shape and size.
   *
   * A signed-in reader is stamped as their org and the area is theirs, so
   * this is `touch`. A signed-out reader is stamped as none, which the lock
   * shows no area rows, and the layer they read may belong to another org
   * than the map (a public map of one org can show another's public layer).
   * So the area's own org is looked up from its id (a system read of one
   * column; the id is a 128 bit hash over the org and the shape, so it
   * cannot be guessed), the row is touched and read as that org, and
   * nothing else runs as that org. The caller passes the shape to the
   * engine instead of having the engine read the table.
   */
  async resolve(
    raw: unknown,
  ): Promise<{ id: string; geometry?: string; squareMeters?: number } | undefined> {
    const id = parseAreaId(raw);
    if (id === undefined) return undefined;
    if (!isMultiTenant() || tenantOrgId(currentTenant()) !== undefined) {
      return { id: (await this.touch(id))! };
    }
    const [owner] = await runAsSystem('aoi-org', async () =>
      await this.prisma.$queryRaw<Array<{ org: string | null }>>`
        SELECT org_id::text AS org FROM area_of_interest WHERE id = ${id}
      `,
    );
    if (!owner?.org) throw new GoneException('This area has expired. Pick it again.');
    return runAsOrg(owner.org, async () => {
      await this.touch(id);
      const [r] = await this.prisma.$queryRaw<
        Array<{ g: string | null; m2: number | null }>
      >`
        SELECT ST_AsGeoJSON(geom, 7) AS g, square_meters AS m2
        FROM area_of_interest WHERE id = ${id}
      `;
      if (!r?.g) throw new GoneException('This area has expired. Pick it again.');
      return { id, geometry: r.g, squareMeters: Number(r.m2 ?? 0) };
    });
  }
}
