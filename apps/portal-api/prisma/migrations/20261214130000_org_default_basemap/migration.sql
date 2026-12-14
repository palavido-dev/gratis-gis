-- The basemap new maps start with. Null keeps the built-in default.
ALTER TABLE "organization" ADD COLUMN "default_basemap_id" UUID;
