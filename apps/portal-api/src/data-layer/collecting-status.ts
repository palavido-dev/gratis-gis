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
  return (await waitingLayerRefs(prisma, item)).length;
}

/** The waiting layers as `itemId|layerKey` references, sorted. */
async function waitingLayerRefs(
  prisma: Pick<PrismaService, 'item'>,
  item: { data: unknown; orgId: string },
): Promise<string[]> {
  const data = (item.data ?? null) as { mapId?: unknown } | null;
  const recorded = collectorMapLayers(data);
  if (typeof data?.mapId !== 'string' || data.mapId.length === 0 || !recorded) return [];
  const map = await prisma.item.findFirst({ where: { id: data.mapId, orgId: item.orgId }, select: { data: true } });
  if (!map) return [];
  const known = new Set(recorded);
  return mapDataLayerRefs(map.data).filter((ref) => !known.has(ref));
}

/**
 * The waiting layers for the owner to review. Each one the viewer can open comes with a name (the data
 * layer item's title, and the layer key when it has one) and the reference a confirm sends back. Layers
 * the viewer cannot open are only counted in `hidden`: no title is returned and they are not offered for
 * approval. A collection with no record of its layers lists every layer its map draws when
 * `allIfUnrecorded` is set, so turning it on takes one step.
 */
export async function collectorLayersWaitingList(
  prisma: Pick<PrismaService, 'item'>,
  item: { data: unknown; orgId: string },
  canOpen: (itemId: string) => Promise<boolean>,
  allIfUnrecorded = false,
): Promise<{ layers: { ref: string; title: string }[]; hidden: number }> {
  const data = (item.data ?? null) as { mapId?: unknown } | null;
  let refs = await waitingLayerRefs(prisma, item);
  if (allIfUnrecorded && !collectorMapLayers(data) && typeof data?.mapId === 'string' && data.mapId.length > 0) {
    const map = await prisma.item.findFirst({ where: { id: data.mapId, orgId: item.orgId }, select: { data: true } });
    refs = map ? mapDataLayerRefs(map.data) : [];
  }
  if (refs.length === 0) return { layers: [], hidden: 0 };
  const ids = [...new Set(refs.map((r) => r.split('|')[0]!))];
  const openable = new Set<string>();
  for (const id of ids) if (await canOpen(id)) openable.add(id);
  const rows = await prisma.item.findMany({
    where: { id: { in: [...openable] }, orgId: item.orgId },
    select: { id: true, title: true },
  });
  const titles = new Map(rows.map((r) => [r.id, r.title]));
  const layers: { ref: string; title: string }[] = [];
  let hidden = 0;
  for (const ref of refs) {
    const [id, key] = ref.split('|') as [string, string | undefined];
    const base = titles.get(id);
    if (!openable.has(id) || base === undefined) hidden += 1;
    else layers.push({ ref, title: key ? `${base} (${key})` : base });
  }
  return { layers, hidden };
}
