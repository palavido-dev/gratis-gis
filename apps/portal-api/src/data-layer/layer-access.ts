// SPDX-License-Identifier: AGPL-3.0-or-later
import { isFormSubmissionsTable } from './form-submissions-table.js';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { CLOSED_GEO_LIMIT } from '../common/closed-geo-limit.js';
import type { CollectionWriteGrant } from './collection-grant.js';
import type { ItemShare } from '@prisma/client';

import type { GeoJsonGeometry } from '@gratis-gis/engine';
import type { DataLayerEngine } from '../engine/data-layer.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import type { ItemsService } from '../items/items.service.js';
import type { FeatureScope, SharingService } from '../items/sharing.service.js';

/**
 * A table sublayer (geometryType null) cannot be clipped to an area, so
 * a signed-in reader whose access carries an area limit gets no table at
 * all (callers answer 404). The signed-in counterpart of
 * publicTableHiddenByClip. Use it on every read path that resolves a
 * caller's scope without going through resolveV3LayerAccess.
 */
export function tableHiddenByAreaLimit(
  geometryType: unknown,
  geoLimit: unknown | null | undefined,
): boolean {
  return geometryType === null && geoLimit !== null && geoLimit !== undefined;
}

/** The most parent features an area-limited reader's child table is read through. */
export const TABLE_PARENT_CLIP_MAX = 5000;

/** Reads the parent features inside an area (ids only matter). */
export type TableParentReader = (
  itemId: string,
  parentLayerId: string,
  args: { limit: number; geoLimit: unknown; ownRowsOnly?: { userId: string } },
) => Promise<{ features: Array<{ id: string }>; truncated: boolean }>;

/** A reader built on the engine, for callers that hold it. */
export function parentReaderFromEngine(engine: DataLayerEngine): TableParentReader {
  return (itemId, layerId, args) =>
    engine.pageFeatures({
      itemId,
      layerId,
      limit: args.limit,
      geoLimit: args.geoLimit as GeoJsonGeometry,
      ...(args.ownRowsOnly ? { ownRowsOnly: args.ownRowsOnly } : {}),
    });
}

/**
 * A child table has no location, but its parent does. Under an area
 * limit its rows are readable when the parent feature they point at lies
 * inside the area. Returns the parent ids inside the area, or null when
 * the table cannot be read that way (no spatial parent, or more parents in
 * the area than a read can carry), and the caller answers not found.
 * Only the parent's location counts here: the caller's own-rows limit
 * applies to the child table's own rows, not to which parents are in range.
 */
export async function tableParentClipFor(
  reader: TableParentReader,
  itemId: string,
  layers: Array<{ id: string; geometryType?: string | null; parentLayerId?: string; parentFkColumn?: string }>,
  layer: { parentLayerId?: string; parentFkColumn?: string },
  geoLimit: unknown,
): Promise<{ column: string; parentIds: string[] } | null> {
  const column = layer.parentFkColumn;
  if (!layer.parentLayerId || !column || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(column)) return null;
  const parent = layers.find((l) => l.id === layer.parentLayerId);
  // A table whose parent is itself a table is not read this way.
  if (!parent || parent.geometryType === null || parent.geometryType === undefined) return null;
  const page = await reader(itemId, parent.id, {
    limit: TABLE_PARENT_CLIP_MAX,
    geoLimit,
  });
  if (page.truncated) return null;
  return { column, parentIds: page.features.map((f) => f.id) };
}

/**
 * The one place a data layer sublayer is resolved for a caller: the
 * item exists and is a v3 data_layer, the layer is in its schema, the
 * caller may read (or edit) it, and the caller's row scope and area
 * limit are worked out. Pulled out of DataLayerFeaturesController with
 * no change in behavior so other callers (the assistant edit service)
 * use this resolution instead of a second copy.
 *
 * Returns null geoLimit when the caller has no area restriction
 * (owner, admin, org, public, or a share without a polygon).
 */
/** What a collector is told when they try to change a record in a form's own table. */
export const FORM_TABLE_ADD_ONLY =
  "This table takes new records only. Existing records can't be edited or deleted here.";

