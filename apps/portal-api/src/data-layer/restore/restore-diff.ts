// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Restore to a time, slice 1: the read-only diff. Given a layer and a
// period (from, to], it finds the records that were written in that
// period and says what the matching edits did to each one: deleted,
// added, changed (which fields) or moved. Nothing is written.
//
// Design: plan/restore-to-a-time/design.md (sections 13 and 14).
//
// Terms, per record:
//   mistaken edits  the versions written in the period that match the
//                   filters (person, and so on)
//   before          the version just before the first mistaken edit
//   last            the last mistaken edit
//   head            the current version
// "Changed" fields are the fields whose value in `last` differs from
// `before`. A record whose net effect is nothing (edited, then edited
// back) is left out.

import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

export const RESTORE_KINDS = ['deleted', 'added', 'changed', 'moved', 'unknown_before'] as const;
export type RestoreKind = (typeof RESTORE_KINDS)[number];

/** Most records one search may match before the person must narrow it. */
export const RESTORE_CANDIDATE_CAP = 20_000;
/** Longest period one search covers, in days. */
export const RESTORE_MAX_PERIOD_DAYS = 31;
/** Longest a search may run before the person is told to narrow it, in ms. */
export const RESTORE_STATEMENT_TIMEOUT_MS = 15_000;
/** Most rows one list page returns. */
export const RESTORE_PAGE_MAX = 500;

