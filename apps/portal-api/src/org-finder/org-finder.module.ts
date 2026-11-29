// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { NotificationsModule } from '../notifications/notifications.module.js';
import { OrgFinderController } from './org-finder.controller.js';
import { OrgFinderService } from './org-finder.service.js';

@Module({
  imports: [NotificationsModule],
  controllers: [OrgFinderController],
  providers: [OrgFinderService],
})
export class OrgFinderModule {}
