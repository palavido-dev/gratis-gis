# Running GratisGIS on Azure

> **Status.** The template was deployed to a real subscription three times
> (2026-12-23 for the single VM install, 2026-12-23 and 24 with a managed
> database, 2026-12-27 for a Microsoft Entra sign-in test). Passed on Azure:
> first boot, install, reboot and cold-start recovery, Key Vault seeding and
> an outage fallback, the metadata guard, the database backup to Blob with the
> VM's identity, the file copy and its restore drill, the VM backup, locks,
> log shipping, a point-in-time restore of the database, and the managed
> database path (setup, migrations, restore, failed upgrade and rollback).
> The records, with the version each ran on, are in
> [../testing/azure-tests.md](../testing/azure-tests.md).
>
> Not yet run on Azure: a connection through Bastion, alert email
> delivery, a full day of log volume, the optional settings in
> [azure-hardening.md](azure-hardening.md), and the provider account check
> with a real Entra account (see "Connect Microsoft Entra ID sign-in"). Those
> sections still say "Check on first deploy". The template is not in release
> 2.6.3 or earlier, so use a release that lists it in the changelog, or a
> commit of `main`.

This is Azure support for self-hosted installs. It is the normal
GratisGIS stack (Docker Compose on one Linux VM, see
[deployment.md](../deployment.md)) with the Azure services around it
described as code, so an IT team can read, review and repeat the setup.
Nothing in the application changes: the same images, the same
`infra/install.sh`, the same `infra/doctor.sh`.

The template is `infra/azure/main.bicep`. The example parameters are in
`infra/azure/main.parameters.example.json`.

## The path, start to finish

Read this list once, then follow each link in order. Each step names where
the details are.

