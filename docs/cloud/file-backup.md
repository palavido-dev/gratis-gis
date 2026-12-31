# Hourly copy of photos and files

Photos, uploaded files and tile layers live in the file store that ships
in the stack (a MinIO-compatible service on the data disk). The database
has [point-in-time backups](backup-design.md). This is the matching
protection for files: every hour, new files are copied to a second place
that the server cannot erase, and a script puts them back.

It is opt-in. Nothing runs until `infra/.env.files-backup` exists. It works
with any S3-compatible destination, but it is written and tested for
Azure Blob Storage first, with the container that
[`infra/azure/main.bicep`](azure.md) creates.

## What it does and does not do

- **Copies, never syncs.** `infra/files-backup.sh` runs rclone `copy` with
  `--ignore-existing`. It never deletes at the destination and never
  rewrites a file that is already there. A file removed from the portal
  (or by someone who has taken over the server) stays in the copy.
- **Hourly, with a daily full pass.** A normal run lists only files changed
  in the last 48 hours, so it stays quick on a large store. Once a day (the
  first run after 24 hours) a full pass lists everything on both sides and
  copies what the quick runs could have missed.
- **Recovery point for files: about one hour.** A file uploaded in the last
  hour before a disaster may not be in the copy. The restore script lists
  exactly which ones (see [Restore](#restore)).
- **Not versioned history of one file.** Portal file keys are identifiers
  made for each upload, so a key is written once. If the same key were ever
  written twice, the copy keeps the first version.
- **Deleted files stay.** A photo deleted in the portal is still in the
  copy. That is the point of the copy, and it has a cost: see
  [Deleting data on purpose](#deleting-data-on-purpose).

## How it runs

`gg-files-backup.timer` starts `infra/files-backup.sh` every hour. The
script starts one short-lived rclone container (pinned by digest) with a
read-only filesystem, no Linux capabilities and an unprivileged user. The
container reads the file store and writes the destination, then exits.

### Why the container uses the host network

On Azure the destination sign-in is the VM's managed identity, which
containers must not reach. [`gg-imds-guard.sh`](azure.md) drops traffic from
every Docker network to the metadata address, except from the postgres
container. This copy does not ask for another exception. The rclone
container runs with `--network host`, started by root from a systemd unit,
so it is a host process as far as the metadata address is concerned and the
guard's rule never sees it. Nothing that runs inside the stack can start
such a container. The file store is reached by the address of its container
on the Docker bridge, which the host can route to.

The rclone container does get the VM identity, which is the point of it, so
the pinned rclone image sits in the same trust tier as pgBackRest and the
cosign image the deploy uses.

The guard is unchanged by this feature, and the copy keeps working if the
guard is tightened further.

## Set up on Azure

1. Deploy with the template. It creates the container `portalfiles`
   (output `filesStorageContainer`), a time-based immutability policy on it
   (parameter `filesRetentionDays`, 30 by default), a role for the VM that
   can read and write blobs but not delete them, and a lifecycle rule that
   moves old copies to the cool tier. It never deletes a copy by age.
2. On the VM, as root, in the install directory:

   ```sh
   cp infra/files-backup/files-backup.env.example infra/.env.files-backup
   chmod 600 infra/.env.files-backup
   # set GG_FILES_AZURE_ACCOUNT to the backupStorageAccount output and
   # GG_FILES_AZURE_CONTAINER to portalfiles. Leave GG_FILES_AZURE_AUTH=msi.
   sudo infra/files-backup-setup.sh       # a user that can only read the bucket
   sudo infra/files-backup.sh --full      # the first pass; may take a while
   sudo cp infra/systemd/gg-files-*.service infra/systemd/gg-files-*.timer /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now gg-files-backup.timer gg-files-status.timer
   ```

   With managed identity nothing in the file opens Azure. The setup script
   makes a user for the file store that can only list and read the portal's
   bucket and stores its key in the file (mode 600), so the copy can never
   change or delete a live file even if the container is abused. A restore
   still uses the root key from `infra/.env.prod`, because it has to write.
   Run the setup script again for a new key.
3. Check: `sudo infra/files-backup.sh --status` prints `OK`, and
   `infra/doctor.sh` lists the copy under "Recovery readiness".

For another S3 store (Backblaze B2, another cloud) set
`GG_FILES_DEST_TYPE=s3` and the `GG_FILES_S3_*` values. Use a key that
cannot delete, and turn on versioning and a retention lock at that store,
for the reasons in the next section.

## Who can destroy the copy

This follows the same reasoning as the
[database backup](backup-design.md#protection-from-deletes-and-overwrites).

| If the server is taken over | What the attacker can do to the copy |
| --- | --- |
| Identity (`msi`), template defaults | Read it and add files. Cannot overwrite or delete a copied file during the retention period (the policy refuses), and cannot delete at all (the role has no delete). Cannot change the policy, soft delete or versioning: the identity has no management role. |
| Account key (`key`) | Everything the key allows. Only the immutability policy still protects the blobs. Soft delete and versioning do not, because the key can switch them off. Use a key for tests only. |
| Container SAS (`sas`) | Whatever the SAS allows. Give it `r`, `a`, `c`, `w` and `l`, never `d` or `x`, and use a service SAS on the container, not an account SAS. |

What protects the blobs, in order of strength:

1. **The immutability policy.** For the retention period (default 30 days)
   a blob cannot be changed or deleted by anyone, including the account
   owner, whatever the credential. The template creates it **unlocked**,
   which lets an owner shorten or remove it while you are still testing.
   Lock it once you have restored from the copy:

   ```sh
   az storage container immutability-policy show --account-name <acct> \
     --container-name portalfiles --resource-group <rg> --query etag -o tsv
   az storage container immutability-policy lock --account-name <acct> \
     --container-name portalfiles --resource-group <rg> --if-match <etag>
   ```

   A locked policy can never be removed and the period can only be
   lengthened. Do not lock a test install: you could not delete it until
   the period ends.
2. **No delete in the identity's role.** Without the policy, the VM identity
   still cannot delete a copied file.
3. **Blob versioning and soft delete** (account settings, 14 days) cover
   overwrites and deletes by a credential that can write but not change the
   account.

Writing a blob can replace one: Azure has no create-only permission. So the
protection against an overwrite is the policy and the versioning, not the
role. Keep the policy on.

Owner or Contributor on the resource group can change the account. The
VM's identity must never hold a role like that.

The copy is not encrypted by this tool. Azure encrypts storage at rest. If
your policy needs your own keys, that is the storage account's
customer-managed key setting, not this script.

## Monitoring

`infra/files-backup.sh --status` prints a summary and exits 1 on any ALERT.
`gg-files-status.timer` runs it every 5 minutes with `--textfile`, which
writes Prometheus text-format metrics to
`/var/lib/gratis-gis/files-backup/status.prom`, the same way the database
backup does. `infra/doctor.sh` reports the same alerts.

| Signal | Alert when | Metric |
| --- | --- | --- |
| Last finished copy | older than 3 hours (one missed hour is tolerated) | `gg_files_backup_last_success_timestamp_seconds` |
| Last run | it failed | `gg_files_backup_last_run_ok` |
| Full pass | none finished in 49 hours | `gg_files_backup_last_full_timestamp_seconds` |
| No copy ever | 3 hours after the settings file was written | the alert itself |
| Files copied by the last run, errors, duration | for graphs | `gg_files_backup_last_objects_copied`, `gg_files_backup_last_errors`, `gg_files_backup_last_duration_seconds` |
| Status itself stale | file timestamp older than 15 minutes | `gg_files_backup_status_timestamp_seconds` |
| Any of the above | | `gg_files_backup_alert` is 1 |

Failure messages hide SAS signatures and keys. The details are in
`journalctl -u gg-files-backup.service`.

### Azure alerts

Nothing on the VM scrapes the metrics file, so the template (when
`alertContactEmails`, or the budget contacts it defaults to, is not empty)
also creates an action group and four Azure Monitor alert rules that read
the VM's syslog in Log Analytics, where the journal already goes:

- the file copy unit failed, or the status script printed an ALERT line;
- the file copy status has not been printed for 30 minutes (a stopped
  timer prints nothing, so silence is an alert too);
- the same two for the database backup.

Each rule is stateful: one email when the condition starts, and the alert
resolves by itself when it clears. A problem that lasts for hours is one
email, not one every few minutes.

Azure sends these by its own mail path, not the portal's. In a live test on
2.7.0, mail for a VM-start rule reached a Gmail address 3 to 8 minutes late,
and three mails arrived per start (one each for Started, Accepted and
Succeeded). Mail to a second address in another Microsoft 365 tenant never
arrived, although the action group listed the receiver as Enabled, so a
receiver's status cannot show an unconfirmed address. Send a test to every
alert address, and check junk and quarantine for senders at
`azure-noreply@microsoft.com`.

Turn either pair off with `alertOnFileBackup` or `alertOnDatabaseBackup`
if you do not enable that backup, or the silence rule fires every time.
The log lines these rules match come from the scripts' output; check in the
drill (test plan part E) that a stopped timer and a forced failure each
send an email.

A person with Azure Monitor can also alert on the storage account itself
(for example on delete calls), which would show an attack the VM cannot
see. That is not set up by the template.

## Restore

The copy holds every file it has ever seen, up to about one hour before
now, and never loses one. The portal's database knows which files it
refers to. After a restore the two have to be lined up, and which way
depends on what was lost.

### A. The database went back to an earlier time, the file store is intact

You restored the database to a time T with `infra/pitr-restore.sh`
([restore runbook](restore-runbook.md#b-restore-to-a-time-same-server)).

- Files uploaded after T are in the store and not in the restored database.
  They are orphans. Harmless; the housekeeping sweep reports them.
- Files deleted from the portal after T are gone from the store but the
  restored database refers to them. Bring them back from the copy:

```sh
sudo infra/files-restore.sh --list-store /root/store-keys.txt
infra/pitr-missing-objects.sh --bucket-list /root/store-keys.txt --out /root/missing-keys.txt
sudo infra/files-restore.sh --missing /root/missing-keys.txt --dry-run   # see what it would do
sudo infra/files-restore.sh --missing /root/missing-keys.txt
```

`--missing` copies back each wanted key that the copy has. A key that is in
neither place (an upload from the hour before the loss, or a file that
predates the copy) is written to `/root/missing-keys.txt.lost` and the
script exits 3. Those files are gone; list them for the people affected.
Run `pitr-missing-objects.sh` again afterwards: the list should be empty
or equal to the `.lost` file.

It never overwrites a file that is in the store, and never deletes.

### B. The file store was lost (disk gone), the database is fine or restored

Start the stack so the bucket exists, then copy everything back:

```sh
sudo infra/files-restore.sh --all --dry-run
sudo infra/files-restore.sh --all
```

Because the copy holds files that were deleted from the portal, this also
brings back files that nobody refers to. They are orphans; the housekeeping
sweep removes them in time. Then do step A to find anything the database
refers to that the copy does not have (the last hour).

### C. Both were lost

Restore the database first (restore runbook, section C), start the stack,
then run B and A in that order. The restored database decides which files
matter; the copy supplies them.

### Practise it

Run restore on a test install before you need it: delete a few photos from
the store, restore them with `--missing`, and open them in the portal. The
[restore drill](pitr-test-plan.md) records the times.

## Deleting data on purpose

Because nothing is deleted at the destination, removing a person's photos
from the portal does not remove them from the copy. They stay until the
retention period ends and you remove them yourself. For a request that
must be honoured, list the keys from the database before deleting, wait out
the retention period, then delete those blobs with a role that is allowed
to (an administrator, not the VM). Set `filesRetentionDays` with that in
mind: a longer period is safer against an attack and slower to honour a
deletion request. Tell the people who decide on data retention that the
copy exists.

## Cost

Rough, check the current Azure price list: locally redundant hot storage is
about two cents per GB per month, cool storage about half that, and the
transactions of an hourly run are small. A 100 GB file store is a few
dollars a month. The full pass lists every object once a day, which costs a
few cents per million objects.

## What is tested

- `infra/files-backup/files-backup.test.sh` (no Docker): settings checks,
  the status rules, and the scripts against a fake `docker`, so the exact
  command is checked: host network, no capabilities, pinned image, copy only,
  no key on the command line, nothing secret printed.
- `infra/files-backup/azurite.files.test.sh` (CI job "File backup"): a real
  file store and Azurite. First run, a new file copied, a deleted file
  staying in the copy, no rewrite of a stored file, restore of a missing
  key, a key in neither place, a restore that never overwrites, a total
  loss restored, and a failing destination raising the alert.
- **Not proven by Azurite:** managed identity sign-in, the immutability
  policy, soft delete, versioning and the lifecycle rule. They are checked
  in a real subscription (test plan part E), which also gives measured copy
  and restore times.

## Known limits

- The `sam-embed/` cache (regenerable) is left out of the copy, so it stays
  out of locked storage. A restore rebuilds it.
- Thumbnails, avatars and hero images are referenced as loose URLs, so
  `pitr-missing-objects.sh` does not list them. They are in the copy, and
  `--all` restores them.
- The hourly run looks at the last 48 hours by modification time. A file
  whose source time is wrong could be skipped until the daily full pass.
- A store with many millions of objects makes the daily full pass slow. Set
  `GG_FILES_FULL_EVERY_HOURS` higher and watch the alert for the full pass.
- Only the bundled file store (and an external S3 store the portal is
  configured to use) can be the source.
