// SPDX-License-Identifier: AGPL-3.0-or-later
//
// When may a move copy a layer over again? The source can change after the copy, and the simple answer is to
// run the whole import again into the same layer. That is safe only while the layer is the move's own and
// nobody but the copy job has touched it. This module holds the rules as plain functions so the move-state
// route, the import guard, the phone read routes and the tests read one table.
//
// The flag `moveRepeat.allowed` starts off. It is switched on once, when a move starts on a layer that is
// brand new (no rows, no copy point, no attachments, never moved). It is switched off for good when the move
// reaches switched, switched back or abandoned, when any phone reads the layer, and (not stored, checked every
// time) while the layer is open to anyone but its owner. The server never switches it back on.

import type { DataLayerMoveRepeat } from '@gratis-gis/shared-types';

export const REPEAT_NEVER_ON = 'This layer was not made by this move, so the copy cannot be repeated into it. Copy into a new layer instead.';
export const REPEAT_ENDED_SWITCH = 'The move has been switched or abandoned, so the copy can no longer be repeated into this layer. Copy into a new layer instead.';
export const REPEAT_ENDED_PHONE = 'A phone has read this layer, and may hold a copy of it or unsent work for it, so the copy can no longer be repeated into it. Copy into a new layer instead.';
export const REPEAT_ENDED_EXPOSED = 'This layer was shared, or a map, app or collection began to use it, so a phone may have had a copy of it. The copy can no longer be repeated into it. Copy into a new layer instead.';
export const REPEAT_CHILD_CHANGED = 'Someone has edited records related to this layer since the copy, so the copy cannot be repeated into it. Look at the edits first.';
export const REPEAT_CHILDREN_UNKNOWN = 'A layer with records related to this one could not be read, so it cannot be told whether anyone edited them. Copy into a new layer instead.';

interface LayerLike {
  moveState?: { state?: unknown } | undefined;
  moveRepeat?: DataLayerMoveRepeat | undefined;
  copyPoint?: unknown;
  attachmentEdits?: unknown;
  source?: unknown;
  syncVersion?: unknown;
}

/**
 * The flag a move gives a layer when it starts (the step from nothing to copying). On only for a layer
 * nobody has used: no live rows, no copy point, no attachment edits, no import source, never moved. A layer
 * that already has any of those can never be repeated into, which keeps an older or unknown layer safe.
 */
export function repeatAtStart(layer: LayerLike, liveRows: number): DataLayerMoveRepeat {
  if (layer.moveRepeat) return layer.moveRepeat; // never decided twice
  const fresh =
    liveRows === 0 &&
    (layer.syncVersion === undefined || layer.syncVersion === 0) && // rows added and deleted again still count as use
    layer.copyPoint === undefined &&
    layer.moveState === undefined &&
    (typeof layer.attachmentEdits !== 'number' || layer.attachmentEdits === 0) &&
    layer.source === undefined;
  return fresh ? { allowed: true } : { allowed: false, reason: REPEAT_NEVER_ON };
}

/** The flag after the move reaches a state. Switched, switched back and abandoned end it for good. */
export function repeatAfterStep(layer: LayerLike, toState: string): DataLayerMoveRepeat | undefined {
  if (!layer.moveRepeat?.allowed) return layer.moveRepeat;
  if (toState === 'switched' || toState === 'switchedBack' || toState === 'abandoned') {
    return { allowed: false, reason: REPEAT_ENDED_SWITCH };
  }
  return layer.moveRepeat;
}

/** The flag after the layer was shared or another item began to mention it. Off for good, even if the sharing is undone. */
export function repeatAfterExposure(layer: LayerLike): DataLayerMoveRepeat | undefined {
  if (!layer.moveRepeat?.allowed) return undefined;
  return { allowed: false, reason: REPEAT_ENDED_EXPOSED };
}

/** The flag after a phone read the layer (its change feed or an app package). Off for good. */
export function repeatAfterPhoneRead(layer: LayerLike): DataLayerMoveRepeat | undefined {
  if (!layer.moveRepeat?.allowed) return undefined; // nothing to change
  return { allowed: false, reason: REPEAT_ENDED_PHONE };
}

/**
 * The refusal for a repeat copy, or null when the flag allows it. A layer that was never moved is not a repeat
 * (the guard's other rules apply). A layer that has a move state and a copy point is a repeat and needs the flag.
 */
export function repeatRefusal(layer: LayerLike): string | null {
  if (layer.moveState === undefined) return null;
  if (layer.moveRepeat?.allowed === true) return null;
  return layer.moveRepeat?.reason ?? REPEAT_NEVER_ON;
}

