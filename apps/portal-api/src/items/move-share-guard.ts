// SPDX-License-Identifier: AGPL-3.0-or-later
//
// While a layer is being moved to GratisGIS (the ArcGIS Pro add-in) it is incomplete: part of the rows may
// be missing and nothing has been checked. The rule that keeps nobody else from using it: the item stays
// private to the person moving it until the move is switched, and the server refuses every way of sharing
// it. This module holds the pure part: which move states count, and the message.

/**
 * Move states in which the layer may be a half-made copy. Abandoned counts: a dead copy can be partial, so
 * it stays guarded until a person releases it on purpose. Switched and switched back do not.
 */
export const OPEN_MOVE_STATES: ReadonlySet<string> = new Set(['copying', 'copied', 'verified', 'abandoned']);

/** True when any layer of this item's data is in an open move. */
export function hasOpenMove(data: unknown): boolean {
  const layers = (data as { layers?: unknown } | null)?.layers;
  if (!Array.isArray(layers)) return false;
  return layers.some((l) => {
    const state = (l as { moveState?: { state?: unknown } } | null)?.moveState?.state;
    return typeof state === 'string' && OPEN_MOVE_STATES.has(state);
  });
}

/**
 * The one rule where access is decided: while a layer's move is open, only its owner and the admins of its
 * organization may reach it, however they get there (a share, a group, a map, a collection, a link). Pure
 * and in memory, on data the caller already loaded, so an ordinary layer costs no query.
 */
export function blocksForOpenMove(
  user: { id: string; orgId: string; orgRole?: string },
  item: { type: string; ownerId: string; orgId: string; data?: unknown },
): boolean {
  if (item.type !== 'data_layer') return false;
  if (!hasOpenMove(item.data)) return false;
  if (item.ownerId === user.id) return false;
  return !(user.orgRole === 'admin' && user.orgId === item.orgId);
}

export const MOVE_SHARE_MESSAGE =
  'This layer is being moved to GratisGIS. It stays private to the person moving it until the move is switched, so it cannot be shared, made visible to the organization or public, or put in a map, app or collection that others can open.';
