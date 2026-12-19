-- Tiles handled so far while a build runs, so the phone can show a progress bar.
ALTER TABLE "offline_package" ADD COLUMN "tiles_done" INTEGER;
