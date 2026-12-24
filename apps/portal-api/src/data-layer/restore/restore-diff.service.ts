// SPDX-License-Identifier: AGPL-3.0-or-later
import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service.js';
import {
  RESTORE_CANDIDATE_CAP,
  RESTORE_PAGE_MAX,
  candidateCountSql,
  checkFilters,
  diffSql,
  isUuid,
  type RestoreFilters,
  type RestoreKind,
} from './restore-diff.js';

type DiffRow = {
  entity: string;
  kind: RestoreKind;
  changed_fields: string[];
  geometry_changed: boolean;
  first_tx: Date;
  last_tx: Date;
  edit_count: number;
  editors: string[];
  before_obs: string | null;
  last_obs: string;
  head_obs: string | null;
  head_author: string | null;
  loc: unknown;
  prev_loc: unknown;
};

export type RestorePerson = { id: string; name: string };

export type RestoreChange = {
  id: string;
  kind: RestoreKind;
  changedFields: string[];
  geometryChanged: boolean;
  firstEditAt: string;
  lastEditAt: string;
  editCount: number;
  editors: RestorePerson[];
  /** Other people who wrote a version of this record in the period. */
  alsoEditedBy: RestorePerson[];
  /** The record has a newer version than the last matching edit. */
  editedAfter: boolean;
  editedAfterBy: RestorePerson | null;
  beforeObservationId: string | null;
  lastObservationId: string;
  headObservationId: string | null;
  /** Where the record is (where it was, for a deleted one). */
  location: unknown;
  /** Where a moved record was. */
  previousLocation: unknown;
};

export type RestoreSession = {
  editor: RestorePerson;
  from: string;
  to: string;
  records: number;
  versions: number;
};

/** Edits by one person this close together count as one session. */
const SESSION_GAP_MS = 2 * 60 * 1000;

/**
 * Read-only queries behind "Restore to a time". Callers have already
 * checked that the person may restore this layer.
 */
@Injectable()
export class RestoreDiffService {
  constructor(private readonly prisma: PrismaService) {}

