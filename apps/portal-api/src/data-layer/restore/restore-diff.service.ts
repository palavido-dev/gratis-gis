// SPDX-License-Identifier: AGPL-3.0-or-later
import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service.js';
import { readV3Layers } from '../read-v3-layers.js';
import { pickNameField, recordName } from './restore-name.js';
import {
  RESTORE_CANDIDATE_CAP,
  RESTORE_PAGE_MAX,
  RESTORE_STATEMENT_TIMEOUT_MS,
  candidateCountSql,
  checkFilters,
  diffSql,
  isUuid,
  type RestoreFilters,
  type RestoreKind,
} from './restore-diff.js';

export type DiffRow = {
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
  /** Who wrote the newer version: a person, a restore, or the undo of one. */
  editedAfterVia: 'person' | 'restore' | 'undo' | null;
  beforeObservationId: string | null;
  lastObservationId: string;
  headObservationId: string | null;
  /** What the record is called (the layer's name, title or label field), or null when it has none. */
  name: string | null;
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

function tooMany(): HttpException {
  return new HttpException(
    {
      code: 'RESTORE_TOO_MANY_CHANGES',
      message: `Too many records were edited in this period to search at once (more than ${RESTORE_CANDIDATE_CAP.toLocaleString('en-US')}). Narrow the period or pick a person first.`,
    },
    HttpStatus.UNPROCESSABLE_ENTITY,
  );
}

/** Edits by one person this close together count as one session. */
const SESSION_GAP_MS = 2 * 60 * 1000;

/**
 * Read-only queries behind "Restore to a time". Callers have already
 * checked that the person may restore this layer.
 */
@Injectable()
export class RestoreDiffService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Runs the queries of one call in a transaction with a statement limit.
   * A search that runs past it, or that matches too many records, is
   * answered with a plain "narrow it down" 422, not a 500. A bad area
   * (shape the database cannot read) is a 400.
   */
  /** One statement with the statement limit; a timeout is the plain 422. */
  private async withLimit<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(RESTORE_STATEMENT_TIMEOUT_MS)}, true)`;
          return fn(tx);
        },
        { timeout: RESTORE_STATEMENT_TIMEOUT_MS + 5_000 },
      );
    } catch (e) {
      const text = `${(e as { code?: string }).code ?? ''} ${(e as Error).message ?? ''}`;
      if (
        /57014|P2028|statement timeout|canceling statement|Transaction already closed/i.test(text)
      )
        throw tooMany();
      throw e;
    }
  }

  private async limited<T>(
    scope: string,
    f: RestoreFilters,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(RESTORE_STATEMENT_TIMEOUT_MS)}, true)`;
          const r = await tx.$queryRaw<Array<{ n: number }>>(candidateCountSql(scope, f));
          if ((r[0]?.n ?? 0) > RESTORE_CANDIDATE_CAP) throw tooMany();
          return fn(tx);
        },
        // The count and the query each get the statement limit.
        { timeout: RESTORE_STATEMENT_TIMEOUT_MS * 2 + 5_000 },
      );
    } catch (e) {
      if (e instanceof HttpException) throw e;
      const text = `${(e as { code?: string }).code ?? ''} ${(e as Error).message ?? ''} ${JSON.stringify((e as { meta?: unknown }).meta ?? '')}`;
      if (
        /57014|P2028|statement timeout|canceling statement|Transaction already closed|expired transaction/i.test(
          text,
        )
      )
        throw tooMany();
      if (
        f.area !== undefined &&
        /22023|XX000|GEOS|geometry|GeoJSON|TopologyException/i.test(text)
      ) {
        throw new HttpException(
          { message: 'The area could not be read. Draw it again.' },
          HttpStatus.BAD_REQUEST,
        );
      }
      throw e;
    }
  }

  async people(orgId: string, subs: string[]): Promise<Map<string, RestorePerson>> {
    const ids = [...new Set(subs.filter(isUuid))];
    const out = new Map<string, RestorePerson>();
    if (ids.length > 0) {
      const rows = await this.prisma.user.findMany({
        where: { id: { in: ids }, orgId },
        select: { id: true, fullName: true, username: true },
      });
      for (const u of rows) out.set(u.id, { id: u.id, name: u.fullName || u.username });
    }
    for (const s of subs)
      if (!out.has(s)) out.set(s, { id: s, name: isUuid(s) ? 'Former user' : s });
    return out;
  }

  /** Counts by kind and by person, and how many are edited again. One pass over the diff. */
  async summary(orgId: string, scope: string, f: RestoreFilters) {
    checkFilters(f);
    const row = await this.limited(scope, f, async (tx) => {
      const r = await tx.$queryRaw<
        Array<{
          kinds: Record<string, number> | null;
          editors: Array<{ editor: string; n: number }>;
          total: number;
          no_location: number;
          edited_after: number;
        }>
      >(Prisma.sql`
        WITH q AS MATERIALIZED (${diffSql(scope, f)})
        SELECT
          (SELECT jsonb_object_agg(kind, n) FROM (SELECT kind, count(*)::int AS n FROM q GROUP BY kind) k) AS kinds,
          (SELECT COALESCE(jsonb_agg(jsonb_build_object('editor', e, 'n', n) ORDER BY n DESC), '[]'::jsonb)
             FROM (SELECT e, count(*)::int AS n FROM q, unnest(q.editors) AS e GROUP BY e ORDER BY n DESC LIMIT 200) x) AS editors,
          (SELECT count(*)::int FROM q) AS total,
          (SELECT count(*)::int FROM q WHERE old_geom IS NULL AND new_geom IS NULL) AS no_location,
          (SELECT count(*)::int FROM q WHERE head_obs IS DISTINCT FROM last_obs) AS edited_after
      `);
      return r[0]!;
    });
    const names = await this.people(
      orgId,
      row.editors.map((e) => e.editor),
    );
    const byKind: Record<RestoreKind, number> = {
      deleted: 0,
      added: 0,
      changed: 0,
      moved: 0,
      unknown_before: 0,
    };
    for (const [k, n] of Object.entries(row.kinds ?? {})) byKind[k as RestoreKind] = n;
    return {
      total: row.total,
      byKind,
      withoutLocation: row.no_location,
      editedAfter: row.edited_after,
      byEditor: row.editors.map((e) => ({ editor: names.get(e.editor)!, records: e.n })),
    };
  }

  /** One page of changed records, in record id order. */
  async changes(
    orgId: string,
    scope: string,
    f: RestoreFilters,
    page: { limit: number; after?: string },
  ) {
    checkFilters(f);
    const limit = Math.min(Math.max(1, Math.trunc(page.limit)), RESTORE_PAGE_MAX);
    if (page.after !== undefined && !isUuid(page.after)) {
      throw new HttpException({ message: 'after must be a record id.' }, HttpStatus.BAD_REQUEST);
    }
    const base = diffSql(scope, f);
    const after =
      page.after !== undefined ? Prisma.sql`WHERE q.entity > ${page.after}::uuid` : Prisma.empty;
    const rows = await this.limited(scope, f, async (tx) =>
      tx.$queryRaw<DiffRow[]>(Prisma.sql`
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
    `),
    );
    const more = rows.length > limit;
    const items = await this.present(orgId, scope, f, more ? rows.slice(0, limit) : rows);
    const last = items[items.length - 1];
    return { items, nextAfter: more && last ? last.id : null };
  }

  /**
   * What each record is called: the layer's name-like field, read from the
   * newest version that is not a deletion (so a deleted record keeps its name).
   * Records with no such field or an empty value are left out.
   */
  async recordNames(
    orgId: string,
    scope: string,
    entities: string[],
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const [, itemId, layerId] = scope.split(':');
    if (entities.length === 0 || !itemId || !layerId) return out;
    const item = await this.prisma.item.findFirst({
      where: { id: itemId, orgId },
      select: { data: true },
    });
    const layer = readV3Layers(item?.data)?.find((l) => l.id === layerId);
    const field = pickNameField(layer?.fields);
    if (!field) return out;
    const rows = await this.prisma.$queryRaw<Array<{ entity: string; v: unknown }>>(Prisma.sql`
      SELECT DISTINCT ON (o.entity) o.entity::text AS entity, o.attrs -> ${field} AS v
      FROM observation o
      WHERE o.scope = ${scope} AND o.entity = ANY(${entities}::uuid[])
        AND o.kind IN ('create', 'update')
      ORDER BY o.entity, o.valid_from DESC, o.tx_time DESC, o.id DESC`);
    for (const r of rows) {
      const n = recordName(r.v);
      if (n) out.set(r.entity, n);
    }
    return out;
  }

  /**
   * Turns diff rows into what the screen shows: names for the people, and
   * who else wrote a version of each record in the period. Shared with the
   * frozen search, which reads the same row shape from its own table.
   */
  async present(
    orgId: string,
    scope: string,
    period: Pick<RestoreFilters, 'from' | 'to'>,
    pageRows: DiffRow[],
  ): Promise<RestoreChange[]> {
    const entities = pageRows.map((r) => r.entity);
    const others =
      entities.length === 0
        ? []
        : await this.prisma.$queryRaw<Array<{ entity: string; editors: string[] }>>(Prisma.sql`
            SELECT o.entity::text AS entity, array_agg(DISTINCT o.author_sub) AS editors
            FROM observation o
            WHERE o.scope = ${scope} AND o.entity = ANY(${entities}::uuid[])
              AND o.tx_time > ${period.from} AND o.tx_time <= ${period.to}
              AND o.kind IN ('create', 'update', 'delete')
            GROUP BY o.entity`);
    const othersBy = new Map(others.map((o) => [o.entity, o.editors]));
    // A newer version written by a restore or by its undo is not "someone edited it".
    const newer = pageRows
      .filter((r) => r.head_obs !== null && r.head_obs !== r.last_obs)
      .map((r) => r.head_obs as string);
    const viaRows =
      newer.length === 0
        ? []
        : await this.prisma.$queryRaw<Array<{ id: string; restored: boolean }>>(Prisma.sql`
            SELECT o.id::text AS id, (r.written_obs IS NOT NULL) AS restored
            FROM observation o
            JOIN restore_run ru ON ru.id::text = o.source -> 'details' ->> 'restoreRun'
            LEFT JOIN restore_run_row r ON r.run_id = ru.id AND r.written_obs = o.id
            WHERE o.scope = ${scope} AND o.id = ANY(${newer}::uuid[])`);
    const via = new Map(
      viaRows.map((v) => [v.id, v.restored ? ('restore' as const) : ('undo' as const)]),
    );
    const recNames = await this.recordNames(orgId, scope, entities);
    const names = await this.people(orgId, [
      ...pageRows.flatMap((r) => [...r.editors, ...(r.head_author ? [r.head_author] : [])]),
      ...others.flatMap((o) => o.editors),
    ]);
    return pageRows.map((r) => {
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
        alsoEditedBy: (othersBy.get(r.entity) ?? [])
          .filter((e) => !mine.has(e))
          .map((e) => names.get(e)!),
        editedAfter,
        editedAfterBy: editedAfter && r.head_author ? (names.get(r.head_author) ?? null) : null,
        editedAfterVia: editedAfter ? (via.get(r.head_obs!) ?? 'person') : null,
        beforeObservationId: r.before_obs,
        lastObservationId: r.last_obs,
        headObservationId: r.head_obs,
        name: recNames.get(r.entity) ?? null,
        location: r.loc,
        previousLocation: r.prev_loc,
      };
    });
  }

  /** Busy stretches in the period: one person's edits close together. */
  async sessions(
    orgId: string,
    scope: string,
    f: Pick<RestoreFilters, 'from' | 'to'>,
  ): Promise<RestoreSession[]> {
    checkFilters({ ...f });
    const rows = await this.withLimit(async (tx) =>
      tx.$queryRaw<
        Array<{ author_sub: string; minute: Date; versions: number; records: number }>
      >(Prisma.sql`
      SELECT o.author_sub, date_trunc('minute', o.tx_time) AS minute,
             count(*)::int AS versions, count(DISTINCT o.entity)::int AS records
      FROM observation o
      WHERE o.scope = ${scope} AND o.tx_time > ${f.from} AND o.tx_time <= ${f.to}
        AND o.kind IN ('create', 'update', 'delete')
      GROUP BY 1, 2 ORDER BY 1, 2
    `),
    );
    // Minutes of one person that are within the gap join into one session.
    // `records` adds per-minute distinct counts, so a record edited in two
    // minutes of one session counts twice: it is a size hint, not a total.
    const out: Array<{ sub: string; from: number; to: number; records: number; versions: number }> =
      [];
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
    const names = await this.people(
      orgId,
      top.map((s) => s.sub),
    );
    return top.map((s) => ({
      editor: names.get(s.sub)!,
      from: new Date(s.from).toISOString(),
      to: new Date(s.to + 60_000).toISOString(),
      records: s.records,
      versions: s.versions,
    }));
  }
}
