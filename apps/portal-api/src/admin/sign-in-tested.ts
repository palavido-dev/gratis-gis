// SPDX-License-Identifier: AGPL-3.0-or-later
import type { AuthUser } from '../auth/auth-sync.service.js';

/**
 * Whether this admin's own sign-in proves the method works with its
 * present settings: they came through the method, and either nothing about
 * its client ID, addresses or secret changed since, or they signed in after
 * the change. A token with no sign-in time, or a change time that cannot be
 * read, counts as not proven.
 */
export function signedInAfterChange(
  user: Pick<AuthUser, 'signedInVia' | 'signedInAt'>,
  alias: string,
  identityChangedAt: string | null | undefined,
): boolean {
  if (user.signedInVia !== alias) return false;
  if (identityChangedAt == null) return true;
  const changed = Date.parse(identityChangedAt);
  if (Number.isNaN(changed)) return false;
  if (typeof user.signedInAt !== 'number') return false;
  return user.signedInAt * 1000 >= changed;
}
