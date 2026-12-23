# GratisGIS on a home NAS

Paste one file. The stack creates its own passwords. The admin
password is printed once, on the first start, and is not written to
a file. You do not need a domain name, a git checkout, or to move
the TrueNAS website off ports 80 and 443.

This is for TrueNAS SCALE 25.10 or newer, and for Dockge. The same
file is `infra/docker-compose.nas.yml`.

Images are `ghcr.io/palavido-dev/gratis-gis/*` (linux/amd64), tag
`edge`. They exist after the publish workflow has run on `main`.

## Install

1. In TrueNAS, open **Apps**, then **Discover Apps**.
2. Open the **three dots** next to **Custom App**. Choose **Install via YAML**.
3. Name the app `gratis-gis`.
4. Copy this whole file and paste it into the box.

   https://raw.githubusercontent.com/palavido-dev/gratis-gis/main/infra/docker-compose.nas.yml

   Leave the file as it is when port 8080 is free. When 8080 is
   already taken (an IP camera is a common case), change one line
   near the top before you save:

```yaml
  GRATIS_HTTP_PORT: &GRATIS_HTTP_PORT "${GRATIS_HTTP_PORT:-8085}"
```

   That line is the port on the NAS. The address in the log,
   Keycloak, and the sign-in redirects follow it. Leave every
   other `8080` in the file alone. That number is the port inside
   the container.

5. Click **Save**. The first start downloads the images. As soon as
   the web page answers, open `http://<your NAS address>:8080` from a
   computer or phone on your home network. A status page shows each
   step of the first start and switches to GratisGIS by itself when
   it is ready.

   If the page asks **Is this the address you will use to open
   GratisGIS?**, click **Yes, use this address**. That happens when
   the stack cannot see your NAS address by itself (see below).

6. The page then asks you to **choose your admin password**. Type it
   twice and click **Save and finish setup**. When setup is done, the
   page opens GratisGIS. Sign in as `admin` with that password.

   The password you choose is never written to disk or printed in a
   log. If setting it fails, the bootstrap log prints a first-start
   password to sign in with instead.

   Installing from a script, or with `GRATIS_UNATTENDED=1`? The page
   does not ask, and the first-start password is in the **bootstrap**
   log instead:

```
========== GratisGIS ==========
Open this address:  http://192.168.1.20:8080
User:               admin
Password:           (a long random password)
This log contains the admin password. Do not post it publicly.
```

   Keycloak asks you to change that one on your first sign-in. It is
   printed only on the first start. Do not post that log on a forum,
   in a GitHub issue, or in a screenshot. A public install
   (`GRATIS_MODE=public`) always uses the log, because it is on the
   internet before anyone has signed in.

Dockge works the same way: create a stack, paste the same file,
leave the env box empty, deploy, then open the web page.

## The status page

While GratisGIS starts, updates, or fails to start, its address shows
a status page instead of an error. It says what is happening (setting
up, updating the database, starting) and refreshes by itself. When a
start fails, it shows the error in plain words, with the full details
to copy into a bug report. It never shows passwords: values from the
env file are removed before anything reaches the page.

## If the stack cannot find your NAS address

It skips network addresses (those end in `.0`), broadcast addresses
(those end in `.255`), and Docker or TrueNAS bridge addresses. When
nothing is left, the status page asks you to confirm the address in
your browser's address bar. Open the page from another computer or a
phone, using the NAS address, and click **Yes, use this address**.
The choice is saved on the boot volume and kept on later starts.

To set the address in the file instead (it wins over the page), set
it in the YAML you pasted and start the app again:

```yaml
GRATIS_BASE_URL: http://192.168.1.20:8080
```

Use your NAS IP. Use the same port as `GRATIS_HTTP_PORT` (`8080`,
or `8085` if you changed that line). Uploads use `GRATIS_S3_PORT`
on that same IP (8900 unless you changed it).

Keep the existing volumes when Keycloak never became healthy. Delete
the app's volumes and start again when you already signed in at the
old address, or when you want new passwords. A new boot volume
prints a new password.

## Away from home (optional)

**Tailscale HTTPS is the recommended way to open the portal from a
phone or a laptop that is not on the same LAN.** In the Tailscale
admin page, turn on MagicDNS and HTTPS certificates. The NAS gets a
name like `mynas.tail1234.ts.net` (the full name is on the Machines
page). Use Tailscale Serve so that name is HTTPS in the browser and
proxies to the portal's HTTP port on the NAS.

