// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Playwright config for the portal smoke suite.
 *
 * One suite, two targets, chosen by E2E_BASE_URL:
 *
 *   (unset)                     -> http://localhost:3000, the dev
 *                                  stack (`pnpm dev` + `pnpm infra:up`)
 *   https://demo.gratisgis.org  -> the deployed demo, which is what
 *                                  the scheduled prod-smoke workflow
 *                                  points at
 *
 * Every spec in smoke/ must hold against BOTH targets, which means
 * anonymous surfaces only and no assumptions about content beyond
 * what the golden demo guarantees. Signed-in flows live in
 * signed-in.spec.ts and skip themselves unless E2E_SIGNIN=1, because
 * they mutate state and the demo resets nightly; run those locally
 * or point them at a scratch deployment.
 *
 * This is phase 1 of the front-end testing plan (Playwright happy
 * paths first, component tests only for genuinely stateful widgets
 * later; visual regression not enabled yet).
 */
import { join } from 'node:path';

import { defineConfig, devices } from '@playwright/test';

const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:3000';

// The hosts project: the portal in the shape an install routing by
// address has, with signed-in journeys. Opt in with E2E_HOSTS=1; it
// starts its own servers (hosts/README.md). Off, nothing here runs.
const HOSTS = process.env.E2E_HOSTS === '1';
const HOSTS_PORT = Number(process.env.E2E_HOSTS_PORT ?? 3100);
process.env.E2E_HOSTS_FIXTURES ??= join(__dirname, 'hosts', '.run', 'fixtures.json');

export default defineConfig({
  testDir: './tests',
  // Smoke tests are read-only and independent; parallel is safe.
  fullyParallel: true,
  // A prod smoke that fails deserves one honest retry before it
  // pages anyone: the demo box is small and a nightly-reset window
  // or a cold Next route can produce a one-off slow response.
  retries: process.env.CI ? 1 : 0,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [['github'], ['list']] : [['list']],
  timeout: 30_000,
  use: {
    baseURL: BASE_URL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
    // The DuckDB page policy check also runs in Firefox and WebKit, since
    // each engine applies a worker's own policy in its own way. Only that
    // one spec, and only when the check is switched on (ci.yml).
    ...(process.env.E2E_DUCKDB_CHECK === '1'
      ? [
          {
            name: 'firefox',
            testMatch: 'duckdb-spatial.spec.ts',
            use: { ...devices['Desktop Firefox'] },
          },
          {
            name: 'webkit',
            testMatch: 'duckdb-spatial.spec.ts',
            use: { ...devices['Desktop Safari'] },
          },
        ]
      : []),
    // The popup text editor and the field chip input take typed text through the browser's own editing code, which
    // differs in Safari. Their typing checks also run in WebKit, desktop and iPhone size, when switched on (ci.yml).
    ...(process.env.E2E_EDITORS_WEBKIT === '1'
      ? [
          {
            name: 'webkit-editors',
            testMatch: 'editors-typing.spec.ts',
            use: { ...devices['Desktop Safari'] },
          },
          {
            name: 'webkit-iphone-editors',
            testMatch: 'editors-typing.spec.ts',
            use: { ...devices['iPhone 13'] },
          },
        ]
      : []),
    ...(HOSTS
      ? [
          {
            name: 'hosts',
            testDir: './hosts',
            testMatch: '**/*.spec.ts',
            // One shared database, and the journeys change it.
            fullyParallel: false,
            workers: 1,
            use: {
              ...devices['Desktop Chrome'],
              launchOptions: {
                ...(process.env.E2E_CHROMIUM ? { executablePath: process.env.E2E_CHROMIUM } : {}),
                // Every organization address reaches this machine; no DNS.
                // An org's own address (maps-<slug>.example.org) is mapped to
                // this machine's server port; the browser still sends that name.
                args: [
                  `--host-resolver-rules=MAP *.cloud.test 127.0.0.1, MAP *.example.org 127.0.0.1:${HOSTS_PORT}`,
                ],
              },
            },
          },
        ]
      : []),
  ],
  ...(HOSTS
    ? {
        webServer: {
          command: 'pnpm -C ../apps/portal-api exec jest --runInBand hosts-serve',
          url: `http://127.0.0.1:${HOSTS_PORT}/__e2e/ready`,
          timeout: 240_000,
          reuseExistingServer: !process.env.CI,
          gracefulShutdown: { signal: 'SIGTERM' as const, timeout: 30_000 },
          env: {
            E2E_HOSTS_SERVE: '1',
            E2E_HOSTS_PORT: String(HOSTS_PORT),
            E2E_HOSTS_FIXTURES: process.env.E2E_HOSTS_FIXTURES,
            TEST_DATABASE_URL:
              process.env.TEST_DATABASE_URL ??
              'postgresql://gratisgis:devpassword@localhost:5432/gg_engine_ci',
            NODE_OPTIONS: '--experimental-vm-modules',
          },
        },
      }
    : {}),
});
