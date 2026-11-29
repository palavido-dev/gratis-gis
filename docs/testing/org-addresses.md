# Organization addresses, for developers

With `GRATIS_TENANCY=multi` and `CLOUD_BASE_DOMAIN` set, each
organization has its own address, `<slug>.<base>`. The address names
the org. This page is for contributors working on that code. With
either variable unset nothing here applies.

## The rules

- The address a request was sent to arrives in `X-Forwarded-Host`. Only
  the proxy sets it, and the proxy replaces any copy a client sent. The
  API and the web app read no other header. Never make the API
  reachable except through the proxy or the web app.
- A name that is not `<slug>.<base>` with a known, serving org answers
  404: unknown names, reserved names (`app`, `auth`, `www`, and so on),
  the bare base domain, an org still being set up or being deleted.
  Read-only and suspended orgs answer, and the lifecycle rules decide
  what each may do: a suspended org's admins can sign in and export,
  nobody else gets in, and its public pages read as not found.
- A signed-in person, a personal API key, an ArcGIS token or a print
  render credential must belong to the org of the address. Otherwise
  the answer is 401 with `code: org_mismatch`. It is never treated as
  signed out.
- A signed-out request is about the org of the address. `?org=` may
  only repeat it; another slug answers 404.
- Cookies are host-only (no `Domain`). A session at one address is not
  sent to another.
- Links an org's pages, mail and API documents contain use that org's
  address: `orgBaseUrl(slug)` in `apps/portal-api/src/common/tenant-host.ts`
  (and `currentBaseUrl()` while serving a request). Do not read
  `PORTAL_BASE_URL` for a link in code that can run for many orgs.

Code: `common/tenant-host.ts` (rules and helpers),
`common/host-context.middleware.ts` (names the org, 404 for the rest),
the guard check in `auth/jwt-auth.guard.ts`, and in the web app
`lib/tenant-host.ts`, `lib/auth.ts` (`authOptionsForHost`) and
`middleware.ts`.

## Two addresses on one machine

Browsers resolve `*.localhost` to the local machine, so no hosts file
is needed.

1. Set in the environment of both the API and the web app:
   `GRATIS_TENANCY=multi`, `CLOUD_BASE_DOMAIN=lvh.me:8080` (or
   `localhost:8080`; any name that resolves to 127.0.0.1) and
   `OPERATOR_TENANT_SCHEME=http`.
2. Put a proxy in front that listens on that port and sends everything
   to the web app (and `/api/*` other than the web app's own routes to
   the API) with `X-Forwarded-Host` set to the request's host. The
   `infra/Caddyfile.tenants` file does this for production; for local
   work a short Caddyfile with `http://*.lvh.me:8080` and
   `header_up X-Forwarded-Host {http.request.host}` is enough.
3. Create two orgs with the operator interface, then open
   `http://one.lvh.me:8080` and `http://two.lvh.me:8080` in separate
   windows.
4. Keycloak must list both addresses as redirect addresses of the web
   client. The operator interface does this when it provisions an org.

## Tests

`isolation.hosts.pg.spec.ts` runs the whole isolation suite with each
request sent to the address of its caller's org, then checks the rules
above: a credential of org B replayed at org A's address is refused on
every route, and unknown, reserved, unfinished, deleted, read-only and suspended addresses
answer as described. Unit specs: `common/tenant-host.spec.ts`,
`common/host-context.middleware.spec.ts`, `common/cors.spec.ts`, and in
the web app `lib/tenant-host.spec.ts` and `lib/auth-host.spec.ts`.