Serve must listen on **different ports** from the ones the stack
publishes. Serve and Docker share the NAS's ports, so a Serve
listener on 8080 or 8900 takes that port, and the next time the stack
starts Docker fails with `failed to bind host port ... address
already in use`. Use 443 for the portal and 8443 for uploads, and
point both at the NAS's LAN address (from the Tailscale app's shell,
`127.0.0.1` may not reach the stack):

```sh
tailscale serve --bg --https=443 http://192.168.1.20:8080
tailscale serve --bg --https=8443 http://192.168.1.20:8900
```

Use your own LAN address, and your own ports if you changed
`GRATIS_HTTP_PORT` or `GRATIS_S3_PORT`. Then set both addresses,
before the first start or on an install that already signed in at
the LAN address:

```yaml
GRATIS_BASE_URL: https://mynas.tail1234.ts.net
GRATIS_S3_URL: https://mynas.tail1234.ts.net:8443
```

Without `GRATIS_S3_URL` the portal tells browsers to upload to
`https://mynas.tail1234.ts.net:8900`, where nothing answers HTTPS,
and uploads and stored images fail. The bootstrap log warns about
this. If the browser shows the page as not fully secure, check this
address first: images loading over plain HTTP cause that.

To start over, `tailscale serve reset` removes every Serve listener.

Leave the portal itself on plain HTTP. Serve terminates TLS. Do not
turn on Funnel, and do not forward ports 8080 or 8900 on your router.
The sign-in cookie is then marked Secure, because the address you
open starts with `https://`.

Restart after you set `GRATIS_BASE_URL`. Keep the volumes. The next
start rewrites Keycloak's redirect address. You do not delete
`pgdata`, `miniodata`, or `boot`, and you do not create a new admin
password. Sign in again at the Tailscale name.

If you open a Tailscale name or `100.x` address while sign-in is
still the LAN address, the sign-in page does not send the browser
to that LAN IP. It shows the `GRATIS_BASE_URL` line for the name
you opened. Keycloak itself answers `/auth` only for the configured
host, so a login link cannot bounce you to the other address.

The default install is still `http://192.168.x.x:8080` on your LAN.
That does not need Tailscale, and it does not need a certificate.
Plain `http://100.x.x.x:8080` on the tailnet reaches the portal.
Tailscale encrypts that path. Sign-in still uses the address in
`GRATIS_BASE_URL` (the LAN address until you change it). Set
`GRATIS_BASE_URL` to `http://100.x.x.x:8080` when that is the address
you sign in from. The browser shows `http`, and the sign-in cookie
is not marked Secure. Use the HTTPS name above when the tailnet is
shared with other people.

**Cloudflare Tunnel.** Point one hostname at `http://<nas-ip>:8080`
and a second hostname at `http://<nas-ip>:8900`. Before the first
start set `GRATIS_BASE_URL` to the `https://` website name and
`GRATIS_S3_URL` to the `https://` upload name. The tunnel must pass
the original Host header or uploads fail signature checks. Tailscale
is the simpler of the two.

## A real public domain (optional)

Set `GRATIS_MODE` to `public`, `GRATIS_BASE_URL` to
`https://gis.example.org`, and `GRATIS_ACME_EMAIL` to your email.
In the Caddy service, replace the `ports` list with `"80:80"` and
`"443:443"`. Move the TrueNAS web UI off 80 and 443 first, and point
`gis`, `auth.gis`, and `storage.gis` at the NAS. That is the same
shape as the VPS install in [deployment.md](./deployment.md).

## Address search and My location

Address search calls this portal, then the public OpenStreetMap
Nominatim service when this stack has no local geocoder. The NAS
must be able to reach the internet for that. It is not GPS, and it
works on the plain HTTP address. Set `NOMINATIM_PUBLIC_FALLBACK=0`
(see Optional settings below) to keep searches off the public
service, `OPEN_GEOCODE_URL` to use your own open-geocode server
(infra/OPEN-GEOCODE.md), or `NOMINATIM_URL` to use your own Nominatim.

**My location** is the browser's GPS. Browsers refuse it on
`http://192.168.x.x` and on `http://100.x`. Use the Tailscale HTTPS
name above, or `localhost`. The portal does not bypass that rule.

## Optional settings

The compose file passes these to the containers. Empty keeps the
default. In Dockge, add them to the env box, one `NAME=value` per
line. In TrueNAS, add them to the app's environment. Then restart.

- `NOTIFICATIONS_ENABLED=true` turns on email notifications. Enter
  the SMTP server on **Admin -> Email delivery**.
