// SPDX-License-Identifier: AGPL-3.0-or-later
import { isFormSubmissionsTable } from './form-submissions-table.js';
import { ForbiddenException, NotFoundException } from '@nestjs/common';

import { FORM_TABLE_ADD_ONLY, tableHiddenByAreaLimit, tableParentClipFor, type TableParentReader } from './layer-access.js';
import { CLOSED_GEO_LIMIT } from '../common/closed-geo-limit.js';
import type { CollectionWriteGrant } from './collection-grant.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import type { DataLayerEngine } from '../engine/data-layer.js';
import type { ItemsService } from '../items/items.service.js';
import {
  featureScopeFilter,
  isScopeLimited,
  type FeatureScopeFilter,
  type SharingService,
} from '../items/sharing.service.js';

/**
 * What a caller may reach on a layer's attachments: the same feature
 * scope (own rows, geo limit) the feature routes apply. An
 * attachment belongs to a feature, so it is visible exactly when its
 * feature is.
 */
export interface AttachmentAccess {
  shareScope: FeatureScopeFilter;
  /** True when shareScope narrows the caller at all. */
  limited: boolean;
  isTable: boolean;
  /**
   * Set for a table under an area limit: its rows (and their attachments)
   * are reachable when the row's `column` holds one of these parent ids.
   */
  parentClip?: { column: string; parentIds: string[] };
  /** Set when the change is allowed only through a data collection's sharing. */
  viaCollection?: CollectionWriteGrant;
}

/**
 * Verify the item exists, is a v3 data_layer with this layer in
 * its schema, and the caller has the right permission level.
 * #224: list/download uses canDownload (not mere canRead);
 * writes also honour attachmentsEnabled on the sublayer.
 */
export async function assertAttachmentAccess(
  items: ItemsService,
  sharing: SharingService,
  user: AuthUser,
  itemId: string,
  layerId: string,
  mode: 'download' | 'write' | 'remove',
  /** Reads parents inside the area. Without it a table under an area limit is not found. */
  readParents?: TableParentReader,
  /**
   * Write or remove only: lets a person a data collection is shared
   * with change attachments within what its owner allows. Returns the
   * grant, or null when there is none.
   */
  viaCollection?: () => Promise<CollectionWriteGrant | null>,
): Promise<AttachmentAccess> {
  let item: Awaited<ReturnType<ItemsService['get']>>;
  let viaCollectorView = false;
  try {
    item = await items.get(user, itemId);
  } catch (err) {
    // A photo on a record added to a form's own Submissions table through a collection.
    // An add (with its grant), or a read of the caller's own photos on that table.
    if (!(err instanceof NotFoundException)) throw err;
    const view = await items.getFormTableForCollector?.(user, itemId);
    if (!view) throw err;
    // Removing a photo from a form's own table is refused in words, not as not-found.
    if (!(mode === 'download' || (mode === 'write' && viaCollection))) throw new ForbiddenException(FORM_TABLE_ADD_ONLY);
    item = view as unknown as typeof item;
    viaCollectorView = true;
  }
  if (item.type !== 'data_layer') {
    throw new NotFoundException('Not a data_layer item');
  }
  const data = item.data as {
    version?: number;
    layers?: Array<{
      id: string;
      attachmentsEnabled?: boolean;
      editingEnabled?: boolean;
      editingPolicy?: 'all-rows' | 'own-rows-only';
      geometryType?: string | null;
      parentLayerId?: string;
      parentFkColumn?: string;
    }>;
  } | null;
  if (data?.version !== 3) {
    throw new NotFoundException(
      'Attachments are supported on v3 feature-services only',
    );
  }
  const layer = (data.layers ?? []).find((l) => l.id === layerId);
  if (!layer) {
    throw new NotFoundException(
      `Layer ${layerId} is not part of this item's schema`,
    );
  }
  let grant: CollectionWriteGrant | null = null;
  if (mode === 'write' || mode === 'remove') {
    // Removing stays open while attachments are off, so people can
    // still clean up; only adding is blocked.
    if (mode === 'write' && layer.attachmentsEnabled === false) {
      throw new ForbiddenException(
        'Attachments are disabled on this layer',
      );
    }
    if (viaCollectorView) {
      if (!isFormSubmissionsTable(item, layer)) throw new NotFoundException('Item not found');
      grant = await viaCollection!();
      if (!grant) throw new NotFoundException('Item not found');
    } else {
      try {
        await items.assertCanEditData(user, itemId);
      } catch (err) {
        if (!(err instanceof ForbiddenException) || !viaCollection) throw err;
        grant = await viaCollection();
        if (!grant) throw err;
      }
    }
    // A frozen layer takes no attachment changes from share holders.
    try {
      items.assertLayerEditingEnabled(user, item, layer);
    } catch (err) {
      // Adding a photo to a record added through a collection into a
      // form's own Submissions table. Removing stays frozen.
      if (!(err instanceof ForbiddenException) || mode !== 'write' || !isFormSubmissionsTable(item, layer)) throw err;
      grant = grant ?? (viaCollection ? await viaCollection() : null);
      if (!grant) throw err;
    }
  }
  const shares = (
    item as { shares?: Parameters<SharingService['canDownload']>[2] }
  ).shares ?? [];
  // download: same tier as CSV / GeoParquet (#224).
  if (viaCollectorView && mode === 'download' && !isFormSubmissionsTable(item, layer)) {
    throw new NotFoundException('Item not found');
  }
  if (mode === 'download' && !viaCollectorView && !sharing.canDownload(user, item, shares)) {
    throw new ForbiddenException(
      'Download permission is required to access attachments',
    );
  }
  let scope = await sharing.featureScopeFor(user, item, shares, {
    action: mode === 'download' || grant ? 'read' : 'edit',
    layerPolicy: layer.editingPolicy ?? 'all-rows',
  });
  // A collector who cannot open the layer reaches only their own rows' photos.
  if (viaCollectorView) scope = { ...scope, rowScope: 'own' };
  if (grant) {
    // Same composition as resolveV3LayerAccess: the caller's own reach,
    // narrowed by the collection's sharing and settings.
    scope = {
      ...scope,
      geoLimit:
        scope.geoLimit && grant.geoLimit ? CLOSED_GEO_LIMIT : (scope.geoLimit ?? grant.geoLimit),
      rowScope: scope.rowScope === 'own' || grant.rowScope === 'own' ? 'own' : 'all',
    };
  }
  // A table cannot be clipped to an area, so its rows' attachments are
  // not reachable under an area limit either.
  let parentClip: { column: string; parentIds: string[] } | undefined;
  if (mode === 'download' && tableHiddenByAreaLimit(layer.geometryType, scope.geoLimit)) {
    const clip = readParents
      ? await tableParentClipFor(readParents, itemId, data.layers ?? [], layer, scope.geoLimit)
      : null;
    if (!clip) throw new NotFoundException(`Layer ${layerId} is not part of this item's schema`);
    parentClip = clip;
  }
  return {
    ...(parentClip ? { parentClip } : {}),
    shareScope: featureScopeFilter(scope),
    limited: isScopeLimited(scope),
    isTable: layer.geometryType === null,
    ...(grant ? { viaCollection: grant } : {}),
  };
}