1. **Decide.** Where the database runs (on the VM, or a managed Azure
   Database for PostgreSQL server) and which sign-in provider people use.
   [Choose where the database runs](#choose-where-the-database-runs).
2. **Prepare.** Subscription rights, the Azure CLI, an SSH key, three DNS
   names, and a VM size and region that your subscription allows.
   [Before you deploy](#before-you-deploy).
3. **Deploy the template.** [Deploy](#deploy).
4. **Point the three DNS names at the public IP,** and wait until they
   resolve. [Certificates and DNS](#certificates-and-dns).
5. **Install GratisGIS** from Bastion. [Install GratisGIS](#install-gratisgis).
6. **Seed Key Vault** so the install's secrets have one source of truth.
   [Seed Key Vault](#seed-key-vault).
7. **Turn on backups.** On the VM: the database backup to Blob and the file
   copy. With a managed database: the server's own backup, plus the file copy.
   [Database backup](#database-backup-to-blob-storage),
   [File backup](#file-backup-to-blob-storage).
8. **Connect Microsoft Entra ID sign-in.**
   [Connect Microsoft Entra ID sign-in](#connect-microsoft-entra-id-sign-in).
9. **Check it.** Run `sudo /opt/gratis-gis/infra/doctor.sh`, sign in from a
   browser, and, if you use the phone apps, from a phone.
10. **Run it.** [Updating](#updating), [Rotating a secret](#rotating-a-secret),
    [Logs and monitoring](#logs-and-monitoring),
    [Restoring](#restoring).
11. **Remove it,** if it was a test. [Tearing down a test install](#tearing-down-a-test-install).

The same guide covers cost, access and what is not covered yet. The
application inside the VM is the normal self-hosted install described in
[deployment.md](../deployment.md).

## What it creates

One resource group holds everything.

| Resource | Purpose |
| --- | --- |
| Virtual network, one subnet, network security group | Inbound 80 and 443 only. Port 22 is denied from the internet. |
| Public IP (Standard, static) | The address the three DNS names point at. |
| Ubuntu 24.04 LTS VM | Runs the Compose stack. Trusted launch (secure boot, vTPM), SSH key only, system-assigned managed identity. Default size Standard_D4as_v5 (4 vCPU, 16 GB); a new subscription may need another size, see "Check the VM size and quota first". |
| OS disk (128 GB) and data disk (256 GB) | The data disk is mounted at `/var/lib/docker`, so Postgres, uploaded files and Keycloak data live on it. |
| Key Vault (RBAC, purge protection) | Source of truth for the install's secrets. |
| Storage account and a private container | Database backups from pgBackRest. Versioning, soft delete and a lifecycle rule. No public access, no shared key access. |
| Log Analytics workspace, Azure Monitor Agent, data collection rule | System and container logs, plus CPU, memory and disk counters. |
| Recovery Services vault with an Enhanced VM backup policy (daily by default) | Second layer of backup. |
| Azure Bastion (Developer by default) | Admin access with no public SSH port. |
| Optional: budget alert, daily auto-shutdown | Cost controls, off unless you set them. |

Region note: the free Bastion Developer SKU exists only in some regions
and allows one session at a time. Set `bastionMode` to `basic` where it
is not offered (Basic costs money while it exists), or `none` if you
already have a way in.

## Which disk holds what

| Where | What | Protected by |
| --- | --- | --- |
| Data disk, `/var/lib/docker` | Postgres (the portal and Keycloak databases), uploaded files (photos, attachments) in the bundled storage service, other Docker volumes | Continuous database backup to Blob storage (primary), VM backup (second layer) |
| OS disk | Ubuntu, the Git checkout in `/opt/gratis-gis`, `infra/.env.prod` and `infra/.env.pitr` | Rebuilt from the template and Key Vault. The VM backup covers it too. |
| Blob container `pgbackrest` | Encrypted database backups and the write-ahead log | Soft delete, versioning, lifecycle rule, a VM role that cannot delete the container, a delete lock on the account |
| Key Vault | Secrets, one per variable | Soft delete (90 days), purge protection, access by role |

### Files: stored on the data disk (decision, AZ-5)

Photos and uploads stay in the storage service that ships in the stack,
on the data disk. They are not written to Azure Blob Storage. The
reasons: it needs no code change, the field apps and the portal already
work with it, and it keeps the install the same on every host. The cost
is that files are protected by the VM backup (disk snapshots) and
by an hourly copy to a locked Blob container
([file-backup.md](file-backup.md)), not by a point-in-time stream like the
database.

Native Blob storage for files would need a new storage mode in the
portal and in both phone apps' upload paths. It is not built. If your
policy forbids data on VM disks, say so before deploying, because that
is a different project, not a parameter.

### Who can destroy the backups

- The VM's identity gets a custom role on the backup container only. It
  can read, write and delete blobs, which pgBackRest needs to expire its
  own old files. It cannot delete the container, and it is not Storage
  Blob Data Owner or Contributor, which can.
- Blob soft delete (default 14 days), container soft delete and
  versioning are on, so a deleted or overwritten backup file can be
  recovered for that long. The lifecycle rule only trims old versions
  after 30 days.
- Storage account keys are switched off, so the only way in is an Entra
  identity with a role. No storage key exists to leak.
- A `CanNotDelete` lock sits on the storage account and on the
  Recovery Services vault (`deleteLocks`, on by default). Deleting the
  account would take the soft-deleted files with it, so this blocks the
  one-click way to lose everything, and it also blocks deleting the
  container through Azure. It does not protect files inside the container
  (soft delete and the VM's limited role do). An Owner can still remove a
  lock, but that is a separate step that shows in the activity log.
  Anyone with Owner on the resource group can also change roles, so keep
  that group small.
- **Containers on the VM cannot reach the VM's identity.** On Azure, the
  metadata address 169.254.169.254 gives out tokens for the VM's
  identity, which can read every secret in Key Vault and write the
  backups. Code running inside any container (a dependency, the render
  service) could ask for them. `gg-imds-guard` drops traffic from every
  Docker network to that address, except from the postgres container,
  which pgBackRest needs for its sign-in to the backup container. Host
  processes are not affected. How it stays in place:
  - at boot, `gratisgis-imds-guard-early.service` runs before Docker and
    creates the drop rule, so containers Docker restarts at boot never
    have an open path;
  - a watcher (`gratisgis-imds-watch.service`) adds the postgres exception
    when that container starts, so a recreated container is covered at
    once, and removes the old address;
  - a timer re-runs it every minute as a backstop, and it never empties
    the rule set while doing so.
  After the first install, run `sudo systemctl restart gratisgis-imds-watch`
  (it starts by itself from the next boot).
  The exception is by address, so containers must not be able to forge
  postgres's address. keycloak, minio, caddy and script-runner (the
  containers that keep Docker's default capabilities) drop NET_RAW in the
  Compose file, and the app services drop all capabilities. Postgres itself
  is the exception being protected.
  Checked on a real install, also after a reboot: from a container
  `curl -m 3 http://169.254.169.254/metadata/instance?api-version=2021-02-01 -H Metadata:true`
  times out, and `pgbackrest info` from postgres still works. Not yet
  proven: the watcher moving the exception when the postgres container comes
  back on a different address.
- **User scripts:** the script network firewall is not optional on a cloud
  VM ([scripts.md](../scripts.md)). Install it as described there after the
  stack is up (`gg-script-firewall.service` and `.timer`).
- **Snapshots contain the secrets.** The VM backup includes
  `infra/.env.prod`, which holds every secret. Anyone who can restore from
  the Recovery Services vault can read them, so treat restore rights on
  the vault as secret access.

## Why two backup layers

This section describes `databaseMode` `vm`. With `flexible`, the first layer is
the managed server's own point-in-time backup and the second layer is the same
VM backup (which still covers the checkout, the env files and the uploaded files).

1. **Database point-in-time restore is the primary path.** pgBackRest
   archives every write-ahead log segment to the Blob container
   (about a minute behind at most when anything is written). You can
   restore to a chosen minute, onto the same VM or onto a new one built
   from this template. Steps: [restore-runbook.md](restore-runbook.md);
   design: [backup-design.md](backup-design.md).
2. **The VM backup is the second layer.** Azure Backup takes
   snapshots of both disks. Without an agent script they are
   crash-consistent: the files on disk are as they would be after a
   power cut, which Postgres recovers from, but a restore of a snapshot
   can lose up to a day. Use it to get the VM, the checkout and the
   uploaded files back, then bring the database forward from the Blob
   backups. Do not treat a VM snapshot as the way to recover the
   database.

Restoring the data disk alone loses the files written since the last
snapshot. That is the gap that native Blob storage would close.

### The VM backup policy

The VM uses Trusted Launch. Azure Backup's Standard policy supports a
Trusted Launch VM only through API version 2025-01-01 or later, so the
template uses the Enhanced (V2) policy at API 2025-02-01
([Microsoft's Enhanced policy page](https://learn.microsoft.com/en-us/azure/backup/backup-azure-vms-enhanced-policy)).
An Enhanced policy cannot be changed back to Standard later.

| Setting | Default | Notes |
| --- | --- | --- |
| `vmBackupFrequency` | `daily` at `vmBackupTimeUtc` | `every4hours` is the shortest the Enhanced policy allows (six backups a day). |
| `vmBackupSnapshotDays` | 2 | Fast-restore snapshots kept next to the VM, 1 to 30 days. |
| `vmBackupRetentionDays` | 14 | Recovery points kept in the vault. |

Cost: Enhanced policies keep more snapshots than Standard, and Microsoft
publishes no figure for the difference. Snapshots are billed as disk
snapshots (incremental, so they grow with how much data changes). A
backup every 4 hours with 2 days of snapshots keeps about 12 fast-restore
snapshots instead of 2, so expect that part of the bill to be a few times
higher; measure it on the first deploy before turning it on for a real
install. The database backup does not depend on this setting.

### Vault immutability (optional)

`vaultImmutability` is `Disabled` by default. `Unlocked` stops anyone from
deleting recovery points early or shortening their retention, while the
setting itself can still be turned off. The template never sets `Locked`,
because locking is permanent: it cannot be undone, even by the subscription
owner, and a locked vault's recovery points cannot be removed before they
expire. To lock it once you are sure, use the portal (the vault, Properties,
Immutability) or `az backup vault update --immutability-state Locked`
(check `az backup vault update -h` for your CLI version). For a test, leave
it `Disabled` or `Unlocked`; teardown needs it `Disabled` (see below).

## Choose where the database runs

`databaseMode` in the parameters file decides.

| | `vm` (default) | `flexible` |
| --- | --- | --- |
| Database | PostgreSQL in a container on the VM, on the data disk | Azure Database for PostgreSQL Flexible Server, private network only, no public address |
| Backup | Continuous backup to Blob storage with pgBackRest, restore to a chosen minute | The server's own point-in-time backup, set by `pgBackupRetentionDays` |
| Patching and failover | You, with the VM | Azure (high availability is the `pgHighAvailability` setting, off by default) |
| Cost | The VM only | The VM plus the server |
| Where to read next | This page | [external-database.md](external-database.md), "On Azure: let the template create the server" |

Files (photos and uploads) stay on the VM's data disk in both modes, and are
copied to Blob storage hourly ([file-backup.md](file-backup.md)).

With `flexible`, three things change in this guide. The database backup to
Blob section below does not apply (the stack refuses to deploy with
`infra/.env.pitr` present, see "Limits" in
[external-database.md](external-database.md)). `pgAdminPassword` is required
and is not stored in Key Vault. A restored server sits outside the template and
needs its server settings checked again.

## Before you deploy

- An Azure subscription and a resource group where you can create
  resources and role assignments (Owner, or Contributor plus User Access
  Administrator, on the resource group).
- The Azure CLI, signed in (`az login`).
- An SSH key pair. Put the public half in the parameters file.
- Three DNS names you control, for example `gis.example.org`,
  `auth.gis.example.org` and `storage.gis.example.org`.
- Your own object ID (`az ad signed-in-user show --query id -o tsv`)
  for `keyVaultAdminObjectId`, so you can write secrets.

### Check the VM size and quota first

A new pay-as-you-go subscription often cannot create the default size.
New subscriptions can start with a vCPU quota of 0 for some families, and
some sizes show as `NotAvailableForSubscription` in a region. A deploy
that hits this stops with an empty resource group, so check before you
start. Pick a size with 4 vCPU and 16 GB that is open to you:

```bash
az vm list-skus -l eastus2 --resource-type virtualMachines \
  --query "[?contains(name,'D4')].{size:name, restricted:restrictions[0].reasonCode}" -o table
az vm list-usage -l eastus2 -o table | grep -i -E "Total Regional|DASv|Dsv"
```

A size whose `restricted` column shows `NotAvailableForSubscription` cannot
be used. A family whose current limit is 0 needs a quota request: in the
portal, Subscriptions, Usage + quotas, pick the family and request 4
vCPUs, or `az quota` if you use it. Small requests are often approved
within minutes. If your region has nothing open, try a nearby region
(the Bastion Developer SKU is not in every region; see `bastionMode`).

With a managed database (`databaseMode=flexible`), the region must allow both
the VM size and the database size. A region can refuse new managed servers for
a subscription even when VMs are fine. Check the database before creating
anything:

```bash
az postgres flexible-server list-skus -l eastus2 -o table
az vm list-skus -l eastus2 --size Standard_D4as_v7 -o table
```

Set the size in `vmSize`. Sizes in the v3 to v5 series use SCSI disks
and need `diskControllerType` `SCSI`, the default. The v6 and v7 series
only take NVMe: set `diskControllerType` to `NVMe`, and the
template attaches the data disk by its NVMe path
(`/dev/disk/azure/data/by-lun/0`, from the azure-vm-utils package that
Ubuntu 24.04 images ship). A Standard_D4as_v7 VM with NVMe booted and
mounted the data disk correctly in a trial; still check on first deploy
that it is mounted at `/var/lib/docker` (`findmnt /var/lib/docker`).

Azure does not let you change a single VM's custom data (the first-boot
text) after it is created. The template keeps the default text the same
from one version to the next, and CI checks that, so redeploying a newer
template over a running install works. If a release ever has to change that
text, its notes will say so, and the install needs a rebuilt VM (the data
disk and Key Vault carry over) or the new file copied over by hand.

Copy the example parameters, edit them, and look at what will be created:

```bash
cp infra/azure/main.parameters.example.json my.parameters.json
az group create -n gratisgis-test -l eastus2
infra/azure/gg-azure.sh what-if -g gratisgis-test -l eastus2 -p my.parameters.json
```

## Deploy

```bash
infra/azure/gg-azure.sh deploy -g gratisgis-test -l eastus2 -p my.parameters.json
```

The outputs list the public IP, Key Vault name, storage account and
container. Create three A records pointing at the public IP.

The first boot (cloud-init) formats the data disk and mounts it at
`/var/lib/docker`, writes `/etc/gratisgis/azure.env`, installs the
Key Vault boot step, and sets Docker to log to the journal.

## Install GratisGIS

Connect from the Azure portal: the VM, Connect, Bastion, with the user
and key from the parameters. Then:

```bash
curl -fsSL https://raw.githubusercontent.com/palavido-dev/gratis-gis/main/infra/install.sh -o install.sh
GRATIS_ASSUME_YES=1 sudo -E bash install.sh
sudo /opt/gratis-gis/infra/doctor.sh
```

This is the standard install ([deployment.md](../deployment.md)). It
writes `infra/.env.prod` with generated secrets and starts the stack.

With `databaseMode` set to `flexible`, install by hand instead of letting the
installer start the bundled database: clone the repository, run
`./infra/setup.sh`, then follow the three steps of "On Azure: let the template
create the server" in [external-database.md](external-database.md)
(`init-external-db.sh`, the `.env.prod` settings, `./infra/deploy.sh`). The
step-by-step flow is in [deployment.md](../deployment.md) ("The same flow by hand").

Without `GG_REF` the install uses the newest release tag, which may not
have everything this guide describes. Choose the version on the first run:
`GG_REF=<tag or commit>` goes in front of the command, for example
`GRATIS_ASSUME_YES=1 GG_REF=<tag or commit> sudo -E bash install.sh`. A
later `deploy.sh` resolves the ref the same way, so set `GG_REF` again if
you want to stay on that version.

### Fence off user scripts

Needed only if you turn on user scripts, and then required on a cloud VM:

```bash
cd /opt/gratis-gis
sudo install -m 0644 infra/systemd/gg-script-firewall.service infra/systemd/gg-script-firewall.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now gg-script-firewall.service gg-script-firewall.timer
```

### Seed Key Vault

The VM's identity can read secrets but not write them. A person with the
Key Vault Secrets Officer role writes them once. On your own computer:

```bash
az account get-access-token --resource https://vault.azure.net --query accessToken -o tsv
```

On the VM, in the Bastion session (the token lasts about an hour and is
not stored):

```bash
export GG_KV_TOKEN='<paste the token>'
sudo -E /usr/local/sbin/gg-seed-keyvault --dry-run   # names only
sudo -E /usr/local/sbin/gg-seed-keyvault
sudo systemctl restart gratisgis-secrets
unset GG_KV_TOKEN
```

`--dry-run` does not read the vault: it lists every secret it would
store and counts them as "stored" (for example "35 stored, 0 already
there"), even when all of them exist already. The real run leaves existing
secrets alone. To see what the vault holds against the files, run
`sudo infra/azure/scripts/gg-secrets-check.sh` (names only; it exits 0 when
they agree).

To check what is stored, list the secrets from the VM, not from your own
computer. Key Vault only accepts traffic from the VM's subnet (and the ranges
in `adminAllowedIpRanges`), so `az keyvault secret list` from an
administrator's PC fails with `ForbiddenByFirewall` unless that address is
allowed.

Each variable becomes one secret: `POSTGRES_PASSWORD` is stored as
`prod-postgres-password`, `PGBACKREST_REPO1_TYPE` in `.env.pitr` as
`pitr-pgbackrest-repo1-type`. Empty values are stored as `__EMPTY__`.

From now on, `gratisgis-secrets.service` runs before Docker at every
boot, reads the secrets with the managed identity, and rewrites the two
env files (owner root, mode 0600). If Key Vault cannot be reached it
keeps the files already on disk, so a vault outage does not stop a
server that has booted before.

Values in Key Vault win over the env files at every boot or restart of
that unit. A variable that only the file has (an upgrade can add a
generated secret) is kept and logged by name as "not in Key Vault yet", so
a reboot never removes it. After such an upgrade, run the seed command
again; it skips secrets that already exist and adds the new ones. To drop
file-only variables on purpose, run
`sudo GG_SYNC_PRUNE=1 /usr/local/sbin/gg-secrets-sync`.

Honest limit: Compose needs the values in a file, so the secrets are on
the VM's disk too. Key Vault is the source of truth, the audit trail and
the way a rebuilt VM gets them back, not a way to keep them off the disk.
Reading them without a file needs `_FILE` support in the stack, which is
not built.

### Database backup to Blob storage

Only for `databaseMode` `vm`. With a managed database, skip to the file copy.

Create `infra/.env.pitr` from the deployment outputs, then run
`infra/pitr-setup.sh` as described in [backup-design.md](backup-design.md):

```
PGBACKREST_REPO1_TYPE=azure
PGBACKREST_REPO1_AZURE_ACCOUNT=<backupStorageAccount output>
PGBACKREST_REPO1_AZURE_CONTAINER=pgbackrest
PGBACKREST_REPO1_AZURE_KEY_TYPE=auto
PGBACKREST_REPO1_CIPHER_PASS=CHANGE_ME
```

`CHANGE_ME` is the marker `pitr-setup.sh --new-key` replaces with a
generated passphrase. Without that line the script stops with
"CIPHER_PASS is not set". After it prints the passphrase it waits for you
to type `SAVED` once the passphrase is in your password manager, so run it
in an interactive session (the Bastion terminal). If it was run without a
terminal it exits 1 after writing the passphrase to `infra/.env.pitr`:
read it from there, save it, and run the script again without `--new-key`.

`auto` means pgBackRest signs in with the VM's managed identity, so no
storage key exists anywhere. Seed the file into Key Vault afterwards
with the same seed command. Keep the cipher passphrase somewhere other
than this VM too: without it the backups cannot be read.

With the metadata guard above in place, pgBackRest reaches the identity
only from the postgres container.

Checked on a real install: the pgBackRest in the Postgres image accepts
`auto`, reaches the container through the subnet's service endpoint, and
completed a full backup and a restore to a chosen minute.

### File backup to Blob storage

The template also creates a container for an hourly copy of photos and
files (output `filesStorageContainer`), with a time-based immutability
policy (`filesRetentionDays`, 30 by default, created unlocked) and a role
for the VM that can read and write blobs but not delete them. Setting it
up, locking the policy and restoring: [file-backup.md](file-backup.md).

The copy runs as a short-lived container on the host network, started by
root from a systemd unit. That keeps the metadata guard above exactly as it
is: no container on a Docker network gets the VM's identity, and no extra
exception is added for it.

## Connect Microsoft Entra ID sign-in

GratisGIS does not keep a password directory of its own for your staff. The
Keycloak service in the stack sends people to your Entra ID, and the portal
receives the signed result. Everything is set up in the portal under
**Admin > Sign-in**, which only admins see. You never need the Keycloak admin
console. The steps are the four the page lists: add a method, test it, set
roles, and optionally require it. The general guide, with recipes for other
providers, is [sign-in-providers.md](../sign-in-providers.md). What follows is
the Azure and Entra part.

Needs before you start: the portal is open over https at its real name (Entra
only accepts https redirect addresses), you can sign in to the portal as an
admin, and you can create an app registration in your Entra tenant.

1. In the portal, open **Admin > Sign-in** and choose **Add Microsoft (Entra
   ID)**. The page shows the **Redirect address** to register. It has the form
   `https://<auth name>/realms/gratis-gis/broker/<short name>/endpoint`.
2. In the Entra admin center, create an app registration for it (single
   tenant, platform **Web**, that redirect address) and a client secret. Copy
   the secret value at once, Entra shows it once, and note its end date: you
   enter that date in the next step so GratisGIS can warn you before it ends.
3. Back in the portal, enter the **Directory (tenant) ID** (a long ID; the
   page refuses `common`, `organizations` and `consumers`), the **Application
   (client) ID**, the **Client secret**, the **Button name** people will see
   and a **Short name** (the form suggests `microsoft`; use that, it is what the
   redirect address shows), which cannot be changed later. Choose **Role for new
   people** (Viewer or Contributor), the secret's end date (**Client secret
   ends**) and add the method.
4. **Test it** (step 2 of the page). Open the portal in a private window, use
   the new button, sign in, and come back to the page. The method then shows as
   tested. Nobody is locked out by adding a method.
5. Optional, **set roles** (step 3): match Entra groups to roles. Entra sends
   group IDs, not names, so add a **Groups claim** under Token configuration in
   the app registration, and enter the IDs, or pick the groups by name with
   **Look up groups from Microsoft**, which needs the Graph permission
   **Group.ReadBasic.All** with admin consent and the client secret saved on the
   method's page (see docs/sign-in-providers.md). Entra sends no groups at all for a
   person in more than about 200; that person keeps the role they have and a
   new person gets the default role.
6. Optional, **require it** (step 4): then nobody can sign in with a portal
   password except one **emergency admin**, a local admin account that works
   if Entra is down. The server refuses to turn this on without an emergency
   admin, and you must have signed in through the method yourself first. People
   who already have a portal password must sign in through Entra once before
   you turn it on, so the two accounts are linked; the page lists who has not
   yet. Details and the way back are in
   [sign-in-providers.md](../sign-in-providers.md) ("Require your provider").
   The phone apps, the QGIS plugin and the ArcGIS Pro add-in are held to the
   same rule.

If saving group roles or turning on the requirement fails with a 403 on an
install that was set up before the current release, run `./infra/deploy.sh`
once: it adds the sign-in claims to the apps, and `infra/doctor.sh` reports if
that step is missing.

A person whose Entra account has no email address signs in without one. They
get no emails from the portal until an administrator adds an address in
**Admin > Users**.

### When someone leaves

Disabling a person in Entra stops new sign-ins. It does not by itself end a
portal session that is already open: that lasts up to one hour idle or ten
hours in total, and a phone or plugin sign-in lasts longer
([auth-model.md](../auth-model.md#when-an-identity-provider-turns-someone-off)).
Do both, and do them together:

- disable the person in Entra (and use Entra's revoke sessions);
- turn the member off in **Admin > Users**, which takes effect within about ten
  seconds.

**Keep checking with the provider** is an optional extra on a saved method's
page. When on, the portal asks Entra whether a person's account is still on while
they use it, so a disabled person loses access within minutes instead of at the
end of the session. It is off by default. Treat it as not yet proven against a
real Entra account: the pieces were tested against Entra's own responses and
against a real Keycloak, but the finished feature has not been run with a real
Entra account yet ([../testing/sign-in-tests.md](../testing/sign-in-tests.md)).
It needs the app registration's client secret, and turning it on makes Keycloak
keep each person's Entra tokens in its own database, so keep that disk and its
backups encrypted (Azure encrypts managed disks at rest with platform keys by
default; the template does not set customer-managed keys).

The VM needs to reach `login.microsoftonline.com` on 443 for sign-in and for the
check. See [network-requirements.md](../network-requirements.md).

## Changing the proxy configuration

Caddy reads its Caddyfile from a single-file bind mount. When a checkout
replaces that file, a running Caddy keeps the old one, and neither
`caddy reload` nor a container restart picks up the new file; only a new
container does. `infra/deploy.sh` checks which file Caddy is serving and
recreates the container when it differs, so a normal upgrade picks up proxy
changes. If you edit the Caddyfile by hand, recreate it yourself:
`docker compose -f infra/docker-compose.prod.yml --env-file infra/.env.prod up -d --force-recreate --no-deps caddy`.

## Rotating a secret

Change the secret in Key Vault (a new version of the same secret), then
on the VM:

```bash
sudo systemctl restart gratisgis-secrets
cd /opt/gratis-gis && sudo ./infra/deploy.sh
```

The same applies to settings you edit in `infra/.env.prod` (for example
`POSTGRES_URL_PARAMS`): the vault replaces the file at every boot, so a
setting changed only in the file is undone silently. Store it with
`sudo infra/azure/scripts/gg-vault-update.sh NAME[,NAME]` (existing
secrets are otherwise left alone). `doctor.sh` lists, by name, the variables
that differ between the vault and the file.

Some secrets need more than a new value: the credential encryption key
has a re-encrypt procedure that must run first
([secret-rotation.md](../operations/secret-rotation.md)). Never change
the backup passphrase once backups exist. Key Vault keeps old versions,
which helps a rollback. Any rotation schedule is your policy; the stack
does not enforce one.

## Updating

The application and the Azure resources update separately.

**The application.** From a Bastion session on the VM:

```bash
cd /opt/gratis-gis
sudo ./infra/upgrade.sh --check     # look first, changes nothing
sudo ./infra/upgrade.sh             # newest release
sudo ./infra/doctor.sh
```

`upgrade.sh` stops the site, copies the data and files to a safety folder,
installs the release, checks it, and puts the safety copy back by itself if the
check fails. It wants about 20 GB of free disk for building. Read the release's
section of the [CHANGELOG](../../CHANGELOG.md) first, and
[UPGRADING.md](../UPGRADING.md) for the rest, including how `deploy.sh` checks
the release signature (it needs the outbound hosts listed below). After an
upgrade that adds a secret or setting, run the Key Vault seed again (see
"Seed Key Vault"), or a reboot can undo it. With a managed database, the
upgrade cannot copy the server: it stops until you confirm the server's own
backups are on, and a rollback after a database change is a restore of the
server to a time ([external-database.md](external-database.md), "Limits").

**The template.** A newer template is applied with the same commands as the
first deploy: `what-if` first, read what it would change, then `deploy`
(`infra/azure/gg-azure.sh`). The template keeps the VM's first-boot text the
same between versions so this works on a running install; a release note says
if it ever cannot.

**The operating system.** Ubuntu security updates follow the image's defaults
unless you set `patchMode`; see [azure-hardening.md](azure-hardening.md).

## Restoring

| What was lost | Where the steps are |
| --- | --- |
| The database, on the VM (`vm` mode), to a chosen minute | [restore-runbook.md](restore-runbook.md), parts A to C |
| The database, on a managed server | The server's point-in-time restore makes a new server with a new name; what to do next is in [external-database.md](external-database.md), "Limits" (restored server settings, Key Vault, `POSTGRES_HOST`) |
| Photos and uploaded files | [file-backup.md](file-backup.md), "Restore" |
| The VM itself | [Rebuilding after losing the VM](#rebuilding-after-losing-the-vm), below |
| Everything, as a portal archive | **Admin > Backup**, see [deployment.md](../deployment.md) |

### Rebuilding after losing the VM

Run once on a test install (see [../testing/azure-tests.md](../testing/azure-tests.md),
A3): from the loss to a restored, backed-up portal took about an hour with
hand workarounds that the steps below no longer need. With the images
pulled, not built, expect 30 to 35 minutes plus the database restore.

1. Redeploy the same template into the same resource group:
   `infra/azure/gg-azure.sh deploy -g <group> -l <region> -p <parameters>`.
   When no GratisGIS VM is left in the group, `gg-azure.sh` lists the role
   assignments that point at the lost VM's identity (Azure refuses to update
   them) and asks before removing them (`--yes` answers for you). It touches
   only this template's three assignments, and only after Entra says the
   identity no longer exists; if it cannot check, or the VM lookup fails, it
   removes nothing. If the deploy fails with
   `CloudInternalError` on the Recovery Services backup policy, run the same
   deploy again. It is safe to repeat and usually clears on the second run.
2. Install Docker and clone the repository at the same release, as in
   [restore-runbook.md](restore-runbook.md), part C. The secrets service
   writes `infra/.env.prod` and `infra/.env.pitr` from Key Vault by itself. It is not
   stored in Key Vault yet on installs deployed from release 2.7.0, so make
   `infra/.env.files-backup` by hand (the storage account name is in the
   deployment outputs) and keep a copy with your other recovery secrets.
3. Build the database image only, restore the database, then run
   `infra/deploy.sh`, which pulls the other images, as in
   [restore-runbook.md](restore-runbook.md), part C and "After every restore".
   `pitr-restore.sh` works with the metadata guard on and, from a script,
   takes `--confirm-phrase 'RESTORE LATEST'`.
4. Restore the stored files: [file-backup.md](file-backup.md), "Restore", and
   check with `pitr-missing-objects.sh`. Treat "0 referenced keys" with a
   non-empty bucket as a failed check, not a clean one (the script now warns).
5. Take a full database backup and the file copy, and run `infra/doctor.sh`.

Practise a restore before you need one: [operator-checklist.md](../operations/operator-checklist.md), section 5.

## Access

- **Admin:** Bastion, with an SSH key. No public SSH port exists. The
  Developer SKU supports only the portal (no native client, no file
  transfer) and one session at a time.
- **Key Vault and the backup container** accept traffic from the VM's
  subnet only. To reach them from an office, add its public range to
  `adminAllowedIpRanges`.
- **People:** the portal at the public name. Sign-in options (including
  Microsoft Entra ID) are covered in [sign-in-providers.md](../sign-in-providers.md).

## Certificates and DNS

Create the three A records and wait until they resolve to the VM's public
IP before the first deploy (`getent hosts <name>` on the VM). Caddy's first
certificate attempts fail while a name does not resolve, and Let's Encrypt
then rate-limits retries.

Caddy gets certificates from Let's Encrypt for all three names, which
needs inbound 80 and 443 from the internet and the three A records to
resolve to the VM's public IP before the install finishes. To use your
own certificate instead, or to put a gateway in front, follow
[behind-a-waf.md](../operations/behind-a-waf.md): it covers supplied
certificates (the `infra/caddy-certs/` folder, an internal authority via
`NODE_EXTRA_CA_CERTS`), the trusted proxy settings and what to allow
through the firewall. It is not a template setting, and it has not been
tested with a real Azure Application Gateway or Front Door.
`webSourcePrefix` can narrow who may reach 80 and 443, but phones on
cellular and the Let's Encrypt check need the internet.

## Outbound connections the VM needs

The full, code-checked list is in [network-requirements.md](../network-requirements.md).
For this template, also: the Azure instance metadata service
(169.254.169.254) and `*.vault.azure.net` for secrets, `*.blob.core.windows.net`
for backups, and the Azure Monitor agent endpoints for logs
(`global.handler.control.monitor.azure.com`,
`<region>.handler.control.monitor.azure.com` and
`<workspace-id>.ods.opinsights.azure.com`). Everything else (GitHub, Let's
Encrypt, map tile and geocoding services) is as listed there, with these
additions:

- **Release deploys.** Deploying a release tag checks the signed release
  manifest and then pulls the GratisGIS images by digest. That needs
  `tuf-repo-cdn.sigstore.dev` and `rekor.sigstore.dev`, `ghcr.io` and
  `pkg-containers.githubusercontent.com` (the image layers), the pinned
  cosign image from `ghcr.io/sigstore/cosign`, and github.com with its
  download hosts (the manifest download redirects to
  `release-assets.githubusercontent.com`, which network-requirements.md
  lists). See [UPGRADING.md](../UPGRADING.md).
- **Sign-in with Entra.** `login.microsoftonline.com` on 443, from people's browsers
  and from the VM (Keycloak exchanges the sign-in code, and the optional
  account check asks Entra again).
- **File copy.** The rclone and mc images come from Docker Hub, which
  needs `registry-1.docker.io`, `auth.docker.io` and
  `production.cloudflare.docker.com`.

A firewall that blocks the install or build hosts fails during the
install or build. A firewall that blocks the signature check hosts fails
at upgrade time, when a release tag is deployed: `deploy.sh` stops before
pulling anything, so the running version stays up.

## Logs and monitoring

Backup alerts: with `alertContactEmails` (or budget contacts) set, the template emails when the database backup or the file copy fails, reports a problem, or stops reporting. See [file-backup.md](file-backup.md#azure-alerts).

Syslog (warnings and above for system facilities, informational and
above for containers and the backup units) and CPU, memory and disk
counters go to the Log Analytics workspace, default retention 30 days.
Containers log through Docker's journald driver, so `docker logs` still
works. The driver writes container output as facility `user` at level
info, so the data collection rule takes `user` and `daemon` at info and
above. Without that, Keycloak's sign-in events and the request log never
arrive.

Two optional logs for security tools go to the same container output:
the request log (`REQUEST_LOG=1`, see
[request-log.md](../operations/request-log.md)), and Keycloak's own
sign-in and admin events, which are on by default and kept for
`KEYCLOAK_EVENTS_RETENTION_DAYS` (90). Admin > Audit can be downloaded
for a date range. Starter queries for them, against the `Syslog` table, are
in request-log.md.

Cost: Log Analytics charges per GB stored. A small install produces well
under 1 GB a month (a few dollars at most, and the first 5 GB a month per
billing account is free), mostly the request log, which writes one line per
request. A load test or a debug log level can produce far more, so
`logDailyCapGb` (2 GB by default, about $140 a month at the very most)
stops collection for the rest of the day when reached. That would also
stop the sign-in events, so the template emails at 80 percent of the cap
and when it is hit (to `alertContactEmails`). With no alert contacts set,
the cap is not applied, so collection never stops unseen. Keycloak keeps
its own sign-in events for 90 days, so a gap can be filled from there. To pay less without a cap,
set `logTransformKql` to filter the stream before it is stored, or
`collectContainerLogs` to `false` for system logs only. These sizes are
estimates, not measurements: look at the workspace's Usage and estimated
costs after the first week.

Checked on a real install: a container line (a Keycloak sign-in event, a
request log line) arrives in `Syslog` with `Facility` `user`. Still to check:
that the alerts for the cap exist and fire (the second alert reads
`_LogOperation` rows with `OverQuota`, Microsoft's documented query).

## Defender for Servers and scanning

The template does not enable Microsoft Defender for Servers; that is a
subscription-level choice. If you enable it, real-time scanning of the
Postgres data directory can slow the database. Microsoft documents path
exclusions for the Linux sensor with `mdatp exclusion folder add`. We
have not measured this: test the exclusion on a non-production copy
first and compare query times with and without it, rather than assuming.
The paths that matter are under `/var/lib/docker/volumes/` (the Postgres
volume). Do not exclude the checkout or the env files.

## Cost

Estimates for US East at pay-as-you-go prices. Treat them as rough and
check the Azure pricing calculator for your region and size.

| Setup | Monthly |
| --- | --- |
| VM left running all month (D4as_v5, both disks, backups, IP, logs) | about $190 to $215 |
| VM deallocated outside test sessions (about 60 hours a month) | about $75 to $90 |

A deallocated VM stops compute billing only. Disks, the public IP, VM
backups, Key Vault and the storage account keep billing. For a test,
set `autoShutdownTimeUtc` and a budget (`budgetContactEmails`,
`budgetAmount`), and use `infra/azure/gg-azure.sh stop` and `start`.

**A budget keeps its start date.** Azure refuses to change the start date of a
budget that exists ("Start date of budgets cannot be updated"), and
`budgetStartDate` defaults to the current month. So once a budget exists, a
deploy in a later month fails unless the date is the one the budget has.
`gg-azure.sh` reads the existing `<namePrefix>-monthly` budget and passes its
date for you (it stops if your parameters file sets a different one, and only
warns if you are not allowed to read budgets). If you run `az deployment group
create` yourself, set `budgetStartDate` to the date the budget already has,
without a time (Azure may show `2026-11-01T00:00:00Z`; use `2026-11-01`).

**What it costs to leave a managed database server stopped.** Azure starts a
stopped Flexible Server again by itself after 7 days, and it then bills like
a running one. To keep one off, stop it again every week, or delete it
(after you have a backup you trust). The same applies to a server made by a
point-in-time restore.

## Tearing down a test install

Deleting the resource group does not remove everything on its own, and
for a test that ran a VM backup it fails until you do these steps in order.

1. **Locks.** The delete locks block deleting the group. Remove the two
   `no-delete` locks on the storage account and the Recovery Services
   vault (`az lock delete`), or deploy a test with `deleteLocks` false.
2. **VM backup.** Azure enforces soft delete on Recovery Services vaults
   and it cannot be turned off, so deleted backup data stays for 14 days
   (the default, free for the first 14 days of vaulted data). Stop
   protection and delete the data
   (`az backup protection disable ... --delete-backup-data true --yes`).
   The items stay soft deleted for 14 days at no charge. A vault holding
   only soft-deleted items can then be deleted and goes into a soft-deleted
   state, so delete the vault, then the group. The vault name lingers for
   14 days: a rebuild in that time should use a new `namePrefix`. If
   vault immutability was turned on, set it back to `Disabled` first; a
   locked vault cannot be emptied early at all.
3. **Snapshot group.** Fast-restore snapshots live in a separate resource
   group that Azure Backup creates, named from `<resource group>-snapshots`
   plus the region and a number (for example `gratisgis-test-snapshots_eastus2_1`).
   Deleting the main group leaves it behind and it keeps billing. Delete it
   after the VM backup is gone.
4. **File copy policy.** The files container has a time-based retention
   policy (`filesRetentionDays`, 30 by default, created unlocked). For a
   test, deploy with `filesRetentionDays` set to 1 (unlocked, never lock
   it on a test) and delete the policy before deleting the account
   (`az storage container immutability-policy delete`, with the policy's
   etag), or wait a day. Check in the first drill whether it blocks
   deleting the account while files are inside it.
5. **Delete the group** (`az group delete`), then the snapshot group.
6. **Key Vault** has purge protection: its name stays reserved for 90 days
   after deletion, and a redeploy with the same names can then fail. For a
   test you rebuild often, set `keyVaultPurgeProtection` to false.
7. **Custom roles** outlive the group. They are free, but remove them:
   `az role definition delete --name <roleName>` for each role whose name
   starts with your `namePrefix`.

Deleting only the VM keeps the data disk on purpose (`deleteOption` is
`Detach`).

## Hardened and locked-down installs

Hardened images, your own container registry, platform patching and
notes on outbound traffic, Defender and scanning are in
[azure-hardening.md](azure-hardening.md). All of it is optional.

## Not covered yet

- Native Blob storage for files (see "Files" above).
- Secrets read without an env file (`_FILE` support).
- Application Gateway, Front Door or a WAF in front of the portal. The
  settings and steps are in [behind-a-waf.md](../operations/behind-a-waf.md),
  but they have not been tested with a real Azure Application Gateway or
  Front Door, and the template does not create one.
- Private endpoints and a VM with no public IP.
- Customer-managed encryption keys for the disks and storage.
- Immutable (WORM) storage for the database backup. pgBackRest deletes its
  own expired files, which immutability would block until the lock ran out.
  If a policy requires it, the retention settings need to be designed
  together. The file copy does use a retention policy
  ([file-backup.md](file-backup.md)).
- A repeat of the whole-VM rebuild with the fixes in place (A3 was run with
  hand workarounds). Restoring the database to a
  chosen minute was timed on Azure (69 seconds from an empty directory to an
  open database, on a small database; see
  [../testing/azure-tests.md](../testing/azure-tests.md)). The restore drill
  ([pitr-test-plan.md](pitr-test-plan.md)) records the rest.
