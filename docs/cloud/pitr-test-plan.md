# Continuous backup test plan

Status: RB-18 stage 1. Part B passed on 2026-11-29 on one Windows PC
with Docker. Part C ran on a staging server on 2026-12-08 with the
gaps listed in part E. Part D has not run. Run the open items before
turning this on for any client. Record results and times at the
bottom.

Design: [backup-design.md](backup-design.md). Restore steps:
[restore-runbook.md](restore-runbook.md).

## A. Already checked without Docker (2026-11-24)

The sandbox where this was written had no working Docker daemon, so
only these ran:

- `bash infra/pitr/lib-pitr.test.sh`: version check, target time
  rules, env file rules, alert rules, metrics lines, missing-key
  diff. All passed.
- `python3 -m unittest infra/test_prod_config.py`: the overlay repeats
  every base postgres flag and adds the archive flags; the base file
  has no archiving; secrets are not in the templates; `.env.pitr` is
  git-ignored; deploy.sh adds the overlay. All passed. Also checked
  that dropping one flag from the overlay makes it fail.
- `docker compose -f infra/docker-compose.prod.yml -f infra/docker-compose.pitr.yml config`
  renders, with the archive flags, the env file and the config mount.
  Without the overlay, no archive setting appears.
- `shellcheck -x` on every new script: clean.
- `systemd-analyze verify` and `systemd-analyze calendar` on the new
  units: only "file not found" for `/opt/gratis-gis` paths.

Not checked: the image build, any pgBackRest command, any restore,
and `.github/workflows/postgres-image.yml` (it runs on GitHub when a
pull request touches `infra/postgres/**`; only its YAML was parsed).

## B. Local proof with MinIO (any Docker host)

Needs Docker, about 2 GB of disk, and a checkout of this branch. Uses
only the postgres service of the prod compose file and a throwaway
S3 server (the MinIO fork the stack already uses). Nothing here touches B2 or a real server.

```sh
cd gratis-gis               # this branch
export C="docker compose -f infra/docker-compose.prod.yml -f infra/docker-compose.pitr.yml --env-file /tmp/pitr-proof/env.prod"
mkdir -p /tmp/pitr-proof/certs

# 1. Dummy prod env with only what compose requires.
grep -oE '\$\{[A-Z0-9_]+:\?' infra/docker-compose.prod.yml | sort -u \
  | sed -E 's/\$\{([A-Z0-9_]+):\?/\1=proof-only-value/' > /tmp/pitr-proof/env.prod

# 2. Build the image and check pgBackRest is in it.
$C build postgres
docker run --rm -u postgres gratis-gis-postgres:prod pgbackrest version   # 2.59.3 or newer

# 3. S3 server with TLS (pgBackRest's S3 driver connects over HTTPS).
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=pitr-minio \
  -addext subjectAltName=DNS:pitr-minio \
  -keyout /tmp/pitr-proof/certs/private.key -out /tmp/pitr-proof/certs/public.crt
# The labels let compose use this network later instead of refusing it.
docker network create \
  --label com.docker.compose.project=gratis-gis-prod \
  --label com.docker.compose.network=gratis-net \
  gratis-gis-prod_gratis-net
export S3_IMAGE=pgsty/silo:RELEASE.2026-09-16T00-00-00Z@sha256:635197cb9f36d01bee221d34d1c7d7960f6a95c48b0b6c01d99cd13bdae51a46
export MC_IMAGE=pgsty/mc@sha256:b532278b7a3747dbab6fe45eebb40a653efa704e6758e24e9d9ec54fc96c1800
docker run -d --name pitr-minio --network gratis-gis-prod_gratis-net \
  -e MINIO_ROOT_USER=proofadmin -e MINIO_ROOT_PASSWORD=proof-password-123 \
  -v /tmp/pitr-proof/certs:/certs:ro \
  "$S3_IMAGE" server --certs-dir /certs /data
sleep 5
docker run --rm --network gratis-gis-prod_gratis-net --entrypoint sh "$MC_IMAGE" -c \
  'mc --insecure alias set p https://pitr-minio:9000 proofadmin proof-password-123 && mc --insecure mb p/pitr-proof'

# 4. .env.pitr pointing at MinIO. VERIFY_TLS=n is for this proof only.
cat > infra/.env.pitr <<'EOF'
PGBACKREST_REPO1_S3_ENDPOINT=pitr-minio:9000
PGBACKREST_REPO1_S3_REGION=us-east-1
PGBACKREST_REPO1_S3_BUCKET=pitr-proof
PGBACKREST_REPO1_S3_KEY=proofadmin
PGBACKREST_REPO1_S3_KEY_SECRET=proof-password-123
PGBACKREST_REPO1_STORAGE_VERIFY_TLS=n
PGBACKREST_REPO1_CIPHER_PASS=CHANGE_ME
EOF
chmod 600 infra/.env.pitr

# 5. Setup: new key, restart postgres with archiving, stanza, check, full backup.
PITR_PROD_ENV=/tmp/pitr-proof/env.prod \
  infra/pitr-setup.sh --confirm-project gratis-gis-prod --new-key   # type SAVED
PITR_PROD_ENV=/tmp/pitr-proof/env.prod infra/pitr-status.sh         # expect OK
```

