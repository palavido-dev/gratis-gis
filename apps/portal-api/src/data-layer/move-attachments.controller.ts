// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsOptional, IsUUID } from 'class-validator';

import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { ItemsService } from '../items/items.service.js';
import { DataLayerAttachmentsService } from './attachments.service.js';

class CopyJobDto {
  @IsUUID() copyJobId!: string;
}

class KeepDto extends CopyJobDto {
  @IsArray() @ArrayMaxSize(5000) @IsUUID('all', { each: true }) ids!: string[];
}

class CleanUpDto extends CopyJobDto {
  /** Files of features that are gone that the person has seen listed and agreed may be removed. */
  @IsOptional() @IsArray() @ArrayMaxSize(5000) @IsUUID('all', { each: true }) agreeOwnFileIds?: string[];
}

/**
 * The attachment side of a move to GratisGIS: the ledger the add-in reads before it uploads, and the
 * clean-up at the end of a copy (plan A2). All of it needs the right a replace import needs (change every
 * row of the layer), and the clean-up and keep calls name the finished copy of the caller's own.
 */
@ApiTags('move-attachments')
@ApiBearerAuth()
@Controller('items/:id/layers/:layerId/move-attachments')
export class MoveAttachmentsController {
  constructor(
    private readonly items: ItemsService,
    private readonly attachments: DataLayerAttachmentsService,
  ) {}

  private async assertAccess(user: AuthUser, itemId: string, layerId: string): Promise<void> {
    const item = await this.items.get(user, itemId);
    if (item.type !== 'data_layer') throw new BadRequestException('A move applies to data layer items only.');
    const data = item.data as { version?: number; layers?: Array<{ id?: string; editingPolicy?: unknown }> } | null;
    if (data?.version !== 3) throw new BadRequestException('A move applies to v3 data layers only.');
    const layer = (data.layers ?? []).find((l) => l.id === layerId);
    if (!layer) throw new NotFoundException(`Layer ${layerId} is not part of this item's schema.`);
    await this.items.assertCanImportAllRows(user, itemId, layer.editingPolicy);
  }

  /** Every file on the layer, a page at a time: feature id, name, size, sha256 (when given), which copy uploaded it. */
  @Get()
  async ledger(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Query('after') after?: string,
    @Query('limit') limit?: string,
  ) {
    await this.assertAccess(user, itemId, layerId);
    if (after !== undefined && after !== '' && !/^[0-9a-f-]{36}$/i.test(after)) {
      throw new BadRequestException('after must be the id the last page ended on.');
    }
    const n = limit === undefined || limit === '' ? 2000 : Number(limit);
    if (!Number.isInteger(n) || n < 1 || n > 5000) throw new BadRequestException('limit must be from 1 to 5000.');
    return this.attachments.moveLedger(itemId, layerId, { ...(after ? { after: after.toLowerCase() } : {}), limit: n });
  }

  /** What the clean-up would remove, and the files of gone features that are a person's own. Removes nothing. */
  @Post('plan')
  @HttpCode(200)
  async plan(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Body() dto: CopyJobDto,
  ) {
    await this.assertAccess(user, itemId, layerId);
    return this.attachments.moveCleanUpPlan(itemId, layerId, user.id, dto.copyJobId);
  }

  /** Mark files an earlier finished copy uploaded as kept by this copy, so the clean-up leaves them. */
  @Post('keep')
  @HttpCode(200)
  async keep(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Body() dto: KeepDto,
  ) {
    await this.assertAccess(user, itemId, layerId);
    return this.attachments.moveKeep(itemId, layerId, user.id, dto.copyJobId, dto.ids);
  }

  /** The clean-up. A person's own files are removed only when their ids are in `agreeOwnFileIds`. */
  @Post('clean-up')
  @HttpCode(200)
  async cleanUp(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Body() dto: CleanUpDto,
  ) {
    await this.assertAccess(user, itemId, layerId);
    return this.attachments.moveCleanUp(itemId, layerId, user.id, dto.copyJobId, dto.agreeOwnFileIds ?? []);
  }
}
