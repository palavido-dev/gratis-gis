// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { OrgMembershipsController } from './org-memberships.controller.js';
import { OrgMembershipsService } from './org-memberships.service.js';

@Module({
  controllers: [OrgMembershipsController],
  providers: [OrgMembershipsService],
  exports: [OrgMembershipsService],
})
export class OrgMembershipsModule {}
