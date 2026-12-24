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
import type { SourceRef } from '@gratis-gis/engine';
import { PrismaService } from '../../prisma/prisma.service.js';
import { DataLayerFeaturesService } from '../features.service.js';
import { DerivedLayerCacheRefreshService } from '../../derived-layers/cache-refresh.service.js';
import { ItemBboxRefreshService } from '../../items/item-bbox-refresh.service.js';
import { RestoreDiffService } from './restore-diff.service.js';
import { analyseMistakes, type Mistakes } from './restore-history.js';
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

/**
 * Most records one request restores. Larger restores wait for the background
 * job. Measured on a quiet database a chunk of 250 takes about 0.1 s, so this
 * is far under any proxy limit; the number is set by the worst case instead:
 * 2 chunks, each held to CHUNK_TX_MS plus the lock wait, so a request ends
 * inside 100 seconds (the shortest limit in front of us, a Cloudflare
 * proxy) even when the database is badly loaded.
 */
export const RESTORE_APPLY_MAX = 500;
/** Records written in one transaction. */
const CHUNK = 250;
/** A run still "applying" after this long was cut short (a restart, a crash). */
const emptyNotice = (): WriteNotice => ({
  properties: [],
  inserted: [],
  updatedBefore: [],
  updatedAfter: [],
  removed: [],
});

export const RESTORE_RUN_STALE_MS = 10 * 60 * 1000;
/** A chunk's transaction, and each statement in it, may run this long. */
const CHUNK_TX_MS = 30_000;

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
  /** Who ran it, and who undid it. */
  by: { id: string; name: string };
  undoneBy: { id: string; name: string } | null;
};

