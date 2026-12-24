// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Restore to a time, the writer (design 14). It puts records back by writing
// new versions on top of the log under the same record ids, so a restore
// cannot leave duplicates. Every write is guarded by the head version the
// record had when it was read, and a restore is one run that can be undone.

import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import type { AuthUser } from '../../auth/auth-sync.service.js';
import { DataLayerEngine, dataLayerScope } from '../../engine/data-layer.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { DataLayerFeaturesService } from '../features.service.js';
import { RestoreDiffService } from './restore-diff.service.js';
import {
  RESTORE_REASONS,
  decide,
  decideUndo,
  type Decision,
  type FieldCheck,
  type RestoreOptions,
  type RestoreReason,
  type Version,
} from './restore-plan.js';
import {
  RestoreSearchService,
  type PickedCandidate,
  type RestoreSearchRow,
  type SearchFilters,
} from './restore-search.service.js';

/** Most records one request restores. Larger restores wait for the background job. */
export const RESTORE_APPLY_MAX = 2_000;
/** Records written in one transaction. */
const CHUNK = 250;
/** A chunk's transaction, and each statement in it, may run this long. */
const CHUNK_TX_MS = 60_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: string): boolean => UUID_RE.test(v);

export type RestoreSelection = {
  /** Either an explicit list of record ids from the search ... */
  entities?: string[];
  /** ... or the search's filters, less the records named in `exclude`. */
  filters?: SearchFilters;
  exclude?: string[];
};

export type RestoreRunView = {
  id: string;
  status: string;
  from: Date;
  to: Date;
  mode: string;
  removeAdded: boolean;
  includeEditedAfter: boolean;
  counts: Record<string, number>;
  undoCounts: Record<string, number> | null;
  createdAt: Date;
  finishedAt: Date | null;
  undoneAt: Date | null;
};

export type RestoreRunRowView = {
  id: string;
  action: 'update' | 'create' | 'delete' | 'none';
  reason: string | null;
  message: string | null;
  fields: string[];
  geometry: boolean;
  leftFields: string[];
  leftBy: string | null;
  undoStatus: string | null;
  undoReason: string | null;
};

type RawVersion = {
  id: string;
  entity: string;
  kind: Version['kind'];
  tx_time: Date;
  author_sub: string | null;
  attrs: Record<string, unknown> | null;
  gkey: string | null;
  gjson: unknown;
};

const toVersion = (r: RawVersion): Version => ({
  id: r.id,
  kind: r.kind,
  txTime: new Date(r.tx_time),
  authorSub: r.author_sub,
  attrs: r.attrs,
  geometry: r.gjson ?? null,
  geometryKey: r.gkey,
});

/** The columns of a version, for an observation aliased `o`. */
const VCOLS = Prisma.sql`o.id::text AS id, o.entity::text AS entity, o.kind, o.tx_time, o.author_sub, o.attrs,
  CASE WHEN o.geom IS NULL THEN NULL ELSE encode(ST_AsEWKB(o.geom), 'hex') END AS gkey,
  CASE WHEN o.geom IS NULL THEN NULL ELSE ST_AsGeoJSON(o.geom)::jsonb END AS gjson`;

function tooMany(n: number): HttpException {
  return new HttpException(
    {
      code: 'RESTORE_SELECTION_TOO_LARGE',
      message: `That is more than can be restored at once (${RESTORE_APPLY_MAX.toLocaleString('en-US')} records). Select fewer records, or narrow the search.`,
      selected: n,
    },
    HttpStatus.UNPROCESSABLE_ENTITY,
  );
}

function notFound(msg: string): HttpException {
  return new HttpException({ message: msg }, HttpStatus.NOT_FOUND);
}

/** The layer's current fields, as the check a restored value must pass. */
function fieldCheck(fields: Array<{ name: string; type: string }>): FieldCheck {
  const byName = new Map(fields.map((f) => [f.name, f.type]));
  return (name, value) => {
    const type = byName.get(name);
    if (type === undefined) return 'gone';
    if (value === null || value === undefined) return 'ok';
    switch (type) {
      case 'number':
        return typeof value === 'number' ? 'ok' : 'type';
      case 'boolean':
        return typeof value === 'boolean' ? 'ok' : 'type';
      case 'string':
        return typeof value === 'string' ? 'ok' : 'type';
      case 'date':
        return typeof value === 'string' || typeof value === 'number' ? 'ok' : 'type';
      case 'multi_select':
        return Array.isArray(value) ? 'ok' : 'type';
      default:
        return 'ok';
    }
  };
}

