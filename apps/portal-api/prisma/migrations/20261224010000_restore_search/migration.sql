-- Hand-written, in the style of the surrounding migrations.
--
-- Restore to a time: a search freezes the records that were edited in a
-- period so the list, the counts, the map and (later) the restore all see
-- the same set while other people keep editing. Design:
-- plan/restore-to-a-time/design.md (13.5 and 14.4).
--
-- These rows are copies of people's data, so they follow the same rules as
-- the layer: org_id on every row under the org row-level-security policy,
-- bound to the person who ran the search, removed with the item, and
-- swept after expires_at.

CREATE TABLE IF NOT EXISTS "restore_search" (
  "id"          UUID NOT NULL DEFAULT gen_random_uuid(),
  "org_id"      UUID NOT NULL,
  "item_id"     UUID NOT NULL,
  "layer_key"   TEXT NOT NULL,
  "user_id"     UUID NOT NULL,
  "from_time"   TIMESTAMPTZ(6) NOT NULL,
  "to_time"     TIMESTAMPTZ(6) NOT NULL,
  -- the person filter the diff was built with (the mistaken edits are theirs)
  "editor"      UUID,
  "candidates"  INTEGER NOT NULL DEFAULT 0,
  "created_at"  TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expires_at"  TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "restore_search_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "restore_search_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "restore_search_item_id_fkey" FOREIGN KEY ("item_id")
    REFERENCES "item" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "restore_search_user_id_fkey" FOREIGN KEY ("user_id")
    REFERENCES "user" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "restore_search_expires_at_idx" ON "restore_search" ("expires_at");
CREATE INDEX IF NOT EXISTS "restore_search_item_layer_idx" ON "restore_search" ("item_id", "layer_key");
CREATE INDEX IF NOT EXISTS "restore_search_user_idx" ON "restore_search" ("user_id");

CREATE TABLE IF NOT EXISTS "restore_candidate" (
  "search_id"        UUID NOT NULL,
  "org_id"           UUID NOT NULL,
  "entity"           UUID NOT NULL,
  -- deleted, added, changed, moved, unknown_before
  "kind"             TEXT NOT NULL,
  "changed_fields"   TEXT[] NOT NULL DEFAULT '{}',
  "geometry_changed" BOOLEAN NOT NULL DEFAULT false,
  "first_tx"         TIMESTAMPTZ(6) NOT NULL,
  "last_tx"          TIMESTAMPTZ(6) NOT NULL,
  "edit_count"       INTEGER NOT NULL,
  "editors"          TEXT[] NOT NULL DEFAULT '{}',
  "before_obs"       UUID,
  "last_obs"         UUID NOT NULL,
  "head_obs"         UUID,
  "head_author"      TEXT,
  -- where the record was and is; a point for the map and the area test
  "old_geom"         GEOMETRY(Geometry, 4326),
  "new_geom"         GEOMETRY(Geometry, 4326),
  "loc"              GEOMETRY(Point, 4326),
  "prev_loc"         GEOMETRY(Point, 4326),
  CONSTRAINT "restore_candidate_pkey" PRIMARY KEY ("search_id", "entity"),
  CONSTRAINT "restore_candidate_search_id_fkey" FOREIGN KEY ("search_id")
    REFERENCES "restore_search" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "restore_candidate_loc_gix" ON "restore_candidate" USING GIST ("loc");
CREATE INDEX IF NOT EXISTS "restore_candidate_prev_loc_gix" ON "restore_candidate" USING GIST ("prev_loc");
CREATE INDEX IF NOT EXISTS "restore_candidate_search_kind_idx" ON "restore_candidate" ("search_id", "kind");
CREATE INDEX IF NOT EXISTS "restore_candidate_org_id_idx" ON "restore_candidate" ("org_id");

ALTER TABLE "restore_search" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "restore_search_org" ON "restore_search"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
ALTER TABLE "restore_candidate" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "restore_candidate_org" ON "restore_candidate"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
