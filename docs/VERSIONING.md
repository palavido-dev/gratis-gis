# Versioning policy

Releases are git tags named `vX.Y.Z`. Every release has a section in
[CHANGELOG.md](../CHANGELOG.md). The installer and the deploy script
pick the newest stable release tag by default; a tag with a suffix
(for example `v1.0.0-rc.1`) is a pre-release and is never picked
automatically. See [UPGRADING.md](./UPGRADING.md) for how to move
between releases.

## Release schedule

From January 2027, a minor release (`vX.Y.0`) ships once a month, on
the second Tuesday at 9:00 AM Pacific. The first one is 2027-01-12.

- **Freeze.** One week before the release, main takes fixes only. New
  features merge after the release goes out. The freeze week is for
  checking upgrades from the previous release and finishing the
  changelog.
- **Patch releases** (`vX.Y.Z`) ship between monthly releases only for
  a security fix, a fix for data loss, or a fix for a bug that stops
  people using a feature. Everything else waits for the next monthly
  release.
- **Only the latest release gets fixes.** There are no backports to
  older minors; upgrade forward with [UPGRADING.md](./UPGRADING.md).
- **Breaking changes** are listed first in the release notes, each with
  a `Breaking:` line saying what to do.
- **The public demo** at demo.gratisgis.org follows main, so a fix can
  be tried there before it is released.

A month with nothing worth releasing is skipped, and the notes on the
next release say so. If a release date moves, the new date is posted
in GitHub Discussions before the freeze starts.

## The version main shows

Every release, patches included, also updates the version that main
shows to the public. In the same notes change that brings the release's
section of [CHANGELOG.md](../CHANGELOG.md) to main, set the new version
in the root `package.json`, `apps/portal-mcp/package.json`, the
**Status** line of `README.md`, the "GratisGIS is at" line of
`CONTRIBUTING.md`, and the `version` and `date-released` of
`CITATION.cff`. `pnpm check:doc-versions` fails when they disagree.

## From v1.0.0 onward

Semantic versioning applies to the public surface below: breaking
changes only in major releases, additions in minors, fixes in patches.
Every breaking change is called out in the release's changelog section
with a line starting `Breaking:`.

One exception: a security fix may change behavior on the public
surface in a minor release when waiting for a major would leave
deployments exposed. Each such change is still called out with
`Breaking:`, says what to do, and is limited to closing the hole. The
first use was v1.3.0.

A patch bump contains fixes, plus additions that are off by default and
change nothing for a deployment that ignores them. It is always a safe
upgrade: no configuration change, no behavior change you did not ask
for.

The same exception applies to a patch: a security fix may change behavior
in a patch release when waiting for the next minor would leave deployments
exposed. Each such change is called out in the changelog with `Breaking:`,
says what to do, and is limited to closing the hole.

## Before v1.0.0 (historical)

Versions were `0.MINOR.PATCH`, starting at v0.9.0. Through the 0.9.x
line, a minor bump could include breaking changes to the public
surface, each called out with `Breaking:` in the changelog. That
exception ended at v1.0.0.

## The public surface (what the version number promises)

- The HTTP API served under `/api` on the portal hostname: the item,
  layer, feature, form, and export endpoints that external clients
  (scripts, QGIS, notebooks) call with a bearer token.
- The OGC API endpoints under `/api/public/ogc` (Features, Tiles,
  Styles, Records) and the other `/api/public` read surfaces. Where
  these track OGC specifications, the specification wins; conformance
  fixes are not treated as breaking.
- The MCP server's tool surface (`apps/portal-mcp`): tool names,
  inputs, and result shapes. There is no webhook surface today; if one
  ships, it joins this list.
- The deployment interface: `infra/install.sh` and `infra/deploy.sh`
  as entry points and their documented environment variables
  (`GG_REF`, `GRATIS_DIR`, `GRATIS_REPO`, `GRATISGIS_LOCK_FILE`), the
  variables in `infra/.env.prod.example`, and the compose service and
  volume names in `infra/docker-compose.prod.yml` that hold data
  (PostgreSQL, MinIO).
- The environment variables documented in `.env.example`. Renaming or
  repurposing one is a breaking change; adding one with a sensible
  default is not.

## Internal (may change in any release, no callout owed)

- The TypeScript packages under `packages/` and all code-level APIs.
  They are workspace-internal and are not published to npm.
- The database schema: Prisma models, engine tables, and indexes.
  Migrations move the schema forward on deploy; the supported
  contract is backups plus migrations rather than direct SQL access
  to a specific schema shape.
- Admin endpoints (`/api/admin/...`) and the portal-web BFF routes
  (`/api/portal/*`, `/api/auth/*`, `/api/geocode`). These are consumed
  by the bundled web UI and are versioned with it.
- The demo and maintenance tooling in `infra/` (golden snapshot,
  restore, seed scripts).
- The native mobile apps (iPhone on the App Store, Android in beta).
  They are versioned on their own schedule and are not covered by the
  server version promise. The native apps are the main field clients; the
  browser field app is the fallback, and it is versioned with the portal.
  Native apps are tracked in [mobile-field-app.md](./mobile-field-app.md).
- Anything undocumented. If a behavior matters to you and is not
  listed above, open an issue asking for it to be covered; that is
  cheaper for everyone than depending on it silently.
