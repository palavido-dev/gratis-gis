# Network requirements

What a GratisGIS install needs to accept from the network, what it
needs to reach, and what you can switch off. This page is for the
person who owns the firewall. It is read from the Compose files and the
code, not from memory.

Two install types are covered:

- **Standard install** (`infra/install.sh`, `infra/docker-compose.prod.yml`):
  a server with a domain name and HTTPS.
- **Home NAS** (`infra/docker-compose.nas.yml`, TrueNAS or Dockge): plain
  HTTP on your LAN by default. See [truenas.md](./truenas.md).

## Inbound ports

### Standard install

| Port | Protocol | Who connects | Purpose |
| --- | --- | --- | --- |
| 443 | TCP | Browsers, the field app | The only port people use. HTTPS for all three hostnames below. |
| 80 | TCP | Browsers, Let's Encrypt | Redirects to HTTPS, and answers the certificate challenge. Keep it open, or certificates cannot be issued or renewed. |

Caddy publishes only 80 and 443. Postgres, Keycloak, MinIO (storage),
the API, the workers, the browser-print service and the routing engine
publish nothing on the host. They talk to each other on a private
Docker network.

One server answers three hostnames, all pointing at the same IP:

| Hostname (example) | Serves |
| --- | --- |
| `gis.example.org` | The portal and its API |
| `auth.gis.example.org` | Sign-in (Keycloak). The admin console, the admin REST API and the master realm are blocked at the edge. |
| `storage.gis.example.org` | File storage. Browsers upload and download directly here, so this name must be public too. |

The Caddyfile also answers `www.` plus the portal hostname with a
redirect. Add a DNS record for it, or Caddy keeps retrying a
certificate for it.

Do not open Postgres (5432), MinIO (9000, 9001) or Keycloak (8080) to
the network. The portal does not need them from outside, and the
Compose file does not publish them.

### Home NAS

| Port | Protocol | Who connects | Purpose |
| --- | --- | --- | --- |
| 8080 | TCP | Browsers on your LAN | The portal and sign-in, over HTTP. Change it with `GRATIS_HTTP_PORT`. |
| 8900 | TCP | Browsers on your LAN | Direct file uploads. Change it with `GRATIS_S3_PORT`. |

These are the only two published ports. Do not forward either one on
your router. For access away from home, use a private overlay such as
Tailscale (see [truenas.md](./truenas.md)).

If you give the NAS a public domain (`GRATIS_MODE=public`), the NAS
stack behaves like the standard install: publish 80 and 443 instead of
8080, and point the three hostnames at the NAS.

### Local development compose

`infra/docker-compose.yml` binds Postgres, Keycloak, MinIO and the
other helpers to `127.0.0.1` only. Nothing in it is reachable from
other machines.

## Outbound connections

Every install makes a few connections out. This is the full list.
"Browser" means the connection is made by the user's browser, so the
destination must be reachable from the user's device, not only from the
server.

### Summary for a firewall rule

Allow HTTPS (443) to the hosts for each phase. The tables after this
summary say what each host is for and what you can switch off. Hosts
you do not use (for example a sign-in provider you have not added) can
be left out.

- **Install:** `github.com` with `objects.githubusercontent.com` and
  `release-assets.githubusercontent.com`; Docker Hub (`registry-1.docker.io`,
  `auth.docker.io`, `production.cloudflare.docker.com`); `quay.io` with `cdn01.quay.io`, `cdn02.quay.io` and `cdn03.quay.io`;
  `ghcr.io` with `pkg-containers.githubusercontent.com`; the package
  sources in the second table below (`registry.npmjs.org`, the Debian,
  PostgreSQL, Go, conda, PyPI and DuckDB hosts); `acme-v02.api.letsencrypt.org`.
  Add `get.docker.com` and `download.docker.com` if the installer installs
  Docker.
- **Upgrade:** the same hosts as install, plus, when you deploy a
  release tag, `tuf-repo-cdn.sigstore.dev` and `rekor.sigstore.dev` for the
  signature check, and `ghcr.io/sigstore/cosign` (the pinned cosign image,
  from `ghcr.io`) when the server has no cosign of its own.
- **Daily running:** `acme-v02.api.letsencrypt.org` (certificate renewal),
  `api.github.com` and `raw.githubusercontent.com` (update check), every
  row marked "Server" in the table below that you have not switched off
  (these include `nominatim.openstreetmap.org` for the address search
  fallback, `download.geofabrik.de` once an admin picks a geocoder or routing
  region, and `overpass-api.de` for OpenStreetMap imports), the map hosts
  people's browsers use, and whatever you have turned on: your
  sign-in provider, SMTP server, offsite or Azure backup endpoint, AI
  provider, imagery hosts. On Azure, the metadata service, Key Vault, Blob and Azure Monitor hosts are
  listed in [cloud/azure.md](./cloud/azure.md). The hourly file copy, if enabled, pulls its
  rclone and mc images from Docker Hub the first time it runs.

