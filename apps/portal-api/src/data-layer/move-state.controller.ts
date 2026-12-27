// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Body,
  Controller,
  ConflictException,
  Get,
  NotFoundException,
  Param,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, MaxLength, Min, ValidateNested } from 'class-validator';
import type { DataLayerMoveRepeat, DataLayerMoveState } from '@gratis-gis/shared-types';
import { repeatAfterStep, repeatAtStart } from './move-repeat.js';

import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { ItemsService } from '../items/items.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { dataLayerScope } from '../engine/data-layer.js';
import { withLockedItem } from '../items/item-data-lock.js';
import { MOVE_START_SHARED_MESSAGE } from '../items/move-share-guard.js';
import { AdminAuditService } from '../admin/admin-audit.service.js';
import { isOpenToOthers } from './move-start-check.js';
import {
  MOVE_STATES,
  MoveStaleError,
  MoveTransitionError,
  isIncompleteMove,
  nextMoveStates,
  stepMoveState,
} from './move-state.js';

class SummaryDto {
  @IsInt() @Min(0) rowsCompared!: number;
  @IsInt() @Min(0) rowsDiffering!: number;
  @IsString() @MaxLength(20) hashSpec!: string;
}

class SetMoveStateDto {
  @IsIn([...MOVE_STATES]) state!: (typeof MOVE_STATES)[number];
  /** The state the client last saw ('none' for a layer with no move). A mismatch is a 409. */
  @IsIn(['none', ...MOVE_STATES]) from!: (typeof MOVE_STATES)[number] | 'none';
  /** The run id the copying step answered with. Needed on every later step of the run. */
  @IsOptional() @IsUUID() runId?: string;
  /** Continue another person's copy that was active in the last hour. */
  @IsOptional() @IsBoolean() takeOver?: boolean;
  /** The id the add-in proposes for the new run when it repeats a copy from copied or verified. */
  @IsOptional() @IsUUID() nextRunId?: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
  /** Where the source stood before the export read anything (copied only). */
  @IsOptional() @IsString() @MaxLength(200) sourcePoint?: string;
  /** What was compared (verified only). */
  @IsOptional() @ValidateNested() @Type(() => SummaryDto) summary?: SummaryDto;
}

class ReleaseDto {
  /** The person confirmed that the layer may be missing rows. */
  @IsBoolean() confirm!: boolean;
}

interface LayerJson {
  id?: unknown;
  moveState?: DataLayerMoveState;
  editingPolicy?: unknown;
  syncVersion?: number;
  attachmentEdits?: number;
  copyPoint?: { copyJobId?: string; syncVersion?: number; attachmentEdits?: number };
  moveRepeat?: DataLayerMoveRepeat;
}

/**
 * Where a layer stands in a move to GratisGIS (the ArcGIS Pro add-in): copying, copied, verified, switched,
 * switched back. The state is written only here, under the item row lock, and a settings save keeps it. A
 * layer in `copying` is incomplete: it is not offered as already moved and cannot be switched to.
 */
@ApiTags('move-state')
@ApiBearerAuth()
@Controller('items/:id/layers/:layerId/move-state')
export class MoveStateController {
  constructor(
    private readonly items: ItemsService,
    private readonly prisma: PrismaService,
    private readonly audit: AdminAuditService,
  ) {}

  private async layerOf(user: AuthUser, itemId: string, layerId: string): Promise<{ layer: LayerJson }> {
    const item = await this.items.get(user, itemId);
    if (item.type !== 'data_layer') throw new BadRequestException('A move applies to data layer items only.');
    const data = item.data as { version?: number; layers?: LayerJson[] } | null;
    if (data?.version !== 3) throw new BadRequestException('A move applies to v3 data layers only.');
    const layer = (data.layers ?? []).find((l) => l.id === layerId);
    if (!layer) throw new NotFoundException(`Layer ${layerId} is not part of this item's schema.`);
    return { layer };
  }

  /** Who did what, and the free-text notes and source points, are for people who can change the layer; everyone else sees the steps without them. */
  private forReader(state: DataLayerMoveState | undefined, canSeeNames: boolean): DataLayerMoveState | undefined {
    if (!state || canSeeNames) return state;
    return {
      ...state,
      history: state.history.map(
        ({ by: _by, byName: _byName, note: _note, sourcePoint: _sourcePoint, ...rest }) => ({ ...rest, by: '' }),
      ),
    };
  }

