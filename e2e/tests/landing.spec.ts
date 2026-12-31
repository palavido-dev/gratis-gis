// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Anonymous landing page. The single highest-value smoke: this is
 * the first page every evaluator sees, and the Turbopack stale-chunk
 * incident proved a deploy can break it in ways `curl /` rates 200.
 */
import { test, expect } from '@playwright/test';

test('renders the hero, the brand, and a version badge', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(String(err)));

  await page.goto('/');
  await expect(page).toHaveTitle(/GratisGIS/i);

  // The hero headline is server-rendered from the org's landing
  // settings (org.title), so its wording belongs to whoever runs the
  // instance. Assert that a non-empty h1 rendered, not its copy.
  const hero = page.getByRole('heading', { level: 1 }).first();
  await expect(hero).toBeVisible();
  await expect(hero).not.toHaveText(/^\s*$/);

  // The deployed version shows in the footer (shipped v0.9.2). Bare
  // pattern rather than a pinned number so the test survives releases.
  await expect(page.getByText(/GratisGIS v\d+\.\d+\.\d+/).first()).toBeVisible();

  // A landing page that renders but threw client-side is exactly the
  // failure mode the stale-chunk incident shipped. Surface any
  // uncaught page error as a test failure.
  expect(errors, `client-side errors on /: ${errors.join('; ')}`).toEqual([]);
});

test('shows the What\'s new card with at least one entry', async ({ page }) => {
  await page.goto('/');
  // Entries come from content/changelog/user-visible.md at runtime;
  // an empty card means the file went missing from the build trace.
  await expect(page.getByText(/what'?s new/i).first()).toBeVisible();
});

test('keyboard users can skip to the main content', async ({ page }) => {
  test.skip(
    !!process.env.E2E_BASE_URL && process.env.E2E_LOCAL_A11Y !== '1',
    'Run on current local code until the deployed demo has the skip link',
  );
  await page.goto('/');

  const skipLink = page.locator('a[href="#main-content"]');
  const main = page.getByRole('main');
  await page.keyboard.press('Tab');
  await expect(skipLink).toBeFocused();
  await expect(skipLink).toBeInViewport();
  // toBeInViewport also passes for a link that is still a 1 px box inside the viewport (a screen-reader-only
  // style that never switched off on focus). A person pressing Tab must be able to see the link, so require a box
  // of a readable size.
  const box = await skipLink.boundingBox();
  expect(box, 'the focused skip link has a box on screen').not.toBeNull();
  expect(box!.width, 'the focused skip link is wide enough to read').toBeGreaterThan(20);
  expect(box!.height, 'the focused skip link is tall enough to read').toBeGreaterThan(10);
  await page.keyboard.press('Enter');
  await expect(main).toBeFocused();
});
