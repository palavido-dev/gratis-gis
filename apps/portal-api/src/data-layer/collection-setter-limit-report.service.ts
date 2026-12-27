// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';

import { AuthSyncService } from '../auth/auth-sync.service.js';
import { ItemsService } from '../items/items.service.js';
import { SharingService } from '../items/sharing.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { setterLimitsOf } from './collection-setter-limits.js';

/** One lending collection that now lends less because the person who set it holds a narrower edit right. */
export interface SetterLimitRow {
  collectionId: string;
  title: string;
  ownerId: string;
  setterId: string;
  /** Recorded layers (`itemId|layerKey`) where the setter's edit right is limited to own records or to an area. */
  layers: Array<{ ref: string; limit: 'own-records' | 'area' | 'both' }>;
  /** Crews cannot write at all: the setter's area differs from another area that applies. The owner should hear first. */
  closes: boolean;
  closesSome: boolean;
}

/**
 * Lists the collections a lend now narrows for: the collection lends, its settings were last chosen by someone
 * other than the owner, and that person's edit right on a recorded layer is limited to their own records or to
 * an area. Nothing is switched off, except where two different areas meet (`closes` for everyone, `closesSome` for some people): the owner gets the whole
 * lend back by confirming the collection settings once. It only reads.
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
      select: {
        id: true,
        title: true,
        ownerId: true,
        data: true,
        access: true,
        orgGeoBoundaryId: true,
        shares: { select: { geoLimit: true, geoBoundaryId: true } },
      },
      orderBy: { updatedAt: 'desc' },
    });
    const principals = new Map<string, ReturnType<AuthSyncService['principalForUserId']>>();
    const principalFor = (id: string) => {
      let p = principals.get(id);
      if (!p) {
        p = this.authSync.principalForUserId(id);
        principals.set(id, p);
      }
      return p;
    };
    const out: SetterLimitRow[] = [];
    for (const c of collections) {
      const limits = await setterLimitsOf(
        { items: this.items, sharing: this.sharing, prisma: this.prisma, principalFor },
        { data: c.data, ownerId: c.ownerId, orgId, access: c.access, orgGeoBoundaryId: c.orgGeoBoundaryId, shares: c.shares },
      );
      if (limits) {
        out.push({ collectionId: c.id, title: c.title, ownerId: c.ownerId, setterId: limits.setterId, layers: limits.layers, closes: limits.closes, closesSome: limits.closesSome });
      }
    }
    return out;
  }
}
