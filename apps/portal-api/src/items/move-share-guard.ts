// SPDX-License-Identifier: AGPL-3.0-or-later
//
// While a layer is being moved to GratisGIS (the ArcGIS Pro add-in) it is incomplete: part of the rows may
// be missing and nothing has been checked. The rule that keeps nobody else from using it: the item stays
// private to the person moving it until the move is switched, and the server refuses every way of sharing
// it. This module holds the pure part: which move states count, and the message.

/** Move states in which the layer is a half-made copy. Switched, switched back and abandoned are not. */
export const OPEN_MOVE_STATES: ReadonlySet<string> = new Set(['copying', 'copied', 'verified']);

/** True when any layer of this item's data is in an open move. */
export function hasOpenMove(data: unknown): boolean {
  const layers = (data as { layers?: unknown } | null)?.layers;
  if (!Array.isArray(layers)) return false;
  return layers.some((l) => {
    const state = (l as { moveState?: { state?: unknown } } | null)?.moveState?.state;
    return typeof state === 'string' && OPEN_MOVE_STATES.has(state);
  });
}

export const MOVE_SHARE_MESSAGE =
  'This layer is being moved to GratisGIS. It stays private to the person moving it until the move is switched, so it cannot be shared, made visible to the organization or public, or put in a map, app or collection that others can open.';
