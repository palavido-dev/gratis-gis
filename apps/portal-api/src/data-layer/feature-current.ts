// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Clean-up helper for feature_current (migration 20261210100000).

import { Prisma } from '@prisma/client';

/**
 * Stop keeping the current table for every layer of a purged item and
 * remove its rows. Run BEFORE the item's observation rows are deleted, in
 * the same transaction: with the rows already gone from the table the
 * delete trigger finds nothing to derive again and costs one join, where
 * deleting the log first would derive every feature again to find nothing.
 */
export async function forgetItemCurrent(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  itemId: string,
): Promise<void> {
  const rows = await db.$queryRaw<Array<{ scope: string }>>(
    Prisma.sql`SELECT scope FROM feature_current_scope WHERE scope LIKE ${`data_layer:${itemId}:%`}`,
  );
  for (const { scope } of rows) {
    await db.$queryRaw(Prisma.sql`SELECT gg_feature_current_forget(${scope})`);
  }
}
