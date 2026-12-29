/* Roads for the route question. A person saves stops; the road line between them is drawn afterwards by the routing */
/* engine and filled into the record. One row waits here per record and route (the stops and the way of travelling */
/* name which). The rows go with their item at once; a row for a record that is gone or whose stops changed is */
/* dropped by the worker when it looks. */
CREATE TABLE IF NOT EXISTS "route_fill_job" (
  "id"           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "org_id"       UUID NOT NULL,
  "item_id"      UUID NOT NULL,
  "layer_id"     TEXT NOT NULL,
  "feature_id"   UUID NOT NULL,
  "route_key"    TEXT NOT NULL,
  /* Attempts the engine itself answered (it found no road, or answered badly). A fixed few, then the line stays straight. */
  "tries"        INTEGER NOT NULL DEFAULT 0,
  /* Times the engine could not be reached: only sets how long to wait, never counts against the job. */
  "waits"        INTEGER NOT NULL DEFAULT 0,
  "next_try_at"  TIMESTAMP(3) NOT NULL DEFAULT now(),
  "locked_until" TIMESTAMP(3),
  "created_at"   TIMESTAMP(3) NOT NULL DEFAULT now(),
  CONSTRAINT "route_fill_job_item_id_fkey" FOREIGN KEY ("item_id")
    REFERENCES "item" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "route_fill_job_unique" UNIQUE ("item_id", "layer_id", "feature_id", "route_key")
);
CREATE INDEX IF NOT EXISTS "route_fill_job_due_idx" ON "route_fill_job" ("next_try_at");
CREATE INDEX IF NOT EXISTS "route_fill_job_org_idx" ON "route_fill_job" ("org_id");

/* Locked to the org like every table that carries an org id. */
ALTER TABLE "route_fill_job" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "route_fill_job_org" ON "route_fill_job"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
