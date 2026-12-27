# Using a database outside the stack

> **Status.** Run against Azure Database for PostgreSQL Flexible Server
> (PostgreSQL 17, private access, no high availability) in a trial: database
> setup as the server administrator, all migrations as the plain owner login
> over `sslmode=verify-full`, a moved install (dump and restore) and the way
> back, partition maintenance, a point-in-time restore, upgrades with a forced
> failure and rollback, Key Vault re-seeding and a reboot, and prints and map
> books. The organization isolation suite, which probes every route through
> the restricted logins of a multi-organization install, passed on the real
> server on 2026-12-24 (575 of 575 tests, from an unmodified checkout of
> commit `3dfeb1f6`). That shows our own suite holds on one managed server. It
> is not the same as a multi-organization install run by real users: no
> second organization has been run there for any length of time. See "Running
> the isolation suite yourself" and "Limits" for what is and is not covered.

By default the stack runs its own Postgres in a container on the same
machine. Some IT teams want the database on a separate server: a managed
service such as Azure Database for PostgreSQL, or a Postgres on another
VM. This page is how to point GratisGIS at one. The bundled database stays
the default, and an install that does not follow this page is unchanged.

## What you need

- PostgreSQL 17 with PostGIS (3.6 or newer) and these extensions allowed:
  `postgis`, `postgis_topology`, `uuid-ossp`, `pgcrypto`, `pg_trgm`,
  `btree_gin`, `pg_partman`. `postgis_topology` and `pg_stat_statements`
  are optional (Azure always preloads `pg_stat_statements`).
- An administrator login that can create roles, databases and extensions
  (a superuser, or on Azure the administrator login). It is used once and
  never stored in `.env.prod`.
- The portal host must reach the server on its port. Use a private
  network (see "Encryption" below).
- Docker Compose 2.24.4 or newer (the override file uses `!reset`).

On Azure, set the server parameter `azure.extensions` to include the
extensions above before the first step, or `CREATE EXTENSION` is refused.

## Steps

1. Run the setup script once, from any machine that can reach the server:

   ```sh
   ADMIN_DATABASE_URL='postgresql://admin:...@myserver.example:5432/postgres?sslmode=require' \
   POSTGRES_USER=gratisgis POSTGRES_DB=gratisgis \
   POSTGRES_PASSWORD='...' KEYCLOAK_DB_PASSWORD='...' \
   infra/init-external-db.sh
   ```

   It creates the owner login, the app database, the `keycloak` login and
   database, installs the extensions and gives the owner what it needs.
   It is safe to run again. On a database it creates, only the owner login
   and the administrator running the script can connect; a login of your own
   (reporting, monitoring) needs `GRANT CONNECT ON DATABASE <database> TO <login>;`.
   A database that already existed is not changed and stays open to every
   login on the server until you run the two lines the script prints.

2. In `infra/.env.prod` set the same `POSTGRES_USER`, `POSTGRES_DB`,
   `POSTGRES_PASSWORD` and `KEYCLOAK_DB_PASSWORD`, and add:

   ```sh
   POSTGRES_HOST=myserver.example
   POSTGRES_PORT=5432
   POSTGRES_URL_PARAMS=?sslmode=require
   ```

   `POSTGRES_URL_PARAMS` is added to the portal's and Keycloak's
   connection strings.

3. Add the override file to every compose command:

   ```sh
   docker compose -f infra/docker-compose.prod.yml \
     -f infra/docker-compose.external-db.yml --env-file infra/.env.prod up -d
   ```

   The bundled `postgres` service is not started, and nothing waits for it.

## Encryption: read this first

With `sslmode=require` the connection is encrypted, but most clients do not
check who they are talking to. Keycloak (its JDBC driver), `pg_dump` and
`pg_restore` accept any certificate; only the portal's own Node driver
verifies it. To check the server's identity everywhere:

