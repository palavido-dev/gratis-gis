// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadGatewayException, ConflictException } from '@nestjs/common';
import type { LeaderElectionService } from '../cron/leader-election.service.js';
import type { SystemSettingsService } from '../notifications/system-settings.service.js';
import { resetTenancyModeForTests } from '../common/tenancy.js';
import { AccountExistsException, KeycloakAdminService } from './keycloak-admin.service.js';

describe('KeycloakAdminService.createUser error mapping', () => {
  const realFetch = globalThis.fetch;
  const env = { ...process.env };
  let svc: KeycloakAdminService;

  beforeEach(() => {
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'portal-api-admin';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'secret';
    svc = new KeycloakAdminService(
      {} as SystemSettingsService,
      {} as LeaderElectionService,
    );
    // Skip the client_credentials round trip.
    (svc as unknown as { tokenCache: unknown }).tokenCache = {
      accessToken: 'token',
      expiresAt: Date.now() + 60_000,
    };
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    process.env = { ...env };
  });

  function respondWith(status: number, statusText: string): jest.Mock {
    const mock = jest.fn(
      async () => new Response('{"errorMessage":"x"}', { status, statusText }),
    );
    globalThis.fetch = mock as unknown as typeof fetch;
    return mock;
  }

  const input = { username: 'ana', email: 'ana@example.org' };

  it('maps a Keycloak 409 to ConflictException (HTTP 409)', async () => {
    respondWith(409, 'Conflict');
    const err = await svc.createUser(input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getStatus()).toBe(409);
    // The Keycloak body can echo the address; it must not leak.
    expect((err as Error).message).not.toContain('ana@example.org');
  });

  it.each(['single', 'multi'])(
    '%s: the 409 is the typed account-exists answer with the same words',
    async (m) => {
      if (m === 'multi') process.env.GRATIS_TENANCY = 'multi';
      resetTenancyModeForTests();
      try {
        respondWith(409, 'Conflict');
        const err = await svc.createUser(input).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(AccountExistsException);
        expect((err as ConflictException).getResponse()).toEqual({
          statusCode: 409,
          error: 'Conflict',
          message: 'A user with that username or email already exists.',
        });
      } finally {
        delete process.env.GRATIS_TENANCY;
        resetTenancyModeForTests();
      }
    },
  );

  it('looks up the accounts holding a username or an email', async () => {
    const mock = jest.fn(async (url: string) => {
      const rows = String(url).includes('email=')
        ? [{ id: 'k2', username: 'other', attributes: { org: ['b'] } }]
        : [{ id: 'k1', username: 'ana', attributes: { org: ['a'] } }];
      return new Response(JSON.stringify(rows), { status: 200 });
    });
    globalThis.fetch = mock as unknown as typeof fetch;
    const found = await svc.findAccountsByUsernameOrEmail('ana', 'ana@example.org');
    expect(found.map((u) => u.id).sort()).toEqual(['k1', 'k2']);
    expect(String(mock.mock.calls[0]![0])).toContain('exact=true');
  });

  it('looks up the username only when no email is given', async () => {
    const mock = jest.fn(async () => new Response('[]', { status: 200 }));
    globalThis.fetch = mock as unknown as typeof fetch;
    await svc.findAccountsByUsernameOrEmail('ana', undefined);
    const urls = mock.mock.calls.map((c) => String((c as unknown[])[0]));
    expect(urls.filter((u) => u.includes('/users?'))).toHaveLength(1);
    expect(urls.some((u) => u.includes('email='))).toBe(false);
  });

  it('keeps other Keycloak failures as BadGatewayException (HTTP 502)', async () => {
    respondWith(500, 'Internal Server Error');
    const err = await svc.createUser(input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadGatewayException);
    expect((err as BadGatewayException).getStatus()).toBe(502);
  });
});

