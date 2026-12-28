// SPDX-License-Identifier: AGPL-3.0-or-later

import type { PrismaService } from '../prisma/prisma.service';

/**
 * The data collections whose map is `mapId`: how many there are in the organization, and the titles of up to ten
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
    select: { id: true },
  });
  if (rows.length === 0) return { count: 0, collections: [] };
  const collections = await prisma.item.findMany({
    where: { id: { in: rows.map((r) => r.id) }, orgId, deletedAt: null, ...visible },
    select: { id: true, title: true },
    orderBy: { title: 'asc' },
    take: 10,
  });
  return { count: rows.length, collections };
}
