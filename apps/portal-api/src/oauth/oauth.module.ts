// SPDX-License-Identifier: AGPL-3.0-or-later
import { Global, Module } from '@nestjs/common';

import { McpController } from './mcp.controller.js';
import { McpEndpointService } from './mcp-endpoint.service.js';
import { OauthConsentController } from './oauth-consent.controller.js';
import { OauthController } from './oauth.controller.js';
import { OauthService } from './oauth.service.js';

@Global()
@Module({
  controllers: [OauthController, OauthConsentController, McpController],
  providers: [OauthService, McpEndpointService],
  exports: [OauthService],
})
export class OauthModule {}
