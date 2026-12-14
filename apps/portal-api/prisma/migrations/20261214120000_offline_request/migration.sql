-- Offline areas a person chose on their own device. The built files stay in
-- offline_package; this table says who may use them.
CREATE TABLE "offline_request" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "org_id" UUID NOT NULL,
  "item_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "area_id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "bbox" DOUBLE PRECISION[],
  "min_zoom" INTEGER NOT NULL,
  "max_zoom" INTEGER NOT NULL,
  "basemap_ids" UUID[],
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "last_used_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "offline_request_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "offline_request_item_fkey" FOREIGN KEY ("item_id") REFERENCES "item"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "offline_request_item_user_area_key" ON "offline_request"("item_id", "user_id", "area_id");
CREATE INDEX "offline_request_item_area_idx" ON "offline_request"("item_id", "area_id");

ALTER TABLE "offline_request" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "offline_request_org" ON "offline_request"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
