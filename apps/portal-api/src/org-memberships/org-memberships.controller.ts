// SPDX-License-Identifier: AGPL-3.0-or-later
import { Controller, Get, NotFoundException, Req, UnauthorizedException } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import type { AuthUser } from '../auth/auth-sync.service.js';
import type { KeycloakClaims } from '../auth/jwt.strategy.js';
import { AcceptsLoginWithoutMembership } from '../auth/login-only.decorator.js';
import { Public } from '../auth/public.decorator.js';
import { hostRoutingEnabled } from '../common/tenant-host.js';
import { OrgMembershipsService, type Membership } from './org-memberships.service.js';

/**
 * "Which organizations am I in", asked by a signed-in login at the
 * shared address or at any organization's address. The answer is for
 * the verified token's subject only, and lists only names and
 * addresses. A login that is not a member of the address it asks at
 * still gets its own list: that is how it finds the right one.
 */
@ApiTags('org')
@Controller('org-memberships')
export class OrgMembershipsController {
  constructor(private readonly memberships: OrgMembershipsService) {}

  @Public()
  @AcceptsLoginWithoutMembership()
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  @Get()
  async mine(
    @Req() req: { loginClaims?: KeycloakClaims; user?: AuthUser | null },
  ): Promise<{ organizations: Membership[] }> {
    if (!hostRoutingEnabled()) throw new NotFoundException();
    // A key or a print credential has no login behind it. A login with no
    // member row here has no principal yet, only verified claims.
    const subject =
      req.user == null || req.user.authKind === 'jwt'
        ? (req.user?.loginSubject ?? req.loginClaims?.sub)
        : undefined;
    if (subject === undefined) throw new UnauthorizedException();
    return { organizations: await this.memberships.forSubject(subject) };
  }
}
