-- Hand-written, in the style of the surrounding migrations.
--
-- Groups a sign-in provider has reported for people who signed in through it, so Admin > Sign-in
-- can offer "groups seen in sign-ins" with a friendly name instead of asking an admin to copy a
-- long id (Microsoft sends group ids, not names). One row per (organization, sign-in method,
-- group id). `label` is the name an admin gave it. Later features that link a portal group to a
-- provider group read the same list.

CREATE TABLE IF NOT EXISTS "provider_group_seen" (
  "org_id"     UUID           NOT NULL,
  "alias"      TEXT           NOT NULL,
  "provider_group_id"   TEXT           NOT NULL,
  "label"      TEXT,
  "first_seen" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "last_seen"  TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "provider_group_seen_pkey" PRIMARY KEY ("org_id", "alias", "provider_group_id"),
  CONSTRAINT "provider_group_seen_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- Row-level security, as for every org table.
ALTER TABLE "provider_group_seen" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "provider_group_seen_org" ON "provider_group_seen"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
