// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadGatewayException } from '@nestjs/common';

import { KeycloakAdminService } from './keycloak-admin.service.js';

describe('KeycloakAdminService.aliasClaimMissingClients', () => {
  function build(clients: Record<string, unknown[] | number>) {
    const svc = new KeycloakAdminService({} as never, {} as never);
    (svc as never as { getAccessToken: () => Promise<string> }).getAccessToken = async () => 't';
    (svc as never as { adminUrl: (p: string) => string }).adminUrl = (p) => `http://kc${p}`;
    globalThis.fetch = jest.fn(async (url: string | URL) => {
      const id = new URL(String(url)).searchParams.get('clientId') ?? '';
      const v = clients[id];
      if (typeof v === 'number') return new Response(null, { status: v });
      return new Response(JSON.stringify(v ?? []), { status: 200 });
    }) as never;
    return svc;
  }
  const withClaim = [{ id: '1', protocolMappers: [{ config: { 'claim.name': 'idp_alias', 'access.token.claim': 'true' } }] }];
  const without = [{ id: '2', protocolMappers: [{ config: { 'claim.name': 'groups', 'access.token.claim': 'true' } }] }];

  it('lists the clients whose access tokens do not carry idp_alias, and skips clients the realm lacks', async () => {
    const svc = build({ 'portal-web': without, 'field-app': withClaim });
    expect(await svc.aliasClaimMissingClients()).toEqual(['portal-web']);
    const all = build({ 'portal-web': withClaim });
    expect(await all.aliasClaimMissingClients()).not.toContain('portal-web');
  });

  it('says so when a client cannot be read, rather than calling it fine', async () => {
    const svc = build({ 'portal-web': 500 });
    await expect(svc.aliasClaimMissingClients()).rejects.toBeInstanceOf(BadGatewayException);
  });
});

describe('KeycloakAdminService.serverTime', () => {
  const jwt = (payload: unknown) => `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`;
  function build(token: string | Error) {
    const svc = new KeycloakAdminService({} as never, {} as never);
    const calls = { n: 0 };
    (svc as never as { tokenCache: unknown }).tokenCache = { accessToken: 'cached', expiresAt: Date.now() + 100_000 };
    (svc as never as { fetchToken: () => Promise<string> }).fetchToken = async () => {
      calls.n += 1;
      if (token instanceof Error) throw token;
      return token;
    };
    return { svc, calls };
  }
  it('is the issue time of a token Keycloak has just issued (not the cached one), plus one second', async () => {
    const { svc, calls } = build(jwt({ iat: 1798624800 }));
    expect(await svc.serverTime()).toEqual(new Date((1798624800 + 1) * 1000));
    expect(calls.n).toBe(1);
  });
  it('throws, rather than using the portal clock, when no usable token comes back', async () => {
    await expect(build(jwt({ nope: 1 })).svc.serverTime()).rejects.toBeInstanceOf(BadGatewayException);
    await expect(build('not-a-jwt').svc.serverTime()).rejects.toBeInstanceOf(BadGatewayException);
    await expect(build(new Error('down')).svc.serverTime()).rejects.toThrow('down');
  });
});
