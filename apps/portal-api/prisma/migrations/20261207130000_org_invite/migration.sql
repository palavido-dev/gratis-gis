-- Hand-written, in the style of the surrounding migrations.
--
-- An invitation to join one organization, by e-mail. See the OrgInvite
-- model. One pending invitation per (organization, address).

CREATE TABLE IF NOT EXISTS "org_invite" (
  "id"               UUID         NOT NULL DEFAULT gen_random_uuid(),
  "org_id"           UUID         NOT NULL,
  "email"            TEXT         NOT NULL,
  "org_role"         "OrgRole"    NOT NULL DEFAULT 'viewer',
  "token_hash"       TEXT         NOT NULL,
  "invited_by"       UUID,
  "state"            TEXT         NOT NULL DEFAULT 'pending',
  "created_at"       TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expires_at"       TIMESTAMPTZ(6) NOT NULL,
  "accepted_at"      TIMESTAMPTZ(6),
  "accepted_subject" TEXT,
  CONSTRAINT "org_invite_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "org_invite_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "org_invite_state_check" CHECK ("state" IN ('pending', 'accepted', 'revoked')),
  CONSTRAINT "org_invite_email_lower_check" CHECK ("email" = lower("email"))
);
CREATE UNIQUE INDEX IF NOT EXISTS "org_invite_token_hash_key" ON "org_invite" ("token_hash");
CREATE INDEX IF NOT EXISTS "org_invite_org_id_state_idx" ON "org_invite" ("org_id", "state");
CREATE UNIQUE INDEX IF NOT EXISTS "org_invite_one_pending_per_address"
  ON "org_invite" ("org_id", "email") WHERE "state" = 'pending';

-- Row-level security, as for every org table.
ALTER TABLE "org_invite" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "org_invite_org" ON "org_invite"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