This list has been read from the Compose files and the code. It has not
been tested with all other outbound traffic blocked, so run an install
and an upgrade behind your rules on a test server first and watch for
refused connections.

### During install and upgrade

The standard install builds its images on the server (`install.sh` runs
`deploy.sh`), so during install and every upgrade it needs general
outbound HTTPS to these package sources. The NAS stack pulls prebuilt
images and needs only the registries in the first block.

Registries and services:

| Destination | Port | Why |
| --- | --- | --- |
| `github.com` and its download hosts (`objects.githubusercontent.com`, `release-assets.githubusercontent.com`) | 443 | Clones the code, checks out the release tag, and fetches release downloads used in the build. |
| `registry-1.docker.io`, `auth.docker.io`, `production.cloudflare.docker.com` (Docker Hub) | 443 | Base images. Docker Hub gives a sign-in token from `auth.docker.io` and serves the image layers from `production.cloudflare.docker.com`, so all three are needed. The file copy's rclone and mc images come from here too. |
| `quay.io`, `cdn01.quay.io`, `cdn02.quay.io`, `cdn03.quay.io` | 443 | The Keycloak image. Quay serves the image layers from its CDN hosts, so all four are needed. |
| `ghcr.io` and `pkg-containers.githubusercontent.com` | 443 | The prebuilt GratisGIS images (NAS stack, and release deploys, which pull by digest), the browser-print image, the routing engine image and the pinned cosign image. The image layers come from `pkg-containers.githubusercontent.com`. |
| `tuf-repo-cdn.sigstore.dev`, `rekor.sigstore.dev` | 443 | Release deploys only: `deploy.sh` checks the signed release manifest before pulling anything. If either is blocked the upgrade stops before it pulls and the running version stays up. `GG_VERIFY_RELEASE=0` skips the check. See [UPGRADING.md](./UPGRADING.md). |
| `acme-v02.api.letsencrypt.org` | 443 | HTTPS certificates (standard install, or a NAS with a public domain). |

Package sources used only when building on the server (standard install):

| Destination | Why |
| --- | --- |
| `registry.npmjs.org` | JavaScript packages. |
| `deb.debian.org`, `security.debian.org` | Operating system packages in the images. |
| `apt.postgresql.org`, `www.postgresql.org` | PostgreSQL client tools. |
| `proxy.golang.org`, `sum.golang.org` | Go modules for the tile tool. |
| `conda.anaconda.org` | Point cloud tools. |
| `pypi.org`, `files.pythonhosted.org` | Python packages for the script runner. |
| `extensions.duckdb.org` | A database extension for the web app. |
| `get.docker.com`, `download.docker.com` | Only if the installer installs Docker for you. |

`infra/install.sh` checks GitHub, Docker Hub, Quay and Let's Encrypt
before it changes anything and says which one it could not reach. It
does not check the package sources, so a firewall that blocks one of
them fails later, during the build.

### While running