1. Save the server's root certificate chain on this host (for Azure
   Database for PostgreSQL, the root certificates Microsoft publishes for
   the service, as one PEM file) and set `POSTGRES_CA_FILE` in
   `infra/.env.prod` to its path.
2. Set `POSTGRES_URL_PARAMS=?sslmode=verify-full&sslrootcert=/etc/gratisgis/db-ca.crt`.
   The file shows up at that path inside every container, so the same
   setting serves the portal, Keycloak and the backup tools.
3. Set `POSTGRES_MIGRATE_URL_PARAMS=?sslmode=require&sslaccept=strict&sslcert=/etc/gratisgis/db-ca.crt`.
   The migration tool (Prisma) ignores `sslrootcert` and `verify-full` and
   would accept any certificate; these are its own names for the same
   check. Do not skip this line.

`verify-full` also checks that the host name matches the certificate, so
`POSTGRES_HOST` must be the server's own name, not an IP address.

`deploy.sh` stops if `POSTGRES_CA_FILE` is missing or empty, or if you use
`verify-full` (or a certificate) without the migration line above, and prints
the line to add. Both `deploy.sh` and `doctor.sh` warn when the mode is
anything but `verify-full`.

What the CA file does and does not do depends on the server. With a private
CA, only the file makes a connection work, so a different CA, no CA and a wrong
host name are all refused (`infra/external-db-tls.test.sh` checks this for
psql, the portal's Node driver, Keycloak's JDBC driver and Prisma). Azure
Database for PostgreSQL uses public root certificates, so on Azure the file
is not what lets a client connect, and "no CA is refused" does not hold:

- psql, `pg_dump`, `pg_restore` and Keycloak: connect with the root bundle
  and refuse a wrong host name, as tested on a real server.
- The portal's Node driver trusts public roots on its own, so it connects
  without the file too. Its host name check is what protects you.
- Prisma (migrations) connected on a real server even with an unrelated CA
  file. Treat its check as weaker than the others and rely on the private
  database subnet.

The certificate file is therefore a way to restrict trust to the two roots
below where the client honors it, not a guarantee for every client. Keycloak
is tested through its driver, not the full container.

The bundle holds two roots. Download each file from its publisher and check
the SHA-1 thumbprint (below) before you trust it:

