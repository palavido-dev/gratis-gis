// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The owner of a public item, as an anonymous reader sees them: a
 * display name and an avatar. The login name is left out because in
 * hosted use it is the person's e-mail address. A person with no full
 * name shows as "Member".
 *
 * The result keeps the `username` key the web app already reads for the
 * "owned by" label, filled with that display name.
 */
export interface PublicOwnerRow {
  id: string;
  username?: string;
  fullName: string | null;
  avatarUrl: string | null;
}

export function publicOwnerName(row: { fullName: string | null } | null | undefined): string {
  return row?.fullName?.trim() || 'Member';
}

export function publicOwner(
  row: PublicOwnerRow | null | undefined,
): { id: string; username: string; fullName: string | null; avatarUrl: string | null } | null {
  if (!row) return null;
  return {
    id: row.id,
    username: publicOwnerName(row),
    fullName: row.fullName,
    avatarUrl: row.avatarUrl,
  };
}
