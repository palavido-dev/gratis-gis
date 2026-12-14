// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Body,
  Get,
  Headers,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import type {
  BasemapData,
  OfflineAreaWithPackage,
  OfflinePackageSummary,
} from '@gratis-gis/shared-types';
import {
  basemapOfflineVerdict,
  portalTileLayerId,
  OFFLINE_PACKAGE_MAX_TILES,
  OFFLINE_RASTER_MAX_TILES,
  OFFLINE_RASTER_TILE_BYTES,
  OFFLINE_VECTOR_TILE_BYTES,
  validateOfflineArea,
} from '@gratis-gis/shared-types';
import { countTiles } from './raster-package.js';

import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { ItemsService } from '../items/items.service.js';
import { SharingService } from '../items/sharing.service.js';
import { orgOwner } from '../storage/object-keys.js';
import { StorageService } from '../storage/storage.service.js';
import { OfflinePackageService } from './offline-package.service.js';
import { readAreas } from './offline-package.worker.js';
import { resolveBasemapSource } from './basemap-source.js';

/**
 * Offline basemap packages for a data_collection (#70).
 *
 * Read endpoints require `canRead` on the deployment, because a
 * collector who can open a deployment is exactly who needs to take
 * it offline. Queueing a build requires `canEdit`: it costs server
 * time and upstream bandwidth, so it belongs to the author.
 *
 * The archive is served from here rather than from the generic
 * private-storage route because the item that owns a package is
 * found through the offline_package table, not through a key stored
 * on the item. Bending the generic route to know about that would
 * have widened a path whose whole job is to be narrow.
 */
@Controller('items')
export class OfflinePackageController {
  constructor(
    private readonly items: ItemsService,
    private readonly sharing: SharingService,
    private readonly storage: StorageService,
    private readonly packages: OfflinePackageService,
  ) {}

  /** Areas on this deployment, each with its current build. */
  @Get(':itemId/offline-areas')
  async list(
    @CurrentUser() user: AuthUser,
    @Param('itemId') itemId: string,
  ): Promise<{ areas: OfflineAreaWithPackage[]; maxTiles: number }> {
    const item = await this.items.get(user, itemId);
    if (!item) throw new NotFoundException('Item not found');
    if (!(await this.sharing.canRead(user, item, item.shares ?? []))) {
      throw new ForbiddenException('You cannot read this item');
    }
    const areas = readAreas(item.data);
    const allRows = await this.packages.listForItem(itemId, item.orgId);
    // The streets package drives `current` / `pending` / `lastFailure`
    // exactly as before; imagery packages are reported in `extras`.
    const rows = allRows.filter((r) => !r.basemapId);
    const extraIds = [...new Set(areas.flatMap((a) => a.basemapIds ?? []))];
    const names = new Map(
      (extraIds.length ? await this.packages.orgBasemaps(item.orgId, extraIds) : []).map(
        (b) => [b.id, b.title] as const,
      ),
    );
    // Imagery built from a tile layer the person cannot read is not listed.
    const readable = new Map<string, boolean>();
    for (const bid of extraIds) {
      readable.set(bid, await this.canReadImagerySource(user, item.orgId, bid));
    }
    const extrasFor = (areaId: string, ids: string[]): OfflinePackageSummary[] =>
      ids.flatMap((bid) => {
        if (!readable.get(bid)) return [];
        const mine = allRows.filter((r) => r.areaId === areaId && r.basemapId === bid);
        const row =
          mine.find((r) => r.status === 'ready') ??
          mine.find((r) => r.status === 'queued' || r.status === 'building') ??
          mine.find((r) => r.status === 'failed');
        return row ? [this.packages.toWire(row, names.get(bid) ?? null)] : [];
      });

    const forArea = (areaId: string): OfflineAreaWithPackage['current'] => {
      const row = rows.find((r) => r.areaId === areaId && r.status === 'ready');
      return row ? this.packages.toWire(row) : null;
    };

    return {
      areas: areas.map((area) => {
        const pendingRow = rows.find(
          (r) =>
            r.areaId === area.id &&
            (r.status === 'queued' || r.status === 'building'),
        );
        const failedRow = rows.find(
          (r) => r.areaId === area.id && r.status === 'failed',
        );
        const current = forArea(area.id);
        return {
          area,
          extras: extrasFor(area.id, area.basemapIds ?? []),
          current,
          pending: pendingRow ? this.packages.toWire(pendingRow) : null,
          // A stale failure sitting next to a working package is
          // noise: the author already dealt with it by rebuilding.
          // Only surface a failure that is the latest word.
          lastFailure:
            failedRow &&
            !pendingRow &&
            (!current ||
              failedRow.createdAt >
                new Date(current.finishedAt ?? current.createdAt))
              ? this.packages.toWire(failedRow)
              : null,
        };
      }),
      maxTiles: OFFLINE_PACKAGE_MAX_TILES,
    };
  }

