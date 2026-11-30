// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { AdminAuditModule } from '../admin/admin-audit.module.js';
import { AdminGuard } from '../admin/admin.guard.js';
import { OperatorOrgGuard } from '../backup/operator-org.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RoutingAdminController } from './routing-admin.controller.js';
import { RoutingController } from './routing.controller.js';
import { RoutingService } from './routing.service.js';

/** Travel time (#857), API side. The worker side is RoutingWorkerModule. */
@Module({
  imports: [PrismaModule, AdminAuditModule],
  controllers: [RoutingController, RoutingAdminController],
  providers: [RoutingService, AdminGuard, OperatorOrgGuard],
})
export class RoutingModule {}
