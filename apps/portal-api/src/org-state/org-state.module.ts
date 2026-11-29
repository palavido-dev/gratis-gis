// SPDX-License-Identifier: AGPL-3.0-or-later
import { Global, Module } from '@nestjs/common';

import { OrgStateService } from './org-state.service.js';
import { OrgStateGuard } from './org-state.guard.js';
import { OrgStateController } from './org-state.controller.js';

/** Global for the same reason PrismaModule is: the guard and the
 *  sign-in hook both need the service without importing a module. */
@Global()
@Module({
  controllers: [OrgStateController],
  providers: [OrgStateService, OrgStateGuard],
  exports: [OrgStateService],
})
export class OrgStateModule {}
