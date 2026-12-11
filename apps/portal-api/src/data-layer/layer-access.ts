// SPDX-License-Identifier: AGPL-3.0-or-later
import { NotFoundException } from '@nestjs/common';
import type { ItemShare } from '@prisma/client';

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
export async function resolveV3LayerAccess(
  deps: { items: ItemsService; sharing: SharingService },
  user: AuthUser,
  itemId: string,
  layerId: string,
  mode: 'read' | 'write',
): Promise<{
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

  const item = await deps.items.get(user, itemId);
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
  if (mode === 'write') {
    // Authoritative edit gate: same helper update() uses.
    await deps.items.assertCanEdit(user, itemId);
    // A frozen sublayer refuses writes from share holders and from
    // Editor apps they run. Owner and admins are exempt.
    deps.items.assertLayerEditingEnabled(user, item, layer);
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
  const scope = await deps.sharing.featureScopeFor(user, item, shares, {
    action: mode === 'write' ? 'edit' : 'read',
    layerPolicy: layer.editingPolicy ?? 'all-rows',
  });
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
  if (mode === 'read' && tableHiddenByAreaLimit(layer.geometryType, geoLimit)) {
    throw new NotFoundException(
      `Layer ${layerId} is not part of this item's schema`,
    );
  }
  return { geoLimit, rowScope, scope, isTable, layer, item };
}
