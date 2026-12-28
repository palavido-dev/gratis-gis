// SPDX-License-Identifier: AGPL-3.0-or-later

import { HttpProviderCheckGateway } from './provider-check.gateway.js';

describe('HttpProviderCheckGateway.refresh', () => {
  it('refuses a token address on a private network unless the operator named the host', async () => {
    delete process.env.OIDC_ALLOWED_HOSTS;
    const gw = new HttpProviderCheckGateway();
    const res = await gw.refresh(
      { clientId: 'app', tokenUrl: 'https://127.0.0.1/token', scope: 'openid offline_access' },
      'secret',
      'refresh-token',
    );
    // Nothing was sent: the answer is "could not reach", which keeps the last state.
    expect(res).toEqual({ status: 0, body: null });
  });

  it('refuses the cloud metadata address even when asked politely', async () => {
    const gw = new HttpProviderCheckGateway();
    const res = await gw.refresh(
      { clientId: 'app', tokenUrl: 'https://169.254.169.254/token', scope: 'openid' },
      'secret',
      'refresh-token',
    );
    expect(res.status).toBe(0);
  });
});

describe('HttpProviderCheckGateway.prepareProvider', () => {
  afterEach(() => jest.restoreAllMocks());

  function fakeKeycloak(opts: { defaultRoleId?: string | undefined; composites: string[] }) {
    const calls: string[] = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation((async (input: unknown, init?: { method?: string }) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);
      const json = (body: unknown, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status });
      if (url.endsWith('/protocol/openid-connect/token')) return json({ access_token: 'adm' });
      if (url.includes('/identity-provider/instances/')) return method === 'PUT' ? json({}, 204) : json({ alias: 'entra', config: { defaultScope: 'openid' } });
      if (url.includes('/clients?clientId=broker')) return json([{ id: 'broker-id' }]);
      if (url.endsWith('/roles/read-token')) return json({ id: 'r1', name: 'read-token' });
      if (/\/admin\/realms\/[^/]+$/.test(url)) return json(opts.defaultRoleId === undefined ? {} : { defaultRole: { id: opts.defaultRoleId, name: 'viewer' } });
      if (url.endsWith('/composites')) return json(opts.composites.map((id) => ({ id })));
      return json({}, 404);
    }) as unknown as typeof fetch);
    return calls;
  }

  it('turns the method on when the deploy step has put read-token in the realm default role, and never changes roles itself', async () => {
    const calls = fakeKeycloak({ defaultRoleId: 'd1', composites: ['x', 'r1'] });
    await new HttpProviderCheckGateway().prepareProvider('entra');
    expect(calls.some((c) => c.startsWith('PUT') && c.includes('/identity-provider/instances/'))).toBe(true);
    expect(calls.some((c) => c.startsWith('POST') && c.endsWith('/composites'))).toBe(false);
  });

  it('refuses, and changes nothing, when the role is not there yet', async () => {
    const calls = fakeKeycloak({ defaultRoleId: 'd1', composites: ['x'] });
    await expect(new HttpProviderCheckGateway().prepareProvider('entra')).rejects.toThrow(/Run the deploy script once/);
    expect(calls.some((c) => c.startsWith('PUT'))).toBe(false);
  });

  it('stops with a plain error when the realm has no default role', async () => {
    fakeKeycloak({ defaultRoleId: undefined, composites: [] });
    await expect(new HttpProviderCheckGateway().prepareProvider('entra')).rejects.toThrow(/default role/);
  });
});

describe('HttpProviderCheckGateway.releaseProvider', () => {
  afterEach(() => jest.restoreAllMocks());

  it('turns token storage off for the method and changes nothing else', async () => {
    const puts: Array<Record<string, unknown>> = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation((async (input: unknown, init?: { method?: string; body?: string }) => {
      const url = String(input);
      const json = (b: unknown, st = 200) => new Response(st === 204 ? null : JSON.stringify(b), { status: st });
      if (url.endsWith('/protocol/openid-connect/token')) return json({ access_token: 'adm' });
      if (init?.method === 'PUT') {
        puts.push(JSON.parse(init.body ?? '{}'));
        return json({}, 204);
      }
      return json({ alias: 'entra', storeToken: true, addReadTokenRoleOnCreate: true, config: { defaultScope: 'openid offline_access' } });
    }) as unknown as typeof fetch);
    await new HttpProviderCheckGateway().releaseProvider('entra');
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({ storeToken: false, addReadTokenRoleOnCreate: false, config: { defaultScope: 'openid offline_access' } });
  });
});
