// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { NotificationsModule } from '../notifications/notifications.module.js';
import { OrgInviteAcceptController, OrgInviteAdminController } from './org-invite.controller.js';
import { OrgInviteService } from './org-invite.service.js';

@Module({
  imports: [NotificationsModule],
  controllers: [OrgInviteAdminController, OrgInviteAcceptController],
  providers: [OrgInviteService],
  exports: [OrgInviteService],
})
export class OrgInviteModule {}
