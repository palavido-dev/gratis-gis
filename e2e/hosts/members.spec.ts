// SPDX-License-Identifier: AGPL-3.0-or-later
// Members at the address of their organization, and at another one.
import { expect, test } from '@playwright/test';

import { at, fixtures, signIn } from './support';

test('a member sees the organization at its own address', async ({ context, page }) => {
  const f = fixtures();
  await signIn(context, f.users.A.admin, [f.slugA]);
  await page.goto(at(f.slugA, '/items'));
  await expect(page).toHaveURL(at(f.slugA, '/items'));
  await expect(page.getByText('Isolation A').first()).toBeVisible();
  await expect(page.getByText('Shared title data_layer org').first()).toBeVisible();
});

test('a member of one organization at the address of another is told so, and can view as a visitor', async ({
  context,
  page,
}) => {
  const f = fixtures();
  await signIn(context, f.users.A.admin, [f.slugB]);
  await page.goto(at(f.slugB, '/items'));
  await expect(page).toHaveURL(at(f.slugB, '/org-mismatch'));
  await expect(page.getByText('You are not a member of this organization')).toBeVisible();
  // The organizations they do belong to, each a link to its own address.
  await expect(page.getByRole('link', { name: /Isolation A/ })).toHaveAttribute(
    'href',
    new RegExp(`^http://${f.slugA}\\.`),
  );
  await page.getByText('View as a visitor').click();
  await expect(page.getByText('You are not a member of this organization')).toHaveCount(0);
  await expect(page.getByText('Isolation B').first()).toBeVisible();
  // Nothing of the other organization shows to a visitor.
  await expect(page.getByText('only-org-b-marker')).toHaveCount(0);
});

test('the shared address lists the organizations a person belongs to', async ({ context, page }) => {
  const f = fixtures();
  await signIn(context, f.users.A.admin, ['app']);
  await page.goto(at('app', '/'));
  await expect(page.getByText('Your organizations')).toBeVisible();
  await expect(page.getByRole('link', { name: /Isolation A/ })).toBeVisible();
  await expect(page.getByText('Isolation B')).toHaveCount(0);
});
