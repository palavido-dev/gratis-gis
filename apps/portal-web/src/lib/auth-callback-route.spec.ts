// SPDX-License-Identifier: AGPL-3.0-or-later
/** @jest-environment node */
import { NextRequest } from 'next/server';

const seen: string[] = [];
jest.mock('next-auth', () => ({
  __esModule: true,
  default: () => async (req: Request) => {
    seen.push(req.url);
    return new Response('ok');
  },
}));

const prev = { ...process.env };
afterEach(() => {
  process.env = { ...prev };
  seen.length = 0;
  jest.resetModules();
});

async function route(env: Record<string, string>) {
  Object.assign(process.env, env);
  return import('../app/api/auth/[...nextauth]/route');
}

const multi = { GRATIS_TENANCY: 'multi', CLOUD_BASE_DOMAIN: 'cloud.test' };
const single = { NEXTAUTH_URL: 'https://portal.example.org' };

function req(url: string, cookie?: string) {
  const headers: Record<string, string> = { host: new URL(url).host, 'x-forwarded-host': new URL(url).host };
  if (cookie) headers.cookie = cookie;
  return new NextRequest(url, { headers });
}

describe.each([
  ['one organization', single, 'https://portal.example.org', '__Secure-next-auth.callback-url'],
  ['routed by address', multi, 'https://acme.cloud.test', '__Secure-next-auth.callback-url'],
])('sign-in return address, %s', (_name, env, origin, cookieName) => {
  it('replaces a value that would crash NextAuth', async () => {
    const { GET } = await route(env);
    await GET(req(`${origin}/api/auth/signin/keycloak?callbackUrl=123`), { params: Promise.resolve({ nextauth: ['signin', 'keycloak'] }) });
    expect(new URL(seen[0]!).searchParams.get('callbackUrl')).toBe('/');
  });

  it('leaves a usable address alone, including a full address on the org address', async () => {
    const { GET } = await route(env);
    const cb = `${origin}/items/1`;
    const res = await GET(
      req(`${origin}/api/auth/session?callbackUrl=${encodeURIComponent(cb)}`, `${cookieName}=${encodeURIComponent(cb)}`),
      { params: Promise.resolve({ nextauth: ['session'] }) },
    );
    expect(res.status).toBe(200);
    expect(new URL(seen[0]!).searchParams.get('callbackUrl')).toBe(cb);
  });

  it('clears a junk cookie with a relative redirect', async () => {
    const { GET } = await route(env);
    const res = await GET(req(`${origin}/api/auth/signin/keycloak?x=1`, `${cookieName}=777`), {
      params: Promise.resolve({ nextauth: ['signin', 'keycloak'] }),
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/api/auth/signin/keycloak?x=1');
    expect(res.headers.get('set-cookie')).toMatch(/Max-Age=0/i);
    expect(seen).toHaveLength(0);
  });
});
