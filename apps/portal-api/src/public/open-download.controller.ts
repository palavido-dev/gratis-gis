// SPDX-License-Identifier: AGPL-3.0-or-later
import { createReadStream, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  BadRequestException,
  Controller,
  Get,
  HttpException,
  NotFoundException,
  Param,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';

import { Public } from '../auth/public.decorator.js';
import { isUuidShape } from '../common/uuid-shape.js';
import { parseIntEnv } from '../common/env.js';
import { OrgSlots } from '../common/org-slots.js';
import { requestAbortSignal } from '../common/request-signal.js';
import { DataLayerFeaturesService } from '../data-layer/features.service.js';
import { deriveExportFields } from '../data-layer/export-fields.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { layerDefs } from '../org-export/export-builder.js';
import { slug } from '../org-export/layer-sinks.js';
import { publicTierGeoLimit, PUBLIC_TIER_SELECT } from './public-geo-limit.js';
import {
  DownloadAbortedError,
  DownloadTooLargeError,
  LayerFormatError,
  buildLayerDownload,
  isOpenDownloadFormat,
  OPEN_DOWNLOAD_FORMATS,
} from './open-download-core.js';

const SLOTS = parseIntEnv('OPEN_DOWNLOAD_CONCURRENCY', 2, { min: 1 });
const MAX_FEATURES = parseIntEnv('OPEN_DOWNLOAD_MAX_FEATURES', 500_000, { min: 1 });
const PAGE = 5000;

const orgSlots = new OrgSlots(SLOTS);
let running = 0;

/**
 * Anonymous one-layer downloads of open data: GeoJSON, CSV, Shapefile
 * and File Geodatabase. Only an item that is a public, not trashed
 * data layer with the open data flag set can be downloaded; anything
 * else is a 404 that looks like "no such item". The public geographic
 * limit is applied, exactly as for the public feature reads, and
 * attachments are never included.
 */
@ApiTags('public')
@Controller('public/open')
export class OpenDownloadController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly v3: DataLayerFeaturesService,
  ) {}

  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @Get('items/:id/layers/:layerId/download')
  async download(
    @Param('id') itemId: string,
    @Param('layerId') layerId: string,
    @Query('format') format: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    if (!isUuidShape(itemId)) throw new NotFoundException('Item not found');
    if (!isOpenDownloadFormat(format)) {
      throw new BadRequestException(
        `format must be one of ${OPEN_DOWNLOAD_FORMATS.join(', ')}.`,
      );
    }
    const item = await this.prisma.item.findFirst({
      where: {
        id: itemId,
        type: 'data_layer',
        access: 'public',
        openData: true,
        deletedAt: null,
      },
      select: { id: true, title: true, data: true, ...PUBLIC_TIER_SELECT },
    });
    if (!item) throw new NotFoundException('Item not found');
    const def = layerDefs(item.data).find((l) => l.id === layerId);
    if (!def) throw new NotFoundException('Layer not found');

    if (running >= SLOTS || orgSlots.atShare(item.orgId)) {
      res.setHeader('Retry-After', '30');
      throw new HttpException(
        'Downloads are busy right now. Try again in a minute.',
        503,
      );
    }
    running += 1;
    orgSlots.take(item.orgId);
    const workDir = mkdtempSync(join(tmpdir(), 'open-dl-'));
    const cleanup = (): void => {
      rmSync(workDir, { recursive: true, force: true });
    };
    try {
      const geoLimit = await publicTierGeoLimit(this.prisma, item.publicGeoBoundaryId, item.orgId);
      const read = (): AsyncIterable<import('@gratis-gis/shared-types').FeatureRecord[]> =>
        this.v3.iterateFeatures(
          item.id,
          layerId,
          {
            ...(geoLimit !== undefined ? { geoLimit } : {}),
            ...(def.geometryType === null ? { isTable: true } : {}),
          },
          PAGE,
        ) as unknown as AsyncIterable<import('@gratis-gis/shared-types').FeatureRecord[]>;
      const fields = def.fields.length > 0 ? def.fields : await deriveExportFields(read());
      const built = await buildLayerDownload({
        format,
        stem: slug(`${item.title}${def.name !== item.title ? `-${def.name}` : ''}`, 60),
        geometryType: def.geometryType,
        fields,
        batches: read,
        workDir,
        maxFeatures: MAX_FEATURES,
        signal: requestAbortSignal(req, res),
      });
      res.setHeader('Content-Type', built.contentType);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${built.fileName.replace(/[^A-Za-z0-9._-]/g, '_')}"`,
      );
      res.setHeader('Cache-Control', 'no-store');
      const stream = createReadStream(built.path);
      const done = (): void => {
        stream.destroy();
        cleanup();
        running -= 1;
        orgSlots.release(item.orgId);
      };
      res.on('close', done);
      stream.on('error', () => res.destroy());
      stream.pipe(res);
    } catch (err) {
      cleanup();
      running -= 1;
      orgSlots.release(item.orgId);
      if (err instanceof DownloadTooLargeError) {
        throw new HttpException(err.message, 413);
      }
      if (err instanceof LayerFormatError) {
        throw new HttpException(
          `This layer cannot be written as ${format}: ${err.message}. Try GeoJSON or CSV.`,
          422,
        );
      }
      if (err instanceof DownloadAbortedError) return;
      throw err;
    }
  }
}
