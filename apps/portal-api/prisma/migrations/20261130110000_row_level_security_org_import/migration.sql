-- Row-level security for org_import (RB-20), the journal of organization
-- archive imports. Same rule as the other org tables in
-- 20261129180000_row_level_security_org_tables: an org sees and writes
-- only its own rows; the system login skips the lock; the table owner
-- skips it too (no FORCE).
--
-- A separate migration because the table is created by
-- 20261130100000_org_import, after the one that locked the rest.

ALTER TABLE "org_import" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "org_import_org" ON "org_import"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
