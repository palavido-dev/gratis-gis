# Upgrading between releases

This guide is for self-hosters running the single-host Docker Compose
stack from a git checkout, as installed by `infra/install.sh` or the
manual flow in [deployment.md](./deployment.md). Starting with v0.9.0,
releases are git tags named `vX.Y.Z`, listed in
[CHANGELOG.md](../CHANGELOG.md) and on the GitHub releases page.

From v1.0.0 onward, semantic versioning applies: breaking changes
only in major releases. Each breaking change is called out in its
changelog section with a line starting `Breaking:`. Read the section
for the release you are moving to before you start. The policy is in
[VERSIONING.md](./VERSIONING.md).

## 1. Back up first

Before any upgrade:

1. In the portal, open the admin area's Backup page and create a
   backup archive (database plus uploaded files). Download it off the
   host.
2. Keep a copy of `infra/.env.prod` somewhere safe.
   `CREDENTIAL_ENCRYPTION_KEY` cannot simply be replaced without losing
   encrypted credentials. To change it, follow
   [secret-rotation.md](./operations/secret-rotation.md).
3. Required for 2.0 and any release whose notes say so, optional otherwise: stop the stack and
   snapshot the PostgreSQL and MinIO Docker volumes at the host level.
   `./infra/upgrade.sh` does this for you on every upgrade.

See the Backups section of [deployment.md](./deployment.md) for
details on both backup surfaces. If a restore fails and the portal
stays in maintenance mode, follow "When a restore fails" in that
guide. `infra/restore-maintenance.sh` will not clear the flag while
the portal tables are missing.

## 2. Upgrade

The easiest way is one command. It stops the site, copies the database
and stored files to a safety folder, installs the new version, checks it,
and puts the safety copy back by itself if the check fails:

```bash
cd /opt/gratis-gis
./infra/upgrade.sh              # newest release
./infra/upgrade.sh 2.0.0        # a specific release
./infra/upgrade.sh --check      # look first, change nothing
```

