// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, type OnModuleInit } from '@nestjs/common';

import { ProviderCheckSettingsService } from '../auth/provider-check-settings.service.js';
import { isMultiTenant } from '../common/tenancy.js';
import { KeycloakAdminService } from './keycloak-admin.service.js';

/**
 * Tells the sign-in age check which SAML methods Keycloak holds, so one made by hand (no pin) is limited too.
 * Where one realm serves many organizations the owner of each method is not known here, so only pinned methods count.
 */
@Injectable()
export class SamlMethodSource implements OnModuleInit {
  constructor(
    private readonly keycloak: KeycloakAdminService,
    private readonly settings: ProviderCheckSettingsService,
  ) {}

  onModuleInit(): void {
    this.settings.setSamlLister(async () => {
      if (isMultiTenant()) return [];
      return (await this.keycloak.listIdentityProviders()).filter((p) => p.providerId === 'saml').map((p) => p.alias);
    });
  }
}
