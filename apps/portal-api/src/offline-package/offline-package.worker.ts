// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawn } from 'node:child_process';
import { mkdtemp, rm, stat, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import type { OfflinePackage } from '@prisma/client';
import type {
  BasemapData,
  DataCollectionData,
  OfflineArea,
} from '@gratis-gis/shared-types';
import {
  basemapOfflineVerdict,
  portalTileLayerId,
  OFFLINE_PACKAGE_MAX_TILES,
  OFFLINE_RASTER_MAX_BYTES,
  OFFLINE_RASTER_MAX_TILES,
  OFFLINE_RASTER_TILE_BYTES,
  validateOfflineArea,
} from '@gratis-gis/shared-types';
import { PMTiles } from 'pmtiles';
import { safeFetch } from '../common/net-guards.js';
import { isKeyOfKind, orgOwner } from '../storage/object-keys.js';
import { cappedPmtilesDecompress, StorageRangeSource } from '../tile-layer/tile-layer.service.js';
import { xyzTreeToMbtiles } from '../tile-layer/xyz-to-mbtiles.js';
import { countTiles, fetchRasterTiles } from './raster-package.js';
import { pickReusablePackage, tilesAge } from './package-reuse.js';

import { PrismaService } from '../prisma/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import { StorageQuotaService } from '../storage/storage-quota.service.js';

/** Rough size of one basemap tile in a package, for the storage check before a build. */
const ESTIMATED_TILE_BYTES = 20 * 1024;
import { OfflinePackageService } from './offline-package.service.js';
import { PERSONAL_AREA_KEEP_DAYS } from './personal-area.js';
import { isReachable, resolveBasemapSource } from './basemap-source.js';
import { runAsOrg, runAsSystem } from '../common/tenant-context.js';

/**
 * Builds offline basemap packages (#70).
 *
 * One build is two `pmtiles extract` calls against a remote archive:
 *
 *   1. `--dry-run`, which resolves the tile list over a handful of
 *      range reads and reports the count without downloading any of
 *      it. This is the size guard, and it is why an author who draws
 *      half a continent is told so in seconds.
 *   2. The real extract, which writes a self-contained archive.
 *
 * Then the archive goes to object storage and the row flips to
 * `ready`, demoting whatever package the area was serving before.
 *
 * Reading the upstream archive over HTTP rather than holding a local
 * copy is the whole trick: PMTiles is designed for range reads, so a
 * 4,000 km2 cutout of a 137 GB planet costs about 50 requests and
 * 9 MB of transfer.
 */

/** Poll interval. Builds are seconds-to-minutes, so this is fine. */
const POLL_INTERVAL_MS = 5_000;

/**
 * Parallel imagery requests per build. Eight is gentle on a public tile
 * service (a browser opens about as many) and keeps a small server
 * light. An operator can lower or raise it, within 1 to 16.
 */
function imageryConcurrency(): number {
  const n = Number(process.env.OFFLINE_IMAGERY_CONCURRENCY);
  return Number.isFinite(n) && n >= 1 ? Math.min(16, Math.floor(n)) : 8;
}

/**
 * Loop iterations between maintenance sweeps, about a minute at the
 * poll above. Covers both the stale-build recovery and the
 * automatic-refresh check.
 */
const SWEEP_EVERY_TICKS = 12;

/** Object kind of an uploaded tile layer's files (same as the tile-layer service). */
const TILE_LAYER_KIND = 'item-tile-layer';

/** PMTiles tile types that are images, as the content type the packer expects. */
const PMTILES_IMAGE_TYPES: Record<number, string> = {
  2: 'image/png',
  3: 'image/jpeg',
  4: 'image/webp',
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** Imagery is rebuilt no more often than this, whatever the area's streets schedule. */
const OFFLINE_IMAGERY_MIN_REFRESH_DAYS = 90;

/** Hard ceiling on the real extract, independent of tile count. */
const EXTRACT_TIMEOUT_MS = 20 * 60 * 1000;

/** The dry run only reads directories, so it should be quick. */
const DRY_RUN_TIMEOUT_MS = 3 * 60 * 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

@Injectable()
export class OfflinePackageWorker implements OnModuleInit {
  private readonly log = new Logger(OfflinePackageWorker.name);
  private ticksSinceSweep = 0;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly packages: OfflinePackageService,
    @Optional() private readonly quota?: StorageQuotaService,
  ) {}

  async onModuleInit() {
    await runAsSystem('job-recover', () => this.packages.recoverStale()).catch(
      (err) => {
        this.log.warn(`Stale-build recovery on boot failed: ${msg(err)}`);
      },
    );
    this.running = true;
    // Detached: the loop lives as long as the process.
    void this.loop();
    this.log.log('Offline package worker started (5s poll interval).');
  }

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        this.ticksSinceSweep += 1;
        if (this.ticksSinceSweep >= SWEEP_EVERY_TICKS) {
          this.ticksSinceSweep = 0;
          await runAsSystem('job-recover', () =>
            this.packages.recoverStale(),
          ).catch((err) => {
            this.log.warn(`Periodic stale-build recovery failed: ${msg(err)}`);
          });
          await runAsSystem('cron:offline-package-refresh', () =>
            this.queueDueRefreshes(),
          ).catch((err) => {
            this.log.warn(`Automatic refresh sweep failed: ${msg(err)}`);
          });
          // Areas people chose on their own device and have not opened for a
          // month go, with the files nobody else uses.
          await runAsSystem('cron:offline-package-refresh', async () => {
            const keys = await this.packages.pruneUnusedRequests(PERSONAL_AREA_KEEP_DAYS);
            for (const { key, orgId } of keys) {
              // Best effort: a missed delete is picked up by the orphan sweep.
              await this.storage.deleteObject(key, orgOwner(orgId)).catch(() => {});
            }
          }).catch((err) => {
            this.log.warn(`Personal area cleanup failed: ${msg(err)}`);
          });
        }
        const job = await runAsSystem('job-claim', () =>
          this.packages.claimNext(),
        );
        if (job) {
          await runAsOrg(job.orgId, () =>
            this.build(job),
          ).catch(async (err) => {
            // build() flips the row itself. Anything escaping here is
            // the markFailed call having thrown; keep the loop alive.
            this.log.error(
              `Unhandled error building package ${job.id}: ${msg(err)}`,
              err instanceof Error ? err.stack : undefined,
            );
          });
        } else {
          await sleep(POLL_INTERVAL_MS);
        }
      } catch (err) {
        this.log.warn(`Offline package poll errored, backing off: ${msg(err)}`);
        await sleep(15_000);
      }
    }
  }

  private async build(job: OfflinePackage): Promise<void> {
    if (job.basemapId) return this.buildRaster(job);
    const workDir = await mkdtemp(join(tmpdir(), 'offline-package-'));
    const outPath = join(workDir, 'basemap.pmtiles');
    try {
      const source = await this.sourceFor(job);
      const bbox = job.bbox.slice(0, 4).join(',');
      const commonArgs = [
        'extract',
        source,
        outPath,
        `--bbox=${bbox}`,
        `--minzoom=${job.minZoom}`,
        `--maxzoom=${job.maxZoom}`,
      ];

      // Size guard. The dry run reports the exact tile list without
      // fetching the tiles, so an oversized area costs a few seconds
      // rather than a filled disk. Checking here rather than only in
      // the authoring UI matters because the automatic refresh sweep
      // queues builds with nobody watching.
      const probe = await this.run(
        'pmtiles',
        [...commonArgs, '--dry-run'],
        DRY_RUN_TIMEOUT_MS,
      );
      const tileCount = parseRegionTiles(probe);
      if (tileCount === null) {
        throw new Error(
          `Could not read the tile count from the basemap tool. Output was:\n${probe.slice(-800)}`,
        );
      }
      await this.packages.beat(job.id, tileCount);
      if (tileCount > OFFLINE_PACKAGE_MAX_TILES) {
        throw new Error(
          `This area needs ${tileCount.toLocaleString()} tiles, over the limit of ` +
            `${OFFLINE_PACKAGE_MAX_TILES.toLocaleString()}. Lower the highest detail ` +
            `level or draw a smaller area.`,
        );
      }
      if (tileCount === 0) {
        throw new Error(
          'The basemap has no coverage for this area. Check the extent.',
        );
      }

      // Refuse before extracting when the org's storage has no room
      // for an estimate of the package (a typical tile is a few KB).
      await this.quota?.assertRoom(job.orgId, tileCount * ESTIMATED_TILE_BYTES);

      // The extract tool prints a percentage as it goes; pass it on so the
      // phone can show a bar. Best effort: no percentage means no bar, not a failure.
      const save = this.saveProgress(job.id);
      await this.run('pmtiles', commonArgs, EXTRACT_TIMEOUT_MS, (text) => {
        const pct = lastPercent(text);
        if (pct !== null) save(Math.floor((tileCount * pct) / 100));
      });
      await this.packages.beat(job.id);

      const { size } = await stat(outPath);
      const { key } = await this.storage.uploadLocalFile(
        'offline-package',
        { orgId: job.orgId },
        outPath,
        'application/vnd.pmtiles',
      );
      await this.packages.markReady(job.id, key, size, tileCount);
      this.log.log(
        `Built offline package ${job.id} for item ${job.itemId} area ${job.areaId}: ` +
          `${tileCount} tiles, ${(size / 1024 / 1024).toFixed(1)} MB.`,
      );
    } catch (err) {
      // Redacted at the single choke point every failure passes
      // through. The pmtiles CLI echoes the archive URL in its
      // errors, the URL is an operator-configured mirror that can
      // carry presigned-S3 credentials, and errorMessage is returned
      // to anyone who can READ the deployment, which is every org
      // member on an org-shared item. The URL's host is diagnostic
      // enough; the rest of it is nobody's business (2026-08-24
      // review, H1).
      await this.packages.markFailed(job.id, redactUrls(msg(err)));
      this.log.warn(
        `Offline package ${job.id} failed: ${redactUrls(msg(err))}`,
      );
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Open the PMTiles archive behind a portal-hosted tile layer. Only a
   * layer of the job's own org, and only one backed by PMTiles (a
   * pass-through upload or a finished pyramid).
   */
  private async openHostedArchive(layerId: string, orgId: string): Promise<PMTiles> {
    const layer = await this.prisma.item.findFirst({
      where: { id: layerId, type: 'tile_layer', orgId, deletedAt: null },
      select: { data: true },
    });
    const d = (layer?.data ?? null) as Record<string, unknown> | null;
    if (!d) throw new Error('The tile layer behind this basemap no longer exists.');
    const pick = (v: unknown): string | null => (isKeyOfKind(v, TILE_LAYER_KIND) ? v : null);
    const key = pick(d.pmtilesStorageKey) ?? (d.format === 'pmtiles' ? pick(d.storageKey) : null);
    if (!key) {
      throw new Error('This tile layer has no optimized tile file yet. Wait for it to finish processing, then build again.');
    }
    return new PMTiles(
      new StorageRangeSource(this.storage, key, orgOwner(orgId)),
      undefined,
      cappedPmtilesDecompress,
    );
  }

  /**
   * Build an imagery package from a basemap's XYZ tile template.
   * Same lifecycle as the streets build: count first, refuse before
   * fetching anything, then fetch, pack and publish.
   */
  private async buildRaster(job: OfflinePackage): Promise<void> {
    const workDir = await mkdtemp(join(tmpdir(), 'offline-raster-'));
    try {
      const item = await this.prisma.item.findFirst({
        where: { id: job.basemapId!, type: 'basemap', orgId: job.orgId, deletedAt: null },
        select: { id: true, title: true, data: true },
      });
      if (!item) throw new Error('The basemap for this package no longer exists.');
      const data = item.data as BasemapData | null;
      const baseUrl = process.env.PORTAL_BASE_URL?.trim().replace(/\/+$/, '') || undefined;
      const verdict = basemapOfflineVerdict(data, baseUrl);
      if (!verdict.allowed) throw new Error(verdict.reason);
      const template = data!.tileUrl!;
      // A layer the portal hosts is read straight from storage with the
      // build's own access, so a private upload (a licensed tile cache)
      // needs no sign-in. The owner's right to read it was checked when
      // the build was queued; here it must at least be this org's.
      const layerId = portalTileLayerId(template, baseUrl);
      let archive: PMTiles | null = null;
      if (layerId) archive = await this.openHostedArchive(layerId, job.orgId);
      else if (template.startsWith('/')) {
        throw new Error('This basemap points at a portal address that is not a tile layer, so it cannot be saved.');
      }

      // A hosted tile file only has levels up to its header's maximum; do not ask for deeper ones.
      const headerMax = archive ? (await archive.getHeader()).maxZoom : undefined;
      const headerMin = archive ? (await archive.getHeader()).minZoom : undefined;
      const fetchMinZoom = headerMin === undefined ? job.minZoom : Math.min(Math.max(job.minZoom, headerMin), job.maxZoom);
      const maxZoom = headerMax === undefined ? job.maxZoom : Math.max(job.minZoom, Math.min(job.maxZoom, headerMax));
      const tileCount = countTiles(job.bbox, job.minZoom, maxZoom);
      await this.packages.beat(job.id, tileCount);
      if (tileCount > OFFLINE_RASTER_MAX_TILES) {
        throw new Error(
          `This area needs ${tileCount.toLocaleString()} imagery tiles, over the limit of ` +
            `${OFFLINE_RASTER_MAX_TILES.toLocaleString()}. Lower the highest detail level or draw a smaller area.`,
        );
      }
      // Another collection of this org may already hold this ground at
      // this basemap, recent enough to stand in. Copy it: seconds
      // instead of fetching every tile again. Any trouble falls through
      // to a normal build.
      if (await this.copyReusable(job, tileCount, workDir)) return;
      await this.quota?.assertRoom(job.orgId, tileCount * OFFLINE_RASTER_TILE_BYTES);
      // Scratch space: the tile tree, the MBTiles and the PMTiles are on disk together.
      const free = await statfs(workDir).then((f) => f.bavail * f.bsize).catch(() => null);
      const need = tileCount * OFFLINE_RASTER_TILE_BYTES * 3;
      if (free !== null && free < need) {
        throw new Error('The server does not have enough free disk space to build this imagery right now. Try a smaller area or try again later.');
      }

      const treeDir = join(workDir, 'tiles');
      const fetched = await fetchRasterTiles({
        template,
        bbox: job.bbox,
        minZoom: fetchMinZoom,
        maxZoom,
        dir: treeDir,
        concurrency: imageryConcurrency(),
        pauseMs: 0,
        maxBytes: OFFLINE_RASTER_MAX_BYTES,
        beat: () => this.packages.beat(job.id),
        progress: this.saveProgress(job.id),
        fetchTile: async (url, t) => {
          if (archive) {
            const hit = await archive.getZxy(t.z, t.x, t.y);
            if (!hit) return { status: 404, contentType: null, body: Buffer.alloc(0) };
            const header = await archive.getHeader();
            const type = PMTILES_IMAGE_TYPES[header.tileType];
            if (!type) throw new Error('This tile layer holds vector tiles, not imagery.');
            return { status: 200, contentType: type, body: Buffer.from(hit.data) };
          }
          const res = await safeFetch(
            url,
            { headers: { 'User-Agent': 'GratisGIS-offline-package' }, signal: AbortSignal.timeout(15_000) },
            { maxBytes: 4 * 1024 * 1024 },
          );
          return {
            status: res.status,
            retryAfter: res.headers.get('retry-after'),
            contentType: res.headers.get('content-type'),
            body: Buffer.from(await res.arrayBuffer()),
          };
        },
      });
      this.log.log(
        `Imagery fetch for package ${job.id}: ${fetched.written} of ${fetched.requested} tiles written, ${fetched.notFound} not found, ${fetched.empty} empty, ${fetched.pruned} not asked for, deepest level ${fetched.deepestZoom}, ` +
          `${fetched.converted} converted to ${fetched.format}, ` +
          `${fetched.skipped} skipped in ${fetched.seconds}s ` +
          `(${fetched.retries} retries, ${fetched.throttled} slow-down answers, ${fetched.waitedSeconds}s waiting, ` +
          `${imageryConcurrency()} parallel).`,
      );
      await this.packages.beat(job.id);

      const mbtiles = join(workDir, 'imagery.mbtiles');
      const outPath = join(workDir, 'basemap.pmtiles');
      await xyzTreeToMbtiles(treeDir, mbtiles, item.title ?? 'Imagery');
      await this.run('pmtiles', ['convert', mbtiles, outPath], EXTRACT_TIMEOUT_MS);
      const { size } = await stat(outPath);
      const { key } = await this.storage.uploadLocalFile(
        'offline-package',
        { orgId: job.orgId },
        outPath,
        'application/vnd.pmtiles',
      );
      await this.packages.markReady(job.id, key, size, fetched.written, fetched.skipped);
      this.log.log(
        `Built imagery package ${job.id} for item ${job.itemId} area ${job.areaId}: ` +
          `${fetched.written} tiles, ${(size / 1024 / 1024).toFixed(1)} MB.`,
      );
    } catch (err) {
      await this.packages.markFailed(job.id, redactUrls(msg(err)));
      this.log.warn(`Imagery package ${job.id} failed: ${redactUrls(msg(err))}`);
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Copy a recent covering package of the same org and basemap to
   * this job's own object, so every row still owns its storage key.
   * Returns false when nothing fits or the copy fails.
   */
  private async copyReusable(job: OfflinePackage, tileCount: number, workDir: string): Promise<boolean> {
    try {
      const candidates = await this.packages.reuseCandidates(job.orgId, job.basemapId!);
      const replaces = await this.packages.currentTilesBuiltAt(job.itemId, job.areaId, job.basemapId!);
      const src = pickReusablePackage(
        candidates,
        { itemId: job.itemId, areaId: job.areaId, bbox: job.bbox, minZoom: job.minZoom, maxZoom: job.maxZoom, tileCount, replacesTilesBuiltAt: replaces },
        new Date(),
      );
      if (!src || !src.storageKey || !src.sizeBytes) return false;
      await this.quota?.assertRoom(job.orgId, src.sizeBytes);
      const copyPath = join(workDir, 'reused.pmtiles');
      // A copy of a large file can outlast the stale-lease window, so keep the job alive.
      const pulse = setInterval(() => void this.packages.beat(job.id).catch(() => {}), 60_000);
      try {
        await this.storage.streamObjectToDisk(src.storageKey, orgOwner(job.orgId), copyPath);
      } finally {
        clearInterval(pulse);
      }
      await this.packages.beat(job.id);
      const { size } = await stat(copyPath);
      const { key } = await this.storage.uploadLocalFile(
        'offline-package',
        { orgId: job.orgId },
        copyPath,
        'application/vnd.pmtiles',
      );
      await this.packages.beat(job.id);
      try {
        await this.packages.markReady(job.id, key, size, src.tileCount ?? tileCount, 0, tilesAge(src)!);
      } catch (err) {
        await this.storage.deleteObject(key, orgOwner(job.orgId)).catch(() => {});
        throw err;
      }
      this.log.log(
        `Reused imagery package ${src.id} (item ${src.itemId} area ${src.areaId}) for package ${job.id} ` +
          `(item ${job.itemId} area ${job.areaId}), ${(size / 1024 / 1024).toFixed(1)} MB copied.`,
      );
      return true;
    } catch (err) {
      this.log.warn(`Could not reuse an imagery package for ${job.id}, building instead: ${redactUrls(msg(err))}`);
      return false;
    }
  }

  /**
   * The archive to cut from.
   *
   * The row records what was chosen when the build was queued, but a
   * daily upstream build is retained about a week, so a row that sat
   * in the queue over a weekend, or an automatic refresh queued from
   * a months-old row, can point at something that has since gone.
   * Re-resolving on a miss turns that from a build failure the author
   * has to notice and retry into nothing at all.
   */
  private async sourceFor(job: OfflinePackage): Promise<string> {
    if (await isReachable(job.sourceUrl)) return job.sourceUrl;
    const fresh = await resolveBasemapSource();
    // Hosts only: an operator mirror URL can carry credentials, and
    // container logs are not the place for them.
    this.log.log(
      `Basemap source at ${hostOf(job.sourceUrl)} is gone; using ${hostOf(fresh)} for package ${job.id}.`,
    );
    await this.prisma.offlinePackage.update({
      where: { id: job.id },
      data: { sourceUrl: fresh },
    });
    return fresh;
  }

  /**
   * Queue rebuilds for areas whose package has aged past the
   * author's refresh interval.
   *
   * Only areas with a ready package are considered: an area that has
   * never built successfully, or whose last build failed, is the
   * author's to retry, and re-queueing it on a timer would hide a
   * persistent failure behind an endlessly retrying job. "Last build
   * failed" includes an automatic rebuild that failed after the ready
   * package: the old ready row is still past its age, and without the
   * failed rows here the sweep queued it again every minute.
   */
  private async queueDueRefreshes(): Promise<void> {
    const itemIds = await this.packages.itemsWithPackages();
    if (itemIds.length === 0) return;
    const items = await this.prisma.item.findMany({
      where: { id: { in: itemIds }, deletedAt: null },
      select: { id: true, orgId: true, ownerId: true, data: true },
    });
    // One query for every item's live rows, grouped in memory. The
    // first version called listForItem inside the loop: an N+1 that
    // also pulled each item's full build history, once a minute,
    // forever (2026-08-24 review). Only the statuses the loop reads
    // are fetched.
    const allRows = await this.prisma.offlinePackage.findMany({
      where: {
        itemId: { in: items.map((i) => i.id) },
        status: { in: ['queued', 'building', 'ready', 'failed'] },
      },
      orderBy: { createdAt: 'desc' },
    });
    const rowsByItem = new Map<string, typeof allRows>();
    for (const row of allRows) {
      const list = rowsByItem.get(row.itemId) ?? [];
      list.push(row);
      rowsByItem.set(row.itemId, list);
    }
    // Resolved lazily, once per sweep. Eager resolution would HEAD
    // the upstream every minute even with nothing due; per-area
    // resolution (the first version) could stall the whole worker
    // for two minutes per area when the upstream was down, during
    // which claimNext never ran.
    let sourceUrl: Promise<string> | null = null;
    for (const item of items) {
      const areas = readAreas(item.data);
      if (areas.length === 0) continue;
      const rows = rowsByItem.get(item.id) ?? [];
      for (const area of areas) {
        try {
          await this.maybeQueueRefresh(item, area, rows, () =>
            (sourceUrl ??= resolveBasemapSource()),
          );
        } catch (err) {
          // One bad area must not end the sweep for every later item.
          this.log.warn(
            `Automatic refresh skipped area ${String(area.id)} on item ${item.id}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
    }
  }

  private async maybeQueueRefresh(
    item: { id: string; orgId: string; ownerId: string },
    area: OfflineArea,
    allRows: Array<{ areaId: string; basemapId?: string | null; status: string; finishedAt: Date | null; tilesBuiltAt?: Date | null; createdAt: Date }>,
    source: () => Promise<string>,
  ): Promise<void> {
    if (!area.refreshDays) return;
    // The manual path validates in the controller; this path has
    // nobody watching, and an author can PATCH the area wider
    // after its first validated build. The tile-count dry run
    // still backstops disk, but a nonsense extent should be
    // skipped here, not discovered as a build failure.
    if (validateOfflineArea(area) !== null) return;
    const mine = allRows.filter((r) => r.areaId === area.id);
    // A build already in flight (streets or imagery) means hands off.
    if (mine.some((r) => r.status === 'queued' || r.status === 'building')) return;

    // One package is due when it has a ready build older than `days`
    // and no failure since. A package that never built, or whose
    // latest build failed, is the author's to retry: re-queueing it on
    // a timer would hide a persistent failure behind an endlessly
    // retrying job.
    const due = (basemapId: string | null, days: number): boolean => {
      const rows = mine.filter((r) => (r.basemapId ?? null) === basemapId);
      const current = rows.find((r) => r.status === 'ready');
      if (!current?.finishedAt) return false;
      const readyAt = current.finishedAt;
      if (rows.some((r) => r.status === 'failed' && r.createdAt > readyAt)) return false;
      // Judged on when the tiles were fetched, so a copied package is as old as its source.
      const builtAt = current.tilesBuiltAt ?? readyAt;
      return Date.now() - builtAt.getTime() >= days * DAY_MS;
    };

    const streetsDue = due(null, area.refreshDays);
    // Imagery changes slowly and costs far more to build, so it has its
    // own, slower schedule judged on its own package's age.
    const imageryDays = Math.max(area.refreshDays * 3, OFFLINE_IMAGERY_MIN_REFRESH_DAYS);
    const imageryDue = (area.basemapIds ?? []).filter((id) => due(id, imageryDays));
    if (!streetsDue && imageryDue.length === 0) return;

    const sourceUrl = await source();
    if (streetsDue) {
      await this.packages.enqueue({
        orgId: item.orgId,
        itemId: item.id,
        area,
        // Attributed to the item's owner rather than to whoever
        // last pressed a button: nobody pressed one.
        createdBy: item.ownerId,
        sourceUrl,
      });
      this.log.log(`Queued automatic rebuild of area "${area.name}" on item ${item.id}.`);
    }
    if (imageryDue.length > 0) {
      // Only basemaps of the item's own org: the area JSON is
      // owner-writable and must not name another org's basemap.
      const own = new Set((await this.packages.orgBasemaps(item.orgId, imageryDue)).map((b) => b.id));
      for (const basemapId of imageryDue) {
        if (!own.has(basemapId)) continue;
        await this.packages.enqueue({
          orgId: item.orgId,
          itemId: item.id,
          area,
          createdBy: item.ownerId,
          sourceUrl,
          basemapId,
        });
        this.log.log(`Queued automatic imagery rebuild of area "${area.name}" on item ${item.id}.`);
      }
    }
  }

  /**
   * Run an external command, returning its combined output.
   *
   * Duplicated from the pyramid worker rather than shared, for the
   * same reason that one duplicated it from tile-conversion: keeping
   * the worker's imports down to Prisma and Storage is what lets it
   * ship without the API's HTTP and auth graph.
   *
   * The go-pmtiles CLI logs progress to stderr, including the tile
   * count this build parses, so both streams are captured and
   * returned together instead of stderr being kept only for errors.
   */
  /** A saver for "tiles done" that writes at most every two seconds and never throws. */
  private saveProgress(id: string): (done: number) => void {
    let last = 0;
    let best = 0;
    return (done) => {
      // Never go backwards: a chunk that splits "47%" can read as "7%". The extract tool's
      // percentage counts bytes, so it is a close guide to tiles, not exact.
      best = Math.max(best, done);
      const now = Date.now();
      if (now - last < 2000) return;
      last = now;
      void this.packages.beat(id, undefined, best).catch(() => {});
    };
  }

  private run(
    cmd: string,
    args: string[],
    timeoutMs: number,
    onOutput?: (text: string) => void,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      const collect = (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        onOutput?.(text);
        out += text;
        if (out.length > 64 * 1024) {
          // Keep the tail: the count and any error land at the end.
          out = `...${out.slice(-32 * 1024)}`;
        }
      };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(
          new Error(
            `${cmd} did not finish within ${Math.round(timeoutMs / 60000)} minutes.`,
          ),
        );
      }, timeoutMs);
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`Failed to run ${cmd}: ${err.message}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(out);
        else {
          reject(
            new Error(
              `${cmd} exited with code ${code}${out ? `\n${out.trim()}` : ''}`,
            ),
          );
        }
      });
    });
  }
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Hostname of a URL, or the input when it does not parse. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * Replace every URL in a string with just its host.
 *
 * Applied to anything derived from CLI output before it is persisted
 * or logged. The pmtiles CLI echoes the archive URL it was fetching
 * in its error and progress lines, and that URL is the operator's
 * configured basemap source, which can be a presigned or
 * basic-auth-bearing mirror address. Query strings and paths carry
 * the credentials; the host carries the diagnosis.
 */
export function redactUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s"'`)\]]+/gi, (m) => hostOf(m));
}

/**
 * Pull the tile count out of the CLI's log output.
 *
 * The line is `Region tiles 1683, result tile entries 1683`. Parsed
 * rather than estimated because the estimate counts the bbox
 * rectangle while the archive only holds tiles that have data, so
 * over ocean or empty land the two differ by a lot, and the number
 * the size guard acts on has to be the real one.
 *
 * Returning null rather than 0 on no match keeps "the tool changed
 * its output" distinguishable from "this area is empty". Treating
 * them the same would silently disable the size guard.
 */
export function parseRegionTiles(output: string): number | null {
  const m = /Region tiles\s+(\d+)/i.exec(output);
  if (!m?.[1]) return null;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) ? n : null;
}

/** Offline areas on a data_collection's data JSON, defensively. */
export function readAreas(data: unknown): OfflineArea[] {
  if (!data || typeof data !== 'object') return [];
  const areas = (data as Partial<DataCollectionData>).offlineAreas;
  if (!Array.isArray(areas)) return [];
  return areas.filter(
    (a): a is OfflineArea =>
      !!a &&
      typeof a === 'object' &&
      typeof (a as OfflineArea).id === 'string' &&
      Array.isArray((a as OfflineArea).bbox) &&
      (a as OfflineArea).bbox.length === 4,
  );
}

/** The last "NN%" in a chunk of progress-bar output, or null. */
export function lastPercent(text: string): number | null {
  const all = [...text.matchAll(/(\d{1,3})%/g)];
  const last = all[all.length - 1];
  if (!last) return null;
  const n = Number(last[1]);
  return n >= 0 && n <= 100 ? n : null;
}
