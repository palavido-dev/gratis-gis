// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { Prisma as PrismaNs } from '@prisma/client';
import type { AssistantEditRow, Prisma } from '@prisma/client';
import type { FeatureField } from '@gratis-gis/shared-types';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { NEW_NAME_RULE, isValidNewFieldName } from '../data-layer/field-rename.js';
import { gpsReviewFieldNames } from '../data-layer/gps-accuracy-flag.js';
import { withFieldAdded, withFieldRemoved } from '../data-layer/calculate-new-field.js';
import { resolveV3LayerAccess } from '../data-layer/layer-access.js';
import { DataLayerFeaturesService, stripUnderscoreKeys } from '../data-layer/features.service.js';
import { DataLayerEngine } from '../engine/data-layer.js';
import { expressionTimeZone } from '../expressions/time-zone.js';
import { ItemsService } from '../items/items.service.js';
import { SharingService, featureScopeFilter, type FeatureScopeFilter } from '../items/sharing.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { normalizeOrgState, orgStateAllows } from '../org-state/org-state.js';
import {
  PlanAccumulator,
  countNonEmpty,
  editFacts,
  evaluateChunk,
  prepareCalc,
  prepareMapValues,
  prepareUpdateWhere,
  schemaHash,
  type CalcSpec,
  type MapValuesSpec,
  type UpdateWhereSpec,
  type ChunkFeature,
  type PreparedCalc,
} from './bulk-calc.js';

/**
 * Bulk edits on an existing data layer, as one batch per operation:
 * plan (a dry run that evaluates every row and writes nothing), apply
 * (chunked, journaled, guarded per row) and undo. This is the engine
 * only. Who may call it, the layer owner's opt-in, review versus auto
 * and the per-connection budgets are decided by the callers (the
 * portal Apply page, the assistant door), not here. Design:
 * plan/assistant-edit-tools-design.md, Revisions 2 and 3.
 *
 * Rules this class keeps:
 * - The caller is the person who owns the grant, never a service
 *   identity; their write scope on the layer applies row by row.
 * - Apply, resume and undo read the layer as of the plan's instant and
 *   write each row only if its head observation is still the one read.
 *   A row edited since is skipped and counted, never overwritten, and
 *   a row that only now matches is never read.
 * - Each chunk is its own short transaction; the journal rows are
 *   written in that transaction, so the journal and the data agree.
 * - Every query on the batch tables filters by org id; RLS is not
 *   relied on (an operator rollback script turns it off).
 */

/** Rows per chunk; a test lowers it to exercise paging. */
export const tuning = { chunkRows: 5_000, recheckMs: 3 * 60 * 1000 };
/** A plan stays approvable for this long. */
export const PLAN_TTL_MS = 24 * 60 * 60 * 1000;
/** Stop a run when this share of rows errors (checked once past 10,000 rows, and overall). */
export const ERROR_STOP_FIRST = 0.01;
export const ERROR_STOP_OVERALL = 0.05;
const FIRST_WINDOW = 10_000;
/** A running batch whose heartbeat is older than this has no live worker and may be taken over. */
export const STALE_RUN_MS = 2 * 60 * 1000;
/** One chunk's transaction and statement limit. */
const CHUNK_TX_MS = 60_000;
/** Chunk sizing: halve above the slow mark, double below the fast mark. */
const CHUNK_SLOW_MS = 2_000;
const CHUNK_FAST_MS = 800;
const MIN_CHUNK_ROWS = 250;

/** The holder of a batch's claim changed: this worker stops without touching the row. */
class LostClaim extends Error {}

interface Run {
  resolveUser: () => Promise<AuthUser | null>;
}
/** A run that goes past this stops where it is (journaled rows stay undoable) and reports partial. */
export const MAX_RUN_MS = 6 * 60 * 60 * 1000;

export type BulkOperation =
  | { kind: 'add_field'; field: { name: string; type: 'number' | 'string' | 'boolean'; label?: string } }
  | ({ kind: 'calculate_field' } & CalcSpec)
  | ({ kind: 'map_values' } & MapValuesSpec)
  | ({ kind: 'update_where' } & UpdateWhereSpec);

type RowOperation = Exclude<BulkOperation, { kind: 'add_field' }>;

export interface PlanInput {
  itemId: string;
  layerKey: string;
  operation: BulkOperation;
  grantId?: string;
  clientLabel?: string;
  requestId?: string;
}

