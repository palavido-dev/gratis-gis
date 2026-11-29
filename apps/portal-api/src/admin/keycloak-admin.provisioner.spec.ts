// SPDX-License-Identifier: AGPL-3.0-or-later
import { ServiceUnavailableException } from '@nestjs/common';

import { KeycloakAdminService } from './keycloak-admin.service.js';

describe('address registration account', () => {
  const keys = [
    'KEYCLOAK_ADMIN_CLIENT_ID',
    'KEYCLOAK_ADMIN_CLIENT_SECRET',
    'KEYCLOAK_PROVISIONER_CLIENT_ID',
    'KEYCLOAK_PROVISIONER_CLIENT_SECRET',
  ];
  const saved = new Map<string, string | undefined>();
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    for (const k of keys) saved.set(k, process.env[k]);
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'portal-api-admin';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'admin-secret';
    delete process.env.KEYCLOAK_PROVISIONER_CLIENT_ID;
    delete process.env.KEYCLOAK_PROVISIONER_CLIENT_SECRET;
    fetchSpy = jest.spyOn(globalThis, 'fetch');
  });
  afterEach(() => {
    fetchSpy.mockRestore();
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const service = () => new KeycloakAdminService({} as never, { shouldRun: () => false } as never);

  it('does not fall back to the API account when the narrow account is not set', async () => {
    const kc = service();
    expect(kc.addressRegistrationConfigured()).toBe(false);
    await expect(kc.ensureWebClientHosts(['https://a.example.test'])).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    await expect(kc.webClientMissingHosts(['https://a.example.test'])).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    // Not even a token request for the API account was made.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reports configured once both values are set', () => {
    process.env.KEYCLOAK_PROVISIONER_CLIENT_ID = 'portal-provisioner';
    process.env.KEYCLOAK_PROVISIONER_CLIENT_SECRET = 's';
    expect(service().addressRegistrationConfigured()).toBe(true);
  });
});
