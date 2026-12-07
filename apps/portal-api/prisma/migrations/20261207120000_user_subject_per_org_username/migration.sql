-- A person can be a member of more than one organization, with one
-- member row in each. Two index changes and one new column. No row is
-- rewritten and no behaviour changes on a single-organization install.
--
-- Roll back (only while every username is still unique install-wide):
--   DROP INDEX "user_org_id_username_key";
--   DROP INDEX "user_org_id_subject_key";
--   ALTER TABLE "user" DROP COLUMN "subject";
--   CREATE UNIQUE INDEX "user_username_key" ON "user"("username");

ALTER TABLE "user" ADD COLUMN "subject" TEXT;

CREATE UNIQUE INDEX "user_org_id_username_key" ON "user"("org_id", "username");
CREATE UNIQUE INDEX "user_org_id_subject_key" ON "user"("org_id", "subject");

DROP INDEX "user_username_key";
