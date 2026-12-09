// SPDX-License-Identifier: AGPL-3.0-or-later
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';

import { McpCallCredentialService } from '../auth/mcp-call-credential.service.js';
import { McpController } from './mcp.controller.js';
import { McpEndpointService } from './mcp-endpoint.service.js';

const ISSUER = 'https://a.example';
const CTX = { orgId: 'org-a', hostname: 'a.example', issuer: ISSUER };
const PRINCIPAL = { grantId: 'g1', userId: 'u1', orgId: 'org-a', clientId: 'c1', scopes: ['mcp:read'] };

let server: Server;
let base: string;
let seen: Array<{ url: string; auth: string | null; host: string | null }>;
const realFetch = globalThis.fetch;
let enabled = true;
let token: string | null = 'ggo_' + 'a'.repeat(43);

beforeAll(async () => {
  process.env.PORT = '4999';
  const oauth = {
    ctxFor: async () => CTX,
    enabled: async () => enabled,
    createEnabled: async () => false,
    resolveAccess: async (_c: unknown, presented: string) => (presented === token ? PRINCIPAL : null),
  };
  let minted = 0;
  const calls = { mint: () => `ggmcp.test.cred${++minted}` } as unknown as McpCallCredentialService;
  const c = new McpController(oauth as never, new McpEndpointService(calls, oauth as never));
  const app = express();
  app.use(express.json());
  app.post('/api/mcp', (req, res) => void c.handle(req, res));
  app.all('/api/mcp', (_req, res) => c.methodNotAllowed(res));
  server = createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  seen = [];
  // The tools reach the portal at 127.0.0.1:4999; answer those here.
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (!u.startsWith('http://127.0.0.1:4999')) return realFetch(url, init);
    const h = new Headers(init?.headers);
    seen.push({ url: u, auth: h.get('authorization'), host: h.get('x-forwarded-host') });
    return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json', 'x-total-count': '0' } });
  }) as typeof fetch;
});
afterAll(async () => {
  globalThis.fetch = realFetch;
  await new Promise((r) => server.close(r));
});

async function rpc(body: unknown, headers: Record<string, string> = {}, method = 'POST') {
  return await realFetch(`${base}/api/mcp`, {
    method,
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
      ...headers,
    },
    ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
  });
}

describe('the assistant endpoint', () => {
  it('answers 401 with where to sign in when no token comes', async () => {
    const res = await rpc({}, { authorization: '' });
    expect(res.status).toBe(401);
    const h = res.headers.get('www-authenticate') ?? '';
    expect(h).toContain(`resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/mcp"`);
    expect(h).toContain('scope="mcp:read"');
  });
  it('answers 401 invalid_token for a token it does not know', async () => {
    const res = await rpc({}, { authorization: 'Bearer ggo_' + 'b'.repeat(43) });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"');
  });
  it('is 404 where assistants are off', async () => {
    enabled = false;
    expect((await rpc({})).status).toBe(404);
    enabled = true;
  });
  it('refuses a browser page from another origin', async () => {
    expect((await rpc({}, { origin: 'https://evil.example' })).status).toBe(403);
  });
  it('is stateless: no GET stream', async () => {
    const res = await rpc(undefined, {}, 'GET');
    expect(res.status).toBe(405);
  });
  it('speaks initialize and lists only read tools, all marked read-only', async () => {
    const init = await rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });
    expect(init.status).toBe(200);
    const initBody = (await init.json()) as { result: { serverInfo: { name: string } } };
    expect(initBody.result.serverInfo.name).toBe('gratis-gis');
    const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const body = (await list.json()) as { result: { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> } };
    const names = body.result.tools.map((t) => t.name);
    expect(names).toContain('list_items');
    expect(names).not.toContain('run_tool');
    expect(names).not.toContain('create_data_layer_from_geojson');
    expect(names).not.toContain('save_osm_query_as_layer');
    // These two POST to public routes (a routing calculation, a registered shape).
    expect(names).toContain('isochrone');
    expect(names).toContain('whats_here');
    expect(names).toContain('geocode');
    expect(body.result.tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
  });
  it('runs a tool through the portal with the call credential and the grant address', async () => {
    seen.length = 0;
    const res = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_items', arguments: {} } });
    expect(res.status).toBe(200);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => /^Bearer ggmcp\.test\.cred\d+$/.test(s.auth ?? '') && s.host === 'a.example')).toBe(true);
    expect(new Set(seen.map((s) => s.auth)).size).toBe(seen.length);
    expect(seen.some((s) => String(s.auth).includes('ggo_'))).toBe(false);
  });
  it('refuses to run a write tool even when asked by name', async () => {
    const res = await rpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'run_tool', arguments: { toolId: 'x' } },
    });
    const body = (await res.json()) as { result?: { isError?: boolean } };
    expect(body.result?.isError).toBe(true);
  });
});
