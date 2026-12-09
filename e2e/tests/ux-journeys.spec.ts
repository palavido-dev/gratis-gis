// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Product journeys against a locally run portal-web. The wizard,
 * search, and notifications link render on /dev/ux-fixture, which
 * exists only when the server is started with GRATIS_UX_FIXTURE=1.
 * The public landing is the real page.
 */
import { test, expect } from '@playwright/test';

// /dev/ux-fixture 404s in production, so those journeys only run
// against a local `next dev` started with GRATIS_UX_FIXTURE=1. The
// scheduled prod smoke sets E2E_BASE_URL to the demo and skips them.
const fixtureAvailable =
  !process.env.E2E_BASE_URL || process.env.E2E_UX_FIXTURE === '1';

test('public landing stays public and sign-in continues into items', async ({
  page,
}) => {
  const response = await page.goto('/');
  expect(response?.status()).toBeLessThan(500);
  await expect(page.getByRole('link', { name: 'Sign in' }).first()).toHaveAttribute(
    'href',
    '/signin?callbackUrl=%2Fitems',
  );
});

test('new item wizard leads with upload, map, and form', async ({ page }) => {
  test.skip(!fixtureAvailable, 'needs a local portal-web with GRATIS_UX_FIXTURE=1');
  await page.goto('/dev/ux-fixture');
  await expect(page.getByRole('button', { name: 'Data layer' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Map' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Form' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Point cloud' })).toHaveCount(0);
  await page.getByRole('button', { name: 'More item types' }).click();
  await expect(page.getByRole('button', { name: 'Point cloud' })).toBeVisible();
  await page.getByRole('button', { name: 'Point cloud' }).focus();
  await expect(page.getByRole('button', { name: 'Point cloud' })).toBeFocused();
  await page.getByRole('button', { name: 'Fewer item types' }).click();
  await expect(page.getByRole('button', { name: 'Point cloud' })).toHaveCount(0);
});

test('a type deep link still opens that item', async ({ page }) => {
  test.skip(!fixtureAvailable, 'needs a local portal-web with GRATIS_UX_FIXTURE=1');
  await page.goto('/dev/ux-fixture?type=point_cloud');
  await expect(page.getByRole('button', { name: 'More item types' })).toHaveCount(0);
  await expect(page.getByText('Point cloud').first()).toBeVisible();
});

test('search scope and the notifications link are explicit', async ({ page }) => {
  test.skip(!fixtureAvailable, 'needs a local portal-web with GRATIS_UX_FIXTURE=1');
  await page.goto('/dev/ux-fixture');
  const search = page.getByRole('searchbox', { name: 'Search items' });
  await expect(search).toHaveAttribute('placeholder', 'Search items only');
  await expect(search).toHaveAttribute('aria-describedby', 'top-search-scope');
  await expect(page.locator('#top-search-scope')).toContainText('People and groups');
  const bell = page.getByRole('link', { name: 'Notifications' });
  await expect(bell).toHaveAttribute('href', '/settings/notifications');
  await bell.click();
  await expect(page).toHaveURL(/signin/);
  await expect(page).toHaveURL(/settings%2Fnotifications|settings\/notifications/);
});

test('the wizard fits a phone width', async ({ page }) => {
  test.skip(!fixtureAvailable, 'needs a local portal-web with GRATIS_UX_FIXTURE=1');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/dev/ux-fixture');
  const form = page.getByRole('button', { name: 'Form' });
  await expect(form).toBeVisible();
  const box = await form.boundingBox();
  expect(box?.width ?? 0).toBeGreaterThan(100);
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);
});

test('placing a picture: two pins put it on the map', async ({ page }) => {
  test.skip(!fixtureAvailable, 'needs a local portal-web with GRATIS_UX_FIXTURE=1');
  await page.goto('/dev/place-image-fixture');
  // A 200 x 100 PNG, made in the test so no fixture file is needed.
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAMgAAABkCAIAAABM5OhcAAABGklEQVR4nO3SUQkAIBTAQIO92Aa0hEOQgwuwj609A9et5wV8yVgkjEXCWCSMRcJYJIxFwlgkjEXCWCSMRcJYJIxFwlgkjEXCWCSMRcJYJIxFwlgkjEXCWCSMRcJYJIxFwlgkjEXCWCSMRcJYJIxFwlgkjEXCWCSMRcJYJIxFwlgkjEXCWCSMRcJYJIxFwlgkjEXCWCSMRcJYJIxFwlgkjEXCWCSMRcJYJIxFwlgkjEXCWCSMRcJYJIxFwlgkjEXCWCSMRcJYJIxFwlgkjEXCWCSMRcJYJIxFwlgkjEXCWCSMRcJYJIxFwlgkjEXCWCSMRcJYJIxFwlgkjEXCWCSMRcJYJIxFwlgkjEXCWCSMRcJYJIxFwlgkjEXiAAyhktbZGr9YAAAAAElFTkSuQmCC',
    'base64',
  );
  await page.setInputFiles('[data-testid=place-image-file]', {
    name: 'old map.png',
    mimeType: 'image/png',
    buffer: png,
  });
  const picture = page.getByTestId('place-image-picture');
  const map = page.getByTestId('place-image-map');
  await expect(picture).toBeVisible();
  await expect(map).toBeVisible();
  // Pins on the map only work once the map has finished loading.
  await expect(map).toHaveAttribute('data-ready', 'true', { timeout: 15_000 });
  const pic = (await picture.boundingBox())!;
  const mp = (await map.boundingBox())!;
  const pin = async (fx: number, fy: number, mx: number, my: number) => {
    await page.mouse.click(pic.x + pic.width * fx, pic.y + pic.height * fy);
    await page.mouse.click(mp.x + mp.width * mx, mp.y + mp.height * my);
  };
  await expect(page.getByText('Click a spot on your picture to start.')).toBeVisible();
  await pin(0.2, 0.3, 0.3, 0.3);
  await expect(page.getByText(/Add one more pin/)).toBeVisible();
  await pin(0.8, 0.7, 0.6, 0.6);
  await expect(page.getByText('Pin 2', { exact: true })).toBeVisible();
  await expect(page.getByText(/now sits on the map/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save' })).toBeEnabled();
});
