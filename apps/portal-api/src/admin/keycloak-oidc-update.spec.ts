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

  it('moves the issuer, the signing keys and the sign-out address with a changed Microsoft tenant', async () => {
    const old = 'https://login.microsoftonline.com/old-tenant';
    const next = 'https://login.microsoftonline.com/new-tenant';
    row.config = {
      clientId: 'c1',
      clientSecret: '**********',
      authorizationUrl: `${old}/oauth2/v2.0/authorize`,
      tokenUrl: `${old}/oauth2/v2.0/token`,
      issuer: `${old}/v2.0`,
      jwksUrl: `${old}/discovery/v2.0/keys`,
      logoutUrl: `${old}/oauth2/v2.0/logout`,
      userInfoUrl: 'https://graph.microsoft.com/oidc/userinfo',
    } as never;
    const { svc, calls } = build();
    await svc.updateOidcProvider('microsoft', {
      authorizationUrl: `${next}/oauth2/v2.0/authorize`,
      tokenUrl: `${next}/oauth2/v2.0/token`,
      clientSecret: 'fresh',
    });
    const cfg = JSON.parse(calls.find((c) => c.method === 'PUT')!.body!).config;
    expect(cfg.issuer).toBe(`${next}/v2.0`);
    expect(cfg.jwksUrl).toBe(`${next}/discovery/v2.0/keys`);
    expect(cfg.logoutUrl).toBe(`${next}/oauth2/v2.0/logout`);
    expect(cfg.userInfoUrl).toBe('https://graph.microsoft.com/oidc/userinfo');
    expect(cfg.clientSecret).toBe('fresh');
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
  it('records when the client ID, an address or the secret changed, and only then', async () => {
    const fresh = () =>
      ({
        clientId: 'c1',
        clientSecret: '**********',
        tokenUrl: 'https://x.example.com/t',
        authorizationUrl: 'https://x.example.com/a',
      }) as never;
    row.config = fresh();
    let { svc, calls } = build();
    await svc.updateOidcProvider('microsoft', { displayName: 'Work', domain: 'example.org' });
    expect(JSON.parse(calls.find((c) => c.method === 'PUT')!.body!).config.gratisIdentityChangedAt).toBeUndefined();

    row.config = fresh();
    ({ svc, calls } = build());
    await svc.updateOidcProvider('microsoft', { clientId: 'c2', clientSecret: 'fresh' });
    const at = JSON.parse(calls.find((c) => c.method === 'PUT')!.body!).config.gratisIdentityChangedAt;
    expect(Number.isNaN(Date.parse(at))).toBe(false);

    row.config = fresh();
    ({ svc, calls } = build());
    await svc.updateOidcProvider('microsoft', { authorizationUrl: 'https://x.example.com/a2' });
    expect(JSON.parse(calls.find((c) => c.method === 'PUT')!.body!).config.gratisIdentityChangedAt).toBeDefined();

    // The same values sent again are not a change.
    row.config = fresh();
    ({ svc, calls } = build());
    await svc.updateOidcProvider('microsoft', { clientId: 'c1', authorizationUrl: 'https://x.example.com/a' });
    expect(JSON.parse(calls.find((c) => c.method === 'PUT')!.body!).config.gratisIdentityChangedAt).toBeUndefined();
  });
});