  private async guardSize(scope: string, f: RestoreFilters): Promise<void> {
    const r = await this.prisma.$queryRaw<Array<{ n: number }>>(candidateCountSql(scope, f));
    if ((r[0]?.n ?? 0) > RESTORE_CANDIDATE_CAP) {
      throw new HttpException(
        {
          code: 'RESTORE_TOO_MANY_CHANGES',
          message: `More than ${RESTORE_CANDIDATE_CAP.toLocaleString('en-US')} records were edited in this period. Narrow the period or pick a person first.`,
        },
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
  }

  private async people(orgId: string, subs: string[]): Promise<Map<string, RestorePerson>> {
    const ids = [...new Set(subs.filter(isUuid))];
    const out = new Map<string, RestorePerson>();
    if (ids.length > 0) {
      const rows = await this.prisma.user.findMany({
        where: { id: { in: ids }, orgId },
        select: { id: true, fullName: true, username: true },
      });
      for (const u of rows) out.set(u.id, { id: u.id, name: u.fullName || u.username });
    }
    for (const s of subs) if (!out.has(s)) out.set(s, { id: s, name: isUuid(s) ? 'Former user' : s });
    return out;
  }

  /** Counts by kind and by person, and how many are edited again. */
  async summary(orgId: string, scope: string, f: RestoreFilters) {
    checkFilters(f);
    await this.guardSize(scope, f);
    const base = diffSql(scope, f);
    const [kinds, editors, extra] = await Promise.all([
      this.prisma.$queryRaw<Array<{ kind: RestoreKind; n: number }>>(
        Prisma.sql`SELECT kind, count(*)::int AS n FROM (${base}) q GROUP BY kind`,
      ),
      this.prisma.$queryRaw<Array<{ editor: string; n: number }>>(
        Prisma.sql`SELECT e AS editor, count(*)::int AS n FROM (${base}) q, unnest(q.editors) AS e GROUP BY e ORDER BY n DESC LIMIT 200`,
      ),
      this.prisma.$queryRaw<Array<{ total: number; no_location: number; edited_after: number }>>(
        Prisma.sql`SELECT count(*)::int AS total,
                          count(*) FILTER (WHERE old_geom IS NULL AND new_geom IS NULL)::int AS no_location,
                          count(*) FILTER (WHERE head_obs IS DISTINCT FROM last_obs)::int AS edited_after
                   FROM (${base}) q`,
      ),
    ]);
    const names = await this.people(orgId, editors.map((e) => e.editor));
    const byKind: Record<RestoreKind, number> = { deleted: 0, added: 0, changed: 0, moved: 0 };
    for (const k of kinds) byKind[k.kind] = k.n;
    return {
      total: extra[0]?.total ?? 0,
      byKind,
      withoutLocation: extra[0]?.no_location ?? 0,
      editedAfter: extra[0]?.edited_after ?? 0,
      byEditor: editors.map((e) => ({ editor: names.get(e.editor)!, records: e.n })),
    };
  }

  /** One page of changed records, in record id order. */
  async changes(orgId: string, scope: string, f: RestoreFilters, page: { limit: number; after?: string }) {
    checkFilters(f);
    await this.guardSize(scope, f);
    const limit = Math.min(Math.max(1, Math.trunc(page.limit)), RESTORE_PAGE_MAX);
    if (page.after !== undefined && !isUuid(page.after)) {
      throw new HttpException({ message: 'after must be a record id.' }, HttpStatus.BAD_REQUEST);
    }
    const base = diffSql(scope, f);
    const after = page.after !== undefined ? Prisma.sql`WHERE q.entity > ${page.after}::uuid` : Prisma.empty;
    const rows = await this.prisma.$queryRaw<DiffRow[]>(Prisma.sql`
      SELECT q.entity::text AS entity, q.kind, q.changed_fields, q.geometry_changed,
             q.first_tx, q.last_tx, q.edit_count, q.editors,
             q.before_obs::text AS before_obs, q.last_obs::text AS last_obs,
             q.head_obs::text AS head_obs, q.head_author,
             CASE WHEN COALESCE(q.new_geom, q.old_geom) IS NULL THEN NULL
                  ELSE ST_AsGeoJSON(ST_PointOnSurface(COALESCE(q.new_geom, q.old_geom)))::jsonb END AS loc,
             CASE WHEN q.kind = 'moved' AND q.old_geom IS NOT NULL
                  THEN ST_AsGeoJSON(ST_PointOnSurface(q.old_geom))::jsonb ELSE NULL END AS prev_loc
      FROM (${base}) q
      ${after}
      ORDER BY q.entity
      LIMIT ${limit + 1}
    `);
    const more = rows.length > limit;
    const pageRows = more ? rows.slice(0, limit) : rows;
    const entities = pageRows.map((r) => r.entity);
    // Others who wrote a version of these records in the period.
    const others =
      entities.length === 0
        ? []
        : await this.prisma.$queryRaw<Array<{ entity: string; editors: string[] }>>(Prisma.sql`
            SELECT o.entity::text AS entity, array_agg(DISTINCT o.author_sub) AS editors
            FROM observation o
            WHERE o.scope = ${scope} AND o.entity = ANY(${entities}::uuid[])
              AND o.tx_time > ${f.from} AND o.tx_time <= ${f.to}
              AND o.kind IN ('create', 'update', 'delete')
            GROUP BY o.entity`);
    const othersBy = new Map(others.map((o) => [o.entity, o.editors]));
    const names = await this.people(orgId, [
      ...pageRows.flatMap((r) => [...r.editors, ...(r.head_author ? [r.head_author] : [])]),
      ...others.flatMap((o) => o.editors),
    ]);
    const items: RestoreChange[] = pageRows.map((r) => {
      const mine = new Set(r.editors);
      const editedAfter = r.head_obs !== null && r.head_obs !== r.last_obs;
      return {
        id: r.entity,
        kind: r.kind,
        changedFields: r.changed_fields,
        geometryChanged: r.geometry_changed,
        firstEditAt: new Date(r.first_tx).toISOString(),
        lastEditAt: new Date(r.last_tx).toISOString(),
        editCount: r.edit_count,
        editors: r.editors.map((e) => names.get(e)!),
        alsoEditedBy: (othersBy.get(r.entity) ?? []).filter((e) => !mine.has(e)).map((e) => names.get(e)!),
        editedAfter,
        editedAfterBy: editedAfter && r.head_author ? names.get(r.head_author) ?? null : null,
        beforeObservationId: r.before_obs,
        lastObservationId: r.last_obs,
        headObservationId: r.head_obs,
        location: r.loc,
        previousLocation: r.prev_loc,
      };
    });
    const last = items[items.length - 1];
    return { items, nextAfter: more && last ? last.id : null };
  }

  /** Busy stretches in the period: one person's edits close together. */
  async sessions(orgId: string, scope: string, f: Pick<RestoreFilters, 'from' | 'to'>): Promise<RestoreSession[]> {
    checkFilters({ ...f });
    const rows = await this.prisma.$queryRaw<
      Array<{ author_sub: string; minute: Date; versions: number; records: number }>
    >(Prisma.sql`
      SELECT o.author_sub, date_trunc('minute', o.tx_time) AS minute,
             count(*)::int AS versions, count(DISTINCT o.entity)::int AS records
      FROM observation o
      WHERE o.scope = ${scope} AND o.tx_time > ${f.from} AND o.tx_time <= ${f.to}
        AND o.kind IN ('create', 'update', 'delete')
      GROUP BY 1, 2 ORDER BY 1, 2
    `);
    // Minutes of one person that are within the gap join into one session.
    // `records` adds per-minute distinct counts, so a record edited in two
    // minutes of one session counts twice: it is a size hint, not a total.
    const out: Array<{ sub: string; from: number; to: number; records: number; versions: number }> = [];
    for (const r of rows) {
      const t = new Date(r.minute).getTime();
      const cur = out[out.length - 1];
      if (cur && cur.sub === r.author_sub && t - cur.to <= SESSION_GAP_MS) {
        cur.to = t;
        cur.records += r.records;
        cur.versions += r.versions;
      } else {
        out.push({ sub: r.author_sub, from: t, to: t, records: r.records, versions: r.versions });
      }
    }
    out.sort((a, b) => b.versions - a.versions);
    const top = out.slice(0, 200);
    const names = await this.people(orgId, top.map((s) => s.sub));
    return top.map((s) => ({
      editor: names.get(s.sub)!,
      from: new Date(s.from).toISOString(),
      to: new Date(s.to + 60_000).toISOString(),
      records: s.records,
      versions: s.versions,
    }));
  }
}