Pass: setup ends with `info` showing one full backup; status prints OK.
This is a first run on an empty volume, so it also covers the wait for
the image's first-boot init.

### B1. Restore to a time returns exactly the rows before it

```sh
P() { docker exec -u postgres gratis-gis-prod-postgres psql -X -At -U gratisgis -d gratisgis -c "$1"; }
P "CREATE TABLE pitr_mark (id int PRIMARY KEY, at timestamptz DEFAULT clock_timestamp())"
for i in $(seq 1 50); do P "INSERT INTO pitr_mark (id) VALUES ($i)"; done
sleep 2
T="$(P "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')")+00"
sleep 2
for i in $(seq 51 100); do P "INSERT INTO pitr_mark (id) VALUES ($i)"; done
sleep 70                                   # archive_timeout plus upload
PITR_PROD_ENV=/tmp/pitr-proof/env.prod infra/pitr-status.sh   # WAL waiting: 0

PITR_PROD_ENV=/tmp/pitr-proof/env.prod \
  infra/pitr-restore.sh --confirm-project gratis-gis-prod --time "$T"   # type RESTORE <T>
P "SELECT pg_get_wal_replay_pause_state()"                              # expect paused
P "SELECT count(*), max(id) FROM pitr_mark"                             # expect 50|50
P "SELECT pg_wal_replay_resume()"
sleep 5; P "SELECT pg_is_in_recovery()"                                 # expect f
P "INSERT INTO pitr_mark (id) VALUES (51)"                              # writes work again
```

Pass: paused at the target, exactly `50|50` while paused, and writable
after resume. Any row 51 or above before the insert is a failure.

The restore script's quick checks print `relation ... does not exist`
in this proof, because only postgres runs and no app tables exist.

### B2. Losing the volume and the server process loses under 5 minutes

```sh
P "CREATE TABLE IF NOT EXISTS pitr_loss (id serial PRIMARY KEY, at timestamptz DEFAULT clock_timestamp())"
for i in $(seq 1 240); do P "INSERT INTO pitr_loss DEFAULT VALUES" >/dev/null; sleep 1; done
LAST_WRITE="$(date -u +%s)"
docker kill -s KILL gratis-gis-prod-postgres
$C rm -f postgres
docker volume rm gratis-gis-prod_pgdata          # the "lost disk"
PITR_PROD_ENV=/tmp/pitr-proof/env.prod infra/pitr-restore.sh \
  --confirm-project gratis-gis-prod --latest --new-server   # type RESTORE LATEST
P "SELECT extract(epoch FROM max(at))::bigint FROM pitr_loss"
```

Pass: `LAST_WRITE` minus that value is under 120 seconds. Record it.
(Expected: up to about 60 seconds, from `archive_timeout`.) Run it
straight after B1: that also checks that the healthcheck made timed
archiving work right after a restore. A missing `pitr_loss` table or a loss near 300 seconds
means it did not.

### B3. Stalled archiving alerts

```sh
SINCE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
docker stop pitr-minio
P "SELECT pg_switch_wal()"; P "INSERT INTO pitr_loss DEFAULT VALUES"; P "SELECT pg_switch_wal()"
sleep 660
PITR_PROD_ENV=/tmp/pitr-proof/env.prod infra/pitr-status.sh; echo "exit=$?"
docker logs --since "$SINCE" gratis-gis-prod-postgres 2>&1 | grep -c 'server process .* exited with exit code'
docker start pitr-minio
```

