// SPDX-License-Identifier: AGPL-3.0-or-later
import type { LeaderElectionService } from '../cron/leader-election.service.js';
import type { SystemSettingsService } from '../notifications/system-settings.service.js';
import { KeycloakAdminService } from './keycloak-admin.service.js';

type Mapper = { id: string; name: string; protocolMapper: string };

/** A realm with one client whose protocol mappers are given; records every write to them. */
function fakeRealm(mappers: Mapper[]) {
  const writes: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = jest.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const path = u.pathname.replace('/admin/realms/gratis-gis', '');
    const method = init?.method ?? 'GET';
    if (path === '/clients' && method === 'GET') {
      return new Response(JSON.stringify([{ id: 'c1', protocolMappers: mappers }]), { status: 200 });
    }
    writes.push({ method, path, body: JSON.parse(String(init?.body ?? '{}')) });
    return new Response('{}', { status: 201 });
  }) as never;
  return writes;
}

describe('KeycloakAdminService client claims', () => {
  const realFetch = globalThis.fetch;
  let svc: KeycloakAdminService;

  beforeEach(() => {
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'portal-api-admin';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'secret';
    svc = new KeycloakAdminService({} as SystemSettingsService, {} as LeaderElectionService);
    (svc as unknown as { tokenCache: unknown }).tokenCache = { accessToken: 'token', expiresAt: Date.now() + 60_000 };
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const run = () => svc.ensureAliasClaim();

  it('adds the claim when the client has none', async () => {
    const writes = fakeRealm([]);
    await run();
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((w) => w.method === 'POST')).toBe(true);
    expect(writes[0]!.body.protocolMapper).toBe('oidc-usersessionmodel-note-mapper');
  });

  it('leaves a mapper of the right kind alone', async () => {
    const writes = fakeRealm([{ id: 'm1', name: 'idp_alias', protocolMapper: 'oidc-usersessionmodel-note-mapper' }]);
    await run();
    expect(writes).toEqual([]);
  });

  it('replaces a mapper with the right name but the wrong kind', async () => {
    const writes = fakeRealm([{ id: 'm1', name: 'idp_alias', protocolMapper: 'oidc-hardcoded-claim-mapper' }]);
    await run();
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((w) => w.method === 'PUT' && w.path === '/clients/c1/protocol-mappers/models/m1')).toBe(true);
    expect(writes[0]!.body).toMatchObject({ id: 'm1', protocolMapper: 'oidc-usersessionmodel-note-mapper' });
  });
});