- `PORTAL_NAME` is the name used in email.
- `OPEN_GEOCODE_URL`, `NOMINATIM_URL` and `NOMINATIM_PUBLIC_FALLBACK=0`
  control address search (above).
- `GRATIS_SESSION_MAX_AGE_SECONDS` and `GRATIS_SESSION_IDLE_SECONDS`
  set the portal cookie lifetime (docs/operations/session.md).
- `RECYCLE_BIN_RETENTION_DAYS` (30), `GRATIS_ADMIN_AUDIT_RETENTION_DAYS`
  (400), `HOUSEKEEPING_STALE_ITEM_DAYS` (90) and
  `HOUSEKEEPING_STALE_USER_DAYS` (180) change retention.
- `BACKUP_RETENTION_COUNT` keeps that many backup archives.
- `TILE_CACHE_DISK_MAX_BYTES` caps the map tile cache on disk (1 GiB
  by default, in bytes). `TILE_CACHE_DISK_MAX_FILES` caps the number
  of files (100,000). This stack keeps tiles in the `tile-cache`
  volume, so maps load quickly after a restart or an update. Set it to
  `0` to keep tiles in memory only. Deleting the volume is safe; tiles
  are rebuilt as maps ask for them.
- `GRATIS_WORKER_MEMORY` (`3584m`) and `GRATIS_WORKER_HEAP_MB`
  (`3072`) size the import worker. Large imports, such as a shapefile
  of several hundred MB with detailed polygons, need about 3 GB. The
  limit is a ceiling, not a reservation. On a box with 4 GB of RAM or
  less, set `1536m` and `1024`, and keep the heap about 512 MB below
  the limit. An import that stops partway and then fails with "The
  import worker stopped partway through" ran out of this memory.
- `GEOCODER_BUILD_MEMORY_MB` (`1024`) sets how much memory the address
  index build may use. If a build stops with "insufficient resources
  for this build ... raise --memory-budget-mb", raise it, for example
  to `2048`. It runs inside the worker, so keep it well below
  `GRATIS_WORKER_MEMORY` (imports use that memory too).
