// SPDX-License-Identifier: AGPL-3.0-or-later
import { SetMetadata } from '@nestjs/common';

/**
 * A route (or a whole controller) a member with the `guest` role may
 * reach. Every other route answers a guest 404, and a guest on a
 * @Public() route is treated as signed out. A new route is therefore
 * closed to guests until someone lists it here on purpose. What a guest
 * then sees is still decided by the sharing rules; this only opens the
 * door. See guest-role-design.md.
 */
export const GUEST_ALLOWED_KEY = 'guestAllowed';
export const GuestAllowed = () => SetMetadata(GUEST_ALLOWED_KEY, true);