  /**
   * Queue a build for one area.
   *
   * Idempotent: a second call while a build is in flight returns the
   * build already running rather than starting another. That is
   * enforced by a partial unique index, not by a check here, so a
   * double click and the automatic-refresh sweep cannot race.
   */
  @Post(':itemId/offline-areas/:areaId/build')
  async build(
    @CurrentUser() user: AuthUser,
    @Param('itemId') itemId: string,
    @Param('areaId') areaId: string,
    @Body() body?: { onlyBasemapIds?: unknown },
  ): Promise<{ package: OfflinePackageSummary; alreadyQueued: boolean }> {
    const item = await this.items.get(user, itemId);
    if (!item) throw new NotFoundException('Item not found');
    if (!this.sharing.canConfigure(user, item, item.shares ?? [])) {
      throw new ForbiddenException('Only the owner, an org admin or a manager can set up offline areas');
    }
    const area = readAreas(item.data).find((a) => a.id === areaId);
    if (!area) throw new NotFoundException('Offline area not found');
    // Re-validated server-side. The authoring UI checks the same
    // rules, but an area can also arrive through a direct PATCH of
    // the item, which never passes through that UI.
    const problem = validateOfflineArea(area);
    if (problem) throw new BadRequestException(problem);

    // Only the basemaps this call will build are checked, and before
    // anything is queued, so a refused one does not leave the streets
    // build half started. A full rebuild skips a saved basemap that is
    // no longer allowed (a provider added to the blocked list since it
    // was saved) instead of failing the whole area; asking for that
    // basemap by name is an error.
    const saved = [...new Set(area.basemapIds ?? [])];
    const asked = Array.isArray(body?.onlyBasemapIds)
      ? (body?.onlyBasemapIds as unknown[])
      : null;
    const wanted = asked ? saved.filter((id) => asked.includes(id)) : saved;
    if (asked && wanted.length === 0) {
      throw new BadRequestException('Choose a basemap saved on this area.');
    }
    const extraIds: string[] = [];
    if (wanted.length > 0) {
      const found = await this.packages.orgBasemaps(item.orgId, wanted);
      for (const id of wanted) {
        const bm = found.find((b) => b.id === id);
        const fail = (msg: string): void => {
          if (asked) throw new BadRequestException(msg);
        };
        if (!bm) {
          fail('A basemap chosen for this area no longer exists.');
          continue;
        }
        const verdict = basemapOfflineVerdict(bm.data as BasemapData, process.env.PORTAL_BASE_URL);
        if (!verdict.allowed) {
          fail(`${bm.title}: ${verdict.reason}`);
          continue;
        }
        // A tile layer the portal hosts is read with the build's own
        // access, so the person queueing it must be allowed to read it.
        const layerId = portalTileLayerId(
          (bm.data as BasemapData).tileUrl ?? '',
          process.env.PORTAL_BASE_URL,
        );
        if (layerId) {
          const layer = await this.items.get(user, layerId).catch(() => null);
          if (!layer || layer.orgId !== item.orgId) {
            fail(`${bm.title}: you cannot read the tile layer behind this basemap.`);
            continue;
          }
        }
        extraIds.push(id);
      }
    }

    const sourceUrl = await resolveBasemapSource();
    // After the owner adds a basemap to an area that is already built,
    // only the new imagery is built; the streets stay as they are.
    const only = asked ? extraIds : null;
    const enqueueExtra = (basemapId: string) =>
      this.packages.enqueue({
        orgId: item.orgId,
        itemId,
        area,
        createdBy: user.id,
        sourceUrl,
        basemapId,
      });
    if (only) {
      let first: Awaited<ReturnType<typeof enqueueExtra>> | null = null;
      for (const id of only) {
        const r = await enqueueExtra(id);
        first = first ?? r;
      }
      return {
        package: this.packages.toWire(first!.package),
        alreadyQueued: first!.alreadyQueued,
      };
    }
    const result = await this.packages.enqueue({
      orgId: item.orgId,
      itemId,
      area,
      createdBy: user.id,
      sourceUrl,
    });
    for (const basemapId of extraIds) await enqueueExtra(basemapId);
    return {
      package: this.packages.toWire(result.package),
      alreadyQueued: result.alreadyQueued,
    };
  }

