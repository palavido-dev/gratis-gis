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

import { currentHost } from '../common/tenant-host.js';
import type { Prisma } from '@prisma/client';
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
import { stripUserIdBatches } from '../data-layer/anonymous-feature-strip.js';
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
// Shapefile and File Geodatabase are written by GDAL on this process, which
// blocks while it works, so they get a lower cap than text formats.
const MAX_GDAL_FEATURES = Math.min(
  MAX_FEATURES,
  parseIntEnv('OPEN_DOWNLOAD_MAX_GDAL_FEATURES', 100_000, { min: 1 }),
);
// A caller that finds every slot taken waits this long for one before
// being told to come back, and no build runs longer than the cap, so a few
// addresses cannot hold the slots for good.
const WAIT_MS = parseIntEnv('OPEN_DOWNLOAD_WAIT_MS', 8_000, { min: 0 });
const BUILD_MAX_MS = parseIntEnv('OPEN_DOWNLOAD_BUILD_MAX_MS', 120_000, { min: 1_000 });
// One build per client address at a time, so one caller cannot hold every slot.
const busyClients = new Set<string>();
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
    const open = {
      id: itemId,
      type: 'data_layer' as const,
      access: 'public' as const,
      openData: true,
      deletedAt: null,
    };
    // At an org's own address only that org's datasets exist.
    const host = currentHost();
    const where = host ? { ...open, orgId: host.orgId } : open;
    const item = await this.prisma.item.findFirst({
      where,
      select: { id: true, title: true, data: true, ...PUBLIC_TIER_SELECT },
    });
    if (!item) throw new NotFoundException('Item not found');
    const def = layerDefs(item.data).find((l) => l.id === layerId);
    if (!def) throw new NotFoundException('Layer not found');
    const geoLimit = await publicTierGeoLimit(this.prisma, item.publicGeoBoundaryId, item.orgId);
    // The engine skips the geographic limit for a table, so a clipped
    // item's tables would download whole. Refuse them.
    if (geoLimit !== undefined && def.geometryType === null) {
      throw new NotFoundException('Layer not found');
    }
    const client = req.ip ?? 'unknown';

    const blocked = (): boolean =>
      running >= SLOTS || orgSlots.atShare(item.orgId) || busyClients.has(client);
    // Queue briefly for a slot. Not for a caller who already has a build
    // running: that one is told right away.
    const deadline = Date.now() + WAIT_MS;
    while (blocked() && !busyClients.has(client) && Date.now() < deadline && !req.destroyed) {
      await new Promise((r) => setTimeout(r, 200));
    }
    if (blocked()) {
      res.setHeader('Retry-After', '30');
      throw new HttpException(
        'Downloads are busy right now. Try again in a minute.',
        503,
      );
    }
    running += 1;
    orgSlots.take(item.orgId);
    busyClients.add(client);
    let workDir: string | undefined;
    let timeout: AbortSignal | undefined;
    let released = false;
    // Frees the slots and the temp dir exactly once, on every path.
    const release = (): void => {
      if (released) return;
      released = true;
      if (workDir) rmSync(workDir, { recursive: true, force: true });
      running -= 1;
      orgSlots.release(item.orgId);
      busyClients.delete(client);
    };
    try {
      workDir = mkdtempSync(join(tmpdir(), 'open-dl-'));
      timeout = AbortSignal.timeout(BUILD_MAX_MS);
      const signal = AbortSignal.any([requestAbortSignal(req, res), timeout]);
      const read = (): AsyncIterable<import('@gratis-gis/shared-types').FeatureRecord[]> =>
        stripUserIdBatches(
          this.v3.iterateFeatures(
            item.id,
            layerId,
            {
              ...(geoLimit !== undefined ? { geoLimit } : {}),
              ...(def.geometryType === null ? { isTable: true } : {}),
            },
            PAGE,
          ),
        ) as unknown as AsyncIterable<import('@gratis-gis/shared-types').FeatureRecord[]>;
      const gdal = format === 'shapefile' || format === 'gdb';
      const maxFeatures = gdal ? MAX_GDAL_FEATURES : MAX_FEATURES;
      // A layer with no declared fields is walked once to find its
      // columns; that walk has the same cap and stops if the client leaves.
      const capped = async function* (): AsyncGenerator<
        import('@gratis-gis/shared-types').FeatureRecord[]
      > {
        let seen = 0;
        for await (const batch of read()) {
          if (signal.aborted) throw new DownloadAbortedError('The client went away');
          seen += batch.length;
          if (seen > maxFeatures) {
            throw new DownloadTooLargeError(
              `This layer has more than ${maxFeatures.toLocaleString('en-US')} features. Use the API links on the page to read it in pages.`,
            );
          }
          yield batch;
        }
      };
      const fields = def.fields.length > 0 ? def.fields : await deriveExportFields(capped());
      const built = await buildLayerDownload({
        format,
        stem: slug(`${item.title}${def.name !== item.title ? `-${def.name}` : ''}`, 60),
        geometryType: def.geometryType,
        fields,
        batches: read,
        workDir,
        maxFeatures,
        signal,
      });
      res.setHeader('Content-Type', built.contentType);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${built.fileName.replace(/[^A-Za-z0-9._-]/g, '_')}"`,
      );
      res.setHeader('Cache-Control', 'no-store');
      // The client may have left while the file was being built, in
      // which case `close` has already fired and will not fire again.
      if (signal.aborted || res.destroyed) {
        release();
        return;
      }
      const stream = createReadStream(built.path);
      res.on('close', () => {
        stream.destroy();
        release();
      });
      stream.on('error', () => res.destroy());
      stream.pipe(res);
    } catch (err) {
      release();
      if (err instanceof DownloadTooLargeError) {
        throw new HttpException(err.message, 413);
      }
      if (err instanceof LayerFormatError) {
        throw new HttpException(
          `This layer cannot be written as ${format}: ${err.message}. Try GeoJSON or CSV.`,
          422,
        );
      }
      if (err instanceof DownloadAbortedError) {
        // Our own time cap, not the client leaving: say so.
        if (!res.destroyed && !res.headersSent && timeout?.aborted === true) {
          throw new HttpException('This download took too long to build. Try a smaller layer or the API links.', 504);
        }
        return;
      }
      throw err;
    }
  }
}