| Destination | Port | Made by | Why | Switch off |
| --- | --- | --- | --- | --- |
| `api.github.com`, `raw.githubusercontent.com` | 443 | Server | Update check: asks for the latest release (or, on the `edge` channel, the latest commit and changelog). Sends no data about your install. Cached for 6 hours. | `UPDATE_CHECK=off` |
| `basemap.nationalmap.gov` | 443 | Browser, and the server when printing | Default Satellite basemap (USGS, United States only). | Same. |
| `tile.openstreetmap.org` | 443 | Browser, and the server when printing | Map previews and location pickers in the editors, and the OpenStreetMap basemap. | Same. |
| `nominatim.openstreetmap.org` | 443 | Server | Address search, only when no local geocoder answers. | `NOMINATIM_PUBLIC_FALLBACK=0`, or set `OPEN_GEOCODE_URL` / `NOMINATIM_URL` to your own server |
| `download.geofabrik.de` | 443 | Server | Admin-triggered downloads of OpenStreetMap extracts for the local geocoder and for travel time routing. Nothing downloads until an admin picks a region. Once a region is picked, its extract is refreshed on a schedule, so this is recurring traffic. | Do not pick a region, and leave `ROUTING_REGIONS` unset (setting it starts the download). |
| `batch.openaddresses.io` | 443 | Server | Optional address points for the local geocoder, only if an admin connects an OpenAddresses token. | Do not connect it. |
| Your sign-in provider (Authentik, Entra ID, Okta, Google and so on) | 443 | Browser, and the keycloak service for the token exchange | Only when an admin adds an OpenID Connect sign-in method under Admin -> Sign-in. People's browsers are sent to it to sign in, and Keycloak then calls its token address. See [Sign in with your own identity provider](./sign-in-providers.md). | Do not add one. |
| Your SMTP server | 25, 465 or 587 | Server | Email notifications, only when an admin turns them on. The host and port are yours. | Leave notifications off. |
| `api.anthropic.com`, `api.openai.com`, `api.x.ai`, or your own endpoint | 443 | Server | AI build and AI changes, only when an admin configures a provider and key. Without one, no AI traffic leaves the server. | Leave AI unconfigured. |
| `build.protomaps.com` | 443 | Server | Building an offline map package for the field app. | `PORTAL_BASEMAP_PMTILES_URL` (point it at your own mirror) |
| `overpass-api.de` | 443 | Server | Importing OpenStreetMap features. | `GRATIS_GIS_OSM_OVERPASS_ENDPOINT`, or set your organization's own Overpass endpoint in admin integrations |
| Your offsite backup S3 endpoint | 443 | Server | Offsite backups, only when enabled (`BACKUP_OFFSITE_*`). | Leave offsite backup off |
| `checkpoint.prisma.io` | 443 | Server | Versions up to 2.0.1 let the database migration tool (Prisma) send an anonymous usage ping (command, tool version, a project hash) each time the API starts or migrates. Fixed in 2.0.2. | Set `CHECKPOINT_DISABLE=1` on the portal-api, portal-worker and portal-migrate containers, or block the host. Harmless to block. |
| MapTiler or Esri imagery hosts | 443 | Browser, and the server when printing | Only when an organization adds a worldwide imagery basemap with its own key. See [basemap-imagery.md](./basemap-imagery.md). | Do not add one. |
| Whatever your users point at | 443 | Server | ArcGIS Online / Enterprise import and export, feed refresh, and user scripts all call addresses people configure. User scripts run on a separate network and may reach the internet. | See below. |

The portal's own scripts, icons, interface fonts and map label fonts
come from its own hostname, so no CDN is needed for those.

### What does not go out

GratisGIS has no analytics, no crash reporting and no tracking code in
the portal, the API or the field app. The one exception is the Prisma
usage ping described in the table above, which affects versions up to
2.0.1 and is switched off from 2.0.2. The optional `/_stats`
page is a local dashboard built from Caddy's own access log. Nothing
leaves the server for it, except that the optional
`infra/analytics/geoip-update.sh` downloads location databases from
`download.maxmind.com` if you run it with a license key.

### Running with no internet

You can run the portal on a network with no outbound access, with these
limits:

1. Pull or load the images ahead of time. The standard install builds on
   the server, so build it somewhere with access, or use the NAS stack's
   prebuilt images.
2. Set `UPDATE_CHECK=off`.
3. Run your own geocoder (`OPEN_GEOCODE_URL` or `NOMINATIM_URL`) and
   set `NOMINATIM_PUBLIC_FALLBACK=0`.
4. Replace the default basemaps with a tile source your users can
   reach. The default basemaps are fetched by each user's browser, so
   an offline LAN shows an empty map until you do.
5. HTTPS certificates from Let's Encrypt need both outbound access to
   the ACME service and inbound port 80 from the internet. On a closed
   network, use plain HTTP or put your own certificate in front.

### Locking down user scripts

User-authored Python runs in its own container on a separate Docker
network (`gg-script-net`). It cannot reach Postgres, MinIO or Keycloak.
`infra/script-net-firewall.sh` also blocks the host itself and the
cloud metadata address `169.254.169.254`. By default scripts can reach
the public internet, because refreshing a layer from a county service
is the use case. Set `SCRIPT_EGRESS=portal-only` in `infra/.env.prod` if you want
scripts to reach nothing but the portal API, then rerun the script. The comments at the top of
that script explain both modes.

## Quick firewall summary

Standard install, server firewall:

- Inbound allow: TCP 80, TCP 443 (and your SSH port, however you
  administer the box).
- Outbound allow: TCP 443 to the hosts above, plus your SMTP port if you
  use email.
- Everything else inbound: deny.

Home NAS, LAN only:

- Inbound allow from the LAN: TCP 8080 and TCP 8900.
- Outbound allow: TCP 443 to the hosts above.
- Do not forward either port on the router.