export type RestoreFilters = {
  /** Start of the period (exclusive): edits after this instant. */
  from: Date;
  /** End of the period (inclusive). */
  to: Date;
  /** Only edits written by this person (user id). */
  editor?: string;
  kinds?: RestoreKind[];
  /** Only records where one of these fields was changed. */
  field?: string;
  /** Area as a GeoJSON polygon or multipolygon, longitude/latitude. */
  area?: unknown;
  /** Area as west,south,east,north. Ignored when `area` is given. */
  bbox?: [number, number, number, number];
  /** Records with no location pass an area filter only when true. */
  includeNoLocation?: boolean;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(v: string): boolean {
  return UUID_RE.test(v);
}

/** Validates the parts of a filter that are not covered by the DTO. */
export function checkFilters(f: RestoreFilters): void {
  if (!Number.isFinite(f.from.getTime()) || !Number.isFinite(f.to.getTime())) {
    throw new BadRequestException('from and to must be timestamps, e.g. 2026-12-16T10:30:00Z.');
  }
  if (f.from.getTime() >= f.to.getTime()) {
    throw new BadRequestException('The period must end after it starts.');
  }
  if (f.to.getTime() - f.from.getTime() > RESTORE_MAX_PERIOD_DAYS * 24 * 3600 * 1000) {
    throw new BadRequestException(
      `The period can be at most ${RESTORE_MAX_PERIOD_DAYS} days. Pick a shorter one.`,
    );
  }
  if (f.editor !== undefined && !isUuid(f.editor)) {
    throw new BadRequestException('editor must be a user id.');
  }
  if (f.bbox) {
    const [w, s, e, n] = f.bbox;
    if (![w, s, e, n].every(Number.isFinite) || w < -180 || e > 180 || s < -90 || n > 90 || s > n) {
      throw new BadRequestException('bbox must be west,south,east,north in degrees.');
    }
  }
  if (f.area !== undefined) {
    const a = f.area as { type?: unknown; coordinates?: unknown };
    if (
      !a ||
      (a.type !== 'Polygon' && a.type !== 'MultiPolygon') ||
      !Array.isArray(a.coordinates)
    ) {
      throw new BadRequestException('area must be a GeoJSON Polygon or MultiPolygon.');
    }
    if (JSON.stringify(a).length > 200_000) {
      throw new BadRequestException('The area is too detailed. Draw a simpler shape.');
    }
    if (!areaReadable(a.type, a.coordinates)) {
      throw new BadRequestException('The area could not be read. Draw it again.');
    }
  }
}

/** Every position is [longitude, latitude] in range, and every ring closes on at least 4 positions. */
function areaReadable(type: string, coordinates: unknown[]): boolean {
  const position = (p: unknown): boolean =>
    Array.isArray(p) &&
    p.length >= 2 &&
    typeof p[0] === 'number' &&
    typeof p[1] === 'number' &&
    Number.isFinite(p[0]) &&
    Number.isFinite(p[1]) &&
    Math.abs(p[0]) <= 180 &&
    Math.abs(p[1]) <= 90;
  const ring = (r: unknown): boolean => {
    if (!Array.isArray(r) || r.length < 4 || !r.every(position)) return false;
    const a = r[0] as number[];
    const b = r[r.length - 1] as number[];
    return a[0] === b[0] && a[1] === b[1];
  };
  const polygon = (p: unknown): boolean => Array.isArray(p) && p.length > 0 && p.every(ring);
  return type === 'Polygon'
    ? polygon(coordinates)
    : coordinates.length > 0 && coordinates.every(polygon);
}

/** SQL for the area test on a pair of geometries, or null when no area filter. */
export function areaTest(
  f: RestoreFilters,
  oldGeom: Prisma.Sql,
  newGeom: Prisma.Sql,
): Prisma.Sql | null {
  let shape: Prisma.Sql;
  if (f.area !== undefined) {
    shape = Prisma.sql`ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON(${JSON.stringify(f.area)}), 4326))`;
  } else if (f.bbox) {
    shape = Prisma.sql`ST_MakeEnvelope(${f.bbox[0]}, ${f.bbox[1]}, ${f.bbox[2]}, ${f.bbox[3]}, 4326)`;
  } else {
    return null;
  }
  const hit = Prisma.sql`(ST_Intersects(${oldGeom}, ${shape}) OR ST_Intersects(${newGeom}, ${shape}))`;
  return f.includeNoLocation === true
    ? Prisma.sql`(${hit} OR (${oldGeom} IS NULL AND ${newGeom} IS NULL))`
    : hit;
}

/**
 * Only the layer owner and organisation admins reach this (v1), and they
 * see every field, so `changedFields` may name any field. If the rule is
 * ever widened, the field names and the old and new values have to go
 * through the layer's field visibility, and rows through the row scope,
 * the way plan/restore-to-a-time/design.md 14.5 says for tiles.
 *
 * The shared query: one row per record the mistaken edits changed, with
 * what they did. Everything else (list, counts) is built on this.
 *
 * The scan starts from the observation log filtered by `tx_time`, which
 * is the partition key, so its cost follows the edits in the period and
 * not the size of the layer. `before` and `head` are one indexed lookup
 * per candidate record.
 */
export function diffSql(scope: string, f: RestoreFilters): Prisma.Sql {
  const editorClause =
    f.editor !== undefined ? Prisma.sql`AND o.author_sub = ${f.editor}` : Prisma.empty;
  const area = areaTest(f, Prisma.sql`d.old_geom`, Prisma.sql`d.new_geom`);
  const where: Prisma.Sql[] = [Prisma.sql`d.kind <> 'none'`];
  if (f.kinds && f.kinds.length > 0) {
    where.push(Prisma.sql`d.kind = ANY(${f.kinds}::text[])`);
  }
  if (f.field !== undefined) where.push(Prisma.sql`${f.field} = ANY(d.changed_fields)`);
  if (area) where.push(area);
  return Prisma.sql`
    WITH mine AS (
      SELECT o.id, o.entity, o.valid_from, o.tx_time, o.kind, o.author_sub, o.attrs, o.geom
      FROM observation o
      WHERE o.scope = ${scope}
        AND o.tx_time > ${f.from} AND o.tx_time <= ${f.to}
        AND o.kind IN ('create', 'update', 'delete')
        ${editorClause}
    ),
    agg AS (
      SELECT entity,
             min(tx_time) AS first_tx,
             count(*)::int AS edit_count,
             bool_or(kind = 'create') AS has_create,
             array_agg(DISTINCT author_sub) AS editors
      FROM mine GROUP BY entity
    ),
    lastv AS (
      SELECT DISTINCT ON (entity) entity, id, tx_time, kind, attrs, geom
      FROM mine ORDER BY entity, valid_from DESC, tx_time DESC, id DESC
    ),
    diff AS (
      SELECT a.entity, a.first_tx, a.edit_count, a.editors,
             l.id AS last_obs, l.tx_time AS last_tx, l.kind AS last_kind,
             b.id AS before_obs,
             h.id AS head_obs, h.author_sub AS head_author,
             b.geom AS old_geom,
             CASE WHEN l.kind = 'delete' THEN NULL ELSE l.geom END AS new_geom,
             ch.fields AS changed_fields,
             (b.geom IS DISTINCT FROM (CASE WHEN l.kind = 'delete' THEN NULL ELSE l.geom END)) AS geometry_changed,
             CASE
               -- No version before the first matching edit, and the matching
               -- edits do not include the create: the earlier history was not
               -- kept (retention), so nothing can be said about the record.
               WHEN b.id IS NULL AND NOT a.has_create THEN 'unknown_before'
               WHEN l.kind = 'delete' THEN
                 CASE WHEN b.id IS NULL OR b.kind = 'delete' THEN 'none' ELSE 'deleted' END
               WHEN b.id IS NULL OR b.kind = 'delete' THEN
                 CASE WHEN h.kind = 'delete' THEN 'none' ELSE 'added' END
               WHEN cardinality(ch.fields) > 0 THEN 'changed'
               WHEN b.geom IS DISTINCT FROM l.geom THEN 'moved'
               ELSE 'none'
             END AS kind
      FROM agg a
      JOIN lastv l ON l.entity = a.entity
      LEFT JOIN LATERAL (
        SELECT o.id, o.kind, o.attrs, o.geom FROM observation o
        WHERE o.scope = ${scope} AND o.entity = a.entity AND o.tx_time < a.first_tx
        ORDER BY o.valid_from DESC, o.tx_time DESC, o.id DESC LIMIT 1
      ) b ON true
      LEFT JOIN LATERAL (
        SELECT o.id, o.kind, o.author_sub FROM observation o
        WHERE o.scope = ${scope} AND o.entity = a.entity
        ORDER BY o.valid_from DESC, o.tx_time DESC, o.id DESC LIMIT 1
      ) h ON true
      CROSS JOIN LATERAL (
        SELECT COALESCE(array_agg(k ORDER BY k), '{}'::text[]) AS fields
        FROM jsonb_object_keys(COALESCE(l.attrs, '{}'::jsonb) || COALESCE(b.attrs, '{}'::jsonb)) AS k
        WHERE l.kind <> 'delete'
          AND (l.attrs -> k) IS DISTINCT FROM (b.attrs -> k)
      ) ch
    )
    SELECT d.* FROM diff d
    WHERE ${Prisma.join(where, ' AND ')}
  `;
}

/** Counts of candidate records, capped, to refuse an unbounded search early. */
export function candidateCountSql(scope: string, f: RestoreFilters): Prisma.Sql {
  const editorClause =
    f.editor !== undefined ? Prisma.sql`AND o.author_sub = ${f.editor}` : Prisma.empty;
  return Prisma.sql`
    SELECT count(*)::int AS n FROM (
      SELECT DISTINCT o.entity FROM observation o
      WHERE o.scope = ${scope}
        AND o.tx_time > ${f.from} AND o.tx_time <= ${f.to}
        AND o.kind IN ('create', 'update', 'delete')
        ${editorClause}
      LIMIT ${RESTORE_CANDIDATE_CAP + 1}
    ) c
  `;
}
