// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Restore to a time, slice 2: a frozen search. The diff of slice 1 is
// computed once into restore_candidate, and the list, the counts and the
// map tiles all read from that copy, so they agree while other people keep
// editing, and a page or a tile costs an indexed read instead of a diff.
//
// The rows are copies of people's data: every call re-checks the person may
// restore the layer (the controller), the search belongs to them (here), and
// the tables carry the org row-level-security policy. Design: plan/restore-
// to-a-time/design.md 13.5 and 14.4.

import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';

import { RunAsSystem } from '../../common/tenant-context.js';
import { LeaderElectionService } from '../../cron/leader-election.service.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { readV3Layers } from '../read-v3-layers.js';
import {
  RESTORE_CANDIDATE_CAP,
  RESTORE_PAGE_MAX,
  RESTORE_STATEMENT_TIMEOUT_MS,
  areaTest,
  candidateCountSql,
  checkFilters,
  diffSql,
  isUuid,
  type RestoreFilters,
  type RestoreKind,
} from './restore-diff.js';
import { RestoreDiffService, type DiffRow } from './restore-diff.service.js';

/** How long a search is kept. */
export const RESTORE_SEARCH_TTL_MS = 24 * 60 * 60 * 1000;
/** Searches one person keeps at a time; the oldest go first. */
export const RESTORE_SEARCHES_PER_USER = 3;
/** Live searches one organization keeps at a time; the oldest go first. */
export const RESTORE_SEARCHES_PER_ORG = 20;
/** A search nobody has used for this long may be closed to make room for another. */
export const RESTORE_SEARCH_IDLE_MS = 60 * 60 * 1000;
/** Most individual points one tile carries. */
const TILE_POINT_LIMIT = 20_000;
/** At this zoom and above the map shows records, below it counted groups. */
export const RESTORE_POINT_ZOOM = 13;

/** What narrows a search once it exists (the period and person are fixed at its creation). */
export type SearchFilters = Pick<
  RestoreFilters,
  'kinds' | 'field' | 'area' | 'bbox' | 'includeNoLocation'
> & {
  /** Only records this person wrote a matching edit on (a subset of the search's own person filter). */
  editor?: string;
};

/** One frozen record, as the writer reads it. */
export type PickedCandidate = {
  entity: string;
  kind: RestoreKind;
  changedFields: string[];
  geometryChanged: boolean;
  firstTx: Date;
  lastTx: Date;
  editCount: number;
  editors: string[];
  beforeObs: string | null;
  lastObs: string;
  headObs: string | null;
};

export type RestoreSearchRow = {
  id: string;
  itemId: string;
  layerKey: string;
  from: Date;
  to: Date;
  editor: string | null;
  candidates: number;
  expiresAt: Date;
};

function closedForRoom(): HttpException {
  return new HttpException(
    {
      code: 'RESTORE_SEARCH_CLOSED',
      message: 'This search was closed to make room for another one. Run it again.',
    },
    HttpStatus.NOT_FOUND,
  );
}

