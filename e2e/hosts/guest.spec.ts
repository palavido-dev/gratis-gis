// SPDX-License-Identifier: AGPL-3.0-or-later
// The guest journey: a person invited into one organization as a
// guest, walked through each way something can be shared with them,
// in the browser at the organization's own address. The guest role
// stays off in production until this passes.
import { expect, test, type Page } from '@playwright/test';

import { at, fixtures, signIn } from './support';

test.beforeEach(async ({ context }) => {
  const f = fixtures();
  await signIn(context, f.guest, [f.slugA]);
});

const A = (path: string): string => at(fixtures().slugA, path);

/**
 * A call to the API through the web app, made from the page so it goes
 * the browser's way (the address, the cookie, the same origin).
 */
async function call(
  page: Page,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; text: string }> {
  if (!page.url().startsWith(A('/'))) await page.goto(A('/shared-with-me'));
  return page.evaluate(
    async ({ method, url, body }) => {
      const r = await fetch(url, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, text: await r.text() };
    },
    { method, url: `/api/portal${path}`, body },
  );
}

async function pageErrors(page: Page): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return errors;
}

test.describe('home and menu', () => {
  test('the home is Shared with me, with one menu entry', async ({ page }) => {
    await page.goto(A('/shared-with-me'));
    await expect(page.getByRole('heading', { name: 'Shared with me' })).toBeVisible();
    const nav = page.getByRole('navigation').first();
    await expect(nav.getByRole('link', { name: 'Shared with me' })).toBeVisible();
    for (const hidden of ['Items', 'Folders', 'Groups', 'Admin', 'Field', 'Recently deleted']) {
      await expect(nav.getByRole('link', { name: hidden, exact: true })).toHaveCount(0);
    }
  });

  for (const path of ['/', '/items', '/admin/users', '/admin']) {
    test(`${path} sends the guest back to Shared with me`, async ({ page }) => {
      await page.goto(A(path));
      await expect(page).toHaveURL(A('/shared-with-me'));
    });
  }
});

test.describe('what is shared, and what is not', () => {
  test('an item shared with the whole organization is not listed and its link is a 404', async ({ page }) => {
    const f = fixtures();
    await page.goto(A('/shared-with-me'));
    await expect(page.getByText('Shared title data_layer org')).toHaveCount(0);
    await page.goto(A(`/items/${f.items['data_layer:org']}`));
    await expect(page.getByText('This page could not be found.')).toBeVisible();
    await page.goto(A(`/items/${f.items['map:org']}`));
    await expect(page.getByText('This page could not be found.')).toBeVisible();
  });

  test('an item shared with the guest is listed and opens', async ({ page }) => {
    const f = fixtures();
    await page.goto(A('/shared-with-me'));
    await expect(page.getByText('Shared title data_layer private')).toBeVisible();
    await page.getByRole('link', { name: /Shared title data_layer private/ }).click();
    await expect(page).toHaveURL(A(`/items/${f.items.viewLayer}`));
    await expect(page.getByRole('heading', { name: 'Shared title data_layer private' })).toBeVisible();
  });

  test('a private item that was not shared is a 404', async ({ page }) => {
    const f = fixtures();
    await page.goto(A(`/items/${f.items['form:private']}`));
    await expect(page.getByText('This page could not be found.')).toBeVisible();
  });

  test('a public item opens', async ({ page }) => {
    const f = fixtures();
    await page.goto(A(`/items/${f.items['data_layer:public']}`));
    await expect(page.getByRole('heading', { name: 'Shared title data_layer public' })).toBeVisible();
  });
});

test.describe('a shared map', () => {
  test('opens and draws, with a layer the guest cannot read left out', async ({ page }) => {
    const f = fixtures();
    const errors = await pageErrors(page);
    const featureCalls: Array<{ url: string; status: number }> = [];
    page.on('response', (r) => {
      if (r.url().includes(`/layers/${f.layerId}/`)) featureCalls.push({ url: r.url(), status: r.status() });
    });
    await page.goto(A(`/items/${f.items.mixedMap}?view=configure`));
    await expect(page.getByRole('heading', { name: 'Mixed map' }).first()).toBeVisible();
    await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible();
    // The readable layer is requested and answered; the other is not an error the page shows.
    const readable = (): typeof featureCalls =>
      featureCalls.filter((c) => c.url.includes(f.items.viewLayer!));
    await expect.poll(() => readable().length, { timeout: 15000 }).toBeGreaterThan(0);
    expect(readable().filter((c) => c.status !== 200)).toEqual([]);
    expect(errors).toEqual([]);
    await expect(page.getByText('Application error')).toHaveCount(0);
  });

  test('a map shared together with its layer draws that layer', async ({ page }) => {
    const f = fixtures();
    const tiles: number[] = [];
    page.on('response', (r) => {
      if (r.url().includes(`/items/${f.items.viewLayer}/layers/`) && r.url().includes('/tile/')) tiles.push(r.status());
    });
    await page.goto(A(`/items/${f.items.viewMap}?view=configure`));
    await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible();
    await expect.poll(() => tiles.length, { timeout: 15000 }).toBeGreaterThan(0);
    expect(tiles.every((s) => s === 200)).toBe(true);
  });
});

