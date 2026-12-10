-- Open data flag on items (plan/open-data-pages-plan.md, slice 1).
ALTER TABLE "item" ADD COLUMN "open_data" BOOLEAN NOT NULL DEFAULT false;