  /**
   * What an area would cost, per basemap, before anything is built.
   * The owner's checklist shows this: the default streets map plus each
   * of the org's basemaps with whether it may be saved offline and a
   * size estimate. Estimates are tile counts times a typical tile size,
   * so they are a guide, not a promise.
   */
  @Post(':itemId/offline-estimate')
  async estimate(
    @CurrentUser() user: AuthUser,
    @Param('itemId') itemId: string,
    @Body() body: { bbox?: unknown; minZoom?: unknown; maxZoom?: unknown },
  ): Promise<{
    options: Array<{
      basemapId: string | null;
      name: string;
      kind: 'vector' | 'raster';
      allowed: boolean;
      reason: string | null;
      tileCount: number;
      estimatedBytes: number;
      overLimit: boolean;
    }>;
  }> {
    const item = await this.items.get(user, itemId);
    if (!item) throw new NotFoundException('Item not found');
    if (!this.sharing.canConfigure(user, item, item.shares ?? [])) {
      throw new ForbiddenException('Only the owner, an org admin or a manager can set up offline areas');
    }
    const area = {
      id: 'estimate',
      name: 'estimate',
      bbox: body.bbox as [number, number, number, number],
      minZoom: Number(body.minZoom ?? 0),
      maxZoom: Number(body.maxZoom),
    };
    const problem = validateOfflineArea(area);
    if (problem) throw new BadRequestException(problem);
    const tiles = countTiles(area.bbox, area.minZoom, area.maxZoom);
    const options: Array<{
      basemapId: string | null;
      name: string;
      kind: 'vector' | 'raster';
      allowed: boolean;
      reason: string | null;
      tileCount: number;
      estimatedBytes: number;
      overLimit: boolean;
    }> = [
      {
        basemapId: null,
        name: 'Streets',
        kind: 'vector',
        allowed: true,
        reason: null,
        tileCount: tiles,
        estimatedBytes: tiles * OFFLINE_VECTOR_TILE_BYTES,
        overLimit: tiles > OFFLINE_PACKAGE_MAX_TILES,
      },
    ];
    for (const bm of await this.packages.orgBasemaps(item.orgId)) {
      const verdict = basemapOfflineVerdict(bm.data as BasemapData, process.env.PORTAL_BASE_URL);
      options.push({
        basemapId: bm.id,
        name: bm.title,
        kind: 'raster',
        allowed: verdict.allowed,
        reason: verdict.allowed ? null : verdict.reason,
        tileCount: tiles,
        estimatedBytes: tiles * OFFLINE_RASTER_TILE_BYTES,
        overLimit: tiles > OFFLINE_RASTER_MAX_TILES,
      });
    }
    return { options };
  }

