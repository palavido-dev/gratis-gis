-- Hand-written, in the style of the surrounding migrations.
--
-- Data export jobs (#869). An org admin (or any user, for their own
-- items) asks for one zip of everything in common GIS formats. The
-- request is a row here; portal-worker builds the zip, stores it in
-- object storage and flips the row to `ready`. The download link is
-- minted on request and expires; the stored zip itself is removed
-- after `expires_at`.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'OrgExportStatus') THEN
    CREATE TYPE "OrgExportStatus" AS ENUM ('queued', 'building', 'ready', 'failed', 'expired');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'OrgExportScope') THEN
    CREATE TYPE "OrgExportScope" AS ENUM ('org', 'user');
  END IF;
END$$;

CREATE TABLE IF NOT EXISTS "org_export" (
  "id"                UUID               NOT NULL DEFAULT gen_random_uuid(),
  "org_id"            UUID               NOT NULL,
  "requested_by"      UUID               NOT NULL,
  "scope"             "OrgExportScope"   NOT NULL,
  "formats"           TEXT[]             NOT NULL,
  "status"            "OrgExportStatus"  NOT NULL DEFAULT 'queued',
  "progress_done"     INTEGER            NOT NULL DEFAULT 0,
  "progress_total"    INTEGER            NOT NULL DEFAULT 0,
  "progress_note"     TEXT,
  "storage_key"       TEXT,
  "size_bytes"        BIGINT,
  "error_message"     TEXT,
  "created_at"        TIMESTAMP(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "started_at"        TIMESTAMP(3),
  "finished_at"       TIMESTAMP(3),
  "last_heartbeat_at" TIMESTAMP(3),
  "expires_at"        TIMESTAMP(3),
  CONSTRAINT "org_export_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "org_export_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- Serves the worker's claim poll.
CREATE INDEX IF NOT EXISTS "org_export_status_created_idx"
  ON "org_export" ("status", "created_at");

-- Serves the fair queue's turn order (src/common/fair-queue.ts) and
-- the per-org list on the export page.
CREATE INDEX IF NOT EXISTS "org_export_org_id_started_at_idx"
  ON "org_export" ("org_id", "started_at");
CREATE INDEX IF NOT EXISTS "org_export_org_id_created_idx"
  ON "org_export" ("org_id", "created_at");

-- At most one in-flight export per org and scope owner. Prisma has no
-- syntax for partial indexes, so this is invisible to schema.prisma.
-- It makes "Export" idempotent under a double click.
CREATE UNIQUE INDEX IF NOT EXISTS "org_export_one_active_idx"
  ON "org_export" ("org_id", "requested_by", "scope")
  WHERE "status" IN ('queued', 'building');