  /** How many live rows the layer has now: the latest version of each feature, unless it is a delete. */
  private async liveRows(tx: Prisma.TransactionClient, itemId: string, layerId: string): Promise<number> {
    const rows = await tx.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM (
        SELECT DISTINCT ON (entity) kind
        FROM observation
        WHERE scope = ${dataLayerScope(itemId, layerId)} AND valid_from <= now()
        ORDER BY entity, valid_from DESC, tx_time DESC, id DESC
      ) h WHERE h.kind <> 'delete'`;
    return rows[0]?.n ?? 0;
  }

  private answer(state: DataLayerMoveState | undefined, canSeeNames = true) {
    return {
      moveState: this.forReader(state, canSeeNames) ?? null,
      incomplete: isIncompleteMove(state),
      next: nextMoveStates(state),
    };
  }

  @Get()
  async get(@CurrentUser() user: AuthUser, @Param('id') itemId: string, @Param('layerId') layerId: string) {
    const { layer } = await this.layerOf(user, itemId, layerId);
    let canSeeNames = true;
    try {
      await this.items.assertCanImportAllRows(user, itemId, layer.editingPolicy);
    } catch {
      canSeeNames = false;
    }
    return this.answer(layer.moveState, canSeeNames);
  }

  @Post()
  async set(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Body() dto: SetMoveStateDto,
  ) {
    const { layer } = await this.layerOf(user, itemId, layerId);
    // The same right a replace import needs: the person can change the whole layer.
    await this.items.assertCanImportAllRows(user, itemId, layer.editingPolicy);
    const next = await withLockedItem(this.prisma, itemId, async (tx, locked) => {
      if (!locked) throw new NotFoundException('Item not found');
      const data = locked.data as { layers?: LayerJson[] } | null;
      const layers = Array.isArray(data?.layers) ? data!.layers!.slice() : [];
      const at = layers.findIndex((l) => l.id === layerId);
      if (at < 0) throw new NotFoundException(`Layer ${layerId} is not part of this item's schema.`);
      const cur = layers[at]!;
      const copyJobId = cur.copyPoint?.copyJobId;
      const job = copyJobId
        ? await tx.importJob.findFirst({ where: { id: copyJobId, itemId, layerId }, select: { status: true, createdAt: true } })
        : null;
      // A copy starts only on a layer nobody else can reach. The anonymous paths (public pages, OGC, WMS,
      // WMTS, STAC, open data) never look at the move state, so this is what keeps them from serving a
      // half-made copy. Checked in this transaction, under the item row lock.
      if (dto.state === 'copying') {
        const row = await tx.item.findFirst({ where: { id: itemId, orgId: user.orgId }, select: { id: true, orgId: true, access: true } });
        if (!row) throw new NotFoundException('Item not found');
        if (await isOpenToOthers(tx, row)) throw new ConflictException(MOVE_START_SHARED_MESSAGE);
      }
      let moved: { state: DataLayerMoveState; changed: boolean };
      try {
        moved = stepMoveState(
          cur.moveState,
          {
            to: dto.state,
            from: dto.from,
            ...(dto.takeOver ? { takeOver: true } : {}),
            ...(dto.runId ? { runId: dto.runId } : {}),
            ...(dto.nextRunId ? { nextRunId: dto.nextRunId } : {}),
            ...(dto.note ? { note: dto.note } : {}),
            ...(dto.sourcePoint ? { sourcePoint: dto.sourcePoint } : {}),
            ...(dto.summary ? { summary: dto.summary } : {}),
          },
          { id: user.id, name: user.username },
          new Date(),
          {
            liveRows: await this.liveRows(tx, itemId, layerId),
            newRunId: randomUUID(),
            syncVersion: cur.syncVersion ?? 0,
            attachmentEdits: cur.attachmentEdits ?? 0,
            ...(copyJobId ? { copyJobId } : {}),
            ...(typeof cur.copyPoint?.syncVersion === 'number' ? { copyPointSyncVersion: cur.copyPoint.syncVersion } : {}),
            ...(typeof cur.copyPoint?.attachmentEdits === 'number' ? { copyPointAttachmentEdits: cur.copyPoint.attachmentEdits } : {}),
            job: job ? { status: job.status, startedAt: job.createdAt.toISOString() } : null,
          },
        );
      } catch (e) {
        if (e instanceof MoveStaleError || e instanceof MoveTransitionError) throw new ConflictException(e.message);
        throw e;
      }
      if (moved.changed) {
        // The repeat flag: decided once, when the move starts on a brand new layer; ended for good by switching or abandoning.
        const started = cur.moveState === undefined && dto.state === 'copying';
        const withFlag: LayerJson = started ? { ...cur, moveRepeat: repeatAtStart(cur as never, await this.liveRows(tx, itemId, layerId)) } : cur;
        const flag = repeatAfterStep(withFlag as never, dto.state);
        layers[at] = { ...withFlag, moveState: moved.state, ...(flag ? { moveRepeat: flag } : {}) };
        await tx.item.update({
          where: { id: itemId },
          data: { data: { ...(data as object), layers } as never },
        });
      }
      return moved.state;
    });
    return this.answer(next);
  }

  /**
   * Let go of an abandoned copy on purpose. An abandoned copy may be missing rows, so it stays private to its
   * owner and the admins until a person says otherwise here. Same right as the move itself, and written to the
   * audit log. Clears the move state, which lifts the guard; a copy can be started again afterwards.
   */
  @Post('release')
  async release(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Body() dto: ReleaseDto,
  ) {
    const { layer } = await this.layerOf(user, itemId, layerId);
    await this.items.assertCanImportAllRows(user, itemId, layer.editingPolicy);
    if (dto.confirm !== true) {
      throw new BadRequestException('Confirm that this layer may be missing rows.');
    }
    const from = await withLockedItem(this.prisma, itemId, async (tx, locked) => {
      if (!locked) throw new NotFoundException('Item not found');
      const data = locked.data as { layers?: LayerJson[] } | null;
      const layers = Array.isArray(data?.layers) ? data!.layers!.slice() : [];
      const at = layers.findIndex((l) => l.id === layerId);
      if (at < 0) throw new NotFoundException(`Layer ${layerId} is not part of this item's schema.`);
      const cur = layers[at]!;
      if (cur.moveState?.state !== 'abandoned') {
        throw new ConflictException('Only an abandoned copy can be released. Abandon the copy first.');
      }
      const { moveState: _gone, ...rest } = cur;
      layers[at] = rest;
      await tx.item.update({
        where: { id: itemId },
        data: { data: { ...(data as object), layers } as never },
      });
      return cur.moveState.state;
    });
    await this.audit.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'layer.move_release',
      targetType: 'item',
      targetId: itemId,
      outcome: 'succeeded',
      detail: { layerId, from },
    });
    return this.answer(undefined);
  }
}
