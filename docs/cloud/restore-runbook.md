# Restore runbook: database point-in-time recovery

> **Status: tested, with gaps.** Backup and restore passed the local proof
> ([pitr-test-plan.md](pitr-test-plan.md) part B, 2026-11-29) and then a
> staging run against a real Backblaze B2 test bucket and a second throwaway
> server (part C, 2026-12-07 to 12-08). Not yet shown: the missing-objects
> steps on B2 (run on a local S3 store only), a user signing in on the
> restored server, a restore of a database holding real data (the staging
> database was empty, so row counts matched trivially), and the monthly
> drill (part D) has not run. Results and limits are in
> [part E of the test plan](pitr-test-plan.md#e-results).
>
> **Do not rely on this for production data until the open items in part E
> have passed.**

RB-18 stage 1. Design: [backup-design.md](backup-design.md).

All commands run on the server, as root, from `/opt/gratis-gis`.
Times are UTC. Each restore brings back the **whole cluster**: the
portal database and the Keycloak database together.

## Before you start

- [ ] Decide what you need:
  - **Latest**: the server or the data volume is lost or broken, the
    data itself was fine. Go to A (same server) or C (new server).
  - **A time**: something wrote bad data or deleted data (bad
    import, wrong delete, bug). Go to B.
- [ ] For a time: pick the last good minute. Look at the portal's audit
  log and `docker logs` for when the bad change started. Pick a time a
  minute or two before it. Write it as `2026-11-24 14:05:00+00`.
- [ ] Have from the password manager: the **backup passphrase**
  ("GratisGIS backup passphrase"). For C, also the sealed recovery
  bundle key and `infra/.env.prod` (see `infra/recovery/README.md`).
- [ ] Tell the client(s) the portal is going down for a restore and
  roughly how long (use the last drill's measured time).
- [ ] Image must match: Postgres 17, `postgis/postgis:17-3.6`, built
  from `infra/postgres/Dockerfile` at the same release as the backup,
  with pgBackRest 2.59.3 or newer. A different Postgres major version
  cannot read the backup.

## A. Restore to latest, same server

Use when the data volume is damaged and the server is otherwise fine.

```sh
cd /opt/gratis-gis
infra/pitr-status.sh            # note the last archived WAL
infra/pitr-restore.sh --confirm-project gratis-gis-prod --latest
```

If the running database is already gone, the script cannot send its
last WAL and stops. Add `--accept-unarchived`: whatever was not
archived is lost anyway.

Then follow "After every restore" below.

## B. Restore to a time, same server

```sh
cd /opt/gratis-gis
infra/pitr-restore.sh --confirm-project gratis-gis-prod \
  --time '2026-11-24 14:05:00+00'
```

What the script does:

1. Refuses a time without a zone, in the future, or more than 14
   days back.
2. Prints a warning box and waits for you to type
   `RESTORE 2026-11-24 14:05:00+00` exactly.
3. Switches to a new WAL file and waits until every WAL file has
   reached the repository (bucket or container), so the writes after your target time are kept
   in the repository (needed to undo, below).
4. Stops the whole stack (`docker compose stop`).
5. Runs `pgbackrest --delta --type=time --target=... --target-action=pause restore`
   in a one-off container on the same data volume.
6. Starts postgres alone and waits until replay reaches the target
   (up to 4 hours, progress every minute).
7. Prints quick checks (migrations, newest change, PostGIS, Keycloak
   users) and stops. The database is **paused at the target,
   read-only**, and the rest of the stack is still stopped.

Pausing is the default (owner decision, 2026-11-23). To open for
writes at once, without inspecting, add `--promote`. Use that only
when the target was already checked, for example on a second try.

### Inspect before opening

While paused, nothing can write, and choosing another time costs
nothing. Open a read-only session:

```sh
docker exec -it gratis-gis-prod-postgres psql -U gratisgis gratisgis
```

Check, in this order:

1. **Where it stopped.**
   `SELECT pg_is_in_recovery(), pg_get_wal_replay_pause_state(), pg_last_xact_replay_timestamp();`
   Expect `t`, `paused`, and a timestamp at or just before your target.
2. **The bad change is gone.** Look for the rows, layer or
   organization the incident was about. For a bad import, the import's
   item or row count from before it ran.
3. **The good data just before it is there.** The newest edits you
   expect to keep:
   `SELECT max(updated_at) FROM item;`
   It should be a little before the target, not hours before.
4. **Sign-in data.** `\c keycloak` then
   `SELECT count(*) FROM user_entity;` is not 0, and recently added
   users you expect are there (`SELECT username FROM user_entity ORDER BY created_timestamp DESC LIMIT 5;`).

Then either:

- **Right: open for writes.** This ends recovery and starts a new
  timeline. It cannot be paused again afterwards.
  ```sh
  docker exec -u postgres gratis-gis-prod-postgres \
    psql -U gratisgis -d postgres -c 'SELECT pg_wal_replay_resume()'
  # within a few seconds:
  docker exec -u postgres gratis-gis-prod-postgres \
    psql -At -U gratisgis -d postgres -c 'SELECT pg_is_in_recovery()'   # f
  # optional, once it says f: see below
  docker exec -u postgres gratis-gis-prod-postgres \
    psql -At -U gratisgis -d postgres -c 'SELECT pg_reload_conf()'       # t
  ```
  Without a reload, Postgres ignores `archive_timeout` for 5 minutes
  after opening. The postgres healthcheck in the overlay reloads within
  a few seconds, so the last command only makes sure of it.
  Then go to "After every restore".
- **Wrong: pick another time.** Run `infra/pitr-restore.sh` again with
  a different `--time`. Nothing was written, so nothing is lost.

Do not start the rest of the stack while paused: the portal cannot
write and its startup migrations would fail.

`--latest` (parts A and C) does not pause. PostgreSQL has no stopping
point without a target, so it replays all WAL and opens for writes.

### Undo a restore to a time

The writes after the target are still in the repository on the old
timeline for 14 days. To go back to how things were just before the
restore, restore from a backup taken **before** the target and follow
the old timeline to its end:

```sh
docker exec -u postgres gratis-gis-prod-postgres pgbackrest --stanza=gratisgis info
# pick the label of the newest backup older than the target, e.g. 20261122-021500F
docker compose -f infra/docker-compose.prod.yml -f infra/docker-compose.pitr.yml \
  --env-file infra/.env.prod stop
docker compose -f infra/docker-compose.prod.yml -f infra/docker-compose.pitr.yml \
  --env-file infra/.env.prod run --rm --no-deps -T -u postgres \
  --entrypoint pgbackrest postgres --stanza=gratisgis --delta \
  --set=20261122-021500F --target-timeline=1 restore
```

(`--target-timeline` is the timeline number the database was on before
the restore; the restore script prints the new one.) Then start
postgres and follow "After every restore".

## C. Restore onto a new server

Use when the server is lost. D12: expect hours, not minutes.

1. **Make sure the old server cannot write.** If it might still be
   running, power it off at the provider. Two servers archiving into
   one repository corrupt the WAL history. If you cannot reach it,
   delete its B2 application key in the B2 console and make a new key
   for the new server.
2. Create the server and install Docker (`infra/install.sh --check`
   lists what is missing). Clone the repository at the **same
   release** to `/opt/gratis-gis`.
3. Put back the secrets: `infra/.env.prod` and the credential key
   from the sealed recovery bundle (`infra/recovery/README.md`).
4. Create `infra/.env.pitr` from `infra/pitr/pitr.env.example` (S3 or
   B2: bucket, endpoint, region, the server key, or the new key from
   step 1) or from `infra/pitr/pitr.env.azure.example` (Azure Blob:
   storage account, container, and either the new VM's managed
   identity, which needs the Storage Blob Data Contributor role on the
   container first, or a key or SAS token), plus the backup passphrase
   from the password manager. `chmod 600 infra/.env.pitr`.
5. Build the database image, and only that one, without starting anything.
   It is the one image the release does not publish (it adds pgBackRest
   to the database image). The other images are pulled by `deploy.sh` in
   "After every restore"; do not build them from source, that takes about
   half an hour on a small VM.
   ```sh
   export GG_PG_INPUTS="$(cat infra/postgres/Dockerfile infra/init-prod-db.sql infra/init-prod-db.sh | sha256sum | cut -c1-16)"
   docker compose -f infra/docker-compose.prod.yml -f infra/docker-compose.pitr.yml \
     --env-file infra/.env.prod build postgres
   ```
   (The exported line labels the image the way `deploy.sh` does, so the
   deploy later sees it is current and leaves the database running.) Do
   **not** run `deploy.sh` yet: it would start a new empty database.
6. Restore. The script asks you to type `RESTORE LATEST`; from a script
   pass the same words as `--confirm-phrase 'RESTORE LATEST'`.
   ```sh
   infra/pitr-restore.sh --confirm-project gratis-gis-prod --latest --new-server
   ```
   On Azure with the metadata guard, the restore runs from a container
   that takes the database container's name for the length of the restore,
   so it can reach the backup storage with the VM's managed identity; the
   guard allows nothing else and drops the address again right after.
   If the restore is interrupted (the session drops, or you stop it), the
   one-off container may still be running under the database container's
   name. Run `docker rm -f gratis-gis-prod-postgres`, then the script again;
   it also does this itself at the start of a restore. Until it is removed,
   the metadata guard keeps allowing that container's address.
   The script also creates the stack's pinned networks before the
   one-off run, so starting the stack afterwards does not fail with an
   address overlap.
7. Point DNS at the new server (Caddy gets certificates on start).
8. Follow "After every restore".

## After every restore

1. **Read the quick checks** the script printed. For a time restore
   you have done the inspection above and opened the database:
   - timeline went up by one (for a time restore);
   - migrations applied matches the release you expect;
   - newest item change is just before your target (time restore) or
     a few minutes before the loss (latest);
   - PostGIS answers;
   - Keycloak users is not 0.
   - **Revoked service account keys.** A restore to an earlier moment
     brings back every key revoked after that moment. Service account keys
     never stop for lack of a sign-in, so a key revoked because it leaked
     works again. Open Admin, Service accounts, and revoke again any key
     revoked after the backup time (the audit log lists them under
     "service key").
2. **More checks**:
   ```sh
   docker exec -it gratis-gis-prod-postgres psql -U gratisgis gratisgis
   ```
   ```sql
   SELECT count(*) FROM "organization";
   SELECT count(*) FROM "item";
   SELECT ST_AsText(ST_Buffer(ST_MakePoint(0,0), 1));   -- PostGIS works
   SELECT name FROM pg_available_extensions WHERE installed_version IS NOT NULL;
   SHOW shared_preload_libraries;      -- must list pg_stat_statements
   SHOW archive_mode;                  -- on (except on a drill server)
   ```
3. **Pause destructive housekeeping.** If an admin housekeeping
   schedule includes the orphaned-uploads purge, pause it for 14 days.
   Files uploaded after the target look like orphans now, and you may
   want them back.
4. **Start the stack**: `infra/deploy.sh` (it keeps the overlay because
   `infra/.env.pitr` exists).
5. **Sign in** as a normal user and as an admin. Open a map with
   layers. Open an item with attachments.
6. **Replay deleted-organization tombstones.**
   > **PLACEHOLDER (RB-21).** Organizations deleted after the restore
   > target come back with the database. RB-21 adds a script that
   > re-applies those deletions from the tombstone log kept outside
   > the database. Until RB-21 lands: check the operator's list of
   > organizations deleted in the last 14 days and delete any that
   > reappeared, before telling anyone the portal is back. Do not
   > skip this: a customer who left must not reappear.
7. **Missing objects** (below).
8. **New full backup**, so the next restore does not have to replay
   across the timeline switch:
   ```sh
   infra/pitr-backup.sh full
   infra/pitr-status.sh
   ```
9. **Tell people**: the client(s) in writing, with the restore time
   and what was lost (writes after the target, or after the last
   archived WAL). Update the status page.
10. **Record** the measured restore time in the drill log. It is the
    real recovery time.

## Missing objects

If the install has the hourly file copy ([file-backup.md](file-backup.md)),
use it: `infra/files-restore.sh --list-store`, then
`infra/pitr-missing-objects.sh`, then `infra/files-restore.sh --missing`.
The steps and what to do when a key is in neither place are in
[file-backup.md, Restore](file-backup.md#restore). The rest of this
section is for a file bucket with versioning (such as Backblaze B2) and no
file copy.

Files deleted after the restore target are hidden in the bucket, not
gone, for 14 days (bucket lifecycle `daysFromHidingToDeleting=14`).

1. List every key in the portal's file bucket, one per line. Either:
   ```sh
   # aws CLI (any S3-compatible endpoint)
   aws s3api list-objects-v2 --bucket <files-bucket> \
     --endpoint-url https://<s3-endpoint> --query 'Contents[].Key' \
     --output text | tr '\t' '\n' > /root/bucket-keys.txt
   # or rclone, with a remote named files
   rclone lsf -R --files-only files:<files-bucket> > /root/bucket-keys.txt
   ```
   For the local MinIO of a self-hosted stack, use the same commands
   against `http://localhost:9000` (or the MinIO port in your setup).
2. Compare with what the restored database refers to:
   ```sh
   infra/pitr-missing-objects.sh --bucket-list /root/bucket-keys.txt \
     --out /root/missing-keys.txt
   ```
3. For each missing key, find the hide marker and remove it. This
   needs a key with `deleteFiles` (the master key from the password
   manager; do not leave it on the server):
   ```sh
   aws s3api list-object-versions --bucket <files-bucket> \
     --endpoint-url https://<s3-endpoint> --prefix '<key>'
   # The entry under DeleteMarkers with IsLatest=true is the hide marker.
   aws s3api delete-object --bucket <files-bucket> \
     --endpoint-url https://<s3-endpoint> --key '<key>' --version-id '<marker version id>'
   ```
   The file is visible again. Run step 2 again: the list should be
   empty.
4. Keys still missing after 14 days are gone. List them for the client.

## Stale postmaster.pid

After a crash, the restore script stops with "postmaster.pid is still
in the data volume". First make sure no postgres runs on that volume:

```sh
docker ps --filter volume=gratis-gis-prod_pgdata
```

If nothing is listed, remove the file and run the restore again:

```sh
docker compose -f infra/docker-compose.prod.yml -f infra/docker-compose.pitr.yml \
  --env-file infra/.env.prod run --rm --no-deps -T -u postgres --entrypoint rm \
  postgres /var/lib/postgresql/data/postmaster.pid
```

## When the repository itself was attacked

On Azure there are no hide markers. If blobs in the backup container
were deleted or overwritten, undelete them or restore their previous
versions first (soft delete and versioning keep them for 14 days; see
"Azure Blob Storage" in the backup design), then use
`--repo-target-time` as below. Rotate the storage account key or SAS
token, and review who holds the Storage Blob Data Contributor role.

On S3, if files in the backup bucket were hidden (someone used the server
key to "delete" them), pgBackRest can read the bucket as it was before:
add `--repo-target-time='<time before the attack>'` to the `restore`
or `info` command. Then remove the hide markers with the master key as
in "Missing objects", and rotate the server key.
