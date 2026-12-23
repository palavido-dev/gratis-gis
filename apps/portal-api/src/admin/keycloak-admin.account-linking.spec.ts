// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadGatewayException } from '@nestjs/common';
import type { LeaderElectionService } from '../cron/leader-election.service.js';
import type { SystemSettingsService } from '../notifications/system-settings.service.js';
import { KeycloakAdminService } from './keycloak-admin.service.js';

/**
 * A small in-memory Keycloak: the account client, its two roles, the realm's
 * default role and the realm attributes, enough for the lock and unlock
 * calls in setAccountLinking.
 */
function fakeKeycloak(opts: {
  links: boolean;
  manage: boolean;
  attributes?: Record<string, string>;
  idps?: Record<string, string>;
}) {
  const state = {
    // Composites by parent role id.
    composites: {
      'role-manage': opts.links ? ['role-links'] : [],
      'role-default': opts.manage ? ['role-manage'] : [],
    } as Record<string, string[]>,
    attributes: { ...(opts.attributes ?? {}), other: 'kept' } as Record<string, string>,
    idps: { ...(opts.idps ?? { corp: 'first broker login' }) } as Record<string, string>,
    holderStatus: 200,
  };
  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const path = u.pathname.replace('/admin/realms/gratis-gis', '');
    const method = init?.method ?? 'GET';
    if (path === '/clients' && u.searchParams.get('clientId') === 'account') return json([{ id: 'acct' }]);
    if (path === '/clients/acct/roles/manage-account-links') return json({ id: 'role-links', name: 'manage-account-links' });
    if (path === '/clients/acct/roles/manage-account') return json({ id: 'role-manage', name: 'manage-account' });
    if (path === '' && method === 'GET') {
      return json({ defaultRole: { id: 'role-default' }, attributes: { ...state.attributes } });
    }
    if (path === '' && method === 'PUT') {
      const body = JSON.parse(String(init?.body)) as { attributes?: Record<string, string> };
      if (body.attributes) state.attributes = { ...body.attributes };
      return new Response(null, { status: 204 });
    }
    const comp = /^\/roles-by-id\/([^/]+)\/composites$/.exec(path);
    if (comp) {
      const parent = comp[1] ?? '';
      const list = state.composites[parent] ?? (state.composites[parent] = []);
      if (method === 'GET') {
        return json(list.map((id) => ({ id })));
      }
      const child = (JSON.parse(String(init?.body)) as Array<{ id: string }>)[0] ?? { id: '' };
      if (method === 'DELETE') state.composites[parent] = list.filter((x) => x !== child.id);
      if (method === 'POST' && !list.includes(child.id)) list.push(child.id);
      return new Response(null, { status: 204 });
    }
    if (path.startsWith('/authentication/flows')) {
      if (method === 'GET') return json([{ id: 'x', requirement: 'ALTERNATIVE' }]);
      return new Response(null, { status: 201 });
    }
    if (path === '/identity-provider/instances' && method === 'GET') {
      return json(Object.entries(state.idps).map(([alias, flow]) => ({ alias, firstBrokerLoginFlowAlias: flow })));
    }
    const idpMatch = /^\/identity-provider\/instances\/([^/]+)$/.exec(path);
    if (idpMatch) {
      const alias = idpMatch[1] ?? '';
      if (!(alias in state.idps)) return new Response('no', { status: 404 });
      if (method === 'GET') return json({ alias, firstBrokerLoginFlowAlias: state.idps[alias] });
      const body = JSON.parse(String(init?.body)) as { firstBrokerLoginFlowAlias: string };
      state.idps[alias] = body.firstBrokerLoginFlowAlias;
      return new Response(null, { status: 204 });
    }
    if (/^\/clients\/acct\/roles\/[^/]+\/(users|groups)$/.test(path)) {
      if (state.holderStatus !== 200) return new Response('no', { status: state.holderStatus });
      return json([]);
    }
    return new Response('unexpected ' + method + ' ' + path, { status: 500 });
  });
  return { state, fetchMock };
}

