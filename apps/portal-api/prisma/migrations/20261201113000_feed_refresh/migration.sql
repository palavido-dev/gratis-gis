-- Hand-written, in the style of the surrounding migrations.
--
-- Layers that refresh themselves from a web address (#871). One row
-- per layer. The secret is encrypted by the app; the worker claims
-- due rows as system work.

CREATE TABLE IF NOT EXISTS "feed_refresh" (
  "id"                UUID         NOT NULL DEFAULT gen_random_uuid(),
  "org_id"            UUID         NOT NULL,
  "item_id"           UUID         NOT NULL,
  "layer_id"          TEXT         NOT NULL,
  "created_by"        UUID         NOT NULL,
  "url"               TEXT         NOT NULL,
  "format"            TEXT         NOT NULL,
  "auth_placement"    TEXT,
  "auth_name"         TEXT,
  "encrypted_secret"  TEXT,
  "secret_iv"         TEXT,
  "interval_minutes"  INTEGER      NOT NULL,
  "mode"              TEXT         NOT NULL,
  "key_field"         TEXT,
  "remove_missing"    BOOLEAN      NOT NULL DEFAULT false,
  "max_drop_percent"  INTEGER      NOT NULL DEFAULT 50,
  "field_map"         JSONB,
  "options"           JSONB,
  "enabled"           BOOLEAN      NOT NULL DEFAULT true,
  "last_run_at"       TIMESTAMP(3),
  "last_status"       TEXT,
  "last_added"        INTEGER      NOT NULL DEFAULT 0,
  "last_updated"      INTEGER      NOT NULL DEFAULT 0,
  "last_removed"      INTEGER      NOT NULL DEFAULT 0,
  "last_unchanged"    INTEGER      NOT NULL DEFAULT 0,
  "last_error"        TEXT,
  "last_note"         TEXT,
  "failure_count"     INTEGER      NOT NULL DEFAULT 0,
  "next_run_at"       TIMESTAMP(3) NOT NULL,
  "running_since"     TIMESTAMP(3),
  "owner_notified_at" TIMESTAMP(3),
  "created_at"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "feed_refresh_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "feed_refresh_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "feed_refresh_item_id_fkey" FOREIGN KEY ("item_id")
    REFERENCES "item" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "feed_refresh_interval_check" CHECK ("interval_minutes" >= 5),
  CONSTRAINT "feed_refresh_drop_check" CHECK ("max_drop_percent" BETWEEN 0 AND 100)
);

CREATE UNIQUE INDEX IF NOT EXISTS "feed_refresh_item_layer_key"
  ON "feed_refresh" ("item_id", "layer_id");
-- Serves the worker's poll for due feeds.
CREATE INDEX IF NOT EXISTS "feed_refresh_due_idx"
  ON "feed_refresh" ("enabled", "next_run_at");
CREATE INDEX IF NOT EXISTS "feed_refresh_org_idx"
  ON "feed_refresh" ("org_id");

-- Row-level security, as for every org table: a connection stamped
-- with an org sees and writes that org's rows only. The worker's poll
-- for due feeds runs on the system login, which skips the lock.
ALTER TABLE "feed_refresh" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "feed_refresh_org" ON "feed_refresh"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
