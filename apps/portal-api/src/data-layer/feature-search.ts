// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Clean-up helpers for the feature_search tables (migration
// 20261209100000_feature_search). Both tables are keyed by the layer scope,
// like feature_oid, and have no org id.

import { Prisma } from '@prisma/client';

/**
 * Forget every searchable field and stored value of a purged item. Run
 * beside the observation delete in item teardown, in the same transaction.
 */
export async function forgetItemSearch(
  db: Pick<Prisma.TransactionClient, '$executeRaw'>,
  itemId: string,
): Promise<void> {
  const prefix = `data_layer:${itemId}:%`;
  // Fields first, so the write trigger stops adding rows.
  await db.$executeRaw(Prisma.sql`DELETE FROM feature_search_field WHERE scope LIKE ${prefix}`);
  await db.$executeRaw(Prisma.sql`DELETE FROM feature_search WHERE scope LIKE ${prefix}`);
}
