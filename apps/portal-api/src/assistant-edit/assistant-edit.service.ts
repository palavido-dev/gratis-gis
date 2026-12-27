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
import type { SourceRef } from '@gratis-gis/engine';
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
  OVERWRITE_CONFIRM_SHARE,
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
import {
  checkIds,
  evaluateUpdateRows,
  prepareAddRows,
  prepareUpdateRows,
  type AddRowsSpec,
  type DeleteRowsSpec,
  type UpdateRowsSpec,
} from './row-edits.js';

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

/** A claim token no row holds, so a missing one never matches by accident. */
const NO_TOKEN = '00000000-0000-0000-0000-000000000000';
const URL_FIELD = /(^|_)(url|link|href|website|web)(_|$)/i;

interface Run {
  resolveUser: () => Promise<AuthUser | null>;
}
/** A run that goes past this stops where it is (journaled rows stay undoable) and reports partial. */
export const MAX_RUN_MS = 6 * 60 * 60 * 1000;

export type BulkOperation =
  | { kind: 'add_field'; field: { name: string; type: 'number' | 'string' | 'boolean'; label?: string } }
  | ({ kind: 'calculate_field' } & CalcSpec)
  | ({ kind: 'map_values' } & MapValuesSpec)
  | ({ kind: 'update_where' } & UpdateWhereSpec)
  | ({ kind: 'update_rows' } & UpdateRowsSpec)
  | ({ kind: 'add_rows' } & AddRowsSpec)
  | ({ kind: 'delete_rows' } & DeleteRowsSpec);

/** Operations that name their rows (by id, or new rows) instead of a column over the whole layer. */
type ByIdOperation = Extract<BulkOperation, { kind: 'update_rows' | 'add_rows' | 'delete_rows' }>;
type RowOperation = Exclude<BulkOperation, { kind: 'add_field' } | ByIdOperation>;
/**
 * Plans write rows without running the layer's rules, so on a layer that
 * has enabled rules an approved plan could get around a block constraint
 * or leave a calculated field stale. Until plans run the rules, only a
 * field add and a row delete are allowed there. Checked when the plan is
 * made and again when it is applied.
 */
export function assertRulesAllow(op: BulkOperation, rules: ReadonlyArray<{ enabled?: boolean }> | undefined): void {
  if (!(rules ?? []).some((r) => r.enabled !== false)) return;
  if (op.kind === 'add_field' || op.kind === 'delete_rows') return;
  throw new BadRequestException(
    'This layer has rules (calculated fields or checks). Assistants cannot change its rows yet, because they would skip those rules. Edit the rows in the portal or the field apps.',
  );
}

const isById = (op: BulkOperation): op is ByIdOperation =>
  op.kind === 'update_rows' || op.kind === 'add_rows' || op.kind === 'delete_rows';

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

/** JSON with object keys in a fixed order, so equal requests hash equally. */
function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** Hash of the whole request a plan was made for (item, layer and operation). */
export function requestHash(input: { itemId: string; layerKey: string; operation: unknown }): string {
  return createHash('sha256')
    .update(canonicalJson({ i: input.itemId, l: input.layerKey, o: input.operation }))
    .digest('hex');
}

