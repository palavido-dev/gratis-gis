// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { OfflinePackage, OfflineRequest } from '@prisma/client';
import type {
  OfflineArea,
  OfflinePackageSummary,
  OfflinePackageStatus,
} from '@gratis-gis/shared-types';

import { PrismaService } from '../prisma/prisma.service.js';
import { nextQueuedJobSql } from '../common/fair-queue.js';
import { assertQueueRoom } from '../common/queue-limits.js';
import { PERSONAL_AREA_PREFIX } from './personal-area.js';
import { REUSE_MAX_AGE_MS, type ReuseCandidate } from './package-reuse.js';

/**
 * Queue and read model for offline basemap packages (#70).
 *
 * Deliberately free of storage and HTTP so that both the API module
 * and the worker module can hold it without either dragging the
 * other's dependencies along.
 */

/**
 * How long a build may go without a heartbeat before the sweep
 * declares its worker dead.
 *
 * Generous because the two slow phases are both network-bound
 * against an upstream archive: the size check runs a few seconds and
 * the download of a cap-sized area a couple of minutes, and both beat
 * on either side. A healthy build never comes close.
 */
const STALE_AFTER_MS = 10 * 60 * 1000;

/** A stored archive that is no longer referenced, and the org whose storage holds it. */
export interface DroppedKey {
  key: string;
  orgId: string;
}

@Injectable()
export class OfflinePackageService {
  private readonly log = new Logger(OfflinePackageService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Queue a build for one area.
   *
   * Returns the existing row when a build for the area is already
   * queued or running, rather than a second one. That is enforced by
   * a partial unique index, so this is not a check-then-act race: a
   * concurrent insert loses at the database and lands here.
   */
  async enqueue(input: {
    orgId: string;
    itemId: string;
    area: OfflineArea;
    createdBy: string;
    sourceUrl: string;
    /** Basemap item to build from; omitted or null is the default streets map. */
    basemapId?: string | null;
  }): Promise<{ package: OfflinePackage; alreadyQueued: boolean }> {
    const basemapId = input.basemapId ?? null;
    const kind = basemapId ? 'raster' : 'vector';
    const rowData = {
      orgId: input.orgId,
      itemId: input.itemId,
      areaId: input.area.id,
      createdBy: input.createdBy,
      bbox: input.area.bbox,
      minZoom: input.area.minZoom,
      maxZoom: input.area.maxZoom,
      sourceUrl: input.sourceUrl,
      basemapId,
      kind,
    };
    await assertQueueRoom(
      () => this.prisma.offlinePackage.count({ where: { orgId: input.orgId, status: 'queued' } }),
      'offline package builds',
    );
    try {
      const row = await this.prisma.offlinePackage.create({ data: rowData });
      // Earlier failures of this area are superseded by the new
      // attempt; keeping every one made the item's build list grow
      // without end.
      await this.prisma.offlinePackage.deleteMany({
        where: {
          itemId: input.itemId,
          areaId: input.area.id,
          basemapId,
          status: 'failed',
          id: { not: row.id },
        },
      });
      return { package: row, alreadyQueued: false };
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        const existing = await this.prisma.offlinePackage.findFirst({
          where: {
            itemId: input.itemId,
            areaId: input.area.id,
            basemapId,
            status: { in: ['queued', 'building'] },
          },
          orderBy: { createdAt: 'desc' },
        });
        // The losing insert and the winning one can interleave with
        // the winner finishing, in which case there is no active row
        // left to return. Retrying once is correct rather than
        // reporting a conflict that has already resolved.
        if (existing) return { package: existing, alreadyQueued: true };
        const retry = await this.prisma.offlinePackage.create({ data: rowData });
        return { package: retry, alreadyQueued: false };
      }
      throw err;
    }
  }

