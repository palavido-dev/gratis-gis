-- When the tiles in the file were fetched; a copied package keeps its source's value.
ALTER TABLE "offline_package" ADD COLUMN "tiles_built_at" TIMESTAMP(3);
