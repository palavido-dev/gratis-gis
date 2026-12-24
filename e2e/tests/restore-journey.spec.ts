// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Restore to a time screens, end to end in a browser. They render on
 * /dev/restore-fixture, which exists only when portal-web runs with
 * GRATIS_UX_FIXTURE=1; the API is answered here, so the journey checks what
 * the screens ask for and what they say back, not the server's own rules
 * (the API's tests cover those).
 */
import { test, expect } from '@playwright/test';

const fixtureAvailable = !process.env.E2E_BASE_URL || process.env.E2E_UX_FIXTURE === '1';

const SAM = { id: 'e1', name: 'Sam R.' };
const JO = { id: 'e2', name: 'Jo T.' };
const ids = Array.from({ length: 6 }, (_, i) => `1000000${i}-0000-4000-8000-000000000000`);
const rows = ids.map((id, i) => ({
  id,
  name: i === 0 ? 'Pump 3' : null,
  kind: i === 0 ? 'deleted' : 'changed',
  changedFields: i === 0 ? [] : ['condition'],
  geometryChanged: false,
  firstEditAt: '2026-12-16T18:40:00Z',
  lastEditAt: '2026-12-16T18:44:00Z',
  editCount: 1,
  editors: [i < 4 ? SAM : JO],
  alsoEditedBy: [],
  editedAfter: i === 1,
  editedAfterBy: i === 1 ? { id: 'e3', name: 'Ana K.' } : null,
  editedAfterVia: i === 1 ? 'person' : null,
  // Two places about 60 km apart.
  location: { type: 'Point', coordinates: i < 4 ? [-117.16, 32.72] : [-116.6, 33.0] },
  previousLocation: null,
}));
const summary = {
  total: rows.length,
  byKind: { deleted: 1, added: 0, changed: 5, moved: 0, unknown_before: 0 },
  withoutLocation: 0,
  editedAfter: 1,
  byEditor: [
    { editor: SAM, records: 4 },
    { editor: JO, records: 2 },
  ],
};

test('restore: pick a period, find, choose, review, restore, undo', async ({ page }) => {
  test.skip(!fixtureAvailable, 'needs a local portal-web with GRATIS_UX_FIXTURE=1');
  const calls: string[] = [];
  let applied: Record<string, unknown> | null = null;
  let run: Record<string, unknown> | null = null;
  await page.route('**/api/portal/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace(
      /^.*\/api\/portal\/items\/[^/]+\/layers\/[^/]+/,
      '',
    );
    calls.push(`${req.method()} ${path}`);
    const json = (o: unknown) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    const body = req.postData() ? JSON.parse(req.postData()!) : {};
    if (path === '/filtered-extent') return json({ bbox: [-117.4, 32.55, -116.4, 33.15] });
    if (path === '/restore/sessions') {
      return json({
        sessions: [
          {
            editor: SAM,
            from: '2026-12-16T18:40:00Z',
            to: '2026-12-16T18:44:00Z',
            records: 4,
            versions: 4,
          },
        ],
      });
    }
    if (path === '/restore/searches')
      return json({ id: 's1', candidates: rows.length, expiresAt: '' });
    // A drawn area keeps only the first two records, as the server would.
    if (path.endsWith('/summary'))
      return json(body.area ? { ...summary, total: 2, byKind: { ...summary.byKind } } : summary);
    if (path.endsWith('/changes'))
      return json({ items: body.area ? rows.slice(0, 2) : rows, nextAfter: null });
    if (path.includes('/tiles/')) return route.fulfill({ status: 204 });
    if (path.endsWith('/apply')) {
      applied = body;
      run = {
        id: 'r1',
        status: 'applied',
        counts: {
          selected: (body.entities as string[]).length,
          restored: (body.entities as string[]).length,
          partly: 0,
          skipped: 0,
        },
        undoCounts: null,
      };
      return json({ run });
    }
    if (path === '/restore/runs') return json({ items: [] });
    if (path.includes('/records/')) {
      return json({
        id: ids[0],
        name: 'Pump 3',
        kind: 'deleted',
        before: { at: '2026-12-16T18:00:00Z', by: JO, deleted: false },
        mistaken: { at: '2026-12-16T18:41:00Z', by: SAM, deleted: true },
        now: { at: '2026-12-16T18:41:00Z', by: SAM, deleted: true },
        fields: [
          {
            name: 'condition',
            before: 'good',
            mistaken: null,
            now: null,
            changedInPeriod: true,
            changedSince: false,
          },
        ],
        geometry: {
          before: { type: 'Point', coordinates: [-117.16, 32.72] },
          mistaken: { type: 'Point', coordinates: [-117.16, 32.7227] },
          now: { type: 'Point', coordinates: [-117.16, 32.7227] },
          changedInPeriod: true,
          changedSince: false,
        },
      });
    }
    if (path.includes('/rows')) return json({ items: [], nextAfter: null });
    if (path === '/restore/runs/r1') return json({ run });
    if (path.endsWith('/undo')) {
      run = { ...run, status: 'undone', undoCounts: { undone: 5, skipped: 0 } };
      return json({ run });
    }
    return route.fulfill({ status: 500, body: `unexpected ${req.method()} ${path}` });
  });

  await page.goto('/dev/restore-fixture');
  await page.getByRole('button', { name: 'Show busy times' }).click();
  await page.getByRole('button', { name: /Sam R\./ }).click();
  await expect(page.getByText('Only edits by')).toBeVisible();
  await page.getByRole('button', { name: 'Find the changed records' }).click();

  // Records show their name when the layer has one, and the short id otherwise.
  await expect(page.getByText('Pump 3').first()).toBeVisible();

  // Compare one record, side by side.
  await page.getByRole('button', { name: 'Compare Pump 3' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByRole('dialog').getByText('good')).toBeVisible();
  await expect(page.getByText('Before the period')).toBeVisible();
  await expect(page.getByTestId('moved-by')).toContainText(/Moved about \d+ (m|ft) north/);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();

  // Draw an area: three corners on the map, then finish. The list and the tiles take it.
  const searchBodies: Array<Record<string, unknown>> = [];
  page.on('request', (r) => {
    if (r.url().includes('/searches/s1/') && r.method() === 'POST' && r.postData()) {
      searchBodies.push(JSON.parse(r.postData()!));
    }
  });
  await page.getByRole('button', { name: 'Draw an area' }).click();
  await expect(page.getByRole('button', { name: 'Finish the area' })).toBeDisabled();
  const map = page.getByRole('img', { name: 'Map of the records in this search' });
  const box = (await map.boundingBox())!;
  for (const [fx, fy] of [
    [0.3, 0.3],
    [0.7, 0.3],
    [0.5, 0.7],
  ] as const) {
    await page.mouse.click(box.x + box.width * fx, box.y + box.height * fy);
  }
  await page.getByRole('button', { name: 'Finish the area' }).click();
  await expect(page.getByText('Area: drawn shape')).toBeVisible();
  await expect.poll(() => searchBodies.some((b) => b.area !== undefined)).toBe(true);
  // The drawn area narrows the count, the list and what "choose all" would take.
  await expect(page.getByText(/Showing 2 of/)).toBeVisible();
  await expect(page.getByRole('button', { name: /Choose the 2 shown/ })).toBeVisible();
  await page.getByRole('button', { name: 'Clear area' }).click();
  await expect(page.getByText(/Showing 6 of/)).toBeVisible();

  // Nothing is chosen until the person chooses.
  await expect(page.getByText('None are chosen yet')).toBeVisible();
  await expect(page.getByRole('button', { name: /Continue \(0 chosen\)/ })).toBeDisabled();
  await expect(page.getByText('Ana K. edited it after')).toBeVisible();
  await page.getByRole('button', { name: /Choose the 6 shown/ }).click();
  await page.getByRole('button', { name: /Continue \(6 chosen\)/ }).click();

  await page.getByRole('button', { name: 'Review', exact: true }).click();
  await expect(page.getByText('It includes work by 2 people')).toBeVisible();
  await expect(page.getByText(/spread over about \d+ (km|mi)/)).toBeVisible();
  // The one edited again after the period is left alone, so only 5 are restored.
  await expect(
    page.getByText(/6 chosen|5 records will be restored, 1 left alone/).first(),
  ).toBeVisible();
  await expect(page.getByText(/1 record was edited again after the period/)).toBeVisible();
  await page.getByRole('button', { name: /^Restore up to 5 records/ }).click();

  await expect(page.getByText('The restore is done')).toBeVisible();
  expect(applied).toMatchObject({ mode: 'fields', removeAdded: false, includeEditedAfter: false });
  expect((applied as unknown as { entities: string[] }).entities).toHaveLength(5);
  await expect(page.getByText(/^5 restored$/)).toBeVisible();

  await page.getByRole('button', { name: 'Undo this restore' }).click();
  await page.getByRole('button', { name: 'Yes, undo it' }).click();
  await expect(page.getByText('The restore was undone')).toBeVisible();
  expect(calls).toContain('POST /restore/searches/s1/apply');
});