Pass: an `ALERT ... WAL file(s) waiting` line and `exit=1`; the crash
count is `0` (the database did not restart).
After the S3 server is back, status returns to OK within a few minutes.
While it is away, status may also say there is no full backup, because
it cannot read the repository.

### B4. Repository is encrypted

```sh
docker run --rm --network gratis-gis-prod_gratis-net --entrypoint sh "$MC_IMAGE" -c \
  'mc --insecure alias set p https://pitr-minio:9000 proofadmin proof-password-123 >/dev/null &&
   f="$(mc --insecure find p/pitr-proof --name "*.zst" | head -n 1)" && echo "$f" &&
   mc --insecure cat "$f" | head -c 8 | od -c'

# Search a copy of the bucket for the passphrase.
mkdir -p /tmp/pitr-proof/copy
docker run --rm --network gratis-gis-prod_gratis-net -v /tmp/pitr-proof/copy:/copy \
  --entrypoint sh "$MC_IMAGE" -c \
  'mc --insecure alias set p https://pitr-minio:9000 proofadmin proof-password-123 >/dev/null &&
   mc --insecure mirror --quiet p/pitr-proof /copy >/dev/null'
find /tmp/pitr-proof/copy -type f | wc -l          # more than 0
key="$(sed -n 's/^PGBACKREST_REPO1_CIPHER_PASS=//p' infra/.env.pitr)"
grep -rqF -- "$key" /tmp/pitr-proof/copy && echo "FOUND (fail)" || echo "not found"
```

Pass: the first 8 bytes are `Salted__` (OpenSSL-style encrypted
file), not a zstd header. The search prints `not found`. Only the
`.zst` files are checked for the header: bundle and `.pgbi` files have
none.

### B5. Timed archiving works right after a restart

```sh
A() { P "SELECT last_archived_wal FROM pg_stat_archiver"; }
check() {   # one write, then wait for a new WAL file in the bucket
  sleep 20; before="$(A)"; P "INSERT INTO pitr_loss DEFAULT VALUES"; t="$(date +%s)"
  until [ "$(A)" != "$before" ] || [ $(( $(date +%s) - t )) -ge 90 ]; do sleep 2; done
  echo "$1: $before -> $(A) after $(( $(date +%s) - t ))s"
}
docker restart gratis-gis-prod-postgres
check "container restart"
# Crash one backend: postgres restarts itself inside the same container.
P "SELECT pg_sleep(60)" & sleep 2
pid="$(P "SELECT pid FROM pg_stat_activity WHERE query = 'SELECT pg_sleep(60)'")"
docker exec gratis-gis-prod-postgres kill -9 "$pid"
wait
check "crash restart"
docker inspect gratis-gis-prod-postgres --format '{{.State.Health.Status}} restarts={{.RestartCount}}'
docker logs gratis-gis-prod-postgres 2>&1 | grep -E 'received SIGHUP|reinitializing|ready to accept connections' | tail -8
```

Pass: both lines show a different WAL file after less than 90 seconds,
the container is `healthy` with `restarts=0`, and each start is followed
by exactly one `received SIGHUP`.

### Clean up

```sh
docker rm -f -v pitr-minio                 # first, or the network stays in use
$C down -v
docker network rm gratis-gis-prod_gratis-net 2>/dev/null || true
rm -f infra/.env.pitr; rm -rf /tmp/pitr-proof
```

### B on Azure (Azurite)

The same part B with an Azure repository: `infra/pitr/azurite.pitr.test.sh`
does the setup, status, the restore to a time of B1, and an expire on
Azurite, with the real scripts. Run it on any Docker host without a
database in use (it refuses otherwise). CI runs it on every pull
request that touches the backup files
(`.github/workflows/pitr-azurite.yml`). Passed locally on 2026-12-23
against Azurite 3.38 with a stand-in image (pgBackRest 2.50 on Postgres
16, because the sandbox could not build the real image); the pull
request check is the run on the real image. Not covered by Azurite:
managed identity sign-in, soft delete, versioning, immutability,
firewalls and roles. Those are in part E.

## C. Staging server with a real B2 bucket

