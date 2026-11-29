-- Hand-written, in the style of the surrounding migrations.
--
-- One row per file an organization archive import has stored, written as
-- the file goes up. A killed import is cleaned up from these rows, so no
-- uploaded file (thumbnails and avatars included) is left that nothing
-- can name. Rows go with their import.

CREATE TABLE IF NOT EXISTS "org_import_key" (
  "id"         UUID         NOT NULL DEFAULT gen_random_uuid(),
  "import_id"  UUID         NOT NULL,
  "org_id"     UUID         NOT NULL,
  "key"        TEXT         NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "org_import_key_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "org_import_key_import_id_fkey" FOREIGN KEY ("import_id")
    REFERENCES "org_import" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "org_import_key_org_id_fkey" FOREIGN KEY ("org_id")
    REFERENCES "organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "org_import_key_import_idx"
  ON "org_import_key" ("import_id");

-- Journals written before this change listed the ids a run planned to
-- create, not the ones it created. Cleaning one up could delete rows of a
-- later import that holds the same ids. Empty those lists on runs that are
-- still marked running; stored file keys and map icons are kept.
UPDATE "org_import"
   SET "created" = "created" || '{"userIds":[],"groupIds":[],"itemIds":[],"scopes":[]}'::jsonb
 WHERE "state" = 'running';
