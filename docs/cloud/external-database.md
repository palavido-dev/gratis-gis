# Using a database outside the stack

> **Status: draft, first part.** The compose layer and the one-time setup
> script are in and tested against a plain Postgres. The deploy, upgrade,
> doctor and backup scripts still assume the bundled database container,
> so for now run the compose commands yourself (see "Limits"). Nothing
> here has been run against Azure Database for PostgreSQL yet; points
> that need that are marked "Check on first run".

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
   It is safe to run again.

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

With `sslmode=require` the connection is encrypted, but in this part most
clients do not check who they are talking to. Keycloak (its JDBC driver),
`pg_dump`/`pg_restore` and the migrations accept any certificate; only the
portal's own Node driver verifies it. Until the TLS part lands (it adds the
server's root certificate and a verified mode), **use this only on a
private network** (a private endpoint or a delegated subnet), never across
the internet.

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

## Limits (this part)

- `deploy.sh`, `upgrade.sh`, `doctor.sh` and `maintenance.sh` still look for
  the bundled container. Use compose directly for now.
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

Check on first run (Azure): that `pg_partman` creates without
`shared_preload_libraries` (if it refuses, add `pg_partman_bgw` to
`shared_preload_libraries`, which needs a restart, and leave
`pg_partman_bgw.dbname` unset so the background worker does nothing), that the migrations pass as a non-administrator
owner, and the latency of a round trip over the private network.
