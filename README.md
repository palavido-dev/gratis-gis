# GratisGIS

[![CI](https://github.com/palavido-dev/gratis-gis/actions/workflows/ci.yml/badge.svg)](https://github.com/palavido-dev/gratis-gis/actions/workflows/ci.yml)
[![License: AGPL v3](https://img.shields.io/badge/license-AGPL%20v3-blue.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.x-blue)](https://www.typescriptlang.org/)
[![PostgreSQL + PostGIS](https://img.shields.io/badge/PostgreSQL%20%2B%20PostGIS-17%20%2F%203.5-336791?logo=postgresql&logoColor=white)](https://postgis.net/)

A self-hosted GIS portal, native iPhone and Android field apps, and QGIS plugin. Built for teams
that want their data on their own hardware and want out of ArcGIS Online
seat licenses. It is not a full ArcGIS Online replacement. Forms, field
collection and the portal are ready for real work, with no seat fees. The
app builder is smaller than Experience Builder, and nothing moves over as
is: web maps, layers and Field Maps setups import, XLSForm surveys bring
their questions but not their logic, and apps are rebuilt. Sign-in works
with Microsoft Entra, Google and other OpenID Connect providers. Roles can
come from provider groups, when the provider sends them and an admin turns
it on (Google sends none). Entra groups can be picked by name. People
disabled at Microsoft are cut off at the next provider check, which is off
by default. SAML is not supported, and accounts are not synced from the
provider; admins can invite people ahead of time.

**Status:** [v2.7.5](./CHANGELOG.md) (see the
[latest release](https://github.com/palavido-dev/gratis-gis/releases/latest)).
The public surface follows [semantic versioning](./docs/VERSIONING.md).
Releases are moving to a monthly schedule on the second Tuesday of each
month, starting in January 2027. For what ships today, see
[docs/walkthrough.md](./docs/walkthrough.md) and the
[changelog](./CHANGELOG.md). The field apps are native: GratisGIS Field for iPhone and iPad is on the
[App Store](https://apps.apple.com/app/id6843453653), and the Android
app is in beta (not on Google Play yet; install the APK from the
[releases page](https://github.com/palavido-dev/gratis-gis/releases)).
A browser version of the field app works on any device as a fallback.

**Try it:** [demo.gratisgis.org](https://demo.gratisgis.org) is a public demo
(test credentials and a daily reset on the landing page). Same sample
workspace as in-app "Load sample data." Bugs and chat:
[Issues](https://github.com/palavido-dev/gratis-gis/issues) ·
[Discussions](https://github.com/palavido-dev/gratis-gis/discussions).

**Contribute:** Issues and PRs welcome. See
[CONTRIBUTING.md](./CONTRIBUTING.md) for branch naming, Conventional
Commits, and how pull requests are handled.
Students and new contributors, including GIS students who do not code,
should start with [docs/STUDENTS.md](./docs/STUDENTS.md).

## Stack

| Layer | Project |
| --- | --- |
| Language | [TypeScript](https://www.typescriptlang.org/) |
| API | [Node.js](https://nodejs.org/) + [NestJS](https://nestjs.com/) |
| Database | [PostgreSQL](https://www.postgresql.org/) + [PostGIS](https://postgis.net/) |
| ORM | [Prisma](https://www.prisma.io/) |
| Auth | [Keycloak](https://www.keycloak.org/) (OIDC) |
| Authorization | [Cedar](https://www.cedarpolicy.com/) |
| Object storage | [MinIO](https://min.io/) |
| Edge | [Caddy](https://caddyserver.com/) |
| Tiles | PostGIS MVT served by portal-api, which checks sharing on every tile |
| Web | [Next.js](https://nextjs.org/) + [React](https://react.dev/) |
| Maps | [MapLibre GL](https://maplibre.org/) + [Terra Draw](https://terradraw.io/) |
| Tile bundles | [PMTiles](https://github.com/protomaps/PMTiles) |
| Raster / vector I/O | [GDAL](https://gdal.org/) (`gdal-async`) |
| UI | [shadcn/ui](https://ui.shadcn.com/), Tailwind, lucide |
| Monorepo | [pnpm](https://pnpm.io/) + [Turborepo](https://turborepo.com/) |
| CI | [GitHub Actions](https://github.com/features/actions) |

## Repo layout

```
gratis-gis/
├── apps/
│   ├── portal-api/        NestJS backend
│   ├── portal-web/        Next.js portal (browser field app, app builder)
│   └── portal-mcp/        MCP server (read tools, optional write tools)
├── clients/
│   ├── android/           Native Kotlin / Jetpack Compose field app
│   ├── ios/               Native SwiftUI field app
│   └── python/            Python client (published to PyPI)
├── packages/
│   ├── engine/            Observation-log engine core
│   ├── field-engine/      Form and capture rules shared by the field apps
│   ├── form-schema/       Form definition and validators
│   ├── shared-types/      Types shared by the API and web
│   └── ui/                Shared React components
├── tools/pointcloud-worker/
├── docs/
├── infra/                 Docker Compose, install, deploy
└── .github/workflows/
```

## Deploy

Single-host Docker Compose. A 4-core / 8 GB VPS is enough for a small
org (the public demo runs on that).

```bash
curl -fsSL https://raw.githubusercontent.com/palavido-dev/gratis-gis/main/infra/install.sh | bash
```

It checks the server first and says in plain words what to fix, offers
to install Docker if it is missing, and waits until the portal answers.
Add `-s -- --check` after `bash` to only check a server.

Or by hand:

```bash
git clone https://github.com/palavido-dev/gratis-gis /opt/gratis-gis
cd /opt/gratis-gis
./infra/setup.sh
./infra/deploy.sh
./infra/doctor.sh
```

Installs track the latest release tag (`GG_REF` to pin). See
[docs/deployment.md](./docs/deployment.md) and
[docs/UPGRADING.md](./docs/UPGRADING.md).

Home NAS (TrueNAS or Dockge), one paste, no domain name:
[docs/truenas.md](./docs/truenas.md).

## Developer quick start

Prereqs: Node 24.9+, pnpm 9+, Docker, git.

```bash
git clone https://github.com/palavido-dev/gratis-gis.git
cd gratis-gis
pnpm install
cp .env.example apps/portal-api/.env
cp .env.example apps/portal-web/.env
pnpm infra:up
pnpm --filter @gratis-gis/portal-api db:migrate
pnpm --filter @gratis-gis/portal-api db:seed
pnpm dev
# portal-api  :4000  ·  portal-web  :3000  ·  keycloak  :8080
```

## Docs

Start here:

- [docs/SETUP.md](./docs/SETUP.md) — local setup
- [docs/walkthrough.md](./docs/walkthrough.md) — features today
- [docs/STUDENTS.md](./docs/STUDENTS.md): students and new contributors, start here
- [CONTRIBUTING.md](./CONTRIBUTING.md) — how to contribute
- [docs/deployment.md](./docs/deployment.md) — install and operate
- [docs/network-requirements.md](./docs/network-requirements.md): ports to open and hosts the install reaches
- [docs/sign-in-providers.md](./docs/sign-in-providers.md): sign in with Authentik, Entra, Okta, Google, Authelia or another Keycloak
- [docs/README.md](./docs/README.md): index for reviewers: the Azure guide, test records and what is not tested, security documents, automated checks
- [docs/cloud/azure.md](./docs/cloud/azure.md): run it on Azure, with Microsoft Entra ID sign-in
- [docs/testing/README.md](./docs/testing/README.md): what has been tested, on which version, and [what has not](./docs/testing/not-tested.md)
- [docs/AI-ASSISTED-DEVELOPMENT.md](./docs/AI-ASSISTED-DEVELOPMENT.md): how AI is used to build GratisGIS

Deeper references live under [`docs/`](./docs/) (architecture, data
model, sharing, auth, design system, sample data, discoverability).
Roadmap: [ROADMAP.md](./ROADMAP.md). Architecture overview:
[ARCHITECTURE.md](./ARCHITECTURE.md).

## License

Copyright (C) 2026 Matt Palavido

GNU Affero General Public License v3.0 or later (AGPL-3.0-or-later).
See [LICENSE](./LICENSE).

You may use, modify, self-host, and redistribute, including
commercially. Hosting it as a network service (or running modified
versions on a network) requires offering corresponding source under
the same license. Selling support, hosting, training, or custom work
around it is fine; wrapping it in a closed-source product is not.

## Trademarks

GratisGIS is independent and not affiliated with or endorsed by any
commercial GIS vendor. Third-party names appear only for descriptive
interoperability.
