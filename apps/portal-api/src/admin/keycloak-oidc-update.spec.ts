// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

import { KeycloakAdminService } from './keycloak-admin.service.js';

describe('KeycloakAdminService.updateOidcProvider', () => {
  const row = {
    alias: 'microsoft',
    displayName: 'Microsoft',
    config: { clientId: 'c1', clientSecret: '**********', tokenUrl: 'https://x.example.com/t', authorizationUrl: 'https://x.example.com/a' },
  };

  function build() {
    const svc = new KeycloakAdminService({} as never, {} as never);
    const calls: Array<{ url: string; method: string; body?: string | undefined }> = [];
    (svc as never as { getAccessToken: () => Promise<string> }).getAccessToken = async () => 't';
    (svc as never as { adminUrl: (p: string) => string }).adminUrl = (p) => `http://kc${p}`;
    globalThis.fetch = jest.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body as string | undefined });
      return new Response(init?.method === 'PUT' ? null : JSON.stringify(row), { status: init?.method === 'PUT' ? 204 : 200 });
    }) as never;
    return { svc, calls };
  }

  it('keeps the stored secret when only the name changes', async () => {
    const { svc, calls } = build();
    await svc.updateOidcProvider('microsoft', { displayName: 'Work' });
    const put = calls.find((c) => c.method === 'PUT');
    expect(JSON.parse(put!.body!).config.clientSecret).toBe('**********');
  });

  it('asks for the secret again when the client ID changes', async () => {
    const { svc, calls } = build();
    await expect(svc.updateOidcProvider('microsoft', { clientId: 'c2' })).rejects.toBeInstanceOf(BadRequestException);
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('sends a new secret with a changed client ID', async () => {
    const { svc, calls } = build();
    await svc.updateOidcProvider('microsoft', { clientId: 'c2', clientSecret: 'fresh' });
    const body = JSON.parse(calls.find((c) => c.method === 'PUT')!.body!);
    expect(body.config).toMatchObject({ clientId: 'c2', clientSecret: 'fresh' });
  });

  const NEW = '11111111-2222-4333-8444-555555555555';
  const OLD = '99999999-2222-4333-8444-555555555555';
  const found = {
    tenantId: NEW,
    authorizationUrl: `https://login.microsoftonline.com/${NEW}/oauth2/v2.0/authorize`,
    tokenUrl: `https://login.microsoftonline.com/${NEW}/oauth2/v2.0/token`,
    issuer: `https://login.microsoftonline.com/${NEW}/v2.0`,
    jwksUrl: `https://login.microsoftonline.com/${NEW}/discovery/v2.0/keys`,
    logoutUrl: `https://login.microsoftonline.com/${NEW}/oauth2/v2.0/logout`,
  };
  const oldRow = () =>
    ({
      clientId: 'c1',
      clientSecret: '**********',
      authorizationUrl: `https://login.microsoftonline.com/${OLD}/oauth2/v2.0/authorize`,
      tokenUrl: `https://login.microsoftonline.com/${OLD}/oauth2/v2.0/token`,
      issuer: `https://sts.windows.net/${OLD}/`,
      jwksUrl: `https://login.microsoftonline.com/${OLD}/discovery/v2.0/keys`,
      logoutUrl: `https://login.microsoftonline.com/${OLD}/oauth2/v2.0/logout`,
      userInfoUrl: 'https://graph.microsoft.com/oidc/userinfo',
    }) as never;

  it('takes every address from the new tenant\'s own discovery document and tries the secret there', async () => {
    row.config = oldRow();
    const { svc, calls } = build();
    const readEndpoints = jest.fn(async () => found);
    const assertSecret = jest.fn(async () => undefined);
    svc.microsoft = { readEndpoints, assertSecret };
    // The admin typed a domain name; the server asks Microsoft and gets the real ID.
    await svc.updateOidcProvider('microsoft', {
      authorizationUrl: 'https://login.microsoftonline.com/contoso.com/oauth2/v2.0/authorize',
      tokenUrl: 'https://login.microsoftonline.com/contoso.com/oauth2/v2.0/token',
      clientSecret: 'fresh',
    });
    expect(readEndpoints).toHaveBeenCalledWith('contoso.com');
    expect(assertSecret).toHaveBeenCalledWith(found.tokenUrl, 'c1', 'fresh');
    const cfg = JSON.parse(calls.find((c) => c.method === 'PUT')!.body!).config;
    expect(cfg).toMatchObject({
      authorizationUrl: found.authorizationUrl,
      tokenUrl: found.tokenUrl,
      issuer: found.issuer,
      jwksUrl: found.jwksUrl,
      logoutUrl: found.logoutUrl,
      userInfoUrl: 'https://graph.microsoft.com/oidc/userinfo',
      clientSecret: 'fresh',
    });
  });

  it('saves nothing when Microsoft cannot be read or rejects the secret', async () => {
    for (const fail of ['read', 'secret'] as const) {
      row.config = oldRow();
      const { svc, calls } = build();
      svc.microsoft = {
        readEndpoints: jest.fn(async () => {
          if (fail === 'read') throw new BadRequestException('Microsoft does not know that tenant.');
          return found;
        }),
        assertSecret: jest.fn(async () => {
          throw new BadRequestException('Microsoft does not accept that client secret for this tenant.');
        }),
      };
      await expect(
        svc.updateOidcProvider('microsoft', {
          authorizationUrl: `https://login.microsoftonline.com/${NEW}/oauth2/v2.0/authorize`,
          tokenUrl: `https://login.microsoftonline.com/${NEW}/oauth2/v2.0/token`,
          clientSecret: 'fresh',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    }
  });

  it('refuses a change to only one of the two addresses when it makes them name different tenants', async () => {
    row.config = oldRow();
    const { svc, calls } = build();
    svc.microsoft = { readEndpoints: jest.fn(async () => found), assertSecret: jest.fn(async () => undefined) };
    await expect(
      svc.updateOidcProvider('microsoft', {
        authorizationUrl: `https://login.microsoftonline.com/${NEW}/oauth2/v2.0/authorize`,
      }),
    ).rejects.toThrow(/different Microsoft tenants/);
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('refuses the any-account tenants and mismatched tenants, but not an edit that leaves the addresses alone', async () => {
    for (const t of ['common', 'organizations', 'consumers']) {
      row.config = oldRow();
      const { svc, calls } = build();
      await expect(
        svc.updateOidcProvider('microsoft', {
          authorizationUrl: `https://login.microsoftonline.com/${t}/oauth2/v2.0/authorize`,
          tokenUrl: `https://login.microsoftonline.com/${t}/oauth2/v2.0/token`,
          clientSecret: 'fresh',
        }),
      ).rejects.toThrow(/own directory/);
      expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    }
    row.config = oldRow();
    let b = build();
    await expect(
      b.svc.updateOidcProvider('microsoft', {
        authorizationUrl: `https://login.microsoftonline.com/${OLD}/oauth2/v2.0/authorize`,
        tokenUrl: `https://login.microsoftonline.com/${NEW}/oauth2/v2.0/token`,
        clientSecret: 'fresh',
      }),
    ).rejects.toThrow(/different Microsoft tenants/);
    // A method saved with "common" earlier still takes a name change.
    row.config = {
      clientId: 'c1',
      clientSecret: '**********',
      authorizationUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
      tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    } as never;
    b = build();
    await b.svc.updateOidcProvider('microsoft', {
      displayName: 'Work',
      authorizationUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
      tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    });
    expect(b.calls.some((c) => c.method === 'PUT')).toBe(true);
  });

  it('puts the method back when the role for new people cannot be saved', async () => {
    row.config = oldRow();
    const { svc, calls } = build();
    const good = globalThis.fetch as unknown as jest.Mock;
    const orig = good.getMockImplementation()!;
    good.mockImplementation(async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith('/mappers')) return new Response('nope', { status: 500 });
      return orig(url, init);
    });
    await expect(svc.updateOidcProvider('microsoft', { displayName: 'Work', defaultRole: 'contributor' })).rejects.toThrow();
    const puts = calls.filter((c) => c.method === 'PUT');
    expect(puts).toHaveLength(2);
    expect(JSON.parse(puts[1]!.body!).config.clientId).toBe('c1');
  });

  it('leaves the other addresses alone when the tenant does not change', async () => {
    row.config = {
      clientId: 'c1',
      clientSecret: '**********',
      authorizationUrl: 'https://login.microsoftonline.com/t/oauth2/v2.0/authorize',
      tokenUrl: 'https://login.microsoftonline.com/t/oauth2/v2.0/token',
      issuer: 'https://login.microsoftonline.com/t/v2.0',
    } as never;
    const { svc, calls } = build();
    await svc.updateOidcProvider('microsoft', { displayName: 'Work' });
    expect(JSON.parse(calls.find((c) => c.method === 'PUT')!.body!).config.issuer).toBe('https://login.microsoftonline.com/t/v2.0');
  });
  it('says when the client ID, an address or the secret changed, and only then', async () => {
    const fresh = () =>
      ({
        clientId: 'c1',
        clientSecret: '**********',
        tokenUrl: 'https://x.example.com/t',
        authorizationUrl: 'https://x.example.com/a',
      }) as never;
    row.config = fresh();
    let { svc } = build();
    await expect(svc.updateOidcProvider('microsoft', { displayName: 'Work', domain: 'example.org' })).resolves.toEqual({ identityChanged: false });

    row.config = fresh();
    ({ svc } = build());
    await expect(svc.updateOidcProvider('microsoft', { clientId: 'c2', clientSecret: 'fresh' })).resolves.toEqual({ identityChanged: true });

    row.config = fresh();
    ({ svc } = build());
    await expect(svc.updateOidcProvider('microsoft', { clientSecret: 'fresh' })).resolves.toEqual({ identityChanged: true });

    row.config = fresh();
    ({ svc } = build());
    await expect(svc.updateOidcProvider('microsoft', { authorizationUrl: 'https://x.example.com/a2' })).resolves.toEqual({ identityChanged: true });

    // The same values sent again are not a change.
    row.config = fresh();
    ({ svc } = build());
    await expect(
      svc.updateOidcProvider('microsoft', { clientId: 'c1', authorizationUrl: 'https://x.example.com/a' }),
    ).resolves.toEqual({ identityChanged: false });
  });

  it('keeps the button type in step with the sign-in address', async () => {
    row.config = { clientId: 'c1', clientSecret: '**********', tokenUrl: 'https://x.example.com/t', authorizationUrl: 'https://x.example.com/a', 'kcTheme-kind': 'microsoft' } as never;
    const { svc, calls } = build();
    await svc.updateOidcProvider('microsoft', { displayName: 'Work' });
    const body = JSON.parse(calls.find((c) => c.method === 'PUT')!.body!);
    // The address is not Microsoft's, so a stale type does not stay.
    expect(body.config).not.toHaveProperty('kcTheme-kind');

    row.config = {
      clientId: 'c1',
      clientSecret: '**********',
      tokenUrl: 'https://accounts.google.com/o/oauth2/token',
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    } as never;
    const second = build();
    await second.svc.updateOidcProvider('microsoft', { displayName: 'Work' });
    expect(JSON.parse(second.calls.find((c) => c.method === 'PUT')!.body!).config['kcTheme-kind']).toBe('google');
  });
});
