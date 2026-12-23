// SPDX-License-Identifier: AGPL-3.0-or-later
// The return address a sign-in carries. A link with `callbackUrl=/field`
// must still lead to /field, and a junk value such as `123` must start
// sign-in normally (it used to answer 500) and return to the home page.
// There is no identity provider in this run, so the checks stop at the
// request that starts sign-in and at NextAuth's answer to it.
import { expect, test } from '@playwright/test';

import { at, fixtures } from './support';

async function startedWith(
  page: import('@playwright/test').Page,
  url: string,
): Promise<URLSearchParams> {
  const posted = page.waitForRequest(
    (r) => r.method() === 'POST' && r.url().includes('/api/auth/signin/keycloak'),
  );
  await page.goto(url);
  return new URLSearchParams((await posted).postData() ?? '');
}

test('a sign-in link to /field asks to return to /field', async ({ page }) => {
  const f = fixtures();
  const body = await startedWith(page, at(f.slugA, '/signin?callbackUrl=%2Ffield'));
  expect(body.get('callbackUrl')).toBe('/field');
});

test('a junk callbackUrl starts sign-in and returns to the home page', async ({ page }) => {
  const f = fixtures();
  const body = await startedWith(page, at(f.slugA, '/signin?callbackUrl=123'));
  expect(body.get('callbackUrl')).toBe('/items');
});

test('NextAuth answers a junk callbackUrl without a 500, in the query or the cookie', async ({
  context,
}) => {
  const f = fixtures();
  const start = at(f.slugA, '/api/auth/signin/keycloak');
  for (const q of ['?callbackUrl=123', '?callbackUrl=99999999999999999999', '?callbackUrl=%2Ffield']) {
    const res = await context.request.get(start + q, { maxRedirects: 0 });
    expect(res.status(), q).toBeLessThan(400);
  }
  // A stale cookie of the same kind is cleared with a relative redirect.
  const host = new URL(start).host;
  await context.addCookies([
    { name: 'next-auth.callback-url', value: '777', domain: host.split(':')[0]!, path: '/' },
  ]);
  const res = await context.request.get(start, { maxRedirects: 0 });
  expect(res.status()).toBeLessThan(400);
  if (res.status() === 303) expect(res.headers().location).toBe('/api/auth/signin/keycloak');
});