An hourly server (D12), a **test bucket** with the production bucket
settings from the design (object lock, lifecycle, SSE-B2), and the two
restricted keys. Full stack, so Keycloak sign-in can be tested.

1. Deploy the branch, then `infra/pitr-setup.sh --confirm-project
   gratis-gis-prod --new-key`. Install the timers. Pass: status OK.
2. **The server key cannot destroy.** From a laptop, with the server
   key:
   ```sh
   aws s3api list-object-versions --bucket <test-bucket> --endpoint-url https://<endpoint> --max-items 1
   aws s3api delete-object --bucket <test-bucket> --endpoint-url https://<endpoint> \
     --key <that key> --version-id <that version id>
   ```
   Pass: the delete is refused (access denied).
3. **Expiry works with that key and object lock on.** Run three full
   backups, then force expiry on staging only:
   ```sh
   docker exec -u postgres gratis-gis-prod-postgres pgbackrest --stanza=gratisgis \
     --repo1-retention-full-type=count --repo1-retention-full=1 expire
   docker exec -u postgres gratis-gis-prod-postgres pgbackrest --stanza=gratisgis info
   ```
   Pass: expire exits 0 and `info` shows one full backup; the expired
   files are hidden (visible in `list-object-versions` with a delete
   marker), not gone. If expire fails, the bucket design needs
   changing before going further.
4. **Both databases come back.** Create a test user in Keycloak and an
   item in the portal; note time T; delete both; restore to T with
   `infra/pitr-restore.sh --time`; follow "Inspect before opening" in
   the runbook, resume, then start the stack. Pass: the user can sign
   in and sees the item.
5. **Missing objects.** Upload an attachment before T, delete it after
   T, restore to T, run the "Missing objects" steps of the runbook.
   Pass: the script lists the key, un-hiding it makes the attachment
   open again, the script then lists nothing.
6. **Abrupt loss.** Write continuously, `docker kill -s KILL` postgres,
   delete the volume, restore `--latest`. Pass: under 5 minutes of
   writes lost. Record the number. Then run the B5 restart checks here;
   pass as in B5.
7. **Restore onto a new server** (runbook part C) on a second hourly
   server, with the drill key. Record the wall-clock time from "server
   created" to "user signed in".
8. **Self-host unaffected.** On a server without `infra/.env.pitr`, run
   `infra/deploy.sh`, then
   `docker inspect gratis-gis-prod-postgres --format '{{json .Config.Cmd}}'`.
   Pass: no `archive_mode` in the command.
9. Delete the test bucket's contents with the master key when done.

## D. Monthly drill (throwaway server)

RB-18 step 7 schedules this from the cloud repo. Manual version:

1. Create an hourly server at the same provider, same image release.
2. `infra/.env.pitr` with the **drill key** (read-only) and the
   passphrase.
3. Build images (runbook part C, step 5).
4. `infra/pitr-restore.sh --confirm-project gratis-gis-prod --drill --time "<now minus 1 hour, UTC>+00"`.
   `--drill` turns archiving off on the restored server and skips the
   typed confirmation. The database stays paused (read-only) at the
   target, which is all the checks below need.
5. Checks: migrations count matches production; row counts of
   `organization`, `item`, `feature_attachment` within a few percent
   of production; `SELECT postgis_full_version()` works; newest
   `item.updated_at` within a few minutes before the target.
6. Record: date, target, restore duration printed by the script,
   pass or fail.
7. Delete the server.

A drill that has not passed in 35 days is an alert (RB-24).

## E. Results

### Azure drill (partly run)

