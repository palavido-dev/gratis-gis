// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  resolveCollectorAccess,
  resolveOwnEditWindow,
} from '@gratis-gis/shared-types';
import type { ItemShare } from '@prisma/client';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { extractDependencies } from '../items/dependency-extractor.js';
import type { ItemsService } from '../items/items.service.js';
import type { SharingService } from '../items/sharing.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/** What the caller may do on one layer through a data collection. */
export interface LayerFieldAccess {
  dataLayerId: string;
  layerKey: string;
  canAdd: boolean;
  canEdit: boolean;
  canDelete: boolean;
  /** Whose records Edit and Delete reach: 'all' or only the caller's 'own'. */
  editRows: 'all' | 'own';
  /** Where the right comes from: the layer's own sharing or the collection's. */
  via: 'layer' | 'collection' | 'none';
}

export interface CollectionFieldAccess {
  collectionId: string;
  /** The collection's own-edit window (ISO 8601), null for "no edits once submitted", absent for no limit. */
  ownEditWindow?: string | null;
  layers: LayerFieldAccess[];
}

const NONE = { canAdd: false, canEdit: false, canDelete: false, editRows: 'own', via: 'none' } as const;

/**
 * The capability every field app reads instead of guessing: for each
 * layer (and related table) a collection writes to, whether the caller
 * may add, edit and delete records, and on whose records. It is worked
 * out by the same rules the write routes enforce, so an app that hides
 * Collect when `canAdd` is false never disagrees with the server.
 */
export async function collectionFieldAccess(
  deps: {
    prisma: Pick<PrismaService, 'item'>;
    items: Pick<ItemsService, 'get' | 'assertCanEdit' | 'assertLayerEditingEnabled'>;
    sharing: SharingService;
  },
  user: AuthUser,
  collectionId: string,
): Promise<CollectionFieldAccess> {
  const dc = await deps.items.get(user, collectionId);
  if (dc.type !== 'data_collection') throw new NotFoundException('Not a data_collection item');
  const dcData = dc.data as { mapId?: unknown; targets?: unknown } | null;
  const ids = new Set<string>();
  if (typeof dcData?.mapId === 'string' && dcData.mapId.length > 0) {
    const map = await deps.prisma.item.findFirst({
      where: { id: dcData.mapId },
      select: { type: true, data: true, deletedAt: true },
    });
    if (map && map.deletedAt === null && map.type === 'map') {
      for (const id of extractDependencies({ type: 'map', data: map.data }).itemIds) ids.add(id);
    }
  } else if (Array.isArray(dcData?.targets)) {
    for (const t of dcData.targets) {
      const id = (t as { dataLayerId?: unknown } | null)?.dataLayerId;
      if (typeof id === 'string') ids.add(id);
    }
  }

  const dcShares = ((dc as { shares?: ItemShare[] }).shares ?? []) as ItemShare[];
  const collects = deps.sharing.canCollectThrough(user, dc, dcShares);
  const setting = resolveCollectorAccess(dc.data as { collectorAccess?: unknown } | null);
  const reach = collects ? await deps.sharing.collectionReach(user, dc, dcShares) : null;
  const window = resolveOwnEditWindow(dc.data as { ownEditWindow?: unknown } | null);

  const layers: LayerFieldAccess[] = [];
  for (const id of ids) {
    let item: Awaited<ReturnType<ItemsService['get']>>;
    try {
      item = await deps.items.get(user, id);
    } catch {
      continue;
    }
    const data = item.data as {
      version?: number;
      layers?: Array<{ id: string; editingEnabled?: boolean; editingPolicy?: string }>;
    } | null;
    if (item.type !== 'data_layer' || data?.version !== 3) continue;
    let layerEdit = true;
    try {
      await deps.items.assertCanEdit(user, id);
    } catch (err) {
      if (!(err instanceof ForbiddenException)) throw err;
      layerEdit = false;
    }
    const shares = ((item as { shares?: ItemShare[] }).shares ?? []) as ItemShare[];
    for (const l of data.layers ?? []) {
      let frozen = false;
      try {
        deps.items.assertLayerEditingEnabled(user, item, l);
      } catch {
        frozen = true;
      }
      if (frozen) {
        layers.push({ dataLayerId: id, layerKey: l.id, ...NONE });
        continue;
      }
      const policy = l.editingPolicy === 'own-rows-only' ? 'own-rows-only' : 'all-rows';
      if (layerEdit) {
        const scope = await deps.sharing.featureScopeFor(user, item, shares, { action: 'edit', layerPolicy: policy });
        layers.push({
          dataLayerId: id,
          layerKey: l.id,
          canAdd: true,
          canEdit: true,
          canDelete: true,
          editRows: scope.rowScope,
          via: 'layer',
        });
        continue;
      }
      if (!reach) {
        layers.push({ dataLayerId: id, layerKey: l.id, ...NONE });
        continue;
      }
      const own = await deps.sharing.featureScopeFor(user, item, shares, { action: 'read', layerPolicy: policy });
      const bothAreas = own.geoLimit && reach.geoLimit;
      layers.push({
        dataLayerId: id,
        layerKey: l.id,
        // Two different areas close the grant, as on the write routes.
        canAdd: !bothAreas,
        canEdit: !bothAreas && setting.canEdit,
        canDelete: !bothAreas && setting.canDelete,
        editRows: setting.rows === 'own' || reach.rowScope === 'own' || own.rowScope === 'own' ? 'own' : 'all',
        via: 'collection',
      });
    }
  }
  return {
    collectionId: dc.id,
    ...(window !== undefined ? { ownEditWindow: window } : {}),
    layers,
  };
}
