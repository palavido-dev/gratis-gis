// SPDX-License-Identifier: AGPL-3.0-or-later
import { resolveCollectorAccess } from '@gratis-gis/shared-types';

import {
  combineAreas,
  collectionLendBasis,
  type CollectionGrantDeps,
  type LendBasis,
} from './collection-grant.js';
import { isClosedGeoLimit } from '../common/closed-geo-limit.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import {
  collectionUsesLayerMarks,
  collectorMapLayers,
  mapLayerRef,
} from './collection-provenance.js';
import { mapLayerTicks } from './map-editable-stamp.js';
import { collectionMapGone } from './collection-grant.js';

/**
 * What a data collection does on one layer, for the owner to read:
 * - `crews`: crews can collect here with the right the owner lends.
 * - `view-only`: the map draws the layer and does not mark it editable, so nothing is written through the collection.
 * - `retick`: the map marks it editable, but the mark has no name and the collection holds no record of the layer; ticking it again on the map lends it.
 * - `waiting`: a layer the map drew after the settings were saved; the owner confirms the settings to lend it.
 * - `own`: the collection lends nothing; people collect here only with their own edit access to the layer.
 */
export type LayerAccessState = 'crews' | 'view-only' | 'retick' | 'waiting' | 'own' | 'paused';

/**
 * Why a layer the collection lends is paused, and who can put it right:
 * - `owner`: the collection's owner cannot edit the layer now (the layer's managers can give them edit access).
 * - `settings`: the person who set up collecting cannot edit the layer now (the owner saves the settings again).
 * - `marker`: the person who marked the layer editable on the map cannot edit it now (mark it again on the map).
 * - `area`: the owner and the people who set it up hold different edit areas on the layer, so no area is lent.
 * - `editing-off`: editing is turned off on the layer (its managers turn it on).
 * - `unavailable`: the layer is not one collections can write to, or the map no longer covers it.
 */
export type LayerPause = 'owner' | 'settings' | 'marker' | 'area' | 'editing-off' | 'unavailable' | 'map';

export interface LayerAccessRow {
  ref: string;
  title: string;
  state: LayerAccessState;
  /** Set when `state` is `paused`. */
  pause?: LayerPause;
  /** People and groups with their own edit (or admin) share on the data layer. They keep it whatever the collection says.
   *  Only counted for layers the viewer manages, since share lists go to managers only. */
  ownEditors?: number;
  /** The layer draws shapes (points, lines or polygons), not a table. */
  shape: boolean;
}

export interface LayerAccessSummary {
  rows: LayerAccessRow[];
  /** Layers the viewer cannot open: counted, never named. */
  hidden: number;
  /** Some layer of the collection draws shapes. True when a layer the viewer cannot open might. */
  hasShape: boolean;
  /** The collection follows its map's marks and the map is deleted or its owner cannot open it: crews can only view. */
  mapGone?: boolean;
}

/**
 * The collection's layers and what crews can do on each, computed from the same facts the write check reads:
 * the map's marks, the record of layers the settings were saved with, and what the collection lends. It
 * only reads. Layers the viewer cannot open are counted in `hidden`.
 */
