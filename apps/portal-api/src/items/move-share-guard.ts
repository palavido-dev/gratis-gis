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

/** Said when a move cannot start because the layer is already open to other people. */
export const MOVE_START_SHARED_MESSAGE =
  'This layer is already shared (it is public, organization wide, shared with someone, or used by a shared map, app, form or collection). ' +
  'Make it private, and take it out of anything shared, before moving it to GratisGIS.';

/**
 * Starting a move is the only protection for the anonymous paths (public pages, OGC, WMS, WMTS, STAC, open
 * data, the anonymous FeatureServer, the public proxy): they decide on `access === 'public'` alone and never
 * ask the shared access check above. A layer that is already public when a move starts would stay open to
 * anyone, half-copied. So a move may only start on a layer nobody else can reach. See
 * move-public-paths.spec.ts, which fails when a new file starts deciding on public access.
 */
