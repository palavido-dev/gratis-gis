// SPDX-License-Identifier: AGPL-3.0-or-later
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';

import express from 'express';

import { normalizeForwardedFor, trustProxySetting } from './client-address';
import { requestIdMiddleware } from './public-error';
import { requestLogEnabled, requestLogMiddleware } from './request-log';

// Real strings of every secret type the portal handles. None may reach a line.
const SECRETS = {
  password: 'planted-password-one',
  token: 'planted-token-two',
  apiKey: 'planted-apikey-three',
  presigned: 'X-Amz-Signature=planted-signature-four',
  bearer: 'Bearer planted-bearer-five',
  cookie: 'session=planted-cookie-six',
  formBody: 'client_secret=planted-body-seven',
};

function get(
  port: number,
  path: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { port, path, method: opts.method ?? 'GET', headers: opts.headers },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function withApp<T>(
  options: Parameters<typeof requestLogMiddleware>[0],
  run: (port: number, lines: string[]) => Promise<T>,
): Promise<T> {
  const lines: string[] = [];
  const app = express();
  app.set('trust proxy', 1);
  app.use(requestIdMiddleware);
  app.use(requestLogMiddleware({ write: (l) => lines.push(l), ...options }));
  // A stand-in for the auth guard: sets req.user from a header.
  app.use((req, _res, next) => {
    if (req.header('x-test-user')) {
      (req as unknown as { user: unknown }).user = {
        id: 'user-1',
        orgId: 'org-1',
        orgRole: 'editor',
        authKind: req.header('x-test-kind') ?? undefined,
      };
    }
    next();
  });
  app.get('/api/items/:id', (_req, res) => void res.json({ ok: true }));
  app.post('/api/esri/generateToken', express.urlencoded({ extended: false }), (_req, res) =>
    void res.json({ token: SECRETS.token }),
  );
  app.get('/health', (_req, res) => void res.send('ok'));
  app.get('/api/public/items/:id/layers/:layerId/tile/:z/:x/:y.mvt', (_req, res) => void res.send('t'));
  const server = app.listen(0);
  try {
    return await run((server.address() as AddressInfo).port, lines);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const settle = () => new Promise((r) => setTimeout(r, 20));

describe('request log', () => {
  it('writes one JSON line with the documented fields', async () => {
    await withApp({}, async (port, lines) => {
      await get(port, '/api/items/abc-123?x=1', {
        headers: { 'x-test-user': '1', 'user-agent': 'GratisTest/1.0', 'x-forwarded-for': '203.0.113.9' },
      });
      await settle();
      expect(lines).toHaveLength(1);
      const row = JSON.parse(lines[0]!) as Record<string, unknown>;
      expect(row).toMatchObject({
        type: 'http_request',
        userId: 'user-1',
        orgId: 'org-1',
        role: 'editor',
        authKind: 'jwt',
        method: 'GET',
        route: '/api/items/:id',
        status: 200,
        clientIp: '203.0.113.9',
        userAgent: 'GratisTest/1.0',
      });
      expect(typeof row.requestId).toBe('string');
      expect(typeof row.durationMs).toBe('number');
      expect(new Date(row.time as string).toISOString()).toBe(row.time);
    });
  });

  it('logs the real client behind extra proxies, ports and a forged left entry', async () => {
    const saved = process.env.TRUSTED_PROXY_HOPS;
    process.env.TRUSTED_PROXY_HOPS = '1';
    try {
      const lines: string[] = [];
      const app = express();
      // Same wiring as main.ts when TRUSTED_PROXY_HOPS is set.
      app.set('trust proxy', trustProxySetting());
      app.use(requestIdMiddleware);
      app.use(requestLogMiddleware({ write: (l) => lines.push(l) }));
      app.use(normalizeForwardedFor());
      app.get('/api/items/:id', (_req, res) => void res.json({ ok: true }));
      const server = app.listen(0);
      try {
        const port = (server.address() as AddressInfo).port;
        // forged, real client (gateway wrote it with a port), then the
        // gateway itself as Caddy saw it.
        await get(port, '/api/items/1', {
          headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.7:51234, 10.0.0.4' },
        });
        await settle();
        expect((JSON.parse(lines[0]!) as { clientIp: string }).clientIp).toBe('203.0.113.7');
      } finally {
        await new Promise((r) => server.close(r));
      }
    } finally {
      if (saved === undefined) delete process.env.TRUSTED_PROXY_HOPS;
      else process.env.TRUSTED_PROXY_HOPS = saved;
    }
  });

  it('records the auth kind and marks signed-out calls anonymous', async () => {
    await withApp({}, async (port, lines) => {
      await get(port, '/api/items/1', { headers: { 'x-test-user': '1', 'x-test-kind': 'api_key' } });
      await get(port, '/api/items/1');
      await settle();
      const rows = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(rows[0]).toMatchObject({ authKind: 'api_key' });
      expect(rows[1]).toMatchObject({ authKind: 'anonymous', userId: null, orgId: null, role: null });
    });
  });

  it('logs unknown paths as unmatched, never the raw path', async () => {
    await withApp({}, async (port, lines) => {
      const status = await get(port, `/api/nothing/${SECRETS.apiKey}`);
      await settle();
      expect(status).toBe(404);
      const row = JSON.parse(lines[0]!) as Record<string, unknown>;
      expect(row.route).toBe('unmatched');
      expect(lines[0]).not.toContain(SECRETS.apiKey);
    });
  });

  it('never lets a planted secret of any type reach the output', async () => {
    await withApp({}, async (port, lines) => {
      // generateToken with the password in the query and in the body
      await get(port, `/api/esri/generateToken?password=${SECRETS.password}&token=${SECRETS.token}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `password=${SECRETS.password}&${SECRETS.formBody}`,
      });
      // API key in the path and in a header, bearer, cookie
      await get(port, `/api/items/${SECRETS.apiKey}`, {
        headers: {
          authorization: SECRETS.bearer,
          'x-api-key': SECRETS.apiKey,
          cookie: SECRETS.cookie,
          'x-test-user': '1',
        },
      });
      // presigned upload URL signature in the query
      await get(port, `/api/items/up1?${SECRETS.presigned}`);
      await settle();
      expect(lines).toHaveLength(3);
      const all = lines.join('\n');
      for (const secret of Object.values(SECRETS)) {
        expect(all).not.toContain(secret);
      }
      expect(all).not.toContain('password');
      expect(all).not.toContain('?');
    });
  });

  it('keeps a hostile user agent on one line and bounded', async () => {
    await withApp({}, async (port, lines) => {
      await get(port, '/api/items/1', { headers: { 'user-agent': `a${'b'.repeat(500)}` } });
      await settle();
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toMatch(/\n/);
      expect((JSON.parse(lines[0]!) as { userAgent: string }).userAgent.length).toBe(200);
    });
  });

  it('skips health checks and can skip tiles', async () => {
    await withApp({ includeTiles: false }, async (port, lines) => {
      await get(port, '/health');
      await get(port, '/api/public/items/i/layers/l/tile/1/2/3.mvt');
      await get(port, '/api/items/1');
      await settle();
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({ route: '/api/items/:id' });
    });
  });

  it('is on only when asked', () => {
    expect(requestLogEnabled(undefined)).toBe(false);
    expect(requestLogEnabled('')).toBe(false);
    expect(requestLogEnabled('0')).toBe(false);
    expect(requestLogEnabled('1')).toBe(true);
    expect(requestLogEnabled('json')).toBe(true);
  });
});
