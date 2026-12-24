// SPDX-License-Identifier: AGPL-3.0-or-later

/** How many collections one request asks for. */
export const COLLECTIONS_PAGE = 100;
/** A stop for a list that never ends (10,000 collections). */
const MAX_PAGES = 100;

/**
 * Every data_collection the person can open, read page by page. The portal sends 500 rows at most when asked for
 * none, so a list read in one request silently lost the collections past that. A row met twice (the list moved
 * between two pages) counts once. A failed page throws: a list with a hole in it is never shown as whole.
 */
export async function readAllCollections<T extends { id: string }>(
  get: (path: string) => Promise<T[]>,
  pageSize: number = COLLECTIONS_PAGE,
): Promise<T[]> {
  const seen = new Map<string, T>();
  for (let page = 0; page < MAX_PAGES; page++) {
    const rows = await get(
      `/api/items?type=data_collection&full=1&limit=${pageSize}&offset=${page * pageSize}`,
    );
    for (const row of rows) seen.set(row.id, row);
    if (rows.length < pageSize) break;
  }
  return [...seen.values()];
}
