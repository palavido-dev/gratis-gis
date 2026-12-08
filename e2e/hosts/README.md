# Hosted-mode journeys

Signed-in browser journeys against the portal in the shape of an install
that routes by address: the real API on a real Postgres (the isolation
harness, two seeded organizations and a guest), the built web app, and
every organization at its own address.

Run: build the web app once (`pnpm --filter @gratis-gis/portal-web build`,
after building its workspace packages and portal-api's), start Postgres
with the `TEST_DATABASE_URL` database, then `pnpm -C e2e e2e:hosts`.

How it works:

- Playwright's `webServer` runs `apps/portal-api/src/testing/isolation/hosts-serve.pg.spec.ts`
  with `E2E_HOSTS_SERVE=1`. It boots the API, seeds the fixtures, starts
  `next start`, and puts a small proxy in front that sets
  `X-Forwarded-Host` the way the real proxy does. It writes the fixtures
  (ids, test tokens) to `hosts/.run/fixtures.json`.
- Chromium maps `*.cloud.test` to 127.0.0.1 (`--host-resolver-rules`), so no
  DNS change is needed.
- There is no Keycloak. `signIn` in `support.ts` writes the NextAuth session
  cookie directly, holding an access token the test API trusts.
- Set `E2E_CHROMIUM` to use a browser binary other than Playwright's own.
