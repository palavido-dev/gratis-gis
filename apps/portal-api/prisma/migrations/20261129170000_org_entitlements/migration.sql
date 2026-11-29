-- Entitlements and the storage hard stop (RB-13).
--
-- org_entitlement: one row per organization, written through the
-- operator interface. No row means no limit. Holds numbers and a plan
-- label only, no prices or billing ids.
-- org_storage_hold: bytes promised to uploads that have started and
-- not finished. Taken and released under the org's totals row lock.
-- org_usage_event: one row each time an org's storage crosses 80%,
-- 95% or 100% of its limit.
-- History columns: earlier versions of feature rows (edit history)
-- count toward storage, estimated like the live rows.
--
-- New tables are empty, and the added columns have constant defaults,
-- so nothing is rewritten.

CREATE TABLE "org_entitlement" (
  "org_id"             UUID NOT NULL,
  "plan_code"          TEXT,
  "storage_bytes_limit" BIGINT,
  "storage_grace_pct"  INTEGER NOT NULL DEFAULT 5,
  "max_concurrent_jobs" INTEGER,
  "max_upload_bytes"   BIGINT,
  "ai_monthly_requests" INTEGER,
  "features"           JSONB NOT NULL DEFAULT '{}',
  "source"             TEXT NOT NULL DEFAULT 'operator',
  "updated_at"         TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "org_entitlement_pkey" PRIMARY KEY ("org_id"),
  CONSTRAINT "org_entitlement_org_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "org_entitlement_limit_check" CHECK ("storage_bytes_limit" IS NULL OR "storage_bytes_limit" >= 0),
  CONSTRAINT "org_entitlement_grace_check" CHECK ("storage_grace_pct" BETWEEN 0 AND 100)
);

CREATE TABLE "org_storage_hold" (
  "id"         UUID NOT NULL DEFAULT gen_random_uuid(),
  "org_id"     UUID NOT NULL,
  "key"        TEXT NOT NULL,
  "bytes"      BIGINT NOT NULL,
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "org_storage_hold_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "org_storage_hold_org_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "org_storage_hold_org_key_idx" ON "org_storage_hold"("org_id", "key");
CREATE INDEX "org_storage_hold_expires_idx" ON "org_storage_hold"("expires_at");

CREATE TABLE "org_usage_event" (
  "id"         UUID NOT NULL DEFAULT gen_random_uuid(),
  "org_id"     UUID NOT NULL,
  "threshold"  INTEGER NOT NULL,
  "used_bytes" BIGINT NOT NULL,
  "limit_bytes" BIGINT NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "org_usage_event_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "org_usage_event_org_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "org_usage_event_org_created_idx" ON "org_usage_event"("org_id", "created_at");

ALTER TABLE "org_storage_usage"
  ADD COLUMN "history_bytes"   BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "history_count"   BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "threshold_level" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "layer_storage_usage"
  ADD COLUMN "history_count" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "history_bytes" BIGINT NOT NULL DEFAULT 0;
