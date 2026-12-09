// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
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
import {
  PlanAccumulator,
  evaluateChunk,
  prepareCalc,
  schemaHash,
  type CalcSpec,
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
export const tuning = { chunkRows: 5_000 };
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

export type BulkOperation =
  | { kind: 'add_field'; field: { name: string; type: 'number' | 'string' | 'boolean'; label?: string } }
  | ({ kind: 'calculate_field' } & CalcSpec);

export interface PlanInput {
  itemId: string;
  layerKey: string;
  operation: BulkOperation;
  grantId?: string;
  clientLabel?: string;
  requestId?: string;
}

interface BatchRow {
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
    const planAsOf = new Date();
    const protectedFields = this.protectedFields(fields);

    let counts: Record<string, unknown>;
    let summary: Record<string, unknown>;
    let rowsTotal = 0;
    const op = input.operation;
    if (op.kind === 'add_field') {
      this.validateNewField(op.field, fields);
      counts = { willAddField: 1 };
      summary = { field: op.field };
    } else {
      const prepared = await this.prepare(op, access.item.orgId, fields, schema.pickLists, protectedFields);
      const acc = new PlanAccumulator();
      await this.streamLayer(input.itemId, input.layerKey, planAsOf, access.scopeFilter, access.isTable, async (page) => {
        acc.add(evaluateChunk(prepared, page));
      });
      counts = acc.counts();
      summary = acc.summary();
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
   * Run a planned batch to the end (the worker calls this; tests call
   * it directly). `planHash` must be the hash the plan returned, so an
   * approval is for exactly that operation on that schema.
   */
  async apply(user: AuthUser, batchId: string, planHash: string) {
    const batch = await this.own(user, batchId);
    if (batch.planHash !== planHash) throw new ConflictException('The plan changed. Plan it again.');
    if (batch.status !== 'planned' && batch.status !== 'awaiting_review' && batch.status !== 'running') {
      throw new ConflictException(`This batch is ${batch.status} and cannot be applied.`);
    }
    if (batch.expiresAt.getTime() < Date.now() && batch.status !== 'running') {
      await this.setStatus(batch, 'expired');
      throw new ConflictException('This plan expired. Plan it again.');
    }
    const access = await this.access(user, batch.itemId, batch.layerKey);
    const schema = await this.features.loadLayerSchema(batch.itemId, batch.layerKey);
    const fields = schema.fields as FeatureField[];
    if (batch.kind !== 'add_field' && schemaHash(fields) !== batch.schemaHash) {
      throw new ConflictException("The layer's fields changed since the plan. Plan it again.");
    }
    const op = batch.operation as BulkOperation;
    let claimed: { count: number };
    try {
      claimed = await this.prisma.assistantEditBatch.updateMany({
        where: {
          id: batch.id,
          orgId: user.orgId,
          OR: [
            { status: { in: ['planned', 'awaiting_review'] } },
            // A running batch can be taken over only when its worker stopped beating.
            { status: 'running', heartbeatAt: { lt: new Date(Date.now() - STALE_RUN_MS) } },
          ],
        },
        data: { status: 'running', heartbeatAt: new Date() },
      });
    } catch (err) {
      if (err instanceof PrismaNs.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException('Another bulk edit is already running on this layer. Wait for it to finish.');
      }
      throw err;
    }
    if (claimed.count !== 1) throw new ConflictException('This batch is already being applied.');
    // The name may have been taken since the plan; the schema hash is not checked for add_field.
    if (op.kind === 'add_field') {
      try {
        this.validateNewField(op.field, fields);
      } catch (err) {
        await this.setStatus(batch, 'failed');
        throw err;
      }
    }

    try {
      if (op.kind === 'add_field') {
        await this.applyAddField(user, batch, op, access.item);
        return await this.finish(batch, 'applied', { added: 1 });
      }
      const prepared = await this.prepare(op, access.item.orgId, fields, schema.pickLists, this.protectedFields(fields));
      return await this.applyCalculation(user, batch, prepared, access.scopeFilter, access.isTable);
    } catch (err) {
      await this.prisma.assistantEditBatch.updateMany({
        where: { id: batch.id, orgId: user.orgId },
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
    user: AuthUser,
    batch: BatchRow,
    p: PreparedCalc,
    scopeFilter: FeatureScopeFilter,
    isTable: boolean,
  ) {
    const principal = { sub: user.id, displayName: user.username ?? '' };
    const counts = { applied: 0, skippedEdited: 0, errors: 0 };
    let seen = 0;
    let stopped: string | null = null;
    await this.streamLayer(batch.itemId, batch.layerKey, batch.planAsOf, scopeFilter, isTable, async (page) => {
      if (stopped) return;
      const outcomes = evaluateChunk(p, page);
      seen += outcomes.length;
      counts.errors += outcomes.filter((o) => o.kind === 'error' || (o.kind === 'change' && o.head === undefined)).length;
      const changes = outcomes.flatMap((o) => (o.kind === 'change' && o.head !== undefined ? [o] : []));
      // Resume: rows this batch already wrote have a journal row.
      const done = changes.length
        ? new Set(
            (
              await this.prisma.assistantEditRow.findMany({
                where: { batchId: batch.id, orgId: user.orgId, entity: { in: changes.map((c) => c.id) } },
                select: { entity: true },
              })
            ).map((r: { entity: string }) => r.entity),
          )
        : new Set<string>();
      const todo = changes.filter((c) => !done.has(c.id));
      if (todo.length > 0) {
        const committed = await this.dataLayer.commitLayerSync(batch.itemId, batch.layerKey, async ({ tx, source }) => {
          const stamped = { ...source, details: { ...(source.details ?? {}), assistantBatch: batch.id } };
          const written = await this.dataLayer.writeFeaturesUpdate(
            todo.map((c) => ({
              itemId: batch.itemId,
              layerId: batch.layerKey,
              globalId: c.id,
              principal,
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
                  orgId: user.orgId,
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
      }
      await this.prisma.assistantEditBatch.updateMany({
        where: { id: batch.id, orgId: user.orgId },
        data: { rowsDone: { increment: todo.length }, heartbeatAt: new Date() },
      });
      const rate = counts.errors / Math.max(seen, 1);
      if ((seen >= FIRST_WINDOW && rate > ERROR_STOP_FIRST) || rate > ERROR_STOP_OVERALL) {
        stopped = `Stopped: ${counts.errors} of ${seen} rows failed the expression.`;
      }
    });
    const journaled = await this.prisma.assistantEditRow.count({ where: { batchId: batch.id, orgId: user.orgId } });
    const result = { ...counts, journaled };
    if (stopped) return this.finish(batch, 'partial', result, stopped);
    return this.finish(batch, counts.skippedEdited > 0 ? 'partial' : 'applied', result);
  }

  // ------------------------------------------------------------------ undo

  async undo(user: AuthUser, batchId: string) {
    const batch = await this.own(user, batchId);
    if (batch.status !== 'applied' && batch.status !== 'partial') {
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

  private async finish(batch: BatchRow, status: 'applied' | 'partial', result: Record<string, unknown>, message?: string) {
    await this.prisma.assistantEditBatch.updateMany({
      where: { id: batch.id, orgId: batch.orgId },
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
    op: Extract<BulkOperation, { kind: 'calculate_field' }>,
    orgId: string,
    fields: FeatureField[],
    pickLists: Parameters<typeof prepareCalc>[2],
    protectedFields: ReadonlySet<string>,
  ): Promise<PreparedCalc> {
    const tz = await expressionTimeZone(this.prisma, orgId);
    return prepareCalc({ field: op.field, expression: op.expression, outputType: op.outputType }, fields, pickLists, tz, {
      protectedFields,
    });
  }

  /** Pages of features as of one instant, keyed by entity, under the caller's scope. */
  private async streamLayer(
    itemId: string,
    layerKey: string,
    asOf: Date,
    scopeFilter: FeatureScopeFilter,
    isTable: boolean,
    onPage: (page: ChunkFeature[]) => Promise<void>,
  ) {
    let after: string | null = null;
    for (;;) {
      const page = await this.features.readFeaturePage(
        itemId,
        layerKey,
        { at: asOf.toISOString(), ...scopeFilter, ...(isTable ? { isTable: true } : {}) },
        { after, pageSize: tuning.chunkRows },
      );
      if (page.features.length > 0) {
        await onPage(
          page.features.map((f) => ({
            id: String(f.id),
            properties: f.properties as Record<string, unknown>,
            geometry: f.geometry ?? null,
          })),
        );
      }
      if (!page.nextCursor) break;
      after = page.nextCursor;
    }
  }

  private async fieldHasValues(batch: BatchRow, field: string, scopeFilter: FeatureScopeFilter, isTable: boolean): Promise<boolean> {
    let found = false;
    await this.streamLayer(batch.itemId, batch.layerKey, new Date(), scopeFilter, isTable, async (page) => {
      if (page.some((f) => f.properties[field] !== null && f.properties[field] !== undefined && f.properties[field] !== '')) found = true;
    });
    return found;
  }
}
