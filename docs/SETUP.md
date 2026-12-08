# Local development setup

Step-by-step guide for getting GratisGIS running on a developer
workstation. The flow is the same on macOS, Linux, and Windows with
WSL2. Only the prerequisite install commands change.

This guide is for a local workstation. A VPS or other server install
is [deployment.md](./deployment.md).

By the end of this guide you'll have:

- Postgres + PostGIS, Keycloak, MinIO, and pg\_tileserv running in
  Docker
- The portal-api (NestJS) and portal-web (Next.js) running in
  watch mode
- Three seeded test users you can sign in as (admin, contributor,
  viewer)
- A handful of seeded items to poke at

If you'd rather follow a guided tour of the product after you're
running, see [walkthrough.md](./walkthrough.md).


## 1. Prerequisites

On macOS, you need four things on the host machine:

| Tool | Why | Recommended install on macOS |
| --- | --- | --- |
| Docker Desktop 4.30+ | Runs the infra containers | Download from docker.com (Apple Silicon build) |
| Node.js 24.9 or newer | Runs portal-api / portal-web (`engines` requires >=24.9.0). NestJS 12 is ESM, and the test runner loads it with `require()` only on this line. Production images are Node 24 LTS. | `brew install node@24` or [Volta](https://volta.sh) / nvm |
| pnpm 9+ | Package manager (the repo is a pnpm workspace) | `corepack enable && corepack prepare pnpm@latest --activate` |
| Git | Cloning + commits | `xcode-select --install` includes it, or `brew install git` |

Docker Desktop should be configured with at least:

- 4 CPU cores (the default 2 makes Postgres + Keycloak feel
  sluggish)
- 8 GB RAM (4 GB works but tight if you also run Nominatim)
- About 10 GB of disk without Nominatim. The default planet
  Nominatim import downloads ~80 GB and builds a 1.1-1.3 TB database,
  so use a small extract in development (below).

On Apple Silicon, leave the **"Use Rosetta for x86/amd64 emulation
on Apple Silicon"** option checked under Settings → General. A few
of the images we pull (notably `pramsey/pg_tileserv` and the
default `mediagis/nominatim`) only publish amd64 builds; without
Rosetta they fail to start with a `no matching manifest` error.
The other infra images (`postgis/postgis`, `quay.io/keycloak/keycloak`,
`pgsty/silo`  -  S3-compatible MinIO fork after `minio/minio` left
Docker Hub) all have native arm64 builds and run at full speed.


### Linux (Ubuntu 24.04, Debian 12, Mint 22)

[Discussion #238](https://github.com/palavido-dev/gratis-gis/discussions/238)
is a setup report from Linux Mint 22.3, which uses the Ubuntu 24.04
package base. The prerequisites below are for that family of
workstations (Ubuntu 24.04, Debian 12, Mint 22) before section 2.
Debian 12 uses Debian's Docker install docs for the same packages.
On Linux Mint, use the Ubuntu 24.04 codename `noble` in Docker's apt
repo. Mint's own codename is not a Docker suite.

| Tool | Why | Install |
| --- | --- | --- |
| Docker Engine with the Compose v2 plugin | Runs the infra containers. `infra/install.sh` offers to install it; `pnpm infra:up` requires `docker compose` to already work. | Docker's apt repo: `docker-ce`, `docker-ce-cli`, `containerd.io`, `docker-buildx-plugin`, `docker-compose-plugin`. Ubuntu 24.04 and Mint 22 follow the [Ubuntu engine install](https://docs.docker.com/engine/install/ubuntu/). Debian 12 follows the [Debian engine install](https://docs.docker.com/engine/install/debian/). |
| `docker` group | The daemon must be reachable by your user. `docker info` has to succeed before `pnpm infra:up`. | `sudo usermod -aG docker "$USER"`, then log out and back in. |
| Node.js 24.9 or newer, via nvm | `engines` requires `>=24.9.0`. Production images are Node 24 LTS. | Install [nvm](https://github.com/nvm-sh/nvm), then `nvm install 24` and `nvm alias default 24`. |
| pnpm 9+ via corepack | The repo pins `packageManager` to pnpm 9.12.0. | `corepack enable && corepack prepare pnpm@9.12.0 --activate` |
| Git | Cloning and commits | `sudo apt install git` |

**Port 5432 and a system Postgres.** Ubuntu, Debian, and Mint often
have a `postgresql` package already listening on `5432`, which is the
host port in `infra/docker-compose.yml`. Stop it for local dev:

```bash
sudo systemctl stop postgresql
sudo systemctl disable postgresql
```

If you still need the system Postgres, leave that service running and
publish the compose Postgres on another host port in
`infra/docker-compose.yml`. The stack and a system Postgres cannot
share host port 5432.

Confirm the toolchain before cloning:

```bash
docker compose version
docker info
node -v    # v24.9.0 or newer
pnpm -v    # 9.x
```


### Windows with WSL2

Run the Linux steps inside the distro, with two extra constraints.

- Use Docker Desktop's WSL2 backend, and turn on integration for the
  distro (Docker Desktop, Settings, Resources, WSL integration).
  `docker info` inside the distro should talk to that daemon.
- Clone inside the Linux filesystem, for example `~/src/gratis-gis`.
  A checkout under `/mnt/c` makes `pnpm install` and file watching
  slow, and Docker bind mounts from the Windows drive are unreliable.


## 2. Clone and install

```bash
git clone git@github.com:palavido-dev/gratis-gis.git
cd gratis-gis

pnpm install
```

`pnpm install` walks the workspace and pulls dependencies for every
workspace package: `apps/portal-api`, `apps/portal-web`,
`apps/portal-mcp`, `packages/engine`, `packages/shared-types`,
`packages/form-schema`, and `packages/ui`. First-time install is a
few minutes; subsequent installs are seconds.

Then create the per-app env files from the template at the repo
root. Each app reads the `.env` in its own directory (portal-api via
Nest's ConfigModule and Prisma, portal-web via Next.js):

```bash
cp .env.example apps/portal-api/.env
cp .env.example apps/portal-web/.env
```

The defaults match the dev docker-compose stack, so for a first run
you don't need to edit anything.


## 3. Start the infra containers

```bash
pnpm infra:up
```

This is a thin wrapper around `docker compose -f infra/docker-compose.yml up -d`.
It boots:

- Postgres 17 + PostGIS 3.5 on port `5432` (built from
  `infra/postgres/Dockerfile`)
- Keycloak 26 on port `8080` (admin console at `/admin`)
- MinIO on port `9000` (S3) and `9001` (web console)
- pg\_tileserv on port `7800`
- Nominatim (geocoder) on port `8081`

The first run pulls images (a few hundred MB total, plus the much
larger Nominatim data download if you leave it on; see below).
Subsequent runs are seconds.

Tail logs while you wait:

```bash
pnpm infra:logs
```

When everything is healthy, you'll see Keycloak finish importing
its realm and Postgres become ready for connections.


### 3a. About Nominatim

Nominatim is the self-hosted geocoder. In the dev stack it defaults
to the Monaco extract, which imports in a few minutes. For a real
region, create an `infra/.env` file (gitignored), for example:

```bash
NOMINATIM_PBF_URL=https://download.geofabrik.de/north-america-latest.osm.pbf
NOMINATIM_REPLICATION_URL=https://download.geofabrik.de/north-america-updates/
NOMINATIM_SHM_SIZE=8gb
```

The full planet is an ~80 GB download that builds a 1.1-1.3 TB
database over one to three days. You almost certainly don't want
that for development.

See [infra/NOMINATIM.md](../infra/NOMINATIM.md) for the full
sizing matrix.


## 4. Run database migrations and seed

```bash
pnpm --filter @gratis-gis/portal-api db:migrate
pnpm --filter @gratis-gis/portal-api db:seed
```

Migrations apply the Prisma schema (auth tables, items, sharing,
folders, etc.). The seed script creates:

- Org **Acme Corp** (`acme`)
- User **Admin User** (username `admin`, role `admin`)
- User **Contributor User** (username `contributor`, role `contributor`)
- User **Viewer User** (username `viewer`, role `viewer`)
- Group **Field Team** with all three users as members
- A couple of example items so the items page isn't empty

These match the users that the Keycloak realm import already set
up, so the app side and the auth side line up out of the box.

> Note: `pnpm dev` does **not** run migrations. Only the container
> image's entrypoint does. After you pull a change that adds a
> migration, run `pnpm --filter @gratis-gis/portal-api db:migrate`
> again, or portal-api fails with schema errors. The seed script does
> **not** run automatically either;
> you only need to run it once per fresh database (or after
> `pnpm infra:reset`, which nukes the volumes).


## 5. Start the dev servers

```bash
pnpm dev
```

Turbo runs the api and web watchers in parallel:

- portal-api: <http://localhost:4000> (Swagger at `/docs`)
- portal-web: <http://localhost:3000>
- Keycloak admin: <http://localhost:8080> (admin / admin)
- MinIO console: <http://localhost:9001> (gratisgis / devpassword)

Open <http://localhost:3000> in a browser. You'll be redirected to
Keycloak's sign-in page.


## 6. Sign in

Three test accounts are seeded on both sides. Passwords match the
username so a fresh-install reviewer can sign in without consulting
docs.

| Username | Password | Role | Why use this one |
| --- | --- | --- | --- |
| `admin` | `admin` | Org admin | Sees every item in Acme; can manage users / branding / housekeeping |
| `contributor` | `contributor` | Contributor | Sees only what's shared with them; can create new items |
| `viewer` | `viewer` | Viewer | Read-only; the realistic "everyday consumer" view |

Sign in as `admin` first to take the admin tour, then sign out and
sign in as `contributor` (or `viewer`) to see what a non-admin's
portal looks like.

If you need to add more users, create them in Keycloak under
realm `gratis-gis`. The portal-api auto-syncs Keycloak users into
its own `user` table on first login; you don't have to seed them
twice.


## 7. Daily workflow

```bash
# Start fresh after a system reboot
pnpm infra:up
pnpm dev

# Pull in someone else's changes
git pull
pnpm install         # in case dependencies changed
pnpm --filter @gratis-gis/portal-api db:migrate   # new migrations
pnpm dev

# Reset everything (nukes data!)
pnpm infra:reset
pnpm --filter @gratis-gis/portal-api db:seed

# Quality gates before committing
pnpm typecheck
pnpm lint
pnpm test
```


## 8. Optional: email notifications

The portal can send email notifications for share-created events
(more triggers in follow-up phases). Off by default.

On a VPS install, add `NOTIFICATIONS_ENABLED=true` to
`infra/.env.prod` and run `./infra/deploy.sh`. On the NAS stack, set
`NOTIFICATIONS_ENABLED=true` in Dockge's env box (or the app's
environment in TrueNAS) and restart. Then enter the SMTP server on
**Admin -> Email delivery**. The `SMTP_*` and `PORTAL_NAME` values
below also pass through both stacks, as a fallback when the admin
page has no SMTP saved.

For local development, add the following to your
`apps/portal-api/.env`:

```bash
NOTIFICATIONS_ENABLED=true
SMTP_HOST=smtp.example.org
SMTP_PORT=587
SMTP_USER=mailbox@example.org
SMTP_PASS=your-password
SMTP_FROM="GratisGIS <noreply@example.org>"
SMTP_SECURE=false           # true on port 465 (SMTPS), false elsewhere

# Optional: portal-name + base URL used in email subjects + deep-link
# bodies. Defaults: "GratisGIS" and http://localhost:3000.
PORTAL_NAME="Acme GIS Portal"
PORTAL_BASE_URL=https://gis.acme.example.org
```

For local dev without a real mail provider, point at MailHog or a
similar capture tool:

```bash
SMTP_HOST=localhost
SMTP_PORT=1025
SMTP_USER=
SMTP_PASS=
SMTP_FROM=test@localhost
NOTIFICATIONS_ENABLED=true
```

The worker drains the queue every 30 seconds; failed sends retry
with exponential backoff (60s, 5m, 30m, 2h, 12h) up to 5 attempts
before staying in the `failed` state for admin inspection.

When `NOTIFICATIONS_ENABLED` is unset or `false`, the platform
short-circuits: every `notify()` call is a no-op, no rows accumulate,
no SMTP attempts. Flip the flag back on and existing infrastructure
picks up where it left off.

### One SMTP for the whole portal (Keycloak realm sync)

The same `SMTP_*` env vars also drive Keycloak's invite +
forgot-password emails. On startup, portal-api pushes the SMTP
config into the Keycloak realm (`smtpServer` on the
`RealmRepresentation`) so an admin clicking "Invite user" no longer
hits a 500 from a realm with no email server configured.

This sync requires the `KEYCLOAK_ADMIN_CLIENT_ID` /
`KEYCLOAK_ADMIN_CLIENT_SECRET` service-account client to have these
`realm-management` client roles, in addition to `manage-users`:

- `manage-realm`, for the SMTP sync and the authenticator switch
- `view-identity-providers` and `manage-identity-providers`, for the
  Sign-in page

`manage-realm` does not include the identity-provider roles. A
service account that only has `manage-users` also cannot grant the
missing ones to itself. The realm import lists all four, and
`deploy.sh` / `restore-golden.sh` add any that an older realm is
missing. To grant them by hand: Keycloak admin console -> Clients ->
{your admin client} -> Service Account Roles -> Client Roles ->
realm-management.

If the sync fails (admin client not configured, missing role, etc.)
portal-api logs a warning and continues; invites that need email
will fail with a clearer error pointing at the underlying issue. The
user row is still created; an admin can re-trigger the email later
via "Reset password" once SMTP is healthy.

### Who can reach what through the SMTP settings

The SMTP host and port on **Admin -> Email delivery** are used as
given. The portal opens a connection to that address from the API
container, and that includes hosts on your internal network and the
other containers in the stack. That is on purpose, because a
company relay often sits on the LAN. It also means the Save and
**Send test** buttons can reach internal addresses.

Only admins of the operator organization can open this page and use
those buttons, so treat that role as trusted:

- Give operator admin to people you would trust with network access
  from the server.
- On a shared or demo install, do not publish an operator admin
  login. If the admin login itself is shared, set
  `GRATIS_OPERATOR_ORG_ID=none` so nobody is the operator, and
  `PORTAL_LOCK_ADMIN_TIER=1` so the shared login cannot create admins
  or add sign-in providers.
- Set `PORTAL_DISABLE_SAMPLE_DATA=1` as well so testers cannot reload the
  sample data or showcase dashboards over curated content
  ([sample data](./sample-data.md)).
- The test email always goes to the signed-in admin's own account
  address. Error messages say only whether the connection, the login
  or the message failed. The full server reply goes to the API log.


## 9. Common gotchas

**"Port 5432 is already in use"**: you have another Postgres
running on the host. On macOS, stop it with
`brew services stop postgresql`. On Ubuntu, Debian, or Mint, stop
the system service with `sudo systemctl stop postgresql` (see the
Linux prerequisites above). Or change the host port in
`infra/docker-compose.yml`.

**"Port 8080 is already in use"**: Keycloak's port. macOS itself
sometimes binds 8080; check with `lsof -i :8080`.

**Sign-in loops back to the Keycloak page**: the portal-web's
`NEXTAUTH_URL` and Keycloak's redirect URIs need to agree. The
defaults assume `http://localhost:3000`; if you're running behind
a different hostname, update both the realm export and the env.

**`pnpm install` fails with "ENOTFOUND" or SSL errors**: your
corporate network may be MITM-ing TLS. Set
`NODE_EXTRA_CA_CERTS` to your org's root CA.

**Containers exit immediately after `pnpm infra:up`**: check
`pnpm infra:logs`. Most often Postgres rejected the volume because
of a previous failed init; `pnpm infra:reset` clears it.

**Apple Silicon: `no matching manifest for linux/arm64/v8`**:
make sure Rosetta emulation is enabled in Docker Desktop (Settings
→ General). pg\_tileserv and Nominatim are amd64-only.

**Apple Silicon: containers feel slow**: make sure you didn't
accidentally pull the amd64 versions of the multi-arch images. A
fresh `pnpm infra:reset` + `pnpm infra:up` will pull arm64 builds
where available.

**`db:seed` errors with "user already exists"**: you ran the seed
twice without resetting. The seed is idempotent on uuids but
Keycloak's realm import will fail re-import on a duplicate user.
For a clean reseed, drop the database (`pnpm infra:reset`) and
re-run.

**`pnpm install` warns "Failed to create bin ... arrow2csv"**: the
full line looks like `WARN  Failed to create bin at
.../node_modules/.bin/arrow2csv. ENOENT: no such file or directory`.
It comes from the `apache-arrow` dependency and is harmless: install
and dev both work, so you can ignore it. Run `pnpm install` to see
the exact text on your machine.


## 10. What lives where

```
gratis-gis/
├── apps/
│   ├── portal-api/        NestJS backend (port 4000)
│   ├── portal-web/        Next.js frontend (port 3000)
│   └── portal-mcp/        MCP server for the portal API (read + optional write tools)
├── clients/
│   ├── android/           Native Kotlin / Jetpack Compose field app
│   ├── ios/               Native SwiftUI field app
│   └── python/            Python client (published to PyPI)
├── packages/
│   ├── engine/            Observation-log engine core
│   ├── field-engine/      Form and capture rules shared by the field apps
│   ├── shared-types/      TS types both apps depend on
│   ├── form-schema/       Form definition + validators
│   └── ui/                Shared React components
├── tools/
│   └── pointcloud-worker/ Point-cloud processing worker (Python)
├── docs/                  Architecture + this guide
├── infra/                 Docker compose, Keycloak realm, init SQL
└── deploy/                Production deployment notes
```

The pieces you'll touch most often:

- **`apps/portal-web/src/app/items/...`**: the frontend pages for
  every item type
- **`apps/portal-api/src/items/...`**: the backend item / sharing
  / admin services
- **`apps/portal-api/prisma/schema.prisma`**: DB schema; create a
  new migration with `pnpm --filter @gratis-gis/portal-api prisma migrate dev`
- **`packages/shared-types/src/...`**: types shared across api +
  web (item types, sharing shapes, etc.)


## 11. Where to go next

- [walkthrough.md](./walkthrough.md): a guided tour of every
  feature for someone coming from an ArcGIS Online / Enterprise
  background
- [data-model.md](./data-model.md): how items, groups, sharing,
  and folders fit together
- [auth-model.md](./auth-model.md): Keycloak + JWT + RBAC details
- [editing-and-collection.md](./editing-and-collection.md): how
  the Editor item type powers data collection
- [sharing-granularity.md](./sharing-granularity.md): per-user,
  per-row, per-column sharing design