type Query = (sql: string, params: unknown[]) => Promise<{ rows: Array<{ id: string; data_json: unknown }> }>;

interface ChildLike {
  id?: unknown;
  parentLayerId?: unknown;
  syncVersion?: unknown;
  attachmentEdits?: unknown;
  copyPoint?: { syncVersion?: unknown; attachmentEdits?: unknown } | undefined;
}

/**
 * True when a related layer is exactly as its own copy left it: its edit counters equal its copy point, or it was
 * never written at all. A related layer a person has edited (a row or a photo), or one with no copy point and
 * edits, is not. Each layer's own copy stamps its own copy point, so copying the children after the parent is fine.
 */
function childUntouched(c: ChildLike): boolean {
  const v = typeof c.syncVersion === 'number' ? c.syncVersion : 0;
  const a = typeof c.attachmentEdits === 'number' ? c.attachmentEdits : 0;
  const cp = c.copyPoint;
  if (cp === undefined) return v === 0 && a === 0;
  const cpa = typeof cp.attachmentEdits === 'number' ? cp.attachmentEdits : 0;
  return cp.syncVersion === v && cpa === a;
}

/**
 * The refusal when a layer related to this one (a child layer of its own item, at any depth, or a layer of an
 * item its relationships list) has been edited since its own copy, or null. Related layers are the records a
 * person adds in the field under a copied row: a repeat copy would orphan them.
 */
export async function childRefusal(query: Query, parentData: unknown, layerId: string): Promise<string | null> {
  const data = parentData as { layers?: ChildLike[]; relationships?: Array<{ relatedItemId?: unknown }> } | null;
  const own = Array.isArray(data?.layers) ? data!.layers! : [];
  const wanted = new Set<string>([layerId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const l of own) {
      if (typeof l.id === 'string' && typeof l.parentLayerId === 'string' && wanted.has(l.parentLayerId) && !wanted.has(l.id)) {
        wanted.add(l.id);
        grew = true;
      }
    }
  }
  wanted.delete(layerId);
  for (const l of own) if (typeof l.id === 'string' && wanted.has(l.id) && !childUntouched(l)) return REPEAT_CHILD_CHANGED;
  const rel = Array.isArray(data?.relationships) ? data!.relationships! : [];
  const ids = [...new Set(rel.map((r) => r.relatedItemId).filter((x): x is string => typeof x === 'string'))];
  if (ids.length === 0) return null;
  const res = await query('SELECT id::text AS id, data_json FROM item WHERE id = ANY($1::uuid[])', [ids]);
  const seen = new Set(res.rows.map((r) => r.id));
  if (ids.some((id) => !seen.has(id))) return REPEAT_CHILDREN_UNKNOWN;
  for (const row of res.rows) {
    const layers = (row.data_json as { layers?: ChildLike[] } | null)?.layers;
    if (!Array.isArray(layers)) return REPEAT_CHILDREN_UNKNOWN;
    if (layers.some((l) => !childUntouched(l))) return REPEAT_CHILD_CHANGED;
  }
  return null;
}

/**
 * The refusal when anyone but the owner could reach the layer, or any other item mentions it (a map or a
 * collection is the only way a phone gets a layer's rows besides its change feed). Read in the same
 * transaction as the copy, under the item lock, so it cannot go stale. Over-counts on purpose.
 */
export async function exposureRefusal(
  query: (sql: string, params: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>,
  itemId: string,
): Promise<string | null> {
  const item = await query('SELECT org_id::text AS org_id, access::text AS access FROM item WHERE id = $1::uuid', [itemId]);
  const row = item.rows[0];
  if (!row) return REPEAT_EXPOSED;
  if (row.access !== 'private') return REPEAT_EXPOSED;
  const shared = await query('SELECT 1 AS n FROM item_share WHERE item_id = $1::uuid LIMIT 1', [itemId]);
  if (shared.rows.length > 0) return REPEAT_EXPOSED;
  const mentions = await query(
    `SELECT 1 AS n FROM item i
     WHERE i.org_id = $1::uuid AND i.deleted_at IS NULL AND i.id <> $2::uuid AND position($2::text in i.data_json::text) > 0
     LIMIT 1`,
    [row.org_id, itemId],
  );
  return mentions.rows.length > 0 ? REPEAT_EXPOSED : null;
}

export const REPEAT_EXPOSED =
  'This layer is shared, or a map, app or collection uses it, so a phone may hold a copy of it. The copy cannot be repeated into it. Copy into a new layer instead.';
