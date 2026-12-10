// SPDX-License-Identifier: AGPL-3.0-or-later
// Signing in at an organization's own web address (maps-<slug>.example.org):
// the hand-off from the address to <slug>.<base> and back, the page asked
// for, and signing out. There is no Keycloak here, so "signing in at
// <slug>.<base>" is the same cookie write `signIn` does everywhere.
import { expect, test } from '@playwright/test';

import { at, atCustom, consentUrl, fixtures, signIn } from './support';

test('signed out at the custom address: sign in on the organization address and land on the page asked for', async ({
  context,
  page,
}) => {
  const f = fixtures();
  const admin = f.users.A.admin;

  // A page behind sign-in, asked for at the custom address.
  await page.goto(atCustom(f.customHostA, '/items'));

  // Sent to the organization's own address, where the person is asked to sign in.
  await expect(page).toHaveURL(consentUrl(f.slugA));
  await expect(page.getByText(`Sign in to continue to ${f.customHostA}`)).toBeVisible();

  // Their own click starts the sign-in, which leaves for the sign-in page.
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL(/\/signin\?callbackUrl=/);
  const back = new URL(page.url()).searchParams.get('callbackUrl');
  expect(back).toContain('/signin/custom');
  // There is no identity provider in this run, so the sign-in page's own
  // redirect to it fails (the web server cannot resolve isolation.test)
  // and bounces back to /signin?error=OAuthSignin, which starts it again,
  // in a loop. Left running, a navigation of the loop can land in the
  // middle of the goto below and abort it (net::ERR_ABORTED) or send the
  // test back to sign-in. Leave the page first so nothing is in flight.
  await page.goto('about:blank');

  // The identity provider signs them in and returns to where they were.
  await signIn(context, admin, [f.slugA]);
  await page.goto(at(f.slugA, back!));

  // They chose to sign in for this very hand-off, so no second question:
  // they arrive at the page they first asked for, signed in.
  await page.waitForURL(atCustom(f.customHostA, '/items'));
  await expect(page.getByText('Isolation A').first()).toBeVisible();
  await expect(page.getByText('Shared title data_layer org').first()).toBeVisible();

  // Signing out ends the session at this address only.
  const out = await page.evaluate(
    async () => (await fetch('/api/custom-signin/logout', { method: 'POST' })).status,
  );
  expect(out).toBe(204);
  await page.goto(atCustom(f.customHostA, '/items'));
  await expect(page).toHaveURL(consentUrl(f.slugA));
  // The sign-in on the organization address is untouched.
  await page.goto(at(f.slugA, '/items'));
  await expect(page.getByText('Isolation A').first()).toBeVisible();
});

test('already signed in on the organization address: asked to continue, and Continue works', async ({
  context,
  page,
}) => {
  const f = fixtures();
  const admin = f.users.A.admin;
  await signIn(context, admin, [f.slugA]);

  await page.goto(atCustom(f.customHostA, '/items'));
  await expect(page).toHaveURL(consentUrl(f.slugA));
  // Not signed in for this hand-off by a click here, so it asks, and never goes on alone.
  await expect(page.getByText(`Continue to ${f.customHostA}?`)).toBeVisible();
  await expect(page.getByText(admin.email).first()).toBeVisible();
  await page.waitForTimeout(1000);
  await expect(page).toHaveURL(new RegExp('/signin/custom'));

  // The button leaves the organization address for the custom one: the page
  // policy must not stop it.
  await page.getByRole('button', { name: new RegExp(`Continue as ${admin.email}`) }).click();
  await page.waitForURL(atCustom(f.customHostA, '/items'));
  await expect(page.getByText('Isolation A').first()).toBeVisible();
});

test('a made-up link does not sign anyone in silently', async ({ context, page }) => {
  const f = fixtures();
  await signIn(context, f.users.A.admin, [f.slugA]);
  const state = 'b'.repeat(43);
  // Someone sends a person who is already signed in straight to the consent page.
  await page.goto(
    at(f.slugA, `/signin/custom?host=${encodeURIComponent(f.customHostA)}&state=${state}`),
  );
  await expect(page.getByText(`Continue to ${f.customHostA}?`)).toBeVisible();
  await page.waitForTimeout(1000);
  await expect(page).toHaveURL(new RegExp('/signin/custom'));
});

test('the custom address does not accept the organization address session or a made-up one', async ({
  context,
  page,
}) => {
  const f = fixtures();
  // The NextAuth session cookie, written for the custom address as well as the organization's
  // (a browser would never hold one there; this is what a planted cookie would look like).
  await signIn(context, f.users.A.admin, [f.slugA]);
  const nextAuth = (await context.cookies(at(f.slugA))).find(
    (c) => c.name === 'next-auth.session-token',
  )!;
  await context.addCookies([{ ...nextAuth, domain: f.customHostA, url: undefined }]);
  await page.goto(atCustom(f.customHostA, '/items'));
  // Nothing of the organization shows, and the API call a page would make is refused.
  await expect(page.getByText('Isolation A')).toHaveCount(0);
  const me = await page.goto(atCustom(f.customHostA, '/api/portal/users/me'));
  expect(me?.status()).toBe(401);

  // A made-up address-session cookie is no better: sent back to sign in.
  await context.clearCookies();
  await context.addCookies([
    {
      name: 'gg_cs',
      value: 'c'.repeat(43),
      domain: f.customHostA,
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  await page.goto(atCustom(f.customHostA, '/items'));
  await expect(page).toHaveURL(consentUrl(f.slugA));
});

test('a forged begin link sets no cookie', async ({ context, page }) => {
  const f = fixtures();
  const state = 'd'.repeat(43);
  const res = await page.goto(
    at(f.slugA, `/signin/custom/begin?host=${encodeURIComponent(f.customHostA)}&state=${state}`),
  );
  expect(res?.status()).toBe(405);
  const names = (await context.cookies()).map((c) => c.name);
  expect(names.some((n) => n.endsWith('gg_custom_fresh'))).toBe(false);
});