function withoutRequestHash(summary: unknown): unknown {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return summary;
  const { requestHash: _drop, ...rest } = summary as Record<string, unknown>;
  return rest;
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
      if (again) {
        // The same request id must mean the same request. A different one is refused, so an
        // assistant never reports a plan it did not make. Access is checked again too.
        const was = again.operation as { kind?: string; ids?: unknown };
        const now = input.operation as { kind?: string; ids?: unknown };
        const sameIds = !('ids' in now) || JSON.stringify(was.ids) === JSON.stringify(now.ids);
        // The plan also keeps a hash of the whole request it was made for, so a different
        // expression or filter under the same id is refused too.
        const wasHash = (again.summary as { requestHash?: unknown } | null)?.requestHash;
        const sameRequest = typeof wasHash !== 'string' || wasHash === requestHash(input);
        if (
          again.itemId !== input.itemId ||
          again.layerKey !== input.layerKey ||
          was.kind !== now.kind ||
          !sameIds ||
          !sameRequest
        ) {
          throw new ConflictException('That requestId was used for a different request. Use a new requestId.');
        }
        await this.access(user, input.itemId, input.layerKey);
        return this.view(again as BatchRow);
      }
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
    let op = input.operation;
    assertRulesAllow(op, schema.rules);
    if (op.kind === 'add_field') {
      this.validateNewField(op.field, fields);
      counts = { willAddField: 1 };
      summary = { field: op.field, confirmRequired: false };
    } else if (isById(op)) {
      const planned = await this.planById(op, { fields, pickLists: schema.pickLists, protectedFields, access, planAsOf, layerKey: input.layerKey, itemId: input.itemId });
      op = planned.op;
      counts = planned.counts;
      summary = planned.summary;
      rowsTotal = planned.rowsTotal;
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
        summary: (input.requestId
          ? { ...summary, requestHash: requestHash(input) }
          : summary) as Prisma.InputJsonValue,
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
    // A person who has lost the right to edit this layer is told now, not by a failed batch later.
    await this.access(user, batch.itemId, batch.layerKey);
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
    const candidate = () => ({
      OR: [
        { status: 'queued' },
        { status: 'running', heartbeatAt: { lt: new Date(Date.now() - STALE_RUN_MS) } },
      ],
    });
    // Every org with something waiting, whatever its backlog, then the org claimed longest ago first.
    const orgs = (
      await this.prisma.assistantEditBatch.findMany({ where: candidate(), distinct: ['orgId'], select: { orgId: true } })
    )
      .map((o) => o.orgId)
      .sort((a, b) => (this.lastServed.get(a) ?? 0) - (this.lastServed.get(b) ?? 0));
    for (const orgId of orgs) {
      const waiting = await this.prisma.assistantEditBatch.count({
        where: { orgId, status: 'running', heartbeatAt: { gte: new Date(Date.now() - STALE_RUN_MS) } },
      });
      const room = waiting < AssistantEditService.PER_ORG_RUNNING;
      const batches = (await this.prisma.assistantEditBatch.findMany({
        where: { orgId, ...candidate() },
        orderBy: { createdAt: 'asc' },
        take: 50,
      })) as BatchRow[];
      for (const c of batches) {
        // An org with its share already running waits, but a stalled run of its own may still be taken over.
        if (c.status === 'queued' && !room) continue;
        try {
          const claimed = await this.claim(c);
          this.lastServed.set(orgId, Date.now());
          return claimed;
        } catch (err) {
          if (err instanceof ConflictException) continue; // busy layer or taken by another worker
          throw err;
        }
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
      where: { id: batch.id, orgId: batch.orgId, status: 'running', claimToken: batch.claimToken ?? NO_TOKEN },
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
      // A plan lives for a day; rules may have been added since it was made.
      assertRulesAllow(op, schema.rules);
      if (schemaHash(fields) !== batch.schemaHash) {
        throw new ConflictException("The layer's fields changed since the plan. Plan it again.");
      }
      if (isById(op)) return await this.applyById(user, batch, op, run);
      const prepared = await this.prepare(op, access.item.orgId, fields, schema.pickLists, this.protectedFields(fields));
      return await this.applyCalculation(user, batch, prepared, access.scopeFilter, access.isTable, run);
    } catch (err) {
      if (err instanceof LostClaim) {
        // Another worker owns the batch now; leave its row alone.
        return this.view((await this.prisma.assistantEditBatch.findFirst({ where: { id: batch.id, orgId: batch.orgId } })) as BatchRow);
      }
      await this.prisma.assistantEditBatch.updateMany({
        where: { id: batch.id, orgId: batch.orgId, claimToken: batch.claimToken ?? NO_TOKEN },
        data: { status: 'failed', errorMessage: err instanceof Error ? err.message.slice(0, 500) : 'failed' },
      });
      throw err;
    }
  }

  /**
   * The checks every chunk starts with: do I still hold the batch, was a cancel
   * asked, is the time up, and (every few minutes) may the person still do this.
   */
  private guard(batch: BatchRow, run: Run, initialUser: AuthUser) {
    let user = initialUser;
    let lastCheck = Date.now();
    const startedAt = (batch.runStartedAt ?? new Date()).getTime();
    return {
      user: () => user,
      check: async (): Promise<null | { kind: 'cancel' | 'time' | 'access'; message: string }> => {
        const live = await this.prisma.assistantEditBatch.findFirst({
          where: { id: batch.id, orgId: batch.orgId },
          select: { claimToken: true, status: true, summary: true },
        });
        if (!live || live.status !== 'running' || live.claimToken !== batch.claimToken) throw new LostClaim();
        if ((live.summary as { cancelRequested?: boolean } | null)?.cancelRequested) {
          return { kind: 'cancel', message: 'Cancelled. Rows already written stay and can be undone.' };
        }
        if (Date.now() - startedAt > MAX_RUN_MS) {
          return { kind: 'time', message: 'Stopped: this run took longer than the time allowed. Rows already written stay and can be undone.' };
        }
        if (Date.now() - lastCheck > tuning.recheckMs) {
          lastCheck = Date.now();
          try {
            const u = await run.resolveUser();
            if (!u) throw new ForbiddenException('The person who approved this edit can no longer run it.');
            await this.access(u, batch.itemId, batch.layerKey);
            user = u;
          } catch (err) {
            return {
              kind: 'access',
              message: `Stopped: ${err instanceof Error ? err.message : 'the person can no longer edit this layer'}. Rows already written stay and can be undone.`,
            };
          }
        }
        return null;
      },
    };
  }

  /** Rows by id as of an instant, under the caller's scope. Ids that are gone or out of reach are simply absent. */
  private async readRows(
    itemId: string,
    layerKey: string,
    ids: string[],
    asOf: Date,
    scopeFilter: FeatureScopeFilter,
    isTable: boolean,
  ): Promise<ChunkFeature[]> {
    const out: ChunkFeature[] = [];
    for (let i = 0; i < ids.length; i += 1000) {
      const part = ids.slice(i, i + 1000);
      const r = await this.dataLayer.listFeatures({
        itemId,
        layerId: layerKey,
        entityIds: part,
        asOf,
        limit: part.length,
        ...scopeFilter,
        ...(isTable ? { isTable: true } : {}),
      });
      for (const f of r.features) {
        out.push({ id: String(f.id), properties: (f.properties ?? {}) as Record<string, unknown>, geometry: f.geometry ?? null });
      }
    }
    return out;
  }

  /** Plan of an edit by id: resolve against the live layer, validate, count, and fix what apply will write. */
  private async planById(
    op: ByIdOperation,
    ctx: {
      fields: FeatureField[];
      pickLists: Parameters<typeof prepareCalc>[2];
      protectedFields: ReadonlySet<string>;
      access: Awaited<ReturnType<AssistantEditService['access']>>;
      planAsOf: Date;
      itemId: string;
      layerKey: string;
    },
  ): Promise<{ op: BulkOperation; counts: Record<string, unknown>; summary: Record<string, unknown>; rowsTotal: number }> {
    const { access, planAsOf } = ctx;
    if (op.kind === 'update_rows') {
      const p = prepareUpdateRows(op, ctx.fields, ctx.pickLists, ctx.protectedFields);
      const rows = await this.readRows(ctx.itemId, ctx.layerKey, p.ids, planAsOf, access.scopeFilter, access.isTable);
      const outcomes = evaluateUpdateRows(p, rows);
      const touched = Object.keys(p.set);
      let fills = 0;
      let overwrites = 0;
      let clears = 0;
      const sample: Array<{ id: string; before: Record<string, unknown>; after: Record<string, unknown> }> = [];
      const reasons = new Map<string, number>();
      for (const o of outcomes) {
        if (o.kind === 'error') reasons.set(o.reason, (reasons.get(o.reason) ?? 0) + 1);
        if (o.kind !== 'change') continue;
        for (const name of touched) {
          const had = o.before[name] !== undefined && o.before[name] !== null && o.before[name] !== '';
          const next = p.set[name];
          if (next === null || next === '') clears += had ? 1 : 0;
          else if (had) overwrites += 1;
          else fills += 1;
        }
        if (sample.length < 10) sample.push({ id: o.id, before: o.before, after: Object.fromEntries(touched.map((n) => [n, p.set[n]])) });
      }
      const willChange = outcomes.filter((o) => o.kind === 'change').length;
      const found = new Set(rows.map((r) => r.id));
      const notFound = p.ids.filter((id) => !found.has(id));
      const touchedFields = ctx.fields.filter((f) => touched.includes(f.name));
      const confirmRequired = p.clears || (await this.overwritesMostOfField(ctx, outcomes, touched, planAsOf));
      return {
        op: { ...op, ids: p.ids },
        counts: {
          requested: p.ids.length,
          matched: rows.length,
          notFound: notFound.length,
          willChange,
          unchanged: outcomes.filter((o) => o.kind === 'unchanged').length,
          errors: outcomes.filter((o) => o.kind === 'error').length,
          willFill: fills,
          willOverwrite: overwrites,
          willClear: clears,
        },
        summary: {
          sample,
          notFoundSample: notFound.slice(0, 10),
          topErrors: [...reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([reason, n]) => ({ reason, n })),
          confirmRequired,
          facts: this.rowFacts(touchedFields, Object.values(p.set)),
        },
        rowsTotal: willChange,
      };
    }
    if (op.kind === 'add_rows') {
      const p = prepareAddRows(op, ctx.fields, ctx.pickLists, access.layer.geometryType, access.isTable);
      if (p.errors.length > 0) {
        const first = p.errors.slice(0, 5).map((e) => `row ${e.index + 1}: ${e.reason}`).join('; ');
        throw new BadRequestException(`${p.errors.length} of ${op.features.length} rows are not valid, so nothing was planned. ${first}`);
      }
      const willAdd = p.features.length;
      return {
        op: { kind: 'add_rows', features: p.features.map((f) => ({ globalId: f.globalId, properties: f.properties, geometry: f.geometry })) },
        counts: { requested: p.features.length, willAdd, errors: 0 },
        summary: {
          sample: p.features.slice(0, 10).map((f) => ({ id: f.globalId, properties: f.properties })),
          confirmRequired: false,
          facts: this.rowFacts(ctx.fields, p.features.flatMap((f) => Object.values(f.properties))),
        },
        rowsTotal: willAdd,
      };
    }
    // delete_rows
    if (this.hasOwnRowsEditors(access)) {
      throw new BadRequestException(
        'Some people edit only their own rows on this layer, and an undo could not give a deleted row back to its creator. Assistants cannot delete rows here yet; delete them in the portal.',
      );
    }
    const ids = checkIds(op.ids);
    const rows = await this.readRows(ctx.itemId, ctx.layerKey, ids, planAsOf, access.scopeFilter, access.isTable);
    if (rows.length > 0) {
      const schema = await this.features.loadLayerSchema(ctx.itemId, ctx.layerKey);
      const related = await this.features.planRelatedDelete(ctx.itemId, ctx.layerKey, rows.map((r) => r.id), schema);
      if (related.counts.length > 0) {
        const n = related.counts.reduce((sum, c) => sum + c.count, 0);
        throw new BadRequestException(
          `These rows have ${n} related records. Assistants cannot delete rows that have related records yet; delete them in the portal.`,
        );
      }
    }
    const found = new Set(rows.map((r) => r.id));
    return {
      op: { kind: 'delete_rows', ids },
      counts: { requested: ids.length, matched: rows.length, notFound: ids.filter((id) => !found.has(id)).length, willDelete: rows.length, errors: 0 },
      summary: {
        sample: rows.slice(0, 10).map((r) => ({ id: r.id, properties: stripUnderscoreKeys(r.properties) })),
        notFoundSample: ids.filter((id) => !found.has(id)).slice(0, 10),
        confirmRequired: true,
        facts: { deletes: true },
      },
      rowsTotal: rows.length,
    };
  }

  /**
   * R2 for an edit by id: true when, for any field it touches, the edit would replace more than half
   * of the field's existing values in the whole layer. Reading stops as soon as the layer has twice as
   * many values as the edit replaces, which on a big layer is the first page.
   */
  private async overwritesMostOfField(
    ctx: { itemId: string; layerKey: string; access: Awaited<ReturnType<AssistantEditService['access']>> },
    outcomes: ReturnType<typeof evaluateUpdateRows>,
    touched: string[],
    planAsOf: Date,
  ): Promise<boolean> {
    const replaced = new Map<string, number>();
    for (const o of outcomes) {
      if (o.kind !== 'change') continue;
      for (const name of touched) {
        const had = o.before[name] !== undefined && o.before[name] !== null && o.before[name] !== '';
        if (had) replaced.set(name, (replaced.get(name) ?? 0) + 1);
      }
    }
    const need = [...replaced.entries()].filter(([, n]) => n > 0);
    if (need.length === 0) return false;
    const seen = new Map<string, number>(need.map(([name]) => [name, 0]));
    await this.streamLayer(ctx.itemId, ctx.layerKey, planAsOf, ctx.access.scopeFilter, ctx.access.isTable, async (page) => {
      for (const [name] of need) seen.set(name, (seen.get(name) ?? 0) + countNonEmpty(page, name));
      return !need.every(([name, n]) => (seen.get(name) ?? 0) > 2 * n);
    });
    return need.some(([name, n]) => n / Math.max(seen.get(name) ?? 0, 1) > OVERWRITE_CONFIRM_SHARE);
  }

  /**
   * True when someone edits only their own rows on this layer: the layer's editing policy is
   * own-rows-only, or a share grants own-rows editing. Undoing a delete would re-create a row under
   * the person undoing, taking it from its creator, so assistants do not delete on such layers yet.
   */
  private hasOwnRowsEditors(access: Awaited<ReturnType<AssistantEditService['access']>>): boolean {
    const layer = access.layer as { editingPolicy?: string };
    const shares = ((access.item as { shares?: Array<{ rowScope?: string; editRowScope?: string | null }> }).shares ?? []);
    return layer.editingPolicy === 'own-rows-only' || shares.some((sh) => (sh.editRowScope ?? sh.rowScope) === 'own');
  }

  /** What R3 needs to know about the values an edit writes (free text, pick lists, URLs, size). */
  private rowFacts(fields: readonly FeatureField[], values: readonly unknown[]) {
    return {
      freeText: fields.some((f) => f.type === 'string' && !f.domain),
      pickList: fields.some((f) => f.domain !== undefined),
      url: fields.some((f) => URL_FIELD.test(f.name)),
      literalChars: values.reduce<number>((n, v) => n + (typeof v === 'string' ? v.length : 0), 0),
      readsOtherLayer: false,
    };
  }

  /** Apply an edit by id in chunks: each chunk is one short transaction with its journal rows. */
  private async applyById(user: AuthUser, batch: BatchRow, op: ByIdOperation, run: Run) {
    const access = await this.access(user, batch.itemId, batch.layerKey);
    const schema = await this.features.loadLayerSchema(batch.itemId, batch.layerKey);
    const fields = schema.fields as FeatureField[];
    if (op.kind === 'delete_rows' && this.hasOwnRowsEditors(access)) {
      throw new ConflictException('Someone now edits only their own rows on this layer, so assistants cannot delete rows here. Plan it again after that changes.');
    }
    const guard = this.guard(batch, run, user);
    const principal = () => ({ sub: guard.user().id, displayName: guard.user().username ?? '' });
    const counts = {
      applied: await this.prisma.assistantEditRow.count({ where: { batchId: batch.id, orgId: batch.orgId } }),
      skippedEdited: 0,
      notFound: 0,
      errors: 0,
    };
    const done = async (ids: string[]) =>
      new Set(
        (
          await this.prisma.assistantEditRow.findMany({
            where: { batchId: batch.id, orgId: batch.orgId, entity: { in: ids } },
            select: { entity: true },
          })
        ).map((r: { entity: string }) => r.entity),
      );
    const step = Math.max(1, Math.min(tuning.chunkRows, 1_000));
    let stopped: string | null = null;
    let kind: 'cancel' | 'time' | 'access' | 'related' | null = null;
    const prepared =
      op.kind === 'update_rows'
        ? prepareUpdateRows(op, fields, schema.pickLists, this.protectedFields(fields))
        : null;
    const mapRules = await this.features.mapRulesFor(batch.itemId, batch.layerKey);
    const all = op.kind === 'add_rows' ? op.features.map((f) => f.globalId!) : op.ids;

    for (let at = 0; at < all.length; at += step) {
      const halt = await guard.check();
      if (halt) {
        stopped = halt.message;
        kind = halt.kind;
        break;
      }
      const ids = all.slice(at, at + step);
      const already = await done(ids);
      const source = (src: SourceRef): SourceRef => ({ ...src, details: { ...(src.details ?? {}), assistantBatch: batch.id } });

      if (op.kind === 'update_rows' && prepared) {
        const rows = await this.readRows(batch.itemId, batch.layerKey, ids, batch.planAsOf, access.scopeFilter, access.isTable);
        counts.notFound += ids.length - rows.length;
        const outcomes = evaluateUpdateRows(prepared, rows);
        counts.errors += outcomes.filter((o) => o.kind === 'error' || (o.kind === 'change' && o.head === undefined)).length;
        const todo = outcomes.flatMap((o) => (o.kind === 'change' && o.head !== undefined && !already.has(o.id) ? [o] : []));
        if (todo.length > 0) {
          const c = await this.dataLayer.commitLayerSync(batch.itemId, batch.layerKey, async ({ tx, source: src }) => {
            const written = await this.dataLayer.writeFeaturesUpdate(
              todo.map((t) => ({
                itemId: batch.itemId,
                layerId: batch.layerKey,
                globalId: t.id,
                principal: principal(),
                source: source(src),
                // Map answers are cleaned like every other write; what the row held is what "unchanged" means.
                properties: this.features.cleanMaps(mapRules, t.properties, { ...t.properties, ...t.before }) ?? t.properties,
                geometry: (access.isTable ? null : t.geometry) as never,
                expectedHeadObservationId: t.head!,
              })),
              tx,
            );
            const byId = new Map(todo.map((t) => [t.id, t]));
            if (written.applied.length > 0) {
              await tx.assistantEditRow.createMany({
                data: written.applied.map((a) => {
                  const t = byId.get(a.globalId)!;
                  return {
                    batchId: batch.id,
                    orgId: batch.orgId,
                    entity: a.globalId,
                    headBefore: t.head!,
                    afterObs: a.observationId,
                    before: t.before as Prisma.InputJsonValue,
                    absent: t.absent,
                    status: 'applied',
                    op: 'update',
                  };
                }),
                skipDuplicates: true,
              });
            }
            return { wrote: written.applied.length > 0, value: written };
          }, { timeoutMs: CHUNK_TX_MS });
          counts.applied += c.value.applied.length;
          counts.skippedEdited += c.value.conflicts.length;
        }
      } else if (op.kind === 'add_rows') {
        const byId = new Map(op.features.map((f) => [f.globalId!, f]));
        const todo = ids.filter((id) => !already.has(id));
        if (todo.length > 0) {
          const c = await this.dataLayer.commitLayerSync(batch.itemId, batch.layerKey, async ({ tx, source: src }) => {
            const written = await this.dataLayer.writeFeaturesCreateIdempotent(
              todo.map((id) => ({
                itemId: batch.itemId,
                layerId: batch.layerKey,
                globalId: id,
                principal: principal(),
                source: source(src),
                properties: this.features.cleanMaps(mapRules, byId.get(id)!.properties) ?? byId.get(id)!.properties,
                geometry: (access.isTable ? null : (byId.get(id)!.geometry ?? null)) as never,
              })),
              tx,
            );
            const fresh = written.filter((w) => !w.deduplicated && w.observationId);
            if (fresh.length > 0) {
              await tx.assistantEditRow.createMany({
                data: fresh.map((w) => ({
                  batchId: batch.id,
                  orgId: batch.orgId,
                  entity: w.globalId,
                  headBefore: null,
                  afterObs: w.observationId!,
                  before: {} as Prisma.InputJsonValue,
                  absent: [] as string[],
                  status: 'applied',
                  op: 'add',
                })),
                skipDuplicates: true,
              });
            }
            return { wrote: fresh.length > 0, value: { added: fresh.length, there: written.length - fresh.length } };
          }, { timeoutMs: CHUNK_TX_MS });
          counts.applied += c.value.added;
          counts.skippedEdited += 0;
        }
      } else if (op.kind === 'delete_rows') {
        const rows = await this.readRows(batch.itemId, batch.layerKey, ids, batch.planAsOf, access.scopeFilter, access.isTable);
        counts.notFound += ids.length - rows.length;
        const todo = rows.filter((r) => !already.has(r.id) && typeof r.properties['_observation_id'] === 'string');
        if (todo.length > 0) {
          const c = await this.dataLayer.commitLayerSync(batch.itemId, batch.layerKey, async ({ tx, source: src }) => {
            // Checked while this transaction holds the item lock, so no related record can be added between
            // the check and the delete. Rows that gained children since the plan make the run stop.
            const related = await this.features.planRelatedDelete(batch.itemId, batch.layerKey, todo.map((r) => r.id), schema);
            if (related.counts.length > 0) return { wrote: false, value: { ok: 0, lost: 0, related: true } };
            let ok = 0;
            let lost = 0;
            const journal: Prisma.AssistantEditRowCreateManyInput[] = [];
            for (const r of todo) {
              const w = await this.dataLayer.writeFeatureDelete(
                {
                  itemId: batch.itemId,
                  layerId: batch.layerKey,
                  globalId: r.id,
                  principal: principal(),
                  source: source(src),
                  expectedHeadObservationId: r.properties['_observation_id'] as string,
                },
                tx,
              );
              if ('conflict' in w) {
                lost += 1;
                continue;
              }
              ok += 1;
              journal.push({
                batchId: batch.id,
                orgId: batch.orgId,
                entity: r.id,
                headBefore: r.properties['_observation_id'] as string,
                afterObs: w.observationId,
                // The row as it was, with who made it and when, so a later restore can keep both.
                before: {
                  ...stripUnderscoreKeys(r.properties),
                  _meta: { createdBy: r.properties['_created_by'] ?? null, createdAt: r.properties['_created_at'] ?? null },
                } as Prisma.InputJsonValue,
                absent: [],
                status: 'applied',
                op: 'delete',
                geometry: (access.isTable ? null : (r.geometry ?? null)) as Prisma.InputJsonValue,
              });
            }
            if (journal.length > 0) await tx.assistantEditRow.createMany({ data: journal, skipDuplicates: true });
            return { wrote: ok > 0, value: { ok, lost, related: false } };
          }, { timeoutMs: CHUNK_TX_MS });
          if (c.value.related) {
            stopped = 'Stopped: some rows now have related records. Rows already deleted can be undone.';
            kind = 'related';
            break;
          }
          counts.applied += c.value.ok;
          counts.skippedEdited += c.value.lost;
        }
      }
      await this.prisma.assistantEditBatch.updateMany({
        where: { id: batch.id, orgId: batch.orgId, claimToken: batch.claimToken ?? NO_TOKEN },
        data: { rowsDone: counts.applied, heartbeatAt: new Date() },
      });
    }
    const result = { ...counts, journaled: counts.applied };
    if (stopped) return this.finish(batch, kind === 'cancel' ? 'cancelled' : 'partial', result, stopped);
    return this.finish(batch, counts.skippedEdited > 0 || counts.errors > 0 ? 'partial' : 'applied', result);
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
    const guard = this.guard(batch, run, initialUser);
    const principal = () => ({ sub: guard.user().id, displayName: guard.user().username ?? '' });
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

    const mapRules = await this.features.mapRulesFor(batch.itemId, batch.layerKey);
    await this.streamLayer(batch.itemId, batch.layerKey, batch.planAsOf, scopeFilter, isTable, async (page) => {
      const halt = await guard.check();
      if (halt) {
        stopped = halt.message;
        cancelled = halt.kind === 'cancel';
        failedAccess = halt.kind === 'access';
        return false;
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
              properties: this.features.cleanMaps(mapRules, c.properties, { ...c.properties, [p.spec.field]: c.before }) ?? c.properties,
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
        where: { id: batch.id, orgId: batch.orgId, claimToken: batch.claimToken ?? NO_TOKEN },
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
    const access = await this.access(user, batch.itemId, batch.layerKey, { needOptIn: false });
    const op = batch.operation as BulkOperation;
    const counts = { restored: 0, skippedEdited: 0, skippedRelated: 0 };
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
    } else if (op.kind === 'add_rows' || op.kind === 'delete_rows') {
      await this.undoAddsOrDeletes(user, batch, op.kind, access, counts);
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

  /**
   * Undo of rows an edit added or deleted. An added row is deleted again only if nobody
   * changed it since (its head is still the one the batch wrote). A deleted row is
   * re-created from its journaled properties and geometry, owned by the person undoing,
   * and only if no live row holds that id now.
   */
  private async undoAddsOrDeletes(
    user: AuthUser,
    batch: BatchRow,
    kind: 'add_rows' | 'delete_rows',
    access: Awaited<ReturnType<AssistantEditService['access']>>,
    counts: { restored: number; skippedEdited: number; skippedRelated: number },
  ) {
    const schema = await this.features.loadLayerSchema(batch.itemId, batch.layerKey);
    const principal = { sub: user.id, displayName: user.username ?? '' };
    let after: string | null = null;
    for (;;) {
      const rows: AssistantEditRow[] = await this.prisma.assistantEditRow.findMany({
        where: { batchId: batch.id, orgId: user.orgId, status: 'applied', ...(after ? { entity: { gt: after } } : {}) },
        orderBy: { entity: 'asc' },
        take: Math.min(tuning.chunkRows, 1_000),
      });
      if (rows.length === 0) break;
      after = rows[rows.length - 1]!.entity;
      const ok: string[] = [];
      const lost: string[] = [];
      const withChildren: string[] = [];
      if (kind === 'add_rows') {
        await this.dataLayer.commitLayerSync(batch.itemId, batch.layerKey, async ({ tx, source }) => {
          const stamped = { ...source, details: { ...(source.details ?? {}), assistantBatch: batch.id, assistantUndo: true } };
          for (const r of rows) {
            // A row that has gained related records since is kept: deleting it would orphan them.
            // Checked here, under the item lock, so none can be added before the delete.
            const related = await this.features.planRelatedDelete(batch.itemId, batch.layerKey, [r.entity], schema);
            if (related.counts.length > 0) {
              withChildren.push(r.entity);
              continue;
            }
            const w = await this.dataLayer.writeFeatureDelete(
              { itemId: batch.itemId, layerId: batch.layerKey, globalId: r.entity, principal, source: stamped, expectedHeadObservationId: r.afterObs! },
              tx,
            );
            if ('conflict' in w) lost.push(r.entity);
            else ok.push(r.entity);
          }
          return { wrote: ok.length > 0, value: null };
        }, { timeoutMs: CHUNK_TX_MS });
      } else {
        const live = new Set(
          (await this.readRows(batch.itemId, batch.layerKey, rows.map((r) => r.entity), new Date(), access.scopeFilter, access.isTable)).map((r) => r.id),
        );
        const back = rows.filter((r) => !live.has(r.entity));
        for (const r of rows) if (live.has(r.entity)) lost.push(r.entity);
        if (back.length > 0) {
          await this.dataLayer.commitLayerSync(batch.itemId, batch.layerKey, async ({ tx, source }) => {
            const stamped = { ...source, details: { ...(source.details ?? {}), assistantBatch: batch.id, assistantUndo: true } };
            const written = await this.dataLayer.writeFeaturesCreate(
              back.map((r) => ({
                itemId: batch.itemId,
                layerId: batch.layerKey,
                globalId: r.entity,
                principal,
                source: stamped,
                properties: Object.fromEntries(Object.entries((r.before ?? {}) as Record<string, unknown>).filter(([k]) => k !== '_meta')),
                geometry: (access.isTable ? null : (r.geometry ?? null)) as never,
              })),
              tx,
            );
            for (const w of written) ok.push(w.globalId);
            return { wrote: written.length > 0, value: null };
          }, { timeoutMs: CHUNK_TX_MS });
        }
      }
      if (ok.length > 0) {
        await this.prisma.assistantEditRow.updateMany({ where: { batchId: batch.id, orgId: user.orgId, entity: { in: ok } }, data: { status: 'restored' } });
      }
      if (lost.length > 0) {
        await this.prisma.assistantEditRow.updateMany({ where: { batchId: batch.id, orgId: user.orgId, entity: { in: lost } }, data: { status: 'restore_skipped' } });
      }
      if (withChildren.length > 0) {
        await this.prisma.assistantEditRow.updateMany({ where: { batchId: batch.id, orgId: user.orgId, entity: { in: withChildren } }, data: { status: 'restore_skipped' } });
      }
      counts.restored += ok.length;
      counts.skippedEdited += lost.length;
      counts.skippedRelated += withChildren.length;
    }
  }

  async get(user: AuthUser, batchId: string) {
    return this.view(await this.own(user, batchId));
  }

  /** One batch the given connection planned, for the person it acts as. */
  async getForGrant(user: AuthUser, grantId: string, batchId: string) {
    const row = await this.prisma.assistantEditBatch.findFirst({
      where: { id: batchId, orgId: user.orgId, userId: user.id, grantId },
    });
    if (!row) throw new NotFoundException('Batch not found');
    return this.view(row as BatchRow);
  }

  /** The caller's own batches, newest first, for the portal's edits page. */
  async list(user: AuthUser, limit = 50) {
    const rows = await this.prisma.assistantEditBatch.findMany({
      where: { orgId: user.orgId, userId: user.id },
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 100),
    });
    return rows.map((r) => this.view(r as BatchRow));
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
    // A plan nobody approved in time is expired, whatever its stored status still says.
    const lapsed = (b.status === 'planned' || b.status === 'awaiting_review') && b.expiresAt.getTime() < Date.now();
    return {
      batchId: b.id,
      kind: b.kind,
      status: lapsed ? 'expired' : b.status,
      planHash: b.planHash,
      counts: b.counts,
      summary: withoutRequestHash(b.summary),
      rowsTotal: b.rowsTotal,
      rowsDone: b.rowsDone,
      itemId: b.itemId,
      layerKey: b.layerKey,
      operation: b.operation,
      createdAt: b.createdAt.toISOString(),
      ...(b.appliedAt ? { appliedAt: b.appliedAt.toISOString() } : {}),
      ...(b.kind === 'delete_rows' ? { undoRecreates: true } : {}),
      expiresAt: b.expiresAt.toISOString(),
      ...(b.errorMessage ? { error: b.errorMessage } : {}),
    };
  }

  private async finish(batch: BatchRow, status: 'applied' | 'partial' | 'cancelled', result: Record<string, unknown>, message?: string) {
    await this.prisma.assistantEditBatch.updateMany({
      where: { id: batch.id, orgId: batch.orgId, claimToken: batch.claimToken ?? NO_TOKEN },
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

  /**
   * v1: an all-rows write scope on the layer, resolved the way every feature route does, and
   * the layer owner's yes (`assistantEdit`). The owner's yes is read live, at every plan,
   * approval and run, so closing the layer stops what has not been written yet. Undo does not
   * need it: it only puts back what an approved change wrote.
   */
  private async access(user: AuthUser, itemId: string, layerKey: string, opts: { needOptIn?: boolean } = {}) {
    const a = await resolveV3LayerAccess({ items: this.items, sharing: this.sharing }, user, itemId, layerKey, 'write');
    if (opts.needOptIn !== false && (a.layer as { assistantEdit?: string }).assistantEdit !== 'review') {
      throw new ForbiddenException(
        'The owner of this layer has not allowed assistants to plan edits to it. Ask them to turn on "Let assistants plan edits" in the layer settings.',
      );
    }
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
