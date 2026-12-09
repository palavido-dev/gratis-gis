// SPDX-License-Identifier: AGPL-3.0-or-later
import { NextRequest } from 'next/server';

import * as route from '../app/signin/custom/begin/route';
import { freshCookieName, freshCookieValue } from './custom-host';

const STATE = 'a'.repeat(43);
const HOST = 'kittleandbirch.example.com';

function post(fields: Record<string, string>, extra: Record<string, string> = {}) {
  const body = new URLSearchParams(fields);
  return new NextRequest(`https://${HOST}/signin/custom/begin`, {
    method: 'POST',
    body,
    headers: {
      host: HOST,
      'x-forwarded-host': HOST,
      'x-forwarded-proto': 'https',
      'content-type': 'application/x-www-form-urlencoded',
      'sec-fetch-site': 'same-origin',
      ...extra,
    },
  });
}

describe('/signin/custom/begin', () => {
  it('answers only to a post: a link sets nothing', () => {
    expect((route as Record<string, unknown>).GET).toBeUndefined();
  });

  it('a same-origin post sets the host-bound cookie and goes to sign-in with a way back', async () => {
    const res = await route.POST(post({ host: 'maps.example.org', state: STATE }));
    expect(res.status).toBe(303);
    const to = new URL(res.headers.get('location')!);
    expect(to.pathname).toBe('/signin');
    expect(to.searchParams.get('callbackUrl')).toBe(
      `/signin/custom?host=maps.example.org&state=${STATE}`,
    );
    const cookie = res.cookies.get('__Host-gg_custom_fresh');
    expect(cookie?.value).toBe(freshCookieValue('maps.example.org', STATE));
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.secure).toBe(true);
    expect(cookie?.path).toBe('/');
  });

  it('a cross-site post is refused and sets no cookie', async () => {
    const res = await route.POST(
      post({ host: 'maps.example.org', state: STATE }, { 'sec-fetch-site': 'cross-site' }),
    );
    expect(res.status).toBe(403);
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('refuses a malformed state or a missing host', async () => {
    expect((await route.POST(post({ host: 'maps.example.org', state: 'short' }))).status).toBe(400);
    expect((await route.POST(post({ state: STATE }))).status).toBe(400);
  });

  it('names the cookie with the host prefix only on https', () => {
    expect(freshCookieName(true)).toBe('__Host-gg_custom_fresh');
    expect(freshCookieName(false)).toBe('gg_custom_fresh');
    expect(freshCookieValue('Maps.Example.org', STATE)).toBe(`${STATE}.maps.example.org`);
  });
});
