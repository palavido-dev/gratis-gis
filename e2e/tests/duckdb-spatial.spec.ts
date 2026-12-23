// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Analyze panel's spatial extension must load under the page policy
 * of a production build (pages carry no 'unsafe-eval'; only the DuckDB
 * worker script does). Failure is silent for users, who only see the
 * spatial choices missing, so CI checks it. Needs a production
 * `next start` with GRATIS_DUCKDB_CHECK=1 and the extension mirrored
 * under public/duckdb-ext (the Dockerfile's download step), so it skips
 * unless E2E_DUCKDB_CHECK=1.
 */
import { test, expect } from '@playwright/test';

test.skip(process.env.E2E_DUCKDB_CHECK !== '1', 'set E2E_DUCKDB_CHECK=1 (see ci.yml)');

test('DuckDB loads its spatial extension and runs a spatial query', async ({ page }) => {
  const warnings: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'warning' || m.type() === 'error') warnings.push(m.text());
  });
  await page.goto('/dev/duckdb-check');
  await expect(page.getByTestId('result')).not.toHaveText('running', { timeout: 90_000 });
  await expect(page.getByTestId('result'), warnings.join('\n')).toHaveText(
    'spatial=yes area=12 violations=0',
  );
});
