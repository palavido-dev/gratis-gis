// SPDX-License-Identifier: AGPL-3.0-or-later
import type { AuthUser } from '../auth/auth-sync.service.js';
import {
  collectionRequiredAccuracy,
  resolveOwnEditWindow,
} from '@gratis-gis/shared-types';
import { extractDependencies } from '../items/dependency-extractor.js';
import type { ItemsService } from '../items/items.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * Resolve the `x-data-collection-id` header on a feature append.
 *
 * The header only decides who gets a "feature created" notification,
 * but it comes from the client. Trusting it let any editor of any
 * layer make the server notify (and email) the owner of an arbitrary
 * data_collection, with text taken from the posted properties. It is
 * honoured only when the caller can read the data_collection and the
 * data_collection's map (or, for a form-first collection, its target list) shows the layer being written.
 *
 * The same header carries the deployment's own-edit window on edits and
 * deletes, which is why the result includes it.
 */
/** The only part of Prisma these lookups use. */
export type ItemFinder = { item: Pick<PrismaService['item'], 'findFirst'> };

export async function linkedDataCollection(
  prisma: ItemFinder,
  items: Pick<ItemsService, 'get'>,
  user: AuthUser,
  dataCollectionId: string,
  dataLayerId: string,
): Promise<{
  id: string;
  title: string;
  ownerId: string;
  /** The collection's own-edit window: an ISO 8601 duration, null
   *  when a collector may not edit a record once submitted, or
   *  undefined when there is no limit (the default). */
  ownEditWindow: string | null | undefined;
  /** The collection's GPS accuracy requirement in metres, or null. */
  requiredAccuracyM: number | null;
  /** The collection item as read for the caller, shares included. */
  item: Awaited<ReturnType<ItemsService['get']>>;
} | null> {
  let dc: Awaited<ReturnType<ItemsService['get']>>;
  try {
    // Applies canRead and hides items the caller cannot see.
    dc = await items.get(user, dataCollectionId);
  } catch {
    return null;
  }
  if (dc.type !== 'data_collection') return null;
  const dcData = dc.data as { mapId?: unknown; targets?: unknown } | null;
  const mapId = dcData?.mapId;
  if (typeof mapId === 'string' && mapId.length > 0) {
    const map = await prisma.item.findFirst({
      where: { id: mapId, orgId: dc.orgId },
      select: { type: true, data: true, deletedAt: true },
    });
    if (!map || map.deletedAt !== null || map.type !== 'map') return null;
    const deps = extractDependencies({ type: 'map', data: map.data });
    if (!deps.itemIds.includes(dataLayerId)) return null;
  } else {
    // A form-first collection has no map; its own target list is the
    // set of layers it may write to.
    const targets = Array.isArray(dcData?.targets) ? dcData.targets : [];
    const listed = targets.some(
      (tg) => (tg as { dataLayerId?: unknown } | null)?.dataLayerId === dataLayerId,
    );
    if (!listed) return null;
  }
  return {
    item: dc,
    id: dc.id,
    title: dc.title,
    ownerId: dc.ownerId,
    ownEditWindow: resolveOwnEditWindow(
      dc.data as { ownEditWindow?: unknown } | null,
    ),
    requiredAccuracyM: collectionRequiredAccuracy(
      dc.data as Parameters<typeof collectionRequiredAccuracy>[0],
    ),
  };
}
