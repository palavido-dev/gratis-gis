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
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import type { DataLayerMoveState } from '@gratis-gis/shared-types';

import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { ItemsService } from '../items/items.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { withLockedItem } from '../items/item-data-lock.js';
import {
  MOVE_STATES,
  MoveTransitionError,
  isIncompleteMove,
  nextMoveStates,
  stepMoveState,
} from './move-state.js';

class SetMoveStateDto {
  @IsIn([...MOVE_STATES]) state!: (typeof MOVE_STATES)[number];
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}

interface LayerJson {
  id?: unknown;
  moveState?: DataLayerMoveState;
  editingPolicy?: unknown;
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

  private answer(state: DataLayerMoveState | undefined) {
    return {
      moveState: state ?? null,
      incomplete: isIncompleteMove(state),
      next: nextMoveStates(state),
    };
  }

  @Get()
  async get(@CurrentUser() user: AuthUser, @Param('id') itemId: string, @Param('layerId') layerId: string) {
    const { layer } = await this.layerOf(user, itemId, layerId);
    return this.answer(layer.moveState);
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
      let moved: DataLayerMoveState;
      try {
        moved = stepMoveState(layers[at]!.moveState, dto.state, { id: user.id, name: user.username }, new Date(), dto.note);
      } catch (e) {
        if (e instanceof MoveTransitionError) throw new ConflictException(e.message);
        throw e;
      }
      layers[at] = { ...layers[at]!, moveState: moved };
      await tx.item.update({
        where: { id: itemId },
        data: { data: { ...(data as object), layers } as never },
      });
      return moved;
    });
    return this.answer(next);
  }
}
