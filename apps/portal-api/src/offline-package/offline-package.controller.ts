// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Body,
  Delete,
  Patch,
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
  basemapImageryCeiling,
  basemapOfflineVerdict,
  portalTileLayerId,
  OFFLINE_PACKAGE_DEFAULT_MAX_ZOOM,
  OFFLINE_PACKAGE_MAX_TILES,
  OFFLINE_RASTER_MAX_TILES,
  OFFLINE_RASTER_MAX_ZOOM,
  rasterTileBytesFor,
  OFFLINE_VECTOR_TILE_BYTES,
  validateOfflineArea,
} from '@gratis-gis/shared-types';
import { countTiles } from './raster-package.js';
import {
  PERSONAL_ACTIVE_BUILDS,
  PERSONAL_AREAS_PER_USER,
  isPersonalAreaId,
  personalAreaId,
  snapBbox,
  clampZoom,
  OFFLINE_STANDARD_IMAGERY_ZOOM,
} from './personal-area.js';

import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { ItemsService } from '../items/items.service.js';
import { SharingService } from '../items/sharing.service.js';
import { orgOwner } from '../storage/object-keys.js';
import { StorageService } from '../storage/storage.service.js';
import { OfflinePackageService } from './offline-package.service.js';
import { readAreas } from './offline-package.worker.js';
import { basemapCoverage, resolveBasemapSource } from './basemap-source.js';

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
    const owned = readAreas(item.data);
    // Areas this person chose on their own device, listed only to them.
    const personal = (await this.packages.requestsFor(itemId, user.id, item.orgId)).map((r) => ({
      id: r.areaId,
      name: r.name,
      bbox: r.bbox.slice(0, 4) as [number, number, number, number],
      minZoom: r.minZoom,
      maxZoom: r.maxZoom,
      basemapIds: r.basemapIds,
      personal: true as const,
    }));
    const areas = [...owned, ...personal];
    const allRows = await this.packages.listForItem(itemId, item.orgId);
    // The streets package drives `current` / `pending` / `lastFailure`
    // exactly as before; imagery packages are reported in `extras`.
    const rows = allRows.filter((r) => !r.basemapId);
    const extraIds = [...new Set(areas.flatMap((a) => a.basemapIds ?? []))];
    const names = new Map(
      (extraIds.length ? await this.packages.orgBasemaps(item.orgId, extraIds, this.sharing.visibleWhere(user)) : []).map(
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
    const extraIds = await this.checkBasemaps(user, item, wanted, asked !== null);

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
    @Body() body: { bbox?: unknown; minZoom?: unknown; maxZoom?: unknown; imageryMaxZoom?: unknown },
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
      /** True when the source has no tiles as deep as asked, so more detail gives no sharper imagery. */
      detailCapped?: boolean;
    }>;
    /** Where the streets file has tiles, or null when it covers everywhere or is not known. */
    coverage: [number, number, number, number] | null;
  }> {
    const item = await this.items.get(user, itemId);
    if (!item) throw new NotFoundException('Item not found');
    // Owners and managers always; readers when the owner lets collectors choose their own area.
    const manager = this.sharing.canConfigure(user, item, item.shares ?? []);
    if (!manager && !(this.collectorAreasAllowed(item) && (await this.sharing.canRead(user, item, item.shares ?? [])))) {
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
    const imageryZoom = this.imageryZoomOf(body.imageryMaxZoom, area.maxZoom, area.minZoom);
    const options: Array<{
      basemapId: string | null;
      name: string;
      kind: 'vector' | 'raster';
      allowed: boolean;
      reason: string | null;
      tileCount: number;
      estimatedBytes: number;
      overLimit: boolean;
      detailCapped?: boolean;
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
    for (const bm of await this.packages.orgBasemaps(item.orgId, undefined, this.sharing.visibleWhere(user))) {
      const verdict = basemapOfflineVerdict(bm.data as BasemapData, process.env.PORTAL_BASE_URL);
      // Ask each source only for levels it has, so the size is what will really be built.
      const ceiling = basemapImageryCeiling(bm.data as BasemapData, process.env.PORTAL_BASE_URL);
      const builtZoom = clampZoom(imageryZoom, ceiling, area.minZoom);
      const imageryTiles = countTiles(area.bbox, area.minZoom, builtZoom);
      options.push({
        basemapId: bm.id,
        name: bm.title,
        kind: 'raster',
        allowed: verdict.allowed,
        reason: verdict.allowed ? null : verdict.reason,
        tileCount: imageryTiles,
        estimatedBytes: imageryTiles * rasterTileBytesFor((bm.data as BasemapData).tileUrl),
        overLimit: imageryTiles > OFFLINE_RASTER_MAX_TILES,
        // Only when Close up builds no deeper than Standard would, so a source capped at 17 is not flagged.
        detailCapped:
          builtZoom < imageryZoom &&
          builtZoom <= clampZoom(OFFLINE_STANDARD_IMAGERY_ZOOM, ceiling, area.minZoom),
      });
    }
    return { options, coverage: await basemapCoverage() };
  }

  /**
   * The highest detail for imagery: what the person asked for, else the
   * street map's level. Imagery may go deeper than streets, up to the
   * imagery ceiling.
   */
  private imageryZoomOf(raw: unknown, streetsZoom: number, minZoom: number): number {
    if (raw === undefined || raw === null) return streetsZoom;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < minZoom || raw > OFFLINE_RASTER_MAX_ZOOM) {
      throw new BadRequestException(
        `The highest imagery detail must be a whole number from ${minZoom} to ${OFFLINE_RASTER_MAX_ZOOM}.`,
      );
    }
    return raw;
  }

  /**
   * The basemaps from [wanted] that may be built for this item now. With
   * [strict] a refused one is an error naming it; otherwise it is skipped,
   * so a saved basemap that is no longer allowed does not fail a rebuild.
   */
  private async checkBasemaps(
    user: AuthUser,
    item: { orgId: string },
    wanted: string[],
    strict: boolean,
  ): Promise<string[]> {
    const out: string[] = [];
    if (wanted.length === 0) return out;
    const found = await this.packages.orgBasemaps(item.orgId, wanted, this.sharing.visibleWhere(user));
    for (const id of wanted) {
      const fail = (msg: string): void => {
        if (strict) throw new BadRequestException(msg);
      };
      const bm = found.find((b) => b.id === id);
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
      out.push(id);
    }
    return out;
  }

  /** Whether collectors may choose their own area. On unless the owner turned it off. */
  private collectorAreasAllowed(item: { data?: unknown }): boolean {
    return (item.data as { allowCollectorOfflineAreas?: unknown } | null)?.allowCollectorOfflineAreas !== false;
  }

  /**
   * Choose an area on the phone: validate it, remember it for this
   * person, and queue the streets map plus the imagery they ticked. A
   * box that snaps to one already built is reused, not rebuilt, unless
   * `refresh` is set.
   */
  @Post(':itemId/offline-requests')
  async request(
    @CurrentUser() user: AuthUser,
    @Param('itemId') itemId: string,
    @Body() body: { name?: unknown; bbox?: unknown; maxZoom?: unknown; imageryMaxZoom?: unknown; basemapIds?: unknown; refresh?: unknown },
  ): Promise<{ area: OfflineAreaWithPackage }> {
    const item = await this.items.get(user, itemId);
    if (!item) throw new NotFoundException('Item not found');
    if (!(await this.sharing.canRead(user, item, item.shares ?? []))) {
      throw new ForbiddenException('You cannot read this item');
    }
    if (!this.collectorAreasAllowed(item)) {
      throw new ForbiddenException('The owner has not allowed choosing your own area for this collection.');
    }
    const rawBox = body.bbox;
    if (!Array.isArray(rawBox) || rawBox.length !== 4 || !rawBox.every((v) => typeof v === 'number')) {
      throw new BadRequestException('The area extent is not a valid set of coordinates.');
    }
    const bbox = snapBbox(rawBox as [number, number, number, number]);
    const maxZoom = typeof body.maxZoom === 'number' ? body.maxZoom : OFFLINE_PACKAGE_DEFAULT_MAX_ZOOM;
    const basemapIds = [
      ...new Set(
        Array.isArray(body.basemapIds)
          ? body.basemapIds.filter((b): b is string => typeof b === 'string')
          : [],
      ),
    ];
    const imageryZoom = this.imageryZoomOf(body.imageryMaxZoom, maxZoom, 0);
    const areaId = personalAreaId(bbox, maxZoom, typeof body.imageryMaxZoom === 'number' ? imageryZoom : undefined);
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 120) : 'My area';
    const area = { id: areaId, name, bbox, minZoom: 0, maxZoom, basemapIds, personal: true as const };
    const problem = validateOfflineArea(area);
    if (problem) throw new BadRequestException(problem);
    if (countTiles(bbox, 0, maxZoom) > OFFLINE_PACKAGE_MAX_TILES) {
      throw new BadRequestException('That area is too large at this detail. Zoom the box in or choose Standard detail.');
    }
    const allowed = await this.checkBasemaps(user, item, basemapIds, true);
    const orgBasemaps = new Map((await this.packages.orgBasemaps(item.orgId, undefined, this.sharing.visibleWhere(user))).map((b) => [b.id, b.data as BasemapData]));
    const zoomFor = (id: string): number =>
      clampZoom(imageryZoom, basemapImageryCeiling(orgBasemaps.get(id), process.env.PORTAL_BASE_URL), 0);
    if (allowed.some((id) => countTiles(bbox, 0, zoomFor(id)) > OFFLINE_RASTER_MAX_TILES)) {
      throw new BadRequestException('That area is too large for imagery. Zoom the box in or drop the imagery.');
    }

    const mine = await this.packages.requestsFor(itemId, user.id, item.orgId);
    if (!mine.some((r) => r.areaId === areaId) && mine.length >= PERSONAL_AREAS_PER_USER) {
      throw new BadRequestException(`You can keep ${PERSONAL_AREAS_PER_USER} areas on this collection. Delete one first.`);
    }
    if ((await this.packages.activePersonalBuilds(itemId, user.id)) >= PERSONAL_ACTIVE_BUILDS) {
      throw new BadRequestException('Two of your maps are still being prepared. Try again when one finishes.');
    }

    await this.packages.saveRequest({
      orgId: item.orgId,
      itemId,
      userId: user.id,
      areaId,
      name,
      bbox,
      minZoom: 0,
      maxZoom,
      basemapIds: allowed,
    });
    const refresh = body.refresh === true;
    const sourceUrl = await resolveBasemapSource();
    for (const basemapId of [null, ...allowed]) {
      if (!refresh && (await this.packages.readyFor(itemId, areaId, basemapId))) continue;
      await this.packages.enqueue({
        orgId: item.orgId,
        itemId,
        // Imagery has its own highest detail level; the street map stops at 15.
        area: { ...area, basemapIds: allowed, ...(basemapId ? { maxZoom: zoomFor(basemapId) } : {}) },
        createdBy: user.id,
        sourceUrl,
        ...(basemapId ? { basemapId } : {}),
      });
    }
    const listed = await this.list(user, itemId);
    const created = listed.areas.find((a) => a.area.id === areaId);
    if (!created) throw new NotFoundException('Offline area not found');
    return { area: created };
  }

  /** Rename one of the person's own areas. Only the name changes; the built files stay. */
  @Patch(':itemId/offline-requests/:areaId')
  async rename(
    @CurrentUser() user: AuthUser,
    @Param('itemId') itemId: string,
    @Param('areaId') areaId: string,
    @Body() body: { name?: unknown },
  ): Promise<{ ok: true; name: string }> {
    const item = await this.items.get(user, itemId);
    if (!item) throw new NotFoundException('Item not found');
    if (!isPersonalAreaId(areaId)) throw new NotFoundException('Offline area not found');
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 120) : '';
    if (!name) throw new BadRequestException('Give the area a name.');
    const done = await this.packages.renameRequest(itemId, user.id, areaId, item.orgId, name);
    if (!done) throw new NotFoundException('Offline area not found');
    return { ok: true, name };
  }

  /** Forget one of the person's own areas, and the files nobody else uses. */
  @Delete(':itemId/offline-requests/:areaId')
  async forget(
    @CurrentUser() user: AuthUser,
    @Param('itemId') itemId: string,
    @Param('areaId') areaId: string,
  ): Promise<{ ok: true }> {
    const item = await this.items.get(user, itemId);
    if (!item) throw new NotFoundException('Item not found');
    if (!isPersonalAreaId(areaId)) throw new NotFoundException('Offline area not found');
    const keys = await this.packages.deleteRequest(itemId, user.id, areaId, item.orgId);
    for (const { key, orgId } of keys) {
      await this.storage.deleteObject(key, orgOwner(orgId)).catch(() => {});
    }
    return { ok: true };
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
    const [bm] = await this.packages.orgBasemaps(orgId, [basemapId], this.sharing.visibleWhere(user));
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
    // A person's own area is theirs alone: the file is served only to
    // someone who chose that area.
    if (isPersonalAreaId(row.areaId)) {
      const mineReq = await this.packages.findRequest(itemId, user.id, row.areaId, item.orgId);
      if (!mineReq) throw new NotFoundException('Package not found');
      await this.packages.touchRequest(mineReq.id);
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
