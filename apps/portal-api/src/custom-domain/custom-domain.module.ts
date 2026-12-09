// SPDX-License-Identifier: AGPL-3.0-or-later
import { Module } from '@nestjs/common';

import { AdminAuditModule } from '../admin/admin-audit.module.js';
import { CustomDomainController } from './custom-domain.controller.js';
import { CustomDomainService, DNS_LOOKUP } from './custom-domain.service.js';
import { systemDns } from './dns-check.js';

@Module({
  imports: [AdminAuditModule],
  controllers: [CustomDomainController],
  providers: [CustomDomainService, { provide: DNS_LOOKUP, useFactory: systemDns }],
  exports: [CustomDomainService],
})
export class CustomDomainModule {}
