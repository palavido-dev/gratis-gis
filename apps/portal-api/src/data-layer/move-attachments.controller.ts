// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Logger,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsInt, IsISO8601, IsOptional, IsString, IsUUID, Length, Max, Min } from 'class-validator';

import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { ItemsService } from '../items/items.service.js';
import { AdminAuditService } from '../admin/admin-audit.service.js';
import { contentDisposition } from '../common/content-disposition.js';
import { StorageService } from '../storage/storage.service.js';
import { DataLayerAttachmentsService } from './attachments.service.js';
import { CLEAN_UP_PAGE_MAX, VERIFY_PAGE_DEFAULT, VERIFY_PAGE_MAX } from './move-attachments.js';

class PageDto {
  /** The run id the add-in's own copying step made (move-state). A call from any other run is refused. */
  @IsString() @Length(1, 100) runId!: string;
  @IsUUID() copyJobId!: string;
  /** From the first page's answer: the pages cover the files that existed then. Leave out on the first page. */
  @IsOptional() @IsISO8601() until?: string;
  /** The last file id of the previous page, from its `nextCursor`. */
  @IsOptional() @IsUUID() after?: string;
  @IsOptional() @IsInt() @Min(1) @Max(CLEAN_UP_PAGE_MAX) limit?: number;
}

class VerifyDto {
  /** The last file id of the previous page, from its `nextCursor`. Leave out on the first page. */
  @IsOptional() @IsUUID() after?: string;
  @IsOptional() @IsInt() @Min(1) @Max(VERIFY_PAGE_MAX) limit?: number;
}

/** Re-reading stored files is the heaviest read a move does, so only a few run at once on a server. */
const VERIFY_MAX_CONCURRENT = 2;
let verifyRunning = 0;
/** One person runs one re-read at a time, so nobody can take both places and lock others out. */
const verifyUsers = new Set<string>();

class RestoreDto {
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
  private readonly logger = new Logger(MoveAttachmentsController.name);

  constructor(
    private readonly items: ItemsService,
    private readonly attachments: DataLayerAttachmentsService,
    private readonly storage: StorageService,
    private readonly audit: AdminAuditService,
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

  /**
   * Re-reads the stored files of the layer, a page at a time, and says per file whether the bytes are as recorded, missing, damaged or unreadable,
   * with the time each was read. Read only. The ledger above is what was recorded at upload; this is what is stored now.
   */
  @Post('verify')
  @HttpCode(200)
  async verify(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Body() dto: VerifyDto,
    @Res({ passthrough: true }) res?: Response,
  ) {
    await this.assertAccess(user, itemId, layerId);
    if (verifyRunning >= VERIFY_MAX_CONCURRENT || verifyUsers.has(user.id)) {
      throw new ServiceUnavailableException('The server is busy re-reading files. Try again in a minute.');
    }
    verifyRunning++;
    verifyUsers.add(user.id);
    // A caller who has gone stops the re-read at once, so a place is never held for nobody.
    const gone = new AbortController();
    const onClose = (): void => {
      if (!res?.writableEnded) gone.abort();
    };
    res?.on('close', onClose);
    try {
      const out = await this.attachments.moveVerifyStored(itemId, layerId, {
        ...(dto.after ? { after: dto.after } : {}),
        limit: dto.limit ?? VERIFY_PAGE_DEFAULT,
        signal: gone.signal,
      });
      const counts: Record<string, number> = {};
      for (const f of out.files) counts[f.result] = (counts[f.result] ?? 0) + 1;
      // The audit line must never cost the caller the answer: all the reading is done, so a failed write is logged and the result still goes back.
      try {
        await this.audit.record({
          orgId: user.orgId,
          actorUserId: user.id,
          action: 'layer.move_verify_files',
          targetType: 'item',
          targetId: itemId,
          outcome: 'succeeded',
          detail: {
            layerId,
            files: out.files.length,
            bytesRead: out.bytesRead,
            complete: out.complete,
            ...(gone.signal.aborted ? { aborted: true } : {}),
            ...counts,
          },
        });
      } catch (err) {
        this.logger.warn(`Could not write the audit line for a file re-read: ${err instanceof Error ? err.message : String(err)}`);
      }
      return out;
    } finally {
      res?.off('close', onClose);
      verifyUsers.delete(user.id);
      verifyRunning--;
    }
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
    return this.attachments.moveCleanUpPlan(itemId, layerId, user.id, dto.runId, dto.copyJobId, {
      ...(dto.after ? { after: dto.after } : {}),
      ...(dto.until ? { until: new Date(dto.until) } : {}),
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
      dto.runId,
      dto.copyJobId,
      { ...(dto.after ? { after: dto.after } : {}), ...(dto.until ? { until: new Date(dto.until) } : {}), limit: dto.limit ?? 500 },
      { staleIds: dto.staleIds ?? [], agreeOwnFileIds: dto.agreeOwnFileIds ?? [] },
    );
  }

  /** The files the clean-up removed from this layer that still wait in the trash, a page at a time. */
  @Get('trash')
  async trash(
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
    const n = limit === undefined || limit === '' ? 500 : Number(limit);
    if (!Number.isInteger(n) || n < 1 || n > 1000) throw new BadRequestException('limit must be from 1 to 1000.');
    return this.attachments.moveTrashList(user.orgId, itemId, layerId, { ...(after ? { after: after.toLowerCase() } : {}), limit: n });
  }

  /**
   * The bytes of one trashed file, for the person who needs a file whose feature is gone. Same right as the
   * clean-up itself, and written to the audit log.
   */
  @Get('trash/:fileId/download')
  async trashDownload(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Param('fileId', new ParseUUIDPipe()) fileId: string,
    @Res() res: Response,
  ): Promise<void> {
    await this.assertAccess(user, itemId, layerId);
    const { row, owner } = await this.attachments.moveTrashFile(user.orgId, itemId, layerId, fileId);
    const upstream = await this.storage.streamObject(row.storageKey, owner);
    res.on('close', () => upstream.body.destroy());
    await this.audit.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'layer.move_trash_download',
      targetType: 'item',
      targetId: itemId,
      outcome: 'succeeded',
      detail: { layerId, fileId, sizeBytes: row.sizeBytes },
    });
    res.status(upstream.statusCode);
    // Always a download, never shown inline: the file is another person's upload.
    res.setHeader('Content-Type', 'application/octet-stream');
    if (upstream.contentLength !== undefined) res.setHeader('Content-Length', String(upstream.contentLength));
    res.setHeader('Content-Disposition', contentDisposition('attachment', row.fileName));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    upstream.body.pipe(res);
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
    const res = await this.attachments.moveRestore(user.orgId, itemId, layerId, dto.ids);
    await this.audit.record({
      orgId: user.orgId,
      actorUserId: user.id,
      action: 'layer.move_trash_restore',
      targetType: 'item',
      targetId: itemId,
      outcome: 'succeeded',
      detail: { layerId, restored: res.restored.length, skipped: res.skipped.length },
    });
    return res;
  }
}
