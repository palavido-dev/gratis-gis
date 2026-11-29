-- Row-level security on the tables that carry an org id (RB-06 step 5).
--
-- A policy limits a login to the rows of the organization the
-- connection was stamped for (gratis.org_id, written by the API's
-- connection pool at checkout). A connection with no stamp sees no
-- rows.
--
-- This changes nothing for an install that connects as the table owner
-- (every self-hosted install): the owner skips row-level security, and
-- there is no FORCE. It takes effect only for the restricted app login
-- that create-db-roles.sh makes for hosted installs (GRATIS_TENANCY=multi).
--
-- Not locked here: item, group, user and organization (step 6), the
-- feature rows in observation (they stay outside the lock), and the
-- child tables that hold no org id (deferred). See
-- gtm/cloud-build/RB-06-revised-plan.md.
--
-- The helper functions read the stamp. A missing or empty value gives
-- NULL (org, user) or 'none' (ctx), which no policy matches.

CREATE OR REPLACE FUNCTION gg_org_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('gratis.org_id', true), '')::uuid $$;

CREATE OR REPLACE FUNCTION gg_ctx() RETURNS text
  LANGUAGE sql STABLE
  AS $$ SELECT coalesce(nullif(current_setting('gratis.ctx', true), ''), 'none') $$;

CREATE OR REPLACE FUNCTION gg_user_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('gratis.user_id', true), '')::uuid $$;


ALTER TABLE "admin_audit_event" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "admin_audit_event_org" ON "admin_audit_event"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

ALTER TABLE "ago_import_job" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "ago_import_job_org" ON "ago_import_job"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

ALTER TABLE "ai_usage_daily" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "ai_usage_daily_org" ON "ai_usage_daily"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

ALTER TABLE "analysis_job" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "analysis_job_org" ON "analysis_job"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

ALTER TABLE "feedback" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "feedback_org" ON "feedback"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

ALTER TABLE "form_submission" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "form_submission_org" ON "form_submission"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

ALTER TABLE "import_job" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "import_job_org" ON "import_job"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

ALTER TABLE "layer_storage_usage" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "layer_storage_usage_org" ON "layer_storage_usage"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

ALTER TABLE "map_icon_upload" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "map_icon_upload_org" ON "map_icon_upload"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

ALTER TABLE "notification_template" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "notification_template_org" ON "notification_template"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

ALTER TABLE "offline_package" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "offline_package_org" ON "offline_package"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

ALTER TABLE "operator_request" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "operator_request_org" ON "operator_request"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

ALTER TABLE "org_ai_provider" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "org_ai_provider_org" ON "org_ai_provider"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

ALTER TABLE "org_entitlement" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "org_entitlement_org" ON "org_entitlement"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

ALTER TABLE "org_export" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "org_export_org" ON "org_export"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

ALTER TABLE "org_provisioning" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "org_provisioning_org" ON "org_provisioning"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

ALTER TABLE "org_storage_hold" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "org_storage_hold_org" ON "org_storage_hold"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

ALTER TABLE "org_storage_usage" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "org_storage_usage_org" ON "org_storage_usage"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

ALTER TABLE "org_usage_event" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "org_usage_event_org" ON "org_usage_event"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

ALTER TABLE "script_run" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "script_run_org" ON "script_run"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

ALTER TABLE "search_index_build" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "search_index_build_org" ON "search_index_build"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

ALTER TABLE "storage_object" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "storage_object_org" ON "storage_object"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

ALTER TABLE "storage_reservation" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "storage_reservation_org" ON "storage_reservation"
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));

-- ago_oauth_connection: an org reads its own connections and the
-- operator's shared ones (null org id), and changes only its own. The
-- shared ones are written by system work.
ALTER TABLE "ago_oauth_connection" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "ago_oauth_connection_read" ON "ago_oauth_connection" FOR SELECT
  USING (org_id IS NULL OR org_id = (SELECT gg_org_id()));
CREATE POLICY "ago_oauth_connection_insert" ON "ago_oauth_connection" FOR INSERT
  WITH CHECK (org_id = (SELECT gg_org_id()));
CREATE POLICY "ago_oauth_connection_update" ON "ago_oauth_connection" FOR UPDATE
  USING (org_id = (SELECT gg_org_id()))
  WITH CHECK (org_id = (SELECT gg_org_id()));
CREATE POLICY "ago_oauth_connection_delete" ON "ago_oauth_connection" FOR DELETE
  USING (org_id = (SELECT gg_org_id()));
