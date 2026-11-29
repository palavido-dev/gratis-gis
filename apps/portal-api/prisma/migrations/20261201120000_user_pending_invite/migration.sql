-- People an organization import creates have no Keycloak account until
-- an admin invites them. Mark them, so the Keycloak sync does not
-- soft-delete them as "gone from the realm", and so the invite acts
-- only on them. Cleared when the invite creates their account.
ALTER TABLE "user" ADD COLUMN "pending_invite_at" TIMESTAMPTZ(6);

CREATE INDEX "user_org_id_pending_invite_at_idx"
  ON "user" ("org_id")
  WHERE "pending_invite_at" IS NOT NULL;
