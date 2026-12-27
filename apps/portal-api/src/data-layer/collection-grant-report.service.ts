// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';
import { resolveCollectorAccess } from '@gratis-gis/shared-types';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { AuthSyncService } from '../auth/auth-sync.service.js';
import { ItemsService } from '../items/items.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { auditRetentionDays } from '../admin/admin-audit.service.js';
import { collectorMapLayers } from './collection-provenance.js';

/** One data collection whose approved map layers the owner should check. */
export interface CollectionGrantReportRow {
  collectionId: string;
  title: string;
  ownerId: string;
  /**
   * Other people who can edit the collection or its map, or who held an edit or Manage share on either
   * (from the share and unshare audit events): shares on the collection, the map's owner, and shares on the
   * map, directly or through a group (a group counts as its current members).
   */
  editorIds: string[];
  /** Recorded map layers (`itemId|layerKey`) the owner can edit and at least one of those people cannot. */
  layers: string[];
  /**
   * `listed`: the layers above are ones at least one of those people cannot edit.
   * `cannot_tell`: the saved data cannot show who chose the layers, because nobody else is known to have
   * edited the collection or its map, or a group has or had an edit or Manage share on either (changes to
   * group membership are not recorded). The owner should check every recorded layer.
   */
  status: 'listed' | 'cannot_tell';
  updatedAt: string;
}

/**
 * Lists map collections whose approved map layers the owner should check. It only reads. Open each one,
 * check its layers and save it as the owner. Organization admins are not checked.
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
      select: { id: true, title: true, ownerId: true, orgId: true, data: true, updatedAt: true },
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
      const { ids: managers, groupShare } = await this.editorsOf(c.id, data.mapId, c.ownerId, c.orgId);
      const unknown = groupShare || managers.length === 0;
      const flagged: string[] = [];
      for (const ref of refs) {
        const layerId = ref.split('|')[0] ?? '';
        if (!layerId || !(await canEdit(c.ownerId, layerId))) continue;
        let someoneCannot = unknown;
        for (const m of managers) {
          if (!(await canEdit(m, layerId))) {
            someoneCannot = true;
            break;
          }
        }
        if (someoneCannot) flagged.push(ref);
      }
      if (flagged.length > 0) {
        out.push({
          collectionId: c.id,
          title: c.title,
          ownerId: c.ownerId,
          editorIds: managers,
          layers: flagged,
          status: unknown ? 'cannot_tell' : 'listed',
          updatedAt: c.updatedAt.toISOString(),
        });
      }
    }
    return out;
  }

  /** How far back the share history goes, for the command's output. */
  async historyWindow(orgId: string): Promise<{ oldest: Date | null; retentionDays: number }> {
    const first = await this.prisma.adminAuditEvent.findFirst({
      where: { orgId, action: { in: ['item.share', 'item.unshare', 'item.owner'] } },
      orderBy: { at: 'asc' },
      select: { at: true },
    });
    return { oldest: first?.at ?? null, retentionDays: auditRetentionDays() };
  }

  private async editorsOf(
    collectionId: string,
    mapId: string,
    ownerId: string,
    orgId: string,
  ): Promise<{ ids: string[]; groupShare: boolean }> {
    const ids = new Set<string>();
    let groupShare = false;
    const groups = new Set<string>();
    const add = (type: string, id: string) => {
      if (type === 'user') ids.add(id);
      else groups.add(id);
    };
    // Current shares.
    for (const [itemId, permissions] of [
      [collectionId, ['admin']],
      [mapId, ['edit', 'admin']],
    ] as Array<[string, Array<'edit' | 'admin'>]>) {
      const shares = await this.prisma.itemShare.findMany({
        where: { itemId, permission: { in: permissions } },
        select: { principalType: true, principalId: true },
      });
      for (const sh of shares) add(sh.principalType, sh.principalId);
    }
    // Shares that were given and later removed. The collection counts at edit and above, as the map does.
    const events = await this.prisma.adminAuditEvent.findMany({
      where: {
        orgId,
        action: { in: ['item.share', 'item.unshare', 'item.owner'] },
        outcome: 'succeeded',
        targetId: { in: [collectionId, mapId] },
      },
      select: { action: true, detail: true },
    });
    for (const ev of events) {
      const d = ev.detail as {
        principalType?: unknown;
        principalId?: unknown;
        permission?: unknown;
        previousOwnerId?: unknown;
      } | null;
      if (ev.action === 'item.owner') {
        // A previous owner may have kept access, and could change the map before.
        if (typeof d?.previousOwnerId === 'string') ids.add(d.previousOwnerId);
        continue;
      }
      if (typeof d?.principalId !== 'string' || typeof d.principalType !== 'string') continue;
      // A removal does not say what the share allowed, so it counts.
      if (ev.action === 'item.share' && d.permission !== 'edit' && d.permission !== 'admin') continue;
      add(d.principalType, d.principalId);
    }
    if (groups.size > 0) {
      groupShare = true;
      const members = await this.prisma.groupMember.findMany({
        where: { groupId: { in: [...groups] } },
        select: { userId: true },
      });
      for (const m of members) ids.add(m.userId);
    }
    const map = await this.prisma.item.findFirst({ where: { id: mapId, orgId }, select: { ownerId: true } });
    if (map) ids.add(map.ownerId);
    ids.delete(ownerId);
    return { ids: [...ids], groupShare };
  }
}