type RowOut = {
  entity: string;
  action: 'update' | 'create' | 'delete' | 'none';
  reason: RestoreReason | null;
  fields: string[];
  geometry: boolean;
  left: string[];
  leftBy: string | null;
  prevObs: string | null;
  writtenObs: string | null;
};

@Injectable()
export class RestoreApplyService {
  private readonly log = new Logger(RestoreApplyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly searches: RestoreSearchService,
    private readonly diff: RestoreDiffService,
    private readonly features: DataLayerFeaturesService,
    private readonly dataLayer: DataLayerEngine,
  ) {}

  /** The current head version of each record, in the log's own read order. */
  private async heads(
    tx: Prisma.TransactionClient,
    scope: string,
    entities: string[],
  ): Promise<Map<string, Version>> {
    const rows = await tx.$queryRaw<RawVersion[]>(Prisma.sql`
      SELECT DISTINCT ON (o.entity) ${VCOLS}
      FROM observation o
      WHERE o.scope = ${scope} AND o.entity = ANY(${entities}::uuid[])
      ORDER BY o.entity, o.valid_from DESC, o.tx_time DESC, o.id DESC`);
    return new Map(rows.map((r) => [r.entity, toVersion(r)]));
  }

  private async byId(
    tx: Prisma.TransactionClient,
    scope: string,
    ids: string[],
  ): Promise<Map<string, Version>> {
    if (ids.length === 0) return new Map();
    const rows = await tx.$queryRaw<RawVersion[]>(Prisma.sql`
      SELECT ${VCOLS} FROM observation o WHERE o.scope = ${scope} AND o.id = ANY(${ids}::uuid[])`);
    return new Map(rows.map((r) => [r.id, toVersion(r)]));
  }

  /** The last live version before a time, for each record (what a deleted record looked like). */
  private async beforeTime(
    tx: Prisma.TransactionClient,
    scope: string,
    items: Array<{ entity: string; at: Date }>,
  ): Promise<Map<string, Version>> {
    if (items.length === 0) return new Map();
    const rows = await tx.$queryRaw<RawVersion[]>(Prisma.sql`
      SELECT ${VCOLS}
      FROM unnest(${items.map((i) => i.entity)}::uuid[], ${items.map((i) => i.at)}::timestamptz[]) AS t(entity, at)
      CROSS JOIN LATERAL (
        SELECT * FROM observation x
        WHERE x.scope = ${scope} AND x.entity = t.entity AND x.tx_time < t.at AND x.kind <> 'delete'
        ORDER BY x.valid_from DESC, x.tx_time DESC, x.id DESC LIMIT 1
      ) o`);
    return new Map(rows.map((r) => [r.entity, toVersion(r)]));
  }

  /** Records somebody other than the mistaken editors wrote to after the first mistaken edit. */
  private async othersEdited(
    tx: Prisma.TransactionClient,
    scope: string,
    picked: PickedCandidate[],
  ): Promise<Set<string>> {
    if (picked.length === 0) return new Set();
    const since = new Date(Math.min(...picked.map((p) => new Date(p.firstTx).getTime())));
    const rows = await tx.$queryRaw<
      Array<{ entity: string; tx_time: Date; author_sub: string | null }>
    >(Prisma.sql`
      SELECT o.entity::text AS entity, o.tx_time, o.author_sub FROM observation o
      WHERE o.scope = ${scope} AND o.entity = ANY(${picked.map((p) => p.entity)}::uuid[])
        AND o.tx_time >= ${since} AND o.kind IN ('create', 'update', 'delete')`);
    const byEntity = new Map(picked.map((p) => [p.entity, p]));
    const out = new Set<string>();
    for (const r of rows) {
      const p = byEntity.get(r.entity);
      if (!p) continue;
      if (new Date(r.tx_time).getTime() < new Date(p.firstTx).getTime()) continue;
      if (r.author_sub === null || !p.editors.includes(r.author_sub)) out.add(r.entity);
    }
    return out;
  }