/** Batch size for the visibility lookup; keeps the ANY() list small. */
const VISIBLE_CHUNK = 500;

/**
 * The subset of `featureIds` the caller can reach under `access`.
 * Ids that are not uuids, do not exist, or fall outside the caller's
 * own-rows or geo limit are left out.
 */
export async function visibleFeatureIds(
  engine: DataLayerEngine,
  itemId: string,
  layerId: string,
  featureIds: readonly string[],
  access: Pick<AttachmentAccess, 'shareScope' | 'isTable' | 'parentClip'>,
): Promise<Set<string>> {
  const out = new Set<string>();
  const ids = Array.from(new Set(featureIds)).filter((id) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id),
  );
  for (let i = 0; i < ids.length; i += VISIBLE_CHUNK) {
    const chunk = ids.slice(i, i + VISIBLE_CHUNK);
    const res = await engine.listFeatures({
      itemId,
      layerId,
      entityIds: chunk,
      ...access.shareScope,
      ...(access.isTable ? { isTable: true } : {}),
      ...(access.parentClip
        ? { parentFkAnyFilter: { column: access.parentClip.column, parentIds: access.parentClip.parentIds } }
        : {}),
    });
    for (const f of res.features) out.add(String(f.id));
  }
  return out;
}

/**
 * 404 unless the caller can reach `featureId` under `access`. Skips
 * the lookup for an unscoped caller, whose reach is the whole layer.
 */
export async function assertFeatureVisible(
  engine: DataLayerEngine,
  itemId: string,
  layerId: string,
  featureId: string,
  access: AttachmentAccess,
): Promise<void> {
  if (!access.limited) return;
  const visible = await visibleFeatureIds(engine, itemId, layerId, [featureId], access);
  if (!visible.has(featureId)) {
    throw new NotFoundException('Feature not found');
  }
}