- Travel time (the travel time mode in What's Here) is off until you
  turn it on, and needs GratisGIS 2.0 or newer (or the `edge`
  channel). The routing container is already in this file behind a
  `routing` profile. About 1.5 GiB of memory for one state, on top of
  what the rest of the stack uses.
  - **Dockge or the command line:** add `COMPOSE_PROFILES=routing` to
    the stack's environment and redeploy.
  - **TrueNAS ("Install via YAML"):** the app has no environment box
    that Compose reads for this, so delete the line
    `profiles: ["routing"]` under `routing:` in the file, then save.
    Do it again each time you paste a new copy of the file. **This
    step is not yet tested on TrueNAS.** The same stack was tested with
    `COMPOSE_PROFILES=routing` on Docker Desktop.

  Then open **Admin -> Travel time**, pick the regions you want, and
  build. Nothing is downloaded or built until you do that, and the
  mode stays hidden until the data is built. More than one state needs
  more memory: set `ROUTING_MEM_LIMIT` (for example `4g` for about
  860 MB of map extracts), and raise `ROUTING_MAX_EXTRACT_BYTES` (1 GiB
  of downloads by default) if a build is refused. On a locked admin
  page, set `ROUTING_REGIONS` to Geofabrik ids such as
  `us/west-virginia`. To turn it off, remove the setting (or put the
  `profiles` line back), then **stop the stack and start it again** (in
  Dockge, Down then Start; on the command line, `docker compose down`
  then `docker compose up -d`), or remove the `routing` container. A
  redeploy alone leaves the running routing container in place, because
  Compose does not treat a service in an inactive profile as left over.
  Whether Dockge's own redeploy button does the same is not tested. The
  built data stays in the `routing-data` volume.
- `METRICS_TOKEN` turns on Prometheus metrics at `portal-api:4000/metrics`
  for a Prometheus on the stack's network
  (docs/operations/metrics.md).

Links in email use the address in the bootstrap log.

## What this stack does not do

- It speaks plain HTTP on your LAN. There is no certificate warning.
  That is the default, and it stays that way. Do not publish ports
  8080 or 8900 to the internet. For a phone or a laptop that is not
  on that LAN, use Tailscale HTTPS above. If you set
  `GRATIS_TLS: internal` without Tailscale's certificate, Caddy
  makes a private certificate and the browser warns until you trust
  that certificate.
- The sign-in page uses Keycloak's own theme.
- One API container and one Chromium. `GRATIS_ANALYSIS` at the top
  of the file defaults to `on`, which runs lidar and terrain
  processing and needs about 2.5 GB of RAM plus scratch disk. Set
  it to `off` on a small box. The portal then answers those requests
  with 503.
- Chromium (printing and map books) gets 1536 MB of memory, a ceiling
  and not a reservation. A map book of 240 pages with light imagery
  peaked at about 1.1 GB. A book of very heavy imagery pages can come
  closer: set `CHROMIUM_MEM_LIMIT` (for example `2g`) if a book fails
  partway.
- pg_tileserv is not in this file. The portal draws its own vector
  tiles on the API. Nothing in the app calls pg_tileserv, so maps
  do not need it.
- Admin backups are written to a Docker volume (`portal-api-backups`)
  so they survive recreating the API container. An archive restores
  only on this same install. See [deployment.md](./deployment.md).
- The sign-in address is the one printed on first start, until you
  set `GRATIS_BASE_URL` and restart. That restart updates Keycloak
  in place. Keep the volumes. `GRATIS_HTTP_PORT` at the top of the
  file is how you move the web port. Change it before the first
  successful start, or set `GRATIS_BASE_URL` to the same host with
  the new port and restart.
- The Keycloak master realm and its admin API are not reachable
  from the browser.

Passwords are random for each install. They are stored on the
Docker volume named `boot`. The portal admin password is printed
once, on the first start, and then only lives in Keycloak after you
change it. Keep `boot` and the database volume when you are only
updating the stack.

A later release can add a secret. The bootstrap adds it to the
`boot` volume on the next start with the current compose file, and
keeps every existing one. `GRATIS_SIGNING_SECRET`, which signs ArcGIS
Pro and QGIS sign-ins, arrived this way. Those apps ask to sign in
again once after it is added.

If you forgot the portal password, do not delete volumes. Deleting
`pgdata` or `miniodata` erases the maps and files. Deleting `boot`
creates new secrets and the old database can no longer sign in or
decrypt stored credentials. Reset the existing user instead.

From a checkout of this repository, on the NAS host:

```bash
GG_KEYCLOAK_CONTAINER=<keycloak container name> \
  ./infra/reset-portal-password.sh admin
```

The container name is the one `docker ps` shows for Keycloak, often
`gratis-gis-keycloak-1`. The script prints a new password once. It
uses `kcadm` inside that container. It does not publish the Keycloak
master realm, and it does not delete data. Then sign in and change
the password.

A paste-only install can copy `infra/reset-portal-password.sh` from
the same GratisGIS version the stack is running and run that command
next to the Docker engine.

## Updates

Admins open **Updates** in the admin section. The page shows the
version that is running, the version that is available, and the
changelog, including any line that starts with `Breaking:`. It does
not change the install.

The first step is **Create backup**. The archive stays on the
`portal-api-backups` volume if the API container is recreated, and
the page links to the download. An archive restores only on this
install.

When the compose file itself is out of date, copy the new
`docker-compose.nas.yml` for your channel, paste it over the app
(TrueNAS Edit, or the Dockge stack), and Save. When only the images are
newer, Stop then Start the app in TrueNAS, or click Update in
Dockge.

**Replace the whole file, then put your own values back.** Do not try
to merge the new file into the old one line by line. Select everything
in the editor, paste the new file over it, and then set again only the
values you had changed in your old file. Copy them from your old file
before you paste, because the editor will no longer show them. The ones
people change are:

- `GRATIS_BASE_URL`: the address you open the portal at, for example
  `http://192.168.1.20:8080`.
- `GRATIS_S3_URL`: only if you set it before (uploads and photos).
- `GRATIS_HTTP_PORT` and `GRATIS_S3_PORT`: only if they are not 8080
  and 8900.
- `GG_IMAGE_TAG`: `edge`, `latest` or a pinned version such as
  `v2.0.0`. Missing from the new file means `edge`.
- Any other `GRATIS_...` line from the "Optional settings" section that
  you had turned on.

Your data is not in the compose file. It lives in the Docker volumes,
which pasting a new file keeps. The version shown under About in the
portal comes from the images, not the file: after a release, an
`edge` install shows a version such as `v2.0.0-3-gabc1234` until the
next update, and `GG_IMAGE_TAG=latest` or `v2.0.0` shows the release
name exactly.

`edge` is the default image channel and tracks `main`. A commit
reaches `edge` only after CI and the security checks pass on it. For the
newest stable release, set `GG_IMAGE_TAG=latest` before the first
start, or in Dockge's env box. A tag such as `v1.2.3` pins that
release.

Set `UPDATE_CHECK=off` to stop the page from calling GitHub.

### Safe updates: copy first, restore if it goes wrong

TrueNAS and Dockge update an app from a pasted compose file, with no
checkout of the code, so the one-command `upgrade.sh` from the server
stack cannot run here. What you can have is the same safety copy as one
command, run in the TrueNAS shell (System, Shell, or SSH). For releases
that change the database, such as 2.0, do this every time. The Admin
Backup archive is not a way back from 2.0 (see the 2.0 upgrade guide).

1. `nas-snapshot.sh` is not installed on the NAS and is not inside the
   GratisGIS containers, so typing `nas-snapshot.sh` gives "command not
   found". Open the TrueNAS shell (System, Shell, or SSH), go to a
   folder you can write to, such as a dataset under `/mnt`, and download
   two small files from the same release as your compose file (use
   your own version in place of `v2.0.0`):

   ```bash
   sudo -i
   mkdir -p /mnt/tank/gratis-backups
   cd /mnt/tank/gratis-backups
   B=https://raw.githubusercontent.com/palavido-dev/gratis-gis/v2.0.0/infra
   curl -fsSLO $B/nas-snapshot.sh && curl -fsSLO $B/lib-upgrade.sh
   ```

   `tank` is the example pool name; use the name of your own pool
   (Storage in the TrueNAS screen shows it). Both files must sit in the
   same folder. You run the script with
   `sudo bash nas-snapshot.sh ...` (the commands below), never by
   typing its name alone.

2. **Stop** the app (TrueNAS: Stop. Dockge: Stop). The copy has to be
   taken with it stopped.
3. Copy the data to a folder on another dataset or disk if you can:

   ```bash
   sudo bash nas-snapshot.sh backup --dir /mnt/tank/gratis-backups
   ```

   It says how much space it needs, copies `boot` (your generated
   passwords), the database, the stored files, the backup archives and
   the certificates, and reads each copy back. It refuses to run while
   the app is up, deletes a copy that did not finish, and only a copy that
   finished can be restored.
4. Update as usual: paste the new compose file and start the app.
5. If it does not come up, or you want to go back: stop the app, then

   ```bash
   sudo bash nas-snapshot.sh restore --dir /mnt/tank/gratis-backups/pre-update-<date>
   ```

   Then paste the compose file of your **old** version, with
   `GG_IMAGE_TAG` set to the old version (for example `v1.7.0`), and
   start the app. Anything saved since the copy was made is lost.

A ZFS snapshot of the dataset that holds the app's Docker volumes can
serve the same purpose on TrueNAS, but we have not tested restoring from
one, so the steps are not written here. The script has not been run on a
real NAS yet; if it fails on yours, tell us what it printed.


## Showcase dashboards

On the items page, **Load showcase dashboards** adds the storm
events dashboard, the water-quality dashboard, and Elkins in 3D.
It keeps the items you already have. Lidar processing has to be
`on` (the default) if you later derive a new hillshade. The
buildings in Elkins in 3D already carry their heights. See
[sample-data.md](./sample-data.md).

## Updating

Paste the new file over the same app and start it again. Pasting
keeps every existing volume. Compose creates any volume the new file
adds, empty, on the next start.

Compose file revision 2 adds the `gg-staging` volume that
portal-api and portal-worker share. On revision 1, creating a data
layer from a file left the layer empty with "Source file expired
before the import started". The Updates page says the compose file
is out of date until you paste the current revision. No data moves.

Revision 3 passes the optional settings (see Optional settings
above) to the containers, uses the portal address in email links,
and leaves scheduled jobs to portal-api.

Keep the volumes when the first start never became healthy (Keycloak waiting,
Silo exiting). The saved passwords stay, and Keycloak imports the
realm on the first start that succeeds.

Keep the volumes when the Users page says Keycloak returned 403.
The next start grants the API's service account the roles that page
needs. Do not delete `pgdata`, `miniodata`, or `boot`. Leave
`quay.io/keycloak/keycloak:26.8.2` as the Keycloak image. If you
changed that image to `latest`, set it back to `26.8.2` before the
restart only when that volume has not already been migrated by a
newer Keycloak.

A changed sign-in address does not need new volumes. Keep `boot`,
`pgdata`, and `miniodata`. Delete those volumes only when you mean
to throw the portal away and start empty. That is not a password
reset. In Dockge the volumes are `boot`, `pgdata`, `miniodata`,
`caddy-data`, `portal-api-backups`, `pointcloud-scratch`, and
`gg-staging`. `portal-api-backups` holds admin backup archives, so
delete it too when you start empty. In TrueNAS, deleting the app with its volumes does the
same thing.
