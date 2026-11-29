-- Row-level security for org_import_key (the keys an archive import
-- records, #907). Same rule as the other org tables: an org sees and
-- writes only its own rows; the system login and the table owner skip
-- the lock. A separate migration because the table is created by
-- 20261130110000_org_import_key, after the one that locked org_import.

ALTER TABLE "org_import_key" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "org_import_key_org" ON "org_import_key"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
