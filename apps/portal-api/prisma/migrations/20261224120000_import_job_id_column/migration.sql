-- Hand-written, in the style of the surrounding migrations.
--
-- Which column of the source file holds each feature's own id (a geodatabase GlobalID), when an import
-- should keep those ids as the portal's feature ids instead of making new ones. Null for every
-- import that exists today, so nothing changes for them. See the ImportJob model.

ALTER TABLE "import_job" ADD COLUMN IF NOT EXISTS "id_column" TEXT;

-- A replace that must not overwrite edits made on the portal since the last copy. Replace deletes the
-- layer's whole history, so a move's final copy asks the server to refuse when the layer was edited.
ALTER TABLE "import_job" ADD COLUMN IF NOT EXISTS "guard_edits" BOOLEAN NOT NULL DEFAULT false;
