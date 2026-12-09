-- Hand-written, in the style of the surrounding migrations.
--
-- Connecting an AI assistant (Claude, ChatGPT, any MCP client) to an
-- org's address. The portal is its own authorization server at each
-- address. Every table here belongs to one org and is row-level secured
-- by it. Codes, handles and tokens are kept only as SHA-256 hashes.
-- A grant is bound to ONE address (hostname) as well as one org.

ALTER TABLE "organization"
  ADD COLUMN IF NOT EXISTS "mcp_enabled" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS "oauth_client" (
  "id"            UUID NOT NULL DEFAULT gen_random_uuid(),
  "org_id"        UUID NOT NULL,
  "name"          TEXT NOT NULL,
  "redirect_uris" TEXT[] NOT NULL,
  "created_at"    TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "oauth_client_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "oauth_client_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "oauth_client_org_id_created_at_idx" ON "oauth_client" ("org_id", "created_at");

CREATE TABLE IF NOT EXISTS "oauth_grant" (
  "id"           UUID NOT NULL DEFAULT gen_random_uuid(),
  "org_id"       UUID NOT NULL,
  "user_id"      UUID NOT NULL,
  "client_id"    UUID NOT NULL,
  "scopes"       TEXT[] NOT NULL,
  "hostname"     TEXT NOT NULL,
  "created_at"   TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "last_used_at" TIMESTAMPTZ(6),
  "revoked_at"   TIMESTAMPTZ(6),
  CONSTRAINT "oauth_grant_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "oauth_grant_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "oauth_grant_user_id_fkey" FOREIGN KEY ("user_id")
    REFERENCES "user" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "oauth_grant_client_id_fkey" FOREIGN KEY ("client_id")
    REFERENCES "oauth_client" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "oauth_grant_org_id_idx" ON "oauth_grant" ("org_id");
CREATE INDEX IF NOT EXISTS "oauth_grant_user_id_idx" ON "oauth_grant" ("user_id");
CREATE INDEX IF NOT EXISTS "oauth_grant_client_id_idx" ON "oauth_grant" ("client_id");
CREATE INDEX IF NOT EXISTS "oauth_grant_org_id_hostname_idx" ON "oauth_grant" ("org_id", "hostname");

CREATE TABLE IF NOT EXISTS "oauth_pending" (
  "id"             UUID NOT NULL DEFAULT gen_random_uuid(),
  "org_id"         UUID NOT NULL,
  "client_id"      UUID NOT NULL,
  "handle_hash"    TEXT NOT NULL,
  "redirect_uri"   TEXT NOT NULL,
  "code_challenge" TEXT NOT NULL,
  "resource"       TEXT NOT NULL,
  "scopes"         TEXT[] NOT NULL,
  "state"          TEXT,
  "hostname"       TEXT NOT NULL,
  "expires_at"     TIMESTAMPTZ(6) NOT NULL,
  "used_at"        TIMESTAMPTZ(6),
  "created_at"     TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "oauth_pending_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "oauth_pending_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "oauth_pending_client_id_fkey" FOREIGN KEY ("client_id")
    REFERENCES "oauth_client" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "oauth_pending_handle_hash_key" ON "oauth_pending" ("handle_hash");
CREATE INDEX IF NOT EXISTS "oauth_pending_expires_at_idx" ON "oauth_pending" ("expires_at");
CREATE INDEX IF NOT EXISTS "oauth_pending_org_id_idx" ON "oauth_pending" ("org_id");
CREATE INDEX IF NOT EXISTS "oauth_pending_client_id_idx" ON "oauth_pending" ("client_id");

CREATE TABLE IF NOT EXISTS "oauth_code" (
  "id"             UUID NOT NULL DEFAULT gen_random_uuid(),
  "org_id"         UUID NOT NULL,
  "grant_id"       UUID NOT NULL,
  "client_id"      UUID NOT NULL,
  "code_hash"      TEXT NOT NULL,
  "redirect_uri"   TEXT NOT NULL,
  "code_challenge" TEXT NOT NULL,
  "resource"       TEXT NOT NULL,
  "expires_at"     TIMESTAMPTZ(6) NOT NULL,
  "used_at"        TIMESTAMPTZ(6),
  "created_at"     TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "oauth_code_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "oauth_code_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "oauth_code_grant_id_fkey" FOREIGN KEY ("grant_id")
    REFERENCES "oauth_grant" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "oauth_code_code_hash_key" ON "oauth_code" ("code_hash");
CREATE INDEX IF NOT EXISTS "oauth_code_expires_at_idx" ON "oauth_code" ("expires_at");
CREATE INDEX IF NOT EXISTS "oauth_code_org_id_idx" ON "oauth_code" ("org_id");
CREATE INDEX IF NOT EXISTS "oauth_code_grant_id_idx" ON "oauth_code" ("grant_id");

CREATE TABLE IF NOT EXISTS "oauth_token" (
  "id"         UUID NOT NULL DEFAULT gen_random_uuid(),
  "org_id"     UUID NOT NULL,
  "grant_id"   UUID NOT NULL,
  "kind"       TEXT NOT NULL,
  "token_hash" TEXT NOT NULL,
  "resource"   TEXT NOT NULL,
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  "rotated_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "oauth_token_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "oauth_token_kind_check" CHECK ("kind" IN ('access', 'refresh')),
  CONSTRAINT "oauth_token_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "oauth_token_grant_id_fkey" FOREIGN KEY ("grant_id")
    REFERENCES "oauth_grant" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "oauth_token_token_hash_key" ON "oauth_token" ("token_hash");
CREATE INDEX IF NOT EXISTS "oauth_token_expires_at_idx" ON "oauth_token" ("expires_at");
CREATE INDEX IF NOT EXISTS "oauth_token_org_id_idx" ON "oauth_token" ("org_id");
CREATE INDEX IF NOT EXISTS "oauth_token_grant_id_idx" ON "oauth_token" ("grant_id");

ALTER TABLE "oauth_client" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "oauth_client_org" ON "oauth_client"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
ALTER TABLE "oauth_grant" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "oauth_grant_org" ON "oauth_grant"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
ALTER TABLE "oauth_pending" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "oauth_pending_org" ON "oauth_pending"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
ALTER TABLE "oauth_code" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "oauth_code_org" ON "oauth_code"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
ALTER TABLE "oauth_token" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "oauth_token_org" ON "oauth_token"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
