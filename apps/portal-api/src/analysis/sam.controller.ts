// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  HttpException,
  HttpStatus,
  BadRequestException,
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { pipeline } from 'node:stream';
import type { Response } from 'express';
import { ConfigService } from '@nestjs/config';

import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ItemsService } from '../items/items.service.js';
import { StorageService } from '../storage/storage.service.js';
import {
  ObjectKeyRefusedError,
  assertKeysMayBelongToOrg,
  orgOwner,
  samEmbedKeys,
} from '../storage/object-keys.js';
import { assertAnalysisQueueRoom } from '../common/queue-limits.js';
import { assertServerHeavyTier } from './analysis-tiers.js';

/**
 * Magic-outline (SAM) embedding surface. The browser decoder needs
 * one 4 MiB image embedding per 1024px map window ("supertile":
 * tile coords at zoom minus two). Embeddings are computed by the
 * analysis worker (kind 'sam-embed'), cached forever in MinIO, and
 * served here.
 *
 * Access gating is read access on the imagery item, NOT publish
 * rights: the tool exists for people digitizing features, who are
 * often editors without the contributor role. The job is cheap
 * (a few seconds of CPU), deduplicated, and permanently cached, so
 * read access is the honest requirement.
 */
@ApiTags('analysis')
@ApiBearerAuth()
@Controller()
export class SamController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly items: ItemsService,
    private readonly storage: StorageService,
    private readonly cfg: ConfigService,
  ) {}

  /** The shared tier gate, so this route cannot drift from the others. */
  private assertServerTier(): void {
    assertServerHeavyTier(this.cfg, 'The outline tool');
  }

  /** Validate + normalize the supertile address. */
  private parseKey(z: string | number, gx: string | number, gy: string | number) {
    const zi = Number(z);
    const gxi = Number(gx);
    const gyi = Number(gy);
    if (
      !Number.isInteger(zi) ||
      !Number.isInteger(gxi) ||
      !Number.isInteger(gyi) ||
      zi < 14 ||
      zi > 22
    ) {
      throw new BadRequestException('Zoom in further to use the outline tool.');
    }
    const n = 2 ** (zi - 2);
    if (gxi < 0 || gyi < 0 || gxi >= n || gyi >= n) {
      throw new BadRequestException('That view is off the map.');
    }
    return { z: zi, gx: gxi, gy: gyi };
  }

  private async assertReadableImagery(user: AuthUser, itemId: string) {
    const item = await this.items.get(user, itemId);
    if (item.type !== 'tile_layer') {
      throw new BadRequestException('The outline tool works on imagery layers.');
    }
    const data = item.data as {
      kind?: string;
      dem?: boolean;
      cogStorageKey?: string;
    } | null;
    if (data?.kind !== 'raster' || data.dem || !data.cogStorageKey) {
      throw new BadRequestException(
        'The outline tool needs an imagery layer with its original image file.',
      );
    }
    // The worker reads this file with the server's credentials.
    assertKeysMayBelongToOrg([data.cogStorageKey], item.orgId);
    return item;
  }

  /**
   * The stored key of one supertile's embedding, or null when none is
   * stored yet. Embeddings belong to the imagery item's org. New ones
   * sit under the org prefix; ones cached before that keep the older
   * key and are still found.
   */
  private async findEmbedding(
    item: { orgId: string },
    itemId: string,
    cell: { z: number; gx: number; gy: number },
  ): Promise<string | null> {
    const owner = orgOwner(item.orgId);
    for (const key of samEmbedKeys(item.orgId, itemId, cell)) {
      try {
        if (await this.storage.objectExists(key, owner)) return key;
      } catch (err) {
        if (!(err instanceof ObjectKeyRefusedError)) throw err;
      }
    }
    return null;
  }

  /**
   * Make sure the embedding for one supertile exists. Returns
   * ready | working, creating the worker job when needed. The
   * client polls until ready, then fetches the bytes.
   */
  @Post('items/:itemId/sam/embedding')
  async ensure(
    @CurrentUser() user: AuthUser,
    @Param('itemId') itemId: string,
    @Body() body: { z: number; gx: number; gy: number },
  ) {
    this.assertServerTier();
    const item = await this.assertReadableImagery(user, itemId);
    const { z, gx, gy } = this.parseKey(body.z, body.gx, body.gy);
    // The worker runs the full encoder for any cell, padding outside
    // the image, so a cell off the imagery is pure cost.
    if (!supertileTouchesBbox(z, gx, gy, (item as { bbox?: unknown }).bbox)) {
      throw new BadRequestException('That view is outside this imagery layer.');
    }

    if (await this.findEmbedding(item, item.id, { z, gx, gy })) {
      return { state: 'ready' as const };
    }
    const existing = await this.prisma.analysisJob.findFirst({
      where: {
        kind: 'sam-embed',
        sourceItemId: itemId,
        state: { in: ['queued', 'running'] },
        params: { equals: { z, gx, gy } },
      },
      select: { id: true },
    });
    if (existing) {
      return { state: 'working' as const, jobId: existing.id };
    }
    // Every analysis kind shares one FIFO queue, and this route only
    // needs read access. Without a cap one viewer scripting POSTs over
    // many cells could queue thousands of encoder runs ahead of every
    // other org's hillshades and contours.
    const mine = await this.prisma.analysisJob.count({
      where: {
        kind: 'sam-embed',
        userId: user.id,
        state: { in: ['queued', 'running'] },
      },
    });
    if (mine >= SAM_EMBED_MAX_IN_FLIGHT_PER_USER) {
      throw new HttpException(
        'The outline tool is still preparing earlier views. Try again in a moment.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    await assertAnalysisQueueRoom(this.prisma, user.orgId);
    const job = await this.prisma.analysisJob.create({
      data: {
        orgId: user.orgId,
        userId: user.id,
        kind: 'sam-embed',
        params: { z, gx, gy },
        sourceItemId: itemId,
      },
    });
    return { state: 'working' as const, jobId: job.id };
  }

  /** Job state for the ensure poll (failed jobs carry the message). */
  @Get('items/:itemId/sam/embedding/:z/:gx/:gy/state')
  async state(
    @CurrentUser() user: AuthUser,
    @Param('itemId') itemId: string,
    @Param('z') z: string,
    @Param('gx') gx: string,
    @Param('gy') gy: string,
  ) {
    const item = await this.assertReadableImagery(user, itemId);
    const parsed = this.parseKey(z, gx, gy);
    if (await this.findEmbedding(item, item.id, parsed)) {
      return { state: 'ready' as const };
    }
    const job = await this.prisma.analysisJob.findFirst({
      where: {
        kind: 'sam-embed',
        sourceItemId: itemId,
        params: { equals: parsed },
      },
      orderBy: { createdAt: 'desc' },
      select: { state: true, error: true },
    });
    if (!job) return { state: 'missing' as const };
    if (job.state === 'failed') {
      return { state: 'failed' as const, error: job.error };
    }
    return { state: 'working' as const };
  }

  /** The embedding bytes: 256x64x64 float32, little-endian. */
  @Get('items/:itemId/sam/embedding/:z/:gx/:gy')
  async fetch(
    @CurrentUser() user: AuthUser,
    @Param('itemId') itemId: string,
    @Param('z') z: string,
    @Param('gx') gx: string,
    @Param('gy') gy: string,
    @Res() res: Response,
  ) {
    const item = await this.assertReadableImagery(user, itemId);
    const parsed = this.parseKey(z, gx, gy);
    const key = (await this.findEmbedding(item, item.id, parsed)) ?? samEmbedKeys(item.orgId, item.id, parsed)[0];
    let obj: Awaited<ReturnType<StorageService['streamObject']>>;
    try {
      obj = await this.storage.streamObject(key, orgOwner(item.orgId));
    } catch (err) {
      // Only a missing object means "not ready yet". A storage outage
      // reported as 404 made the client keep polling.
      const name = (err as { name?: string; Code?: string } | null)?.name;
      const code = (err as { Code?: string } | null)?.Code;
      if (name === 'NoSuchKey' || code === 'NoSuchKey' || name === 'NotFound') {
        throw new NotFoundException(
          'The embedding for this view is not ready yet.',
        );
      }
      throw err;
    }
    // Served: the per-item cap removes the least recently used first.
    void this.storage.noteRead(key);
    res.status(200);
    res.setHeader('Content-Type', 'application/octet-stream');
    if (obj.contentLength !== undefined) {
      res.setHeader('Content-Length', String(obj.contentLength));
    }
    // Content-addressed by key and immutable once computed.
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    // pipeline, not pipe: a storage error mid-stream would otherwise be
    // an uncaught exception and leave the response hanging.
    pipeline(obj.body, res, (err) => {
      if (err) res.destroy(err);
    });
  }
}

/** Queued plus running embedding jobs one user may have at once. */
export const SAM_EMBED_MAX_IN_FLIGHT_PER_USER = 4;

/**
 * Whether supertile (z, gx, gy), which covers 4x4 web-mercator tiles at
 * zoom z, overlaps the item's lon/lat bbox. An item with no usable bbox
 * is not refused: the check only exists to drop obvious junk.
 */
export function supertileTouchesBbox(
  z: number,
  gx: number,
  gy: number,
  bbox: unknown,
): boolean {
  if (!Array.isArray(bbox) || bbox.length !== 4) return true;
  const [minX, minY, maxX, maxY] = bbox.map(Number) as [number, number, number, number];
  if (![minX, minY, maxX, maxY].every(Number.isFinite)) return true;
  const n = 2 ** z;
  const lon = (x: number) => (x / n) * 360 - 180;
  const lat = (y: number) =>
    (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;
  const west = lon(gx * 4);
  const east = lon(gx * 4 + 4);
  const north = lat(gy * 4);
  const south = lat(gy * 4 + 4);
  return west <= maxX && east >= minX && south <= maxY && north >= minY;
}