On 2026-12-23 the database backup with the VM's identity, the backup role's
limits, the file copy and a file restore, and a restore to a chosen minute
into a scratch directory (the same `pgbackrest --type=time restore` command
the runbook uses, not the runbook's part B itself) were run on Azure. The
records are in [../testing/azure-tests.md](../testing/azure-tests.md). Not
run: items 2, 3 and 5 below, the part of item 6 that locks the retention policy
and opens the restored photos (the copy ran with the policy unlocked and only the
listing was compared), losing the data disk (part B2), and the restore
onto a second VM from the template.

1. **Managed identity.** In `infra/.env.pitr` set
   `PGBACKREST_REPO1_AZURE_KEY_TYPE=auto`, run `pitr-setup.sh`. Pass:
   stanza created, `check` passes, first full backup. This is the first
   proof that the identity endpoint is reachable from the container.
2. **Storage account protections.** Delete a WAL blob by hand (portal
   or `az storage blob delete`), then undelete it; list versions of an
   overwritten blob. Pass: both work within 14 days.
3. **Immutability (optional).** Only on a spare account: add a
   version-level time-based retention policy and run `check`, a full
   backup, an `expire` with `--repo1-retention-full-type=count
   --repo1-retention-full=1`, and a day of WAL. Record whether any call
   is refused. Do not enable it on a live repository without a pass.
4. **Restore to a time** on the same VM (runbook part B), then
   **lose the data disk and restore latest** (B2 of part B), then
   **restore onto a second VM** built from the template, timed from
   "deployment started" to "user signed in".
5. **Credential without delete.** With a SAS token missing the delete
   permission, confirm `backup` fails (as on Azurite) so nobody
   configures one by mistake.

6. **File copy** ([file-backup.md](file-backup.md)). With managed
   identity sign-in (`GG_FILES_AZURE_AUTH=msi`): run
   `infra/files-backup.sh --full` and check the container fills. Delete a
   few photos in the portal, run the copy again, confirm they are still in
   the container. Try to delete one blob and to overwrite one with the
   VM's identity (`az storage blob delete --auth-mode login` from the VM
   after `az login --identity`) and record that both are refused, with
   the policy locked on a spare container. Then restore to a time
   (step 4), run `files-restore.sh --list-store`, `pitr-missing-objects.sh`
   and `files-restore.sh --missing`, and open the restored photos. Record
   the copy time of a full pass and the restore time per GB.
   Check the immutability policy and the lifecycle rule deploy (the
   template has not been run in a subscription yet).

| Date | Part | Result | Restore time | Data lost | Who |
| --- | --- | --- | --- | --- | --- |
| 2026-11-29 | B | Pass, see notes | under 1 minute (66 MB test database) | B2: about 30 seconds | Local Docker, Windows PC |
| 2026-12-08 | C, steps 1 to 3, 6 | Pass | n/a | Abrupt loss: 46 s of writes (limit 300 s); timed archive after restore 36 s (limit 90 s) | Staging server, B2 test bucket |
| 2026-12-08 | C, step 4 | Pass with limits | n/a | n/a | Staging server. Marker row and a Keycloak user checked through the admin API; nobody signed in with a password |
| 2026-12-08 | C, step 5 | Pass on local S3 only | n/a | n/a | Not run on B2. A stand-in object was used, not the attachment API |
| 2026-12-08 | C, step 7 | Pass for the mechanics | restore 27.5 s, replay about 1 min, about 6 min from "server created" to a checked database | n/a | Second hourly server, read-only drill key. The source database had no organization data, and no user signed in on the new server |
| 2026-12-08 | C, step 8 | Partial | n/a | n/a | Base compose file has no `archive_mode`. The check on a server without `infra/.env.pitr` was not run |

Still to run: part C steps 4 and 5 with real data, a real sign-in and the
B2 bucket, step 7 with a sign-in, step 8 as written, and part D. Part D
has never run, so by the 35-day rule above it counts as overdue from
2027-01-12.

Notes on the 2026-11-29 run (the last one that day):

- Run from a Linux `docker:28-cli` container with the Docker socket,
  block for block from this plan, with the typed confirmations piped
  in and the proof folder under another name. The test database has no
  app tables.
- B2: newest restored write 23:27:43 UTC; the restore began 23:28:16.
  The loss is taken from those two times. It ran straight after B1,
  with no manual reload.
- B3: alert and exit 1 after 11 minutes, no database restart. The
  return to OK was seen in an earlier run the same day (30 seconds),
  not in this one.
- B4: the first `.zst` object starts `Salted__`; passphrase not found in
  a fresh copy of the bucket.
- B5: a new WAL file 43 seconds after a container restart and 42
  seconds after a crash restart (the archiver statistics are empty
  right after a crash), healthy, one `received SIGHUP` per start. With
  the overlay's healthcheck removed, no new file after 91 seconds.
- Clean up: the final `rm` line was not run.
- Earlier runs that day found the problems fixed since: a database
  restart loop while the bucket was away, a failed first backup on an
  empty volume, and writes after a start or restore not reaching the
  bucket for 5 minutes.