export interface BatchRow {
  id: string;
  orgId: string;
  userId: string;
  itemId: string;
  layerKey: string;
  kind: string;
  status: string;
  operation: unknown;
  planHash: string;
  planAsOf: Date;
  schemaHash: string;
  counts: unknown;
  summary: unknown;
  rowsTotal: number;
  rowsDone: number;
  errorMessage: string | null;
  expiresAt: Date;
  createdAt: Date;
  appliedAt?: Date | null;
  claimToken?: string | null;
  runStartedAt?: Date | null;
}

@Injectable()
export class AssistantEditService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly items: ItemsService,
    private readonly sharing: SharingService,
    private readonly features: DataLayerFeaturesService,
    private readonly dataLayer: DataLayerEngine,
  ) {}

  // ------------------------------------------------------------------ plan

  async plan(user: AuthUser, input: PlanInput) {
    if (input.requestId && input.grantId) {
      const again = await this.prisma.assistantEditBatch.findFirst({
        where: { orgId: user.orgId, grantId: input.grantId, requestId: input.requestId },
      });
      if (again) return this.view(again as BatchRow);
    }
    const access = await this.access(user, input.itemId, input.layerKey);
    const schema = await this.features.loadLayerSchema(input.itemId, input.layerKey);
    const fields = schema.fields as FeatureField[];
    const sHash = schemaHash(fields);
    // Taken under the item lock, so every write stamped before this instant has committed.
    const planAsOf = await this.lockedInstant(access.item.orgId, input.itemId);
    const protectedFields = this.protectedFields(fields);

    let counts: Record<string, unknown>;
    let summary: Record<string, unknown>;
    let rowsTotal = 0;
    const op = input.operation;
    if (op.kind === 'add_field') {
      this.validateNewField(op.field, fields);
      counts = { willAddField: 1 };
      summary = { field: op.field, confirmRequired: false };
    } else {
      const prepared = await this.prepare(op, access.item.orgId, fields, schema.pickLists, protectedFields);
      const acc = new PlanAccumulator();
      await this.streamLayer(input.itemId, input.layerKey, planAsOf, access.scopeFilter, access.isTable, async (page) => {
        acc.add(evaluateChunk(prepared, page), countNonEmpty(page, prepared.spec.field));
      });
      counts = acc.counts();
      summary = { ...acc.summary(), confirmRequired: acc.confirmRequired(), facts: editFacts(prepared, op) };
      rowsTotal = acc.willChange;
    }
    const hash = createHash('sha256')
      .update(JSON.stringify({ i: input.itemId, l: input.layerKey, op, s: sHash }))
      .digest('hex');
    const row = await this.prisma.assistantEditBatch.create({
      data: {
        orgId: user.orgId,
        userId: user.id,
        itemId: input.itemId,
        layerKey: input.layerKey,
        kind: op.kind,
        status: 'planned',
        mode: 'review',
        operation: op as unknown as Prisma.InputJsonValue,
        planHash: hash,
        planAsOf,
        schemaHash: sHash,
        counts: counts as Prisma.InputJsonValue,
        summary: summary as Prisma.InputJsonValue,
        rowsTotal,
        expiresAt: new Date(planAsOf.getTime() + PLAN_TTL_MS),
        ...(input.grantId ? { grantId: input.grantId } : {}),
        ...(input.clientLabel ? { clientLabel: input.clientLabel } : {}),
        ...(input.requestId ? { requestId: input.requestId } : {}),
      },
    });
    return this.view(row as BatchRow);
  }

  // ----------------------------------------------------------------- apply

  /**
   * Run a planned batch to the end in this call (tests, and a field add).
   * `planHash` must be the hash the plan returned, so an approval is for
   * exactly that operation on that schema.
   */
  async apply(user: AuthUser, batchId: string, planHash: string) {
    const batch = await this.checkApprovable(user, batchId, planHash, true);
    const claimed = await this.claim(batch);
    return this.execute(user, claimed, { resolveUser: async () => user });
  }

  /**
   * Approve a plan. A field add is quick and runs now; a row operation is
   * queued for the worker, which runs it outside any request, beats a
   * heartbeat, and can be resumed after a restart.
   */
  async approve(user: AuthUser, batchId: string, planHash: string) {
    const batch = await this.checkApprovable(user, batchId, planHash, false);
    if ((batch.operation as BulkOperation).kind === 'add_field') {
      const claimed = await this.claim(batch);
      return this.execute(user, claimed, { resolveUser: async () => user });
    }
    const queued = await this.prisma.assistantEditBatch.updateMany({
      where: { id: batch.id, orgId: user.orgId, status: { in: ['planned', 'awaiting_review'] } },
      data: { status: 'queued' },
    });
    if (queued.count !== 1) throw new ConflictException('This batch is already queued or running.');
    return this.view({ ...batch, status: 'queued' });
  }

  /** Stop a batch: not started yet, it is cancelled now; running, it stops before its next chunk. */
  async cancel(user: AuthUser, batchId: string) {
    const batch = await this.own(user, batchId);
    const now = await this.prisma.assistantEditBatch.updateMany({
      where: { id: batch.id, orgId: user.orgId, status: { in: ['planned', 'awaiting_review', 'queued'] } },
      data: { status: 'cancelled' },
    });
    if (now.count === 1) return this.view({ ...batch, status: 'cancelled' });
    if (batch.status !== 'running') throw new ConflictException(`A ${batch.status} batch cannot be cancelled.`);
    const summary = { ...(batch.summary as object), cancelRequested: true };
    await this.prisma.assistantEditBatch.updateMany({
      where: { id: batch.id, orgId: user.orgId, status: 'running' },
      data: { summary: summary as Prisma.InputJsonValue },
    });
    return this.view({ ...batch, summary });
  }

  /** Batches of one org allowed to run at once on a worker. */
  static readonly PER_ORG_RUNNING = 2;
  /** When each org last had a batch claimed, so the next claim goes to the org served longest ago. */
  private readonly lastServed = new Map<string, number>();
  /** Rows per chunk after the latest adjustment (for tests and logs). */
  currentChunkRows = tuning.chunkRows;

  /**
   * Worker: claim the next batch. Candidates are the queued batches and the
   * running ones whose worker stopped beating. Orgs are served in turn (the
   * org claimed longest ago first, the oldest batch within it), an org with
   * its share already running waits, and a batch whose layer is busy is
   * skipped so the queue never stalls behind it. Returns the claimed batch,
   * carrying the claim token, or null.
   */
  async claimNext(): Promise<BatchRow | null> {
    const candidates = (await this.prisma.assistantEditBatch.findMany({
      where: {
        OR: [
          { status: 'queued' },
          { status: 'running', heartbeatAt: { lt: new Date(Date.now() - STALE_RUN_MS) } },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: 200,
    })) as BatchRow[];
    if (candidates.length === 0) return null;
    const order = [...candidates].sort(
      (a, b) =>
        (this.lastServed.get(a.orgId) ?? 0) - (this.lastServed.get(b.orgId) ?? 0) ||
        a.createdAt.getTime() - b.createdAt.getTime(),
    );
    const liveByOrg = new Map<string, number>();
    for (const c of order) {
      if (c.status === 'queued') {
        let live = liveByOrg.get(c.orgId);
        if (live === undefined) {
          live = await this.prisma.assistantEditBatch.count({
            where: { orgId: c.orgId, status: 'running', heartbeatAt: { gte: new Date(Date.now() - STALE_RUN_MS) } },
          });
          liveByOrg.set(c.orgId, live);
        }
        if (live >= AssistantEditService.PER_ORG_RUNNING) continue;
      }
      try {
        const claimed = await this.claim(c);
        this.lastServed.set(c.orgId, Date.now());
        return claimed;
      } catch (err) {
        if (err instanceof ConflictException) continue; // busy layer or taken by another worker
        throw err;
      }
    }
    return null;
  }

  /**
   * Worker: run a claimed batch as the person who approved it. `resolveUser`
   * answers with that person's live principal, or null when they can no
   * longer run it; it is asked now and again every few minutes of the run.
   */
  async runClaimed(batch: BatchRow, resolveUser: () => Promise<AuthUser | null>) {
    const user = await resolveUser();
    if (!user) {
      await this.failClaimed(batch, 'The person who approved this edit can no longer run it.');
      return null;
    }
    return this.execute(user, batch, { resolveUser });
  }

  /** Worker: end a claimed batch that cannot run. Only the holder of the claim may. */
  async failClaimed(batch: BatchRow, message: string) {
    await this.prisma.assistantEditBatch.updateMany({
      where: { id: batch.id, orgId: batch.orgId, ...(batch.claimToken ? { claimToken: batch.claimToken } : {}) },
      data: { status: 'failed', errorMessage: message.slice(0, 500) },
    });
  }

  /** Heartbeat; counts only for the worker that holds the claim. */
  async beat(batch: BatchRow) {
    await this.prisma.assistantEditBatch.updateMany({
      where: { id: batch.id, orgId: batch.orgId, status: 'running', claimToken: batch.claimToken ?? '' },
      data: { heartbeatAt: new Date() },
    });
  }

  /** The member can still act: not deleted, disabled, a guest, auto-disabled, and the org accepts writes. */
  async isLiveMember(userId: string, orgId: string): Promise<boolean> {
    const row = await this.prisma.user.findFirst({
      where: { id: userId, orgId },
      select: { deletedAt: true, disabledAt: true, autoDisableAt: true, orgRole: true, org: { select: { state: true } } },
    });
    if (
      !row ||
      row.deletedAt !== null ||
      row.disabledAt !== null ||
      row.orgRole === 'guest' ||
      (row.autoDisableAt !== null && row.autoDisableAt.getTime() <= Date.now() && row.orgRole !== 'admin')
    ) {
      return false;
    }
    return orgStateAllows(normalizeOrgState(row.org?.state), 'write', { isAdmin: row.orgRole === 'admin' });
  }

  private async checkApprovable(user: AuthUser, batchId: string, planHash: string, allowRunning: boolean): Promise<BatchRow> {
    const batch = await this.own(user, batchId);
    if (batch.planHash !== planHash) throw new ConflictException('The plan changed. Plan it again.');
    const ok = ['planned', 'awaiting_review', ...(allowRunning ? ['running'] : [])];
    if (!ok.includes(batch.status)) {
      throw new ConflictException(`This batch is ${batch.status} and cannot be applied.`);
    }
    if (batch.expiresAt.getTime() < Date.now() && batch.status !== 'running') {
      await this.setStatus(batch, 'expired');
      throw new ConflictException('This plan expired. Plan it again.');
    }
    return batch;
  }

  /**
   * Take the batch: one atomic update that sets a fresh claim token and, the
   * first time only, the run's start. A running batch is taken over only
   * when its worker stopped beating; the worker it was taken from finds its
   * token gone at the next chunk and stops.
   */
  private async claim(batch: BatchRow): Promise<BatchRow> {
    const token = randomUUID();
    let claimed: { count: number };
    try {
      claimed = await this.prisma.assistantEditBatch.updateMany({
        where: {
          id: batch.id,
          orgId: batch.orgId,
          OR: [
            { status: { in: ['planned', 'awaiting_review', 'queued'] } },
            { status: 'running', heartbeatAt: { lt: new Date(Date.now() - STALE_RUN_MS) } },
          ],
        },
        data: { status: 'running', heartbeatAt: new Date(), claimToken: token, runStartedAt: batch.runStartedAt ?? new Date() },
      });
    } catch (err) {
      if (err instanceof PrismaNs.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException('Another bulk edit is already running on this layer. Wait for it to finish.');
      }
      throw err;
    }
    if (claimed.count !== 1) throw new ConflictException('This batch is already being applied.');
    const row = await this.prisma.assistantEditBatch.findFirst({ where: { id: batch.id, orgId: batch.orgId } });
    return row as BatchRow;
  }

  /** Run a claimed batch: the same code for the inline path, the worker and a resume. */
  private async execute(user: AuthUser, batch: BatchRow, run: Run) {
    const op = batch.operation as BulkOperation;
    try {
      const access = await this.access(user, batch.itemId, batch.layerKey);
      const schema = await this.features.loadLayerSchema(batch.itemId, batch.layerKey);
      const fields = schema.fields as FeatureField[];
      if (op.kind === 'add_field') {
        // The name may have been taken since the plan; the schema hash is not checked for add_field.
        this.validateNewField(op.field, fields);
        await this.applyAddField(user, batch, op, access.item);
        return await this.finish(batch, 'applied', { added: 1 });
      }
      if (schemaHash(fields) !== batch.schemaHash) {
        throw new ConflictException("The layer's fields changed since the plan. Plan it again.");
      }
      const prepared = await this.prepare(op, access.item.orgId, fields, schema.pickLists, this.protectedFields(fields));
      return await this.applyCalculation(user, batch, prepared, access.scopeFilter, access.isTable, run);
    } catch (err) {
      if (err instanceof LostClaim) {
        // Another worker owns the batch now; leave its row alone.
        return this.view((await this.prisma.assistantEditBatch.findFirst({ where: { id: batch.id, orgId: batch.orgId } })) as BatchRow);
      }
      await this.prisma.assistantEditBatch.updateMany({
        where: { id: batch.id, orgId: batch.orgId, claimToken: batch.claimToken ?? '' },
        data: { status: 'failed', errorMessage: err instanceof Error ? err.message.slice(0, 500) : 'failed' },
      });
      throw err;
    }
  }

  private async applyAddField(
    user: AuthUser,
    batch: BatchRow,
    op: Extract<BulkOperation, { kind: 'add_field' }>,
    item: { data: unknown; updatedAt: Date | string },
  ) {
    const field: FeatureField = {
      name: op.field.name,
      type: op.field.type,
      label: op.field.label?.trim() || op.field.name,
      nullable: true,
    };
    await this.items.update(user, batch.itemId, {
      data: withFieldAdded(item.data, batch.layerKey, field) as Prisma.InputJsonValue,
      expectedUpdatedAt: new Date(item.updatedAt).toISOString(),
    });
  }

  private async applyCalculation(
    initialUser: AuthUser,
    batch: BatchRow,
    p: PreparedCalc,
    scopeFilter: FeatureScopeFilter,
    isTable: boolean,
    run: Run,
  ) {
    let user = initialUser;
    const principal = () => ({ sub: user.id, displayName: user.username ?? '' });
    // Rows this batch already wrote (a resume) count; the pass below sees every row again,
    // so skipped and failed rows are counted afresh and the numbers are true after a takeover.
    const counts = {
      applied: await this.prisma.assistantEditRow.count({ where: { batchId: batch.id, orgId: batch.orgId } }),
      skippedEdited: 0,
      errors: 0,
    };
    let seen = 0;
    let stopped: string | null = null;
    let cancelled = false;
    let failedAccess = false;
    let rows = tuning.chunkRows;
    let lastCheck = Date.now();
    const startedAt = (batch.runStartedAt ?? new Date()).getTime();

    await this.streamLayer(batch.itemId, batch.layerKey, batch.planAsOf, scopeFilter, isTable, async (page) => {
      // Before every chunk, including the first after a takeover: do I still hold the batch,
      // was a cancel asked, is the time up, and may the person still do this.
      const live = await this.prisma.assistantEditBatch.findFirst({
        where: { id: batch.id, orgId: batch.orgId },
        select: { claimToken: true, status: true, summary: true },
      });
      if (!live || live.status !== 'running' || live.claimToken !== batch.claimToken) throw new LostClaim();
      if ((live.summary as { cancelRequested?: boolean } | null)?.cancelRequested) {
        cancelled = true;
        stopped = 'Cancelled. Rows already written stay and can be undone.';
        return false;
      }
      if (Date.now() - startedAt > MAX_RUN_MS) {
        stopped = 'Stopped: this run took longer than the time allowed. Rows already written stay and can be undone.';
        return false;
      }
      if (Date.now() - lastCheck > tuning.recheckMs) {
        lastCheck = Date.now();
        try {
          const u = await run.resolveUser();
          if (!u) throw new ForbiddenException('The person who approved this edit can no longer run it.');
          await this.access(u, batch.itemId, batch.layerKey);
          user = u;
        } catch (err) {
          failedAccess = true;
          stopped = `Stopped: ${err instanceof Error ? err.message : 'the person can no longer edit this layer'}. Rows already written stay and can be undone.`;
          return false;
        }
      }

      const outcomes = evaluateChunk(p, page);
      seen += outcomes.length;
      counts.errors += outcomes.filter((o) => o.kind === 'error' || (o.kind === 'change' && o.head === undefined)).length;
      const changes = outcomes.flatMap((o) => (o.kind === 'change' && o.head !== undefined ? [o] : []));
      // Resume: rows this batch already wrote have a journal row.
      const done = changes.length
        ? new Set(
            (
              await this.prisma.assistantEditRow.findMany({
                where: { batchId: batch.id, orgId: batch.orgId, entity: { in: changes.map((c) => c.id) } },
                select: { entity: true },
              })
            ).map((r: { entity: string }) => r.entity),
          )
        : new Set<string>();
      const todo = changes.filter((c) => !done.has(c.id));
      const wroteAt = Date.now();
      if (todo.length > 0) {
        const committed = await this.dataLayer.commitLayerSync(batch.itemId, batch.layerKey, async ({ tx, source }) => {
          const stamped = { ...source, details: { ...(source.details ?? {}), assistantBatch: batch.id } };
          const written = await this.dataLayer.writeFeaturesUpdate(
            todo.map((c) => ({
              itemId: batch.itemId,
              layerId: batch.layerKey,
              globalId: c.id,
              principal: principal(),
              source: stamped,
              properties: c.properties,
              geometry: (isTable ? null : c.geometry) as never,
              expectedHeadObservationId: c.head!,
            })),
            tx,
          );
          const byId = new Map(todo.map((c) => [c.id, c]));
          if (written.applied.length > 0) {
            await tx.assistantEditRow.createMany({
              data: written.applied.map((a) => {
                const c = byId.get(a.globalId)!;
                const had = c.before !== undefined && c.before !== null;
                return {
                  batchId: batch.id,
                  orgId: batch.orgId,
                  entity: a.globalId,
                  headBefore: c.head!,
                  afterObs: a.observationId,
                  before: (had ? { [p.spec.field]: c.before } : {}) as Prisma.InputJsonValue,
                  absent: had ? [] : [p.spec.field],
                  status: 'applied',
                };
              }),
              skipDuplicates: true,
            });
          }
          return { wrote: written.applied.length > 0, value: written };
        }, { timeoutMs: CHUNK_TX_MS });
        counts.applied += committed.value.applied.length;
        counts.skippedEdited += committed.value.conflicts.length;
        // Chunks aim for about a second: halve on a slow one, grow back on a quick one.
        const took = Date.now() - wroteAt;
        if (took > CHUNK_SLOW_MS) rows = Math.max(MIN_CHUNK_ROWS, Math.floor(rows / 2));
        else if (took < CHUNK_FAST_MS) rows = Math.min(tuning.chunkRows, rows * 2);
        this.currentChunkRows = rows;
      }
      await this.prisma.assistantEditBatch.updateMany({
        where: { id: batch.id, orgId: batch.orgId, claimToken: batch.claimToken ?? '' },
        data: { rowsDone: counts.applied, heartbeatAt: new Date() },
      });
      const rate = counts.errors / Math.max(seen, 1);
      if ((seen >= FIRST_WINDOW && rate > ERROR_STOP_FIRST) || rate > ERROR_STOP_OVERALL) {
        stopped = `Stopped: ${counts.errors} of ${seen} rows failed the expression.`;
        return false;
      }
      return true;
    }, () => rows);
    const result = { ...counts, journaled: counts.applied };
    if (failedAccess) return this.finish(batch, 'partial', result, stopped ?? undefined);
    if (stopped) return this.finish(batch, cancelled ? 'cancelled' : 'partial', result, stopped);
    return this.finish(batch, counts.skippedEdited > 0 ? 'partial' : 'applied', result);
  }

  // ------------------------------------------------------------------ undo

  async undo(user: AuthUser, batchId: string) {
    const batch = await this.own(user, batchId);
    if (batch.status !== 'applied' && batch.status !== 'partial' && !(batch.status === 'cancelled' && batch.appliedAt)) {
      throw new ConflictException(`A ${batch.status} batch cannot be undone.`);
    }
    const access = await this.access(user, batch.itemId, batch.layerKey);
    const op = batch.operation as BulkOperation;
    const counts = { restored: 0, skippedEdited: 0 };
    if (op.kind === 'add_field') {
      const item = await this.items.get(user, batch.itemId);
      const populated = await this.fieldHasValues(batch, op.field.name, access.scopeFilter, access.isTable);
      if (populated) {
        throw new ConflictException(`"${op.field.name}" now holds values, so it was kept. Clear or recalculate them first.`);
      }
      await this.items.update(user, batch.itemId, {
        data: withFieldRemoved(item.data, batch.layerKey, op.field.name) as Prisma.InputJsonValue,
        expectedUpdatedAt: new Date(item.updatedAt).toISOString(),
      });
    } else {
      const principal = { sub: user.id, displayName: user.username ?? '' };
      let after: string | null = null;
      for (;;) {
        const rows: AssistantEditRow[] = await this.prisma.assistantEditRow.findMany({
          where: { batchId: batch.id, orgId: user.orgId, status: 'applied', ...(after ? { entity: { gt: after } } : {}) },
          orderBy: { entity: 'asc' },
          take: tuning.chunkRows,
        });
        if (rows.length === 0) break;
        after = rows[rows.length - 1]!.entity;
        const current = (
          await this.dataLayer.listFeatures({
            itemId: batch.itemId,
            layerId: batch.layerKey,
            entityIds: rows.map((r) => r.entity),
            limit: rows.length,
            ...access.scopeFilter,
            ...(access.isTable ? { isTable: true } : {}),
          })
        ).features;
        const byId = new Map(current.map((f) => [String(f.id), f]));
        const restorable = rows.flatMap((r) => {
          const f = byId.get(r.entity);
          if (!f || f.properties['_observation_id'] !== r.afterObs) return [];
          const props = stripUnderscoreKeys(f.properties as Record<string, unknown>);
          const before = (r.before ?? {}) as Record<string, unknown>;
          for (const k of r.absent) delete props[k];
          Object.assign(props, before);
          return [{ r, f, props }];
        });
        const restorableIds = new Set(restorable.map((x) => x.r.entity));
        if (restorable.length > 0) {
          await this.dataLayer.commitLayerSync(batch.itemId, batch.layerKey, async ({ tx, source }) => {
            const stamped = { ...source, details: { ...(source.details ?? {}), assistantBatch: batch.id, assistantUndo: true } };
            const written = await this.dataLayer.writeFeaturesUpdate(
              restorable.map((x) => ({
                itemId: batch.itemId,
                layerId: batch.layerKey,
                globalId: x.r.entity,
                principal,
                source: stamped,
                properties: x.props,
                geometry: (access.isTable ? null : (x.f.geometry ?? null)) as never,
                expectedHeadObservationId: x.r.afterObs!,
              })),
              tx,
            );
            const ok = written.applied.map((a) => a.globalId);
            if (ok.length > 0) {
              await tx.assistantEditRow.updateMany({
                where: { batchId: batch.id, orgId: user.orgId, entity: { in: ok } },
                data: { status: 'restored' },
              });
            }
            // A row edited between the read and the write comes back as a conflict.
            const lost = written.conflicts.map((c) => c.globalId);
            if (lost.length > 0) {
              await tx.assistantEditRow.updateMany({
                where: { batchId: batch.id, orgId: user.orgId, entity: { in: lost } },
                data: { status: 'restore_skipped' },
              });
            }
            counts.restored += ok.length;
            counts.skippedEdited += lost.length;
            return { wrote: ok.length > 0, value: written };
          }, { timeoutMs: CHUNK_TX_MS });
        }
        const skipped = rows.filter((r) => !restorableIds.has(r.entity)).map((r) => r.entity);
        if (skipped.length > 0) {
          await this.prisma.assistantEditRow.updateMany({
            where: { batchId: batch.id, orgId: user.orgId, entity: { in: skipped } },
            data: { status: 'restore_skipped' },
          });
        }
        counts.skippedEdited += skipped.length;
      }
    }
    await this.prisma.assistantEditBatch.updateMany({
      where: { id: batch.id, orgId: user.orgId },
      data: { status: 'undone', undoneAt: new Date(), counts: { ...(batch.counts as object), undo: counts } as Prisma.InputJsonValue },
    });
    return { batchId: batch.id, ...counts };
  }

  async get(user: AuthUser, batchId: string) {
    return this.view(await this.own(user, batchId));
  }

  // --------------------------------------------------------------- helpers

  private async own(user: AuthUser, batchId: string): Promise<BatchRow> {
    const row = await this.prisma.assistantEditBatch.findFirst({
      where: { id: batchId, orgId: user.orgId, userId: user.id },
    });
    if (!row) throw new NotFoundException('Batch not found');
    return row as BatchRow;
  }

  private view(b: BatchRow) {
    return {
      batchId: b.id,
      kind: b.kind,
      status: b.status,
      planHash: b.planHash,
      counts: b.counts,
      summary: b.summary,
      rowsTotal: b.rowsTotal,
      rowsDone: b.rowsDone,
      expiresAt: b.expiresAt.toISOString(),
      ...(b.errorMessage ? { error: b.errorMessage } : {}),
    };
  }

  private async finish(batch: BatchRow, status: 'applied' | 'partial' | 'cancelled', result: Record<string, unknown>, message?: string) {
    await this.prisma.assistantEditBatch.updateMany({
      where: { id: batch.id, orgId: batch.orgId, claimToken: batch.claimToken ?? '' },
      data: {
        status,
        appliedAt: new Date(),
        counts: { ...(batch.counts as object), apply: result } as Prisma.InputJsonValue,
        ...(message ? { errorMessage: message } : {}),
      },
    });
    return this.view(await this.own({ id: batch.userId, orgId: batch.orgId } as AuthUser, batch.id));
  }

  private async setStatus(batch: BatchRow, status: string) {
    await this.prisma.assistantEditBatch.updateMany({ where: { id: batch.id, orgId: batch.orgId }, data: { status } });
  }

  /** v1: an all-rows write scope on the layer, resolved the way every feature route does. */
  private async access(user: AuthUser, itemId: string, layerKey: string) {
    const a = await resolveV3LayerAccess({ items: this.items, sharing: this.sharing }, user, itemId, layerKey, 'write');
    if (a.rowScope !== 'all') {
      throw new ForbiddenException('Assistant bulk edits need permission to edit all rows of this layer.');
    }
    // A caller limited to an area cannot see the rest of the layer, so a field added or
    // removed here would change rows they cannot check. Not offered in v1.
    if (a.geoLimit) {
      throw new ForbiddenException('Assistant bulk edits need permission to edit the whole layer, not only an area of it.');
    }
    return { ...a, scopeFilter: featureScopeFilter(a.scope) };
  }

  /** Fields an assistant never writes: system keys and the GPS review columns. */
  private protectedFields(fields: readonly FeatureField[]): Set<string> {
    return new Set<string>([...gpsReviewFieldNames(fields as FeatureField[])]);
  }

  private validateNewField(f: { name: string; type: string }, existing: readonly FeatureField[]) {
    if (!isValidNewFieldName(f.name)) throw new BadRequestException(NEW_NAME_RULE);
    if (existing.some((e) => e.name.toLowerCase() === f.name.toLowerCase())) {
      throw new BadRequestException(`This layer already has a field called "${f.name}".`);
    }
  }

  private async prepare(
    op: RowOperation,
    orgId: string,
    fields: FeatureField[],
    pickLists: Parameters<typeof prepareCalc>[2],
    protectedFields: ReadonlySet<string>,
  ): Promise<PreparedCalc> {
    const tz = await expressionTimeZone(this.prisma, orgId);
    const opts = { protectedFields };
    if (op.kind === 'map_values') {
      return prepareMapValues({ field: op.field, sourceField: op.sourceField, mapping: op.mapping }, fields, pickLists, tz, opts);
    }
    if (op.kind === 'update_where') {
      return prepareUpdateWhere({ field: op.field, where: op.where, value: op.value }, fields, pickLists, tz, opts);
    }
    return prepareCalc({ field: op.field, expression: op.expression, outputType: op.outputType }, fields, pickLists, tz, opts);
  }

  /** Pages of features as of one instant, keyed by entity, under the caller's scope. */
  private async streamLayer(
    itemId: string,
    layerKey: string,
    asOf: Date,
    scopeFilter: FeatureScopeFilter,
    isTable: boolean,
    onPage: (page: ChunkFeature[]) => Promise<void | boolean>,
    pageSize: () => number = () => tuning.chunkRows,
  ) {
    let after: string | null = null;
    for (;;) {
      const page = await this.features.readFeaturePage(
        itemId,
        layerKey,
        { at: asOf.toISOString(), ...scopeFilter, ...(isTable ? { isTable: true } : {}) },
        { after, pageSize: pageSize() },
      );
      if (page.features.length > 0) {
        const go = await onPage(
          page.features.map((f) => ({
            id: String(f.id),
            properties: f.properties as Record<string, unknown>,
            geometry: f.geometry ?? null,
          })),
        );
        if (go === false) break;
      }
      if (!page.nextCursor) break;
      after = page.nextCursor;
    }
  }

  /** The instant a plan reads the layer at, taken while holding the item lock (see plan()). */
  private async lockedInstant(orgId: string, itemId: string): Promise<Date> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM item WHERE id = ${itemId}::uuid AND org_id = ${orgId}::uuid FOR UPDATE`;
      return new Date();
    });
  }

  private async fieldHasValues(batch: BatchRow, field: string, scopeFilter: FeatureScopeFilter, isTable: boolean): Promise<boolean> {
    let found = false;
    await this.streamLayer(batch.itemId, batch.layerKey, new Date(), scopeFilter, isTable, async (page) => {
      if (page.some((f) => f.properties[field] !== null && f.properties[field] !== undefined && f.properties[field] !== '')) found = true;
    });
    return found;
  }
}
