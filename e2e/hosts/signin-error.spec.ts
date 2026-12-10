// SPDX-License-Identifier: AGPL-3.0-or-later
// When the identity provider cannot be reached, the sign-in page says so and
// stops. It used to start the redirect again on every return, so the person
// saw "Redirecting..." for ever. There is no identity provider in this run,
// which is exactly that case.
import { expect, test } from '@playwright/test';

import { at, fixtures } from './support';

test('sign-in with no identity provider ends on a message, not a loop', async ({ page }) => {
  const f = fixtures();
  await page.goto(at(f.slugA, '/signin?callbackUrl=%2Fitems'));
  await expect(page.getByText('Sign-in did not start')).toBeVisible({ timeout: 20_000 });
  const settled = page.url();
  // Nothing moves it on once the message is up.
  await page.waitForTimeout(2000);
  expect(page.url()).toBe(settled);
  await expect(page.getByRole('link', { name: 'Try again' })).toBeVisible();
});

test('the message page does not start a sign-in by itself', async ({ page }) => {
  const f = fixtures();
  let starts = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().includes('/api/auth/signin/keycloak')) starts += 1;
  });
  await page.goto(at(f.slugA, '/signin?callbackUrl=%2Fitems&error=OAuthSignin'));
  await expect(page.getByText('Sign-in did not start')).toBeVisible();
  await page.waitForTimeout(1500);
  expect(starts).toBe(0);
});
