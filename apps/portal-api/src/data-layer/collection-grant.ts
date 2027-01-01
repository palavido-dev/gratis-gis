// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { resolveCollectorAccess } from '@gratis-gis/shared-types';
import type { ItemShare } from '@prisma/client';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { CLOSED_GEO_LIMIT, isClosedGeoLimit } from '../common/closed-geo-limit.js';
import type { ItemsService } from '../items/items.service.js';
import type { SharingService } from '../items/sharing.service.js';
import { isFormSubmissionsTable } from './form-submissions-table.js';
import { linkedDataCollection, type ItemFinder } from './data-collection-link.js';
import {
  collectionUsesLayerMarks,
  collectorAccessSetBy,
  collectorMapLayers,
  mapLayerRef,
} from './collection-provenance.js';
import { editableSetBy, layerTicked } from './map-editable-stamp.js';

/**
 * What a write through a data collection may do (`x-data-collection-id`).
 *
 * Writing a feature needs edit permission on the layer. A person a
 * collection is shared with, who has no edit permission on the layer,
 * gets a narrower grant through that collection, set by the
 * collection's owner (`collectorAccess`): add only, add and edit, or
 * add, edit and delete, on their own records or on everyone's.
 *
 * A collection can only pass on what its owner holds. The grant is
 * decided at write time, from the owner's right on the layer as it is
 * now: the owner must be able to edit the layer (and read it, in the
 * collection's organization), and the grant is no wider than the
 * owner's own edit scope, the caller's own reach, the collection's own
 * sharing and the layer's own-rows-only policy. It covers only the
 * sublayers the collection uses and the related tables beneath them,
 * never a layer whose editing is off.
 */
export type CollectionOp = 'create' | 'update' | 'delete' | 'attach';

export interface CollectionWriteGrant {
  collectionId: string;
  /** 'own' when the grant, the caller's reach or the layer limits it to own records. */
  rowScope: 'all' | 'own';
  /** The area the grant is limited to (collection sharing and the owner's edit scope), or null. */
  geoLimit: unknown | null;
  /** The collection's own-edit window, applied to every row the grant reaches. */
  ownEditWindow: string | null | undefined;
}

export interface CollectionGrantDeps {
  prisma: ItemFinder;
  items: Pick<ItemsService, 'get' | 'assertCanEditData'>;
  sharing: Pick<SharingService, 'canCollectThrough' | 'collectionReach' | 'featureScopeFor'>;
  /** The collection owner as a principal, or null when gone or disabled. */
  principalFor: (userId: string) => Promise<AuthUser | null>;
}

type Sublayer = {
  id: string;
  geometryType?: string | null;
  parentLayerId?: string;
  editingPolicy?: string;
  editingEnabled?: boolean;
};

