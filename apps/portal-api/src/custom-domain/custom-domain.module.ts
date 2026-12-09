// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { AdminAuditModule } from '../admin/admin-audit.module.js';
import { HostOrgResolver } from '../common/host-context.middleware.js';
import { InternalOnlyGuard, TlsAskController } from './tls-ask.controller.js';
import { CustomDomainSweepService } from './custom-domain-sweep.service.js';
import { CustomDomainController } from './custom-domain.controller.js';
import { CustomDomainService, DNS_LOOKUP } from './custom-domain.service.js';
import { systemDns } from './dns-check.js';

@Module({
  imports: [AdminAuditModule],
  controllers: [CustomDomainController, TlsAskController],
  providers: [CustomDomainService, CustomDomainSweepService, HostOrgResolver, InternalOnlyGuard, { provide: DNS_LOOKUP, useFactory: systemDns }],
  exports: [CustomDomainService],
})
export class CustomDomainModule {}
