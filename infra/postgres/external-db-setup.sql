-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Run as the server administrator by infra/init-external-db.sh (and by the
-- isolation test harness, so the two cannot drift apart), in the app database:
--   psql -v ON_ERROR_STOP=1 -v owner=<owner login> -f <this file>
-- On a managed server the public schema can belong to the administrators'
-- group and give everyone else only USAGE (Azure does this), so a login that
-- owns the database still cannot create tables there. The migrations run as
-- the owner and create everything in public, so the owner needs CREATE.
-- Only the owner: the restricted runtime logins must never get it.
GRANT CREATE ON SCHEMA public TO :"owner";

-- Needed by the migrations. A failure here stops the script.
CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS btree_gin;
CREATE SCHEMA IF NOT EXISTS tiles AUTHORIZATION :"owner";
