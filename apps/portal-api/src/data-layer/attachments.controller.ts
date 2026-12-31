// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  Optional,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min } from 'class-validator';
import type { Response } from 'express';
import type { RegisterFeatureAttachmentInput } from '@gratis-gis/shared-types';

import { CurrentUser } from '../auth/current-user.decorator.js';
import { AuthSyncService, type AuthUser } from '../auth/auth-sync.service.js';
import { ItemsService } from '../items/items.service.js';
import { SharingService } from '../items/sharing.service.js';
import {
  FEATURE_ATTACHMENT_MAX_BYTES,
  StorageService,
} from '../storage/storage.service.js';
import {
  assertAttachmentAccess,
  assertFeatureVisible,
} from './attachments-access.js';
import { parentReaderFromEngine } from './layer-access.js';
import { DataLayerEngine } from '../engine/data-layer.js';
import { DataLayerAttachmentsService } from './attachments.service.js';
import { contentDisposition } from '../common/content-disposition.js';
import { GuestAllowed } from '../auth/guest-allowed.decorator.js';
import { AllowWhenReadOnly } from '../org-state/allow-when.decorator.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  collectionLayerViewOnly,
  collectionWriteGrant,
  layerViewOnlyError,
  type CollectionOp,
  type CollectionWriteGrant,
} from './collection-grant.js';
import { linkedDataCollection } from './data-collection-link.js';
import { assertInsideOwnEditWindow } from './own-edit-window.js';

class RegisterAttachmentDto implements RegisterFeatureAttachmentInput {
  @IsString() @MaxLength(500) fileName!: string;
  @IsString() @MaxLength(255) mime!: string;
  @IsInt() @Min(0) @Max(FEATURE_ATTACHMENT_MAX_BYTES) sizeBytes!: number;
  @IsString() @MaxLength(1024) storageKey!: string;
  @IsString() @MaxLength(2048) storageUrl!: string;
  /** A copy job of the caller's on this layer that this file is part of. See FeatureAttachment.copyJobId. */
  @IsOptional() @IsUUID() copyJobId?: string;
  /** SHA-256 of the file's bytes, lowercase hex. The uploader's word; it names the file in a move's ledger. */
  @IsOptional() @Matches(/^[0-9a-f]{64}$/) sha256?: string;
}

/**
 * Per-feature attachment endpoints for v3 items. Mount under the same
 * path prefix as v3 feature CRUD so everything for a feature lives
 * under /items/:id/layers/:layerId/features/:fid/.
 *
 * Upload flow:
 *   1. Client POSTs /storage/presign-upload { kind: 'feature-attachment',
 *      contentType }. Returns { uploadUrl, publicUrl, key, maxBytes }.
 *   2. Client PUTs the bytes directly to MinIO at uploadUrl.
 *   3. Client POSTs here with { fileName, mime, sizeBytes, storageKey,
 *      storageUrl } to register the metadata.
 * The API never buffers the bytes, which is important for attachments
 * (can be 25 MB).
 */
@ApiTags('features', 'v3', 'attachments')
@ApiBearerAuth()
@GuestAllowed()
@Controller('items/:id/layers/:layerId/features/:fid/attachments')
export class DataLayerAttachmentsController {
  constructor(
    private readonly items: ItemsService,
    private readonly sharing: SharingService,
    private readonly attachments: DataLayerAttachmentsService,
    private readonly storage: StorageService,
    private readonly engine: DataLayerEngine,
    private readonly prisma: PrismaService,
    @Optional() private readonly authSync?: AuthSyncService,
  ) {}

  /** The grant a data collection gives for this write, asked for only when the caller has no edit right. */
  private collectionGrantFor(
    user: AuthUser,
    itemId: string,
    layerId: string,
    dataCollectionId: string | undefined,
    op: CollectionOp,
  ): (() => Promise<CollectionWriteGrant | null>) | undefined {
    if (!dataCollectionId) return undefined;
    return () =>
      collectionWriteGrant(
        {
          prisma: this.prisma,
          items: this.items,
          sharing: this.sharing,
          principalFor: async (id) => (await this.authSync?.principalForUserId(id)) ?? null,
        },
        user,
        dataCollectionId,
        itemId,
        layerId,
        op,
      );
  }

  /** A write that names a collection whose map shows the layer as view only is refused for everyone. */
  private async assertNotViewOnly(
    user: AuthUser,
    itemId: string,
    layerId: string,
    dataCollectionId: string | undefined,
  ): Promise<void> {
    if (!dataCollectionId) return;
    if (await collectionLayerViewOnly({ prisma: this.prisma, items: this.items }, user, dataCollectionId, itemId, layerId)) {
      throw layerViewOnlyError();
    }
  }

  @Get()
  async list(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Param('fid') featureId: string,
  ) {
    const access = await assertAttachmentAccess(
      this.items,
      this.sharing,
      user,
      itemId,
      layerId,
      'download',
      parentReaderFromEngine(this.engine),
    );
    await assertFeatureVisible(this.engine, itemId, layerId, featureId, access);
    return this.attachments.list(itemId, layerId, featureId);
  }

