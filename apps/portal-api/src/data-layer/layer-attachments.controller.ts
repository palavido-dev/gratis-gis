// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpException,
  HttpStatus,
  NotFoundException,
  Param,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { mkdtemp, rm, statfs } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { parseIntEnv } from '../common/env.js';
import { OrgSlots } from '../common/org-slots.js';
import { ItemsService } from '../items/items.service.js';
import { SharingService } from '../items/sharing.service.js';
import { assertAttachmentAccess } from './attachments-access.js';
import { GuestAllowed } from '../auth/guest-allowed.decorator.js';
import { DataLayerAttachmentsService } from './attachments.service.js';
import { AdminAuditService } from '../admin/admin-audit.service.js';

/**
 * Layer-wide zips building at once in this process. Each one writes a
 * full copy of the layer's attachments to the temp disk before it
 * streams, so a few in parallel (or a retrying script) could fill it.
 * Callers past the limit get a 429 and can retry.
 */
const ZIP_SLOTS = parseIntEnv('ATTACHMENT_ZIP_CONCURRENCY', 2, { min: 1 });
let zipsRunning = 0;
/** Bytes promised to zips that are building, so two cannot both count the same free space. */
let zipBytesReserved = 0;
const zipOrgSlots = new OrgSlots(ZIP_SLOTS);

const MIB = 1024 * 1024;
/** Most attachment bytes one download-all will zip (default 4 GiB). */
function zipMaxBytes(): number {
  return parseIntEnv('ATTACHMENT_ZIP_MAX_MB', 4096, { min: 1 }) * MIB;
}

function formatBytes(n: number): string {
  if (n >= 1024 * MIB) return `${(n / (1024 * MIB)).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(n / MIB))} MB`;
}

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

  @GuestAllowed()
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

  /**
   * Every attachment on the layer as one zip. Owner or admin.
   *
   * The zip is built on the API server's temp disk before it streams,
   * so the route is limited: a tight request rate (the `?check=1` preflight the web page makes counts too), a few at a time per
   * process (and per organization), a cap on the total size, and a
   * check that the disk has room. A layer over the cap has to be
   * downloaded in parts.
   */
  @Get('zip')
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  async downloadAll(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Res() res: Response,
    @Query('check') check?: string,
  ): Promise<void> {
    await this.adminLayer(user, itemId, layerId);
    const total = await this.attachments.layerAttachmentBytes(itemId, layerId);
    const max = zipMaxBytes();
    if (total > max) {
      throw new HttpException(
        `This layer's attachments add up to ${formatBytes(total)}, over the ${formatBytes(max)} one download can hold. Download them a feature at a time, or ask the server's operator to raise the limit.`,
        HttpStatus.PAYLOAD_TOO_LARGE,
      );
    }
    if (zipsRunning >= ZIP_SLOTS || zipOrgSlots.atShare(user.orgId)) {
      res.setHeader('Retry-After', '30');
      throw new HttpException(
        'Other attachment downloads are running right now. Try again in a minute.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (check === '1') {
      // The web page asks first so a refusal can be shown as a message
      // instead of a failed browser download. Nothing is built.
      res.status(HttpStatus.OK).json({ bytes: total });
      return;
    }
    zipsRunning += 1;
    zipOrgSlots.take(user.orgId);
    let reserved = 0;
    let dir: string | undefined;
    try {
      dir = await mkdtemp(join(tmpdir(), 'layer-attachments-'));
      // Leave room for the zip and a margin; refuse rather than fill the disk.
      const fs = await statfs(dir).catch(() => null);
      if (
        fs &&
        fs.bavail * fs.bsize - zipBytesReserved < total * 1.1 + 256 * MIB
      ) {
        throw new HttpException(
          'The server does not have room to build this download right now. Try again later.',
          HttpStatus.SERVICE_UNAVAILABLE,
        );
      }
      reserved = total;
      zipBytesReserved += reserved;
      const zipPath = join(dir, 'attachments.zip');
      // Stop reading storage and drop the temp file if the browser goes
      // away before the zip is finished.
      const cancel = new AbortController();
      res.on('close', () => {
        if (!res.writableFinished) cancel.abort();
      });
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
      zipsRunning -= 1;
      zipBytesReserved -= reserved;
      zipOrgSlots.release(user.orgId);
      if (dir) await rm(dir, { recursive: true, force: true });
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
  ): Promise<{ deleted: number; keptFormPhotos: number }> {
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
    let result: { deleted: number; keptFormPhotos: number };
    try {
      result = await this.attachments.removeAllForLayer(itemId, layerId);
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
      detail: { layerId, deleted: result.deleted, keptFormPhotos: result.keptFormPhotos },
    });
    return { deleted: result.deleted, keptFormPhotos: result.keptFormPhotos };
  }
}

/**
 * Per-layer attachment counts for one item. Counts only, no file
 * names or URLs, so the download tier is enough (the same tier that
 * lists and downloads attachments).
 */
@ApiTags('features', 'v3', 'attachments')
@ApiBearerAuth()
@GuestAllowed()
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
