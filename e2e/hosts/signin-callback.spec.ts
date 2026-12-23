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

/** Every answer the browser gets from the address that starts sign-in, in order. */
async function answersFrom(
  page: import('@playwright/test').Page,
  url: string,
): Promise<Array<{ status: number; location: string | undefined }>> {
  const seen: Array<{ status: number; location: string | undefined }> = [];
  const onResponse = (r: import('@playwright/test').Response) => {
    if (new URL(r.url()).pathname === '/api/auth/signin/keycloak' && r.request().method() === 'GET') {
      seen.push({ status: r.status(), location: r.headers()['location'] });
    }
  };
  page.on('response', onResponse);
  await page.goto(url).catch(() => undefined);
  page.off('response', onResponse);
  return seen;
}

test('NextAuth answers a junk callbackUrl without a 500', async ({ page }) => {
  const f = fixtures();
  const start = at(f.slugA, '/api/auth/signin/keycloak');
  for (const q of ['?callbackUrl=123', '?callbackUrl=99999999999999999999', '?callbackUrl=%2Ffield']) {
    const answers = await answersFrom(page, start + q);
    expect(answers.length, q).toBeGreaterThan(0);
    expect(answers[0]!.status, q).toBeLessThan(400);
  }
});

test('a stale return-address cookie is cleared with a relative redirect', async ({ context, page }) => {
  const f = fixtures();
  const start = at(f.slugA, '/api/auth/signin/keycloak');
  await context.addCookies([
    { name: 'next-auth.callback-url', value: '777', domain: new URL(start).hostname, path: '/' },
  ]);
  const answers = await answersFrom(page, start);
  expect(answers[0]!.status).toBe(303);
  expect(answers[0]!.location).toBe('/api/auth/signin/keycloak');
});
