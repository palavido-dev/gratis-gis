// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { mkdtemp, rm } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { ItemsService } from '../items/items.service.js';
import { SharingService } from '../items/sharing.service.js';
import { assertAttachmentAccess } from './attachments-access.js';
import { DataLayerAttachmentsService } from './attachments.service.js';
import { AdminAuditService } from '../admin/admin-audit.service.js';

class DeleteLayerAttachmentsDto {
  /** The layer's table name, typed by the person as confirmation. */
  @IsString()
  @MaxLength(200)
  confirm!: string;
}

class ListLayerAttachmentsQuery {
  /**
   * Comma-separated feature UUIDs. Mutually exclusive with `all`
   * in spirit: the service requires one or the other.
   */
  @IsOptional()
  @IsString()
  @MaxLength(20_000)
  featureIds?: string;

  /** When true, return every attachment on the layer. */
  @IsOptional()
  @Transform(({ value }) => value === true || value === '1' || value === 'true')
  @IsBoolean()
  all?: boolean;
}

/**
 * Layer-wide attachment inventory (#226). Lives at
 * `/items/:id/layers/:layerId/attachments` so a bulk photo inventory
 * is one request instead of one per feature.
 */
@ApiTags('features', 'v3', 'attachments')
@ApiBearerAuth()
@Controller('items/:id/layers/:layerId/attachments')
export class DataLayerLayerAttachmentsController {
  constructor(
    private readonly items: ItemsService,
    private readonly sharing: SharingService,
    private readonly attachments: DataLayerAttachmentsService,
    private readonly audit: AdminAuditService,
  ) {}

  @Get()
  async list(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Query() query: ListLayerAttachmentsQuery,
  ) {
    const access = await assertAttachmentAccess(
      this.items,
      this.sharing,
      user,
      itemId,
      layerId,
      'download',
    );
    const featureIds = (query.featureIds ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    return this.attachments.listForLayer(itemId, layerId, {
      featureIds,
      all: query.all === true,
      access,
    });
  }

  /**
   * The layer, once the caller is known to be its owner or an admin.
   * Download-all and delete-all are the owner's tools for retiring a
   * layer's attachments, so share holders do not get them.
   */
  private async adminLayer(user: AuthUser, itemId: string, layerId: string) {
    const item = await this.items.get(user, itemId);
    if (item.type !== 'data_layer') {
      throw new NotFoundException('Not a data_layer item');
    }
    if (!this.sharing.canAdmin(user, item)) {
      throw new ForbiddenException(
        'Only the owner or an admin can do this for a whole layer',
      );
    }
    const layer = (
      (item.data as {
        layers?: Array<{
          id: string;
          name?: string;
          attachmentsEnabled?: boolean;
        }>;
      } | null)?.layers ?? []
    ).find((l) => l.id === layerId);
    if (!layer) {
      throw new NotFoundException(
        `Layer ${layerId} is not part of this item's schema`,
      );
    }
    return layer;
  }

  /** Every attachment on the layer as one zip. Owner or admin. */
  @Get('zip')
  async downloadAll(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Res() res: Response,
  ): Promise<void> {
    await this.adminLayer(user, itemId, layerId);
    const dir = await mkdtemp(join(tmpdir(), 'layer-attachments-'));
    const zipPath = join(dir, 'attachments.zip');
    // Stop reading storage and drop the temp file if the browser goes
    // away before the zip is finished.
    const cancel = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) cancel.abort();
    });
    try {
      await this.attachments.zipForLayer(
        itemId,
        layerId,
        zipPath,
        cancel.signal,
      );
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${layerId.replace(/[^A-Za-z0-9_-]/g, '_')}-attachments.zip"`,
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      await pipeline(createReadStream(zipPath), res);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * Delete every attachment on a layer. Owner or admin only, only
   * while attachments are switched off on the layer (turning them off
   * never deletes anything by itself), and only with the layer's table
   * name typed back as confirmation.
   */
  @Delete()
  async removeAll(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Body() dto: DeleteLayerAttachmentsDto,
  ): Promise<{ deleted: number }> {
    const layer = await this.adminLayer(user, itemId, layerId);
    if (layer.attachmentsEnabled !== false) {
      throw new BadRequestException(
        'Turn attachments off for this layer before deleting its attachments',
      );
    }
    if (!layer.name || dto.confirm !== layer.name) {
      throw new BadRequestException(
        'Type the layer name exactly to confirm',
      );
    }
    let deleted: number;
    try {
      deleted = await this.attachments.removeAllForLayer(itemId, layerId);
    } catch (err) {
      // Some attachments may already be gone; say so in the log.
      await this.audit.record({
        orgId: user.orgId,
        actorUserId: user.id,
        action: 'layer.attachments_delete',
        targetType: 'data_layer',
        targetId: itemId,
        outcome: 'failed',
        detail: { layerId },
      });
      throw err;
    }
    await this.audit.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'layer.attachments_delete',
      targetType: 'data_layer',
      targetId: itemId,
      outcome: 'succeeded',
      detail: { layerId, deleted },
    });
    return { deleted };
  }
}

/**
 * Per-layer attachment counts for one item. Counts only, no file
 * names or URLs, so the download tier is enough (the same tier that
 * lists and downloads attachments).
 */
@ApiTags('features', 'v3', 'attachments')
@ApiBearerAuth()
@Controller('items/:id/attachment-counts')
export class DataLayerAttachmentCountsController {
  constructor(
    private readonly items: ItemsService,
    private readonly sharing: SharingService,
    private readonly attachments: DataLayerAttachmentsService,
  ) {}

  @Get()
  async counts(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
  ): Promise<{ counts: Record<string, number> }> {
    const item = await this.items.get(user, itemId);
    if (item.type !== 'data_layer') {
      throw new NotFoundException('Not a data_layer item');
    }
    const shares =
      (item as { shares?: Parameters<SharingService['canDownload']>[2] })
        .shares ?? [];
    if (!this.sharing.canDownload(user, item, shares)) {
      throw new ForbiddenException(
        'Download permission is required to see attachment counts',
      );
    }
    return { counts: await this.attachments.countsByLayer(itemId) };
  }
}
