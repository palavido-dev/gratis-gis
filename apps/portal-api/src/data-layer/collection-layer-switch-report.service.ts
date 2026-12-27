// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';
import { resolveCollectorAccess } from '@gratis-gis/shared-types';

import { PrismaService } from '../prisma/prisma.service.js';
import { collectorMapLayers, mapLayerRef } from './collection-provenance.js';

/** What the map's "Editable in field deployments" switch holds for one data layer on a map. */
export type MapSwitchValue = 'true' | 'false' | 'missing';

export interface LayerSwitchRow {
  /** `itemId|layerKey`. */
  ref: string;
  /** `true` or `false` as stored, `missing` when no entry of the layer on the map has the key. Any entry set to true wins. */
  mapSwitch: MapSwitchValue;
  /**
   * How crews can edit it through the collection today: `lent` (the collection lends the owner's right on
   * a recorded layer) or `own-rights` (a collection that lends nothing: people with their own edit right).
   */
  editableToday: 'lent' | 'own-rights' | 'no';
}

export interface LayerSwitchReportRow {
  collectionId: string;
  title: string;
  ownerId: string;
  /** The collection lends the owner's right (it has a collector access setting that grants something). */
  lends: boolean;
  mapId: string;
  /** False when the map is gone or in the bin: nothing can be shown for its layers. */
  mapReadable: boolean;
  layers: LayerSwitchRow[];
}

/** The switch value of each data layer a map draws, keyed by `itemId|layerKey`. */
export function mapSwitchByRef(mapData: unknown): Map<string, MapSwitchValue> {
  const layers = (mapData as { layers?: unknown } | null)?.layers;
  const out = new Map<string, MapSwitchValue>();
  for (const l of Array.isArray(layers) ? layers : []) {
    const src = (l as { source?: { kind?: unknown; itemId?: unknown; layerKey?: unknown } } | null)?.source;
    if (src?.kind !== 'data-layer' || typeof src.itemId !== 'string') continue;
    const ref = mapLayerRef(src.itemId, typeof src.layerKey === 'string' ? src.layerKey : undefined);
    const raw = (l as { interactions?: { editingEnabled?: unknown } } | null)?.interactions?.editingEnabled;
    const value: MapSwitchValue = raw === true ? 'true' : raw === false ? 'false' : 'missing';
    const before = out.get(ref);
    // One entry ticked is enough, as the apps read it.
    if (before === undefined || value === 'true' || (value === 'false' && before === 'missing')) out.set(ref, value);
  }
  return out;
}

/**
 * Lists, for every map collection of an organization, the layers crews can edit today and what the map's
 * "Editable in field deployments" switch says for each. It only reads. The count of layers that crews edit
 * today although the map does not mark them editable says how many collections a rule that follows the map's
 * marks would change.
 */
@Injectable()
export class CollectionLayerSwitchReportService {
  constructor(private readonly prisma: PrismaService) {}

  /** Run inside the organization's tenant context. */
  async report(orgId: string): Promise<LayerSwitchReportRow[]> {
    const collections = await this.prisma.item.findMany({
      where: { orgId, type: 'data_collection', deletedAt: null },
      select: { id: true, title: true, ownerId: true, data: true },
      orderBy: { updatedAt: 'desc' },
    });
    const rows: LayerSwitchReportRow[] = [];
    for (const c of collections) {
      const data = (c.data ?? null) as { mapId?: unknown; collectorAccess?: unknown } | null;
      const mapId = data?.mapId;
      if (typeof mapId !== 'string' || mapId.length === 0) continue;
      const access = resolveCollectorAccess(data);
      const lends = access.canAdd || access.canEdit || access.canDelete;
      const map = await this.prisma.item.findFirst({
        where: { id: mapId, orgId, type: 'map' },
        select: { data: true, deletedAt: true },
      });
      const readable = !!map && map.deletedAt === null;
      const switches = readable ? mapSwitchByRef(map!.data) : new Map<string, MapSwitchValue>();
      const recorded = new Set(collectorMapLayers(data) ?? []);
      const layers: LayerSwitchRow[] = [];
      for (const [ref, mapSwitch] of switches) {
        const editableToday = lends ? (recorded.has(ref) ? 'lent' : 'no') : 'own-rights';
        layers.push({ ref, mapSwitch, editableToday });
      }
      layers.sort((a, b) => a.ref.localeCompare(b.ref));
      rows.push({ collectionId: c.id, title: c.title, ownerId: c.ownerId, lends, mapId, mapReadable: readable, layers });
    }
    return rows;
  }
}

/** Totals for the end of the report. */
export function summarizeLayerSwitchReport(rows: LayerSwitchReportRow[]): {
  collections: number;
  lending: number;
  editableLayers: number;
  editableLayersSwitchOff: number;
  collectionsWithSwitchOff: number;
} {
  let editableLayers = 0;
  let editableLayersSwitchOff = 0;
  let collectionsWithSwitchOff = 0;
  for (const r of rows) {
    const off = r.layers.filter((l) => l.editableToday !== 'no' && l.mapSwitch !== 'true');
    editableLayers += r.layers.filter((l) => l.editableToday !== 'no').length;
    editableLayersSwitchOff += off.length;
    if (off.length > 0) collectionsWithSwitchOff += 1;
  }
  return { collections: rows.length, lending: rows.filter((r) => r.lends).length, editableLayers, editableLayersSwitchOff, collectionsWithSwitchOff };
}
