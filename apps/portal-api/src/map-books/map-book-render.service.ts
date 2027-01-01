// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomBytes } from 'node:crypto';

import { Injectable, Optional } from '@nestjs/common';
import type { BasemapData, MapData } from '@gratis-gis/shared-types';

import { AuthSyncService } from '../auth/auth-sync.service.js';
import { PrintReadCredentialService } from '../auth/print-read-credential.service.js';
import { BasemapKeyResolver } from '../items/basemap-key.js';
import { singleBase } from '../oauth/oauth-address.js';
import { chooseBookBasemap } from './map-book-basemap.js';
import { loadBookBasemapCandidates } from './map-book-basemap-candidates.js';
import { ItemsService } from '../items/items.service.js';
import { printReadItemIds } from '../print/print-read-scope.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { runAsOrg, runAsSystem } from '../common/tenant-context.js';
import { hostRoutingEnabled, tenantOrigin } from '../common/tenant-host.js';

/** The render token is used once, by the page the worker opens, a moment after it is made. */
export const MAP_BOOK_TOKEN_TTL_MS = 60_000;

/** A page can take 90 s, so its data credential lasts a few minutes; a fresh one is made per page. */
export const MAP_BOOK_READ_MS = 3 * 60_000;

/** What the page Chromium opens needs to draw a book: the job, the map, the basemap. */
export interface MapBookRenderBundle {
  jobId: string;
  title: string;
  userDisplayName: string;
  scaleLabel: string;
  scaleDen: number;
  system: 'imperial' | 'metric';
  paper: { size: string; orientation: 'portrait' | 'landscape' };
  pages: unknown;
  cover: { subtitle?: string; author?: string; date?: string };
  adjacentLabels: boolean;
  /** The language of the words the PDF prints. */
  locale: string;
  index: null | {
    layout: 'merged' | 'per-layer' | 'auto';
    layers: Array<{ itemId: string; layerKey: string; field: string; name: string }>;
  };
  map: { id: string; title: string; data: MapData };
  basemap: BasemapData | null;
  /** Public addresses this org is served at (base URL, subdomain, verified custom domains). */
  publicOrigins: string[];
}

/** The index layers a job asked for, from its stored params. */
function indexLayersOf(
  params: unknown,
): Array<{ itemId: string; layerKey: string; field: string }> {
  const index = (params as { index?: { layers?: unknown } } | null | undefined)?.index;
  return Array.isArray(index?.layers)
    ? (index.layers as Array<{ itemId: string; layerKey: string; field: string }>)
    : [];
}

/**
 * What the render worker uses to let Chromium draw a map book as the
 * person who asked for it. The token is the single-use PrintRenderToken
 * the print renderer already uses, with the job's id in the template
 * column; the page trades it once for everything it draws from.
 */
