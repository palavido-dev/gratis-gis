// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { resolveOwnEditWindow } from '@gratis-gis/shared-types';
import type { ItemShare } from '@prisma/client';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { extractDependencies } from '../items/dependency-extractor.js';
import type { ItemsService } from '../items/items.service.js';
import type { SharingService } from '../items/sharing.service.js';
import {
  collectionLayerViewOnly,
  collectionWriteGrant,
  sameArea,
  type CollectionGrantDeps,
  type CollectionWriteGrant,
} from './collection-grant.js';
import { isFormSubmissionsTable } from './form-submissions-table.js';
import { isClosedGeoLimit } from '../common/closed-geo-limit.js';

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
  /**
   * The collection's map shows the layer as view only, so nothing can be written to it through the
   * collection, whatever the caller's own access to the layer is. Absent otherwise.
   */
  viewOnly?: true;
  /**
   * Nothing can be written through the collection here because the area the crew may work in and the area
   * of the person who set the collection differ. Absent otherwise.
   */
  areasDiffer?: true;
}

export interface CollectionFieldAccess {
  collectionId: string;
  /** The collection's own-edit window (ISO 8601), null for "no edits once submitted", absent for no limit. */
  ownEditWindow?: string | null;
  /**
   * This portal takes photos after the record: `PATCH .../features/{id}/photos` adds them to a record the
   * caller created, even where editing is off or an own-edit window is set. Older portals do not send it,
   * and a field app that does not see it sends photos before the record, as it always did.
   */
  photosAfterRecord: true;
  layers: LayerFieldAccess[];
}

const NONE = { canAdd: false, canEdit: false, canDelete: false, editRows: 'own', via: 'none' } as const;

/**
 * Answers to the same question, remembered for the length of one call.
 * One call asks the same things many times: the collection, the layer
 * and the owner's rights are looked up again for every sublayer and for
 * each of the three operations. Each repeat was a database round trip
 * (and a fresh read of the whole layer item), so under load the call
 * spent most of its time waiting for a pool connection. Nothing here
 * outlives the call, so no answer can be stale and no right is carried
 * from one request to another. A refusal is remembered too.
 */
type FieldAccessDeps = CollectionGrantDeps & {
  items: Pick<ItemsService, 'get' | 'assertCanEditData' | 'assertLayerEditingEnabled'> &
    Partial<Pick<ItemsService, 'getFormTableForCollector'>>;
  sharing: SharingService;
};

function rememberForThisCall(deps: FieldAccessDeps): FieldAccessDeps {
  const seen = new Map<string, Promise<unknown>>();
  const once = <T>(key: string, run: () => Promise<T>): Promise<T> => {
    let hit = seen.get(key) as Promise<T> | undefined;
    if (!hit) {
      hit = run();
      seen.set(key, hit);
    }
    return hit;
  };
  // Keyed by the principal object, not by its id: one call can carry two
  // principals for the same person (a read-only key and the full owner),
  // and they must not share an answer.
  const ids = new WeakMap<object, number>();
  let counter = 0;
  const who = (u: AuthUser): number => {
    let n = ids.get(u);
    if (n === undefined) {
      n = counter++;
      ids.set(u, n);
    }
    return n;
  };
  // Plain objects holding only what this call uses. Never an object built on
  // top of the real service or the Prisma delegate: assigning to one of those
  // can reach through to the shared instance and replace its method for every
  // request in the process. The types name each method used, so a method the
  // lookups start to need and this list lacks fails to compile.
  const real = deps.items;
  const items: FieldAccessDeps['items'] = {
    get: (u, id, opts) =>
      once(`get:${who(u)}:${id}:${JSON.stringify(opts ?? null)}`, () => real.get(u, id, opts)),
    assertCanEditData: (u, id) => once(`edit:${who(u)}:${id}`, () => real.assertCanEditData(u, id)),
    assertLayerEditingEnabled: (u, item, layer) => real.assertLayerEditingEnabled(u, item, layer),
    ...(real.getFormTableForCollector
      ? { getFormTableForCollector: (u: AuthUser, id: string) => real.getFormTableForCollector!(u, id) }
      : {}),
  };
  const realItem = deps.prisma.item;
  const prisma: FieldAccessDeps['prisma'] = {
    item: {
      findFirst: ((args: Parameters<typeof realItem.findFirst>[0]) =>
        // A pass-through: the where clause was written, and checked for undefined
        // values, at its literal call site in linkedDataCollection.
        once(`find:${JSON.stringify(args)}`, () => Reflect.apply(realItem.findFirst, realItem, [args]))) as typeof realItem.findFirst,
    },
  };
  return {
    ...deps,
    items,
    prisma,
    principalFor: (id) => once(`principal:${id}`, () => deps.principalFor(id)),
  };
}

/**
 * The capability every field app reads instead of guessing: for each
 * layer (and related table) a collection writes to, whether the caller
 * may add, edit and delete records, and on whose records. It is worked
 * out by the same rules the write routes enforce, so an app that hides
 * Collect when `canAdd` is false never disagrees with the server.
 */
