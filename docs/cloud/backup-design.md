# Continuous backups and point-in-time restore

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

RB-18 stage 1. Nothing here is turned on for any install until the
owner runs `infra/pitr-setup.sh`.

Goal (D10): restore the database to any minute in the last 14 days,
from backups kept at a different company than the server. Losing the
server loses at most about 5 minutes of writes.

Related: [restore runbook](restore-runbook.md),
[test plan](pitr-test-plan.md).

## Decisions

Decided by the owner on 2026-11-23.

1. **Retention by time, 14 days** (`repo1-retention-full-type=time`).
   Keeping exactly two full sets would shrink the restore window to 7
   days right after each weekly full. See "Retention".
2. **A restore to a time pauses by default.** The database stops at
   the target in read-only mode so it can be checked before it is
   opened for writes. `--promote` skips the pause. See the runbook.
3. **Object lock: governance mode, 14 days.** Compliance mode cannot
   be shortened or removed by anyone, the owner included, so a mistake
   in its settings could not be undone. Governance blocks every key
   without the bypass capability, which the server key does not have.
4. **`archive-push-queue-max=8GiB`, for now.** Revisit after the first
   staging drill. Alerts fire well before the limit; see "Archiving
   settings".
5. **`infra/wal` stays for now.** It is removed once test plan part B
   has passed on staging.
6. **CI builds the Postgres image** on pull requests that change it
   (`.github/workflows/postgres-image.yml`), without pushing.
7. **The repository can be an Azure Blob container instead of an S3
   bucket.** `PGBACKREST_REPO1_TYPE=azure` in `infra/.env.pitr` picks
   it; S3 stays the default, so an existing `.env.pitr` works without
   a change. See "Azure Blob Storage". A pull request check runs setup,
   status, a restore to a time and expire against Azurite
   (`.github/workflows/pitr-azurite.yml`).

## Decision: pgBackRest

Use **pgBackRest 2.60.1** (or newer), installed from the PostgreSQL
apt repository (PGDG) in our Postgres image.

### Its status today (checked 2026-11-24)