export type RestoreRunListItem = RestoreRunView & {
  /** True when the caller ran it (shown as "you"). Anyone who may restore the layer may undo. */
  mine: boolean;
  searchId: string | null;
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
  /** What the record is called, when the layer has a name-like field. */
  name: string | null;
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

type WriteNotice = {
  properties: Array<Record<string, unknown>>;
  inserted: unknown[];
  updatedBefore: unknown[];
  updatedAfter: unknown[];
  removed: unknown[];
};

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
    private readonly cacheRefresh: DerivedLayerCacheRefreshService,
    private readonly bboxRefresh: ItemBboxRefreshService,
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
    try {
      for (let i = 0; i < picked.length; i += CHUNK) {
        const chunk = picked.slice(i, i + CHUNK);
        const done = await this.dataLayer.commitLayerSync(
          itemId,
          layerKey,
          (ctx) =>
            this.applyChunk({
              ...ctx,
              user,
              itemId,
              layerKey,
              scope,
              searchId: s.id,
              to: s.to,
              runId: run,
              chunk,
              options,
              schema,
              check,
              principal,
            }),
          { timeoutMs: CHUNK_TX_MS },
        );
        if (done.value.stopped) {
          // Somebody undid this restore while it was running. Leave the run as that left it.
          this.log.warn(`Restore run ${run} was stopped by an undo`);
          return { run: await this.getRun(user.id, run, itemId, layerKey) };
        }
        // Counted and announced only once the chunk has committed.
        for (const [k, n] of Object.entries(done.value.counts)) counts[k] = (counts[k] ?? 0) + n;
        this.announce(itemId, layerKey, done.value.notice);
        // Kept as it goes, so a restore that stops partway still shows what it did.
        await this.prisma.$executeRaw(Prisma.sql`
          UPDATE restore_run SET counts = ${JSON.stringify(counts)}::jsonb, last_progress_at = now()
          WHERE id = ${run}::uuid AND status = 'applying'`);
      }
    } catch (e) {
      await this.prisma.$executeRaw(Prisma.sql`
        UPDATE restore_run SET status = 'partial', counts = ${JSON.stringify(counts)}::jsonb, finished_at = now()
        WHERE id = ${run}::uuid AND status = 'applying'`);
      this.log.warn(`Restore run ${run} stopped: ${e instanceof Error ? e.message : e}`);
      throw e;
    }
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE restore_run SET status = 'applied', counts = ${JSON.stringify(counts)}::jsonb, finished_at = now()
      WHERE id = ${run}::uuid AND status = 'applying'`);
    return { run: await this.getRun(user.id, run, itemId, layerKey) };
  }

  /** Tells derived layers and the layer's extent about writes, as every normal write does. */
  private announce(itemId: string, layerKey: string, n: WriteNotice): void {
    if (n.properties.length > 0)
      void this.cacheRefresh.notifySourceWrite(itemId, layerKey, n.properties);
    if (n.inserted.length > 0)
      this.bboxRefresh.noteFeatureWrite(itemId, { kind: 'insert', geometries: n.inserted });
    if (n.updatedBefore.length > 0) {
      this.bboxRefresh.noteFeatureWrite(itemId, {
        kind: 'update',
        before: n.updatedBefore,
        after: n.updatedAfter,
      });
    }
    if (n.removed.length > 0)
      this.bboxRefresh.noteFeatureWrite(itemId, { kind: 'delete', geometries: n.removed });
  }

  /**
   * Heads of the chunk that an earlier run of the same search wrote: by a
   * restore (a retry) or by its undo. They are told apart so the person reads
   * "restored already" or "changed by your undo", not "edited by someone".
   */
  private async writtenByThisSearch(
    tx: Prisma.TransactionClient,
    searchId: string,
    scope: string,
    headIds: string[],
  ): Promise<{ restored: Set<string>; undone: Set<string> }> {
    const out = { restored: new Set<string>(), undone: new Set<string>() };
    if (headIds.length === 0) return out;
    const rows = await tx.$queryRaw<Array<{ id: string; restored: boolean }>>(Prisma.sql`
      SELECT o.id::text AS id, (r.written_obs IS NOT NULL) AS restored
      FROM observation o
      JOIN restore_run ru ON ru.id::text = o.source -> 'details' ->> 'restoreRun'
      LEFT JOIN restore_run_row r ON r.run_id = ru.id AND r.written_obs = o.id
      WHERE ru.search_id = ${searchId}::uuid AND o.scope = ${scope} AND o.id = ANY(${headIds}::uuid[])`);
    for (const r of rows) (r.restored ? out.restored : out.undone).add(r.id);
    return out;
  }

  /**
   * What the mistaken edits changed in each record, worked out from the
   * record's own versions: each mistaken version against the version written
   * just before it. A good edit somebody else made between two mistaken ones
   * is therefore not counted as part of the mistake. One rule for edited and
   * deleted records alike (restore-history.ts).
   */
  private async mistakesFor(
    tx: Prisma.TransactionClient,
    scope: string,
    cands: PickedCandidate[],
    before: Map<string, Version>,
  ): Promise<Map<string, Mistakes>> {
    const out = new Map<string, Mistakes>();
    const list = cands.filter((c) => c.kind !== 'added');
    if (list.length === 0) return out;
    const since = new Date(Math.min(...list.map((c) => new Date(c.firstTx).getTime())));
    const rows = await tx.$queryRaw<RawVersion[]>(Prisma.sql`
      SELECT ${VCOLS} FROM observation o
      WHERE o.scope = ${scope} AND o.entity = ANY(${list.map((c) => c.entity)}::uuid[])
        AND o.tx_time >= ${since} AND o.kind IN ('create', 'update', 'delete')
      ORDER BY o.valid_from ASC, o.tx_time ASC, o.id ASC`);
    const history = new Map<string, Version[]>();
    for (const c of list) {
      const b = c.beforeObs ? before.get(c.beforeObs) : undefined;
      history.set(c.entity, b ? [b] : []);
    }
    for (const r of rows) history.get(r.entity)?.push(toVersion(r));
    const by = new Map(list.map((c) => [c.entity, c]));
    for (const [entity, h] of history) {
      const c = by.get(entity)!;
      const from = new Date(c.firstTx).getTime();
      const to = new Date(c.lastTx).getTime();
      const m = analyseMistakes(h, (v) => {
        const t = new Date(v.txTime).getTime();
        return t >= from && t <= to && v.authorSub !== null && c.editors.includes(v.authorSub);
      });
      if (m) out.set(entity, m);
    }
    return out;
  }

  /** One chunk of a restore, inside the layer's lock. */
  private async applyChunk(a: {
    tx: Prisma.TransactionClient;
    source: SourceRef;
    user: AuthUser;
    itemId: string;
    layerKey: string;
    scope: string;
    searchId: string;
    to: Date;
    runId: string;
    chunk: PickedCandidate[];
    options: RestoreOptions;
    schema: Awaited<ReturnType<DataLayerFeaturesService['loadLayerSchema']>>;
    check: FieldCheck;
    principal: { sub: string; displayName: string };
  }): Promise<{
    wrote: boolean;
    value: { counts: Record<string, number>; notice: WriteNotice; stopped: boolean };
  }> {
    const { tx, user, itemId, layerKey, scope, chunk, options, check, principal } = a;
    const counts: Record<string, number> = {};
    const bump = (k: string): void => {
      counts[k] = (counts[k] ?? 0) + 1;
    };
    const notice: WriteNotice = {
      properties: [],
      inserted: [],
      updatedBefore: [],
      updatedAfter: [],
      removed: [],
    };
    // An undo (or anything else that closed the run) that started since the
    // last chunk stops this one. Checked inside the layer's lock, which an
    // undo's chunks also take, so the two can never both write.
    const live = await tx.$queryRaw<Array<{ status: string }>>(Prisma.sql`
      UPDATE restore_run SET last_progress_at = now() WHERE id = ${a.runId}::uuid RETURNING status`);
    if (live[0]?.status !== 'applying') {
      return { wrote: false, value: { counts: {}, notice, stopped: true } };
    }
    const stamped = { ...a.source, details: { ...(a.source.details ?? {}), restoreRun: a.runId } };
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
    const deletedOnes = chunk.filter((c) => c.kind === 'deleted');
    const beforeDelete = await this.beforeTime(
      tx,
      scope,
      deletedOnes.map((c) => ({ entity: c.entity, at: new Date(c.lastTx) })),
    );
    const mistakes = await this.mistakesFor(tx, scope, chunk, versions);
    const others = await this.othersEdited(tx, scope, chunk);
    const already = await this.writtenByThisSearch(
      tx,
      a.searchId,
      scope,
      [...heads.values()].map((h) => h.id),
    );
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
    const names = new Map<string, string | null>();
    const nameFor = async (sub: string | null): Promise<string | null> => {
      if (sub === null) return null;
      if (!names.has(sub)) names.set(sub, await this.nameOf(user.orgId, sub));
      return names.get(sub) ?? null;
    };
    const skip = (c: PickedCandidate, head: Version | null, reason: RestoreReason): void => {
      out.push({
        entity: c.entity,
        action: 'none',
        reason,
        fields: [],
        geometry: false,
        left: [],
        leftBy: null,
        prevObs: head?.id ?? null,
        writtenObs: null,
      });
      bump('skipped');
      bump(`skipped_${reason}`);
    };
    for (const c of chunk) {
      const head = heads.get(c.entity) ?? null;
      const bd = beforeDelete.get(c.entity) ?? null;
      const d = decide({
        kind: c.kind,
        options,
        to: a.to,
        snapshotHead: c.headObs,
        lastObs: c.lastObs,
        mistakes: mistakes.get(c.entity) ?? null,
        before: c.beforeObs ? (versions.get(c.beforeObs) ?? null) : null,
        beforeDelete: bd,
        beforeDeleteAuthorName: await nameFor(bd?.authorSub ?? null),
        headRestoredAlready: head !== null && already.restored.has(head.id),
        headUndone: head !== null && already.undone.has(head.id),
        head,
        othersEdited: others.has(c.entity),
        headAuthorName: await nameFor(head?.authorSub ?? null),
        check,
      });
      if (d.action === 'none') {
        out.push({
          entity: c.entity,
          action: 'none',
          reason: d.reason,
          fields: [],
          geometry: false,
          left: d.left,
          leftBy: d.leftBy,
          prevObs: head?.id ?? null,
          writtenObs: null,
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
      const ok = new Map(written.applied.map((w) => [w.globalId, w.observationId]));
      for (const u of updates) {
        const obs = ok.get(u.c.entity) ?? null;
        if (obs === null) {
          // The head moved between the read and the write: the guarded write refused it.
          skip(u.c, u.head, 'changed_since_review');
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
        notice.properties.push(u.d.attrs);
        notice.updatedBefore.push(u.head.geometry);
        notice.updatedAfter.push(u.d.geometry);
      }
    }

    if (creates.length > 0) {
      // The create that checks, under a lock, that no live record holds the id.
      const written = await this.dataLayer.writeFeaturesCreateIdempotent(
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
      const res = new Map(written.map((w) => [w.globalId.toLowerCase(), w]));
      for (const u of creates) {
        const w = res.get(u.c.entity.toLowerCase());
        if (!w || w.deduplicated || w.observationId === null) {
          skip(u.c, u.head, 'already_live');
          continue;
        }
        out.push({
          entity: u.c.entity,
          action: 'create',
          reason: u.d.left.length > 0 ? 'changed_again' : null,
          fields: u.d.fields,
          geometry: u.d.geometryWritten,
          left: u.d.left,
          leftBy: u.d.leftBy,
          prevObs: u.head.id,
          writtenObs: w.observationId,
        });
        bump(u.d.left.length > 0 ? 'partly' : 'restored');
        notice.properties.push(u.d.attrs);
        notice.inserted.push(u.d.geometry);
      }
    }

    if (deletes.length > 0) {
      // A record with related records is kept: removing it would orphan them.
      // One check for the whole chunk; only when something has children is each looked at on its own.
      const all = await this.features.planRelatedDelete(
        itemId,
        layerKey,
        deletes.map((u) => u.c.entity),
        a.schema,
      );
      const withKids = new Set<string>();
      if (all.counts.length > 0) {
        for (const u of deletes) {
          const one = await this.features.planRelatedDelete(
            itemId,
            layerKey,
            [u.c.entity],
            a.schema,
          );
          if (one.counts.length > 0) withKids.add(u.c.entity);
        }
      }
      for (const u of deletes) {
        if (withKids.has(u.c.entity)) {
          skip(u.c, u.head, 'has_related');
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
          skip(u.c, u.head, 'changed_since_review');
          continue;
        }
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
        notice.removed.push(u.head.geometry);
      }
    }

    await this.insertRows(tx, user.orgId, a.runId, out);
    return {
      wrote: out.some((r) => r.writtenObs !== null),
      value: { counts, notice, stopped: false },
    };
  }

  /**
   * The restores run on a layer, newest first. Whoever may restore the layer
   * may see them all (who, when, how many); only the person who ran one may
   * undo it. With a search id, only the runs of that search (how a page that
   * lost an answer finds out whether the restore ran).
   */
  async listRuns(
    user: AuthUser,
    itemId: string,
    layerKey: string,
    opts: { searchId?: string; limit?: number } = {},
  ): Promise<{ items: RestoreRunListItem[] }> {
    if (opts.searchId !== undefined && !isUuid(opts.searchId))
      throw new HttpException({ message: 'searchId must be an id.' }, 400);
    const take = Math.min(Math.max(1, Math.trunc(opts.limit ?? 20)), 50);
    const rows = await this.prisma.restoreRun.findMany({
      where: {
        orgId: user.orgId,
        itemId,
        layerKey,
        ...(opts.searchId !== undefined ? { searchId: opts.searchId } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take,
      include: { user: { select: { id: true, fullName: true, username: true } } },
    });
    const undoers = rows.flatMap((r) => (r.undoneBy ? [r.undoneBy] : []));
    const undoerNames = new Map<string, string>();
    if (undoers.length > 0) {
      for (const u of await this.prisma.user.findMany({
        where: { orgId: user.orgId, id: { in: undoers } },
        select: { id: true, fullName: true, username: true },
      }))
        undoerNames.set(u.id, u.fullName || u.username);
    }
    return {
      items: rows.map((r) => ({
        id: r.id,
        status:
          r.status === 'applying' && Date.now() - r.lastProgressAt.getTime() > RESTORE_RUN_STALE_MS
            ? 'partial'
            : r.status,
        from: r.fromTime,
        to: r.toTime,
        mode: r.mode,
        removeAdded: r.removeAdded,
        includeEditedAfter: r.includeEditedAfter,
        counts: r.counts as Record<string, number>,
        undoCounts: r.undoCounts as Record<string, number> | null,
        createdAt: r.createdAt,
        finishedAt: r.finishedAt,
        undoneAt: r.undoneAt,
        by: { id: r.user.id, name: r.user.fullName || r.user.username },
        undoneBy: r.undoneBy
          ? { id: r.undoneBy, name: undoerNames.get(r.undoneBy) ?? 'Someone' }
          : null,
        mine: r.userId === user.id,
        searchId: r.searchId,
      })),
    };
  }

  /**
   * A run of this layer. The caller has already passed authorizeRestore for
   * the layer, so anyone who may restore it may read and undo its runs; the
   * item and layer in the query keep a run id from another layer or
   * organization a 404.
   */
  async getRun(
    _userId: string,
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
        last_progress_at: Date;
        user_id: string;
        by_name: string | null;
        undone_by: string | null;
        undone_by_name: string | null;
      }>
    >(Prisma.sql`
      SELECT ru.id::text AS id, ru.status, ru.from_time, ru.to_time, ru.mode, ru.remove_added, ru.include_edited_after,
             ru.counts, ru.undo_counts, ru.created_at, ru.finished_at, ru.undone_at, ru.last_progress_at,
             ru.user_id::text AS user_id, COALESCE(NULLIF(u.full_name, ''), u.username) AS by_name,
             ru.undone_by::text AS undone_by, COALESCE(NULLIF(ub.full_name, ''), ub.username) AS undone_by_name
      FROM restore_run ru
      LEFT JOIN "user" u ON u.id = ru.user_id
      LEFT JOIN "user" ub ON ub.id = ru.undone_by
      WHERE ru.id = ${runId}::uuid AND ru.item_id = ${itemId}::uuid AND ru.layer_key = ${layerKey}`);
    const r = rows[0];
    if (!r) throw notFound('Restore not found.');
    return {
      id: r.id,
      // A run still applying long after it began was cut short; it counts as partial.
      status:
        r.status === 'applying' &&
        Date.now() - new Date(r.last_progress_at).getTime() > RESTORE_RUN_STALE_MS
          ? 'partial'
          : r.status,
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
      by: { id: r.user_id, name: r.by_name ?? 'Someone' },
      undoneBy: r.undone_by ? { id: r.undone_by, name: r.undone_by_name ?? 'Someone' } : null,
    };
  }

  /** One page of what a run did, by record id. */
  async runRows(
    userId: string,
    runId: string,
    itemId: string,
    layerKey: string,
    page: { limit: number; after?: string; onlySkipped?: boolean; orgId?: string },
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
    const pageRows = more ? rows.slice(0, limit) : rows;
    const names = page.orgId
      ? await this.diff.recordNames(
          page.orgId,
          dataLayerScope(itemId, layerKey),
          pageRows.map((r) => r.entity),
        )
      : new Map<string, string>();
    const items = pageRows.map((r) => ({
      id: r.entity,
      name: names.get(r.entity) ?? null,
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
    // One undo at a time: take the claim or refuse. An undo that began long ago and
    // never finished (the server stopped) can be taken over and resumed.
    const claimed = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      UPDATE restore_run SET status = 'undoing', undo_started_at = now(), last_progress_at = now(), undone_by = ${user.id}::uuid
      WHERE id = ${runId}::uuid AND item_id = ${itemId}::uuid AND layer_key = ${layerKey}
        AND (status IN ('applied', 'partial')
             OR (status = 'applying'
                 AND last_progress_at < now() - (${RESTORE_RUN_STALE_MS} * interval '1 millisecond'))
             OR (status = 'undoing'
                 AND last_progress_at < now() - (${RESTORE_RUN_STALE_MS} * interval '1 millisecond')))
      RETURNING id::text AS id`);
    if (claimed.length === 0) {
      throw new HttpException(
        { message: 'This restore is already being undone.' },
        HttpStatus.CONFLICT,
      );
    }

    const scope = dataLayerScope(itemId, layerKey);
    const schema = await this.features.loadLayerSchema(itemId, layerKey);
    const check = fieldCheck(schema.fields);
    const principal = { sub: user.id, displayName: user.username ?? '' };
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
          // Still ours? Checked inside the layer's lock in every step, and stamped as progress.
          const mine = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
            UPDATE restore_run SET last_progress_at = now()
            WHERE id = ${runId}::uuid AND status = 'undoing' AND undone_by = ${user.id}::uuid
            RETURNING id::text AS id`);
          if (mine.length === 0) {
            return {
              wrote: false,
              value: { more: false, lost: true, notice: emptyNotice() },
            };
          }
          const rows = await tx.$queryRaw<Row[]>(Prisma.sql`
            SELECT entity::text AS entity, action, fields, geometry, prev_obs::text AS prev_obs, written_obs::text AS written_obs
            FROM restore_run_row
            WHERE run_id = ${runId}::uuid AND written_obs IS NOT NULL AND undo_status IS NULL
            ORDER BY entity LIMIT ${CHUNK}`);
          const notice: WriteNotice = {
            properties: [],
            inserted: [],
            updatedBefore: [],
            updatedAfter: [],
            removed: [],
          };
          if (rows.length === 0)
            return { wrote: false, value: { more: false, lost: false, notice } };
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
              if (ok.has(u.r.entity)) {
                notice.properties.push(u.attrs);
                notice.updatedBefore.push(u.head.geometry);
                notice.updatedAfter.push(u.geometry);
              }
              done.push({
                entity: u.r.entity,
                status: ok.has(u.r.entity) ? 'undone' : 'skipped',
                reason: ok.has(u.r.entity) ? null : 'edited_since',
              });
            }
          }
          if (creates.length > 0) {
            const made = await this.dataLayer.writeFeaturesCreateIdempotent(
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
            const fresh = new Set(
              made.filter((m) => !m.deduplicated).map((m) => m.globalId.toLowerCase()),
            );
            for (const u of creates) {
              const ok = fresh.has(u.r.entity.toLowerCase());
              if (ok) {
                notice.properties.push(u.attrs);
                notice.inserted.push(u.geometry);
              }
              done.push({
                entity: u.r.entity,
                status: ok ? 'undone' : 'skipped',
                reason: ok ? null : 'already_live',
              });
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
            if (ok) notice.removed.push(u.head.geometry);
            done.push({
              entity: u.r.entity,
              status: ok ? 'undone' : 'skipped',
              reason: ok ? null : 'edited_since',
            });
          }
          const values = done.map((d) => Prisma.sql`(${d.entity}::uuid, ${d.status}, ${d.reason})`);
          await tx.$executeRaw(Prisma.sql`
            UPDATE restore_run_row r SET undo_status = v.st, undo_reason = v.rs
            FROM (VALUES ${Prisma.join(values)}) AS v(entity, st, rs)
            WHERE r.run_id = ${runId}::uuid AND r.entity = v.entity`);
          return {
            wrote: done.some((d) => d.status === 'undone'),
            value: { more: true, lost: false, notice },
          };
        },
        { timeoutMs: CHUNK_TX_MS },
      );
      this.announce(itemId, layerKey, more.value.notice);
      if (more.value.lost) {
        // Another undo took over (this one looked stuck). Leave the run to it.
        throw new HttpException(
          { message: 'This restore is already being undone.' },
          HttpStatus.CONFLICT,
        );
      }
      if (!more.value.more) break;
    }
    // Counted from the rows, so a resumed undo reports the whole of it.
    const tally = await this.prisma.$queryRaw<Array<{ st: string | null; n: number }>>(Prisma.sql`
      SELECT undo_status AS st, count(*)::int AS n FROM restore_run_row
      WHERE run_id = ${runId}::uuid AND written_obs IS NOT NULL GROUP BY 1`);
    const counts: Record<string, number> = { undone: 0, skipped: 0 };
    for (const t of tally) if (t.st === 'undone' || t.st === 'skipped') counts[t.st] = t.n;
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE restore_run SET status = 'undone', undo_counts = ${JSON.stringify(counts)}::jsonb, undone_at = now()
      WHERE id = ${runId}::uuid AND status = 'undoing' AND undone_by = ${user.id}::uuid`);
    return { run: await this.getRun(user.id, runId, itemId, layerKey) };
  }
}