function orgFull(): HttpException {
  return new HttpException(
    {
      code: 'RESTORE_SEARCHES_BUSY',
      message:
        'Your organization has as many searches open as it can keep right now, and all of them are in use. Try again in a few minutes.',
    },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}

function notFound(): HttpException {
  return new HttpException(
    { message: 'Search not found or expired. Run it again.' },
    HttpStatus.NOT_FOUND,
  );
}

export type RestoreCompareVersion = {
  at: string;
  by: { id: string; name: string } | null;
  deleted: boolean;
};

export type RestoreCompare = {
  id: string;
  name: string | null;
  kind: RestoreKind;
  before: RestoreCompareVersion | null;
  mistaken: RestoreCompareVersion | null;
  now: RestoreCompareVersion | null;
  /** Only the fields that the period changed or that changed again since. */
  fields: Array<{
    name: string;
    before: unknown;
    mistaken: unknown;
    now: unknown;
    changedInPeriod: boolean;
    changedSince: boolean;
  }>;
  geometry: {
    before: unknown;
    mistaken: unknown;
    now: unknown;
    changedInPeriod: boolean;
    changedSince: boolean;
  };
};

@Injectable()
export class RestoreSearchService {
  private readonly log = new Logger(RestoreSearchService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly diff: RestoreDiffService,
    private readonly leader: LeaderElectionService,
  ) {}

  /** Freezes the edited records of a period. */
  async create(
    user: { id: string; orgId: string },
    itemId: string,
    layerKey: string,
    scope: string,
    f: Pick<RestoreFilters, 'from' | 'to' | 'editor'>,
  ): Promise<RestoreSearchRow> {
    checkFilters(f);
    const expires = new Date(Date.now() + RESTORE_SEARCH_TTL_MS);
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(RESTORE_STATEMENT_TIMEOUT_MS * 2)}, true)`;
          // One create per person at a time, so the limit of 3 holds.
          await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${user.id})) IS NULL AS locked`;
          const n = await tx.$queryRaw<Array<{ n: number }>>(candidateCountSql(scope, f));
          if ((n[0]?.n ?? 0) > RESTORE_CANDIDATE_CAP) throw tooMany();
          // Keep each person's newest searches only.
          await tx.$executeRaw(Prisma.sql`
            DELETE FROM restore_search WHERE id IN (
              SELECT id FROM restore_search WHERE user_id = ${user.id}::uuid AND closed_at IS NULL
              ORDER BY created_at DESC OFFSET ${RESTORE_SEARCHES_PER_USER - 1})`);
          // The organization's limit closes only searches nobody has used for a while.
          // A closed search keeps its row for a day so its owner is told why it is gone.
          const open = await tx.$queryRaw<Array<{ id: string; idle: boolean }>>(Prisma.sql`
            SELECT id::text AS id, (last_used_at < now() - ${RESTORE_SEARCH_IDLE_MS / 1000} * interval '1 second') AS idle
            FROM restore_search
            WHERE org_id = ${user.orgId}::uuid AND closed_at IS NULL
            ORDER BY last_used_at ASC`);
          const room = RESTORE_SEARCHES_PER_ORG - 1;
          if (open.length > room) {
            const need = open.length - room;
            const idle = open.filter((r) => r.idle).slice(0, need);
            if (idle.length < need) throw orgFull();
            const ids = idle.map((r) => r.id);
            await tx.$executeRaw(
              Prisma.sql`DELETE FROM restore_candidate WHERE search_id = ANY(${ids}::uuid[])`,
            );
            await tx.$executeRaw(
              Prisma.sql`UPDATE restore_search SET closed_at = now() WHERE id = ANY(${ids}::uuid[])`,
            );
          }
          const made = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
            INSERT INTO restore_search (org_id, item_id, layer_key, user_id, from_time, to_time, editor, expires_at)
            VALUES (${user.orgId}::uuid, ${itemId}::uuid, ${layerKey}, ${user.id}::uuid, ${f.from}, ${f.to},
                    ${f.editor ?? null}::uuid, ${expires})
            RETURNING id::text AS id`);
          const id = made[0]!.id;
          const filled = await tx.$executeRaw(Prisma.sql`
            INSERT INTO restore_candidate
              (search_id, org_id, entity, kind, changed_fields, geometry_changed, first_tx, last_tx, edit_count,
               editors, before_obs, last_obs, head_obs, head_author, old_geom, new_geom, loc, prev_loc)
            SELECT ${id}::uuid, ${user.orgId}::uuid, q.entity, q.kind, q.changed_fields, q.geometry_changed,
                   q.first_tx, q.last_tx, q.edit_count, q.editors, q.before_obs, q.last_obs, q.head_obs,
                   q.head_author, ST_Force2D(q.old_geom), ST_Force2D(q.new_geom),
                   ST_PointOnSurface(ST_Force2D(COALESCE(q.new_geom, q.old_geom))),
                   CASE WHEN q.kind = 'moved' THEN ST_PointOnSurface(ST_Force2D(q.old_geom)) END
            FROM (${diffSql(scope, f)}) q`);
          await tx.$executeRaw(
            Prisma.sql`UPDATE restore_search SET candidates = ${filled} WHERE id = ${id}::uuid`,
          );
          return {
            id,
            itemId,
            layerKey,
            from: f.from,
            to: f.to,
            editor: f.editor ?? null,
            candidates: filled,
            expiresAt: expires,
          };
        },
        // The count and the copy each get the statement limit.
        { timeout: RESTORE_STATEMENT_TIMEOUT_MS * 4 + 5_000 },
      );
    } catch (e) {
      if (e instanceof HttpException) throw e;
      const text = `${(e as { code?: string }).code ?? ''} ${(e as Error).message ?? ''}`;
      if (
        /57014|P2028|statement timeout|canceling statement|Transaction already closed/i.test(text)
      )
        throw tooMany();
      throw e;
    }
  }

  /** The search, if it is this person's, for this layer and still alive. */
  async get(
    userId: string,
    searchId: string,
    itemId: string,
    layerKey: string,
  ): Promise<RestoreSearchRow> {
    if (!isUuid(searchId)) throw notFound();
    const rows = await this.prisma.$queryRaw<
      Array<{
        id: string;
        item_id: string;
        layer_key: string;
        from_time: Date;
        to_time: Date;
        editor: string | null;
        candidates: number;
        expires_at: Date;
        last_used_at: Date;
        closed_at: Date | null;
      }>
    >(Prisma.sql`
      SELECT id::text AS id, item_id::text AS item_id, layer_key, from_time, to_time, editor::text AS editor,
             candidates, expires_at, last_used_at, closed_at
      FROM restore_search
      WHERE id = ${searchId}::uuid AND user_id = ${userId}::uuid AND item_id = ${itemId}::uuid
        AND layer_key = ${layerKey} AND expires_at > now()`);
    const r = rows[0];
    if (!r) throw notFound();
    if (r.closed_at !== null) throw closedForRoom();
    // Note that it is in use, at most once a minute, so a busy map does not write on every tile.
    if (Date.now() - new Date(r.last_used_at).getTime() > 60_000) {
      await this.prisma.$executeRaw(
        Prisma.sql`UPDATE restore_search SET last_used_at = now() WHERE id = ${r.id}::uuid`,
      );
    }
    return {
      id: r.id,
      itemId: r.item_id,
      layerKey: r.layer_key,
      from: r.from_time,
      to: r.to_time,
      editor: r.editor,
      candidates: r.candidates,
      expiresAt: r.expires_at,
    };
  }

  async discard(userId: string, searchId: string): Promise<void> {
    if (!isUuid(searchId)) return;
    await this.prisma.$executeRaw(
      Prisma.sql`DELETE FROM restore_search WHERE id = ${searchId}::uuid AND user_id = ${userId}::uuid`,
    );
  }

  /** The SQL conditions the filters add on a candidate row aliased `c`. */
  private where(f: SearchFilters): Prisma.Sql {
    const w: Prisma.Sql[] = [];
    if (f.kinds && f.kinds.length > 0) w.push(Prisma.sql`c.kind = ANY(${f.kinds}::text[])`);
    if (f.field !== undefined) w.push(Prisma.sql`${f.field} = ANY(c.changed_fields)`);
    if (f.editor !== undefined) w.push(Prisma.sql`${f.editor} = ANY(c.editors)`);
    const area = areaTest(
      { from: new Date(0), to: new Date(0), ...f } as RestoreFilters,
      Prisma.sql`c.old_geom`,
      Prisma.sql`c.new_geom`,
    );
    if (area) w.push(area);
    return w.length === 0 ? Prisma.sql`TRUE` : Prisma.join(w, ' AND ');
  }

  private check(f: SearchFilters, s: RestoreSearchRow): void {
    checkFilters({ from: s.from, to: s.to, ...f } as RestoreFilters);
    if (f.editor !== undefined && !isUuid(f.editor))
      throw new HttpException({ message: 'editor must be a user id.' }, 400);
  }

  /**
   * The frozen records a person chose, for the writer: an explicit list
   * (each must be in this search) or the filters, less an exclusion list.
   * Never more than `cap` (a longer selection is refused by the caller).
   */
  async pick(
    s: RestoreSearchRow,
    sel: { entities?: string[]; filters?: SearchFilters; exclude?: string[] },
    cap: number,
  ): Promise<PickedCandidate[]> {
    const w: Prisma.Sql[] = [];
    if (sel.entities !== undefined) {
      if (!sel.entities.every(isUuid))
        throw new HttpException({ message: 'entities must be record ids.' }, 400);
      w.push(Prisma.sql`c.entity = ANY(${sel.entities}::uuid[])`);
    } else {
      const f = sel.filters ?? {};
      this.check(f, s);
      w.push(this.where(f));
    }
    if (sel.exclude && sel.exclude.length > 0) {
      if (!sel.exclude.every(isUuid))
        throw new HttpException({ message: 'exclude must be record ids.' }, 400);
      w.push(Prisma.sql`NOT (c.entity = ANY(${sel.exclude}::uuid[]))`);
    }
    const rows = await this.prisma.$queryRaw<PickedCandidate[]>(Prisma.sql`
      SELECT c.entity::text AS entity, c.kind, c.changed_fields AS "changedFields", c.geometry_changed AS "geometryChanged",
             c.first_tx AS "firstTx", c.last_tx AS "lastTx", c.edit_count AS "editCount", c.editors,
             c.before_obs::text AS "beforeObs", c.last_obs::text AS "lastObs", c.head_obs::text AS "headObs"
      FROM restore_candidate c
      WHERE c.search_id = ${s.id}::uuid AND ${Prisma.join(w, ' AND ')}
      ORDER BY c.entity
      LIMIT ${cap + 1}`);
    return rows;
  }

  async summary(orgId: string, s: RestoreSearchRow, f: SearchFilters) {
    this.check(f, s);
    const w = this.where(f);
    const rows = await this.prisma.$queryRaw<
      Array<{
        kinds: Record<string, number> | null;
        editors: Array<{ editor: string; n: number }>;
        total: number;
        no_location: number;
        edited_after: number;
      }>
    >(Prisma.sql`
      WITH c AS MATERIALIZED (
        SELECT * FROM restore_candidate c WHERE c.search_id = ${s.id}::uuid AND ${w}
      )
      SELECT
        (SELECT jsonb_object_agg(kind, n) FROM (SELECT kind, count(*)::int AS n FROM c GROUP BY kind) k) AS kinds,
        (SELECT COALESCE(jsonb_agg(jsonb_build_object('editor', e, 'n', n) ORDER BY n DESC), '[]'::jsonb)
           FROM (SELECT e, count(*)::int AS n FROM c, unnest(c.editors) AS e GROUP BY e ORDER BY n DESC LIMIT 200) x) AS editors,
        (SELECT count(*)::int FROM c) AS total,
        (SELECT count(*)::int FROM c WHERE old_geom IS NULL AND new_geom IS NULL) AS no_location,
        (SELECT count(*)::int FROM c WHERE head_obs IS DISTINCT FROM last_obs) AS edited_after`);
    const row = rows[0]!;
    const names = await this.diff.people(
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

  async changes(
    orgId: string,
    scope: string,
    s: RestoreSearchRow,
    f: SearchFilters,
    page: { limit: number; after?: string },
  ) {
    this.check(f, s);
    const limit = Math.min(Math.max(1, Math.trunc(page.limit)), RESTORE_PAGE_MAX);
    if (page.after !== undefined && !isUuid(page.after)) {
      throw new HttpException({ message: 'after must be a record id.' }, HttpStatus.BAD_REQUEST);
    }
    const after =
      page.after !== undefined ? Prisma.sql`AND c.entity > ${page.after}::uuid` : Prisma.empty;
    const rows = await this.prisma.$queryRaw<DiffRow[]>(Prisma.sql`
      SELECT c.entity::text AS entity, c.kind, c.changed_fields, c.geometry_changed, c.first_tx, c.last_tx,
             c.edit_count, c.editors, c.before_obs::text AS before_obs, c.last_obs::text AS last_obs,
             c.head_obs::text AS head_obs, c.head_author,
             CASE WHEN c.loc IS NULL THEN NULL ELSE ST_AsGeoJSON(c.loc)::jsonb END AS loc,
             CASE WHEN c.prev_loc IS NULL THEN NULL ELSE ST_AsGeoJSON(c.prev_loc)::jsonb END AS prev_loc
      FROM restore_candidate c
      WHERE c.search_id = ${s.id}::uuid AND ${this.where(f)} ${after}
      ORDER BY c.entity
      LIMIT ${limit + 1}`);
    const more = rows.length > limit;
    const items = await this.diff.present(
      orgId,
      scope,
      { from: s.from, to: s.to },
      more ? rows.slice(0, limit) : rows,
    );
    const last = items[items.length - 1];
    return { items, nextAfter: more && last ? last.id : null };
  }

  /**
   * One record side by side: the version just before the first mistaken edit
   * ("before"), the last version written in the period ("mistaken"), and the
   * newest version now. Per field the values of the three, and whether the
   * period changed it and whether anything changed it again since. Read from
   * the frozen search, so it shows the same record the list does.
   */
  async compare(
    orgId: string,
    scope: string,
    s: RestoreSearchRow,
    entity: string,
  ): Promise<RestoreCompare> {
    if (!isUuid(entity)) {
      throw new HttpException(
        { message: 'Record not found in this search.' },
        HttpStatus.NOT_FOUND,
      );
    }
    const cand = (
      await this.prisma.$queryRaw<
        Array<{
          kind: RestoreKind;
          before_obs: string | null;
          last_obs: string;
          head_obs: string | null;
        }>
      >(Prisma.sql`
        SELECT c.kind, c.before_obs::text AS before_obs, c.last_obs::text AS last_obs, c.head_obs::text AS head_obs
        FROM restore_candidate c
        WHERE c.search_id = ${s.id}::uuid AND c.entity = ${entity}::uuid`)
    )[0];
    if (!cand) {
      throw new HttpException(
        { message: 'Record not found in this search.' },
        HttpStatus.NOT_FOUND,
      );
    }
    const ids = [cand.before_obs, cand.last_obs, cand.head_obs].filter((v): v is string => !!v);
    const obs = await this.prisma.$queryRaw<
      Array<{
        id: string;
        kind: string;
        attrs: Record<string, unknown> | null;
        geom: unknown;
        author_sub: string | null;
        tx_time: Date;
      }>
    >(Prisma.sql`
      SELECT o.id::text AS id, o.kind, o.attrs,
             CASE WHEN o.geom IS NULL THEN NULL ELSE ST_AsGeoJSON(o.geom)::jsonb END AS geom,
             o.author_sub, o.tx_time
      FROM observation o
      WHERE o.scope = ${scope} AND o.entity = ${entity}::uuid AND o.id = ANY(${ids}::uuid[])`);
    const byId = new Map(obs.map((o) => [o.id, o]));
    const people = await this.diff.people(
      orgId,
      obs.flatMap((o) => (o.author_sub ? [o.author_sub] : [])),
    );
    const version = (id: string | null): RestoreCompareVersion | null => {
      const o = id ? byId.get(id) : undefined;
      if (!o) return null;
      return {
        at: o.tx_time.toISOString(),
        by: o.author_sub ? (people.get(o.author_sub) ?? null) : null,
        deleted: o.kind === 'delete',
      };
    };
    const attrs = (id: string | null): Record<string, unknown> | null => {
      const o = id ? byId.get(id) : undefined;
      return o && o.kind !== 'delete' ? (o.attrs ?? {}) : null;
    };
    const before = attrs(cand.before_obs);
    const mistaken = attrs(cand.last_obs);
    // The newest version may be the mistaken one itself.
    const now = attrs(cand.head_obs ?? cand.last_obs);
    const names = new Set([
      ...Object.keys(before ?? {}),
      ...Object.keys(mistaken ?? {}),
      ...Object.keys(now ?? {}),
    ]);
    const same = (a: unknown, b: unknown) =>
      JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    const fields = [...names]
      .sort()
      .map((name) => ({
        name,
        before: before?.[name] ?? null,
        mistaken: mistaken?.[name] ?? null,
        now: now?.[name] ?? null,
        changedInPeriod: !same(before?.[name], mistaken?.[name]),
        changedSince: !same(mistaken?.[name], now?.[name]),
      }))
      .filter((f) => f.changedInPeriod || f.changedSince);
    const geomOf = (id: string | null) => (id ? (byId.get(id)?.geom ?? null) : null);
    const gBefore = geomOf(cand.before_obs);
    const gMistaken = byId.get(cand.last_obs)?.kind === 'delete' ? null : geomOf(cand.last_obs);
    const gNow = geomOf(cand.head_obs ?? cand.last_obs);
    const nameMap = await this.diff.recordNames(orgId, scope, [entity]);
    return {
      id: entity,
      name: nameMap.get(entity) ?? null,
      kind: cand.kind,
      before: version(cand.before_obs),
      mistaken: version(cand.last_obs),
      now: version(cand.head_obs ?? cand.last_obs),
      fields,
      geometry: {
        before: gBefore,
        mistaken: gMistaken,
        now: gNow,
        changedInPeriod: !same(gBefore, gMistaken),
        changedSince: !same(gMistaken, gNow),
      },
    };
  }

  /**
   * One vector tile of the frozen records. Zoomed out the tile holds counted
   * groups (the commonest kind in each); from RESTORE_POINT_ZOOM it holds
   * the records themselves, and moved records also get their old place in a
   * second layer. Filters are the same as the list's, so the map cannot show
   * what the list would not.
   */
  async tile(
    s: RestoreSearchRow,
    f: SearchFilters,
    z: number,
    x: number,
    y: number,
  ): Promise<Buffer> {
    this.check(f, s);
    const w = this.where(f);
    const env = Prisma.sql`ST_TileEnvelope(${z}, ${x}, ${y})`;
    const box = Prisma.sql`ST_Transform(${env}, 4326)`;
    if (z < RESTORE_POINT_ZOOM) {
      // About 32 groups across a tile, whatever the zoom.
      const cell = 360 / 2 ** z / 32;
      const r = await this.prisma.$queryRaw<Array<{ tile: Buffer | null }>>(Prisma.sql`
        SELECT ST_AsMVT(t, 'restore_groups', 4096, 'geom') AS tile FROM (
          SELECT ST_AsMVTGeom(ST_Transform(ST_SetSRID(ST_Centroid(ST_Collect(c.loc)), 4326), 3857),
                              ${env}, 4096, 64, true) AS geom,
                 count(*)::int AS n,
                 mode() WITHIN GROUP (ORDER BY c.kind) AS kind
          FROM restore_candidate c
          WHERE c.search_id = ${s.id}::uuid AND c.loc && ${box} AND ${w}
          GROUP BY ST_SnapToGrid(c.loc, ${cell})
        ) t WHERE t.geom IS NOT NULL`);
      return r[0]?.tile ?? Buffer.alloc(0);
    }
    const r = await this.prisma.$queryRaw<Array<{ tile: Buffer | null }>>(Prisma.sql`
      WITH sel AS (
        SELECT c.entity, c.kind, c.loc, c.prev_loc, (c.head_obs IS DISTINCT FROM c.last_obs) AS edited_after
        FROM restore_candidate c
        WHERE c.search_id = ${s.id}::uuid AND (c.loc && ${box} OR c.prev_loc && ${box}) AND ${w}
        LIMIT ${TILE_POINT_LIMIT}
      )
      SELECT COALESCE((SELECT ST_AsMVT(t, 'restore', 4096, 'geom') FROM (
               SELECT ST_AsMVTGeom(ST_Transform(loc, 3857), ${env}, 4096, 64, true) AS geom,
                      entity::text AS id, kind, edited_after
               FROM sel WHERE loc && ${box}) t WHERE t.geom IS NOT NULL), ''::bytea)
          || COALESCE((SELECT ST_AsMVT(t, 'restore_prev', 4096, 'geom') FROM (
               SELECT ST_AsMVTGeom(ST_Transform(prev_loc, 3857), ${env}, 4096, 64, true) AS geom,
                      entity::text AS id
               FROM sel WHERE prev_loc && ${box}) t WHERE t.geom IS NOT NULL), ''::bytea) AS tile`);
    return r[0]?.tile ?? Buffer.alloc(0);
  }

  /** Every 10 minutes: drop searches past their time, and ones whose layer is gone. */
  @Cron('0 */10 * * * *', { name: 'restore-search-sweep', timeZone: 'UTC' })
  @RunAsSystem('cron:restore-search-sweep')
  async handleCron(): Promise<void> {
    if (!this.leader.shouldRun()) return;
    try {
      const n = await this.sweep();
      if (n > 0) this.log.log(`Restore search sweep removed ${n} searches`);
    } catch (err) {
      this.log.warn(`Restore search sweep failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  async sweep(): Promise<number> {
    let removed = await this.prisma.$executeRaw(
      Prisma.sql`DELETE FROM restore_search WHERE expires_at <= now()`,
    );
    // A search whose layer was taken out of its item (the item itself cascades).
    const live = await this.prisma.$queryRaw<
      Array<{ id: string; item_id: string; layer_key: string; data: unknown }>
    >(Prisma.sql`
      SELECT s.id::text AS id, s.item_id::text AS item_id, s.layer_key, i.data_json AS data
      FROM restore_search s JOIN item i ON i.id = s.item_id`);
    const gone = live
      .filter((r) => {
        const layers = readV3Layers(r.data);
        return layers !== null && !layers.some((l) => l.id === r.layer_key);
      })
      .map((r) => r.id);
    if (gone.length > 0) {
      removed += await this.prisma.$executeRaw(
        Prisma.sql`DELETE FROM restore_search WHERE id = ANY(${gone}::uuid[])`,
      );
    }
    return removed;
  }
}

function tooMany(): HttpException {
  return new HttpException(
    {
      code: 'RESTORE_TOO_MANY_CHANGES',
      message: `Too many records were edited in this period to search at once (more than ${RESTORE_CANDIDATE_CAP.toLocaleString('en-US')}). Narrow the period or pick a person first.`,
    },
    HttpStatus.UNPROCESSABLE_ENTITY,
  );
}
