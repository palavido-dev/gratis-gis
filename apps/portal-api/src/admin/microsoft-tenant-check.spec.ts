// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';
import { checkNewMicrosoftMethod, looksLikeSecretId, type MicrosoftEndpoints } from './microsoft-tenant.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const APP = '22222222-2222-4222-8222-222222222222';
const found = (id: string): MicrosoftEndpoints => ({
  tenantId: id,
  authorizationUrl: `https://login.microsoftonline.com/${id}/oauth2/v2.0/authorize`,
  tokenUrl: `https://login.microsoftonline.com/${id}/oauth2/v2.0/token`,
  issuer: `https://login.microsoftonline.com/${id}/v2.0`,
  jwksUrl: `https://login.microsoftonline.com/${id}/discovery/v2.0/keys`,
  logoutUrl: null,
});

function deps(known: string[]) {
  return {
    readEndpoints: jest.fn(async (t: string) => {
      if (!known.includes(t)) throw new BadRequestException('Microsoft does not know that tenant. Check the directory (tenant) ID.');
      return found(t);
    }),
    assertSecret: jest.fn(async () => undefined),
  };
}

describe('checkNewMicrosoftMethod', () => {
  it('passes good values and checks the secret at the tenant token address', async () => {
    const d = deps([TENANT]);
    const out = await checkNewMicrosoftMethod({ tenant: TENANT, clientId: APP, secret: 'abc~DEF.ghi_123-456' }, d);
    expect(out.tenantId).toBe(TENANT);
    expect(d.assertSecret).toHaveBeenCalledWith(found(TENANT).tokenUrl, APP, 'abc~DEF.ghi_123-456');
  });

  it('refuses the same value in both boxes without calling Microsoft', async () => {
    const d = deps([TENANT]);
    await expect(checkNewMicrosoftMethod({ tenant: TENANT, clientId: TENANT.toUpperCase(), secret: 's' }, d)).rejects.toThrow('same value');
    expect(d.readEndpoints).not.toHaveBeenCalled();
  });

  it('says the IDs look swapped when the client ID is the real tenant', async () => {
    const d = deps([TENANT]);
    await expect(checkNewMicrosoftMethod({ tenant: APP, clientId: TENANT, secret: 's' }, d)).rejects.toThrow('look swapped');
    expect(d.assertSecret).not.toHaveBeenCalled();
  });

  it('keeps the plain unknown tenant message when neither ID is a tenant', async () => {
    const d = deps([]);
    await expect(checkNewMicrosoftMethod({ tenant: APP, clientId: TENANT, secret: 's' }, d)).rejects.toThrow('does not know that tenant');
  });

  it('refuses a secret that is a GUID, which is the secret ID and not its value', async () => {
    expect(looksLikeSecretId(` ${APP} `)).toBe(true);
    expect(looksLikeSecretId('abc~DEF.ghi_123-456')).toBe(false);
    const d = deps([TENANT]);
    await expect(checkNewMicrosoftMethod({ tenant: TENANT, clientId: APP, secret: TENANT }, d)).rejects.toThrow('secret ID');
    expect(d.readEndpoints).not.toHaveBeenCalled();
  });

  it('lets a refused secret from Microsoft through as its own error', async () => {
    const d = deps([TENANT]);
    d.assertSecret.mockRejectedValueOnce(new BadRequestException('Microsoft does not accept that client secret'));
    await expect(checkNewMicrosoftMethod({ tenant: TENANT, clientId: APP, secret: 's' }, d)).rejects.toThrow('does not accept');
  });
});
