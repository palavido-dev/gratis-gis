# Deployment

GratisGIS runs on one Linux host with Docker Compose. The public demo
runs the exact stack described here on a small VPS, so everything below
is the tested path, not aspiration.

## Requirements

- A Linux server you can SSH into. The public demo runs on 4 CPU cores
  and 8 GB RAM, which is a comfortable baseline for a small
  organization and enough for the heavier analysis tiers; 2 cores and
  4 GB can boot the stack for evaluation but leave little headroom.
  20 GB or more of free disk.
- Docker Engine with the compose v2 plugin, plus git, curl, openssl,
  and python3. The installer offers to install any of these that are
  missing (Docker through Docker's official install script).
- Three DNS A records pointing at the server: the portal hostname, an
  auth hostname, and a storage hostname (for example `gis.example.org`,
  `auth.gis.example.org`, `storage.gis.example.org`). Certificates come
  from Let's Encrypt automatically once the records resolve.

## Install

On Azure, [cloud/azure.md](cloud/azure.md) is the guide from start to finish: a template that builds the VM and the services around it, then install, Microsoft Entra ID sign-in, backups and restore, updates, monitoring and removing a test install. Its test records are in [testing/azure-tests.md](testing/azure-tests.md).

One command:

```bash
curl -fsSL https://raw.githubusercontent.com/palavido-dev/gratis-gis/main/infra/install.sh | bash
```

It first checks the server and says in plain words what needs fixing:
memory (4 GB minimum), free disk (20 GB minimum), web ports 80 and 443,
the sites the install downloads from, and Docker. If something must be
fixed it stops before changing anything. It offers to install Docker and
the basic tools when they are missing (`GRATIS_ASSUME_YES=1` answers yes
for an unattended run).

Then it clones the repo to `/opt/gratis-gis` (override with
`GRATIS_DIR`), checks out the newest release tag (override with
`GG_REF`), and runs the guided setup. The setup checks that your three
domain names point at this server, explains which DNS records to add
if they do not, and can wait while you add them. Then it deploys, waits
for the portal to answer over HTTPS, and prints where to sign in. If the
portal does not come up, it shows what `infra/doctor.sh` found.

To only check a server, changing nothing:

```bash
curl -fsSL https://raw.githubusercontent.com/palavido-dev/gratis-gis/main/infra/install.sh | bash -s -- --check
```

The same flow by hand:

```bash
git clone https://github.com/palavido-dev/gratis-gis /opt/gratis-gis
cd /opt/gratis-gis
./infra/setup.sh
./infra/deploy.sh
```

`setup.sh` asks for your domain, the Let's Encrypt email, and an
organization name, derives the auth and storage hostnames (overridable),
generates every secret, and writes `infra/.env.prod` (mode 600). It
also writes `CHROMIUM_TOKEN` and `SCRIPT_EXECUTOR_TOKEN`. Compose
reads both even when you do not print maps and do not enable user
scripts. `GRATIS_SIGNING_SECRET` signs ArcGIS Pro and QGIS sign-ins.
`deploy.sh` adds it to an older `infra/.env.prod` that has none, so
an upgrade needs no manual step. Changing it signs those apps out once;
they ask to sign in again. It also keys the fingerprints that let the
ArcGIS Pro add-in recognise a layer it published before, so after a
change those layers no longer match and the add-in offers to publish
them again as new copies (never matches the wrong layer). The admin
diagnostics bundle shows how many saved sources were made under an
earlier secret (`sourceMatching.madeUnderEarlierKey`). It prints the initial credentials once: the portal sign-in
(`admin` plus a generated password that Keycloak forces you to change
on first login) and the Keycloak admin console password. Save them.

Non-interactive use: `./infra/setup.sh --domain gis.example.org
--acme-email you@example.org --yes`. `./infra/setup.sh` is
`./infra/bootstrap.sh`. Both write `CHROMIUM_TOKEN` and
`SCRIPT_EXECUTOR_TOKEN`. Compose will not start without them, even
if you never print a map and never enable user scripts.

## TrueNAS and a home NAS

Paste [`infra/docker-compose.nas.yml`](../infra/docker-compose.nas.yml)
into TrueNAS or Dockge. The stack generates its own passwords and
serves HTTP on port 8080. Steps are in [truenas.md](./truenas.md).
Do not paste `infra/docker-compose.prod.yml` into those UIs.

`deploy.sh` builds the images, starts the stack, runs database
migrations, and reconciles the Keycloak realm. First build takes a
while; later deploys reuse cache.

## Ports and outbound access

Which ports to open, and which hosts the install reaches, are in
[network-requirements.md](./network-requirements.md).

## Health checks

```bash
./infra/doctor.sh
```

Read-only diagnostics: dependencies, cores, memory, disk, DNS, the env
file, per-container health, and the public endpoint. It also reports
which analysis capability tiers the hardware honestly supports
(browser-tier analysis always works because it runs on the visitor's
machine; heavier server tiers get a recommendation based on cores,
memory, and GPU presence). Exit code 0 means no failures.

For ongoing monitoring, portal-api can serve Prometheus metrics to a
scraper on the docker network when `METRICS_TOKEN` is set. See
[operations/metrics.md](operations/metrics.md).

To run behind a web application firewall or load balancer, or with your
own certificate instead of Let's Encrypt, see
[operations/behind-a-waf.md](operations/behind-a-waf.md).

## Sizing the point-cloud scratch disk

A lidar merge is the hungriest thing this stack does. LAZ decompresses
roughly 10x, and untwine's out-of-core temp runs well past 2x the
compressed input on top of the downloaded tiles themselves, so the
working set for an 18 GB batch was observed north of 46 GB and still
growing. The worker therefore refuses a merge up front unless free
scratch is at least `MERGE_SCRATCH_FACTOR` (default 5) times the total
tile size, and aborts mid-run if free space ever falls below
`MERGE_MIN_FREE_GB` (default 10).

Rules of thumb:

- Give the `pointcloud-scratch` volume several times your largest
  planned batch. County-scale lidar wants its own disk.
- Never share the scratch volume with object storage or backups; an
  overrunning merge must not be able to threaten live data. The
  guards protect against it, but placement is the real fix.
- Merge time is estimated up front from `MERGE_DOWNLOAD_MIB_PER_SEC`,
  `MERGE_UNTWINE_SEC_PER_GIB`, and `MERGE_PER_TILE_OVERHEAD_SEC`, and
  a job whose estimate exceeds `MERGE_TIME_CEILING_SEC` (default 90%
  of the worker's `MERGE_TIMEOUT_SEC`) is refused before it queues.
  The defaults are deliberately conservative. Each completed merge
  logs a `MERGE_STATS` line in the pointcloud-worker output; use it
  to re-derive the rates for your hardware:
  `MERGE_UNTWINE_SEC_PER_GIB = untwine_secs / (in_bytes / GiB)` and
  `MERGE_DOWNLOAD_MIB_PER_SEC = in_bytes / MiB / download_secs`.

## What runs

Docker Compose starts: the portal API (two replicas in the production compose file, one in the NAS compose file) and web UI, a
background worker, PostgreSQL with PostGIS, Keycloak 26 (identity),
MinIO (object storage), Caddy (reverse proxy with automatic HTTPS), a one-shot
migration container, and two Chromium instances used for print
rendering. Internal services are only reachable on the compose network;
Caddy is the only thing listening on 80/443.

### Live map connections and more than one API replica

Who is on a map and shared drawing keep their state in the memory of the API replica that serves them. With the bundled Caddy, the live sockets for one map (`/api/realtime/ws` and `/api/realtime/drawings-ws`, by their `mapId`) are all sent to the same replica, so everyone on a map shares one room. The page's ordinary presence requests are not pinned: the browser sends them to the web app, which calls the API directly. If you put **your own proxy** in front of the portal, copy the `@realtimeSockets` block from `infra/Caddyfile` (or send the sockets for one map to the same replica), or run a single API replica (`GG_API_REPLICAS=1`), which is the safe setting. Without that, two people on one map can end up in rooms on different replicas: shared drawing saves from both rooms are merged and do not overwrite each other, but people see each other's changes only after the next save of either room (a few seconds), and cursors and who-is-here show only the people on the same replica.

## Upgrades

```bash
cd /opt/gratis-gis
./infra/deploy.sh
```

The deploy script checks out the newest release tag (override with
`GG_REF`), rebuilds, applies database migrations, and swaps
containers. Run one deploy at a time and let it finish. Back up
before upgrading; the full procedure, including rollback, is in
[UPGRADING.md](./UPGRADING.md).

## Backups

Portal admins can create and download backup archives from the Backup
page in the portal's admin area (the portal database plus uploaded
files). For host-level backups, snapshot the Docker volumes for
PostgreSQL and MinIO while the stack is stopped, plus your
`infra/.env.prod` (on a NAS install, the `boot` volume). Keep
`.env.prod` safe either way: `CREDENTIAL_ENCRYPTION_KEY` cannot be
regenerated without losing encrypted credentials.

A backup archive restores only on the install that created it. The
archive does not contain the encryption key, the Keycloak realm, or
the database password. Those live in that install's env file. Restoring
the archive on a freshly generated install cannot decrypt stored
credentials and will not match that install's sign-in configuration.
Use Restore on the same portal, or on a copy of the machine that still
has the original env file and volumes.

The restore point you can promise is the newest archive you have
copied off the host. Take one before an upgrade, and write down the
time between that archive and the moment you took it. That interval
is the recovery point.
`/health` answers 503 when Postgres does not respond, so a load
balancer can take the portal out of rotation. It does not probe
Keycloak or MinIO; `./infra/doctor.sh` does.

On an install whose admin login is shared, such as a public demo,
set `GRATIS_DISABLE_BACKUP_UI=1` in `infra/.env.prod` (or the NAS
env box). The API then refuses to run, download, delete or restore
backups, change the backup settings, or turn maintenance on or off,
and the portal hides those controls. Scheduled backups keep running.
Remove the setting and restart portal-api to get the controls back.

Downloading an archive in the browser stores it wherever that
browser saves files. That is not an off-site copy until the file,
and `infra/.env.prod` or the NAS `boot` volume, are on another disk.

### Before an in-portal restore

- Stop the background workers first: `portal-worker`, `script-runner`
  and `pointcloud-worker`. They do not read the maintenance flag, so
  they keep writing rows and objects while the restore replaces them.
  Start them again after the restore succeeds.
- The archive must come from the same database schema the portal runs
  now. Restore refuses an archive made before or after a release that
  added migrations, because `pg_restore` cannot convert one schema into
  another. Restore an older archive on the release that made it, then
  upgrade. Take a fresh backup right after every upgrade.
- Restore refuses to start while a backup is running. Backups and
  scheduled jobs pause while maintenance is on.

## When a restore fails

The in-portal restore turns maintenance mode on and leaves it on if
`pg_restore` or the object-store copy fails. That is intentional: a
half-applied database must not serve users. Do not clear the flag
until the portal tables are present and you have signed in.

1. Snapshot the PostgreSQL volume before you try again, even if it
   looks broken. It is the only copy of a half-applied restore.
2. If you took a volume snapshot before the restore, stop the API
   and restore that snapshot. Leave the Keycloak volume alone unless
   you also have a Keycloak dump from the same time.
3. If you do not have a snapshot, restore a known-good portal dump
   with `pg_restore` while the API is stopped, then copy objects
   back. The archive layout is `manifest.json`,
   `postgres/<db>.dump`, and `minio/`.
4. `./infra/restore-maintenance.sh status` checks that `user`,
   `item`, `organization`, `system_setting`, `observation`, and
   `_prisma_migrations` exist, and that no migration is unfinished.
   Those checks do not prove the restore is consistent or safe to
   serve. Compare the data with a backup before you continue.
   `./infra/restore-maintenance.sh clear --i-verified-the-database`
   refuses otherwise. It does not delete volumes. API replicas
   re-read the flag within a few seconds.
   An in-portal restore also writes `.restore-in-progress` in the
   portal-api backups volume (`/app/backups`) before `pg_restore`
   starts, and removes it only when the restore succeeds. If the API
   stopped or the restore failed, maintenance stays on while that file
   exists. Once you have verified the database, remove it with
   `docker compose exec portal-api rm -f /app/backups/.restore-in-progress`.
5. A forgotten portal password is not fixed by deleting volumes.
   Reset the user with `./infra/reset-portal-password.sh <username>`.
   That talks to Keycloak inside the container. It does not open the
   master realm on the proxy, and it does not touch the database.

## Forgotten admin password

`./infra/reset-portal-password.sh <username>` sets a new password for
an existing Keycloak user and prints it once. It does not delete
volumes. On a host with more than one Keycloak container, set
`GG_KEYCLOAK_CONTAINER` to the GratisGIS one. The home NAS steps are
in [truenas.md](./truenas.md).

## Password rules

Portal passwords must be 12 to 128 characters and must not be the user
name or the email address. New installs have this from the start. An
install that is upgraded gets it the first time the portal starts,
unless the realm already has password rules of its own (Keycloak admin
console, Authentication, Policies, Password policy), which are never
changed. Passwords people already have keep working; the rules apply
when someone sets or changes one. To drop or change the rules, edit that
policy in Keycloak: the portal does not put them back. Installs where
everyone signs in through an outside provider are not affected.

## A second organization

Each customer runs their own stack. Do not point a second
organization at the first stack's database. On a new machine:

```bash
curl -fsSL https://raw.githubusercontent.com/palavido-dev/gratis-gis/main/infra/install.sh \
  | GRATIS_DIR=/opt/gratis-gis-customer bash
```

Give that install its own domain, its own `infra/.env.prod`, and
its own volumes. `deploy.sh` in that directory tracks release
tags on its own.

## Optional pieces

- Geocoding: the lightest option is open-geocode, which serves a
  state from one file of tens of MB and needs well under 1 GB of
  RAM. See `infra/OPEN-GEOCODE.md` and set `OPEN_GEOCODE_URL`. It
  then answers address search and spreadsheet import, which takes
  up to 10,000 address rows, and nothing goes to the public service.
- Or a self-hosted Nominatim can back the portal's geocoder;
  see `infra/NOMINATIM.md`. If `NOMINATIM_URL` is unset and the
  local default does not answer, address search falls back to
  the public Nominatim service. Set `NOMINATIM_PUBLIC_FALLBACK=0`
  to keep every query on the configured host. A CSV import that
  has an address column and no coordinates geocodes the first 200
  rows against that same local Nominatim only. It does not use the
  public fallback.
- Tile disk cache: set `TILE_CACHE_DIR=/var/cache/gg-tiles` in
  `infra/.env.prod` to keep vector tiles on the `tile-cache` volume as
  well as in memory, so a restart or a deploy does not start every map
  cold. `TILE_CACHE_DISK_MAX_BYTES` (1 GiB) and
  `TILE_CACHE_DISK_MAX_FILES` (100,000) cap it. Both API replicas
  share the volume; each tracks only its own writes between sweeps,
  so together they can hold up to about twice the cap for up to 16
  minutes. Relate tiles and tiles under 1 KiB are not written. An
  in-app restore clears it. Each file is named by the layer's
  data version, read from Postgres, so an edit, including one made
  while the API was down, is never answered with an old tile. Only
  tiles go to disk; dashboard aggregates stay in memory. Off when
  unset. The NAS stack turns it on by default.
- The maintenance and golden-snapshot scripts in `infra/` exist for the
  public demo's nightly reset and are not part of a normal deployment.