export async function collectionFieldAccess(
  callerDeps: CollectionGrantDeps & {
    items: Pick<ItemsService, 'get' | 'assertCanEditData' | 'assertLayerEditingEnabled'> &
      Partial<Pick<ItemsService, 'getFormTableForCollector'>>;
    sharing: SharingService;
  },
  user: AuthUser,
  collectionId: string,
): Promise<CollectionFieldAccess> {
  const deps = rememberForThisCall(callerDeps);
  const dc = await deps.items.get(user, collectionId);
  if (dc.type !== 'data_collection') throw new NotFoundException('Not a data_collection item');
  const dcData = dc.data as { mapId?: unknown; targets?: unknown } | null;
  const ids = new Set<string>();
  if (typeof dcData?.mapId === 'string' && dcData.mapId.length > 0) {
    const map = await deps.prisma.item.findFirst({
      where: { id: dcData.mapId, orgId: dc.orgId },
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

  const window = resolveOwnEditWindow(dc.data as { ownEditWindow?: unknown } | null);

  const layers: LayerFieldAccess[] = [];
  for (const id of ids) {
    let item: Awaited<ReturnType<ItemsService['get']>>;
    // True when the caller cannot open the layer but may add to a form's
    // own Submissions table through this collection (the table is private
    // by default): only that table is offered.
    let collectorView = false;
    try {
      item = await deps.items.get(user, id);
    } catch {
      const view = await deps.items.getFormTableForCollector?.(user, id).catch(() => null);
      if (!view) continue;
      item = view as unknown as typeof item;
      collectorView = true;
    }
    const data = item.data as {
      version?: number;
      layers?: Array<{ id: string; editingEnabled?: boolean; editingPolicy?: string }>;
    } | null;
    if (item.type !== 'data_layer' || data?.version !== 3) continue;
    let layerEdit = !collectorView;
    if (!collectorView) {
      try {
        await deps.items.assertCanEditData(user, id);
      } catch (err) {
        if (!(err instanceof ForbiddenException)) throw err;
        layerEdit = false;
      }
    }
    const shares = ((item as { shares?: ItemShare[] }).shares ?? []) as ItemShare[];
    for (const l of data.layers ?? []) {
      let frozen = false;
      try {
        deps.items.assertLayerEditingEnabled(user, item, l);
      } catch {
        frozen = true;
      }
      if (collectorView && !isFormSubmissionsTable(item as { tags?: string[] | null }, l)) {
        layers.push({ dataLayerId: id, layerKey: l.id, ...NONE });
        continue;
      }
      if (frozen) {
        // A form's own Submissions table takes adds through the collection
        // (as the form does) and nothing else; every other frozen layer takes none.
        let add: CollectionWriteGrant | null = null;
        if (isFormSubmissionsTable(item as { tags?: string[] | null }, l)) {
          try {
            add = await collectionWriteGrant(deps, user, collectionId, id, l.id, 'create');
          } catch {
            add = null;
          }
        }
        layers.push({
          dataLayerId: id,
          layerKey: l.id,
          ...NONE,
          ...(add ? { canAdd: true, via: 'collection' as const } : {}),
        });
        continue;
      }
      const policy = l.editingPolicy === 'own-rows-only' ? 'own-rows-only' : 'all-rows';
      // A collection that follows the map's marks writes only to layers its map marks editable, for
      // everyone, including people who could edit the layer on their own.
      if (!collectorView && (await collectionLayerViewOnly(deps, user, collectionId, id, l.id).catch(() => false))) {
        layers.push({ dataLayerId: id, layerKey: l.id, ...NONE, via: layerEdit ? 'layer' : 'none', viewOnly: true });
        continue;
      }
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
      const probe = async (op: 'create' | 'update' | 'delete'): Promise<CollectionWriteGrant | null> => {
        try {
          return await collectionWriteGrant(deps, user, collectionId, id, l.id, op);
        } catch {
          // The owner switched this operation off.
          return null;
        }
      };
      const [add, edit, del] = [await probe('create'), await probe('update'), await probe('delete')];
      const own = await deps.sharing.featureScopeFor(user, item, shares, { action: 'read', layerPolicy: policy });
      // The caller's own area and the grant's area must agree, as on the write routes.
      const closed = (g: CollectionWriteGrant | null) =>
        !!(g && g.geoLimit && (isClosedGeoLimit(g.geoLimit) || (own.geoLimit && !sameArea(g.geoLimit, own.geoLimit))));
      const differ = [add, edit, del].some((g) => !!g && closed(g));
      const rowsOf = (g: CollectionWriteGrant | null) => (g?.rowScope === 'own' || own.rowScope === 'own' ? 'own' : 'all');
      layers.push({
        dataLayerId: id,
        layerKey: l.id,
        canAdd: !!add && !closed(add),
        canEdit: !!edit && !closed(edit),
        canDelete: !!del && !closed(del),
        editRows: rowsOf(edit ?? del ?? add),
        via: add ? 'collection' : 'none',
        ...(differ ? { areasDiffer: true as const } : {}),
      });
    }
  }
  return {
    collectionId: dc.id,
    photosAfterRecord: true,
    ...(window !== undefined ? { ownEditWindow: window } : {}),
    layers,
  };
}