- DigiCert Global Root G2:
  https://cacerts.digicert.com/DigiCertGlobalRootG2.crt,
  thumbprint `DF3C24F9BFD666761B268073FE06D1CC8D4F82A4`
  (the publisher's page is https://knowledge.digicert.com/general-information/digicert-trusted-root-authority-certificates)
- Microsoft RSA Root Certificate Authority 2017:
  https://www.microsoft.com/pkiops/certs/Microsoft%20RSA%20Root%20Certificate%20Authority%202017.crt,
  thumbprint `73A5E64A3BFF8316FF0EDCCC618A906E4EAE4D74`
  (index: https://www.microsoft.com/pkiops/docs/repository.htm)

Both `.crt` files are DER, not PEM. Convert each, check it, and join them:

```bash
openssl x509 -inform DER -in DigiCertGlobalRootG2.crt -out g2.pem
openssl x509 -inform DER -in "Microsoft RSA Root Certificate Authority 2017.crt" -out msroot.pem
openssl x509 -noout -fingerprint -sha1 -in g2.pem     # compare with the thumbprint
openssl x509 -noout -fingerprint -sha1 -in msroot.pem
cat g2.pem msroot.pem | sudo tee /etc/gratisgis/azure-db-ca.pem >/dev/null   # then POSTGRES_CA_FILE=/etc/gratisgis/azure-db-ca.pem
```

Microsoft lists which roots Azure services use at
https://learn.microsoft.com/azure/security/fundamentals/azure-ca-details.
Roots rotate, so check that page when you rebuild the file.

**Key Vault installs: change the vault too.** On an Azure install, the vault
values replace `infra/.env.prod` at every boot. Turning on certificate
checking only in the file is undone by the next reboot, which silently goes
back to `sslmode=require`. After editing `POSTGRES_URL_PARAMS`,
`POSTGRES_MIGRATE_URL_PARAMS` or any other setting, store the new values in the
vault as well:

```bash
sudo infra/azure/scripts/gg-vault-update.sh POSTGRES_URL_PARAMS,POSTGRES_MIGRATE_URL_PARAMS
```

`doctor.sh` lists, by name only, every variable that differs between the vault
and `.env.prod` (the same check is `infra/azure/scripts/gg-secrets-check.sh`).

## On Azure: let the template create the server

`infra/azure/main.bicep` can create the server for you. Add
`"databaseMode": { "value": "flexible" }` and `"pgAdminPassword": { "value": "..." }`
to the parameters file (the other `pg...` parameters have defaults: size,
storage, version, backup days, tuning). It then also creates:

- a subnet (`db`) delegated to the database service, and a private DNS zone
  linked to the network, so the server has **no public address** and only
  machines in the virtual network can reach it;
- the server, with point-in-time backups for the days you set (7 to 35),
  the extensions the portal needs allowed, and the settings from
  `docker-compose.prod.yml` (planner, memory, logging) applied as server
  parameters;
- a delete lock on the server (turn off with `deleteLocks=false` for a test).

Give the password on the command line without putting it in shell history
or a file you keep: `-p pgAdminPassword="$(read -rs p; echo "$p")"`, or a Key
Vault reference in the parameters file. Do not commit the parameters file.

The server has no public address, and the `db` subnet only accepts the
database port from the app subnet. Transport is pinned to TLS 1.2 or newer.
`sslmode=require` encrypts but does not check the server's identity; the
target for a real install is `verify-full` with a certificate file that holds
both of the roots Azure uses (DigiCert Global Root G2 and Microsoft RSA Root
Certificate Authority 2017, because they rotate), as in "Encryption" above,
including what that does and does not check for each client. Store the
settings in Key Vault too, or a reboot undoes them.

Geo-redundant backup (`pgGeoRedundantBackup`) is a decision to make before
creating the server you will keep: it cannot be changed afterwards. It is off
by default.

Alerts: with an alert email set, the template alerts when the server stops
answering (`is_db_alive`), when storage passes 85 percent, and when Azure
reports the server unhealthy. The alerts for the VM's own backup tool stay on
until you set `vmDatabaseRetired` to `true` after moving the data (below), so
a failing backup of the database that still holds your data is not silent.

The default, `"databaseMode": "vm"`, changes nothing: the database stays in
Docker on the VM. The output `databaseHost` is the server's name inside the
network.

Then, on the VM (through Bastion), as the installation steps above:

1. Run `infra/init-external-db.sh` with the administrator login and
   `sslmode=require`. The administrator password is not stored in Key Vault:
   the VM can read the whole vault and never needs that login after this.
2. Put `POSTGRES_HOST` (the `databaseHost` output) and
   `POSTGRES_URL_PARAMS=?sslmode=require` in `infra/.env.prod`, then
   seed Key Vault (`infra/azure/scripts/gg-seed-keyvault.sh`) so the boot step
   keeps them.
3. `./infra/deploy.sh`. It sees the external host and uses the override.

In the trial, all 20 server parameters the template sets were accepted and
read back by `gg-pg-params.sh --check`. 19 were confirmed to take effect
without a restart; the twentieth was not checked. Microsoft documents the two TLS settings, `ssl_min_protocol_version`
and `require_secure_transport`, as dynamic too.

## Moving an existing install

For an install that already runs the bundled database. Do this at a quiet
time; the portal is unavailable from step 2 until step 6 finishes.

1. Create the server and set it up (the steps above) but do not point the
   stack at it yet. If the install uses the multi-organization logins
   (`GRATIS_TENANCY=multi`), create the two logins now, with no grants:
   `ROLES_ONLY=1 infra/postgres/create-db-roles.sh`. The dump grants to them,
   so they must exist before the restore. Do not run the script without
   `ROLES_ONLY=1` yet: grants made before the restore become default
   privileges on every table the restore creates, which would give the
   restricted logins write access to `feature_current` and read access to its
   partitions, both of which the script takes away. The full script runs after
   the restore (step 5). A dump does not carry passwords (logins are not part
   of a database dump), so `.env.prod` must use the passwords set on the
   server. `deploy.sh` refuses to start while the old data volume exists and
   the portal database lacks migrations, organizations or users, or
   Keycloak's database has no realm, so a mistake here cannot create a
   second, empty or half-filled portal or lose the user accounts. If the
   install used another Compose project name than `gratis-gis-prod`, set
   `GG_COMPOSE_PROJECT` to it so that check can find the old volume.
2. Stop every service that writes, then start only the database. Stopping
   only the portal is not enough: Keycloak (sessions, users, events),
   the script runner and the point cloud worker write too.
   `docker compose -f infra/docker-compose.prod.yml --env-file infra/.env.prod stop`
   then `... start postgres`.
3. Dump both databases from the bundled container, in custom format:
   `docker exec <postgres container> pg_dump -Fc -U gratisgis -d gratisgis > portal.dump`
   and the same for Keycloak with `-d keycloak` and its login, into
   `keycloak.dump`.
4. Build the restore list and restore as each database's own login, not the
   administrator. Join the two commands with `&&`, so that a stop leaves no
   list and nothing is restored (an empty list restores nothing and still
   succeeds):
   `infra/restore-list.sh portal.dump portal.toc && pg_restore -L portal.toc --no-owner --role=gratisgis --exit-on-error -d gratisgis portal.dump`
   (the connection in `PG*` variables, as the setup script uses). A dump holds
   entries the owner login cannot restore and the setup script has already
   made: the extensions and their comments, the `partman`, `tiles` and
   `topology` schemas, their grants, and the rows of the PostGIS tables
   (`spatial_ref_sys`, `topology.topology`, `topology.layer`). The script
   leaves exactly those out and keeps everything else. It stops, names the
   cause and writes no list if the dump holds an extension it does not know
   (allow and install it on the server first), if `topology.topology` has rows
   (real topology data, which you would have to restore as the administrator),
   or if `spatial_ref_sys` holds projections that were added to the database.
   For the last one it writes the rows to `portal.toc.added-srs.sql`: have the
   server administrator run that file with psql, then run the script again
   with `GG_RESTORE_LIST_SRS_DONE=1`. Layers in an added SRID restore without
   error and fail later, at reprojection or on the map. Keycloak's database
   goes the same way (`infra/restore-list.sh keycloak.dump keycloak.toc &&
   pg_restore -L keycloak.toc --role=keycloak ...`, `-d keycloak`). PostGIS on
   the server may be an older minor version than the bundled 3.7; a dump from
   3.7 restored onto 3.6 in the trial. **A restore that fails part way leaves a
   half-built database.** Do not retry into it: drop the database as the
   administrator and run `infra/init-external-db.sh` again to get a fresh one,
   then restore.
5. If the install uses the multi-organization logins, run the whole role
   setup now: `infra/postgres/create-db-roles.sh` (without `ROLES_ONLY`). Then
   check the result against the old database. Counts must match for
   `SELECT count(*) FROM _prisma_migrations`, `organization`, `"user"`, `item`
   and `observation`. Check that partition settings came across:
   `SELECT parent_table FROM partman.part_config` lists the same tables as on
   the old database, and `CALL partman.run_maintenance_proc()` runs as the
   owner login. The portal runs that call itself, so no job needs moving.
6. Set `POSTGRES_HOST` and the other external settings in `infra/.env.prod`
   and run `./infra/deploy.sh`. It checks that the server holds the data.
7. When the install has run on the new server for a while, set
   `vmDatabaseRetired` to `true` and redeploy the template, which replaces
   the VM-backup alerts with the server alerts. The old `pgdata` volume stays
   until you remove it by hand. Keep it until you have restored from the
   server's own backups at least once.

For a deliberate fresh start on a new server, set `GG_EXTERNAL_DB_EMPTY_OK=1`
for the first deploy.

## Moving back to the bundled database

To go from a managed server back to the database in the stack (for example
after a test), dump from the server and restore into a new bundled database.
This worked in the trial. The dump from Azure carries grants to Azure's own
administrator role (`azure_pg_admin`), which does not exist in the bundled
database, so `pg_restore` stops with `role "azure_pg_admin" does not exist`
unless you restore with `--no-privileges`.

1. Stop every service that writes (as in "Moving an existing install", step 2).
2. Dump both databases from the server over `sslmode=verify-full`, in custom
   format, **with the tools from the stack's own postgres image** (an older
   client fails with `unsupported version (1.16)`):
   `pg_dump -h <server> -U <login> -d gratisgis -Fc -f gratisgis.dump`, and
   the same for `-d keycloak`. Before anything is changed or dropped, check
   that both files are readable: `pg_restore -l gratisgis.dump > /dev/null`
   and the same for `keycloak.dump`. Keep the dumps somewhere other than the
   VM's data disk as well.
3. **Set the old bundled data volume aside.** If the install was moved from
   the bundled database, the stack's `pgdata` volume still exists, and Compose
   would mount it, not an empty one. It holds the data from before the move,
   which is out of date, but it may be the only other copy if a dump turns out
   to be bad. Do not drop databases in it. Copy it first (for example
   `docker run --rm -v <project>_pgdata:/from:ro -v $PWD:/to alpine tar czf /to/pgdata-before-move.tgz -C /from .`,
   where `docker volume ls` shows the `<project>_pgdata` name), then remove
   the volume so that the next start creates an empty one
   (run `docker compose -f infra/docker-compose.prod.yml --env-file infra/.env.prod rm -f postgres`
   first, because a stopped container still holds the volume, then
   `docker volume rm <project>_pgdata`), or point the `pgdata` volume at a new
   name instead. Delete the copy only after the
   restored database has run for a while.
4. Stop pointing at the server. On Azure installs the Key Vault values replace
   `infra/.env.prod` at every boot, so editing the file alone is undone by the
   next reboot, and the portal then points at the managed server again (down if
   it is stopped, writing to the old copy if it is running; Azure restarts a
   stopped server after 7 days). Set `POSTGRES_HOST`, `POSTGRES_PORT`,
   `POSTGRES_URL_PARAMS`, `POSTGRES_MIGRATE_URL_PARAMS` and `POSTGRES_CA_FILE`
   to empty values (`NAME=` lines, which `deploy.sh` reads as the bundled
   database). On an install with the multi-organization logins,
   `APP_DATABASE_URL`, `SYSTEM_DATABASE_URL` and `MIGRATE_DATABASE_URL` are
   full addresses that name the managed server, so blanking the five values
   does not change them: rewrite each to host `postgres` (port 5432) with its
   own login and password and without the TLS parameters
   (`?sslmode=...`, `sslrootcert`, `sslaccept`), and add the three names to
   the command below. Do both first in the vault and then in the file:
   write the lines to a new file with mode 600 and run
   `sudo infra/azure/scripts/gg-vault-update.sh --from NEWFILE POSTGRES_HOST,POSTGRES_PORT,POSTGRES_URL_PARAMS,POSTGRES_MIGRATE_URL_PARAMS,POSTGRES_CA_FILE`
   (plus `,APP_DATABASE_URL,SYSTEM_DATABASE_URL,MIGRATE_DATABASE_URL` on multi-organization installs)
   (an empty value is stored as a blank one; a name missing from the file is
   refused, so the lines must be there). Then make the same change in
   `infra/.env.prod`. Reboot once at the end of these steps and check that
   `POSTGRES_HOST` is still empty in `infra/.env.prod`. On other hosts, just
   edit the file.
5. Start only the bundled `postgres` service on the empty volume. As its
   superuser, drop and recreate the `gratisgis` database with
   `OWNER gratisgis` (it is new, so there is nothing to drop on a fresh
   volume), and create the extensions in it (`postgis`, `postgis_topology`,
   `uuid-ossp`, `pgcrypto`, `pg_trgm`, `btree_gin`, `pg_stat_statements`), then
   the `partman` schema and `pg_partman` in it. The restore list leaves the
   extension entries out, so they must exist first.
6. Build the restore list and restore as the database's own login:
   `infra/restore-list.sh gratisgis.dump gratisgis.toc && pg_restore -L gratisgis.toc --no-owner --no-privileges --role=gratisgis --exit-on-error -d gratisgis gratisgis.dump`
   (in the trial the list kept 1,350 of 1,376 entries). Keycloak's database:
   `pg_restore --no-owner --no-privileges --role=keycloak --clean --if-exists -d keycloak keycloak.dump`.
7. `--no-privileges` also leaves out the grants the portal's own logins had.
   On an install with the multi-organization logins, run the whole role setup
   now, `infra/postgres/create-db-roles.sh` (the restricted logins have no
   rights until it runs, and `deploy.sh` refuses and `doctor.sh` fails while
   they are missing or too wide). A single-organization install has one login
   that owns everything, so nothing more is needed.
8. Compare counts as in step 5 of "Moving an existing install", then run
   `./infra/deploy.sh`. On Azure, set `vmDatabaseRetired` back to `false` and
   redeploy the template so the VM backup alerts return, and run
   `./infra/doctor.sh` to check that the bundled database's own backups run.

Keep the managed server until the bundled database has been through a
backup and a restore of its own. A stopped server does not stay stopped: see
the [Cost section of the Azure guide](azure.md#cost).

## Extensions and the migrations

Some managed servers (Azure Database for PostgreSQL is one) check the
privilege to create an extension before they look at `IF NOT EXISTS`. A login
that is not in the server's administrators' group is refused even when the
extension is already installed, and the migrations, which run as the table
owner, contain `CREATE EXTENSION IF NOT EXISTS` lines. The setup script
installs the extensions as the administrator. With the external-database
override, the migration step then runs from a copy of the migrations in which
each of those lines only runs when the extension is missing
(`apps/portal-api/prisma/guard-extensions.mjs`, run for you by
`docker-compose.external-db.yml`). The migrations in the repository are not
changed, so existing installs and `prisma migrate dev` are unaffected
(`prisma migrate deploy` and `migrate status` do not stop on a changed
migration; checked with the Prisma version the portal pins). If an extension is missing and the login may not create it, the
migration stops with a message that names the setup script. If you
run `prisma migrate deploy` by hand against such a server, run the script
first and set `PRISMA_MIGRATIONS_DIR` to its output.

## Passwords and server logs

The setup script sends `CREATE ROLE ... PASSWORD` and `ALTER ROLE ... PASSWORD`
to the server in plain text (inside the TLS connection). If statement
logging is on, they can appear in the server log, and in the error log when
the statement fails. Keep statement logging off while you run it, or rotate
the two passwords afterward. The script itself keeps passwords out of the
process list: it passes the administrator login to `psql` through
environment variables and needs `psql` 15 or newer.

## Why a separate owner login

The portal and its migrations run as an ordinary login that owns the
tables. It is not a superuser and does not need to be. This matters on
Azure: the table that `pg_partman` manages must not be owned by the
administrator (a member of `azure_pg_admin`), because partition
maintenance must not run as that role. The setup script therefore creates
the owner itself and the migrations create everything as it. Continuous
integration runs all migrations and partition maintenance this way
(`infra/init-external-db.pg.test.sh`).

## Running the isolation suite yourself

The suite builds a database the way a managed server hands it over, creates
the owner, administrator and restricted logins in it, and checks that each
organization sees only its own rows through every route. Run it against your
own server before putting a second organization on it. It needs the
repository, Node, `pnpm` and the `psql` client, and the server's
administrator login. It creates and drops databases and logins whose names
begin with `gg_isolation`, so use a server you can spare it on.

```
pnpm install --frozen-lockfile
pnpm --filter "@gratis-gis/portal-api^..." build
cd apps/portal-api
NODE_OPTIONS=--experimental-vm-modules ISOLATION_MANAGED_ADMIN=1 REQUIRE_PG_SPECS=1 \
  TEST_DATABASE_URL='postgresql://<administrator>:<password>@<server>:5432/postgres?sslmode=verify-full&sslrootcert=<CA file>' \
  pnpm exec jest isolation.multi.pg
```

Without the build step every test fails with `Cannot find module
'@gratis-gis/engine'`. Afterwards, check that nothing was left behind:
`SELECT datname FROM pg_database WHERE datname LIKE 'gg_isolation%'` and
`SELECT rolname FROM pg_roles WHERE rolname LIKE 'gg_isolation%'` should both
return no rows.

What a pass shows: the setup file works for an administrator that is not a
superuser, the migrations run as the plain owner, the restricted logins hold
no more than they should, and no route the suite probes returns another organization's rows.
What it does not show: how the server behaves under several organizations'
real load, or settings you changed outside this guide.

## Limits (this part)

- PostGIS Live connections cannot be pointed at the portal's own database
  (the same server, port and database name as `DATABASE_URL`,
  `SYSTEM_DATABASE_URL`, `MIGRATE_DATABASE_URL` or `OWNER_DATABASE_URL`;
  another name or address of the same server counts too). Other databases
  on that server keep working, and saved connections to them are not
  affected by an upgrade. The refusal says "This is the portal's own
  database." To refuse more hosts, list them in `POSTGIS_LIVE_DENY_HOSTS`
  (comma separated names, addresses and IPv4 ranges).
- On installs with separate app and system logins, `deploy.sh` refuses and
  `doctor.sh` fails if either login can write `feature_current` or read one of
  its partitions directly (run `infra/postgres/create-db-roles.sh` again).
- `deploy.sh`, `doctor.sh`, `upgrade.sh` and `restore-maintenance.sh` work
  with an external database. `deploy.sh` and `doctor.sh` use the override
  file, skip the database image, check that the server is reachable, and
  run their database checks through the portal container. `deploy.sh`
  refuses to run if `infra/.env.pitr` exists.
- `upgrade.sh` copies files, backups and certificates but cannot copy the
  database. It stops until you confirm the server's own backups are on
  (`GG_EXTERNAL_DB_BACKUP_OK=1`), prints the time it starts, and its
  `--rollback` does not put the database back. It records the time the
  site stopped (the moment nothing writes any more) and, after a failed
  upgrade, starts the old version only if no migration ran since then.
  Otherwise it puts the files back and leaves the site stopped, with the
  time and two ways forward. To undo an upgrade's database changes,
  restore the server to just before that time. On Azure a point-in-time
  restore creates a **new server with a new name**, so you also need to:
  change `POSTGRES_HOST` (and the certificate, if its name changes) to the
  new server. **On an install that keeps its settings in Key Vault, do this
  in this order**: first store the new values in the vault, then edit
  `infra/.env.prod`. The vault replaces `infra/.env.prod` at every boot, so if
  the file is changed first and the machine restarts before the vault is, the
  old server comes back, silently (the old server still exists after a
  point-in-time restore, and `doctor.sh` then sees no difference). Put the new
  lines (`POSTGRES_HOST=...`, and `POSTGRES_CA_FILE=...` or any other value
  that changes) in a new file with mode 600, run
  `sudo infra/azure/scripts/gg-vault-update.sh --from <that file> POSTGRES_HOST,POSTGRES_CA_FILE`,
  then edit `infra/.env.prod` to the same values and remove the new file
  with `shred -u`. The script refuses a file others can read, checks every
  name before it stores anything, and stores the server settings first. If it
  stops part way (a Key Vault or network error) it says so, and `doctor.sh`
  fails while the vault and the file differ: run it again until it prints
  `Done`, before you edit `infra/.env.prod`.
  `infra/azure/scripts/gg-secrets-check.sh` (also run by `doctor.sh`, which
  fails while the vault and the file differ) confirms that they agree.
  Then set up its private network access and firewall, which are not
  copied; and check that the portal's logins came across (they do, because
  the whole server is restored). A restored server sits **outside the
  template**: its server parameters come back as Azure's defaults (in the
  trial, 10 of the template's 20, among them `log_parameter_max_length`, which
  at its default lets logged statements carry people's data), and its backup
  and alert settings need checking too. Before pointing the portal at it, run
  `infra/azure/scripts/gg-pg-params.sh --check <group> <server>` and then
  `--apply` where the Azure CLI is signed in. The script needs `az` and a
  checkout of this repository, because it reads the list from
  `infra/azure/main.bicep` (so the two cannot differ); it stops with an error
  if it cannot read the template or finds fewer parameters than expected. `doctor.sh` warns on any difference
  and fails on `log_parameter_max_length`.
  After a restore to a new server, the safety copy's `infra/.env.prod` still
  names the old server. If you then run `upgrade.sh --rollback` and the copy's
  `POSTGRES_HOST` differs from the one in use now, it stops before changing
  anything, names both hosts, and waits for your choice: run it again with
  `GG_ROLLBACK_DATABASE=current` (keep the database address, logins and passwords in use now) or
  `GG_ROLLBACK_DATABASE=saved` (go back to the copy's). Without that, a
  rollback would start the site on the old database, and the next upgrade
  would run there. Exit code 5 means it is waiting for that choice.
  `upgrade.sh` runs `deploy.sh`, which resets the install's checkout to the
  version being installed, so a branch you had checked out is reset too.
  The check counts database migrations only. Data the new version writes
  when it starts (one-time backfills) is not counted; it is additive, and the
  old version ignores it.
- `restore-from-offsite.sh`, `pitr-restore.sh`, `restore-golden.sh` and
  `snapshot-golden.sh` refuse to run: they drop and recreate the database
  or use the bundled container, and a managed server's owner login cannot
  do either. Use the server's point-in-time restore, or restore a dump by
  hand as the server administrator.
- The continuous backup overlay (`pitr`) belongs to the bundled container
  and is not used. On a managed server, use its own point-in-time restore.
  On your own VM, run the overlay on that VM.
- The portal's own admin backup (`pg_dump`) works over the connection.
- Do not put a transaction-mode connection pooler in front of the
  database. The portal elects a leader with session advisory locks.
- The tuning flags in `docker-compose.prod.yml` (memory, planner, logging)
  apply to the bundled container only. Set the equivalents as server
  parameters; the list will be added with the Azure template.
- The collation and PostGIS upgrade step at start-up needs a superuser and
  skips itself otherwise, so a managed server's PostGIS version follows the
  provider's schedule.

Verified on Azure in the trial: `pg_partman` creates without
`shared_preload_libraries` (if a server ever refuses, add `pg_partman_bgw` to
`shared_preload_libraries`, which needs a restart, and leave
`pg_partman_bgw.dbname` unset so the background worker does nothing), the
migrations pass as a non-administrator owner, and partition maintenance runs
unattended as that owner. From the VM in the same network, a query round trip
to the server took a median 0.12 ms (99th percentile 0.47 ms), and opening a new
connection about 50 ms.
