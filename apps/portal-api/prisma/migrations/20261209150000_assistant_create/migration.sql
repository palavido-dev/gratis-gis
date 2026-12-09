-- Hand-written, in the style of the surrounding migrations.
--
-- Lets an org allow connected AI assistants to CREATE new content (never
-- to change or delete existing content). Off by default, separate from
-- the read switch. Items made this way carry provenance; created_via_*
-- are plain columns, not foreign keys, because grants are hard-deleted
-- and the record of who made an item must outlive them.

ALTER TABLE "organization"
  ADD COLUMN IF NOT EXISTS "assistant_create_enabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "assistant_create_limits" JSONB;

ALTER TABLE "item"
  ADD COLUMN IF NOT EXISTS "created_via_grant_id" UUID,
  ADD COLUMN IF NOT EXISTS "created_via_batch_id" UUID,
  ADD COLUMN IF NOT EXISTS "created_via_client" TEXT;
CREATE INDEX IF NOT EXISTS "item_created_via_grant_id_idx"
  ON "item" ("created_via_grant_id") WHERE "created_via_grant_id" IS NOT NULL;

CREATE TABLE IF NOT EXISTS "assistant_create_event" (
  "id"         UUID NOT NULL DEFAULT gen_random_uuid(),
  "org_id"     UUID NOT NULL,
  "grant_id"   UUID NOT NULL,
  "user_id"    UUID NOT NULL,
  "request_id" TEXT,
  "item_id"    UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "assistant_create_event_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "assistant_create_event_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "assistant_create_event_grant_id_request_id_key"
  ON "assistant_create_event" ("grant_id", "request_id");
CREATE INDEX IF NOT EXISTS "assistant_create_event_org_id_created_at_idx" ON "assistant_create_event" ("org_id", "created_at");
CREATE INDEX IF NOT EXISTS "assistant_create_event_grant_id_created_at_idx" ON "assistant_create_event" ("grant_id", "created_at");
CREATE INDEX IF NOT EXISTS "assistant_create_event_user_id_created_at_idx" ON "assistant_create_event" ("user_id", "created_at");

ALTER TABLE "assistant_create_event" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "assistant_create_event_org" ON "assistant_create_event"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
