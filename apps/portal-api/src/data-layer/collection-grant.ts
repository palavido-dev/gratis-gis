// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException } from '@nestjs/common';
import { resolveCollectorAccess } from '@gratis-gis/shared-types';
import type { ItemShare } from '@prisma/client';

import type { AuthUser } from '../auth/auth-sync.service.js';
import type { ItemsService } from '../items/items.service.js';
import type { SharingService } from '../items/sharing.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { linkedDataCollection } from './data-collection-link.js';

/**
 * What a write through a data collection may do (`x-data-collection-id`).
 *
 * Writing a feature needs edit permission on the layer. A person a
 * collection is shared with, who has no edit permission on the layer,
 * gets a narrower grant through that collection, set by the
 * collection's owner (`collectorAccess`): add only, add and edit, or
 * add, edit and delete, on their own records or on everyone's. The
 * grant never reaches a layer the collection does not use, never
 * unfreezes a layer whose editing is off, and is only as wide as the
 * caller's own reach: their area limit, their row scope, and the
 * layer's own-rows-only policy all still apply.
 */
export type CollectionOp = 'create' | 'update' | 'delete' | 'attach';

export interface CollectionWriteGrant {
  collectionId: string;
  /** 'own' when the grant, the caller's reach or the layer limits it to own records. */
  rowScope: 'all' | 'own';
  /** Area limit from the collection's own sharing, or null. */
  geoLimit: unknown | null;
  /** The collection's own-edit window, applied to every row the grant reaches. */
  ownEditWindow: string | null | undefined;
}

export interface CollectionGrantDeps {
  prisma: Pick<PrismaService, 'item'>;
  items: Pick<ItemsService, 'get'>;
  sharing: Pick<SharingService, 'canCollectThrough' | 'collectionReach'>;
}

/**
 * The grant for one write, or null when the header does not resolve,
 * the caller may not collect through the collection, or the collection
 * does not allow this operation. Throws a clear 403 when the caller
 * may collect but the owner has switched this operation off.
 */
export async function collectionWriteGrant(
  deps: CollectionGrantDeps,
  user: AuthUser,
  dataCollectionId: string,
  dataLayerId: string,
  op: CollectionOp,
): Promise<CollectionWriteGrant | null> {
  const dc = await linkedDataCollection(
    deps.prisma as PrismaService,
    deps.items as ItemsService,
    user,
    dataCollectionId,
    dataLayerId,
  ).catch(() => null);
  if (!dc) return null;
  const shares = ((dc.item as { shares?: ItemShare[] }).shares ?? []) as ItemShare[];
  if (!deps.sharing.canCollectThrough(user, dc.item, shares)) return null;
  const access = resolveCollectorAccess(dc.item.data as { collectorAccess?: unknown } | null);
  if (op === 'update' && !access.canEdit) {
    throw new ForbiddenException('This collection lets people add records but not change them.');
  }
  if (op === 'delete' && !access.canDelete) {
    throw new ForbiddenException('This collection does not let people delete records.');
  }
  const reach = await deps.sharing.collectionReach(user, dc.item, shares);
  // Adding a photo to a record is part of adding it, so an add-only
  // collection allows it on the caller's own records.
  const addOnlyAttach = op === 'attach' && !access.canEdit;
  const rowScope: 'all' | 'own' =
    access.rows === 'own' || reach.rowScope === 'own' || addOnlyAttach ? 'own' : 'all';
  return {
    collectionId: dc.id,
    rowScope,
    geoLimit: reach.geoLimit,
    ownEditWindow: dc.ownEditWindow,
  };
}