test.describe('editing', () => {
  test('an edit share lets the guest edit a feature; a view share does not', async ({ page }) => {
    const f = fixtures();
    const edited = await call(page, 'PATCH', `/items/${f.items.editLayer}/layers/${f.layerId}/features/${f.features.edit}`, { properties: { note: 'edited by the guest' } });
    expect(edited.status).toBeLessThan(300);
    const read = await call(page, 'GET', `/items/${f.items.editLayer}/layers/${f.layerId}/geojson`);
    expect(read.text).toContain('edited by the guest');

    const refused = await call(page, 'PATCH', `/items/${f.items.viewLayer}/layers/${f.layerId}/features/${f.features.view}`, { properties: { note: 'should not land' } });
    expect([403, 404]).toContain(refused.status);
  });
});

test.describe('attachments', () => {
  test('a download-tier share lists and downloads', async ({ page }) => {
    const f = fixtures();
    const list = await call(page, 'GET', `/items/${f.items.downloadLayer}/layers/${f.layerId}/features/${f.features.download}/attachments`);
    expect(list.status).toBe(200);
    expect(list.text).toContain('photo.txt');
    const file = await call(page, 'GET', `/items/${f.items.downloadLayer}/layers/${f.layerId}/features/${f.features.download}/attachments/${f.attachmentId}/download`);
    expect(file.status).toBe(200);
    expect(file.text).toBe('hello');
  });

  test('a view-tier share cannot download', async ({ page }) => {
    const f = fixtures();
    const file = await call(page, 'GET', `/items/${f.items.viewLayer}/layers/${f.layerId}/features/${f.features.view}/attachments/${f.viewAttachmentId}/download`);
    expect([403, 404]).toContain(file.status);
  });
});

test.describe('comments', () => {
  test('the guest posts one, and other people are shown by name, never by e-mail', async ({ page }) => {
    const f = fixtures();
    const posted = await call(page, 'POST', `/items/${f.items.viewLayer}/comments`, { body: 'A comment from the guest', parentKind: 'layer', parentId: f.layerId });
    expect(posted.status).toBeLessThan(300);
    const list = await call(page, 'GET', `/items/${f.items.viewLayer}/comments`);
    const text = list.text;
    expect(text).toContain('A comment from the guest');
    // The admin's thread is there, with no e-mail address of anyone else.
    expect(text).toContain('Thread only-org-a-marker');
    expect(text).not.toContain(f.users.A.admin.email);
    expect(text).not.toMatch(/iso-a-[a-z]+@/);
  });
});

test.describe('no leak through the web map document', () => {
  test('web-map.json of a shared map leaves out a layer the guest cannot read', async ({ page }) => {
    const f = fixtures();
    const r = await call(page, 'GET', `/items/${f.items.mixedMap}/web-map.json`);
    expect(r.status).toBe(200);
    expect(r.text).not.toContain(f.items['data_layer:org']);
  });
});

test.describe('what a map asks for', () => {
  test('a guest gets org state and map icons, and does not join presence', async ({ page }) => {
    const f = fixtures();
    const seen: Array<{ url: string; status: number }> = [];
    page.on('response', (r) => seen.push({ url: r.url(), status: r.status() }));
    await page.goto(A(`/items/${f.items.mixedMap}?view=configure`));
    await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible();
    const portal = (): typeof seen => seen.filter((s) => s.url.includes('/api/portal/'));
    for (const name of ['/org-state', '/map-icons']) {
      const hit = (): typeof seen => portal().filter((s) => s.url.includes(name));
      await expect.poll(() => hit().length, { message: name, timeout: 15000 }).toBeGreaterThan(0);
      expect(hit().every((s) => s.status === 200), name).toBe(true);
    }
    // Presence beats about every two seconds when it is on; give it a few.
    await page.waitForTimeout(4000);
    expect(portal().filter((s) => s.url.includes('/presence'))).toEqual([]);
    // Markup opens a live room, so the guest's toolbar does not offer it.
    await expect(page.getByRole('button', { name: 'Markup', exact: true })).toHaveCount(0);
  });
});
