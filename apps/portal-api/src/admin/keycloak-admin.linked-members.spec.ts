// SPDX-License-Identifier: AGPL-3.0-or-later
import type { LeaderElectionService } from '../cron/leader-election.service.js';
import type { SystemSettingsService } from '../notifications/system-settings.service.js';
import { KeycloakAdminService } from './keycloak-admin.service.js';
import { SamlPinStore } from './saml-pin.js';

type U = { id: string; username: string; email?: string; enabled?: boolean; password?: boolean };

describe('KeycloakAdminService.linkedMembers', () => {
  const realFetch = globalThis.fetch;
  let svc: KeycloakAdminService;
  const calls: string[] = [];

  function fake(users: U[], total = users.length) {
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    globalThis.fetch = jest.fn(async (url: string) => {
      const u = new URL(url);
      calls.push(u.pathname + u.search);
      if (u.pathname.endsWith('/users/count')) return json(total);
      const cred = /\/users\/([^/]+)\/credentials$/.exec(u.pathname);
      if (cred) return json(users.find((x) => x.id === cred[1])?.password ? [{ type: 'password' }] : [{ type: 'otp' }]);
      if (u.pathname.endsWith('/users')) {
        const first = Number(u.searchParams.get('first'));
        const max = Number(u.searchParams.get('max'));
        return json(users.slice(first, first + max));
      }
      return json({}, 404);
    }) as unknown as typeof fetch;
  }

  beforeEach(() => {
    calls.length = 0;
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'portal-api-admin';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'secret';
    svc = new KeycloakAdminService({} as SystemSettingsService, {} as LeaderElectionService);
    (svc as unknown as { tokenCache: unknown }).tokenCache = { accessToken: 't', expiresAt: Date.now() + 60_000 };
    jest.spyOn(svc as unknown as { listServiceAccountUsernames: () => Promise<Set<string>> }, 'listServiceAccountUsernames').mockResolvedValue(new Set(['svc-bot']));
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('uses Keycloak\'s own count of linked people, and counts who has no email and no password', async () => {
    fake([
      { id: '1', username: 'a', email: 'a@x.org', password: true },
      { id: '2', username: 'b', email: '', password: false },
      { id: '3', username: 'c', email: 'c@x.org', password: false },
      { id: '4', username: 'd', password: true },
      { id: '5', username: 'svc-bot', password: false },
      { id: '6', username: 'off', enabled: false, password: false },
    ]);
    const r = await svc.linkedMembers('campus');
    expect(r).toEqual({ linked: 6, noEmail: 2, noPassword: 2, noEmailNoPassword: 1, partial: false });
    expect(calls.some((c) => c.includes('/users/count?idpAlias=campus'))).toBe(true);
    expect(calls.some((c) => c.includes('/users?') && c.includes('idpAlias=campus'))).toBe(true);
  });

  it('says partial when more people are linked than were read', async () => {
    fake([{ id: '1', username: 'a', email: 'a@x.org', password: false }], 5000);
    const r = await svc.linkedMembers('campus', 100);
    expect(r.linked).toBe(5000);
    expect(r.partial).toBe(true);
  });

  it('fails when Keycloak cannot count', async () => {
    globalThis.fetch = jest.fn(async () => new Response('x', { status: 500 })) as unknown as typeof fetch;
    await expect(svc.linkedMembers('campus')).rejects.toThrow();
  });
});

describe('SamlPinStore.forget', () => {
  function store(existing: Array<{ orgId: string; alias: string; removedAt: Date | null }>) {
    const rows = [...existing];
    const prisma = {
      providerSamlPin: {
        updateMany: jest.fn(async ({ where, data }: { where: { orgId: string; alias: string }; data: { removedAt: Date } }) => {
          const hit = rows.filter((r) => r.orgId === where.orgId && r.alias === where.alias && r.removedAt === null);
          hit.forEach((r) => (r.removedAt = data.removedAt));
          return { count: hit.length };
        }),
        findFirst: jest.fn(async ({ where }: { where: { orgId: string; alias: string } }) => rows.find((r) => r.orgId === where.orgId && r.alias === where.alias) ?? null),
        create: jest.fn(async ({ data }: { data: { orgId: string; alias: string; removedAt: Date } }) => void rows.push(data)),
      },
    };
    return { s: new SamlPinStore(prisma as never), rows, prisma };
  }
  it('marks a pinned method removed without making a second row', async () => {
    const { s, rows } = store([{ orgId: 'o', alias: 'saml-1', removedAt: null }]);
    await s.forget('o', 'saml-1', true);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.removedAt).not.toBeNull();
  });
  it('keeps the name of a SAML method that was never pinned', async () => {
    const { s, rows } = store([]);
    await s.forget('o', 'saml-2', true);
    expect(rows).toEqual([expect.objectContaining({ alias: 'saml-2', removedAt: expect.any(Date) })]);
  });
  it('leaves other kinds of method alone, and does not duplicate a removed row', async () => {
    const a = store([]);
    await a.s.forget('o', 'entra');
    expect(a.rows).toHaveLength(0);
    const b = store([{ orgId: 'o', alias: 'saml-3', removedAt: new Date() }]);
    await b.s.forget('o', 'saml-3', true);
    expect(b.prisma.providerSamlPin.create).not.toHaveBeenCalled();
  });
});

describe('KeycloakAdminService.linkedUserIds', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('pages through every person linked to the method, not only the first page', async () => {
    const all = Array.from({ length: 250 }, (_, i) => ({ id: `u${i}` }));
    globalThis.fetch = jest.fn(async (url: string) => {
      const u = new URL(url);
      const first = Number(u.searchParams.get('first'));
      const max = Number(u.searchParams.get('max'));
      expect(u.searchParams.get('idpAlias')).toBe('campus');
      return new Response(JSON.stringify(all.slice(first, first + max)), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'portal-api-admin';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'secret';
    const svc = new KeycloakAdminService({} as SystemSettingsService, {} as LeaderElectionService);
    (svc as unknown as { tokenCache: unknown }).tokenCache = { accessToken: 't', expiresAt: Date.now() + 60_000 };
    const ids = await svc.linkedUserIds('campus');
    expect(ids).toHaveLength(250);
    expect(ids[249]).toBe('u249');
  });

  it('calls back after each page, so a long read can show it is alive', async () => {
    const all = Array.from({ length: 250 }, (_, i) => ({ id: `u${i}` }));
    globalThis.fetch = jest.fn(async (url: string) => {
      const u = new URL(url);
      const first = Number(u.searchParams.get('first'));
      return new Response(JSON.stringify(all.slice(first, first + Number(u.searchParams.get('max')))), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'portal-api-admin';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'secret';
    const svc = new KeycloakAdminService({} as SystemSettingsService, {} as LeaderElectionService);
    (svc as unknown as { tokenCache: unknown }).tokenCache = { accessToken: 't', expiresAt: Date.now() + 60_000 };
    const pages = jest.fn(async () => undefined);
    await svc.linkedUserIds('campus', pages);
    expect(pages).toHaveBeenCalledTimes(3);
  });

  it('asks for the admin token on every page, so a read that outlives one token keeps working', async () => {
    const all = Array.from({ length: 250 }, (_, i) => ({ id: `u${i}` }));
    const seen: string[] = [];
    globalThis.fetch = jest.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      const auth = String((init?.headers as Record<string, string>).authorization);
      seen.push(auth);
      // The first token has expired by the second page: Keycloak refuses it.
      if (auth === 'Bearer t1' && Number(u.searchParams.get('first')) > 0) return new Response('{}', { status: 401 });
      const first = Number(u.searchParams.get('first'));
      return new Response(JSON.stringify(all.slice(first, first + Number(u.searchParams.get('max')))), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'portal-api-admin';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'secret';
    const svc = new KeycloakAdminService({} as SystemSettingsService, {} as LeaderElectionService);
    let n = 0;
    (svc as unknown as { getAccessToken: () => Promise<string> }).getAccessToken = async () => (n++ === 0 ? 't1' : 't2');
    const ids = await svc.linkedUserIds('campus');
    expect(ids).toHaveLength(250);
    expect(seen).toEqual(['Bearer t1', 'Bearer t2', 'Bearer t2']);
  });

  it('fails plainly when Keycloak refuses the list', async () => {
    globalThis.fetch = jest.fn(async () => new Response('{}', { status: 500 })) as unknown as typeof fetch;
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'portal-api-admin';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'secret';
    const svc = new KeycloakAdminService({} as SystemSettingsService, {} as LeaderElectionService);
    (svc as unknown as { tokenCache: unknown }).tokenCache = { accessToken: 't', expiresAt: Date.now() + 60_000 };
    await expect(svc.linkedUserIds('campus')).rejects.toThrow('Could not list the people');
  });
});