@Injectable()
export class MapBookRenderService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly items: ItemsService,
    private readonly authSync: AuthSyncService,
    private readonly printRead: PrintReadCredentialService,
    @Optional() private readonly basemapKeys?: BasemapKeyResolver,
  ) {}

  async mintToken(job: { id: string; userId: string; mapId: string }): Promise<string> {
    const token = randomBytes(24).toString('hex');
    await this.prisma.printRenderToken.create({
      data: {
        token,
        userId: job.userId,
        templateId: job.id,
        mapId: job.mapId,
        expiresAt: new Date(Date.now() + MAP_BOOK_TOKEN_TTL_MS),
      },
    });
    return token;
  }

  /**
   * A credential for the map's own layers, good for a few minutes. The
   * worker asks for one before every page, because a book runs far
   * longer than that.
   */
  async readCredentialFor(job: {
    userId: string;
    orgId: string;
    mapId: string;
    params?: unknown;
  }): Promise<string> {
    const authUser = await this.authSync.principalForUserId(job.userId);
    const person = authUser
      ? await this.prisma.user.findFirst({
          where: { id: job.userId, orgId: job.orgId },
          select: { disabledAt: true },
        })
      : null;
    if (!authUser || authUser.orgId !== job.orgId || !person || person.disabledAt) {
      throw new Error('The person who asked for this map book can no longer be found.');
    }
    const map = await this.items.get(authUser, job.mapId);
    const indexIds = indexLayersOf(job.params).map((l) => l.itemId);
    return this.printRead.mint(
      job.userId,
      Array.from(new Set([...printReadItemIds(map.data as MapData | null), ...indexIds])),
      Date.now(),
      MAP_BOOK_READ_MS,
    );
  }

  /** Trade the token for the bundle. Null for a token that is unknown, used or expired. */
  async loadByToken(token: string): Promise<MapBookRenderBundle | null> {
    let row;
    try {
      row = await this.prisma.printRenderToken.delete({ where: { token } });
    } catch {
      return null;
    }
    if (row.expiresAt.getTime() < Date.now()) return null;
    // This route is public, so no org is set yet and row level security would
    // hide the user row. Look the person up as the system, then work as the org.
    const authUser = await runAsSystem('map-book-render-token', () =>
      this.authSync.principalForUserId(row.userId),
    );
    if (!authUser) return null;
    return runAsOrg(authUser.orgId, async () => {
      const job = await this.prisma.mapBookJob.findFirst({
        where: { id: row.templateId, orgId: authUser.orgId, userId: row.userId },
      });
      if (!job || job.mapId !== row.mapId) return null;
      const user = await this.prisma.user.findFirst({
        where: { id: row.userId, orgId: authUser.orgId },
        select: { fullName: true, username: true, disabledAt: true },
      });
      if (!user || user.disabledAt) return null;
      const map = await this.items.get(authUser, job.mapId);
      if (map.type !== 'map') return null;
      let basemap: BasemapData | null = null;
      const basemapId = (map.data as MapData | null)?.basemap ?? '';
      if (basemapId) {
        try {
          const item = await this.items.get(authUser, basemapId);
          if (item.type === 'basemap') {
            const withKey = this.basemapKeys
              ? await this.basemapKeys.resolveOne(item, authUser.orgId)
              : item;
            basemap = (withKey.data ?? null) as BasemapData | null;
            // A basemap that forbids bulk tile downloads is swapped for one
            // that allows it, the same choice the plan made (#1489).
            const current = { id: item.id, title: item.title, data: basemap };
            if (
              chooseBookBasemap(current, [], (map.data as MapData | null)?.center).kind !== 'as-is'
            ) {
              const choice = chooseBookBasemap(
                current,
                await loadBookBasemapCandidates(this.items, this.basemapKeys, authUser),
                (map.data as MapData | null)?.center,
                singleBase()?.origin,
              );
              if (choice.kind === 'fallback') basemap = choice.to.data;
              else if (choice.kind === 'refused') basemap = null;
            }
          }
        } catch {
          basemap = null;
        }
      }
      const params = (job.params ?? {}) as {
        scaleLabel?: string;
        scaleDen?: number;
        system?: 'imperial' | 'metric';
        paper?: { size: string; orientation: 'portrait' | 'landscape' };
        cover?: { subtitle?: string; author?: string; date?: string };
        adjacentLabels?: boolean;
        locale?: string;
        index?: { layout: 'merged' | 'per-layer' | 'auto'; layers: unknown } | null;
      };
      let index: MapBookRenderBundle['index'] = null;
      if (params.index) {
        const layers: NonNullable<MapBookRenderBundle['index']>['layers'] = [];
        for (const l of indexLayersOf(params)) {
          let name = l.layerKey;
          try {
            name = (await this.items.get(authUser, l.itemId)).title || name;
          } catch {
            throw new Error('A layer in the index is no longer available to you.');
          }
          layers.push({ ...l, name });
        }
        index = { layout: params.index.layout, layers };
      }
      const origins = new Set<string>();
      const addOrigin = (v: string | null | undefined) => {
        if (!v) return;
        try {
          origins.add(new URL(v).origin);
        } catch {
          // Not a URL: skip it.
        }
      };
      addOrigin(process.env.PUBLIC_URL);
      addOrigin(process.env.PORTAL_BASE_URL);
      if (hostRoutingEnabled()) {
        const org = await this.prisma.organization.findFirst({
          where: { id: authUser.orgId },
          select: { slug: true },
        });
        if (org) addOrigin(tenantOrigin(org.slug));
        const domains = await this.prisma.orgCustomDomain.findMany({
          where: { orgId: authUser.orgId, state: { in: ['verified', 'active'] } },
          select: { hostname: true },
        });
        for (const d of domains) addOrigin(`https://${d.hostname}`);
      }
      return {
        jobId: job.id,
        title: job.title,
        userDisplayName: (user?.fullName?.trim() || user?.username || 'Reviewer').slice(0, 200),
        scaleLabel: params.scaleLabel ?? '',
        scaleDen: params.scaleDen ?? 0,
        system: params.system ?? 'imperial',
        paper: params.paper ?? { size: 'letter', orientation: 'landscape' },
        pages: job.pages,
        cover: params.cover ?? {},
        adjacentLabels: params.adjacentLabels ?? true,
        locale: params.locale ?? 'en',
        index,
        // The map as this person may read it, so a layer they cannot open is never drawn or named.
        map: {
          id: map.id,
          title: map.title,
          data: (await this.items.filterMapForViewer(authUser, map.data)) as MapData,
        },
        basemap,
        publicOrigins: [...origins],
      };
    });
  }
}