Before it changes anything the script works out how much disk the new version needs: the unpacked size of the new images (their download sizes are read from the registry, times five with Docker's containerd image store and times four otherwise), any other image that changes, such as Keycloak, the database image if it is rebuilt here, and a 2 GB margin, plus the safety copy. It never wants less than 20 GB for the images, which is also the figure when the sizes cannot be read (it then says so) and when you build on the server with `GG_BUILD_ON_BOX=1`. It prints what it found, for the safety copy and for the images. If there is less free, it offers to clear Docker's build cache, and otherwise stops before changing anything. It never deletes images, volumes or data by itself; if the disk is full it tells you what to clear (`docker system df` shows what takes the space).

An install from before this script existed (every 1.7 install) can fetch it:
`curl -fsSL https://raw.githubusercontent.com/palavido-dev/gratis-gis/vX.Y.Z/infra/upgrade.sh | sudo bash -s -- X.Y.Z`, with the release you are moving to in place of X.Y.Z (always a release tag, never `main`, so the script is the one that was tested with that release). To undo
an upgrade later: `sudo GRATIS_DIR=/opt/gratis-gis bash /var/backups/gratisgis/pre-upgrade-<date>/upgrade.sh --rollback <that folder>` (the script prints this line, filled in, when it finishes).
The rest of this section is what `deploy.sh` does, which `upgrade.sh`
runs for you, and what to use if you want only the install step:

```bash
cd /opt/gratis-gis
./infra/deploy.sh
```

A NAS install that was pasted from `infra/docker-compose.nas.yml`
does not use this script. An admin opens **Updates**. That page
shows the running version, the available version, the changelog
(including lines that start with `Breaking:`), and the steps for
this install. Take the backup it offers first. If the compose file
is out of date, paste the new `docker-compose.nas.yml`. If only the
images moved, Stop then Start in TrueNAS, or click Update in
Dockge. The passwords live on the `boot` volume and are kept.
Details are in [truenas.md](./truenas.md).

The deploy script takes the shared deploy lock, fetches from origin
(tags included), resolves the target ref, hard-resets the checkout to
it, echoes which ref and commit it is deploying, rebuilds the images,
and rolls the stack. Run one deploy at a time and let it finish; the
lock makes a second concurrent run exit early.

Ref resolution:

- Default: the newest stable release tag (`vX.Y.Z`). Pre-release tags
  such as `v1.0.0-rc.1` are never picked automatically.
- `GG_REF` overrides the default with any tag, branch, or commit sha:

```bash
GG_REF=v0.9.0 ./infra/deploy.sh   # pin an exact release
GG_REF=main ./infra/deploy.sh     # old behavior: track main
```

- If the repository has no release tags yet, the script warns and
  falls back to `main`.

Signed releases: every release tag has a signed manifest of its image
digests (`release-manifest.json` and its `.sigstore.json` bundle, both
on the GitHub release). For a release tag, `deploy.sh` downloads them,
checks the signature with `cosign` (it must come from this repository's
publish workflow for that exact tag and commit), and pulls the images
by the digests in the manifest. If the check fails, it stops before
pulling anything, and puts the checkout back on the commit the running
stack came from. A commit that is not a release (for example
`GG_REF=main`) has no manifest and is pulled by its `sha-` tag as
before. The database image is built on the server and is not covered.

What the check needs from the server, nothing to install by hand:

- Docker and Python 3, which the installer already requires. If the
  server has no `cosign` of its own, the check runs a cosign image
  pinned by digest (`ghcr.io/sigstore/cosign/cosign`), pulled the
  first time.
- Outbound HTTPS to `github.com` (the release files),
  `tuf-repo-cdn.sigstore.dev` and `rekor.sigstore.dev` (the signature
  services), and `ghcr.io`. A firewall that blocks the signature
  services makes the check fail with cosign's own error shown.

How to check a release by hand, and to download its SBOMs, is in
[verifying-releases.md](./verifying-releases.md).

Settings:

- `GG_VERIFY_RELEASE=0` skips the check and pulls by tag, for an
  install that cannot reach the signature services.
- `GG_IMAGE_REGISTRY` points the pull at a mirror. The digests stay
  the same, so the mirror must keep them (for example `skopeo copy`
  or registry replication) and the signature is still checked.
- `GG_MANIFEST_DIR` reads the two manifest files from a directory
  instead of downloading them, for an install with no route to GitHub.
- `GG_COSIGN_IMAGE` replaces the pinned cosign image, for example with
  one in a mirrored registry.

To see which releases exist, check the GitHub releases page, or run
`git fetch origin` followed by `git tag -l 'v*'` in the checkout.

Skipping releases (for example v0.9.0 straight to v0.11.0) is
supported: migrations apply in order regardless of which tags you
stopped at. Still read every skipped release's changelog section.

## 3. How migrations run

There is no separate migration step; the deploy applies pending
database migrations automatically. Mechanically:

- The production compose file (`infra/docker-compose.prod.yml`)
  defines a one-shot `portal-migrate` service that runs
  `prisma migrate deploy` against the database and exits. The API
  replicas and workers declare a dependency on it completing
  successfully, and they skip their own migration pass
  (`SKIP_MIGRATE=true`), so pending migrations apply exactly once per
  deploy.
- As a fallback for setups without the one-shot service, the
  portal-api container entrypoint
  (`apps/portal-api/docker-entrypoint.sh`) applies migrations itself
  at boot whenever `SKIP_MIGRATE` is unset.

A failed migration aborts the boot: the migrate container exits
nonzero and the API containers never start, which surfaces in
`docker compose ps` and the log tail the deploy script prints. That is
deliberate; a crash loop is easier to see than a silently
half-migrated schema.

Migrations are forward-only. Down migrations are not provided.

### Release-specific steps

Most releases need nothing beyond `deploy.sh`. The exceptions:

**From v1.7 to v2.0.** See [upgrades/1.7-to-2.0.md](./upgrades/1.7-to-2.0.md):
backup, the Postgres restart, new settings and how to
turn on travel time.

**Keycloak's own account page is switched off for users.** `deploy.sh`
(and a NAS on its next start) now takes the `manage-account` role off
the realm's default role and `manage-account-links` off that role, once,
using the Keycloak master admin. This lets the portal's Keycloak account
stay narrow (it is not given `manage-clients`) and closes the one way a
password session could link a provider identity to its own account.
People no longer open Keycloak's account console. Anyone who signs in
with a portal password now changes their password and sets up an
authenticator app from the portal's own Profile page ("Change password"
and "Set up an authenticator app", shown only to password sign-ins; the
change-password page also offers to sign out other devices). "Forgot
password" still works where the install can send mail; without mail, an
admin sends the update-password action from Admin > Users. The account
console's list of a person's own sessions is not replaced. The same step adds the `idp_alias` and `idp_groups` claims to the portal,
field-app, Esri and QGIS clients, so Admin > Sign-in can save a group to
role mapping and turn on "Require your identity provider" without a 403.
Nothing to do by hand. If `deploy.sh` could not run it, `infra/doctor.sh`
says which part is missing and prints the command, and the Admin page
names `./infra/deploy.sh` instead of showing a bare 403. A person who
holds either role directly (not through the default role) is listed by
the step so an admin can remove it.