  /**
   * May this person read what an imagery package was built from? A
   * basemap that points at a tile layer the portal hosts needs read
   * access to that layer; one that points at a public provider (USGS)
   * has nothing in the portal to protect.
   */
  private async canReadImagerySource(
    user: AuthUser,
    orgId: string,
    basemapId: string,
  ): Promise<boolean> {
    const [bm] = await this.packages.orgBasemaps(orgId, [basemapId]);
    if (!bm) return false;
    const layerId = portalTileLayerId(
      (bm.data as BasemapData | null)?.tileUrl ?? '',
      process.env.PORTAL_BASE_URL,
    );
    if (!layerId) return true;
    const layer = await this.items.get(user, layerId).catch(() => null);
    return !!layer && layer.orgId === orgId;
  }

  /**
   * Stream the built archive.
   *
   * Range reads are the point: PMTiles is read by byte range, so a
   * client that only needs part of the archive asks for part of it.
   * The response mirrors the upstream status so a 206 stays a 206.
   */
  @Get(':itemId/offline-packages/:packageId/file')
  async serve(
    @CurrentUser() user: AuthUser,
    @Param('itemId') itemId: string,
    @Param('packageId') packageId: string,
    @Headers('range') rangeHeader: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    // The item first: a caller who cannot see it gets the item's
    // not-found before anything about its packages, so the answer
    // does not say whether a package exists or how far it got.
    const item = await this.items.get(user, itemId);
    if (!item) throw new NotFoundException('Item not found');
    if (!(await this.sharing.canRead(user, item, item.shares ?? []))) {
      throw new ForbiddenException('You cannot read this item');
    }
    const row = await this.packages.byId(packageId);
    // Checking the package belongs to the item in the path stops the
    // id alone from being a read primitive over every package in the
    // instance: without it, any item the caller can read would
    // authorize any package anywhere.
    if (!row || row.itemId !== itemId) {
      throw new NotFoundException('Package not found');
    }
    if (!row.storageKey || row.status === 'failed') {
      throw new NotFoundException('This package has not been built yet');
    }
    // An imagery package carries a tile layer's pixels, so reading it
    // needs the same access as reading that layer.
    if (row.basemapId && !(await this.canReadImagerySource(user, item.orgId, row.basemapId))) {
      throw new ForbiddenException('You cannot read the imagery this package was built from');
    }

    const upstream = await this.storage.streamObject(
      row.storageKey,
      orgOwner(item.orgId),
      rangeHeader,
    );
    res.status(upstream.statusCode);
    if (upstream.contentRange) {
      res.setHeader('Content-Range', upstream.contentRange);
    }
    if (upstream.contentLength !== undefined) {
      res.setHeader('Content-Length', String(upstream.contentLength));
    }
    if (upstream.etag) res.setHeader('ETag', upstream.etag);
    res.setHeader('Content-Type', 'application/vnd.pmtiles');
    // Never inline: the bytes are an opaque archive, and letting the
    // browser decide how to treat a stored file served from this
    // origin is how a storage route becomes an XSS route.
    res.setHeader('Content-Disposition', 'attachment');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Accept-Ranges', upstream.acceptRanges ?? 'bytes');
    // A package is immutable once built: a rebuild writes a new row
    // with a new id, so this URL's bytes never change. `private`
    // because the ACL is per-caller and a shared cache must not
    // hand the archive to someone who cannot read the deployment.
    res.setHeader('Cache-Control', 'private, max-age=86400, immutable');

    try {
      upstream.body.pipe(res);
      await new Promise<void>((resolve, reject) => {
        upstream.body.on('end', resolve);
        upstream.body.on('error', reject);
        res.on('close', () => {
          // A collector who cancels a download leaves an in-flight
          // read; destroy it so the socket returns to the pool
          // rather than draining a whole archive nobody wants.
          upstream.body.destroy();
          resolve();
        });
      });
    } catch (err) {
      if (!req.destroyed) {
        // eslint-disable-next-line no-console
        console.error('offline package stream error', err);
      }
      try {
        res.end();
      } catch {
        /* response may already be closed */
      }
    }
  }
}