export async function resolveV3LayerAccess(
  deps: { items: ItemsService; sharing: SharingService; features?: TableParentReader },
  user: AuthUser,
  itemId: string,
  layerId: string,
  mode: 'read' | 'write',
  /**
   * `tableParentClip: true` is for a read route that applies the returned
   * `parentClip` to its query. Without it a table under an area limit is
   * not found, so a route that forgets the clip fails closed.
   */
  opts: {
    tableParentClip?: boolean;
    /**
     * Write only. Asked for the caller's grant when they have no edit
     * permission on the layer; null means no grant (the 403 stands).
     */
    viaCollection?: () => Promise<CollectionWriteGrant | null>;
    /**
     * Write only. The request adds records and nothing else. A form's
     * own Submissions table is frozen to everyone but its owner, but a
     * collection that collects into it may add through that grant.
     */
    addOnly?: boolean;
  } = {},
): Promise<{
  /** Set when the write is allowed only through a data collection's sharing. */
  viaCollection?: CollectionWriteGrant;
  /**
   * Set for a table under an area limit when the caller opted in: the
   * table's rows are limited to those whose `column` holds one of the
   * `parentIds`, the parent features inside the area.
   */
  parentClip?: { column: string; parentIds: string[] };
  geoLimit: unknown | null;
  rowScope: 'all' | 'own';
  /** The resolved scope; `featureScopeFilter(scope)` is the
   *  engine filter for it. */
  scope: FeatureScope;
  /**
   * True when the resolved layer was provisioned without a `geom`
   * column (geometryType=null, the related-event-tracking pattern
   * from #174). Threads through to the v3 service so SELECT /
   * INSERT / UPDATE statements skip every reference to geom on
   * table sublayers (#192).
   */
  isTable: boolean;
  /**
   * #247 / #268: the resolved layer schema. Callers that need to
   * validate a request-supplied field name (e.g. parentFk) against
   * the actual column list use this rather than re-fetching the
   * item. Includes `parentFkColumn` so the parent-FK filter can
   * recognize the relate-back column even though it's not inside
   * fields[].
   */
  layer: {
    id: string;
    label?: string;
    geometryType?: string | null;
    fields?: Array<{ name: string; type?: string }>;
    parentFkColumn?: string;
    /** Raw stored tile settings; read with readTileSettings. */
    tiles?: unknown;
    bbox?: unknown;
    attribution?: unknown;
  };
  /**
   * The asserted item row, shares included, exactly as the
   * visibility check fetched it. Surfaced so follow-up permission
   * decisions (the GeoParquet export's canDownload gate) evaluate
   * against the same snapshot without a second lookup.
   */
  item: Awaited<ReturnType<ItemsService['get']>>;
}> {

  let item: Awaited<ReturnType<ItemsService['get']>>;
  // True when the caller cannot open the layer but may add to a form's
  // own Submissions table through a collection: they get its definition only.
  let viaCollectorView = false;
  try {
    item = await deps.items.get(user, itemId);
  } catch (err) {
    // An add (with its grant), or a read of the caller's own rows in that table.
    const canView = mode === 'read' || (opts.addOnly === true && opts.viaCollection !== undefined);
    if (!(err instanceof NotFoundException)) throw err;
    const view = await deps.items.getFormTableForCollector?.(user, itemId);
    if (!view) throw err;
    // An edit or delete on a form's own table is refused in words, not
    // with the not-found that would read as "gone" to a field app.
    if (!canView) throw new ForbiddenException(FORM_TABLE_ADD_ONLY);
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
      parentLayerId?: string;
      editingPolicy?: 'all-rows' | 'own-rows-only';
      editingEnabled?: boolean;
      geometryType?: string | null;
      label?: string;
      fields?: Array<{ name: string; type?: string }>;
      parentFkColumn?: string;
      tiles?: unknown;
      bbox?: unknown;
      attribution?: unknown;
    }>;
  } | null;
  if (data?.version !== 3) {
    throw new NotFoundException(
      'Item is not a v3 multi-layer data_layer',
    );
  }
  const layers = data.layers ?? [];
  const layer = layers.find((l) => l.id === layerId);
  if (!layer) {
    throw new NotFoundException(
      `Layer ${layerId} is not part of this item's schema`,
    );
  }
  let grant: CollectionWriteGrant | null = null;
  if (viaCollectorView && mode === 'read' && !isFormSubmissionsTable(item, layer)) {
    throw new NotFoundException('Item not found');
  }
  if (mode === 'write') {
    // Authoritative edit gate: same helper update() uses. A person with
    // no edit permission may still write through a data collection
    // that is shared with them, within what its owner allows.
    if (viaCollectorView) {
      // Only the form's own table, and only through a collection's grant.
      if (!isFormSubmissionsTable(item, layer)) throw new NotFoundException('Item not found');
      grant = await opts.viaCollection!();
      if (!grant) throw new NotFoundException('Item not found');
    } else {
      try {
        await deps.items.assertCanEditData(user, itemId);
      } catch (err) {
        if (!(err instanceof ForbiddenException) || !opts.viaCollection) throw err;
        grant = await opts.viaCollection();
        if (!grant) throw err;
      }
    }
    // A frozen sublayer refuses writes from share holders and from
    // Editor apps they run. Owner and admins are exempt.
    try {
      deps.items.assertLayerEditingEnabled(user, item, layer);
    } catch (err) {
      // Adding to a form's own Submissions table through a collection
      // that uses it is allowed; every other write to a frozen layer is not.
      if (!(err instanceof ForbiddenException) || !opts.addOnly || !isFormSubmissionsTable(item, layer)) throw err;
      grant = grant ?? (opts.viaCollection ? await opts.viaCollection() : null);
      if (!grant) throw err;
    }
  }
  // #82: geo-limit applies on BOTH reads and writes. Reads narrow
  // the SELECT to the polygon (existing behavior). Writes use the
  // same polygon to gate incoming feature geometries: a write
  // outside the caller's effective geo limit is rejected up-front
  // so the data integrity story stays honest. Without this gate a
  // contributor could add a feature outside their boundary, watch
  // it disappear from their next read (silently clipped), and
  // wonder where their work went; meanwhile the row would still
  // be visible to owners / admins. Owners and admins return null
  // here (no restriction) inside SharingService.
  const withShares = item as typeof item & { shares?: ItemShare[] };
  const shares = withShares.shares ?? [];
  // Row-scope applies to BOTH reads and writes (#40). On reads it
  // narrows the SELECT; on writes it gates the per-row update /
  // delete to features the caller created. Owner / admin / public
  // / org-public bypass the scope inside SharingService. The
  // layer-level editingPolicy (#41) tightens every matching share
  // when set to 'own-rows-only'. #83: when the request is a write
  // (mode='write'), pull the share's editRowScope override; reads
  // use rowScope as before. Same composition rules either way.
  // Both clips come from the one resolver every feature path uses.
  // On a write only edit-granting shares count, and the org and
  // public tiers (read-only grants) never widen the write scope.
  let scope = await deps.sharing.featureScopeFor(user, item, shares, {
    // A grant through a collection has no edit share to read a scope
    // from: it is bounded by what the caller can read, narrowed by the
    // collection's own sharing and settings.
    action: mode === 'write' && !grant ? 'edit' : 'read',
    layerPolicy: layer.editingPolicy ?? 'all-rows',
  });
  // A collector who cannot open the layer reads only their own rows of it.
  if (viaCollectorView) scope = { ...scope, rowScope: 'own' };
  if (grant) {
    const geoLimit =
      scope.geoLimit && grant.geoLimit
        ? // Two different areas: refuse rather than guess which one wins.
          CLOSED_GEO_LIMIT
        : (scope.geoLimit ?? grant.geoLimit);
    scope = {
      ...scope,
      geoLimit,
      rowScope: scope.rowScope === 'own' || grant.rowScope === 'own' ? 'own' : 'all',
    };
  }
  const { geoLimit, rowScope } = scope;
  // Match tables.service's convention: null geometryType means
  // a table sublayer (no geom column was provisioned). undefined
  // shouldn't happen in well-formed v3 data but if it does we err
  // toward "spatial layer" so the historic codepath that selects
  // geom keeps working -- a layer that genuinely has geom but is
  // missing its geometryType field would silently lose geometry
  // otherwise.
  const isTable = layer.geometryType === null;
  // A table has no geometry, so an area limit cannot clip it: every
  // row counts as unlocated and unlocated rows pass any clip. Serving
  // it would hand an area-limited reader every row, including rows
  // that belong to places outside their area. Same rule as
  // publicTableHiddenByClip on the anonymous routes: the table does
  // not exist for them. Reads only; owners and admins have no limit.
  let parentClip: { column: string; parentIds: string[] } | undefined;
  if (mode === 'read' && tableHiddenByAreaLimit(layer.geometryType, geoLimit)) {
    const clip =
      opts.tableParentClip === true && deps.features
        ? await tableParentClipFor(deps.features, itemId, layers, layer, geoLimit)
        : null;
    if (!clip) {
      throw new NotFoundException(
        `Layer ${layerId} is not part of this item's schema`,
      );
    }
    parentClip = clip;
  }
  return {
    geoLimit,
    rowScope,
    scope,
    isTable,
    layer,
    item,
    ...(grant ? { viaCollection: grant } : {}),
    ...(parentClip ? { parentClip } : {}),
  };
}