**Form photos on the map path get attachment rows (#1135).** Photos
taken in a form on the map used to live only inside the feature's
attributes. From this release they are also listed as attachments, so
they count in storage totals, appear in the layer's attachment list and
download-all zip, and are no longer invisible to cleanup. New saves do
this by themselves. Photos saved earlier are registered once, in the
background, a few minutes after the first start on the new version;
nothing needs doing. To check or repeat it, run
`node dist/operator/operator.cli.js photos:register` (a dry run that
counts what is missing), then add `--apply`. Nothing in storage is
moved or deleted. Set `FORM_PHOTO_BACKFILL=off` to stop the background
run.

**ArcGIS Pro and QGIS sign-in secret (`GRATIS_SIGNING_SECRET`).**
Nothing to do by hand. `deploy.sh` adds the secret to `infra/.env.prod`,
and a NAS adds it on the next start with the current compose file.
Anyone signed in from ArcGIS Pro or QGIS is asked to sign in again once.
Until the secret is added, the API keeps signing with the MinIO secret
and logs a warning.

**The first release after v1.6.1: Postgres base image moved to Debian
trixie (#748).** The Postgres image is now `postgis/postgis:17-3.6`
instead of `17-3.5`. The Postgres major stays 17, so the existing data
volume opens as it is: no dump and restore. Two things change under
it, and both are handled when the API starts:

- glibc moves from 2.31 to 2.41, and text indexes are sorted by
  glibc's rules. On the first start, portal-api rebuilds the indexes of
  every database whose collation version changed and records the new
  version, before it applies migrations. You will see
  `[collation] collation version changed in gratisgis: rebuilding its
  indexes` in the log of `portal-migrate` (VPS) or `portal-api` (NAS).
  On the demo (about 330 MB) the rebuild took 6 seconds. Expect longer
  on a large install; the API is not up until it finishes.
- PostGIS moves from 3.5 to 3.6. The same step runs
  `postgis_extensions_upgrade()`.

Take a backup first (section 1). Nothing else is needed.

If that step fails, the API does not start, and the log says
`[collation] FAILED`. The likely cause is a unique index that, under the
new sort rules, sees two values as equal. Postgres names the index and
the value. Fix or remove the duplicate row with `psql`, then restart
the API, and the step runs again.

Rolling back to an earlier release after this step has run: the
databases now record glibc 2.41, and the old image runs 2.31. Restore
the backup you took first, or run the same rebuild by hand on the old
image, as the superuser, for each database (`gratisgis`, `keycloak`,
`postgres`, `template1`, `template_postgis`):

```bash
psql -U gratisgis -d <db> -c 'REINDEX DATABASE <db>' \
  -c 'ALTER DATABASE <db> REFRESH COLLATION VERSION'
```

For a local development database (`infra/docker-compose.yml`), the
API runs on the host and does not rebuild anything. After pulling and
rebuilding the Postgres image, run the same two commands against the
`gratis-gis-postgres` container, or reset the dev database.

**v0.9.118 Postgres 18 image (do not deploy onto an existing PG17
volume).** The tip briefly pointed `infra/postgres` at PostGIS 18 and
moved the compose mount to `/var/lib/postgresql`. Existing installs
still store a PG17 cluster at the volume root. Booting the PG18 image
against that volume fails with the docker-library "data in
/var/lib/postgresql" error and takes the stack down. v0.9.119 restores
PG17 and the `/var/lib/postgresql/data` mount. The deliberate upgrade
is [upgrades/postgres-18.md](./upgrades/postgres-18.md) (Postgres 18,
PostGIS 3.6, dump/restore for Compose and for TrueNAS or Dockge). It
is a plan. No current release flips the image or the mount, and
Dependabot ignores major `postgis/postgis` bumps so a tag change does
not land on its own.

**v0.9.107 or later, on an install created before it.** The
production compose file preloads `pg_stat_statements` so slow
queries can be read off the server, and `infra/init-prod-db.sql`
creates the extension in the application database. That init script
runs only on a fresh data directory, so an existing database gets the
library loaded but never gets the extension created, and the
`pg_stat_statements` view is absent. Prisma migrations do not create
it either. After the deploy has restarted Postgres, run this once from
the checkout, as the database superuser (the compose stack's
`POSTGRES_USER`, `gratisgis` by default):

```bash
cd /opt/gratis-gis
docker compose -f infra/docker-compose.prod.yml --env-file infra/.env.prod \
  exec postgres psql -U gratisgis -d gratisgis \
  -c 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements;'
```

Substitute your `POSTGRES_USER` and `POSTGRES_DB` if you changed them
in `infra/.env.prod`. Nothing in the application depends on the view,
so skipping this loses only the per-query timing; it is safe to run
at any later time.

## 4. Rollback

Two situations, depending on whether the new release's migrations ran.

**The new release did not migrate the schema** (the release notes list
no migrations, or the deploy failed before `portal-migrate` ran):
redeploy the previous tag and you are done.

```bash
GG_REF=v0.9.0 ./infra/deploy.sh
```

**The new release migrated the schema**: because down migrations are
not provided, rolling back the code is not enough; you also have to
restore the data. In order:

1. Redeploy the previous tag with `GG_REF` as above. The older
   release may fail to boot against the newer schema, or boot and
   misbehave; either way, do the restore step.
2. Restore the backup you took before the upgrade. The admin Backup
   page can preview and restore an archive (this is destructive and
   asks for confirmation), or restore the host-level volume snapshots
   if you took those. Exception: for v2.0, only the volume snapshot
   is known to work, because 1.7 cannot start on a database whose
   PostGIS is 3.7. Follow the order in
   [upgrades/1.7-to-2.0.md](./upgrades/1.7-to-2.0.md).

Anything written between the upgrade and the restore is lost with the
restore. If users worked on the new release before you decided to roll
back, export what they need first.

**Credentials saved after the upgrade.** From the release that added
`CREDENTIAL_ENCRYPTION_KEY_PREVIOUS`, stored credentials (saved service
connections, AI provider keys, the SMTP password and the OpenAddresses
token) are written in a new format that older releases cannot read. If
you redeploy an older tag without restoring a backup, every credential
saved or changed since the upgrade, and all of them after a key
rotation, reads as missing and has to be entered again. A restored
backup from before the upgrade brings back the old format, so it is not
affected.

**Service accounts.** Rolling back to a release before service accounts
(added in the release after 2.7.3) removes them: the older release does
not know they have no Keycloak login, so its next Keycloak sync marks
them as removed. Their keys stop working with them. After you roll
forward again, Admin, Service accounts lists them under "Removed by an
older version" with a Restore button. Keys that were revoked before the
rollback stay revoked; a restore from a backup can bring back keys that
were revoked after it, so revoke those again.

When a rollback keeps failing, or you are unsure whether the schema
moved, open an issue with the output of `./infra/doctor.sh` and the
deploy log rather than experimenting on the production database.
