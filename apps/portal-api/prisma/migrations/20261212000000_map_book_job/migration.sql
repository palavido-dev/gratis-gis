-- Hand-written, in the style of the surrounding migrations.
--
-- PDF map books: a person picks an area (or a layer) and a printed
-- scale and gets one PDF back, made in the background by portal-worker.
-- The request is a row here. `pages` holds the planned map pages (so the
-- worker and the person see the same page numbers), `params` the rest of
-- what was asked for. The finished PDF lives in object storage under
-- `storage_key` until `expires_at`.

CREATE TABLE IF NOT EXISTS "map_book_job" (
  "id"           UUID           NOT NULL DEFAULT gen_random_uuid(),
  "org_id"       UUID           NOT NULL,
  "user_id"      UUID           NOT NULL,
  "state"        TEXT           NOT NULL DEFAULT 'queued',
  "title"        TEXT           NOT NULL,
  "map_id"       UUID           NOT NULL,
  "params"       JSONB          NOT NULL DEFAULT '{}',
  "pages"        JSONB          NOT NULL DEFAULT '[]',
  "page_count"   INTEGER        NOT NULL DEFAULT 0,
  "total"        INTEGER        NOT NULL DEFAULT 0,
  "processed"    INTEGER        NOT NULL DEFAULT 0,
  "warnings"     JSONB          NOT NULL DEFAULT '{}',
  "pending_key"  TEXT,
  "storage_key"  TEXT,
  "size_bytes"   BIGINT,
  "error"        TEXT,
  "created_at"   TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "started_at"   TIMESTAMPTZ(6),
  "finished_at"  TIMESTAMPTZ(6),
  "heartbeat_at" TIMESTAMPTZ(6),
  "expires_at"   TIMESTAMPTZ(6),
  CONSTRAINT "map_book_job_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "map_book_job_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- Serves the worker's claim poll.
CREATE INDEX IF NOT EXISTS "map_book_job_state_created_idx"
  ON "map_book_job" ("state", "created_at");
-- Serves the per-person list.
CREATE INDEX IF NOT EXISTS "map_book_job_org_created_idx"
  ON "map_book_job" ("org_id", "created_at");

-- One book at a time per organization: a book is minutes of Chromium time.
-- Prisma has no syntax for partial indexes, so this is invisible to
-- schema.prisma. It also makes a double click safe.
CREATE UNIQUE INDEX IF NOT EXISTS "map_book_job_one_active_idx"
  ON "map_book_job" ("org_id")
  WHERE "state" IN ('queued', 'running', 'cancel_requested');

ALTER TABLE "map_book_job" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "map_book_job_org" ON "map_book_job"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
