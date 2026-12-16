// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createPortalClient, trimTrailingSlashes } from './portal-client.js';
import { PortalHttpError } from './safety.js';
import { fakeFetch } from './test-helpers.js';

const mk = (routes: Parameters<typeof fakeFetch>[0], extra = {}) => {
  const f = fakeFetch(routes);
  const portal = createPortalClient({
    baseUrl: 'http://portal.test/',
    token: 'ggk_x',
    userAgent: 'ua',
    fetch: f.fetch,
    ...extra,
  });
  return { portal, calls: f.calls };
};

describe('portal client', () => {
  it('sends the bearer token and user agent, and strips the trailing slash', async () => {
    const { portal, calls } = mk({ 'GET /api/x': { body: { ok: 1 } } });
    await portal.get('/api/x');
    assert.equal(calls[0]!.headers.authorization, 'Bearer ggk_x');
    assert.equal(calls[0]!.headers['user-agent'], 'ua');
  });

  it('keeps each client on its own credential', async () => {
    const a = mk({ 'GET /api/x': { body: {} } }, { token: 'ggk_a' });
    const b = mk({ 'GET /api/x': { body: {} } }, { token: 'ggk_b' });
    await a.portal.get('/api/x');
    await b.portal.get('/api/x');
    assert.equal(a.calls[0]!.headers.authorization, 'Bearer ggk_a');
    assert.equal(b.calls[0]!.headers.authorization, 'Bearer ggk_b');
  });

  it('refuses an authed call without a token, but allows a public one', async () => {
    const { portal } = mk({ 'GET /api/p': { body: {} } }, { token: undefined });
    await assert.rejects(() => portal.get('/api/p'), /credential/i);
    await portal.getPublic('/api/p');
  });

  it('throws a PortalHttpError carrying the status and the key hint on 401', async () => {
    const { portal } = mk({ 'GET /api/x': { status: 401, body: { message: 'no' } } });
    await assert.rejects(
      () => portal.get('/api/x'),
      (e: unknown) => e instanceof PortalHttpError && e.status === 401 && !!e.hint,
    );
  });

  it('explains a non-JSON answer', async () => {
    const f = { fetch: (async () => new Response('<html>', { status: 200 })) as typeof fetch };
    const portal = createPortalClient({ baseUrl: 'http://p', token: 't', userAgent: 'u', ...f });
    await assert.rejects(() => portal.get('/api/x'), /not JSON/);
  });

  it('reads the web address from portal-info once, and drops the /api suffix', async () => {
    const { portal, calls } = mk({
      'GET /api/portal-info': { body: { api: { baseUrl: 'https://gis.example.org/api' } } },
    });
    assert.equal(await portal.webUrl('/items/1'), 'https://gis.example.org/items/1');
    assert.equal(await portal.webUrl('/items/2'), 'https://gis.example.org/items/2');
    assert.equal(calls.length, 1);
  });

  it('prefers a configured web address and omits links when none can be found', async () => {
    const set = mk({}, { webBaseUrl: 'https://web.example/' });
    assert.equal(await set.portal.webUrl('/items/1'), 'https://web.example/items/1');
    const none = mk({ 'GET /api/portal-info': { status: 500 } });
    assert.equal(await none.portal.webUrl('/items/1'), undefined);
  });
});

describe('trimTrailingSlashes', () => {
  it('drops every trailing slash and nothing else', () => {
    assert.equal(trimTrailingSlashes('https://p.example///'), 'https://p.example');
    assert.equal(trimTrailingSlashes('https://p.example/a/b'), 'https://p.example/a/b');
    assert.equal(trimTrailingSlashes('///'), '');
    assert.equal(trimTrailingSlashes(''), '');
  });
  it('is fast on a long run of slashes followed by another character', () => {
    const t = Date.now();
    trimTrailingSlashes('/'.repeat(200_000) + 'x');
    assert.ok(Date.now() - t < 500);
  });
});