export async function collectionLayerSummary(
  deps: CollectionGrantDeps & { prisma: Pick<PrismaService, 'item' | 'itemShare'> },
  item: { id: string; data: unknown; orgId: string; ownerId: string },
  canOpen: (itemId: string) => Promise<boolean>,
  canManageLayer: (itemId: string) => Promise<boolean>,
): Promise<LayerAccessSummary> {
  const prisma = deps.prisma;
  const data = (item.data ?? null) as { mapId?: unknown; targets?: unknown } | null;
  const lends = resolveCollectorAccess(data as { collectorAccess?: unknown } | null).canAdd;
  const recorded = collectorMapLayers(data);
  const marked = collectionUsesLayerMarks(data);
  let refs: string[] = [];
  let mapGone = false;
  const ticks = new Map<string, { ticked: boolean; setBy: string | null }>();
  const fromTargets = !(typeof data?.mapId === 'string' && data.mapId.length > 0);
  if (!fromTargets) {
    const map = await prisma.item.findFirst({
      where: { id: data!.mapId as string, orgId: item.orgId },
      select: { data: true, deletedAt: true },
    });
    if (marked && lends) {
      const owner = await deps.principalFor(item.ownerId);
      mapGone = !!owner && (await collectionMapGone(deps, owner, data!.mapId as string, map));
    }
    if (map && !mapGone) for (const [ref, v] of mapLayerTicks(map.data)) ticks.set(ref, v);
    refs = mapGone ? (recorded ?? []) : [...ticks.keys()];
  } else if (Array.isArray(data?.targets)) {
    refs = data.targets.flatMap((t) => {
      const o = t as { dataLayerId?: unknown; layerKey?: unknown } | null;
      return typeof o?.dataLayerId === 'string'
        ? [mapLayerRef(o.dataLayerId, typeof o.layerKey === 'string' ? o.layerKey : undefined)]
        : [];
    });
  }
  if (refs.length === 0) return { rows: [], hidden: 0, hasShape: false, ...(mapGone ? { mapGone } : {}) };

  const baseState = (ref: string): LayerAccessState => {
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
  const openChecks = await Promise.all(ids.map(async (id) => [id, await canOpen(id)] as const));
  const openable = new Set(openChecks.filter(([, ok]) => ok).map(([id]) => id));
  const manageChecks = await Promise.all(
    [...openable].map(async (id) => [id, await canManageLayer(id)] as const),
  );
  const managed = new Set(manageChecks.filter(([, ok]) => ok).map(([id]) => id));
  const [titles, shares] = await Promise.all([
    prisma.item.findMany({
      where: { id: { in: [...openable] }, orgId: item.orgId },
      select: { id: true, title: true, data: true },
    }),
    prisma.itemShare.findMany({
      where: { itemId: { in: [...managed] }, permission: { in: ['edit', 'admin'] } },
      select: { itemId: true, principalType: true, principalId: true },
    }),
  ]);
  const titleOf = new Map(titles.map((r) => [r.id, r.title]));
  type Sub = {
    id?: unknown;
    geometryType?: unknown;
    parentLayerId?: unknown;
    editingEnabled?: unknown;
    editingPolicy?: unknown;
  };
  const subsOf = (id: string): Sub[] =>
    ((titles.find((r) => r.id === id)?.data as { layers?: unknown } | null)?.layers ?? []) as Sub[];
  const drawsShape = (l: Sub) => typeof l.geometryType === 'string' && l.geometryType.length > 0;
  /** The sublayer a reference names; with no key, the first spatial one (a form-first target falls back to the first table). */
  const subOf = (id: string, key: string | undefined): Sub | undefined => {
    const subs = subsOf(id);
    if (key) return subs.find((l) => l.id === key);
    return (
      subs.find((l) => l.parentLayerId === undefined && drawsShape(l)) ??
      (fromTargets ? subs[0] : undefined)
    );
  };
  const editors = new Map<string, Set<string>>();
  for (const s of shares) {
    const set = editors.get(s.itemId) ?? new Set<string>();
    set.add(`${s.principalType}:${s.principalId}`);
    editors.set(s.itemId, set);
  }

  // What the collection lends on each layer item, from the same function the write check uses.
  const basisCache = new Map<string, Promise<LendBasis>>();
  const basisOf = (id: string) => {
    let b = basisCache.get(id);
    if (!b) {
      b = collectionLendBasis(
        deps,
        { id: item.id, ownerId: item.ownerId, item: { data: item.data, orgId: item.orgId } },
        id,
      );
      basisCache.set(id, b);
    }
    return b;
  };
  /** Refine a layer the settings would lend with what the write check also requires. */
  const refine = async (
    id: string,
    key: string | undefined,
    ref: string,
  ): Promise<{ state: LayerAccessState; pause?: LayerPause }> => {
    const basis = await basisOf(id);
    if (!basis.ok) {
      if (basis.reason === 'owner-cannot-edit') return { state: 'paused', pause: 'owner' };
      if (basis.reason === 'switched-off')
        return basis.why === 'setter'
          ? { state: 'paused', pause: 'settings' }
          : { state: 'waiting' };
      if (basis.reason === 'map-gone') return { state: 'paused', pause: 'map' };
      if (basis.reason === 'unavailable') return { state: 'paused', pause: 'unavailable' };
      return { state: 'own' };
    }
    if (basis.skippedTicks.includes(ref)) return { state: 'paused', pause: 'marker' };
    const named = subOf(id, key);
    const sub = basis.sublayers.find((l) => l.id === named?.id);
    if (!sub || !basis.used.has(sub.id)) return { state: 'paused', pause: 'unavailable' };
    if (sub.editingEnabled === false) return { state: 'paused', pause: 'editing-off' };
    const layerShares = ((
      basis.layerItem as { shares?: Parameters<typeof deps.sharing.featureScopeFor>[2] }
    ).shares ?? []) as Parameters<typeof deps.sharing.featureScopeFor>[2];
    const policy = sub.editingPolicy === 'own-rows-only' ? 'own-rows-only' : 'all-rows';
    const scopes = await Promise.all(
      [basis.owner, ...basis.lenders].map((p) =>
        deps.sharing.featureScopeFor(p, basis.layerItem, layerShares, {
          action: 'edit',
          layerPolicy: policy,
        }),
      ),
    );
    const area = scopes.reduce<unknown | null>((acc, sc) => combineAreas(acc, sc.geoLimit), null);
    if (isClosedGeoLimit(area)) return { state: 'paused', pause: 'area' };
    return { state: 'crews' };
  };

  const rows: LayerAccessRow[] = [];
  let hidden = 0;
  const sorted = refs.sort();
  const built = await Promise.all(
    sorted.map(async (ref) => {
      const [id, key] = ref.split('|') as [string, string | undefined];
      const base = titleOf.get(id);
      if (!openable.has(id) || base === undefined) return null;
      const first = baseState(ref);
      const refined = first === 'crews' ? await refine(id, key, ref) : { state: first };
      const sub = subOf(id, key);
      const row: LayerAccessRow = {
        ref,
        title: key ? `${base} (${key})` : base,
        state: refined.state,
        shape: sub ? drawsShape(sub) : false,
      };
      if ('pause' in refined && refined.pause) row.pause = refined.pause;
      if (managed.has(id)) row.ownEditors = editors.get(id)?.size ?? 0;
      return row;
    }),
  );
  for (const r of built) {
    if (r) rows.push(r);
    else hidden += 1;
  }
  return {
    rows,
    hidden,
    hasShape: hidden > 0 || rows.some((r) => r.shape),
    ...(mapGone ? { mapGone } : {}),
  };
}
