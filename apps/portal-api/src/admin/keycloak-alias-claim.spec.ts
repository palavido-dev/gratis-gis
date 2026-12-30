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
  function build(res: () => Response | Promise<Response>) {
    const svc = new KeycloakAdminService({} as never, {} as never);
    (svc as never as { getAccessToken: () => Promise<string> }).getAccessToken = async () => 't';
    (svc as never as { adminUrl: (p: string) => string }).adminUrl = (p) => `http://kc${p}`;
    globalThis.fetch = jest.fn(async () => res()) as never;
    return svc;
  }
  it('reads Keycloak\'s clock from the Date header, rounded up to the next second', async () => {
    const svc = build(() => new Response('1', { status: 200, headers: { date: 'Wed, 30 Dec 2026 10:00:00 GMT' } }));
    expect(await svc.serverTime()).toEqual(new Date('2026-12-30T10:00:01Z'));
  });
  it('is null when there is no usable header or the call fails, so the caller uses its own clock', async () => {
    expect(await build(() => new Response('1', { status: 200 })).serverTime()).toBeNull();
    expect(await build(() => { throw new Error('down'); }).serverTime()).toBeNull();
  });
});