test('restore: a lost answer is looked up, and a reload opens the restore again', async ({
  page,
}) => {
  test.skip(!fixtureAvailable, 'needs a local portal-web with GRATIS_UX_FIXTURE=1');
  const run = {
    id: 'a1b2c3d4-0000-4000-8000-000000000001',
    status: 'applied',
    from: '',
    to: '',
    mode: 'fields',
    removeAdded: false,
    includeEditedAfter: false,
    counts: { selected: 5, restored: 5, partly: 0, skipped: 0 },
    undoCounts: null,
    createdAt: '2026-12-24T08:00:00Z',
    finishedAt: '2026-12-24T08:00:01Z',
    undoneAt: null,
  };
  let applyCalls = 0;
  await page.route('**/api/portal/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace(
      /^.*\/api\/portal\/items\/[^/]+\/layers\/[^/]+/,
      '',
    );
    const json = (o: unknown) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (path === '/filtered-extent') return json({ bbox: [-117.4, 32.55, -116.4, 33.15] });
    if (path === '/restore/sessions') return json({ sessions: [] });
    if (path === '/restore/searches')
      return json({ id: 's1', candidates: rows.length, expiresAt: '' });
    if (path.endsWith('/summary')) return json(summary);
    if (path.endsWith('/changes')) return json({ items: rows, nextAfter: null });
    if (path.includes('/tiles/')) return route.fulfill({ status: 204 });
    if (path.endsWith('/apply')) {
      applyCalls += 1;
      // The restore ran, but the answer never arrived.
      return route.abort('connectionreset');
    }
    if (path === '/restore/runs') return json({ items: [{ ...run, by: SAM, mine: true }] });
    if (path.includes('/rows')) return json({ items: [], nextAfter: null });
    if (path === `/restore/runs/${run.id}`) return json({ run });
    return route.fulfill({ status: 500, body: `unexpected ${req.method()} ${path}` });
  });

  await page.goto('/dev/restore-fixture');
  await page.getByRole('button', { name: 'Find the changed records' }).click();
  await page.getByRole('button', { name: /Choose the 6 shown/ }).click();
  await page.getByRole('button', { name: /Continue \(6 chosen\)/ }).click();
  await page.getByRole('button', { name: 'Review', exact: true }).click();
  await page.getByRole('button', { name: /^Restore up to 5 records/ }).click();

  // The page asked the server and found the restore that ran.
  await expect(page.getByText('The restore is done')).toBeVisible();
  expect(applyCalls).toBe(1);
  expect(page.url()).toContain(`run=${run.id}`);

  // A reload opens the same restore, with Undo within reach.
  await page.reload();
  await expect(page.getByText('The restore is done')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Undo this restore' })).toBeVisible();
});