  @Post()
  async register(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Param('fid') featureId: string,
    @Body() dto: RegisterAttachmentDto,
    @Headers('x-data-collection-id') dataCollectionId?: string,
  ) {
    await this.assertNotViewOnly(user, itemId, layerId, dataCollectionId);
    const access = await assertAttachmentAccess(
      this.items,
      this.sharing,
      user,
      itemId,
      layerId,
      'write',
      undefined,
      this.collectionGrantFor(user, itemId, layerId, dataCollectionId, 'attach'),
    );
    return this.attachments.register(
      itemId,
      layerId,
      featureId,
      dto,
      user.id,
      access,
      {
        ...(dto.copyJobId ? { copyJobId: dto.copyJobId } : {}),
        ...(dto.sha256 ? { sha256: dto.sha256 } : {}),
      },
    );
  }

  /**
   * Stream attachment bytes by id (#226). Resolves the row's stored
   * key so clients never have to parse storageUrl. Mirrors the
   * private-asset route's Content-Disposition / XSS policy.
   */
  @Get(':attId/download')
  async download(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Param('fid') featureId: string,
    @Param('attId') attachmentId: string,
    @Headers('range') rangeHeader: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const access = await assertAttachmentAccess(
      this.items,
      this.sharing,
      user,
      itemId,
      layerId,
      'download',
      parentReaderFromEngine(this.engine),
    );
    await assertFeatureVisible(this.engine, itemId, layerId, featureId, access);
    const row = await this.attachments.getForDownload(
      itemId,
      layerId,
      featureId,
      attachmentId,
    );
    const upstream = await this.storage.streamObject(
      row.storageKey,
      row.owner,
      rangeHeader,
    );
    // Registered before any header is set: if anything below threw,
    // the open S3 stream would otherwise hold its socket until the
    // SDK's idle timeout.
    res.on('close', () => upstream.body.destroy());
    const servedType = (upstream.contentType ?? '')
      .split(';')[0]!
      .trim()
      .toLowerCase();
    // A file recorded as a plain file (it said it was a picture and was not)
    // is always offered as a download.
    const plain = row.mime === 'application/octet-stream';
    const inlineSafe = !plain && /^image\/(png|jpeg|webp|gif|avif)$/.test(servedType);

    res.status(upstream.statusCode);
    if (plain) {
      res.setHeader('Content-Type', 'application/octet-stream');
    } else if (upstream.contentType) {
      res.setHeader('Content-Type', upstream.contentType);
    }
    if (upstream.contentLength !== undefined) {
      res.setHeader('Content-Length', String(upstream.contentLength));
    }
    if (upstream.contentRange) {
      res.setHeader('Content-Range', upstream.contentRange);
    }
    if (upstream.etag) res.setHeader('ETag', upstream.etag);
    res.setHeader('Accept-Ranges', upstream.acceptRanges ?? 'bytes');
    res.setHeader(
      'Content-Disposition',
      contentDisposition(inlineSafe ? 'inline' : 'attachment', row.fileName),
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=60');
    upstream.body.pipe(res);
  }

  @Delete(':attId')
  @HttpCode(204)
  @AllowWhenReadOnly()
  async remove(
    @CurrentUser() user: AuthUser,
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Param('fid') featureId: string,
    @Param('attId') attachmentId: string,
    @Headers('x-data-collection-id') dataCollectionId?: string,
    @Query('copyJobId') copyJobId?: string,
  ) {
    if (copyJobId !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(copyJobId)) {
      throw new BadRequestException('copyJobId must be a UUID.');
    }
    await this.assertNotViewOnly(user, itemId, layerId, dataCollectionId);
    const access = await assertAttachmentAccess(
      this.items,
      this.sharing,
      user,
      itemId,
      layerId,
      'remove',
      undefined,
      this.collectionGrantFor(user, itemId, layerId, dataCollectionId, 'update'),
    );
    // An own-rows or geo-limited editor may only remove attachments
    // on features they can edit.
    await assertFeatureVisible(this.engine, itemId, layerId, featureId, access);
    // Removing a photo edits the record, so an own-rows collector is
    // held to the collection's own-edit window like any other edit.
    // Adding stays open: a photo is registered right after the record
    // is created, which a "no edits once submitted" window would refuse.
    if ((access.shareScope.ownRowsOnly || access.viaCollection) && dataCollectionId) {
      const dc = await linkedDataCollection(
        this.prisma,
        this.items,
        user,
        dataCollectionId,
        itemId,
      );
      if (dc && dc.ownEditWindow !== undefined) {
        const cur = await this.engine.listFeatures({
          itemId,
          layerId,
          entity: featureId,
          ...access.shareScope,
          ...(access.isTable ? { isTable: true } : {}),
        });
        const f = cur.features[0];
        if (!f) throw new NotFoundException('Feature not found');
        assertInsideOwnEditWindow(f.properties as Record<string, unknown>, {
          window: dc.ownEditWindow,
        });
      }
    }
    await this.attachments.remove(itemId, layerId, featureId, attachmentId, {
      userId: user.id,
      ...(copyJobId !== undefined ? { copyJobId } : {}),
    });
  }
}