  /**
   * Claim the oldest queued build.
   *
   * Raw SELECT ... FOR UPDATE SKIP LOCKED for the pick, then a typed
   * Prisma update inside the same transaction for the flip, matching
   * ImportJobsService.claimNext.
   */
  async claimNext(): Promise<OfflinePackage | null> {
    return this.prisma.$transaction(async (tx) => {
      // Oldest first; organizations take turns when there are many
      // (common/fair-queue.ts).
      const rows = await tx.$queryRaw<Array<{ id: string }>>(
        nextQueuedJobSql('offline_package'),
      );
      if (rows.length === 0) return null;
      const id = rows[0]!.id;
      return tx.offlinePackage.update({
        where: { id },
        data: {
          status: 'building',
          startedAt: new Date(),
          lastHeartbeatAt: new Date(),
        },
      });
    });
  }

  /** Beat, and record the tile count once the size check knows it. */
  async beat(id: string, tileCount?: number, tilesDone?: number): Promise<void> {
    await this.prisma.offlinePackage.updateMany({
      where: { id, status: 'building' },
      data: {
        lastHeartbeatAt: new Date(),
        ...(tileCount === undefined ? {} : { tileCount }),
        ...(tilesDone === undefined ? {} : { tilesDone }),
      },
    });
  }

