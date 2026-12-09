-- What's Here areas count against an org (follow-up to the weekly
-- review's H1). A row now names the org it counts against, so one org's
-- public map cannot use up the room other orgs have for their own, and
-- an operator can see whose traffic fills the table.
--
-- org_id is nullable on purpose. Rows made in single mode, and rows that
-- exist now, carry none. They are a cache: they expire within a week, a
-- client whose row is gone registers it again, and in many-org mode a
-- row with no org is invisible to every org (the lock below) and is
-- swept by the system login with the rest.
ALTER TABLE "area_of_interest" ADD COLUMN "org_id" UUID;
ALTER TABLE "area_of_interest" ADD COLUMN "bytes" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "area_of_interest"
  ADD CONSTRAINT "area_of_interest_org_fkey"
  FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX "area_of_interest_org_idx" ON "area_of_interest"("org_id");

-- Row-level security, the same rule as the other org tables: an org
-- sees and writes only its own rows; the system login and the table
-- owner skip the lock.
ALTER TABLE "area_of_interest" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "area_of_interest_org" ON "area_of_interest"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
