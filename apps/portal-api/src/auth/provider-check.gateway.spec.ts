// SPDX-License-Identifier: AGPL-3.0-or-later

import { createServer } from 'node:http';

import type { AddressInfo } from 'node:net';
import { classifyRefresh } from './provider-check.js';
import { _setSafeFetchTransportForTests, pinnedRequest } from '../common/net-guards.js';
import { HttpProviderCheckGateway } from './provider-check.gateway.js';

jest.mock('node:dns/promises', () => ({
  lookup: jest.fn(async () => ({ address: '203.0.113.10', family: 4 })),
}));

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

describe('HttpProviderCheckGateway.refresh over a real connection', () => {
  // The suite's default fake dial hands the body to a plain fetch, which hides how the real connection treats it.
  // The suite's fake dial is replaced by the real one (node:http), pointed at the local server.
  const dial = (port: number) => _setSafeFetchTransportForTests((url, init) => pinnedRequest(url, init, '127.0.0.1'));
  afterEach(() => {
    delete process.env.OIDC_ALLOWED_HOSTS;
  });

  it('sends the form fields in the body (an empty body made Entra answer "grant_type missing")', async () => {
    const seen: { type: string | undefined; body: string }[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += String(c)));
      req.on('end', () => {
        seen.push({ type: req.headers['content-type'], body });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ access_token: 'a' }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const port = (server.address() as AddressInfo).port;
      dial(port);
      const gw = new HttpProviderCheckGateway();
      const res = await gw.refresh(
        { clientId: 'app', tokenUrl: `http://login.example.test:${port}/token`, scope: 'openid offline_access' },
        'the-secret',
        'the-refresh-token',
      );
      expect(res.status).toBe(200);
      expect(seen).toHaveLength(1);
      const form = new URLSearchParams(seen[0]!.body);
      expect(seen[0]!.type).toBe('application/x-www-form-urlencoded');
      expect(Object.fromEntries(form)).toEqual({
        grant_type: 'refresh_token',
        client_id: 'app',
        client_secret: 'the-secret',
        refresh_token: 'the-refresh-token',
        scope: 'openid offline_access',
      });
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

describe('HttpProviderCheckGateway.refresh reads an Entra-style error answer', () => {
  // The suite's default fake dial hands the body to a plain fetch, which hides how the real connection treats it.
  // The suite's fake dial is replaced by the real one (node:http), pointed at the local server.
  const dial = (port: number) => _setSafeFetchTransportForTests((url, init) => pinnedRequest(url, init, '127.0.0.1'));
  afterEach(() => {
    delete process.env.OIDC_ALLOWED_HOSTS;
  });

  it('keeps the status and the JSON body of a 400 answer, as Entra sends it', async () => {
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.statusCode = 400;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(
          JSON.stringify({
            error: 'invalid_grant',
            error_description: 'AADSTS50057: The user account is disabled.\r\nTrace ID: x\r\nCorrelation ID: y\r\nTimestamp: 2026-12-29 19:24:50Z',
            error_codes: [50057],
            timestamp: '2026-12-29 19:24:50Z',
            trace_id: 'x',
            correlation_id: 'y',
            error_uri: 'https://login.microsoftonline.com/error?code=50057',
          }),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const port = (server.address() as AddressInfo).port;
      dial(port);
      const gw = new HttpProviderCheckGateway();
      const res = await gw.refresh(
        { clientId: 'app', tokenUrl: `http://login.example.test:${port}/token`, scope: 'openid email profile offline_access' },
        's',
        'r',
      );
      expect(res.status).toBe(400);
      expect(classifyRefresh(res.status, res.body)).toEqual({ kind: 'off', code: '50057' });
    } finally {
      await new Promise((r) => server.close(r));
    }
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

describe('HttpProviderCheckGateway.endSessionsBefore', () => {
  afterEach(() => jest.restoreAllMocks());

  it('ends only the sessions older than the cut, online and offline, and leaves the newer ones', async () => {
    process.env.KEYCLOAK_ADMIN_CLIENT_ID = 'portal';
    process.env.KEYCLOAK_ADMIN_CLIENT_SECRET = 'x';
    const deleted: string[] = [];
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    jest.spyOn(globalThis, 'fetch').mockImplementation((async (input: unknown, init?: { method?: string }) => {
      const url = String(input);
      if (url.endsWith('/protocol/openid-connect/token')) return json({ access_token: 't' });
      if (init?.method === 'DELETE') {
        deleted.push(url.replace(/^.*\/sessions\//, ''));
        return new Response(null, { status: 204 });
      }
      if (url.endsWith('/users/u1/sessions')) return json([{ id: 'on-old', start: 1000 }, { id: 'on-new', start: 9000 }]);
      if (url.endsWith('/users/u1/consents')) return json([{ clientId: 'field-app' }]);
      if (url.includes('/clients?clientId=field-app')) return json([{ id: 'uuid-1', clientId: 'field-app' }]);
      if (url.endsWith('/users/u1/offline-sessions/uuid-1')) return json([{ id: 'off-old', start: 2000 }, { id: 'off-new', start: 9500 }]);
      return json({}, 404);
    }) as never);
    await new HttpProviderCheckGateway().endSessionsBefore('u1', 5000);
    expect(deleted.sort()).toEqual(['off-old?isOffline=true', 'on-old']);
  });

  it('reports a failure after trying everything', async () => {
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
    jest.spyOn(globalThis, 'fetch').mockImplementation((async (input: unknown) => {
      const url = String(input);
      if (url.endsWith('/protocol/openid-connect/token')) return json({ access_token: 't' });
      return json({}, 403);
    }) as never);
    await expect(new HttpProviderCheckGateway().endSessionsBefore('u1', 5000)).rejects.toThrow(/Could not end every older session/);
  });
});
