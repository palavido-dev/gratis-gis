-- Hand-written, in the style of the surrounding migrations.
--
-- Per-org switches for the in-portal assistant that reads data with
-- tools, and token counters beside the call counters. The assistant
-- is off until an org admin turns it on. The provider key stays in
-- org_ai_provider; these settings live apart so removing a provider
-- does not wipe them.

CREATE TABLE IF NOT EXISTS "org_ai_settings" (
  "org_id"          UUID NOT NULL,
  "chat_enabled"    BOOLEAN NOT NULL DEFAULT false,
  "tools_supported" BOOLEAN,
  "context_tokens"  INTEGER,
  "updated_at"      TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_by"      UUID NOT NULL,
  CONSTRAINT "org_ai_settings_pkey" PRIMARY KEY ("org_id"),
  CONSTRAINT "org_ai_settings_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

ALTER TABLE "org_ai_settings" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "org_ai_settings_org" ON "org_ai_settings"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

ALTER TABLE "ai_usage_daily"
  ADD COLUMN IF NOT EXISTS "tokens" BIGINT NOT NULL DEFAULT 0;
