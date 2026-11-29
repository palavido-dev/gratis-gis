-- AGO OAuth connections belong to an organization.
--
-- Until now the table had no owner and org_host was unique across the
-- install, so in a hosted install any org admin could list and use
-- every org's connections. org_id names the owner. It stays null for
-- existing rows, for every row in single mode, and for rows the
-- operator creates in multi mode. `shared` lets the operator offer a
-- null-owner row to other orgs.
ALTER TABLE "ago_oauth_connection"
    ADD COLUMN "org_id" UUID,
    ADD COLUMN "shared" BOOLEAN NOT NULL DEFAULT false;

-- One connection per host within an org. Existing rows have no owner,
-- so the old install-wide index is replaced by this one plus the
-- partial index below.
DROP INDEX "ago_oauth_connection_org_host_key";

CREATE UNIQUE INDEX "ago_oauth_connection_org_id_org_host_key"
    ON "ago_oauth_connection"("org_id", "org_host");

-- A null org_id never collides in the index above, so rows with no
-- owner keep the old rule: one connection per host.
CREATE UNIQUE INDEX "ago_oauth_connection_org_host_unowned_key"
    ON "ago_oauth_connection"("org_host") WHERE "org_id" IS NULL;

-- Removing an org removes its connections.
ALTER TABLE "ago_oauth_connection"
    ADD CONSTRAINT "ago_oauth_connection_org_id_fkey"
    FOREIGN KEY ("org_id") REFERENCES "organization"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
