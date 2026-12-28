// SPDX-License-Identifier: AGPL-3.0-or-later
import type { AuthUser } from '../auth/auth-sync.service.js';

/**
 * Whether this admin's own sign-in proves the method works with its
 * present settings: they came through the method, the token says when they
 * signed in, and either nothing about its client ID, addresses or secret
 * changed since, or they signed in after the change. A token with no sign-in
 * time (`auth_time`), or a change time that cannot be read, is not proof.
 */
export function signedInAfterChange(
  user: Pick<AuthUser, 'signedInVia' | 'signedInAt'>,
  alias: string,
  identityChangedAt: string | null | undefined,
): boolean {
  if (user.signedInVia !== alias) return false;
  if (typeof user.signedInAt !== 'number') return false;
  if (identityChangedAt == null) return true;
  const changed = Date.parse(identityChangedAt);
  if (Number.isNaN(changed)) return false;
  return user.signedInAt * 1000 >= changed;
}

/**
 * Whether the portal has accepted a sign-in through the method with its
 * present settings: one is recorded, and it is not older than the last change
 * to the client ID, addresses or secret.
 */
export function acceptedSinceChange(acceptedAt: string | null | undefined, identityChangedAt: string | null | undefined): boolean {
  if (!acceptedAt) return false;
  const accepted = Date.parse(acceptedAt);
  if (Number.isNaN(accepted)) return false;
  if (!identityChangedAt) return true;
  const changed = Date.parse(identityChangedAt);
  return !Number.isNaN(changed) && accepted >= changed;
}