test('restore: a background restore shows its progress, can be stopped, and finishes by itself', async ({
  page,
}) => {
  test.skip(!fixtureAvailable, 'needs a local portal-web with GRATIS_UX_FIXTURE=1');
  const id = 'a1b2c3d4-0000-4000-8000-000000000002';
  const base = {
    id,
    from: '',
    to: '',
    mode: 'fields',
    removeAdded: false,
    includeEditedAfter: false,
    undoCounts: null,
    createdAt: '2026-12-24T08:00:00Z',
    finishedAt: null,
    undoneAt: null,
    background: true,
    note: null,
    undoProgress: null,
  };
  let finished = false;
  await page.route('**/api/portal/**', async (route) => {
    const path = new URL(route.request().url()).pathname.replace(
      /^.*\/api\/portal\/items\/[^/]+\/layers\/[^/]+/,
      '',
    );
    const json = (o: unknown) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (path === '/filtered-extent') return json({ bbox: [-117.4, 32.55, -116.4, 33.15] });
    if (path.includes('/tiles/')) return route.fulfill({ status: 204 });
    if (path.includes('/rows')) return json({ items: [], nextAfter: null });
    if (path === `/restore/runs/${id}`) {
      // It runs until the test lets it finish.
      return json({
        run: !finished
          ? {
              ...base,
              status: 'applying',
              counts: { selected: 600, restored: 250, partly: 0, skipped: 10 },
            }
          : {
              ...base,
              status: 'applied',
              finishedAt: '2026-12-24T08:01:00Z',
              counts: { selected: 600, restored: 590, partly: 0, skipped: 10 },
            },
      });
    }
    return route.fulfill({ status: 500, body: `unexpected ${path}` });
  });

  await page.goto(`/dev/restore-fixture?run=${id}`);
  await expect(page.getByText('The restore is running')).toBeVisible();
  await expect(page.getByText('260 of 600 records done')).toBeVisible();
  await expect(page.getByRole('progressbar')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop it' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Undo this restore' })).toHaveCount(0);

  // It looks again by itself and finds the restore done, with Undo available.
  finished = true;
  await expect(page.getByText('The restore is done')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('590')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Undo this restore' })).toBeVisible();
});
