-- Service accounts: accounts an admin makes for a script or an integration. They have no sign-in, only keys.
ALTER TABLE "user" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'person';
ALTER TABLE "user" ADD COLUMN "service_contact_id" UUID;
ALTER TABLE "user" ADD COLUMN "service_note" TEXT;

-- A service account never has a sign-in, the admin role or the protected flag. Every way of giving it one
-- (a login taking the row over, an invitation, an import, a role change) writes one of these columns, so the
-- database refuses it, including for older code after a rollback.
ALTER TABLE "user" ADD CONSTRAINT "user_service_kind_check"
  CHECK ("kind" IN ('person', 'service'));
ALTER TABLE "user" ADD CONSTRAINT "user_service_no_login_check"
  CHECK ("kind" <> 'service' OR ("subject" IS NULL AND "org_role" IN ('viewer', 'contributor') AND NOT "is_protected"));

ALTER TABLE "user" ADD CONSTRAINT "user_service_contact_id_fkey"
  FOREIGN KEY ("service_contact_id") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "user_service_contact_id_idx" ON "user"("service_contact_id");
ALTER TABLE "api_key" ADD COLUMN "created_by_id" UUID;
