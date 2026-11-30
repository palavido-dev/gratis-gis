-- Hand-written, in the style of the surrounding migrations.
--
-- Sending an organization to ArcGIS Online or Enterprise (#870).
-- ago_export_job holds one sign-in and its run; ago_export_map records
-- what was already sent where, so a re-run does not send copies.

CREATE TABLE IF NOT EXISTS "ago_export_job" (
  "id"                  UUID         NOT NULL DEFAULT gen_random_uuid(),
  "org_id"              UUID         NOT NULL,
  "created_by"          UUID         NOT NULL,
  "status"              TEXT         NOT NULL,
  "portal_url"          TEXT         NOT NULL,
  "target_key"          TEXT         NOT NULL,
  "target_username"     TEXT         NOT NULL,
  "consent"             JSONB        NOT NULL,
  "selection"           JSONB        NOT NULL DEFAULT '{}',
  "encrypted_token"     TEXT,
  "token_iv"            TEXT,
  "token_expires_at"    TIMESTAMP(3),
  "plan"                JSONB,
  "total"               INTEGER      NOT NULL DEFAULT 0,
  "done"                INTEGER      NOT NULL DEFAULT 0,
  "current_item"        TEXT,
  "report"              JSONB,
  "error_message"       TEXT,
  "cancel_requested"    BOOLEAN      NOT NULL DEFAULT false,
  "created_at"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "started_at"          TIMESTAMP(3),
  "finished_at"         TIMESTAMP(3),
  "last_heartbeat_at"   TIMESTAMP(3),
  CONSTRAINT "ago_export_job_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ago_export_job_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ago_export_job_status_check" CHECK ("status" IN
    ('signed_in', 'planning', 'planned', 'queued', 'running', 'succeeded', 'failed', 'cancelled'))
);
CREATE INDEX IF NOT EXISTS "ago_export_job_org_id_created_at_idx"
  ON "ago_export_job" ("org_id", "created_at" DESC);

-- One export at a time per org: planning, queued and running overlap
-- nowhere, even across API replicas.
CREATE UNIQUE INDEX IF NOT EXISTS "ago_export_job_one_active_per_org"
  ON "ago_export_job" ("org_id")
  WHERE "status" IN ('planning', 'queued', 'running');

CREATE TABLE IF NOT EXISTS "ago_export_map" (
  "id"           UUID         NOT NULL DEFAULT gen_random_uuid(),
  "org_id"       UUID         NOT NULL,
  "target_key"   TEXT         NOT NULL,
  "kind"         TEXT         NOT NULL,
  "source_id"    TEXT         NOT NULL,
  "target_id"    TEXT         NOT NULL,
  "target_url"   TEXT,
  "state"        TEXT         NOT NULL,
  "fingerprint"  TEXT         NOT NULL,
  "meta"         JSONB        NOT NULL DEFAULT '{}',
  "sent_at"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ago_export_map_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ago_export_map_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ago_export_map_state_check" CHECK ("state" IN ('creating', 'done'))
);
CREATE UNIQUE INDEX IF NOT EXISTS "ago_export_map_org_id_target_key_kind_source_id_key"
  ON "ago_export_map" ("org_id", "target_key", "kind", "source_id");

-- Row-level security, as for every org table.
ALTER TABLE "ago_export_job" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "ago_export_job_org" ON "ago_export_job"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
ALTER TABLE "ago_export_map" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "ago_export_map_org" ON "ago_export_map"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
