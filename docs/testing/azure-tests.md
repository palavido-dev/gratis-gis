# Azure tests

What was run on a real Azure subscription, on which version, and what it
showed. Read [README.md](README.md) first for how to read these records and
what they are not.

| Record | Date (UTC) | What | Version it ran on |
| --- | --- | --- | --- |
| [A1](#a1-single-vm-install) | 2026-12-23 | Template, install, secrets, backups, restores, logs, VM backup, sign-in return address | Template at PR 2032 (head `4588c7ca`), later updated with PR 2046 (head `e95d72e6`). Application first installed at release 2.6.0, then redeployed to `main` at `f98512b5`, later `main` builds up to `81afc2c6` |
| [A2](#a2-managed-database) | 2026-12-23 and 24 | Azure Database for PostgreSQL Flexible Server instead of the database on the VM | Images built from `c511c85c3`, then `3545305d`; isolation suite on `3dfeb1f6` |
| [A3](sign-in-tests.md#s1-real-entra-id-on-a-fresh-azure-install-2026-12-27) | 2026-12-27 | Real Microsoft Entra ID sign-in on a fresh Azure install | `d2881361` |

| [A4](#a4-rebuild-after-losing-the-vm) | 2026-12-29 | Lose the VM and both disks, rebuild from the template, restore the database and files | Release 2.7.0 |

A3 is written up in [sign-in-tests.md](sign-in-tests.md). Load measurements
taken on these installs are in [load-tests.md](load-tests.md).

None of the code versions above is the release this repository is at now.
Template and application changes since then are covered by the automated checks
in [automated-checks.md](automated-checks.md), not by a repeat of these runs.
Where a later change touched something a record covers, the record says so.

## A1. Single VM install

**How.** From a workstation with the Azure CLI. The template was first checked
with `what-if` (36 resources to create, no errors), deployed into a new
resource group, and the application was installed on the VM through the
documented steps. The VM was 4 vCPU, 16 GB (Standard_D4as_v4, because the
subscription had no quota for the template's default size in the first region
tried), with a 256 GB data disk. Region East US.

**Timing.**

| Step | Time |
| --- | --- |
| First boot (cloud-init) | 43 seconds |
| Bootstrap plus first install (release 2.6.0) | about 6 minutes |
| Redeploy to a later commit with `GG_REF` | 3 min 23 s |
| First full database backup to Blob (76 MB database, 8 MB stored) | 4.4 seconds |
| On-demand VM backup | 43 min 19 s |

**Checks.**

| Check | Result |
| --- | --- |
| First boot: data disk mounted at `/var/lib/docker`, scripts and units present | Pass |
| Metadata guard in place before Docker starts | Pass |
| Install: `doctor.sh` had no failures (warnings only, before the first backup) | Pass |
| `NET_RAW` dropped on the keycloak, storage and caddy containers | Pass |
| Seed Key Vault, then restart `gratisgis-secrets` | Pass, with a wording fix to the guide (the env file hash changes every sync because of a timestamp header) |
| Reboot: secrets unit finished before Docker, stack back by itself in about a minute | Pass, also after an auto-shutdown and a later start |
| Key Vault outage fallback (existing env files kept) | Pass |
| A variable only the file has survives a restart and is logged | Pass |
| Metadata endpoint: host gets 200, a container times out | Pass. Not repeated after `systemctl restart docker` |
| Postgres exception for the metadata guard | Pass for the case tested. The container came back on the same address, so the watcher moving the exception to a new address was **not** proven |
| Database backup to Blob with the VM's managed identity (`pitr-setup.sh`, check, first full backup, repository encrypted) | Pass |
| Backup role limits with the VM identity: list, put and delete blob allowed; delete container and change blob service properties refused | Pass |
| Delete locks on the storage account and vault (account delete refused) | Pass |
| System and error log lines reach Log Analytics | Pass |
| Keycloak sign-in events and the request log reach Log Analytics | **Failed as templated**, pass after PR 2046 (a sign-in event and request lines arrived in `Syslog` within minutes) |
| VM backup (Enhanced policy, Trusted Launch VM): job completed, one recovery point, item protected | Pass |
| Budget and auto-shutdown | Pass (the VM was stopped at the set time) |
| Files copy to Blob, hourly and full pass | Pass (51 files in 2 s; later 41,672 load test photos in 580 s) |
| Files copy limits with the VM identity: list allowed, delete and overwrite refused, container delete refused | Pass |
| Files restore drill: 2 photos removed from the store, found, restored in under a minute, 51 of 51 present | Pass. The restored photos were not opened in the portal, only the listing was compared |
| Sign-in return address (`callbackUrl=/field` lands on `/field`, `callbackUrl=123` lands on the home page, no 500) | Pass on the build with PR 2047 |
| What-if from `main` against the live group | 20 unchanged, 16 modified (properties Azure fills in, shown as changes), 0 deleted. Judged noise after reading each one |

**Database restore drill (point in time, scratch copy).** On the same VM,
into a separate data directory inside the running Postgres container, with
the live database untouched. Start point a full backup, target time about 35
seconds before a known change.

| What | Result |
| --- | --- |
| Restore of files | 20 s (3,247 files, 77 MB) |
| Replay to the target and open | 42 s of redo (255 WAL segments, about 4 GB, because the load runs had written a lot), 48 s to open |
| Empty directory to an open database | 69 s |
| Layer data | 17,834 rows restored, identical content hash to the live rows up to the target time, all geometries present |
| Items, migrations, Keycloak users and credentials | Same counts as the live database (23 items, 202 migrations, 23 users, 22 credentials) |
| Newest recoverable point | Within about a minute (archive timeout 1 minute) |

**Found and what happened to it.**

| Finding | Status |
| --- | --- |
| Template storage role listed a read action that is not a data action | Fixed, PR 2032 |
| Two built-in Key Vault role ids were wrong | Fixed, PR 2032 |
| New subscription had no quota for the default VM size and many sizes were restricted | Guide now says to check size and quota first |
| A secret scanner flagged the built-in role ids in `main.bicep` as keys (false positive) | Fixed, PR 2035 |
| `.env.pitr` sample lacked the cipher line, so `--new-key` stopped | Guide fixed |
| First `install.sh` run installs the newest release tag, not `main` | Guide now says to set `GG_REF` |
| A `GG_REF` deploy of a commit with no published image fails ("not in the registry") | Known: use a commit that has an image |
| Container log lines at info level never reached Log Analytics | Fixed, PR 2046, then re-run |
| Editing the Caddyfile on the VM: `caddy reload` kept the old file (single-file bind mount) | `deploy.sh` now recreates the container when the file differs, guide says so |
| Load test kit bugs (wrong field type, monitor script on Ubuntu, role value) | Fixed, PRs 2040, 2041, 2043 |
| Opening `/api/auth/signin/keycloak?...` directly in a fresh browser showed "Sign-in did not start" while the normal flow from the sign-in page worked | Seen once, not investigated |

**Not tested in A1.** Connecting through Bastion, alert email delivery, a
whole day of log volume, a restore after losing the whole VM or the data
disk, a restore with an incremental or differential chain (one full backup
existed), the 30-day behaviour of the retention and lifecycle settings, and the
VM identity's access when the Postgres container changes address.

## A2. Managed database

**How.** The template with `databaseMode` set to `flexible` in East US 2: a VM
(Standard_D4as_v7, NVMe disks) and a Flexible Server (Standard_D2ds_v5, 64 GB,
PostgreSQL 17, private access, no high availability).

**Passed.**

- First boot on the NVMe VM, and database setup as the real server administrator
  (`init-external-db.sh`).
- All 202 migrations as the plain owner login over `sslmode=verify-full`. A
  guard for `CREATE EXTENSION` was needed on Azure (PR 2077). The normal path
  without hand edits was repeated on a new database from commit `3545305d` and
  its published image: the setup script and all 202 migrations passed, and
  skipping the guard step made the migrations fail, which confirmed the guard is
  needed. That repeat did not start the full stack.
- `verify-full` with psql, Node, Prisma and Keycloak.
- Moving an install from the bundled database: a dump from PostGIS 3.7 restored
  onto 3.6.4 with identical data and identical rights for both restricted logins.
- Moving back to the bundled database. It needs `--no-privileges` on the
  restore, because the dump carries grants to an Azure role.
- Key Vault seeding (33 values), a re-seed with `--force` and a reboot (back
  healthy within about 2 minutes on the right server), and the vault script's
  refusals of a misspelled name and of a file others can read.
- Point-in-time restore: requested 23:41, ready about 7.5 minutes later (64 GB
  server, about 100 MB of data; larger data was not timed). Only the row written
  before the restore point was present. Databases, logins, passwords, extensions
  and verify-full all worked.
- Partition maintenance: 16 runs on the restored server by the plain owner
  login, no failure lines in 4 hours.
- Failed upgrade and rollback with PR 2083 (head `f993e1d6`): a forced failure
  after a migration printed the stop time, restored the files and left the site
  stopped on purpose; a forced failure before any migration put the files back
  and restarted the old site by itself; a re-run on the migrated, stopped site
  applied only the new migration and ended healthy.
- Map and print: a normal print and a map book (4 pages, 8 s; a 46 page
  satellite book in about 60 s) rendered correctly after fixes in PR 2085.
- A like-for-like load run, bundled against managed ([load-tests.md](load-tests.md)).
- Round trip from the VM to the server: median 0.12 ms, p99 0.47 ms.
- Organization isolation suite through the restricted logins on the real server,
  from an unmodified checkout of `3dfeb1f6` (PR 2107): 575 of 575. An earlier run
  with setup changes made in a throwaway clone passed 557 of 557.

**Found and what happened to it.**

| Finding | Status |
| --- | --- |
| The owner login had no CREATE on `public` | Fixed, PR 2076 |
| Azure refuses `CREATE EXTENSION IF NOT EXISTS` to non-admins even when installed | Guarded copy in the migration step, PR 2077 |
| The restore filter in the guide was too narrow and its role order gave restricted logins wide grants | Fixed, PR 2080 |
| After a restore, 10 of the template's 20 server parameters were back at Azure defaults (including the one that keeps bound values out of the log) | `gg-pg-params.sh --check` and `--apply` added (PR 2086, fix PR 2090), `doctor.sh` warns, the guide says to run it before pointing the portal at a restored server |
| The upgrade rollback lost its helper image after an on-box build and wrongly said the saved files were damaged | Fixed, PR 2083 |
| A rollback restores the old `.env.prod`, which after a point-in-time restore points at the old server | Fixed, PR 2090: it stops and asks which database to use |
| After a point-in-time restore the Key Vault values must be updated too, or a reboot switches back | Guide and vault script updated (PR 2095) |
| A layer with no styling made a map book fail and a print drop that layer | Fixed, PR 2085 |

**Not tested in A2.** More than 48 users at once on a managed server, a larger
database, high availability and failover, geo-redundant backup, a second
organization running for any length of time on a managed server, the 20th server
parameter's restart behaviour, and starting a brand new install on the managed
server from the first deploy as one uninterrupted sequence.

## A4. Rebuild after losing the VM

**How.** A single VM install at release 2.7.0 with the metadata guard on,
database backups to Blob by the VM's managed identity, the file copy, the VM
backup and the secrets in Key Vault. Test data first: the sample workspace and
one uploaded picture (39 items, 3 stored files). Then the VM and both disks
were deleted, the template was deployed again into the same group, and the
runbook was followed.

**Passed.** Secrets came back from Key Vault by themselves. The database
restored, with the same set of item ids as before, the Microsoft sign-in
setting kept, admin password sign-in working and the picture item opening. The
3 stored files came back with `files-restore.sh --all`. Certificates were
reissued. New backups ran on the rebuilt server and `doctor.sh` showed no
failures. About one hour from loss to a restored, backed-up portal, of which
about 27 minutes were building every image from source and about 20 minutes
were hand workarounds.

| What showed up | What was done |
| --- | --- |
| Deploying the template again failed: three role assignments kept their names but named the lost VM's identity (RoleAssignmentUpdateNotPermitted). The backup policy also failed once with an internal error and passed on a second run | `gg-azure.sh deploy` removes assignments left by a lost VM when no VM is in the group; a second run for the policy error is in the guide |
| The restore could not reach the backup storage with the metadata guard on, because it runs as a one-off container the guard does not know. It ended with "no backup set found" | `pitr-restore.sh` runs from a container that takes the database container's name, only while it runs |
| Starting the stack failed after the restore: the one-off run had created a network on the address range another network pins | `pitr-restore.sh` creates networks with a pinned range first |
| The restore waited for a typed confirmation and stopped when run from a script | `--confirm-phrase`, and a message that says what to type |
| `.env.files-backup` was not in Key Vault | Not changed in this fix, because it would change the VM custom data; the guide says to recreate it by hand |
| The runbook built every image from source (about 27 minutes) | Build the database image only; `deploy.sh` pulls the rest |
| `pitr-missing-objects.sh` reported 0 referenced keys while the database referred to 3 stored files | Not reproduced in the same form. Its key pattern did not know the per-organisation key layout, and it did not read the attachment trash or observations as the housekeeping scan does. Fixed and tested against the portal's pattern, with a warning when it finds 0 references and the bucket is not empty |
| First start logged several Keycloak 401 warnings for about a minute, then "bootstrap succeeded on retry 4" | Not changed. It heals by itself |

**Not tested.** The fixes above have not been run on Azure yet; a repeat is
needed. Time with the fixes is an estimate, not a measurement.

## Checks since these runs

Things that changed after A1 and A2 and are checked automatically, not by a new
Azure run, are listed in [automated-checks.md](automated-checks.md): the template
lint and script tests, the external-database and certificate checks, and the
isolation suite through a non-superuser administrator.
