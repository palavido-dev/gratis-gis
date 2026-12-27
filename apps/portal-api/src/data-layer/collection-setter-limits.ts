// SPDX-License-Identifier: AGPL-3.0-or-later
import { resolveCollectorAccess } from '@gratis-gis/shared-types';
import type { ItemShare } from '@prisma/client';

import type { AuthUser } from '../auth/auth-sync.service.js';
import type { ItemsService } from '../items/items.service.js';
import type { SharingService } from '../items/sharing.service.js';
import { collectorAccessSetBy, collectorMapLayers, mapLayerRef } from './collection-provenance.js';
import { sameArea } from './collection-grant.js';
import { CLOSED_GEO_LIMIT } from '../common/closed-geo-limit.js';
import { runAsSystem } from '../common/tenant-context.js';
import type { PrismaService } from '../prisma/prisma.service.js';

export interface SetterLimitedLayer {
  /** `itemId|layerKey`. */
  ref: string;
  limit: 'own-records' | 'area' | 'both';
}

/**
 * The shapes boundary items give, read the way a share's clip is read when a feature is written: a boundary
 * of the collection's organization (or a public one) that exists and has a geometry gives its shape, and
 * any other gives the closed limit. System work, since only the geometry is used.
 */
export async function boundaryShapes(
  prisma: Pick<PrismaService, 'item'>,
  orgId: string,
  ids: string[],
): Promise<Map<string, unknown>> {
  const out = new Map<string, unknown>();
  if (ids.length === 0) return out;
  const rows = await runAsSystem('share-boundaries', async () =>
    prisma.item.findMany({
      where: {
        id: { in: ids },
        type: 'geo_boundary',
        deletedAt: null,
        OR: [{ orgId }, { access: 'public' }],
      },
      select: { id: true, data: true },
    }),
  );
  for (const r of rows) {
    const geom = (r.data as { geometry?: unknown } | null)?.geometry;
    if (geom && typeof geom === 'object') out.set(r.id, geom);
  }
  for (const id of ids) if (!out.has(id)) out.set(id, CLOSED_GEO_LIMIT);
  return out;
}

/** The layers a collection uses, as `itemId|layerKey`: the map's recorded layers, or a form-first collection's targets. */
function usedRefs(data: unknown): string[] | null {
  const d = (data ?? null) as { mapId?: unknown; targets?: unknown } | null;
  if (typeof d?.mapId === 'string' && d.mapId.length > 0) return collectorMapLayers(data);
  if (!Array.isArray(d?.targets)) return null;
  return d.targets.flatMap((t) => {
    const o = t as { dataLayerId?: unknown; layerKey?: unknown } | null;
    return typeof o?.dataLayerId === 'string'
      ? [mapLayerRef(o.dataLayerId, typeof o.layerKey === 'string' ? o.layerKey : undefined)]
      : [];
  });
}

/**
 * Where a lending collection is narrowed because the person who last set it is not the owner and holds a
 * limited edit right: on a recorded layer, their edit right reaches only their own records or only an area.
 * Null when nothing is narrowed (the collection lends nothing, the owner set it, or the setter holds a full
 * right on every recorded layer). It only reads.
 */
export async function setterLimitsOf(
  deps: {
    items: Pick<ItemsService, 'get'>;
    sharing: Pick<SharingService, 'featureScopeFor'>;
    prisma: Pick<PrismaService, 'item'>;
    principalFor: (userId: string) => Promise<AuthUser | null>;
  },
  collection: {
    data: unknown;
    ownerId: string;
    orgId: string;
    /** The collection's own shares: an area on one of them meets the setter's area when the crew writes. */
    shares?: Array<{ geoLimit?: unknown; geoBoundaryId?: string | null }>;
  },
): Promise<{
  setterId: string;
  layers: SetterLimitedLayer[];
  /** The setter's area differs from another area that applies (the owner's, or one on the collection's shares): crews cannot write at all. */
  closes: boolean;
} | null> {
  const access = resolveCollectorAccess(collection.data as { collectorAccess?: unknown } | null);
  if (!access.canAdd) return null;
  const setterId = collectorAccessSetBy(collection.data);
  const refs = usedRefs(collection.data);
  if (!setterId || setterId === collection.ownerId || !refs || refs.length === 0) return null;
  const [owner, setter] = await Promise.all([deps.principalFor(collection.ownerId), deps.principalFor(setterId)]);
  if (!owner || !setter || owner.orgId !== collection.orgId || setter.orgId !== collection.orgId) return null;
  const layers: SetterLimitedLayer[] = [];
  let closes = false;
  const boundaryIds = [
    ...new Set((collection.shares ?? []).flatMap((sh) => (sh.geoBoundaryId && !sh.geoLimit ? [sh.geoBoundaryId] : []))),
  ];
  const shapes = await boundaryShapes(deps.prisma, collection.orgId, boundaryIds);
  const shareAreas = (collection.shares ?? []).flatMap((sh) =>
    sh.geoLimit ? [sh.geoLimit] : sh.geoBoundaryId ? [shapes.get(sh.geoBoundaryId)] : [],
  );
  const itemIds = [...new Set(refs.map((r) => r.split('|')[0] ?? ''))].filter(Boolean);
  for (const id of itemIds) {
    let item: Awaited<ReturnType<ItemsService['get']>>;
    try {
      item = await deps.items.get(owner, id);
    } catch {
      continue;
    }
    const scope = await deps.sharing.featureScopeFor(
      setter,
      item,
      ((item as { shares?: ItemShare[] }).shares ?? []) as ItemShare[],
      { action: 'edit', layerPolicy: 'all-rows' },
    );
    const own = scope.rowScope === 'own';
    const area = !!scope.geoLimit;
    if (area) {
      const ownerScope = await deps.sharing.featureScopeFor(
        owner,
        item,
        ((item as { shares?: ItemShare[] }).shares ?? []) as ItemShare[],
        { action: 'edit', layerPolicy: 'all-rows' },
      );
      if (ownerScope.geoLimit && !sameArea(ownerScope.geoLimit, scope.geoLimit)) closes = true;
      if (shareAreas.some((a) => !sameArea(a, scope.geoLimit))) closes = true;
    }
    if (!own && !area) continue;
    for (const ref of refs.filter((r) => r.startsWith(`${id}|`))) {
      layers.push({ ref, limit: own && area ? 'both' : own ? 'own-records' : 'area' });
    }
  }
  return layers.length > 0 ? { setterId, layers, closes } : null;
}