  /**
   * Promote a finished build and demote the one it replaces.
   *
   * Both flips happen in one transaction, and the demotion is scoped
   * to rows that are `ready` and not this one. If it ran the other
   * way round, a crash between the two statements would leave the
   * area with no current package at all, which reads to a collector
   * as the area having been deleted.
   */
  async markReady(
    id: string,
    storageKey: string,
    sizeBytes: number,
    tileCount: number,
    skippedTiles = 0,
    /** When the tiles were fetched; defaults to now (a real build). A copy passes its source's. */
    tilesBuiltAt: Date = new Date(),
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.offlinePackage.update({
        where: { id },
        data: {
          status: 'ready',
          storageKey,
          sizeBytes,
          tileCount,
          skippedTiles,
          finishedAt: new Date(),
          tilesBuiltAt,
          errorMessage: null,
        },
      });
      await tx.offlinePackage.updateMany({
        where: {
          itemId: row.itemId,
          areaId: row.areaId,
          basemapId: row.basemapId,
          status: 'ready',
          id: { not: id },
        },
        data: { status: 'superseded' },
      });
      // Keep the newest superseded generation and delete the rest.
      // One generation stays because collectors may still be
      // carrying its archive; keeping ALL of them meant a weekly
      // refresh accumulated ~520 MB per area per year that the
      // orphan sweep could never reclaim, since a row with a
      // storage key counts as a live reference (2026-08-24 review).
      // Deleting the rows here is enough: their keys become
      // unreferenced and the existing sweep collects the bytes.
      const stale = await tx.offlinePackage.findMany({
        where: {
          itemId: row.itemId,
          areaId: row.areaId,
          basemapId: row.basemapId,
          status: 'superseded',
        },
        orderBy: { createdAt: 'desc' },
        skip: 1,
        select: { id: true },
      });
      if (stale.length > 0) {
        await tx.offlinePackage.deleteMany({
          where: { id: { in: stale.map((s) => s.id) } },
        });
      }
    });
  }

  async markFailed(id: string, message: string): Promise<void> {
    await this.prisma.offlinePackage.updateMany({
      where: { id, status: 'building' },
      data: {
        status: 'failed',
        // Truncated: the builder puts the tail of the upstream tool's
        // stderr in here and that can run to kilobytes.
        errorMessage: message.slice(0, 2000),
        finishedAt: new Date(),
      },
    });
  }

  /**
   * Fail builds whose worker died.
   *
   * Must not be boot-only. The container restarts in seconds, so at
   * boot a crashed build's heartbeat is still fresh and the staleness
   * threshold skips it forever; the worker calls this periodically
   * for that reason.
   */
  async recoverStale(maxAgeMs: number = STALE_AFTER_MS): Promise<void> {
    const cutoff = new Date(Date.now() - maxAgeMs);
    const stale = await this.prisma.offlinePackage.findMany({
      where: {
        status: 'building',
        OR: [
          { lastHeartbeatAt: { lt: cutoff } },
          { lastHeartbeatAt: null, startedAt: { lt: cutoff } },
        ],
      },
      select: { id: true },
    });
    if (stale.length === 0) return;
    await this.prisma.offlinePackage.updateMany({
      // Guard on 'building' so a build that finishes between the read
      // above and this write is not flipped to failed after having
      // already published its archive.
      where: { id: { in: stale.map((s) => s.id) }, status: 'building' },
      data: {
        status: 'failed',
        finishedAt: new Date(),
        errorMessage:
          'The server stopped while building this package. Build it again to retry.',
      },
    });
    this.log.warn(
      `Recovered ${stale.length} stale offline package build${
        stale.length === 1 ? '' : 's'
      } as failed.`,
    );
  }

  /**
   * Areas whose newest ready package has aged past their refresh
   * interval, so the sweep can queue a rebuild.
   *
   * Returns item ids only. Resolving which areas within an item are
   * due needs the item's data JSON, which the caller reads anyway to
   * get the bbox it must queue with.
   */
  async itemsWithPackages(): Promise<string[]> {
    const rows = await this.prisma.offlinePackage.findMany({
      where: { status: 'ready' },
      select: { itemId: true },
      distinct: ['itemId'],
    });
    return rows.map((r) => r.itemId);
  }

  /**
   * Packages for an item, newest first, superseded excluded.
   *
   * Superseded rows exist so a rebuild can demote its predecessor
   * without a gap, and so one prior generation's archive survives
   * for collectors still carrying it. No reader ever renders them,
   * and this list sits on a 4-second poll while a build runs, so
   * hauling an item's whole build history across the wire per poll
   * was pure waste (2026-08-24 review).
   */
  async listForItem(itemId: string, orgId: string): Promise<OfflinePackage[]> {
    return this.prisma.offlinePackage.findMany({
      where: {
        itemId,
        orgId,
        status: { in: ['queued', 'building', 'ready', 'failed'] },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * The org's basemap items, for the owner's checklist and for
   * naming packages. Org scoped: a basemap from another org is not
   * offered, so an area cannot pull tiles on another org's behalf.
   */
  async orgBasemaps(
    orgId: string,
    ids?: string[],
    /** The caller's visible-items filter; leave out for system work with no caller. */
    visible?: Prisma.ItemWhereInput,
  ): Promise<Array<{ id: string; title: string; data: unknown }>> {
    return this.prisma.item.findMany({
      where: {
        orgId,
        type: 'basemap',
        deletedAt: null,
        ...(ids ? { id: { in: ids } } : {}),
        ...(visible ? { AND: [visible] } : {}),
      },
      select: { id: true, title: true, data: true },
      orderBy: { title: 'asc' },
    });
  }

  /**
   * Ready imagery packages of the same org and basemap that could stand
   * in for a new build; the caller picks one with `pickReusablePackage`.
   * Newest first and capped, so a busy org's history stays cheap to read.
   */
  async reuseCandidates(orgId: string, basemapId: string): Promise<ReuseCandidate[]> {
    const since = new Date(Date.now() - REUSE_MAX_AGE_MS);
    return this.prisma.offlinePackage.findMany({
      where: {
        orgId,
        basemapId,
        kind: 'raster',
        status: 'ready',
        storageKey: { not: null },
        skippedTiles: 0,
        OR: [{ tilesBuiltAt: { gte: since } }, { tilesBuiltAt: null, finishedAt: { gte: since } }],
      },
      orderBy: { finishedAt: 'desc' },
      take: 50,
      select: {
        id: true, itemId: true, areaId: true, bbox: true, minZoom: true, maxZoom: true,
        tileCount: true, skippedTiles: true, sizeBytes: true, storageKey: true, finishedAt: true, tilesBuiltAt: true,
      },
    });
  }

  /** When the tiles of this area's current ready imagery package were fetched, or null if none. */
  async currentTilesBuiltAt(itemId: string, areaId: string, basemapId: string): Promise<Date | null> {
    const row = await this.prisma.offlinePackage.findFirst({
      where: { itemId, areaId, basemapId, status: 'ready' },
      orderBy: { finishedAt: 'desc' },
      select: { tilesBuiltAt: true, finishedAt: true },
    });
    return row ? (row.tilesBuiltAt ?? row.finishedAt) : null;
  }

  async byId(id: string): Promise<OfflinePackage | null> {
    return this.prisma.offlinePackage.findFirst({ where: { id } });
  }

  /**
   * Drop rows for areas the author has deleted, so the orphan sweep
   * can reclaim their archives.
   *
   * Called from ItemsService.update whenever a data_collection's
   * data is saved (wired 2026-08-24; this method existed unreferenced
   * for a day, during which deleting an area leaked its rows and
   * archives permanently). Returns the storage keys that are now
   * unreferenced so the caller can delete the objects immediately
   * rather than waiting out the sweep's 48-hour age floor.
   */
  async pruneMissingAreas(
    itemId: string,
    orgId: string,
    keepAreaIds: string[],
    basemapsByArea?: Map<string, string[]>,
  ): Promise<string[]> {
    let doomed = await this.prisma.offlinePackage.findMany({
      // A person's own area is not in the item's data, so it is never "missing".
      where: {
        itemId,
        orgId,
        areaId: { notIn: keepAreaIds },
        NOT: { areaId: { startsWith: PERSONAL_AREA_PREFIX } },
      },
      select: { id: true, storageKey: true },
    });
    // An area that stays can still drop an imagery basemap. Its package
    // goes too, so the phone stops offering it and storage is reclaimed.
    // Streets rows (no basemap) are never touched here.
    if (basemapsByArea) {
      const imagery = await this.prisma.offlinePackage.findMany({
        where: { itemId, orgId, areaId: { in: keepAreaIds }, basemapId: { not: null } },
        select: { id: true, areaId: true, basemapId: true, storageKey: true },
      });
      doomed = doomed.concat(
        imagery.filter((r) => !(basemapsByArea.get(r.areaId) ?? []).includes(r.basemapId as string)),
      );
    }
    if (doomed.length === 0) return [];
    await this.prisma.offlinePackage.deleteMany({
      where: { id: { in: doomed.map((d) => d.id) } },
    });
    return doomed
      .map((d) => d.storageKey)
      .filter((k): k is string => typeof k === 'string' && k.length > 0);
  }

  /** The areas this person chose on their own device for one collection. */
  async requestsFor(itemId: string, userId: string, orgId: string): Promise<OfflineRequest[]> {
    return this.prisma.offlineRequest.findMany({
      where: { itemId, userId, orgId },
      orderBy: { createdAt: 'asc' },
    });
  }

  async findRequest(itemId: string, userId: string, areaId: string, orgId: string): Promise<OfflineRequest | null> {
    return this.prisma.offlineRequest.findFirst({ where: { itemId, userId, areaId, orgId } });
  }

  /** Record the area for this person, or refresh the one they already have. */
  async saveRequest(input: {
    orgId: string;
    itemId: string;
    userId: string;
    areaId: string;
    name: string;
    bbox: number[];
    minZoom: number;
    maxZoom: number;
    basemapIds: string[];
  }): Promise<OfflineRequest> {
    const { orgId, itemId, userId, areaId, ...fields } = input;
    return this.prisma.offlineRequest.upsert({
      where: { itemId_userId_areaId: { itemId, userId, areaId } },
      create: { orgId, itemId, userId, areaId, ...fields },
      update: { ...fields, lastUsedAt: new Date() },
    });
  }

  /** Rename this person's area. False when they have no such area. */
  async renameRequest(itemId: string, userId: string, areaId: string, orgId: string, name: string): Promise<boolean> {
    const { count } = await this.prisma.offlineRequest.updateMany({
      where: { itemId, userId, areaId, orgId },
      data: { name },
    });
    return count > 0;
  }

  async touchRequest(id: string): Promise<void> {
    await this.prisma.offlineRequest.updateMany({ where: { id }, data: { lastUsedAt: new Date() } });
  }

  /**
   * Forget this person's area. Its built files go too once nobody else
   * uses the same box. Returns the storage keys that are now unreferenced
   * so the caller can delete the objects.
   */
  async deleteRequest(itemId: string, userId: string, areaId: string, orgId: string): Promise<DroppedKey[]> {
    await this.prisma.offlineRequest.deleteMany({ where: { itemId, userId, areaId, orgId } });
    return this.dropUnusedPersonalPackages(orgId, itemId, [areaId]);
  }

  /** Personal builds of one person that are still queued or running. */
  async activePersonalBuilds(itemId: string, userId: string): Promise<number> {
    return this.prisma.offlinePackage.count({
      where: {
        itemId,
        createdBy: userId,
        areaId: { startsWith: PERSONAL_AREA_PREFIX },
        status: { in: ['queued', 'building'] },
      },
    });
  }

  /** The ready file for one area and basemap, if there is one already. */
  async readyFor(itemId: string, areaId: string, basemapId: string | null): Promise<OfflinePackage | null> {
    return this.prisma.offlinePackage.findFirst({
      where: { itemId, areaId, basemapId, status: 'ready' },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Drop personal areas nobody has opened for [days] days, and the files
   * only they used. Returns the storage keys now unreferenced.
   */
  async pruneUnusedRequests(days: number): Promise<DroppedKey[]> {
    const cutoff = new Date(Date.now() - days * 86_400_000);
    const stale = await this.prisma.offlineRequest.findMany({
      where: { lastUsedAt: { lt: cutoff } },
      select: { id: true, orgId: true, itemId: true, areaId: true },
    });
    if (stale.length === 0) return [];
    await this.prisma.offlineRequest.deleteMany({ where: { id: { in: stale.map((r) => r.id) } } });
    const byItem = new Map<string, { orgId: string; itemId: string; areaIds: string[] }>();
    for (const r of stale) {
      const e = byItem.get(r.itemId) ?? { orgId: r.orgId, itemId: r.itemId, areaIds: [] };
      e.areaIds.push(r.areaId);
      byItem.set(r.itemId, e);
    }
    const keys: DroppedKey[] = [];
    for (const e of byItem.values()) keys.push(...(await this.dropUnusedPersonalPackages(e.orgId, e.itemId, e.areaIds)));
    return keys;
  }

  /** Delete the files of personal areas that no request names any more. */
  private async dropUnusedPersonalPackages(orgId: string, itemId: string, areaIds: string[]): Promise<DroppedKey[]> {
    const stillUsed = await this.prisma.offlineRequest.findMany({
      where: { orgId, itemId, areaId: { in: areaIds } },
      select: { areaId: true },
    });
    const used = new Set(stillUsed.map((r) => r.areaId));
    const gone = areaIds.filter((a) => !used.has(a) && a.startsWith(PERSONAL_AREA_PREFIX));
    if (gone.length === 0) return [];
    const doomed = await this.prisma.offlinePackage.findMany({
      where: { orgId, itemId, areaId: { in: gone } },
      select: { id: true, storageKey: true, orgId: true },
    });
    if (doomed.length === 0) return [];
    await this.prisma.offlinePackage.deleteMany({ where: { id: { in: doomed.map((d) => d.id) } } });
    return doomed.flatMap((d) => (d.storageKey ? [{ key: d.storageKey, orgId: d.orgId }] : []));
  }

  /** Map a row to the wire shape. */
  toWire(row: OfflinePackage, basemapName: string | null = null): OfflinePackageSummary {
    return {
      id: row.id,
      areaId: row.areaId,
      basemapId: row.basemapId,
      basemapName: row.basemapId ? basemapName : null,
      kind: row.kind === 'raster' ? 'raster' : 'vector',
      status: row.status as OfflinePackageStatus,
      bbox: [
        row.bbox[0] ?? 0,
        row.bbox[1] ?? 0,
        row.bbox[2] ?? 0,
        row.bbox[3] ?? 0,
      ],
      minZoom: row.minZoom,
      maxZoom: row.maxZoom,
      tileCount: row.tileCount,
      sizeBytes: row.sizeBytes,
      error: row.errorMessage,
      skippedTiles: row.skippedTiles ?? 0,
      tilesDone: row.tilesDone ?? null,
      createdAt: row.createdAt.toISOString(),
      startedAt: row.startedAt?.toISOString() ?? null,
      finishedAt: row.finishedAt?.toISOString() ?? null,
    };
  }
}
