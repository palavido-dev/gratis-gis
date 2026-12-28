// SPDX-License-Identifier: AGPL-3.0-or-later

import { collectionUsesLayerMarks } from '../data-layer/collection-provenance.js';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * The data collections that follow the marks of the map `mapId`: how many there are in the organization, and the titles of up to ten
 * the caller may see. The map editor uses it to name the collections whose crews feel an edit to a layer's
 * "Editable in field deployments" switch, or the removal of that layer.
 */
export async function collectionsUsingMap(
  prisma: Pick<PrismaService, 'item'>,
  visible: Record<string, unknown>,
  orgId: string,
  mapId: string,
): Promise<{ count: number; collections: Array<{ id: string; title: string }> }> {
  const rows = await prisma.item.findMany({
    where: {
      orgId,
      type: 'data_collection',
      deletedAt: null,
      data: { path: ['mapId'], equals: mapId },
    },
    select: { id: true, data: true },
  });
  // Only collections that follow the map's marks feel a change to a layer's switch.
  const following = rows.filter((r) => collectionUsesLayerMarks(r.data));
  if (following.length === 0) return { count: 0, collections: [] };
  const collections = await prisma.item.findMany({
    where: { id: { in: following.map((r) => r.id) }, orgId, deletedAt: null, ...visible },
    select: { id: true, title: true },
    orderBy: { title: 'asc' },
    take: 10,
  });
  return { count: following.length, collections };
}
