-- Row edits by id journal what each row was: an update restores the touched
-- fields, an add is undone by a delete, a delete is undone by re-creating the
-- row from its saved properties and geometry.
ALTER TABLE "assistant_edit_row" ADD COLUMN IF NOT EXISTS "op" TEXT NOT NULL DEFAULT 'update';
ALTER TABLE "assistant_edit_row" ADD COLUMN IF NOT EXISTS "geometry" JSONB;
