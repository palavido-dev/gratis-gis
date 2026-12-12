// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomBytes } from 'node:crypto';

import { Injectable, Optional } from '@nestjs/common';
import type { BasemapData, MapData } from '@gratis-gis/shared-types';

import { AuthSyncService } from '../auth/auth-sync.service.js';
import { PrintReadCredentialService } from '../auth/print-read-credential.service.js';
import { BasemapKeyResolver } from '../items/basemap-key.js';
import { ItemsService } from '../items/items.service.js';
import { printReadItemIds } from '../print/print-read-scope.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { runAsOrg } from '../common/tenant-context.js';

/** The render token is used once, by the page the worker opens, a moment after it is made. */
export const MAP_BOOK_TOKEN_TTL_MS = 60_000;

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
  map: { id: string; title: string; data: MapData };
  basemap: BasemapData | null;
  /** Reads the map's own layers for one minute. The worker sends a fresh one with every page. */
  readCredential: string;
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
   * A credential for the map's own layers, good for a minute. The
   * worker asks for one before every page, because a book runs far
   * longer than that.
   */
  async readCredentialFor(job: { userId: string; orgId: string; mapId: string }): Promise<string> {
    const authUser = await this.authSync.principalForUserId(job.userId);
    if (!authUser || authUser.orgId !== job.orgId) {
      throw new Error('The person who asked for this map book can no longer be found.');
    }
    const map = await this.items.get(authUser, job.mapId);
    return this.printRead.mint(job.userId, printReadItemIds(map.data as MapData | null));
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
    const authUser = await this.authSync.principalForUserId(row.userId);
    if (!authUser) return null;
    return runAsOrg(authUser.orgId, async () => {
      const job = await this.prisma.mapBookJob.findFirst({
        where: { id: row.templateId, orgId: authUser.orgId, userId: row.userId },
      });
      if (!job || job.mapId !== row.mapId) return null;
      const user = await this.prisma.user.findFirst({
        where: { id: row.userId, orgId: authUser.orgId },
        select: { fullName: true, username: true },
      });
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
      };
      return {
        jobId: job.id,
        title: job.title,
        userDisplayName: (user?.fullName?.trim() || user?.username || 'Reviewer').slice(0, 200),
        scaleLabel: params.scaleLabel ?? '',
        scaleDen: params.scaleDen ?? 0,
        system: params.system ?? 'imperial',
        paper: params.paper ?? { size: 'letter', orientation: 'landscape' },
        pages: job.pages,
        map: { id: map.id, title: map.title, data: map.data as unknown as MapData },
        basemap,
        readCredential: this.printRead.mint(
          row.userId,
          printReadItemIds(map.data as MapData | null),
        ),
      };
    });
  }
}
