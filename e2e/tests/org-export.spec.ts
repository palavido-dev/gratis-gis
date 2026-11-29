// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Export page in Admin and "Download my items": start, progress,
 * download link and delete, and the suspended notice linking to it.
 * The org-exports API is answered by the test (page.route) so the
 * flow is deterministic and needs no worker or object storage. Needs
 * a signed-in admin, so it skips itself unless E2E_SIGNIN=1.
 *
 *   E2E_SIGNIN=1 E2E_USER=tester-admin E2E_PASSWORD=... pnpm -C e2e e2e -- org-export
 */
import { test, expect, type Page } from '@playwright/test';

const RUN = process.env.E2E_SIGNIN === '1';
const USER = process.env.E2E_USER ?? 'tester-admin';
const PASSWORD = process.env.E2E_PASSWORD ?? 'Admin123!';

test.skip(!RUN, 'set E2E_SIGNIN=1 to run the signed-in flow');

async function signIn(page: Page, target: string) {
  await page.goto(target);
  await page.waitForSelector('#username', { timeout: 20_000 });
  await page.fill('#username', USER);
  await page.fill('#password', PASSWORD);
  await page.click('input[type="submit"], button[type="submit"]');
  await page.waitForURL((url) => url.pathname === target, { timeout: 20_000 });
}

interface Row {
  id: string;
  scope: 'org' | 'user';
  formats: string[];
  status: 'queued' | 'building' | 'ready' | 'failed' | 'expired';
  progress: { done: number; total: number; note: string | null };
  sizeBytes: number | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  expiresAt: string | null;
}

/** A tiny in-memory stand-in for the org-exports API. */
async function mockExportApi(page: Page) {
  const rows: Row[] = [];
  let polls = 0;
  await page.route('**/api/portal/org-exports**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^.*\/org-exports/, '');
    const json = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (req.method() === 'POST' && path === '') {
      const body = req.postDataJSON() as { scope: 'org' | 'user'; formats: string[] };
      const row: Row = {
        id: `exp-${rows.length + 1}`,
        scope: body.scope,
        formats: body.formats,
        status: 'queued',
        progress: { done: 0, total: 0, note: null },
        sizeBytes: null,
        error: null,
        createdAt: new Date().toISOString(),
        finishedAt: null,
        expiresAt: null,
      };
      rows.unshift(row);
      return json(202, { export: row, alreadyQueued: false });
    }
    if (req.method() === 'GET' && path === '') {
      // Each poll moves the newest export along: building, then ready.
      polls += 1;
      const r = rows[0];
      if (r && r.status === 'queued' && polls > 1) {
        r.status = 'building';
        r.progress = { done: 1, total: 2, note: null };
      } else if (r && r.status === 'building' && polls > 2) {
        r.status = 'ready';
        r.sizeBytes = 2048;
        r.expiresAt = new Date(Date.now() + 7 * 864e5).toISOString();
      }
      return json(200, { exports: rows });
    }
    if (req.method() === 'POST' && path.endsWith('/download-link')) {
      return json(200, { url: '/api/portal/org-exports/fake.zip', expiresInSeconds: 900 });
    }
    if (req.method() === 'DELETE') {
      const id = path.slice(1);
      const i = rows.findIndex((r) => r.id === id);
      if (i >= 0) rows.splice(i, 1);
      return route.fulfill({ status: 204 });
    }
    return route.continue();
  });
  await page.route('**/api/portal/org-exports/fake.zip', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/zip',
      headers: { 'content-disposition': 'attachment; filename="export.zip"' },
      body: 'PK',
    }),
  );
  return rows;
}

test('admin starts an export, sees progress, downloads and deletes it', async ({ page }) => {
  await mockExportApi(page);
  await signIn(page, '/admin/export');

  await expect(page.getByTestId('export-start')).toBeVisible();
  await expect(page.getByText(/no exports yet/i)).toBeVisible();

  await page.getByTestId('export-format-shapefile').check();
  await page.getByTestId('export-start').click();

  const row = page.getByTestId('export-row').first();
  await expect(row).toBeVisible();
  // It moves through building to ready while the page polls.
  await expect(row).toHaveAttribute('data-status', 'building', { timeout: 15_000 });
  await expect(page.getByRole('progressbar')).toBeVisible();
  await expect(row).toHaveAttribute('data-status', 'ready', { timeout: 20_000 });

  // Download mints a link, then the browser fetches it.
  const linkRequest = page.waitForRequest(
    (r) => r.method() === 'POST' && r.url().endsWith('/download-link'),
  );
  const download = page.waitForEvent('download');
  await page.getByTestId('export-download').click();
  await linkRequest;
  expect((await download).suggestedFilename()).toBe('export.zip');

  // Delete asks first.
  await page.getByTestId('export-delete').click();
  await page.getByRole('button', { name: /^delete$/i }).last().click();
  await expect(page.getByTestId('export-row')).toHaveCount(0);
});

test('the organization archive is chosen on its own', async ({ page }) => {
  const rows = await mockExportApi(page);
  await signIn(page, '/admin/export');
  await page.getByLabel(/full organization archive/i).check();
  await expect(page.getByTestId('export-format-geojson')).toHaveCount(0);
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-row')).toHaveCount(1);
  expect(rows[0]?.formats).toEqual(['archive']);
});

/**
 * Needs a hosted (multi mode) stack and the operator interface, which
 * answers only from the internal network:
 *   E2E_OPERATOR_URL=http://localhost:4000/operator/v1 E2E_OPERATOR_TOKEN=<token whose
 *   sha256 is in OPERATOR_API_TOKEN_SHA256>
 * The org is really suspended on the server, then put back.
 */
const OP_URL = process.env.E2E_OPERATOR_URL;
const OP_TOKEN = process.env.E2E_OPERATOR_TOKEN;

test('a really suspended organization still reaches the Export page', async ({ page, request }) => {
  test.skip(!OP_URL || !OP_TOKEN, 'set E2E_OPERATOR_URL and E2E_OPERATOR_TOKEN (multi mode stack)');
  await mockExportApi(page);
  await signIn(page, '/items');
  const me = await page.request.get('/api/portal/users/me');
  const orgId = ((await me.json()) as { orgId: string }).orgId;

  const move = (state: 'suspended' | 'active') =>
    request.patch(`${OP_URL}/orgs/${orgId}`, {
      headers: { authorization: `Bearer ${OP_TOKEN}` },
      data: { state, stateReason: 'e2e export page check' },
    });
  expect((await move('suspended')).ok()).toBe(true);
  try {
    await page.goto('/items');
    // The full-page notice offers the way to the export page, and the
    // page loads (its role check no longer depends on a blocked route).
    await expect(page.getByRole('alert')).toBeVisible();
    await page.getByRole('link', { name: /export data/i }).click();
    await page.waitForURL(/\/admin\/export/);
    await expect(page.getByTestId('export-start')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
  } finally {
    expect((await move('active')).ok()).toBe(true);
  }
});