describe('KeycloakAdminService.updateUser email change', () => {
  const realFetch = globalThis.fetch;
  let svc: KeycloakAdminService;
  let puts: Array<Record<string, unknown>>;

  beforeEach(() => {
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'portal-api-admin';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'secret';
    svc = new KeycloakAdminService(
      {} as SystemSettingsService,
      {} as LeaderElectionService,
    );
    (svc as unknown as { tokenCache: unknown }).tokenCache = {
      accessToken: 'token',
      expiresAt: Date.now() + 60_000,
    };
    puts = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        puts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Response(null, { status: 204 });
      }
      return new Response(
        JSON.stringify({
          id: 'u1',
          username: 'ana',
          email: 'ana@example.org',
          enabled: true,
          emailVerified: true,
          requiredActions: ['CONFIGURE_TOTP'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('clears emailVerified and asks for verification on a new address', async () => {
    await svc.updateUser('u1', { email: 'new@example.org' });
    expect(puts[0]).toMatchObject({
      email: 'new@example.org',
      emailVerified: false,
      requiredActions: ['CONFIGURE_TOTP', 'VERIFY_EMAIL'],
    });
  });

  it('leaves verification alone when the address does not change', async () => {
    await svc.updateUser('u1', { email: 'ANA@example.org', firstName: 'Ana' });
    expect(puts[0]?.emailVerified).toBeUndefined();
    expect(puts[0]?.requiredActions).toBeUndefined();
  });
});

describe('KeycloakAdminService.setMfaRequired reaches existing accounts', () => {
  const realFetch = globalThis.fetch;
  let svc: KeycloakAdminService;
  let userPuts: Array<{ url: string; body: Record<string, unknown> }>;

  const users = [
    { id: 'u-new', username: 'ana', enabled: true, requiredActions: [] },
    { id: 'u-otp', username: 'ben', enabled: true, requiredActions: [] },
    { id: 'u-pend', username: 'cy', enabled: true, requiredActions: ['CONFIGURE_TOTP'] },
    { id: 'u-svc', username: 'service-account-portal-api-admin', enabled: true },
  ];

  beforeEach(() => {
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'portal-api-admin';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'secret';
    svc = new KeycloakAdminService(
      {} as SystemSettingsService,
      {} as LeaderElectionService,
    );
    (svc as unknown as { tokenCache: unknown }).tokenCache = {
      accessToken: 'token',
      expiresAt: Date.now() + 60_000,
    };
    userPuts = [];
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const url = String(input);
      const json = (v: unknown) =>
        new Response(JSON.stringify(v), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      if (url.endsWith('/authentication/required-actions')) {
        return json([{ alias: 'CONFIGURE_TOTP', defaultAction: false }]);
      }
      if (url.endsWith('/authentication/required-actions/CONFIGURE_TOTP')) {
        return new Response(null, { status: 204 });
      }
      if (url.includes('/users?')) return json(users);
      const cred = /\/users\/([^/]+)\/credentials$/.exec(url);
      if (cred) return json(cred[1] === 'u-otp' ? [{ type: 'otp' }] : [{ type: 'password' }]);
      if (init?.method === 'PUT' && /\/users\/[^/?]+$/.test(url)) {
        userPuts.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
        return new Response(null, { status: 204 });
      }
      return new Response('unexpected', { status: 500 });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('turning it on asks every account without an authenticator', async () => {
    await svc.setMfaRequired(true);
    expect(userPuts).toEqual([
      {
        url: expect.stringMatching(/\/users\/u-new$/),
        body: { requiredActions: ['CONFIGURE_TOTP'] },
      },
    ]);
  });

  it('turning it off removes a still pending request', async () => {
    await svc.setMfaRequired(false);
    expect(userPuts).toEqual([
      { url: expect.stringMatching(/\/users\/u-pend$/), body: { requiredActions: [] } },
    ]);
  });
});

describe('KeycloakAdminService offline session limits', () => {
  const realFetch = globalThis.fetch;
  let svc: KeycloakAdminService;
  let realm: Record<string, unknown>;
  let puts: Array<Record<string, unknown>>;

  beforeEach(() => {
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'portal-api-admin';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'secret';
    svc = new KeycloakAdminService({} as SystemSettingsService, {} as LeaderElectionService);
    (svc as unknown as { tokenCache: unknown }).tokenCache = {
      accessToken: 'token',
      expiresAt: Date.now() + 60_000,
    };
    realm = { offlineSessionIdleTimeout: 2_592_000 };
    puts = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        puts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify(realm), { status: 200 });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('reads the Keycloak defaults as 30 days idle and no maximum', async () => {
    await expect(svc.getOfflineSessionLimits()).resolves.toEqual({ idleDays: 30, maxDays: 0 });
  });

  it('reports a maximum only while it is switched on', async () => {
    realm = {
      offlineSessionIdleTimeout: 7 * 86_400,
      offlineSessionMaxLifespanEnabled: false,
      offlineSessionMaxLifespan: 60 * 86_400,
    };
    await expect(svc.getOfflineSessionLimits()).resolves.toEqual({ idleDays: 7, maxDays: 0 });
    realm.offlineSessionMaxLifespanEnabled = true;
    await expect(svc.getOfflineSessionLimits()).resolves.toEqual({ idleDays: 7, maxDays: 60 });
  });

  it('writes seconds and switches the maximum on or off', async () => {
    await svc.setOfflineSessionLimits(14, 90);
    await svc.setOfflineSessionLimits(30, 0);
    expect(puts).toEqual([
      {
        offlineSessionIdleTimeout: 14 * 86_400,
        offlineSessionMaxLifespanEnabled: true,
        offlineSessionMaxLifespan: 90 * 86_400,
      },
      { offlineSessionIdleTimeout: 30 * 86_400, offlineSessionMaxLifespanEnabled: false },
    ]);
  });
});

describe('KeycloakAdminService.listServiceAccountUsernames', () => {
  const realFetch = globalThis.fetch;
  let svc: KeycloakAdminService;
  let urls: string[];

  beforeEach(() => {
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'portal-api-admin';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'secret';
    svc = new KeycloakAdminService(
      {} as SystemSettingsService,
      {} as LeaderElectionService,
    );
    (svc as unknown as { tokenCache: unknown }).tokenCache = {
      accessToken: 'token',
      expiresAt: Date.now() + 60_000,
    };
    urls = [];
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function serve(routes: Record<string, { status: number; body: unknown }>): void {
    globalThis.fetch = (async (url: string) => {
      urls.push(url);
      const key = Object.keys(routes).find((k) => url.includes(k));
      const r = key ? routes[key]! : { status: 404, body: {} };
      return new Response(JSON.stringify(r.body), { status: r.status });
    }) as unknown as typeof fetch;
  }

  it('returns the lowercased service-account usernames of clients that have them', async () => {
    serve({
      '/clients?': {
        status: 200,
        body: [
          { id: 'c-admin', serviceAccountsEnabled: true },
          { id: 'c-web', serviceAccountsEnabled: false },
          { id: 'c-report' },
        ],
      },
      '/clients/c-admin/service-account-user': {
        status: 200,
        body: { id: 'u-1', username: 'Service-Account-Portal-API-Admin' },
      },
    });
    const names = await svc.listServiceAccountUsernames();
    expect([...names]).toEqual(['service-account-portal-api-admin']);
    // Only the client with service accounts enabled is looked up.
    expect(urls.filter((u) => u.includes('/service-account-user'))).toHaveLength(1);
  });

  it('throws when Keycloak cannot list clients, so callers can stop', async () => {
    serve({ '/clients?': { status: 503, body: {} } });
    await expect(svc.listServiceAccountUsernames()).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });

  it('throws when a service-account lookup fails, rather than returning a partial set', async () => {
    serve({
      '/clients?': { status: 200, body: [{ id: 'c-admin', serviceAccountsEnabled: true }] },
      '/clients/c-admin/service-account-user': { status: 500, body: {} },
    });
    await expect(svc.listServiceAccountUsernames()).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });
});

describe('KeycloakAdminService.ensureQgisRedirects', () => {
  const realFetch = globalThis.fetch;
  let svc: KeycloakAdminService;
  let calls: Array<{ url: string; method: string }>;

  beforeEach(() => {
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'portal-api-admin';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'secret';
    svc = new KeycloakAdminService(
      {} as SystemSettingsService,
      {} as LeaderElectionService,
    );
    (svc as unknown as { tokenCache: unknown }).tokenCache = {
      accessToken: 'token',
      expiresAt: Date.now() + 60_000,
    };
    calls = [];
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function serve(putStatus: number, listStatus = 200): void {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      if (url.includes('/clients?clientId=qgis-plugin')) {
        return new Response(JSON.stringify([{ id: 'q1' }]), { status: listStatus });
      }
      if (method === 'PUT') {
        return new Response(putStatus === 204 ? null : '{}', { status: putStatus });
      }
      return new Response(
        JSON.stringify({ redirectUris: ['http://127.0.0.1*'] }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
  }

  it('writes the tightened list when the account may manage clients', async () => {
    serve(204);
    await svc.ensureQgisRedirects();
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
  });

  it('skips without throwing when Keycloak answers 403 to the update', async () => {
    serve(403);
    await expect(svc.ensureQgisRedirects()).resolves.toBeUndefined();
  });

  it('skips without throwing when the account cannot even list clients', async () => {
    serve(204, 403);
    await expect(svc.ensureQgisRedirects()).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it('still reports other failures', async () => {
    serve(500);
    await expect(svc.ensureQgisRedirects()).rejects.toThrow(/500/);
  });
});

describe('KeycloakAdminService user paths', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('encodes the user id so it cannot leave /users/', async () => {
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'portal-api-admin';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'secret';
    const svc = new KeycloakAdminService({} as SystemSettingsService, {} as LeaderElectionService);
    (svc as unknown as { tokenCache: unknown }).tokenCache = {
      accessToken: 'token',
      expiresAt: Date.now() + 60_000,
    };
    const urls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      urls.push(url);
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;
    await svc.getUser('../clients').catch(() => undefined);
    expect(urls[0]).toMatch(/\/users\/\.\.%2Fclients$/);
  });
});

describe('KeycloakAdminService.createOidcProvider default role', () => {
  const realFetch = globalThis.fetch;
  const env = { ...process.env };
  let svc: KeycloakAdminService;
  let calls: Array<{ url: string; body: Record<string, unknown> | null }>;

  beforeEach(() => {
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'portal-api-admin';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'secret';
    svc = new KeycloakAdminService({} as SystemSettingsService, {} as LeaderElectionService);
    (svc as unknown as { tokenCache: unknown }).tokenCache = {
      accessToken: 'token',
      expiresAt: Date.now() + 60_000,
    };
    calls = [];
    globalThis.fetch = jest.fn(async (url: string, init?: { body?: string }) => {
      calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
      return new Response('{}', { status: 201 });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    process.env = { ...env };
  });

  const base = {
    alias: 'authentik',
    displayName: 'Authentik',
    clientId: 'id',
    clientSecret: 'secret',
    authorizationUrl: 'https://a.example.com/authorize',
    tokenUrl: 'https://a.example.com/token',
    orgSlug: 'acme',
    domain: null,
  };

  function roleMapperValue(): unknown {
    const mapper = calls.find((c) => c.body?.name === 'org_role');
    return (mapper?.body?.config as Record<string, unknown>)['attribute.value'];
  }

  it('gives first-time sign-ins the viewer role by default', async () => {
    await svc.createOidcProvider(base);
    expect(roleMapperValue()).toBe('viewer');
  });

  it('gives first-time sign-ins the chosen role', async () => {
    await svc.createOidcProvider({ ...base, defaultRole: 'contributor' });
    expect(roleMapperValue()).toBe('contributor');
  });

  function createdConfig(): Record<string, unknown> {
    const made = calls.find((c) => c.body?.providerId === 'oidc');
    return made?.body?.config as Record<string, unknown>;
  }

  it('marks a Microsoft sign-in method by its address, whatever it is called', async () => {
    await svc.createOidcProvider({
      ...base,
      alias: 'staff',
      displayName: 'Staff portal',
      authorizationUrl: 'https://login.microsoftonline.com/11111111-2222-4333-8444-555555555555/oauth2/v2.0/authorize',
      tokenUrl: 'https://login.microsoftonline.com/11111111-2222-4333-8444-555555555555/oauth2/v2.0/token',
    });
    expect(createdConfig()['kcTheme-kind']).toBe('microsoft');
  });

  it('marks a Google sign-in method by its address', async () => {
    await svc.createOidcProvider({ ...base, authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth' });
    expect(createdConfig()['kcTheme-kind']).toBe('google');
  });

  it('does not mark another provider, even one named Microsoft', async () => {
    await svc.createOidcProvider({ ...base, alias: 'microsoft', displayName: 'Microsoft' });
    expect(createdConfig()).not.toHaveProperty('kcTheme-kind');
  });
});

describe('KeycloakAdminService.ensurePasswordPolicy', () => {
  const realFetch = globalThis.fetch;
  let svc: KeycloakAdminService;
  let puts: Array<Record<string, unknown>>;

  beforeEach(() => {
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'portal-api-admin';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'secret';
    svc = new KeycloakAdminService({} as SystemSettingsService, {} as LeaderElectionService);
    (svc as unknown as { tokenCache: unknown }).tokenCache = {
      accessToken: 'token',
      expiresAt: Date.now() + 60_000,
    };
    puts = [];
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function realm(rep: Record<string, unknown>, putStatus = 204): void {
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        puts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Response(null, { status: putStatus });
      }
      return new Response(JSON.stringify(rep), { status: 200 });
    }) as unknown as typeof fetch;
  }

  it('sets the rules on a realm without any, keeping its other attributes', async () => {
    realm({ attributes: { frontendUrl: 'https://x' } });
    await expect(svc.ensurePasswordPolicy()).resolves.toBe(true);
    expect(puts).toHaveLength(1);
    expect(puts[0]!.passwordPolicy).toBe('length(12) and maxLength(128) and notUsername and notEmail');
    expect(puts[0]!.attributes).toEqual({ frontendUrl: 'https://x', 'gratis.passwordPolicy': 'set' });
  });

  it('leaves a policy the operator already set', async () => {
    realm({ passwordPolicy: 'length(8)', attributes: {} });
    await expect(svc.ensurePasswordPolicy()).resolves.toBe(false);
    expect(puts).toHaveLength(0);
  });

  it('does not set the rules again after they were set or opted out', async () => {
    realm({ passwordPolicy: '', attributes: { 'gratis.passwordPolicy': 'off' } });
    await expect(svc.ensurePasswordPolicy()).resolves.toBe(false);
    expect(puts).toHaveLength(0);
  });

  it('reports a refused update', async () => {
    realm({}, 403);
    await expect(svc.ensurePasswordPolicy()).rejects.toThrow(/403/);
  });
});

describe('KeycloakAdminService.listProviderAddresses owner lookup', () => {
  const realFetch = globalThis.fetch;
  let svc: KeycloakAdminService;
  let mappers: () => Promise<Response>;

  beforeEach(() => {
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'portal-api-admin';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'secret';
    svc = new KeycloakAdminService({} as SystemSettingsService, {} as LeaderElectionService);
    (svc as unknown as { tokenCache: unknown }).tokenCache = {
      accessToken: 'token',
      expiresAt: Date.now() + 60_000,
    };
    globalThis.fetch = (async (url: string) => {
      if (String(url).endsWith('/mappers')) return mappers();
      return new Response(
        JSON.stringify([{ alias: 'corp', enabled: true, config: { authorizationUrl: 'https://login.example.org/auth' } }]),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const ownerOf = async () => (await svc.listProviderAddresses())[0]!.owner;
  const json = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });

  it('is bound when an org mapper has a value', async () => {
    mappers = json([{ config: { attribute: 'org', 'attribute.value': ' acme ' } }]);
    await expect(ownerOf()).resolves.toEqual({ state: 'bound', slug: 'acme' });
  });

  it('is none only when the lookup worked and there is no org mapper', async () => {
    mappers = json([{ config: { attribute: 'other', 'attribute.value': 'x' } }]);
    await expect(ownerOf()).resolves.toEqual({ state: 'none' });
    mappers = json([]);
    await expect(ownerOf()).resolves.toEqual({ state: 'none' });
  });

  it('is unknown when the call fails', async () => {
    mappers = async () => {
      throw new Error('connection reset');
    };
    await expect(ownerOf()).resolves.toEqual({ state: 'unknown' });
  });

  it('is unknown when the call times out', async () => {
    mappers = async () => {
      throw new DOMException('The operation timed out.', 'TimeoutError');
    };
    await expect(ownerOf()).resolves.toEqual({ state: 'unknown' });
  });

  it('is unknown when Keycloak answers with an error status', async () => {
    mappers = json({ error: 'boom' }, 500);
    await expect(ownerOf()).resolves.toEqual({ state: 'unknown' });
  });

  it('is unknown when the body is not a list', async () => {
    mappers = json({ not: 'a list' });
    await expect(ownerOf()).resolves.toEqual({ state: 'unknown' });
    mappers = async () => new Response('not json', { status: 200 });
    await expect(ownerOf()).resolves.toEqual({ state: 'unknown' });
  });

  it('is unknown when the org mapper has an empty value', async () => {
    mappers = json([{ config: { attribute: 'org', 'attribute.value': '  ' } }]);
    await expect(ownerOf()).resolves.toEqual({ state: 'unknown' });
    mappers = json([{ config: { attribute: 'org' } }]);
    await expect(ownerOf()).resolves.toEqual({ state: 'unknown' });
  });
});
