// SPDX-License-Identifier: AGPL-3.0-or-later
import { resolveCollectorAccess } from '@gratis-gis/shared-types';

import type { PrismaService } from '../prisma/prisma.service.js';
import { collectorAccessSetBy, collectorMapLayers, mapDataLayerRefs } from './collection-provenance.js';

/**
 * Whether collecting through a data collection is switched off for what the
 * server can see cheaply: the collection grants collectors something, and
 * either its map has no record of the layers it drew (saved before the
 * record existed, or imported without its map) or the person recorded as
 * having set it up is no longer in the organization or has been deleted. Saving the settings
 * again clears both. A setter who is still here but can no longer edit a
 * layer is only found when a collector writes, so it is not reported here.
 */
export async function collectingSwitchedOff(
  prisma: Pick<PrismaService, 'user'>,
  item: { data: unknown; ownerId: string; orgId: string },
): Promise<boolean> {
  const data = (item.data ?? null) as { mapId?: unknown; collectorAccess?: unknown } | null;
  const access = resolveCollectorAccess(data);
  if (!access.canAdd && !access.canEdit && !access.canDelete) return false;
  if (typeof data?.mapId === 'string' && data.mapId.length > 0 && !collectorMapLayers(data)) return true;
  const setter = collectorAccessSetBy(data);
  if (setter && setter !== item.ownerId) {
    const row = await prisma.user.findFirst({ where: { id: setter, orgId: item.orgId, deletedAt: null }, select: { id: true } });
    if (!row) return true;
  }
  return false;
}

/**
 * How many data layers the collection's map draws now that its recorded layers do not include. Collectors
 * cannot use them until the owner saves the collection's settings. Zero when the collection has no map or
 * no record (that case is reported as switched off).
 */
export async function collectorLayersWaiting(
  prisma: Pick<PrismaService, 'item'>,
  item: { data: unknown; orgId: string },
): Promise<number> {
  const data = (item.data ?? null) as { mapId?: unknown } | null;
  const recorded = collectorMapLayers(data);
  if (typeof data?.mapId !== 'string' || data.mapId.length === 0 || !recorded) return 0;
  const map = await prisma.item.findFirst({ where: { id: data.mapId, orgId: item.orgId }, select: { data: true } });
  if (!map) return 0;
  const known = new Set(recorded);
  return mapDataLayerRefs(map.data).filter((ref) => !known.has(ref)).length;
}