  private async nameOf(orgId: string, sub: string | null): Promise<string | null> {
    if (!sub) return null;
    return (await this.diff.people(orgId, [sub])).get(sub)?.name ?? null;
  }

  private async insertRows(
    tx: Prisma.TransactionClient,
    orgId: string,
    runId: string,
    rows: RowOut[],
  ): Promise<void> {
    if (rows.length === 0) return;
    const values = rows.map(
      (
        r,
      ) => Prisma.sql`(${runId}::uuid, ${orgId}::uuid, ${r.entity}::uuid, ${r.action}, ${r.reason},
        ${r.fields}::text[], ${r.geometry}, ${r.left}::text[], ${r.leftBy},
        ${r.prevObs}::uuid, ${r.writtenObs}::uuid)`,
    );
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO restore_run_row
        (run_id, org_id, entity, action, reason, fields, geometry, left_fields, left_by, prev_obs, written_obs)
      VALUES ${Prisma.join(values)}`);
  }

  /**
   * Restores the chosen records of a frozen search. The records are read and
   * written under the layer's lock in chunks; each write names the head it
   * read, so a record edited in between is skipped and reported. Nothing is
   * overwritten: every change is a new version.
   */
  async apply(
    user: AuthUser,
    itemId: string,
    layerKey: string,
    s: RestoreSearchRow,
    sel: RestoreSelection,
    options: RestoreOptions,
  ): Promise<{ run: RestoreRunView }> {
    if ((sel.entities === undefined) === (sel.filters === undefined)) {
      throw new HttpException(
        { message: 'Choose records by list or by filters, not both and not neither.' },
        400,
      );
    }
    if (sel.entities !== undefined && sel.entities.length === 0) {
      throw new HttpException({ message: 'Nothing is selected.' }, 400);
    }
    const picked = await this.searches.pick(s, sel, RESTORE_APPLY_MAX);
    if (picked.length > RESTORE_APPLY_MAX) throw tooMany(picked.length);
    if (picked.length === 0) throw new HttpException({ message: 'Nothing is selected.' }, 400);
    if (sel.entities !== undefined && picked.length !== new Set(sel.entities).size) {
      throw new HttpException({ message: 'Some of those records are not in this search.' }, 400);
    }

    const scope = dataLayerScope(itemId, layerKey);
    const schema = await this.features.loadLayerSchema(itemId, layerKey);
    const check = fieldCheck(schema.fields);
    const principal = { sub: user.id, displayName: user.username ?? '' };
    const run = (
      await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        INSERT INTO restore_run (org_id, item_id, layer_key, user_id, search_id, from_time, to_time, mode,
                                 remove_added, include_edited_after)
        VALUES (${user.orgId}::uuid, ${itemId}::uuid, ${layerKey}, ${user.id}::uuid, ${s.id}::uuid, ${s.from}, ${s.to},
                ${options.mode}, ${options.removeAdded}, ${options.includeEditedAfter})
        RETURNING id::text AS id`)
    )[0]!.id;

    const counts: Record<string, number> = {
      selected: picked.length,
      restored: 0,
      partly: 0,
      skipped: 0,
    };
    const bump = (k: string): void => {
      counts[k] = (counts[k] ?? 0) + 1;
    };
    try {
      for (let i = 0; i < picked.length; i += CHUNK) {
        const chunk = picked.slice(i, i + CHUNK);
        await this.dataLayer.commitLayerSync(
          itemId,
          layerKey,
          async ({ tx, source }) => {
            const stamped = { ...source, details: { ...(source.details ?? {}), restoreRun: run } };
            const heads = await this.heads(
              tx,
              scope,
              chunk.map((c) => c.entity),
            );
            const versions = await this.byId(
              tx,
              scope,
              chunk.flatMap((c) => [c.beforeObs, c.lastObs].filter((v): v is string => v !== null)),
            );
            const beforeDelete = await this.beforeTime(
              tx,
              scope,
              chunk
                .filter((c) => c.kind === 'deleted')
                .map((c) => ({ entity: c.entity, at: new Date(c.lastTx) })),
            );
            const others = await this.othersEdited(tx, scope, chunk);
            const out: RowOut[] = [];
            const updates: Array<{
              c: PickedCandidate;
              d: Extract<Decision, { action: 'update' }>;
              head: Version;
            }> = [];
            const creates: Array<{
              c: PickedCandidate;
              d: Extract<Decision, { action: 'create' }>;
              head: Version;
            }> = [];
            const deletes: Array<{ c: PickedCandidate; head: Version }> = [];
            const authorNames = new Map<string, string | null>();
            for (const c of chunk) {
              const head = heads.get(c.entity) ?? null;
              const headName =
                head?.authorSub != null
                  ? (authorNames.get(head.authorSub) ??
                    (authorNames.set(head.authorSub, await this.nameOf(user.orgId, head.authorSub)),
                    authorNames.get(head.authorSub)!))
                  : null;
              const d = decide({
                kind: c.kind,
                options,
                to: s.to,
                snapshotHead: c.headObs,
                lastObs: c.lastObs,
                changedFields: c.changedFields,
                geometryChanged: c.geometryChanged,
                before: c.beforeObs ? (versions.get(c.beforeObs) ?? null) : null,
                last: versions.get(c.lastObs) ?? null,
                beforeDelete: beforeDelete.get(c.entity) ?? null,
                head,
                othersEdited: others.has(c.entity),
                headAuthorName: headName,
                check,
              });
              const base = {
                entity: c.entity,
                prevObs: head?.id ?? null,
                writtenObs: null as string | null,
              };
              if (d.action === 'none') {
                out.push({
                  ...base,
                  action: 'none',
                  reason: d.reason,
                  fields: [],
                  geometry: false,
                  left: d.left,
                  leftBy: d.leftBy,
                });
                bump('skipped');
                bump(`skipped_${d.reason}`);
              } else if (d.action === 'update') updates.push({ c, d, head: head! });
              else if (d.action === 'create') creates.push({ c, d, head: head! });
              else deletes.push({ c, head: head! });
            }

            if (updates.length > 0) {
              const written = await this.dataLayer.writeFeaturesUpdate(
                updates.map((u) => ({
                  itemId,
                  layerId: layerKey,
                  globalId: u.c.entity,
                  principal,
                  source: stamped,
                  properties: u.d.attrs,
                  geometry: u.d.geometry as never,
                  expectedHeadObservationId: u.head.id,
                })),
                tx,
              );
              const ok = new Map(written.applied.map((a) => [a.globalId, a.observationId]));
              for (const u of updates) {
                const obs = ok.get(u.c.entity) ?? null;
                if (obs === null) {
                  out.push({
                    entity: u.c.entity,
                    action: 'none',
                    reason: 'changed_since_review',
                    fields: [],
                    geometry: false,
                    left: [],
                    leftBy: null,
                    prevObs: u.head.id,
                    writtenObs: null,
                  });
                  bump('skipped');
                  bump('skipped_changed_since_review');
                  continue;
                }
                out.push({
                  entity: u.c.entity,
                  action: 'update',
                  reason: u.d.left.length > 0 ? 'changed_again' : null,
                  fields: u.d.fields,
                  geometry: u.d.geometryWritten,
                  left: u.d.left,
                  leftBy: u.d.leftBy,
                  prevObs: u.head.id,
                  writtenObs: obs,
                });
                bump(u.d.left.length > 0 ? 'partly' : 'restored');
              }
            }

            if (creates.length > 0) {
              const written = await this.dataLayer.writeFeaturesCreate(
                creates.map((u) => ({
                  itemId,
                  layerId: layerKey,
                  globalId: u.c.entity,
                  principal,
                  source: stamped,
                  properties: u.d.attrs,
                  geometry: u.d.geometry as never,
                })),
                tx,
              );
              const obsOf = new Map(written.map((w) => [w.globalId, w.observationId]));
              for (const u of creates) {
                out.push({
                  entity: u.c.entity,
                  action: 'create',
                  reason: null,
                  fields: [],
                  geometry: false,
                  left: [],
                  leftBy: null,
                  prevObs: u.head.id,
                  writtenObs: obsOf.get(u.c.entity) ?? null,
                });
                bump('restored');
              }
            }

            for (const u of deletes) {
              // A record with related records is kept: removing it would orphan them.
              const related = await this.features.planRelatedDelete(
                itemId,
                layerKey,
                [u.c.entity],
                schema,
              );
              if (related.counts.length > 0) {
                out.push({
                  entity: u.c.entity,
                  action: 'none',
                  reason: 'has_related',
                  fields: [],
                  geometry: false,
                  left: [],
                  leftBy: null,
                  prevObs: u.head.id,
                  writtenObs: null,
                });
                bump('skipped');
                bump('skipped_has_related');
                continue;
              }
              const w = await this.dataLayer.writeFeatureDelete(
                {
                  itemId,
                  layerId: layerKey,
                  globalId: u.c.entity,
                  principal,
                  source: stamped,
                  expectedHeadObservationId: u.head.id,
                },
                tx,
              );
              if ('conflict' in w) {
                out.push({
                  entity: u.c.entity,
                  action: 'none',
                  reason: 'changed_since_review',
                  fields: [],
                  geometry: false,
                  left: [],
                  leftBy: null,
                  prevObs: u.head.id,
                  writtenObs: null,
                });
                bump('skipped');
                bump('skipped_changed_since_review');
              } else {
                out.push({
                  entity: u.c.entity,
                  action: 'delete',
                  reason: null,
                  fields: [],
                  geometry: false,
                  left: [],
                  leftBy: null,
                  prevObs: u.head.id,
                  writtenObs: w.observationId,
                });
                bump('restored');
              }
            }

            await this.insertRows(tx, user.orgId, run, out);
            return { wrote: out.some((r) => r.writtenObs !== null), value: null };
          },
          { timeoutMs: CHUNK_TX_MS },
        );
      }
    } catch (e) {
      await this.prisma.$executeRaw(Prisma.sql`
        UPDATE restore_run SET status = 'partial', counts = ${JSON.stringify(counts)}::jsonb, finished_at = now()
        WHERE id = ${run}::uuid`);
      this.log.warn(`Restore run ${run} stopped: ${e instanceof Error ? e.message : e}`);
      throw e;
    }
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE restore_run SET status = 'applied', counts = ${JSON.stringify(counts)}::jsonb, finished_at = now()
      WHERE id = ${run}::uuid`);
    return { run: await this.getRun(user.id, run, itemId, layerKey) };
  }

  /** A run, if it is this person's and belongs to this layer. */
  async getRun(
    userId: string,
    runId: string,
    itemId: string,
    layerKey: string,
  ): Promise<RestoreRunView> {
    if (!isUuid(runId)) throw notFound('Restore not found.');
    const rows = await this.prisma.$queryRaw<
      Array<{
        id: string;
        status: string;
        from_time: Date;
        to_time: Date;
        mode: string;
        remove_added: boolean;
        include_edited_after: boolean;
        counts: Record<string, number>;
        undo_counts: Record<string, number> | null;
        created_at: Date;
        finished_at: Date | null;
        undone_at: Date | null;
      }>
    >(Prisma.sql`
      SELECT id::text AS id, status, from_time, to_time, mode, remove_added, include_edited_after, counts,
             undo_counts, created_at, finished_at, undone_at
      FROM restore_run
      WHERE id = ${runId}::uuid AND user_id = ${userId}::uuid AND item_id = ${itemId}::uuid AND layer_key = ${layerKey}`);
    const r = rows[0];
    if (!r) throw notFound('Restore not found.');
    return {
      id: r.id,
      status: r.status,
      from: r.from_time,
      to: r.to_time,
      mode: r.mode,
      removeAdded: r.remove_added,
      includeEditedAfter: r.include_edited_after,
      counts: r.counts,
      undoCounts: r.undo_counts,
      createdAt: r.created_at,
      finishedAt: r.finished_at,
      undoneAt: r.undone_at,
    };
  }

  /** One page of what a run did, by record id. */
  async runRows(
    userId: string,
    runId: string,
    itemId: string,
    layerKey: string,
    page: { limit: number; after?: string; onlySkipped?: boolean },
  ): Promise<{ items: RestoreRunRowView[]; nextAfter: string | null }> {
    await this.getRun(userId, runId, itemId, layerKey);
    const limit = Math.min(Math.max(1, Math.trunc(page.limit)), 500);
    if (page.after !== undefined && !isUuid(page.after))
      throw new HttpException({ message: 'after must be a record id.' }, 400);
    const rows = await this.prisma.$queryRaw<
      Array<{
        entity: string;
        action: RestoreRunRowView['action'];
        reason: string | null;
        fields: string[];
        geometry: boolean;
        left_fields: string[];
        left_by: string | null;
        undo_status: string | null;
        undo_reason: string | null;
      }>
    >(Prisma.sql`
      SELECT entity::text AS entity, action, reason, fields, geometry, left_fields, left_by, undo_status, undo_reason
      FROM restore_run_row
      WHERE run_id = ${runId}::uuid
        ${page.after !== undefined ? Prisma.sql`AND entity > ${page.after}::uuid` : Prisma.empty}
        ${page.onlySkipped ? Prisma.sql`AND (action = 'none' OR cardinality(left_fields) > 0)` : Prisma.empty}
      ORDER BY entity LIMIT ${limit + 1}`);
    const more = rows.length > limit;
    const items = (more ? rows.slice(0, limit) : rows).map((r) => ({
      id: r.entity,
      action: r.action,
      reason: r.reason,
      message:
        r.reason && r.reason in RESTORE_REASONS ? RESTORE_REASONS[r.reason as RestoreReason] : null,
      fields: r.fields,
      geometry: r.geometry,
      leftFields: r.left_fields,
      leftBy: r.left_by,
      undoStatus: r.undo_status,
      undoReason: r.undo_reason,
    }));
    return { items, nextAfter: more ? items[items.length - 1]!.id : null };
  }

  /**
   * Undoes a restore. Each record it wrote is put back the same careful way
   * it was restored: a field is changed back only if it still holds what the
   * restore wrote, and a record somebody has edited since keeps their edit.
   */
  async undo(
    user: AuthUser,
    runId: string,
    itemId: string,
    layerKey: string,
  ): Promise<{ run: RestoreRunView }> {
    const run = await this.getRun(user.id, runId, itemId, layerKey);
    if (run.status === 'undone') {
      throw new HttpException({ message: 'This restore was already undone.' }, HttpStatus.CONFLICT);
    }
    if (run.status === 'applying') {
      throw new HttpException({ message: 'This restore is still running.' }, HttpStatus.CONFLICT);
    }
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE restore_run SET status = 'undoing' WHERE id = ${runId}::uuid AND status <> 'undone'`);

    const scope = dataLayerScope(itemId, layerKey);
    const schema = await this.features.loadLayerSchema(itemId, layerKey);
    const check = fieldCheck(schema.fields);
    const principal = { sub: user.id, displayName: user.username ?? '' };
    const counts: Record<string, number> = { undone: 0, skipped: 0 };
    type Row = {
      entity: string;
      action: 'update' | 'create' | 'delete';
      fields: string[];
      geometry: boolean;
      prev_obs: string | null;
      written_obs: string;
    };
    for (;;) {
      const more = await this.dataLayer.commitLayerSync(
        itemId,
        layerKey,
        async ({ tx, source }) => {
          const rows = await tx.$queryRaw<Row[]>(Prisma.sql`
            SELECT entity::text AS entity, action, fields, geometry, prev_obs::text AS prev_obs, written_obs::text AS written_obs
            FROM restore_run_row
            WHERE run_id = ${runId}::uuid AND written_obs IS NOT NULL AND undo_status IS NULL
            ORDER BY entity LIMIT ${CHUNK}`);
          if (rows.length === 0) return { wrote: false, value: false };
          const stamped = {
            ...source,
            details: { ...(source.details ?? {}), restoreRun: runId, restoreUndo: true },
          };
          const heads = await this.heads(
            tx,
            scope,
            rows.map((r) => r.entity),
          );
          const versions = await this.byId(
            tx,
            scope,
            rows.flatMap((r) => [r.prev_obs, r.written_obs].filter((v): v is string => v !== null)),
          );
          const done: Array<{
            entity: string;
            status: 'undone' | 'skipped';
            reason: string | null;
          }> = [];
          const updates: Array<{
            r: Row;
            attrs: Record<string, unknown>;
            geometry: unknown;
            head: Version;
          }> = [];
          const creates: Array<{ r: Row; attrs: Record<string, unknown>; geometry: unknown }> = [];
          const deletes: Array<{ r: Row; head: Version }> = [];
          for (const r of rows) {
            const head = heads.get(r.entity) ?? null;
            const d = decideUndo({
              action: r.action,
              fields: r.fields,
              geometry: r.geometry,
              writtenObs: r.written_obs,
              prev: r.prev_obs ? (versions.get(r.prev_obs) ?? null) : null,
              wrote: versions.get(r.written_obs) ?? null,
              head,
              headAuthorName: null,
              check,
            });
            if (d.action === 'none') {
              done.push({ entity: r.entity, status: 'skipped', reason: d.reason });
              counts.skipped = (counts.skipped ?? 0) + 1;
            } else if (d.action === 'update')
              updates.push({ r, attrs: d.attrs, geometry: d.geometry, head: head! });
            else if (d.action === 'create')
              creates.push({ r, attrs: d.attrs, geometry: d.geometry });
            else deletes.push({ r, head: head! });
          }
          if (updates.length > 0) {
            const w = await this.dataLayer.writeFeaturesUpdate(
              updates.map((u) => ({
                itemId,
                layerId: layerKey,
                globalId: u.r.entity,
                principal,
                source: stamped,
                properties: u.attrs,
                geometry: u.geometry as never,
                expectedHeadObservationId: u.head.id,
              })),
              tx,
            );
            const ok = new Set(w.applied.map((a) => a.globalId));
            for (const u of updates) {
              done.push({
                entity: u.r.entity,
                status: ok.has(u.r.entity) ? 'undone' : 'skipped',
                reason: ok.has(u.r.entity) ? null : 'edited_since',
              });
              counts[ok.has(u.r.entity) ? 'undone' : 'skipped'] =
                (counts[ok.has(u.r.entity) ? 'undone' : 'skipped'] ?? 0) + 1;
            }
          }
          if (creates.length > 0) {
            await this.dataLayer.writeFeaturesCreate(
              creates.map((u) => ({
                itemId,
                layerId: layerKey,
                globalId: u.r.entity,
                principal,
                source: stamped,
                properties: u.attrs,
                geometry: u.geometry as never,
              })),
              tx,
            );
            for (const u of creates) {
              done.push({ entity: u.r.entity, status: 'undone', reason: null });
              counts.undone = (counts.undone ?? 0) + 1;
            }
          }
          for (const u of deletes) {
            const related = await this.features.planRelatedDelete(
              itemId,
              layerKey,
              [u.r.entity],
              schema,
            );
            if (related.counts.length > 0) {
              done.push({ entity: u.r.entity, status: 'skipped', reason: 'has_related' });
              counts.skipped = (counts.skipped ?? 0) + 1;
              continue;
            }
            const w = await this.dataLayer.writeFeatureDelete(
              {
                itemId,
                layerId: layerKey,
                globalId: u.r.entity,
                principal,
                source: stamped,
                expectedHeadObservationId: u.head.id,
              },
              tx,
            );
            const ok = !('conflict' in w);
            done.push({
              entity: u.r.entity,
              status: ok ? 'undone' : 'skipped',
              reason: ok ? null : 'edited_since',
            });
            counts[ok ? 'undone' : 'skipped'] = (counts[ok ? 'undone' : 'skipped'] ?? 0) + 1;
          }
          const values = done.map((d) => Prisma.sql`(${d.entity}::uuid, ${d.status}, ${d.reason})`);
          await tx.$executeRaw(Prisma.sql`
            UPDATE restore_run_row r SET undo_status = v.st, undo_reason = v.rs
            FROM (VALUES ${Prisma.join(values)}) AS v(entity, st, rs)
            WHERE r.run_id = ${runId}::uuid AND r.entity = v.entity`);
          return { wrote: done.some((d) => d.status === 'undone'), value: true };
        },
        { timeoutMs: CHUNK_TX_MS },
      );
      if (!more.value) break;
    }
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE restore_run SET status = 'undone', undo_counts = ${JSON.stringify(counts)}::jsonb, undone_at = now()
      WHERE id = ${runId}::uuid`);
    return { run: await this.getRun(user.id, runId, itemId, layerKey) };
  }
}
