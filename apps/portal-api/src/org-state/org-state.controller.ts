// SPDX-License-Identifier: AGPL-3.0-or-later
import { Controller, Get, Req } from '@nestjs/common';

import { isMultiTenant } from '../common/tenancy.js';
import { runAsSystem } from '../common/tenant-context.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { GuestAllowed } from '../auth/guest-allowed.decorator.js';
import { AllowWhenSuspended } from './allow-when.decorator.js';
import { normalizeOrgState, type OrgStateName } from './org-state.js';

export type OrgStateNotice = {
  state: OrgStateName;
  /** When the state last changed; null in single mode. */
  changedAt: string | null;
};

/**
 * What the web app asks to decide whether to show a banner or the
 * full-page suspended notice. Open to a suspended org's admin; in
 * single mode it always answers `active`.
 */
@Controller('org-state')
export class OrgStateController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @AllowWhenSuspended()
  // Only the org's own state, for the banner a guest sees as anyone does.
  @GuestAllowed()
  async get(@Req() req: { user: AuthUser }): Promise<OrgStateNotice> {
    if (!isMultiTenant()) return { state: 'active', changedAt: null };
    const row = await runAsSystem('org-state', async () =>
      await this.prisma.organization.findFirst({
        where: { id: req.user.orgId },
        select: { state: true, stateChangedAt: true },
      }),
    );
    return {
      state: normalizeOrgState(row?.state),
      changedAt: row?.stateChangedAt?.toISOString() ?? null,
    };
  }
}
