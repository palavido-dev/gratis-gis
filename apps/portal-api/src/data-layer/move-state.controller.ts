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
import type { DataLayerMoveState } from '@gratis-gis/shared-types';

import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { ItemsService } from '../items/items.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { dataLayerScope } from '../engine/data-layer.js';
import { withLockedItem } from '../items/item-data-lock.js';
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
  @IsOptional() @IsString() @MaxLength(500) note?: string;
  /** What was compared (verified only). */
  @IsOptional() @ValidateNested() @Type(() => SummaryDto) summary?: SummaryDto;
}

interface LayerJson {
  id?: unknown;
  moveState?: DataLayerMoveState;
  editingPolicy?: unknown;
  syncVersion?: number;
  attachmentEdits?: number;
  copyPoint?: { copyJobId?: string };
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

  /** Who did what is for people who can change the layer; everyone else sees the steps without names. */
  private forReader(state: DataLayerMoveState | undefined, canSeeNames: boolean): DataLayerMoveState | undefined {
    if (!state || canSeeNames) return state;
    return {
      ...state,
      history: state.history.map(({ by: _by, byName: _byName, ...rest }) => ({ ...rest, by: '' })),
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
      let moved: { state: DataLayerMoveState; changed: boolean };
      try {
        moved = stepMoveState(
          cur.moveState,
          {
            to: dto.state,
            from: dto.from,
            ...(dto.takeOver ? { takeOver: true } : {}),
            ...(dto.runId ? { runId: dto.runId } : {}),
            ...(dto.note ? { note: dto.note } : {}),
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
            job: job ? { status: job.status, startedAt: job.createdAt.toISOString() } : null,
          },
        );
      } catch (e) {
        if (e instanceof MoveStaleError || e instanceof MoveTransitionError) throw new ConflictException(e.message);
        throw e;
      }
      if (moved.changed) {
        layers[at] = { ...cur, moveState: moved.state };
        await tx.item.update({
          where: { id: itemId },
          data: { data: { ...(data as object), layers } as never },
        });
      }
      return moved.state;
    });
    return this.answer(next);
  }
}