- 2026-04-27: the maintainer announced "pgBackRest is no longer being
  maintained" and the repository was archived. Source:
  [pgBackRest news](https://pgbackrest.org/news.html).
- 2026-05-04: maintainer said funding was "all but certain". Same page.
- 2026-05-18: "pgBackRest Will Continue!": a sponsor group (AWS,
  Supabase, pgEdge, Tiger Data, Percona, Eon.io) funds development.
  Same page. Percona's account, 2026-05-19:
  [Backrest's back, alright!](https://percona.community/blog/2026/05/19/backrests-back-alright/)
  (written by one of the sponsors).
- Releases since then, all on the news page: 2.59.0 (2026-07-20),
  2.59.1 (2026-08-17), 2.59.2 (2026-09-27), 2.59.3 (2026-10-04),
  2.60.0 (2026-10-18), **2.60.1 (2026-11-16)**. Six releases in four
  months, including PostgreSQL 19 support. That is active maintenance.
- 2026-10-04 security notice: versions before 2.59.3 could make weak
  encryption subkeys and salts. Our image build stops if the installed
  version is older than 2.59.3.
- Packages: PGDG `trixie-pgdg` has `2.60.1-1.pgdg13+1` (apt index read
  2026-11-24). Debian's own trixie package is 2.55.1
  ([sources.debian.org](https://sources.debian.org/src/pgbackrest/)),
  which is older than the fix. apt picks the PGDG one because it is
  newer; the version check in the Dockerfile makes sure.
- 2.59.0 changed one thing that matters here: non-restore commands
  refuse to run as root. Our scripts always run it as `postgres`.

### Compared with Barman and WAL-G, for this setup

Setup: one Postgres 17 + PostGIS container, S3-compatible bucket on
Backblaze B2, client-side encryption, restore to a time, one operator.

| Need | pgBackRest 2.60 | WAL-G 3.0.9 | Barman 3.20 (barman-cloud) |
| --- | --- | --- | --- |
| Latest release | 2026-11-16 | 2026-08-20 ([releases](https://github.com/wal-g/wal-g/releases)) | 2026-08-27 ([notes](https://newreleases.io/project/github/EnterpriseDB/barman/release/release%2F3.20.0)) |
| Runs inside the Postgres container, no extra server | yes | yes | yes (barman-cloud scripts) |
| S3-compatible bucket | yes | yes | yes |
| Client-side encryption | yes, AES-256 built in | yes, libsodium or OpenPGP | not in barman-cloud; only server-side options (SSE, SSE-C on AWS S3) in the notes we read |
| Restore to a time in one command | yes (`--type=time --target=...`) | no: fetch backup, then write recovery settings by hand | no: restore, then write recovery settings by hand |
| Retention by days ("keep 14 days restorable") | yes (`repo1-retention-full-type=time`) | by count or date in a separate `delete` command | by policy in a separate delete command |
| One command that proves WAL reaches the bucket | yes (`check`) | partly (`wal-verify` checks what is stored) | no equivalent found |
| Read a versioned bucket as it was at a time | yes (`--repo-target-time`) | not found | not found |
| Differential and block-level incremental | yes | delta backups | full backups only, as documented for barman-cloud |

Why pgBackRest: it does every step of our runbook with one tool and
one config file, encrypts before upload, keeps a 14-day window by
itself, and has a `check` command we can alert on. For one person
running this at 2 a.m., fewer hand-written steps is the main safety
feature. WAL-G is the close second: a single binary with good S3 and
encryption support, but restore-to-time is more manual.

### What would make us switch (to WAL-G)

- No pgBackRest release for six months, or a security fix announced
  without a release.
- The sponsor group breaks up, or PGDG stops packaging it for our
  Debian release.
- The B2 checks in the test plan fail in a way pgBackRest cannot work
  around (for example, `expire` cannot run with a key that cannot
  delete, and no lifecycle setup fixes it).

The design below does not depend on the tool: WAL archiving, a weekly
base backup, a 14-day window, encryption and a no-delete key all carry
over.

## What is covered

- pgBackRest copies the **whole Postgres cluster**: the portal
  database, the Keycloak database, roles and passwords. Both databases
  come back together, at the same moment, so a user can sign in after
  a restore.
- **Not covered**: files in object storage, `infra/.env.prod`,
  `CREDENTIAL_ENCRYPTION_KEY`, TLS certificates. Those come from the
  sealed recovery bundle (`infra/recovery/`) and the password manager.
- The existing in-portal backups (`apps/portal-api/src/backup/`,
  `pg_dump` of the portal database plus MinIO objects) stay as they
  are. They are a second, slower, logical copy. Continuous backups do
  not replace them.

## Pieces

| File | What it does |
| --- | --- |
| `infra/postgres/Dockerfile` | installs pgBackRest (unused unless the overlay is on) |
| `infra/docker-compose.pitr.yml` | overlay: archive settings, config mount, env file |
| `infra/pitr/pgbackrest.conf` | settings with no secrets |
| `infra/pitr/pitr.env.example` | template for `infra/.env.pitr` (bucket, key, passphrase) |
| `infra/pitr-setup.sh` | first-time setup, first full backup, `check` |
| `infra/pitr-backup.sh` | one scheduled backup (full or diff) |
| `infra/pitr-status.sh` | health check and metrics file |
| `infra/pitr-restore.sh` | restore to latest or to a time |
| `infra/pitr-missing-objects.sh` | after a restore, keys the database needs that the bucket lacks |
| `infra/systemd/gg-pitr-*` | timers for backups, status and check |
| `.github/workflows/postgres-image.yml` | builds the image on pull requests, no push |
| `infra/wal/` | old local-folder WAL drill; removed once test plan part B passes on staging |

Self-hosted installs: nothing changes unless `infra/.env.pitr` exists.
`deploy.sh` adds the overlay only then. The NAS compose file is not
covered.

## Archiving settings

Set by the overlay on the postgres command line:

- `wal_level=replica` (the default, set so nobody lowers it)
- `archive_mode=on`
- `archive_command=pgbackrest --stanza=gratisgis archive-push %p`
- `archive_timeout=60`: a WAL file is closed after at most 60 seconds
  when anything was written. Worst-case loss on a quiet system is
  about a minute plus upload time.
- All other flags from `docker-compose.prod.yml` are repeated,
  including `shared_preload_libraries=pg_stat_statements`.
  Compose replaces `command` instead of merging it, so
  `infra/test_prod_config.py` fails when the two drift.

The overlay also sets `init: true` on the postgres service. Without it
postgres is PID 1 and adopts the background process that pgBackRest's
async push leaves behind. In the local proof on 2026-11-29, an 11
minute bucket outage then restarted the database 64 times. With the
init process, a 200 second outage caused no restart.

The overlay also replaces the postgres healthcheck. On its own,
Postgres does not apply `archive_timeout` for 5 minutes after any
start: the checkpointer starts during recovery and sleeps for
`checkpoint_timeout`. This includes a crash restart inside the running
container and a restore. After `pg_isready`, the healthcheck (every 5
seconds) reloads the config once if the running checkpointer started
after the last config load and the database accepts writes. Measured on
2026-11-29 without it: first timed WAL file 300 to 301 seconds after a
restart or restore, 60 seconds with a reload.

pgBackRest settings (`infra/pitr/pgbackrest.conf`):

- Async archiving, 2 parallel uploads. A bulk import does not wait on
  one upload per WAL file.
- `archive-push-queue-max=8GiB` (decision 4, to revisit after the
  first staging drill): if the bucket is unreachable long enough that
  8 GiB of WAL is waiting, pgBackRest drops WAL instead of letting the
  disk fill and the database stop. The restore chain is then broken
  until the next full backup.
- Two alerts come first (`infra/pitr-status.sh`, every 5 minutes):
  - **time**: the oldest waiting WAL file is over 10 minutes old.
    On a normal day this fires first, with almost nothing queued.
  - **size**: 128 or more WAL files waiting, which is 2 GiB, a
    quarter of the limit. This catches a bulk import during an outage,
    when the queue grows faster than 10 minutes would show. At that
    point 6 GiB of headroom is left.
  - `infra/test_prod_config.py` fails if the queue limit in
    `pgbackrest.conf` changes without the alert constant in
    `infra/pitr/lib-pitr.sh`.
- zstd compression, bundling of small files, block incremental.

## Schedule

| What | When | How |
| --- | --- | --- |
| WAL | continuously, at least every 60 s when there are writes | `archive_command` |
| Full backup | Sunday 02:15 UTC | `gg-pitr-full.timer` |
| Differential | Monday to Saturday 02:15 UTC | `gg-pitr-diff.timer` |
| Status | every 5 minutes | `gg-pitr-status.timer` |
| `pgbackrest check` | hourly | `gg-pitr-check.timer` |
| Restore drill | monthly, on a throwaway server | test plan, part D (RB-18 step 7, cloud repo) |

## Retention

- `repo1-retention-full-type=time`, `repo1-retention-full=14`.
  pgBackRest keeps the full backups (and their WAL) needed to restore
  to any moment in the last 14 days. With weekly fulls that is two or
  three full sets at any time.
- Differential backups are kept with their full backup.
- Expiry runs after each successful backup.

**Differs from the runbook, decided by the owner on 2026-11-23.**
RB-18 says "2 full sets, 14 days of WAL". With weekly fulls, keeping
exactly 2 full sets gives a window that shrinks to 7 days right after
a new full. Retention by time guarantees the 14 days D10 promises, at
the cost of sometimes storing a third full set.

## Encryption and where the key lives

- `repo1-cipher-type=aes-256-cbc`. Files are encrypted on the server
  before upload. B2 server-side encryption (SSE-B2) is also turned on
  for the bucket, as a second layer.
- The passphrase is 64 random letters and digits, made by
  `pitr-setup.sh --new-key`.
- It lives in two places only:
  1. `infra/.env.pitr` on the server (mode 600, git-ignored). The
     server needs it to write WAL.
  2. The owner's password manager, under "GratisGIS backup
     passphrase". This is the copy used after losing the server.
- It is never in the bucket, never in git, never in the sealed
  recovery bundle unless the owner adds it.
- Never change it while backups exist: old backups would be unreadable.

## Backblaze B2 bucket

Separate bucket for database backups (not the portal's file bucket),
in a US region, private.

- **Encryption:** default SSE-B2 on.
- **Versioning:** B2 keeps versions by default. Lifecycle rule:
  `daysFromHidingToDeleting = 14`, nothing else. A file that
  pgBackRest expires (or an attacker "deletes") is hidden, and stays
  recoverable for 14 more days.
- **Object lock:** enable it when creating the bucket. Default
  retention: governance mode, 14 days (decision 3, 2026-11-23). A
  locked version cannot be deleted by a key without the
  `bypassGovernance` capability until the 14 days pass. Not compliance
  mode: that cannot be shortened or removed by anyone, the owner
  included, so a wrong setting would be permanent.
- **Application key for the server:** restricted to this bucket, with
  `listBuckets, listFiles, readFiles, writeFiles` only. Not
  `deleteFiles`, `writeBuckets`, `writeBucketRetentions`,
  `writeFileRetentions`, `writeFileLegalHolds` or
  `bypassGovernance`. Per Backblaze's
  [capability mapping](https://www.backblaze.com/docs/cloud-storage-map-iam-policies-and-s3-acls-to-backblaze-b2-access-controls),
  deleting by name (no version id) needs only `writeFiles` and creates
  a hide marker; deleting a specific version needs `deleteFiles`. So
  this key can hide but never destroy.
- **Key for drills:** a second key with `listBuckets, listFiles,
  readFiles` only. A drill server cannot write into the real
  repository even by mistake.
- **Master key:** only in the password manager. Needed to undo hide
  markers after an attack, and to change bucket settings.

Example with the `b2` command-line tool (check flag names against
`b2 bucket create --help` for the installed version):

```sh
b2 bucket create --file-lock-enabled \
  --default-server-side-encryption SSE-B2 \
  --lifecycle-rule '{"fileNamePrefix":"","daysFromHidingToDeleting":14,"daysFromUploadingToHiding":null}' \
  <bucket> allPrivate
b2 bucket update --default-retention-mode governance \
  --default-retention-period 14d <bucket>
b2 key create --bucket <bucket> gg-pgbackrest-server \
  listBuckets,listFiles,readFiles,writeFiles
b2 key create --bucket <bucket> gg-pgbackrest-drill \
  listBuckets,listFiles,readFiles
```

**To verify on staging before relying on it** (test plan, part C):
`pgbackrest expire` and `stanza-create` work with the no-delete key on
a bucket with object lock; hiding a locked file is allowed.

### Portal files bucket (not this tool)

D12 puts the portal's files on B2 as well. That bucket needs its own
lifecycle rule `daysFromHidingToDeleting = 14` so files deleted after
a restore target can be brought back. This is configured when the
file bucket moves to B2; it is listed here because the restore
runbook depends on it.

## Azure Blob Storage

For installs that run in an Azure subscription, the repository can be
a container in a storage account instead of an S3 bucket. Everything
else (stanza, schedule, encryption, status, restore) is the same.
Start from `infra/pitr/pitr.env.azure.example`:

```
PGBACKREST_REPO1_TYPE=azure
PGBACKREST_REPO1_AZURE_ACCOUNT=<storage account name>
PGBACKREST_REPO1_AZURE_CONTAINER=<container name>
PGBACKREST_REPO1_AZURE_KEY_TYPE=auto      # or shared, or sas
PGBACKREST_REPO1_CIPHER_PASS=<64 random characters>
```

The type is an environment variable, and an environment variable
beats `pgbackrest.conf`, which still says `repo1-type=s3`. A file with
no type is read as S3 by the scripts and by pgBackRest.

### Signing in

| Key type | What it is | Notes |
| --- | --- | --- |
| `auto` | The VM's managed identity (system or user assigned) | Nothing secret is stored. Needs pgBackRest 2.58 or newer (the image has 2.59.3 or newer). The identity needs the role **Storage Blob Data Contributor** on the storage account or the container. |
| `shared` | A storage account access key in `PGBACKREST_REPO1_AZURE_KEY` | The key opens the whole account, so prefer `auto`. |
| `sas` | A shared access signature for the container in `PGBACKREST_REPO1_AZURE_KEY` | Needs permissions read, add, create, write, delete and list (`racwdl`). It expires; renew it before then, or backups stop. |

`pitr-setup.sh` and the other scripts refuse a file that is missing
the account, the container, the passphrase, or the key when the key
type needs one (`pitr_env_problems` in `infra/pitr/lib-pitr.sh`).
`PGBACKREST_REPO1_AZURE_ENDPOINT` defaults to `blob.core.windows.net`;
set it for a sovereign cloud (for example `blob.core.usgovcloudapi.net`).

Whether `auto` works from inside the postgres container (the identity
endpoint at 169.254.169.254 has to be reachable from the Docker
network) has not been run on Azure yet. It is part of test plan part E.
The pull request check only confirms that the pgBackRest in the image
lists `auto` as a key type.

### Storage account settings

- **Account:** StorageV2, Standard, locally or zone redundant (zone
  redundant where the region has zones), Hot tier, minimum TLS 1.2,
  blob public access off. Do not turn on **hierarchical namespace**
  (Data Lake): pgBackRest's own guide warns it causes errors during
  expire.
- **Container:** private, used only for database backups. The
  container must exist before `pitr-setup.sh`; pgBackRest does not
  create it.
- **No shared key access** when the key type is `auto`: set
  `allowSharedKeyAccess` to false so the only way in is Entra ID.
- **Network:** the VM needs `<account>.blob.core.windows.net` on 443.
  A storage firewall that allows only the VM's subnet (service endpoint
  or private endpoint) is fine.
- **Role:** the VM identity gets Storage Blob Data Contributor on the
  container only. People who administer the account do not need to be
  on that role.

### Protection from deletes and overwrites

The B2 design gives the server a key that cannot destroy: deleting by
name only hides a file. **Azure has no equivalent.** pgBackRest has to
delete blobs to work (expire removes old backups and WAL), so the credential must be
allowed to delete. Tested on Azurite: a SAS token without the delete
permission passes `check`, but `backup` and `expire` then fail with
HTTP 403.

So the protection sits on the storage account, where the server's
identity should not be able to change it:

- **Soft delete for blobs and containers, 14 days.** A deleted blob or
  container can be undeleted for 14 days. Container soft delete matters
  because a role that can delete blobs can usually also delete the
  container.
- **Blob versioning on.** An overwritten blob keeps its earlier
  version. A lifecycle management rule deletes previous versions after
  14 days, so storage does not grow forever.
- **A delete lock (`CanNotDelete`) on the storage account.** This only
  stops the account itself from being deleted by mistake. It does not
  protect any blob or container inside it, so it is not data protection.
- **Not recommended yet: immutable storage (version-level WORM).** A
  locked version cannot be deleted by anyone until its time is up, which
  is the closest match to B2 object lock. But pgBackRest deletes during
  expire and rewrites some files at every backup, and how Azure treats a
  delete or an overwrite of a locked current version through the S3-like
  calls pgBackRest makes has not been tested. Test it in part E before
  turning it on; a policy that blocks `expire` or `archive-push` is worse
  than none, because archiving then fails and WAL piles up on the disk
  (see "Emergency: archive stuck and disk filling").

**What the credential can undo.** These protections only hold against
a credential that cannot switch them off.

- **`shared` (account key): weakest.** Whoever takes over the server
  can use the account key to turn off blob soft delete (Set Blob Service
  Properties), delete versions and delete the container, and so destroy
  every backup. Use `auto` for anything that matters.
- **`auto` (managed identity): recommended.** Give the identity the role
  Storage Blob Data Contributor on the container, or a custom role
  without `containers/delete`. Contributor cannot delete blob versions,
  but it can delete the container, so container soft delete has to be
  on. Never use Storage Blob Data Owner (its `blobs/*` includes
  deleting versions). Give the VM identity no management-plane role
  (Contributor, Owner, Storage Account Contributor) on the account.
- **`sas`:** a service SAS on the container with `racwdl` only, never
  `x` (permanent delete of versions), and never an account SAS.

The 14-day windows are the time an operator has to notice. What tells
them is the backup status alert (`infra/pitr-status.sh`, see
"Monitoring"): a stopped or failing backup or archive shows up there
before the windows run out. Check it is wired to someone who reads it.

How `expire` behaves: it deletes expired backups and WAL for real. With
soft delete and versioning on, the deleted blobs stay recoverable for
14 days and then the lifecycle rule and the soft delete window remove
them. To bring back files after an attack or a mistake: undelete the
blobs, or restore the previous versions, in the portal or with
`az storage blob undelete` and `az storage blob list --include v`, then
use `--repo-target-time` as in "When the repository itself was
attacked" in the restore runbook.

### What Azurite proves, and what it cannot

`.github/workflows/pitr-azurite.yml` runs `infra/pitr/azurite.pitr.test.sh`
on pull requests that touch the backup files. It runs setup, status, a
restore to a time (exactly the rows before the target), and expire with
a key that can delete, against Azurite over HTTPS with certificate
checks off (Azurite's certificate is self-signed). The working
settings are in `azurite.pitr.test.sh`: `repo1-azure-endpoint` set to
`host:10000`, `repo1-azure-uri-style=path` (Azurite puts the account in
the path), and `repo1-storage-verify-tls=n`.

Azurite cannot prove: managed identity sign-in (it has no Entra ID), soft
delete, versioning, lifecycle rules, immutability, firewalls, role
assignments, or real throughput and latency. Those need a real storage
account (test plan part E).

### Cost

Hot LRS blob storage is about $0.018 per GB a month (CloudZero, May
2026), plus write operations. A database under 50 GB with 14 days of
WAL and versions is a few dollars a month. Estimate, not measured.

## Object storage is not rolled back

A database restore to time T does not touch the file bucket.

- Files uploaded after T: the restored database does not refer to
  them. They are orphans. Harmless; the housekeeping orphan report
  lists them (RB-07 reconcile job).
- Files deleted after T: the restored database still refers to them,
  but the bucket no longer shows them. With the hourly file copy
  ([file-backup.md](file-backup.md)) they are brought back from the copy.
  With only bucket versioning, they are hidden, not gone, for 14 days.
  `infra/pitr-missing-objects.sh` lists them; the runbook shows how to
  un-hide them.
- Thumbnails, avatars and hero images are referenced as loose URLs and
  are not in the missing-objects list. A broken image after a restore
  is the sign.

## Monitoring

`infra/pitr-status.sh` prints a summary and exits 1 on any ALERT.
With `--textfile` it writes Prometheus text-format metrics to
`/var/lib/gratis-gis/pitr/` (RB-24 reads them).

| Signal | Alert when | Metric |
| --- | --- | --- |
| WAL waiting to be archived | oldest waiting file over 10 minutes, or 128 files (2 GiB, a quarter of the 8 GiB queue limit) | `gg_pitr_wal_ready_files`, `gg_pitr_wal_ready_oldest_seconds` |
| Archive failing | last failure newer than last success | `gg_pitr_last_archive_failed_timestamp_seconds`, `gg_pitr_last_archived_timestamp_seconds` |
| Archiving turned off | `archive_mode` not on (stack started without the overlay) | `gg_pitr_archive_mode_on` |
| Full backup age | over 8 days 6 hours | `gg_pitr_last_backup_timestamp_seconds{type="full"}` |
| Any backup age | over 30 hours | `gg_pitr_last_backup_timestamp_seconds{type="any"}` |
| Backup run failed | the timer run exited non-zero | `gg_pitr_backup_last_ok{type=...}` |
| Backup recorded errors | pgBackRest marked the last backup with errors | `gg_pitr_last_backup_error` |
| Repository size jump | newest full more than twice the previous and 1 GiB bigger | `gg_pitr_full_backup_repo_bytes` |
| `check` fails | hourly check exits non-zero | `gg_pitr_check_ok` |
| Database disk | under 10 GiB free | `gg_pitr_pgdata_free_bytes` |
| Status itself stale | file timestamp older than 15 minutes | `gg_pitr_status_timestamp_seconds` |

The WAL signal counts files in `pg_wal/archive_status/*.ready`, not
the time since the last archive. A quiet database with nothing to send
does not alert.

On Azure, the reference template sends these alerts by email: a failed
backup unit or an ALERT line in the journal, and 30 minutes of silence from
the status script. See [file-backup.md](file-backup.md#azure-alerts).

### Emergency: archive stuck and disk filling

1. `infra/pitr-status.sh` and `docker logs gratis-gis-prod-postgres
   --tail 100` show why (bad key, B2 outage, full bucket quota).
2. Fix the cause if quick (key, network).
3. If the disk will fill first: pgBackRest drops WAL at 8 GiB waiting
   by itself. To act sooner, lower `archive-push-queue-max` in
   `infra/pitr/pgbackrest.conf` (no restart needed; it is read on each
   push).
4. Never delete files from `pg_wal` by hand.
5. Once archiving works again, take a full backup at once:
   `infra/pitr-backup.sh full`. The window restarts from it.

## Costs (rough)

Storage is two or three compressed full copies plus 14 days of
compressed WAL. At B2's $6.95 per TB a month (D12), a database under
50 GB costs well under a dollar a month. WAL from `archive_timeout` on
an idle system is mostly empty and compresses to almost nothing.

## Known limits

- One repository. A second in another region is optional later.
- Restore time is unknown until the first drill. The 2-hour target in
  D10 is a guess until then.
- After a restore to a time, Postgres starts a new timeline. A standby
  (RB-19, not in stage 1) would have to be rebuilt.
- The portal's database role is the cluster superuser, so anything
  that can run SQL as it can also read the bucket key and passphrase
  from the server's environment. On S3 the no-delete key and object
  lock limit what a stolen key can do. On Azure with a managed identity
  there is no key to steal, but anything that runs on the VM can use
  the identity; soft delete and versioning are what limit the damage.
