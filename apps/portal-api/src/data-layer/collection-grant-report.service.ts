// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';
import { resolveCollectorAccess } from '@gratis-gis/shared-types';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { AuthSyncService } from '../auth/auth-sync.service.js';
import { ItemsService } from '../items/items.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { collectorMapLayers } from './collection-provenance.js';

/** One data collection worth a look. */
export interface CollectionGrantReportRow {
  collectionId: string;
  title: string;
  ownerId: string;
  /** People with a Manage share, directly or through a group, other than the owner. */
  managerIds: string[];
  /** Recorded map layers (`itemId|layerKey`) the owner can edit and none of the managers can. */
  layers: string[];
  updatedAt: string;
}

/**
 * Read-only report: map collections with a Manage share where a recorded map layer can be edited by the
 * owner but by none of the people who hold the Manage share. Collections that were saved by a co-manager
 * before the change that records who chose each layer can look like this, so the owner can open each one,
 * check the layers and save. It changes nothing.
 */
@Injectable()
export class CollectionGrantReportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly items: ItemsService,
    private readonly authSync: AuthSyncService,
  ) {}

  /** Run inside the organization's tenant context. */
  async report(orgId: string): Promise<CollectionGrantReportRow[]> {
    const collections = await this.prisma.item.findMany({
      where: { orgId, type: 'data_collection', deletedAt: null },
      select: { id: true, title: true, ownerId: true, data: true, updatedAt: true },
      orderBy: { updatedAt: 'desc' },
    });
    const principals = new Map<string, Promise<AuthUser | null>>();
    const principal = (id: string) => {
      let p = principals.get(id);
      if (!p) {
        p = this.authSync.principalForUserId(id);
        principals.set(id, p);
      }
      return p;
    };
    const canEdit = async (userId: string, layerId: string): Promise<boolean> => {
      const who = await principal(userId);
      if (!who || who.orgId !== orgId) return false;
      try {
        await this.items.assertCanEditData(who, layerId);
        return true;
      } catch {
        return false;
      }
    };
    const out: CollectionGrantReportRow[] = [];
    for (const c of collections) {
      const data = c.data as { mapId?: unknown } | null;
      const refs = collectorMapLayers(data);
      if (typeof data?.mapId !== 'string' || !refs || refs.length === 0) continue;
      const access = resolveCollectorAccess(data as { collectorAccess?: unknown });
      if (!access.canAdd) continue;
      const managers = await this.managersOf(c.id, c.ownerId);
      if (managers.length === 0) continue;
      const flagged: string[] = [];
      for (const ref of refs) {
        const layerId = ref.split('|')[0] ?? '';
        if (!layerId || !(await canEdit(c.ownerId, layerId))) continue;
        let any = false;
        for (const m of managers) {
          if (await canEdit(m, layerId)) {
            any = true;
            break;
          }
        }
        if (!any) flagged.push(ref);
      }
      if (flagged.length > 0) {
        out.push({
          collectionId: c.id,
          title: c.title,
          ownerId: c.ownerId,
          managerIds: managers,
          layers: flagged,
          updatedAt: c.updatedAt.toISOString(),
        });
      }
    }
    return out;
  }

  private async managersOf(itemId: string, ownerId: string): Promise<string[]> {
    const shares = await this.prisma.itemShare.findMany({
      where: { itemId, permission: 'admin' },
      select: { principalType: true, principalId: true },
    });
    const ids = new Set<string>();
    const groups: string[] = [];
    for (const s of shares) {
      if (s.principalType === 'user') ids.add(s.principalId);
      else groups.push(s.principalId);
    }
    if (groups.length > 0) {
      const members = await this.prisma.groupMember.findMany({
        where: { groupId: { in: groups } },
        select: { userId: true },
      });
      for (const m of members) ids.add(m.userId);
    }
    ids.delete(ownerId);
    return [...ids];
  }
}