describe('KeycloakAdminService account linking lock', () => {
  const realFetch = globalThis.fetch;
  let svc: KeycloakAdminService;

  beforeEach(() => {
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'portal-api-admin';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'secret';
    svc = new KeycloakAdminService({} as SystemSettingsService, {} as LeaderElectionService);
    (svc as unknown as { tokenCache: unknown }).tokenCache = {
      accessToken: 'token',
      expiresAt: Date.now() + 60_000,
    };
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('takes both roles off and puts both back when both were there', async () => {
    const kc = fakeKeycloak({ links: true, manage: true });
    globalThis.fetch = kc.fetchMock as unknown as typeof fetch;
    await svc.setAccountLinking('corp');
    expect(kc.state.composites['role-manage']).toEqual([]);
    expect(kc.state.composites['role-default']).toEqual([]);
    expect(kc.state.idps.corp).toBe('gratis provider-only first login');
    await svc.releaseAccountLinking();
    expect(kc.state.composites['role-manage']).toEqual(['role-links']);
    expect(kc.state.composites['role-default']).toEqual(['role-manage']);
    expect(kc.state.idps.corp).toBe('first broker login');
    // The note is gone and the other realm attributes are untouched.
    expect(kc.state.attributes).toEqual({ other: 'kept' });
  });

  it('puts back only what the lock took off', async () => {
    // An admin had already taken manage-account off the default role.
    const kc = fakeKeycloak({ links: true, manage: false });
    globalThis.fetch = kc.fetchMock as unknown as typeof fetch;
    await svc.setAccountLinking('corp');
    await svc.releaseAccountLinking();
    expect(kc.state.composites['role-manage']).toEqual(['role-links']);
    expect(kc.state.composites['role-default']).toEqual([]);
  });

  it('keeps the note when the lock is applied again', async () => {
    const kc = fakeKeycloak({ links: true, manage: true });
    globalThis.fetch = kc.fetchMock as unknown as typeof fetch;
    await svc.setAccountLinking('corp');
    await svc.setAccountLinking('corp');
    await svc.releaseAccountLinking();
    expect(kc.state.composites['role-manage']).toEqual(['role-links']);
    expect(kc.state.composites['role-default']).toEqual(['role-manage']);
  });

  it('puts back both for a lock from before the note existed', async () => {
    // Roles off, one method on the create-only flow, and no note.
    const kc = fakeKeycloak({ links: false, manage: false, idps: { corp: 'gratis provider-only first login' } });
    globalThis.fetch = kc.fetchMock as unknown as typeof fetch;
    await svc.releaseAccountLinking();
    expect(kc.state.composites['role-manage']).toEqual(['role-links']);
    expect(kc.state.composites['role-default']).toEqual(['role-manage']);
    expect(kc.state.idps.corp).toBe('first broker login');
  });

  it('with two methods, one release restores once and a second changes nothing', async () => {
    const kc = fakeKeycloak({ links: true, manage: true, idps: { corp: 'first broker login', other: 'first broker login' } });
    globalThis.fetch = kc.fetchMock as unknown as typeof fetch;
    await svc.setAccountLinking('corp');
    await svc.setAccountLinking('other');
    await svc.releaseAccountLinking();
    expect(kc.state.idps).toEqual({ corp: 'first broker login', other: 'first broker login' });
    expect(kc.state.composites['role-default']).toEqual(['role-manage']);
    // An admin then takes manage-account off the default role on purpose.
    kc.state.composites['role-default'] = [];
    await svc.releaseAccountLinking();
    expect(kc.state.composites['role-default']).toEqual([]);
    expect(kc.state.composites['role-manage']).toEqual(['role-links']);
  });

  it('turning off when it was never on changes nothing', async () => {
    const kc = fakeKeycloak({ links: false, manage: false, idps: { corp: 'first broker login', custom: 'my own flow' } });
    globalThis.fetch = kc.fetchMock as unknown as typeof fetch;
    await svc.releaseAccountLinking();
    expect(kc.state.composites['role-manage']).toEqual([]);
    expect(kc.state.composites['role-default']).toEqual([]);
    expect(kc.state.idps).toEqual({ corp: 'first broker login', custom: 'my own flow' });
  });

  it('leaves a method on its own flow alone when turning off', async () => {
    const kc = fakeKeycloak({ links: true, manage: true, idps: { corp: 'first broker login', custom: 'my own flow' } });
    globalThis.fetch = kc.fetchMock as unknown as typeof fetch;
    await svc.setAccountLinking('corp');
    await svc.releaseAccountLinking();
    expect(kc.state.idps).toEqual({ corp: 'first broker login', custom: 'my own flow' });
  });
});

describe('KeycloakAdminService.accountRoleHolders', () => {
  const realFetch = globalThis.fetch;
  let svc: KeycloakAdminService;

  beforeEach(() => {
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'portal-api-admin';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'secret';
    svc = new KeycloakAdminService({} as SystemSettingsService, {} as LeaderElectionService);
    (svc as unknown as { tokenCache: unknown }).tokenCache = {
      accessToken: 'token',
      expiresAt: Date.now() + 60_000,
    };
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('reports nobody when Keycloak answers with empty lists', async () => {
    const kc = fakeKeycloak({ links: true, manage: true });
    globalThis.fetch = kc.fetchMock as unknown as typeof fetch;
    await expect(svc.accountRoleHolders()).resolves.toEqual({ users: [], groups: [] });
  });

  it('fails when a lookup fails, and does not report nobody', async () => {
    const kc = fakeKeycloak({ links: true, manage: true });
    kc.state.holderStatus = 500;
    globalThis.fetch = kc.fetchMock as unknown as typeof fetch;
    await expect(svc.accountRoleHolders()).rejects.toThrow(BadGatewayException);
  });
});
