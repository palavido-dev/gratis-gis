// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomBytes } from 'node:crypto';

import { resetTenancyModeForTests } from '../common/tenancy.js';
import { runWithHost } from '../common/tenant-host.js';
import { expectedRedirectOrigin } from '../common/redirect-origin.js';
import { ExportAgoService } from './export-ago.service.js';

const saved = { ...process.env };
function env(vars: Record<string, string | undefined>): void {
  process.env = { ...saved, CREDENTIAL_ENCRYPTION_KEY: saved.CREDENTIAL_ENCRYPTION_KEY ?? randomBytes(32).toString('base64') };
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetTenancyModeForTests();
}
afterAll(() => {
  process.env = saved;
  resetTenancyModeForTests();
});

const user = { id: 'u1', orgId: 'o1' } as never;
const conn = { id: 'c1', orgUrl: 'https://acme.maps.arcgis.com', clientId: 'client' };

function service(): ExportAgoService {
  const connections = { getById: jest.fn(async () => conn) };
  return new ExportAgoService(
    {} as never,
    connections as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
}

function start(redirectUri: string) {
  return service().startSignIn(user, { connectionId: 'c1', redirectUri, categories: ['files'], acknowledge: true });
}

describe('ArcGIS export sign-in: where the admin may be sent back to', () => {
  describe('one address (single mode)', () => {
    it('accepts the configured portal address and nothing else', async () => {
      env({ GRATIS_TENANCY: undefined, CLOUD_BASE_DOMAIN: undefined, PORTAL_BASE_URL: 'https://portal.example', PUBLIC_URL: undefined });
      await expect(start('https://portal.example/cb')).resolves.toMatchObject({ authorizeUrl: expect.any(String) });
      await expect(start('https://evil.example/cb')).rejects.toThrow(/own address/);
      await expect(start('https://portal.example.evil.example/cb')).rejects.toThrow(/own address/);
    });

    it('falls back to PUBLIC_URL when PORTAL_BASE_URL is not set', async () => {
      env({ GRATIS_TENANCY: undefined, PORTAL_BASE_URL: undefined, PUBLIC_URL: 'https://public.example' });
      await expect(start('https://public.example/cb')).resolves.toBeDefined();
      await expect(start('https://portal.example/cb')).rejects.toThrow(/own address/);
    });

    it('refuses everything when no address is configured (fails closed)', async () => {
      env({ GRATIS_TENANCY: undefined, PORTAL_BASE_URL: undefined, PUBLIC_URL: undefined });
      expect(expectedRedirectOrigin()).toBeNull();
      await expect(start('https://portal.example/cb')).rejects.toThrow(/not configured/);
    });

    it('refuses everything when the configured address is not a URL', async () => {
      env({ GRATIS_TENANCY: undefined, PORTAL_BASE_URL: 'not a url', PUBLIC_URL: undefined });
      await expect(start('https://portal.example/cb')).rejects.toThrow(/not configured/);
    });
  });

  describe('an address per organization (routed by address)', () => {
    const acme = { slug: 'acme', orgId: 'o1', host: 'acme.cloud.test' };

    it('accepts the org\'s own address, whatever PUBLIC_URL says', async () => {
      env({ GRATIS_TENANCY: 'multi', CLOUD_BASE_DOMAIN: 'cloud.test', PUBLIC_URL: 'https://app.cloud.test', PORTAL_BASE_URL: undefined });
      await runWithHost(acme, async () => {
        await expect(start('https://acme.cloud.test/cb')).resolves.toBeDefined();
      });
    });

    it('refuses another org\'s address and the shared address', async () => {
      env({ GRATIS_TENANCY: 'multi', CLOUD_BASE_DOMAIN: 'cloud.test', PUBLIC_URL: 'https://app.cloud.test', PORTAL_BASE_URL: undefined });
      await runWithHost(acme, async () => {
        await expect(start('https://globex.cloud.test/cb')).rejects.toThrow(/own address/);
        await expect(start('https://app.cloud.test/cb')).rejects.toThrow(/own address/);
      });
    });

    it('works with no PUBLIC_URL at all, because the request itself names the org', async () => {
      env({ GRATIS_TENANCY: 'multi', CLOUD_BASE_DOMAIN: 'cloud.test', PUBLIC_URL: undefined, PORTAL_BASE_URL: undefined });
      await runWithHost(acme, async () => {
        await expect(start('https://acme.cloud.test/cb')).resolves.toBeDefined();
      });
    });
  });

  it('still insists on https', async () => {
    env({ PORTAL_BASE_URL: 'https://portal.example' });
    await expect(start('http://portal.example/cb')).rejects.toThrow(/https/);
  });
});
