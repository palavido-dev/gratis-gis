// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';

import { KeycloakAdminService } from '../admin/keycloak-admin.service.js';
import { tenantOrigin } from './operator-config.js';

/**
 * An organization's own address, `<slug>.<base>`: letting sign-in
 * come back to it, and checking that it answers.
 */
@Injectable()
export class TenantHostService {
  constructor(private readonly keycloak: KeycloakAdminService) {}

  /** Add the address to the web client in Keycloak. Safe to repeat. */
  async register(slug: string): Promise<void> {
    const origin = tenantOrigin(slug);
    if (origin === null) {
      throw new Error('CLOUD_BASE_DOMAIN is not set, so there is no address to register');
    }
    await this.keycloak.ensureWebClientHost(origin);
  }

  /**
   * Check that something answers at the address. Any reply below 500
   * counts: a new org is still being set up, so its own address may
   * well answer "not found" at this point. Skipped when
   * OPERATOR_CONFIRM_HOST is `0`, for a local stack with no DNS.
   */
  async confirm(slug: string): Promise<void> {
    if (process.env.OPERATOR_CONFIRM_HOST === '0') return;
    const origin = tenantOrigin(slug);
    if (origin === null) throw new Error('CLOUD_BASE_DOMAIN is not set');
    let res: Response;
    try {
      res = await fetch(`${origin}/health`, {
        signal: AbortSignal.timeout(8000),
        redirect: 'manual',
      });
    } catch {
      throw new Error(`The address ${origin} did not answer`);
    }
    await res.body?.cancel();
    if (res.status >= 500) {
      throw new Error(`The address ${origin} answered with an error (${res.status})`);
    }
  }
}
