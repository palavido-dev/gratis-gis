// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';
import { resolveCollectorAccess } from '@gratis-gis/shared-types';
import type { ItemShare } from '@prisma/client';

import { AuthSyncService } from '../auth/auth-sync.service.js';
import { ItemsService } from '../items/items.service.js';
import { SharingService } from '../items/sharing.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { collectorAccessSetBy, collectorMapLayers } from './collection-provenance.js';

/** One lending collection that now lends less because the person who set it holds a narrower edit right. */
export interface SetterLimitRow {
  collectionId: string;
  title: string;
  ownerId: string;
  setterId: string;
  /** Recorded layers (`itemId|layerKey`) where the setter's edit right is limited to own records or to an area. */
  layers: Array<{ ref: string; limit: 'own-records' | 'area' | 'both' }>;
}

/**
 * Lists the collections a lend now narrows for: the collection lends, its settings were last chosen by someone
 * other than the owner, and that person's edit right on a recorded layer is limited to their own records or to
 * an area. Nothing is switched off; the owner gets the whole lend back by saving the collection settings once
 * (which confirms them). It only reads.
 */
@Injectable()
export class CollectionSetterLimitReportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly items: ItemsService,
    private readonly sharing: SharingService,
    private readonly authSync: AuthSyncService,
  ) {}

  /** Run inside the organization's tenant context. */
  async report(orgId: string): Promise<SetterLimitRow[]> {
    const collections = await this.prisma.item.findMany({
      where: { orgId, type: 'data_collection', deletedAt: null },
      select: { id: true, title: true, ownerId: true, data: true },
      orderBy: { updatedAt: 'desc' },
    });
    const principals = new Map<string, ReturnType<AuthSyncService['principalForUserId']>>();
    const principal = (id: string) => {
      let p = principals.get(id);
      if (!p) {
        p = this.authSync.principalForUserId(id);
        principals.set(id, p);
      }
      return p;
    };
    const out: SetterLimitRow[] = [];
    for (const c of collections) {
      const access = resolveCollectorAccess(c.data as { collectorAccess?: unknown } | null);
      if (!access.canAdd) continue;
      const setterId = collectorAccessSetBy(c.data);
      const refs = collectorMapLayers(c.data);
      if (!setterId || setterId === c.ownerId || !refs || refs.length === 0) continue;
      const [owner, setter] = await Promise.all([principal(c.ownerId), principal(setterId)]);
      if (!owner || !setter || owner.orgId !== orgId || setter.orgId !== orgId) continue;
      const layers: SetterLimitRow['layers'] = [];
      const itemIds = [...new Set(refs.map((r) => r.split('|')[0] ?? ''))].filter(Boolean);
      for (const id of itemIds) {
        let item: Awaited<ReturnType<ItemsService['get']>>;
        try {
          item = await this.items.get(owner, id);
        } catch {
          continue;
        }
        const scope = await this.sharing.featureScopeFor(
          setter,
          item,
          ((item as { shares?: ItemShare[] }).shares ?? []) as ItemShare[],
          { action: 'edit', layerPolicy: 'all-rows' },
        );
        const own = scope.rowScope === 'own';
        const area = !!scope.geoLimit;
        if (!own && !area) continue;
        for (const ref of refs.filter((r) => r.startsWith(`${id}|`))) {
          layers.push({ ref, limit: own && area ? 'both' : own ? 'own-records' : 'area' });
        }
      }
      if (layers.length > 0) out.push({ collectionId: c.id, title: c.title, ownerId: c.ownerId, setterId, layers });
    }
    return out;
  }
}
