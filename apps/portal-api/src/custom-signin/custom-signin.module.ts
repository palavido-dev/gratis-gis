// SPDX-License-Identifier: AGPL-3.0-or-later
import { Global, Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module.js';
import { CustomSigninController } from './custom-signin.controller.js';
import { CustomSigninSweepService } from './custom-signin-sweep.service.js';
import { CustomSigninService } from './custom-signin.service.js';

@Global()
@Module({
  imports: [AuthModule],
  controllers: [CustomSigninController],
  providers: [CustomSigninService, CustomSigninSweepService],
  exports: [CustomSigninService],
})
export class CustomSigninModule {}
