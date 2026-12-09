// SPDX-License-Identifier: AGPL-3.0-or-later
import { Global, Module } from '@nestjs/common';

import { OauthController } from './oauth.controller.js';
import { OauthService } from './oauth.service.js';

@Global()
@Module({
  controllers: [OauthController],
  providers: [OauthService],
  exports: [OauthService],
})
export class OauthModule {}
