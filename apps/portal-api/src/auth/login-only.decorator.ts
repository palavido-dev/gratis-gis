// SPDX-License-Identifier: AGPL-3.0-or-later
import { SetMetadata } from '@nestjs/common';

/**
 * Mark a route that a signed-in login may call before it has a member
 * row in the organization at the address (accepting an invitation).
 * Use it with `@Public()`. The route then reads the token's own claims
 * from `req.loginClaims`, which the guard sets only for such a route.
 */
export const ACCEPTS_LOGIN_WITHOUT_MEMBERSHIP_KEY = 'acceptsLoginWithoutMembership';
export const AcceptsLoginWithoutMembership = () =>
  SetMetadata(ACCEPTS_LOGIN_WITHOUT_MEMBERSHIP_KEY, true);
