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
import { ArrayMaxSize, IsArray, IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';

import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { ItemsService } from '../items/items.service.js';
import { DataLayerAttachmentsService } from './attachments.service.js';
import { CLEAN_UP_PAGE_MAX } from './move-attachments.js';

class PageDto {
  @IsUUID() copyJobId!: string;
  /** The last file id of the previous page, from its `nextCursor`. */
  @IsOptional() @IsUUID() after?: string;
  @IsOptional() @IsInt() @Min(1) @Max(CLEAN_UP_PAGE_MAX) limit?: number;
}

class RestoreDto {
  @IsUUID() copyJobId!: string;
  @IsArray() @ArrayMaxSize(1000) @IsUUID('all', { each: true }) ids!: string[];
}

class CleanUpDto extends PageDto {
  /** Stale files (an earlier copy's file on a feature that still exists) the add-in decided to drop. */
  @IsOptional() @IsArray() @ArrayMaxSize(CLEAN_UP_PAGE_MAX) @IsUUID('all', { each: true }) staleIds?: string[];
  /** Files of gone features that are a person's own, which the person has seen listed and agreed may go. */
  @IsOptional() @IsArray() @ArrayMaxSize(CLEAN_UP_PAGE_MAX) @IsUUID('all', { each: true }) agreeOwnFileIds?: string[];
}

/**
 * The attachment side of a move to GratisGIS: the ledger the add-in reads before it uploads, and the
 * clean-up at the end of a copy (plan A2). All of it needs the right a replace import needs (change every
 * row of the layer), and the plan and clean-up calls name the finished copy of the caller's own.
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

  /** What the clean-up would do with one page of files. Removes nothing. */
  @Post('plan')
  @HttpCode(200)
  async plan(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Body() dto: PageDto,
  ) {
    await this.assertAccess(user, itemId, layerId);
    return this.attachments.moveCleanUpPlan(itemId, layerId, user.id, dto.copyJobId, {
      ...(dto.after ? { after: dto.after } : {}),
      limit: dto.limit ?? 500,
    });
  }

  /**
   * The clean-up of one page. Stale files go only when named in `staleIds`, a person's own files on a gone
   * feature only when named in `agreeOwnFileIds`.
   */
  @Post('clean-up')
  @HttpCode(200)
  async cleanUp(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Body() dto: CleanUpDto,
  ) {
    await this.assertAccess(user, itemId, layerId);
    return this.attachments.moveCleanUp(
      itemId,
      layerId,
      user.id,
      dto.copyJobId,
      { ...(dto.after ? { after: dto.after } : {}), limit: dto.limit ?? 500 },
      { staleIds: dto.staleIds ?? [], agreeOwnFileIds: dto.agreeOwnFileIds ?? [] },
    );
  }

  /** Put files the clean-up removed back, within 7 days of the removal. */
  @Post('restore')
  @HttpCode(200)
  async restore(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Body() dto: RestoreDto,
  ) {
    await this.assertAccess(user, itemId, layerId);
    return this.attachments.moveRestore(itemId, layerId, user.id, dto.copyJobId, dto.ids);
  }
}
