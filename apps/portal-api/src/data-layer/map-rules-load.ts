// SPDX-License-Identifier: AGPL-3.0-or-later
import { Prisma } from '@prisma/client';
import { cachedMapRules, mapRulesFor, type MapRules } from './map-answer-write.js';

/**
 * The map rules for one layer, loaded from the forms linked to its item (the same rows the features service reads),
 * through the short-lived cache. `db` is any Prisma client or transaction.
 */
export async function loadMapRules(
  db: { $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T> },
  itemId: string,
  layerId: string,
): Promise<MapRules> {
  return cachedMapRules(itemId, layerId, async () => {
    const limit = 200;
    const rows = await db.$queryRaw<Array<{ data: unknown }>>(
      Prisma.sql`SELECT data_json AS data FROM item WHERE type = 'form' AND deleted_at IS NULL AND data_json @> ${JSON.stringify({ linkedLayerId: itemId })}::jsonb ORDER BY id LIMIT ${limit + 1}`,
    );
    return mapRulesFor(rows.slice(0, limit).map((r) => r.data), layerId);
  });
}
