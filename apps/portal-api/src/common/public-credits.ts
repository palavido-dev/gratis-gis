// SPDX-License-Identifier: AGPL-3.0-or-later
import { Prisma } from '@prisma/client';

import { isMultiTenant } from './tenancy.js';

/**
 * Names on a public item: who made it and which org it belongs to.
 *
 * A public record, a citation, the public item page and the public
 * lists show these. In multi mode the user and organization tables show
 * a caller only its own org, so for an item of another org (or for a
 * signed-out reader) the relation comes back empty. This fills the gap
 * from `gg_public_item_credits()`, which answers only for items that
 * are public and not in the trash, and returns nothing more than the
 * names a public page already shows.
 *
 * Single mode, and an item of the caller's own org, keep what the
 * relation returned.
 */
type Row = {
  item_id: string;
  owner_id: string;
  owner_username: string;
  owner_full_name: string;
  owner_avatar_url: string | null;
  org_name: string;
};

/** The one thing this file needs of the database client. */
type RawClient = { $queryRaw: <T>(query: Prisma.Sql) => PromiseLike<T> };

type WithRelations = { id: string; owner?: unknown; org?: unknown };

export async function fillPublicCredits<T extends WithRelations>(
  prisma: RawClient,
  rows: T[],
): Promise<T[]> {
  if (!isMultiTenant() || rows.length === 0) return rows;
  const missing = rows.filter((r) => r.owner === null || r.org === null);
  if (missing.length === 0) return rows;
  const found = await prisma.$queryRaw<Row[]>(
    Prisma.sql`SELECT * FROM gg_public_item_credits(${missing.map((r) => r.id)}::uuid[])`,
  );
  const byItem = new Map(found.map((c) => [c.item_id, c]));
  return rows.map((r) => {
    const c = byItem.get(r.id);
    if (!c) return r;
    const next: T = { ...r };
    const slot = next as WithRelations;
    if (r.owner === null) {
      slot.owner = {
        id: c.owner_id,
        username: c.owner_username,
        fullName: c.owner_full_name,
        avatarUrl: c.owner_avatar_url,
      };
    }
    if (r.org === null) slot.org = { name: c.org_name };
    return next;
  });
}
