-- Hand-written, in the style of the surrounding migrations.
--
-- The journal of organization archive imports (RB-20). A row is written
-- before an import writes anything and lists what the run created, so a
-- run that was killed can be removed by the next one instead of being
-- duplicated by it.

CREATE TABLE IF NOT EXISTS "org_import" (
  "id"           UUID         NOT NULL DEFAULT gen_random_uuid(),
  "org_id"       UUID         NOT NULL,
  "source_hash"  TEXT         NOT NULL,
  "state"        TEXT         NOT NULL DEFAULT 'running',
  "created"      JSONB        NOT NULL DEFAULT '{}',
  "started_at"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "heartbeat_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "finished_at"  TIMESTAMP(3),
  CONSTRAINT "org_import_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "org_import_state_check" CHECK ("state" IN ('running', 'complete', 'rolled_back')),
  CONSTRAINT "org_import_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "org_import_org_hash_idx"
  ON "org_import" ("org_id", "source_hash");
