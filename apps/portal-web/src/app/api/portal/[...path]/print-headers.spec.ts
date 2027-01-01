// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The print dialog reads the render's completeness headers from the
 * response of POST /api/portal/print/render. This goes through the
 * proxy route itself, because the headers were set by portal-api and
 * then silently dropped by the proxy, which made the warning unreachable.
 */
import { NextRequest } from 'next/server';

jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('@/lib/content-security-policy.mjs', () => ({ PAGE_CSP: "default-src 'self'" }), { virtual: true });
jest.mock('@/lib/session-roll', () => ({
  resolveRouteSession: jest.fn(async () => ({
    session: { accessToken: 'tok' },
    cookies: [],
  })),
}));

import { POST } from './route';

describe('print render through the portal proxy', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('forwards the completeness headers to the browser', async () => {
    const names = encodeURIComponent(JSON.stringify(['County boundaries']));
    global.fetch = jest.fn(
      async () =>
        new Response('%PDF-1.4', {
          status: 200,
          headers: {
            'content-type': 'application/pdf',
            'x-print-incomplete-count': '2',
            'x-print-incomplete-unfinished': '1',
            'x-print-incomplete-layers': names,
          },
        }),
    ) as unknown as typeof fetch;
    const req = new NextRequest('http://localhost:3000/api/portal/print/render', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost:3000',
        host: 'localhost:3000',
      },
      body: JSON.stringify({ templateId: 't', mapId: 'm' }),
    });
    const res = await POST(req, { params: Promise.resolve({ path: ['print', 'render'] }) });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-print-incomplete-count')).toBe('2');
    expect(res.headers.get('x-print-incomplete-unfinished')).toBe('1');
    expect(res.headers.get('x-print-incomplete-layers')).toBe(names);
  });

  it('forwards the layers left off for their zoom range', async () => {
    const names = encodeURIComponent(JSON.stringify(['Trees']));
    global.fetch = jest.fn(
      async () =>
        new Response('%PDF-1.4', {
          status: 200,
          headers: {
            'content-type': 'application/pdf',
            'x-print-out-of-range-count': '1',
            'x-print-out-of-range-layers': names,
          },
        }),
    ) as unknown as typeof fetch;
    const req = new NextRequest('http://localhost:3000/api/portal/print/render', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000' },
      body: '{}',
    });
    const res = await POST(req, { params: Promise.resolve({ path: ['print', 'render'] }) });
    expect(res.headers.get('x-print-out-of-range-count')).toBe('1');
    expect(res.headers.get('x-print-out-of-range-layers')).toBe(names);
  });

  it('adds nothing to a complete print', async () => {
    global.fetch = jest.fn(
      async () =>
        new Response('%PDF-1.4', {
          status: 200,
          headers: { 'content-type': 'application/pdf' },
        }),
    ) as unknown as typeof fetch;
    const req = new NextRequest('http://localhost:3000/api/portal/print/render', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000' },
      body: '{}',
    });
    const res = await POST(req, { params: Promise.resolve({ path: ['print', 'render'] }) });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-print-incomplete-count')).toBeNull();
    expect(res.headers.get('x-print-incomplete-unfinished')).toBeNull();
    expect(res.headers.get('x-print-incomplete-layers')).toBeNull();
  });
});
