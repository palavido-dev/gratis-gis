// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Request paths for the item read tools, kept apart from the tool
 * handlers so they can be tested against the parameter names
 * portal-api reads.
 */

export const LIST_ITEMS_DEFAULT_LIMIT = 25;
export const LIST_ITEMS_MAX_LIMIT = 100;

/** Lowered from 1000: a polygon layer at that size can fill a context
 *  window. query_features is the tool for anything bigger. */
export const READ_FEATURES_DEFAULT_LIMIT = 100;

export interface ListItemsArgs {
  type?: string | undefined;
  types?: readonly string[] | undefined;
  query?: string | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
  bbox?: readonly number[] | undefined;
  mine?: boolean | undefined;
  ownerId?: string | undefined;
}

/** GET /api/items reads the free-text search from `q`. Sending
 *  `query` was silently ignored, so a search returned any items.
 *  `type` takes one type or a comma-separated list. */
export function buildListItemsPath(args: ListItemsArgs): string {
  const params = new URLSearchParams();
  const types = [
    ...new Set([...(args.type ? [args.type] : []), ...(args.types ?? [])]),
  ];
  if (types.length > 0) params.set('type', types.join(','));
  if (args.query) params.set('q', args.query);
  if (args.bbox && args.bbox.length === 4) params.set('bbox', args.bbox.join(','));
  if (args.mine === true) params.set('mine', 'true');
  if (args.ownerId) params.set('ownerId', args.ownerId);
  params.set('limit', String(args.limit ?? LIST_ITEMS_DEFAULT_LIMIT));
  if (args.offset !== undefined && args.offset > 0) {
    params.set('offset', String(args.offset));
  }
  return `/api/items?${params.toString()}`;
}

/** Per-sublayer route when `layerKey` is given (it honours `limit`);
 *  otherwise the item-level dump, which takes no limit, so callers
 *  must trim the result themselves (capFeatureCollection). */
export function buildReadLayerPath(args: {
  itemId: string;
  layerKey?: string | undefined;
  limit: number;
}): string {
  return args.layerKey
    ? `/api/items/${args.itemId}/layers/${encodeURIComponent(args.layerKey)}/geojson?limit=${args.limit}`
    : `/api/items/${args.itemId}/geojson`;
}
