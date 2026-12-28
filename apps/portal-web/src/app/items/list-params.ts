// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The scope the server actually listed, which is not always the one in
 * the address: a person who owns nothing and cannot create anything is
 * shown All items when the address names no scope. Paging, filters and
 * the area search must ask for that same list, or "Load more" would
 * page through a different one.
 */
export type ListScope = 'mine' | 'all';

export function listParams(args: {
  scope: ListScope;
  q?: string | null;
  limit?: number;
  offset?: number;
}): URLSearchParams {
  const params = new URLSearchParams();
  if (args.scope === 'mine') params.set('mine', 'true');
  if (args.q) params.set('q', args.q);
  if (args.limit !== undefined) params.set('limit', String(args.limit));
  if (args.offset !== undefined) params.set('offset', String(args.offset));
  return params;
}
