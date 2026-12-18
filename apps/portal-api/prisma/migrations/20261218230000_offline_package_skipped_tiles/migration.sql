-- Imagery tiles left blank because the tile service kept failing on them.
ALTER TABLE "offline_package" ADD COLUMN "skipped_tiles" INTEGER NOT NULL DEFAULT 0;
