// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service.js';
import { mapDataLayerRefs, mapLayerRef } from './collection-provenance.js';

/** One layer key that two or more layers of a collection share, with the form saved under it. */
export interface SharedFormKeyRow {
  collectionId: string;
  title: string;
  ownerId: string;
  /** The layer key (sublayer id) the layers have in common. */
  layerKey: string;
  /** The form saved under that key, which every layer with the key shows today. */
  formItemId: string;
  /** The layers (`itemId|layerKey`) that share it. */
  layers: string[];
  /** Layers among them that have their own entry in `layerForms`, so they no longer follow the shared one. */
  withOwnEntry: string[];
}

/**
 * The layer keys a collection's layers share where the collection has a form saved under that key. Only reads
 * the collection's own data and its map's layer list.
 */
export function sharedFormKeys(
  data: unknown,
  mapData: unknown | null,
): Array<Omit<SharedFormKeyRow, 'collectionId' | 'title' | 'ownerId'>> {
  const d = (data ?? {}) as {
    mapId?: unknown;
    targets?: unknown;
    formBindings?: Record<string, { formItemId?: unknown }>;
    layerForms?: Record<string, unknown>;
  };
  const refs =
    typeof d.mapId === 'string' && d.mapId.length > 0
      ? mapData === null
        ? []
        : mapDataLayerRefs(mapData)
      : (Array.isArray(d.targets) ? d.targets : []).flatMap((t) => {
          const o = t as { dataLayerId?: unknown; layerKey?: unknown } | null;
          return typeof o?.dataLayerId === 'string'
            ? [mapLayerRef(o.dataLayerId, typeof o.layerKey === 'string' ? o.layerKey : undefined)]
            : [];
        });
  const byKey = new Map<string, Set<string>>();
  for (const ref of refs) {
    const key = ref.split('|')[1] ?? '';
    if (!key) continue;
    const set = byKey.get(key) ?? new Set<string>();
    set.add(ref);
    byKey.set(key, set);
  }
  const out: Array<Omit<SharedFormKeyRow, 'collectionId' | 'title' | 'ownerId'>> = [];
  for (const [layerKey, set] of byKey) {
    if (set.size < 2) continue;
    const formItemId = d.formBindings?.[layerKey]?.formItemId;
    if (typeof formItemId !== 'string' || formItemId.length === 0) continue;
    const layers = [...set].sort();
    out.push({
      layerKey,
      formItemId,
      layers,
      withOwnEntry: layers.filter((r) => d.layerForms?.[r] !== undefined),
    });
  }
  return out;
}

/** Lists the collections where two or more layers share one saved form, for each organization. Only reads. */
@Injectable()
export class CollectionSharedFormKeyReportService {
  constructor(private readonly prisma: PrismaService) {}

  /** Run inside the organization's tenant context. */
  async report(orgId: string): Promise<SharedFormKeyRow[]> {
    const collections = await this.prisma.item.findMany({
      where: { orgId, type: 'data_collection', deletedAt: null },
      select: { id: true, title: true, ownerId: true, data: true },
      orderBy: { updatedAt: 'desc' },
    });
    const out: SharedFormKeyRow[] = [];
    for (const c of collections) {
      const mapId = (c.data as { mapId?: unknown } | null)?.mapId;
      const map =
        typeof mapId === 'string' && mapId.length > 0
          ? await this.prisma.item.findFirst({
              where: { id: mapId, orgId, type: 'map' },
              select: { data: true },
            })
          : null;
      for (const row of sharedFormKeys(c.data, map ? map.data : null)) {
        out.push({ collectionId: c.id, title: c.title, ownerId: c.ownerId, ...row });
      }
    }
    return out;
  }
}
