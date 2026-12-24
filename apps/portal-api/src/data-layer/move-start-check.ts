// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Prisma } from '@prisma/client';

/**
 * True when anyone besides the owner could reach this data layer, so a move must not start on it: the item
 * is not private, it has a share, or a shared item mentions it, directly or through another item that
 * mentions it (a collection reaches a layer through the map that holds it). It runs inside the same
 * transaction, under the same row lock, that sets the move state, so the answer cannot go stale before the
 * state is written.
 *
 * The match is on the layer's id appearing anywhere in the other item's data, which over-counts a little on
 * purpose: a refusal is cheap to clear (take the layer out of the shared item) and a miss publishes a
 * half-made copy.
 */
export async function isOpenToOthers(
  tx: Prisma.TransactionClient,
  item: { id: string; orgId: string; access: string },
  limit = 500,
): Promise<boolean> {
  if (item.access !== 'private') return true;
  const shares = await tx.itemShare.count({ where: { itemId: item.id } });
  if (shares > 0) return true;
  // One hop: every item whose data mentions the layer, shared or not. Shared ones come first, so the 500 row
  // limit can never hide a shared one behind private ones.
  const first = await tx.$queryRaw<Array<{ id: string; shared: boolean }>>`
    SELECT i.id::text AS id,
           (i.access::text <> 'private'
            OR EXISTS (SELECT 1 FROM "item_share" s WHERE s.item_id = i.id)) AS shared
    FROM "item" i
    WHERE i.org_id = ${item.orgId}::uuid
      AND i.deleted_at IS NULL
      AND i.id <> ${item.id}::uuid
      AND position(${item.id} in i.data_json::text) > 0
    ORDER BY shared DESC, i.id
    LIMIT ${limit}`;
  if (first.some((r) => r.shared)) return true;
  if (first.length === 0) return false;
  // Two hops: a shared item that mentions one of those (a shared collection pointing at a private map).
  const ids = first.map((r) => r.id);
  const second = await tx.$queryRaw<Array<{ n: number }>>`
    SELECT 1 AS n
    FROM "item" i
    WHERE i.org_id = ${item.orgId}::uuid
      AND i.deleted_at IS NULL
      AND (i.access::text <> 'private'
           OR EXISTS (SELECT 1 FROM "item_share" s WHERE s.item_id = i.id))
      AND EXISTS (SELECT 1 FROM unnest(${ids}::text[]) AS u(x) WHERE position(u.x in i.data_json::text) > 0)
    LIMIT 1`;
  return second.length > 0;
}
