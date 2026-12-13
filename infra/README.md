# Infra

Local development infrastructure for GratisGIS. Everything runs in Docker so
you don't have to install Postgres, Keycloak, etc. on your host.

## Services

| service | port(s) | credentials (dev only!) |
| --- | --- | --- |
| PostgreSQL + PostGIS | 5432 | `gratisgis` / `devpassword` |
| Keycloak | 8080 (admin) | `admin` / `admin` |
| MinIO | 9000 (S3), 9001 (console) | `gratisgis` / `devpassword` |
| pg\_tileserv | 7800 | - |
| Nominatim (geocoder) | 8081 | see [NOMINATIM.md](./NOMINATIM.md) |

Keycloak is pre-seeded with:

- Realm: `gratis-gis`
- Clients: `portal-web`, `portal-api`, `field-app`
- Users: `admin` / `contributor` / `viewer` in org `acme`; password matches the username (dev-only)

## Usage

```bash
pnpm infra:up     # start everything
pnpm infra:logs   # tail logs
pnpm infra:down   # stop
pnpm infra:reset  # nuke volumes and restart fresh
```

## Production

This compose file is **dev-only**. Do not deploy it as-is. Production
deployments should:

- Use external, backed-up Postgres (RDS, Cloud SQL, or self-hosted with HA)
- Run Keycloak with a real database (Postgres), HTTPS, and admin hardening
- Back MinIO by real object storage or replace with AWS S3 / Cloudflare R2
- Front everything with a reverse proxy (Caddy/Traefik/Nginx)
- Keycloak 26 drops user attributes that the user-profile schema does
  not declare, and the realm import does not carry that schema. A
  fresh import therefore starts with `org` / `org_role` undeclared,
  and sign-ins 401 with "JWT is missing required org claim" (#71).
  `infra/deploy.sh` and `infra/restore-golden.sh` declare both on
  every run, and the NAS bootstrap does it on every start. For a
  stack started some other way, run
  `KC_ADMIN_PASS=... python3 infra/keycloak/patch-user-profile-via-docker.py`
  on the Docker host. It reaches Keycloak over the Docker network,
  because Caddy blocks the master realm on the public name.

### Postgres tuning

`docker-compose.prod.yml` passes the server settings as `-c` flags on
the `postgres` service so they are versioned and a fresh install gets
the same server. They are sized for the demo host (4 vCPU, 7.6 GB,
SSD, Postgres sharing the box with the application); the comment
block above the `command:` says what each one is for and which three
to scale with RAM. `pg_stat_statements` is preloaded and its
extension created in `init-prod-db.sql`, so on a live box

    SELECT calls, round(mean_exec_time) AS ms, rows, left(query, 80)
    FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 20;

lists where the time goes. Temp files over 10 MB and lock waits over
a second are logged. Changing a memory flag needs a container
recreate (`docker compose up -d postgres`), which the deploy script
does when the compose file changed; expect ten to twenty seconds
without a database while the API replicas reconnect.

## TrueNAS and other Docker hosts

`docker-compose.prod.yml` builds from this checkout. Do not paste it
into Dockge or TrueNAS. `docker-compose.nas.yml` is the one file to
paste: it pulls published images and generates secrets on first boot.
The guide is [docs/truenas.md](../docs/truenas.md).

## Deploys pull images, they do not build them

`infra/deploy.sh` pulls the portal-api, portal-web, pointcloud-worker
(and script-runner, when the `scripts` profile is on) images that CI
published to GHCR for the ref, and tags them with the names the compose
file uses. A release tag pulls `:vX.Y.Z`; a branch or sha pulls
`:sha-<first 12 of the commit>`. CI publishes that tag for every main
commit whose CI and Security passed (`edge` still follows only the tip).
deploy.sh checks that every image exists before it moves the checkout,
and pulls all of them before retagging any, so a failed pull changes
nothing. Only the database image is still built on the server, and only
when its inputs changed. The demo uses the `portal-web-demo` image
(landing section and testing banner baked in). The web settings in
`infra/.env.prod` have to match a published image or the deploy stops:
plain install, `PROJECT_LANDING` and `PUBLIC_TESTING` unset; demo,
`PROJECT_LANDING=1` (or `NEXT_PUBLIC_PROJECT_LANDING=1`),
`PUBLIC_TESTING=1`, and `PUBLIC_URL` unset or
`https://demo.gratisgis.org`; `GITHUB_REPO` unset in both. `GG_BUILD_ON_BOX=1 ./infra/deploy.sh` builds
everything on the server as before.
