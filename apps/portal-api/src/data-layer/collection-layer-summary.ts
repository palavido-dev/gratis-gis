// SPDX-License-Identifier: AGPL-3.0-or-later
import { resolveCollectorAccess } from '@gratis-gis/shared-types';

import type { PrismaService } from '../prisma/prisma.service.js';
import { collectionUsesLayerMarks, collectorMapLayers, mapLayerRef } from './collection-provenance.js';
import { mapLayerTicks } from './map-editable-stamp.js';

/**
 * What a data collection does on one layer, for the owner to read:
 * - `crews`: crews can collect here with the right the owner lends.
 * - `view-only`: the map draws the layer and does not mark it editable, so nothing is written through the collection.
 * - `retick`: the map marks it editable, but the mark has no name and the collection holds no record of the layer; ticking it again on the map lends it.
 * - `waiting`: a layer the map drew after the settings were saved; the owner confirms the settings to lend it.
 * - `own`: the collection lends nothing; people collect here only with their own edit access to the layer.
 */
export type LayerAccessState = 'crews' | 'view-only' | 'retick' | 'waiting' | 'own';

export interface LayerAccessRow {
  ref: string;
  title: string;
  state: LayerAccessState;
  /** People and groups with their own edit (or admin) share on the data layer. They keep it whatever the collection says. */
  ownEditors: number;
  /** The layer draws shapes (points, lines or polygons), not a table. */
  shape: boolean;
}

export interface LayerAccessSummary {
  rows: LayerAccessRow[];
  /** Layers the viewer cannot open: counted, never named. */
  hidden: number;
  /** Some layer of the collection draws shapes. True when a layer the viewer cannot open might. */
  hasShape: boolean;
}

/**
 * The collection's layers and what crews can do on each, computed from the same facts the write check reads:
 * the map's marks, the record of layers the settings were saved with, and what the collection lends. It
 * only reads. Layers the viewer cannot open are counted in `hidden`.
 */
export async function collectionLayerSummary(
  prisma: Pick<PrismaService, 'item' | 'itemShare'>,
  item: { data: unknown; orgId: string },
  canOpen: (itemId: string) => Promise<boolean>,
): Promise<LayerAccessSummary> {
  const data = (item.data ?? null) as { mapId?: unknown; targets?: unknown } | null;
  const lends = resolveCollectorAccess(data as { collectorAccess?: unknown } | null).canAdd;
  const recorded = collectorMapLayers(data);
  const marked = collectionUsesLayerMarks(data);
  let refs: string[] = [];
  const ticks = new Map<string, { ticked: boolean; setBy: string | null }>();
  if (typeof data?.mapId === 'string' && data.mapId.length > 0) {
    const map = await prisma.item.findFirst({ where: { id: data.mapId, orgId: item.orgId }, select: { data: true } });
    if (map) for (const [ref, v] of mapLayerTicks(map.data)) ticks.set(ref, v);
    refs = [...ticks.keys()];
  } else if (Array.isArray(data?.targets)) {
    refs = data.targets.flatMap((t) => {
      const o = t as { dataLayerId?: unknown; layerKey?: unknown } | null;
      return typeof o?.dataLayerId === 'string' ? [mapLayerRef(o.dataLayerId, typeof o.layerKey === 'string' ? o.layerKey : undefined)] : [];
    });
  }
  if (refs.length === 0) return { rows: [], hidden: 0, hasShape: false };

  const stateOf = (ref: string): LayerAccessState => {
    if (!lends) return 'own';
    if (ticks.size === 0) return 'crews'; // form first: the targets are the layers
    const tick = ticks.get(ref);
    if (marked) {
      if (!tick?.ticked) return 'view-only';
      return tick.setBy || recorded?.includes(ref) ? 'crews' : 'retick';
    }
    return recorded?.includes(ref) ? 'crews' : 'waiting';
  };

  const ids = [...new Set(refs.map((r) => r.split('|')[0]!))];
  const openable = new Set<string>();
  for (const id of ids) if (await canOpen(id)) openable.add(id);
  const [titles, shares] = await Promise.all([
    prisma.item.findMany({ where: { id: { in: [...openable] }, orgId: item.orgId }, select: { id: true, title: true, data: true } }),
    prisma.itemShare.findMany({
      where: { itemId: { in: [...openable] }, permission: { in: ['edit', 'admin'] } },
      select: { itemId: true, principalType: true, principalId: true },
    }),
  ]);
  const titleOf = new Map(titles.map((r) => [r.id, r.title]));
  const shapeOf = (id: string, key: string | undefined): boolean => {
    const subs = ((titles.find((r) => r.id === id)?.data as { layers?: unknown } | null)?.layers ?? []) as Array<{
      id?: unknown;
      geometryType?: unknown;
      parentLayerId?: unknown;
    }>;
    const drawsShape = (l: { geometryType?: unknown }) => typeof l.geometryType === 'string' && l.geometryType.length > 0;
    if (key) return subs.some((l) => l.id === key && drawsShape(l));
    return subs.some((l) => l.parentLayerId === undefined && drawsShape(l));
  };
  const editors = new Map<string, Set<string>>();
  for (const s of shares) {
    const set = editors.get(s.itemId) ?? new Set<string>();
    set.add(`${s.principalType}:${s.principalId}`);
    editors.set(s.itemId, set);
  }
  const rows: LayerAccessRow[] = [];
  let hidden = 0;
  for (const ref of refs.sort()) {
    const [id, key] = ref.split('|') as [string, string | undefined];
    const base = titleOf.get(id);
    if (!openable.has(id) || base === undefined) {
      hidden += 1;
      continue;
    }
    rows.push({ ref, title: key ? `${base} (${key})` : base, state: stateOf(ref), ownEditors: editors.get(id)?.size ?? 0, shape: shapeOf(id, key) });
  }
  return { rows, hidden, hasShape: hidden > 0 || rows.some((r) => r.shape) };
}
