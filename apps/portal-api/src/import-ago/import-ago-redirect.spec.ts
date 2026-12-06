// SPDX-License-Identifier: AGPL-3.0-or-later
import { resetTenancyModeForTests } from '../common/tenancy.js';
import { runWithHost } from '../common/tenant-host.js';
import { ImportAgoController } from './import-ago.controller.js';

const saved = { ...process.env };
function env(vars: Record<string, string | undefined>): void {
  process.env = { ...saved };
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

function start(redirectUri: string) {
  const controller = new ImportAgoController(
    {} as never,
    {} as never,
    { getById: jest.fn(async () => conn) } as never,
    {} as never,
  );
  return controller.startOauth(user, { connectionId: 'c1', redirectUri } as never);
}

describe('ArcGIS import sign-in: where the token may be sent back to', () => {
  it('accepts the configured portal address and nothing else', async () => {
    env({ GRATIS_TENANCY: undefined, CLOUD_BASE_DOMAIN: undefined, PORTAL_BASE_URL: 'https://portal.example', PUBLIC_URL: undefined });
    await expect(start('https://portal.example/cb')).resolves.toMatchObject({ authorizeUrl: expect.any(String) });
    await expect(start('https://evil.example/cb')).rejects.toThrow(/own address/);
    await expect(start('http://portal.example/cb')).rejects.toThrow(/https/);
  });

  it('refuses everything when no address is configured', async () => {
    env({ GRATIS_TENANCY: undefined, PORTAL_BASE_URL: undefined, PUBLIC_URL: undefined });
    await expect(start('https://portal.example/cb')).rejects.toThrow(/not configured/);
  });

  it("accepts an org's own address when routed by address, and no other org's", async () => {
    env({ GRATIS_TENANCY: 'multi', CLOUD_BASE_DOMAIN: 'cloud.test', PORTAL_BASE_URL: undefined, PUBLIC_URL: undefined });
    await runWithHost({ slug: 'acme', orgId: 'o1', host: 'acme.cloud.test' }, async () => {
      await expect(start('https://acme.cloud.test/cb')).resolves.toBeDefined();
      await expect(start('https://globex.cloud.test/cb')).rejects.toThrow(/own address/);
    });
  });
});