/** JSON text with object keys in sorted order, so two copies of one shape compare equal. */
function canonicalArea(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalArea).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalArea(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** Whether two area limits are the same shape (one boundary reached two ways, or the same drawn polygon). */
export function sameArea(a: unknown, b: unknown): boolean {
  return canonicalArea(a) === canonicalArea(b);
}

/**
 * Combine two area limits: one wins when alone, the same area passes through, and two different areas
 * close the grant. A limit that is already closed stays closed.
 */
export function combineAreas(a: unknown | null, b: unknown | null): unknown | null {
  if (a && b) {
    if (isClosedGeoLimit(a) || isClosedGeoLimit(b)) return CLOSED_GEO_LIMIT;
    return sameArea(a, b) ? a : CLOSED_GEO_LIMIT;
  }
  return a ?? b ?? null;
}

/**
 * The sublayers of one data layer item that a collection uses: the
 * ones its map shows (or its targets name), plus every related table
 * beneath them. A reference with no layer key means the item's first
 * spatial sublayer, as the field apps read it (a form-first target
 * falls back to the first table).
 */
export function sublayersUsedByCollection(
  dcData: { mapId?: unknown; targets?: unknown } | null,
  map: { data: unknown } | null,
  dataLayerId: string,
  sublayers: Sublayer[],
): Set<string> {
  const refs: Array<{ key: string | undefined; fromTarget: boolean }> = [];
  if (typeof dcData?.mapId === 'string' && dcData.mapId.length > 0) {
    const layers = (map?.data as { layers?: unknown } | null)?.layers;
    for (const l of Array.isArray(layers) ? layers : []) {
      const src = (
        l as { source?: { kind?: unknown; itemId?: unknown; layerKey?: unknown } } | null
      )?.source;
      if (src?.kind === 'data-layer' && src.itemId === dataLayerId) {
        refs.push({
          key: typeof src.layerKey === 'string' ? src.layerKey : undefined,
          fromTarget: false,
        });
      }
    }
  } else if (Array.isArray(dcData?.targets)) {
    for (const t of dcData.targets) {
      const o = t as { dataLayerId?: unknown; layerKey?: unknown } | null;
      if (o?.dataLayerId === dataLayerId) {
        refs.push({
          key: typeof o.layerKey === 'string' ? o.layerKey : undefined,
          fromTarget: true,
        });
      }
    }
  }
  const used = new Set<string>();
  for (const r of refs) {
    if (r.key !== undefined) {
      if (sublayers.some((s) => s.id === r.key)) used.add(r.key);
      continue;
    }
    const first =
      sublayers.find((s) => s.geometryType !== null && s.geometryType !== undefined) ??
      (r.fromTarget ? sublayers[0] : undefined);
    if (first) used.add(first.id);
  }
  // Related tables beneath a used sublayer, however deep.
  let grew = true;
  while (grew) {
    grew = false;
    for (const s of sublayers) {
      if (!used.has(s.id) && s.parentLayerId !== undefined && used.has(s.parentLayerId)) {
        used.add(s.id);
        grew = true;
      }
    }
  }
  return used;
}

/**
 * Lets a refusal through as "no" and rethrows anything else, so a database hiccup while checking someone's right
 * reaches the client as a server error it retries, not as a refusal it keeps.
 */
function onlyRefusal(e: unknown): void {
  if (!(e instanceof ForbiddenException || e instanceof NotFoundException)) throw e;
}

/** The refusal when collecting through a collection is off until its owner saves the settings again. */
export function switchedOffError(): ForbiddenException {
  return new ForbiddenException(
    'Collecting through this collection is switched off until its owner saves the collection settings again.',
  );
}

/** Whether a collection's map is deleted or gone, or its owner cannot open it now. */
export async function collectionMapGone(
  deps: Pick<CollectionGrantDeps, 'items'>,
  owner: AuthUser,
  mapId: string,
  map: { deletedAt?: unknown } | null,
): Promise<boolean> {
  if (!map || map.deletedAt) return true;
  try {
    await deps.items.get(owner, mapId);
    return false;
  } catch (e) {
    onlyRefusal(e);
    return true;
  }
}

/** The refusal when collecting through a collection is paused because its map is gone or its owner cannot open it. */
export function mapGoneError(): ForbiddenException {
  return new ForbiddenException(
    'Collecting through this collection is paused because its map was deleted or its owner can no longer open it.',
  );
}

/**
 * What a collection lends on one data layer item, whoever is asking: the half of the write check that does
 * not depend on the caller. Both the grant and the owner's summary of the collection read it, so the two
 * cannot drift. `reason` says why nothing is lent:
 * - `none`: the collection lends nothing here (no add right, or the map does not mark a layer of this item).
 * - `owner-cannot-edit`: the collection's owner cannot edit the layer now.
 * - `switched-off`: the person who set the collection can no longer edit the layer (`why: 'setter'`), or the
 *   collection has no record of its map's layers yet (`why: 'no-record'`).
 * - `map-gone`: the collection follows its map's marks and the map is deleted or its owner cannot open it now,
 *   so every layer is view only until that is fixed.
 * - `unavailable`: the item is not a layer of this organization that collections can write to.
 * On success, `used` holds the sublayers the collection covers, `lenders` the people other than the owner
 * whose own edit scope narrows the lend (the person who set it, and the people who marked layers), and
 * `skippedTicks` the layer refs whose marker can no longer edit them, so their tick does not count.
 */
export type LendBasis =
  | { ok: false; reason: 'none' | 'owner-cannot-edit' | 'unavailable' | 'map-gone' }
  | { ok: false; reason: 'switched-off'; why: 'setter' | 'no-record' }
  | {
      ok: true;
      owner: AuthUser;
      layerItem: Awaited<ReturnType<ItemsService['get']>>;
      sublayers: Sublayer[];
      used: Set<string>;
      access: ReturnType<typeof resolveCollectorAccess>;
      lenders: AuthUser[];
      skippedTicks: string[];
    };

export async function collectionLendBasis(
  deps: CollectionGrantDeps,
  dc: { id: string; ownerId: string; item: { data: unknown; orgId: string } },
  dataLayerId: string,
): Promise<LendBasis> {
  const access = resolveCollectorAccess(dc.item.data as { collectorAccess?: unknown } | null);
  // No setting, or "nothing extra": today's rules stand.
  // The collection may only pass on what its owner holds, checked now.
  const owner = await deps.principalFor(dc.ownerId);
  if (!owner || owner.orgId !== dc.item.orgId) return { ok: false, reason: 'unavailable' };
  let layerItem: Awaited<ReturnType<ItemsService['get']>>;
  try {
    layerItem = await deps.items.get(owner, dataLayerId);
    await deps.items.assertCanEditData(owner, dataLayerId);
  } catch (e) {
    onlyRefusal(e);
    return { ok: false, reason: 'owner-cannot-edit' };
  }
  // Whoever last set the targets and the collector access must have been
  // able to edit the layer too, so a change of owner or a Manage share
  // cannot lend out a right the person who chose it never held.
  const setById = collectorAccessSetBy(dc.item.data);
  let setter: AuthUser | null = null;
  if (setById && setById !== dc.ownerId) {
    // The caller may collect through this collection, and this is only asked for when they have no edit
    // right of their own, so the refusal names the reason (see switchedOffError).
    const found = await deps.principalFor(setById);
    if (!found || found.orgId !== dc.item.orgId)
      return { ok: false, reason: 'switched-off', why: 'setter' };
    try {
      await deps.items.assertCanEditData(found, dataLayerId);
    } catch (e) {
      onlyRefusal(e);
      return { ok: false, reason: 'switched-off', why: 'setter' };
    }
    setter = found;
  }
  if (layerItem.type !== 'data_layer' || layerItem.orgId !== dc.item.orgId)
    return { ok: false, reason: 'unavailable' };
  const layerData = layerItem.data as { version?: number; layers?: Sublayer[] } | null;
  if (layerData?.version !== 3) return { ok: false, reason: 'unavailable' };
  const sublayers = layerData.layers ?? [];
  const mapId = (dc.item.data as { mapId?: unknown } | null)?.mapId;
  const map =
    typeof mapId === 'string'
      ? await deps.prisma.item.findFirst({
          where: { id: mapId, orgId: dc.item.orgId },
          select: { data: true, deletedAt: true },
        })
      : null;
  // A map collection uses only the sublayers its map drew when the
  // settings were last saved: a layer someone added to the map since is not
  // covered. A collection with no record is switched off until it is saved.
  let usedMap: { data: unknown } | null = map;
  let markedTickers: AuthUser[] = [];
  // Refs of ticked layers whose named marker can no longer edit them: the tick does not count.
  const skippedTicks: string[] = [];
  const countedTicks = new Set<string>();
  const followsMarks =
    typeof mapId === 'string' && mapId.length > 0 && collectionUsesLayerMarks(dc.item.data);
  if (typeof mapId === 'string' && mapId.length > 0 && collectionUsesLayerMarks(dc.item.data)) {
    // The map marks which layers crews may edit. A layer counts while it is marked, the person who
    // marked it can edit the layer now (as the owner can), and the collection lends something.
    if (!access.canAdd) return { ok: false, reason: 'none' };
    // A deleted map, or one its owner cannot open, marks nothing: every layer is view only until that is fixed.
    if (await collectionMapGone(deps, owner, mapId as string, map)) return { ok: false, reason: 'map-gone' };
    const layers = (map?.data as { layers?: unknown } | null)?.layers;
    const marked: unknown[] = [];
    // Who ticked the layers that count, for the narrowing below (the owner's own right is checked above).
    const tickers = new Map<string, AuthUser>();
    const recorded = new Set(collectorMapLayers(dc.item.data) ?? []);
    const canEditNow = new Map<string, Promise<AuthUser | null>>();
    for (const l of Array.isArray(layers) ? layers : []) {
      const src = (
        l as { source?: { kind?: unknown; itemId?: unknown; layerKey?: unknown } } | null
      )?.source;
      if (src?.kind !== 'data-layer' || src.itemId !== dataLayerId || !layerTicked(l)) continue;
      const by = editableSetBy(l);
      if (!by) {
        // A tick with no name (made before layers carried one, or imported) counts only where the owner
        // put the layer in the collection's own record, as the owner's tick.
        const ref = mapLayerRef(
          dataLayerId,
          typeof src.layerKey === 'string' ? src.layerKey : undefined,
        );
        if (recorded.has(ref)) {
          marked.push(l);
          countedTicks.add(ref);
        }
        continue;
      }
      if (!canEditNow.has(by)) {
        canEditNow.set(
          by,
          (async () => {
            const marker = by === dc.ownerId ? owner : await deps.principalFor(by);
            if (!marker || marker.orgId !== dc.item.orgId) return null;
            try {
              await deps.items.assertCanEditData(marker, dataLayerId);
              return marker;
            } catch (e) {
              onlyRefusal(e);
              return null;
            }
          })(),
        );
      }
      const marker = await canEditNow.get(by);
      if (marker) {
        marked.push(l);
        countedTicks.add(
          mapLayerRef(dataLayerId, typeof src.layerKey === 'string' ? src.layerKey : undefined),
        );
        tickers.set(by, marker);
      } else {
        skippedTicks.push(
          mapLayerRef(dataLayerId, typeof src.layerKey === 'string' ? src.layerKey : undefined),
        );
      }
    }
    markedTickers = [...tickers.values()];
    usedMap = map ? ({ data: { layers: marked } } as { data: typeof map.data }) : null;
  } else if (typeof mapId === 'string' && mapId.length > 0) {
    const recorded = collectorMapLayers(dc.item.data);
    if (!recorded) {
      // A collection that grants nothing has nothing to switch off.
      if (!access.canAdd) return { ok: false, reason: 'none' };
      return { ok: false, reason: 'switched-off', why: 'no-record' };
    }
    const layers = (map?.data as { layers?: unknown } | null)?.layers;
    usedMap = map
      ? {
          data: {
            layers: (Array.isArray(layers) ? layers : []).filter((l) => {
              const src = (
                l as { source?: { kind?: unknown; itemId?: unknown; layerKey?: unknown } } | null
              )?.source;
              return (
                src?.kind === 'data-layer' &&
                typeof src.itemId === 'string' &&
                recorded.includes(
                  mapLayerRef(
                    src.itemId,
                    typeof src.layerKey === 'string' ? src.layerKey : undefined,
                  ),
                )
              );
            }),
          },
        }
      : null;
  }
  const used = sublayersUsedByCollection(
    dc.item.data as { mapId?: unknown; targets?: unknown } | null,
    usedMap,
    dataLayerId,
    sublayers,
  );
  const lenders: AuthUser[] = [];
  if (setter) lenders.push(setter);
  if (followsMarks) {
    for (const t of markedTickers)
      if (t.id !== dc.ownerId && !lenders.some((x) => x.id === t.id)) lenders.push(t);
  }
  // A layer drawn twice, where one entry still counts, still lends: only a ref with no counting entry is paused.
  return {
    ok: true,
    owner,
    layerItem,
    sublayers,
    used,
    access,
    lenders,
    skippedTicks: skippedTicks.filter((r) => !countedTicks.has(r)),
  };
}

/**
 * The grant for one write, or null when the header does not resolve,
 * the caller may not collect through the collection, the collection
 * does not use this sublayer, its owner cannot edit the layer, or the
 * owner has not turned collecting on. Throws a clear 403 when the
 * caller may collect but the owner has switched this operation off.
 */
export async function collectionWriteGrant(
  deps: CollectionGrantDeps,
  user: AuthUser,
  dataCollectionId: string,
  dataLayerId: string,
  layerKey: string,
  op: CollectionOp,
): Promise<CollectionWriteGrant | null> {
  const dc = await linkedDataCollection(
    deps.prisma,
    deps.items,
    user,
    dataCollectionId,
    dataLayerId,
  ).catch(() => null);
  if (!dc) return null;
  const shares = ((dc.item as { shares?: ItemShare[] }).shares ?? []) as ItemShare[];
  if (!deps.sharing.canCollectThrough(user, dc.item, shares)) return null;
  const basis = await collectionLendBasis(deps, dc, dataLayerId);
  if (!basis.ok) {
    if (basis.reason === 'switched-off') throw switchedOffError();
    if (basis.reason === 'map-gone') throw mapGoneError();
    return null;
  }
  const { owner, layerItem, sublayers, used, access, lenders } = basis;
  if (!used.has(layerKey)) return null;

  // A form's own Submissions table takes adds from anyone who may
  // collect through the collection, as the form itself does, whatever
  // the owner's add/edit/delete setting says. Editing it stays frozen.
  const formTable = isFormSubmissionsTable(
    layerItem as { tags?: string[] | null },
    sublayers.find((s) => s.id === layerKey) ?? {},
  );
  // Only a collection that lists the table as a target (a form-first one),
  // not one whose map merely draws it.
  const mapFirst = typeof (dc.item.data as { mapId?: unknown } | null)?.mapId === 'string';
  const formTableAdd = formTable && !mapFirst && (op === 'create' || op === 'attach');
  if (!access.canAdd && !formTableAdd) return null;

  if (op === 'update' && !access.canEdit) {
    throw new ForbiddenException('This collection lets people add records but not change them.');
  }
  if (op === 'delete' && !access.canDelete) {
    throw new ForbiddenException('This collection does not let people delete records.');
  }
  const layerShares = ((layerItem as { shares?: ItemShare[] }).shares ?? []) as ItemShare[];
  const policy =
    sublayers.find((s) => s.id === layerKey)?.editingPolicy === 'own-rows-only'
      ? 'own-rows-only'
      : 'all-rows';
  const ownerScope = await deps.sharing.featureScopeFor(owner, layerItem, layerShares, {
    action: 'edit',
    layerPolicy: policy,
  });
  // A collection lends no more than the person who set it holds, and, when it follows the map's marks, the
  // people who ticked the layer: their own edit scope narrows the grant like the owner's (`lenders`).
  const lenderScopes = await Promise.all(
    lenders.map((p) =>
      deps.sharing.featureScopeFor(p, layerItem, layerShares, {
        action: 'edit',
        layerPolicy: policy,
      }),
    ),
  );
  const reach = await deps.sharing.collectionReach(user, dc.item, shares);
  // Adding a photo to a record is part of adding it, so an add-only
  // collection allows it on the caller's own records.
  const addOnlyAttach = op === 'attach' && (!access.canEdit || formTable);
  const rowScope: 'all' | 'own' =
    access.rows === 'own' ||
    reach.rowScope === 'own' ||
    ownerScope.rowScope === 'own' ||
    lenderScopes.some((sc) => sc.rowScope === 'own') ||
    policy === 'own-rows-only' ||
    addOnlyAttach
      ? 'own'
      : 'all';
  return {
    collectionId: dc.id,
    rowScope,
    geoLimit: [ownerScope.geoLimit, ...lenderScopes.map((sc) => sc.geoLimit)].reduce(
      (acc, g) => combineAreas(acc, g),
      reach.geoLimit,
    ),
    ownEditWindow: dc.ownEditWindow,
  };
}

/** The code a write is refused with when the collection's map shows a layer as view only. */
export const LAYER_VIEW_ONLY = 'layer_view_only';

/**
 * Whether a collection that follows the map's marks shows this sublayer as view only: the map draws the
 * layer (or the table beneath a drawn layer) and no entry of it is marked editable. It holds for
 * everyone who writes through the collection, including people who could edit the layer with their own
 * access. False for a collection without the marker, a form-first collection, and a write the collection
 * does not cover at all.
 */
export async function collectionLayerViewOnly(
  deps: Pick<CollectionGrantDeps, 'prisma' | 'items'>,
  user: AuthUser,
  dataCollectionId: string,
  dataLayerId: string,
  layerKey: string,
): Promise<boolean> {
  const dc = await linkedDataCollection(
    deps.prisma,
    deps.items,
    user,
    dataCollectionId,
    dataLayerId,
  ).catch(() => null);
  if (!dc || !collectionUsesLayerMarks(dc.item.data)) return false;
  const mapId = (dc.item.data as { mapId?: unknown } | null)?.mapId;
  if (typeof mapId !== 'string' || mapId.length === 0) return false;
  const map = await deps.prisma.item.findFirst({
    where: { id: mapId, orgId: dc.item.orgId },
    select: { data: true },
  });
  let layerItem: Awaited<ReturnType<ItemsService['get']>>;
  try {
    layerItem = await deps.items.get(user, dataLayerId);
  } catch {
    return false;
  }
  const sublayers = ((layerItem.data as { layers?: Sublayer[] } | null)?.layers ??
    []) as Sublayer[];
  const dcData = dc.item.data as { mapId?: unknown; targets?: unknown } | null;
  const drawn = sublayersUsedByCollection(dcData, map, dataLayerId, sublayers);
  if (!drawn.has(layerKey)) return false;
  const layers = (map?.data as { layers?: unknown } | null)?.layers;
  const markedMap = map
    ? { data: { layers: (Array.isArray(layers) ? layers : []).filter(layerTicked) } }
    : null;
  return !sublayersUsedByCollection(dcData, markedMap, dataLayerId, sublayers).has(layerKey);
}

/** The refusal for a write on a layer the collection's map shows as view only. */
export function layerViewOnlyError(): ForbiddenException {
  return new ForbiddenException({
    code: LAYER_VIEW_ONLY,
    message:
      'This layer is view only in this data collection. Ask the owner of its map to mark it editable.',
  });
}
