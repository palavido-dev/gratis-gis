// SPDX-License-Identifier: AGPL-3.0-or-later
import { Global, Module } from '@nestjs/common';
import { PassportModule } from '@nestjs/passport';

import { JwtStrategy } from './jwt.strategy.js';
import { JwtAuthGuard } from './jwt-auth.guard.js';
import { AuthSyncService } from './auth-sync.service.js';
import { ApiKeyService } from './api-key.service.js';
import { ApiKeysController } from './api-keys.controller.js';
import { EsriTokenService } from './esri-token.service.js';
import { McpCallCredentialService } from './mcp-call-credential.service.js';
import { AiCallCredentialService } from './ai-call-credential.service.js';
import { ProviderOnlyService } from './provider-only.service.js';
import { ProviderSignInService } from './provider-sign-in.js';
import { ProviderCheckSettingsService } from './provider-check-settings.service.js';
import { ProviderEnforcementService } from './provider-enforce.service.js';
import { HttpProviderCheckGateway } from './provider-check.gateway.js';
import {
  PROVIDER_CHECK_GATEWAY,
  PROVIDER_CHECK_STORE,
  PrismaProviderCheckStore,
  ProviderCheckService,
} from './provider-check.service.js';
import { AdminAuditModule } from '../admin/admin-audit.module.js';
import { PrintReadCredentialService } from './print-read-credential.service.js';

/**
 * Global, for the same reason PrismaModule is: `JwtAuthGuard` is
 * applied all over the codebase as `@UseGuards(JwtAuthGuard)`, and
 * Nest instantiates a guard referenced by CLASS inside the module
 * context of the controller using it. Once the guard gained an
 * ApiKeyService dependency (#219), every one of those modules needed
 * that provider in scope, and the ones that did not have it failed
 * at boot rather than at compile time. (Prod outage, 2026-08-05: the
 * first module to trip was GeocodingModule.)
 *
 * Making auth global is the honest shape here. Authentication is
 * cross-cutting infrastructure, not a feature dependency, and the
 * alternative is importing AuthModule into a couple of dozen feature
 * modules and remembering to do it again for every future one.
 */
@Global()
@Module({
  imports: [PassportModule.register({ defaultStrategy: 'jwt' }), AdminAuditModule],
  controllers: [ApiKeysController],
  providers: [
    JwtStrategy,
    JwtAuthGuard,
    AuthSyncService,
    ApiKeyService,
    PrintReadCredentialService,
    McpCallCredentialService,
    AiCallCredentialService,
    EsriTokenService,
    ProviderOnlyService,
    ProviderSignInService,
    ProviderCheckService,
    ProviderCheckSettingsService,
    ProviderEnforcementService,
    { provide: PROVIDER_CHECK_STORE, useClass: PrismaProviderCheckStore },
    { provide: PROVIDER_CHECK_GATEWAY, useClass: HttpProviderCheckGateway },
  ],
  exports: [ProviderOnlyService, ProviderSignInService, ProviderCheckService, ProviderCheckSettingsService, AuthSyncService, ApiKeyService, PrintReadCredentialService, McpCallCredentialService, AiCallCredentialService, EsriTokenService],
})
export class AuthModule {}
