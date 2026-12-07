// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Run-time index DDL on the shared `observation` table, through the
// owner-rights functions from migration 20261207100000 (RB-06 step 7).
// The restricted app login cannot change tables, so the app never sends
// CREATE INDEX or DROP INDEX itself. It calls these functions with
// values, and the function builds the statement from validated pieces,
// checks the caller may touch that layer, and runs it with the table
// owner's rights. On a self-hosted install the caller is the owner and
// the result is the same index the old inline DDL built.

/** What the helpers need from Prisma: a client or a transaction client. */
export interface ObservationDdlClient {
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>;
}

/**
 * Build one partial trigram index on observation for a layer scope.
 * Returns true when this call created it, false when it already existed.
 * The caller sets `statement_timeout` and `lock_timeout` for the build
 * with SET LOCAL in the same transaction.
 */
export async function createObservationTextIndex(
  db: ObservationDdlClient,
  name: string,
  field: string,
  scope: string,
): Promise<boolean> {
  const rows = await db.$queryRaw<Array<{ created: boolean }>>`
    SELECT gg_create_observation_text_index(${name}, ${field}, ${scope}) AS created
  `;
  return rows[0]?.created === true;
}

/** Drop one such index. Returns true when an index was dropped. */
export async function dropObservationIndex(
  db: ObservationDdlClient,
  name: string,
): Promise<boolean> {
  const rows = await db.$queryRaw<Array<{ dropped: boolean }>>`
    SELECT gg_drop_observation_index(${name}) AS dropped
  `;
  return rows[0]?.dropped === true;
}
