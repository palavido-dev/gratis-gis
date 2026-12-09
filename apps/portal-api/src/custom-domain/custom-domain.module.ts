// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { AdminAuditModule } from '../admin/admin-audit.module.js';
import { InternalOnlyGuard, TlsAskController } from './tls-ask.controller.js';
import { CustomDomainSweepService } from './custom-domain-sweep.service.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { CustomDomainController } from './custom-domain.controller.js';
import { CustomDomainService, DNS_LOOKUP } from './custom-domain.service.js';
import { systemDns } from './dns-check.js';

@Module({
  imports: [AdminAuditModule, NotificationsModule],
  controllers: [CustomDomainController, TlsAskController],
  providers: [CustomDomainService, CustomDomainSweepService, InternalOnlyGuard, { provide: DNS_LOOKUP, useFactory: systemDns }],
  exports: [CustomDomainService],
})
export class CustomDomainModule {}
