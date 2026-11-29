-- Hand-written, in the style of the surrounding migrations.
--
-- Follow-up to 20261130130000_job_claim_caps (RB-14).
--
--  - analysis_job joins claim_next_job as a heavy queue. The analysis
--    worker (tools/pointcloud-worker/runner.py) calls it in many-org mode,
--    so analysis jobs take turns between orgs and count against the same
--    heavy cap as imports and offline package builds.
--  - The org list the claim looks at leaves out orgs already at their cap.
--    Before, an at-cap org whose jobs started over a day ago sorted first
--    and used up one of the 50 places every round, so 50 such orgs could
--    hide everyone else.
--  - job_running_count(org, class) is the one place that says what counts
--    as running. It is volatile on purpose: the claim calls it again after
--    taking the advisory lock and needs a fresh snapshot.

CREATE OR REPLACE FUNCTION job_running_count(p_org uuid, p_class text) RETURNS bigint
LANGUAGE plpgsql
AS $fn$
DECLARE
  v_n bigint;
BEGIN
  IF p_class = 'heavy' THEN
    SELECT (SELECT count(*) FROM import_job WHERE org_id = p_org AND status = 'running')
         + (SELECT count(*) FROM offline_package WHERE org_id = p_org AND status = 'building')
         + (SELECT count(*) FROM analysis_job
             WHERE org_id = p_org AND state IN ('running', 'cancel_requested'))
      INTO v_n;
  ELSE
    SELECT (SELECT count(*) FROM script_run WHERE org_id = p_org AND state = 'running')
         + (SELECT count(*) FROM search_index_build WHERE org_id = p_org AND status = 'running')
      INTO v_n;
  END IF;
  RETURN v_n;
END;
$fn$;

CREATE OR REPLACE FUNCTION claim_next_job(p_queue text) RETURNS uuid
LANGUAGE plpgsql
AS $fn$
DECLARE
  v_table text;
  v_col   text;
  v_class text;
  r       record;
  v_id    uuid;
BEGIN
  CASE p_queue
    WHEN 'import_job'          THEN v_table := 'import_job';          v_col := 'status'; v_class := 'heavy';
    WHEN 'offline_package'     THEN v_table := 'offline_package';     v_col := 'status'; v_class := 'heavy';
    WHEN 'analysis_job'        THEN v_table := 'analysis_job';        v_col := 'state';  v_class := 'heavy';
    WHEN 'script_run'          THEN v_table := 'script_run';          v_col := 'state';  v_class := 'light';
    WHEN 'search_index_build'  THEN v_table := 'search_index_build';  v_col := 'status'; v_class := 'light';
    ELSE RAISE EXCEPTION 'unknown job queue %', p_queue;
  END CASE;

  FOR r IN EXECUTE format(
    $q$
      SELECT o.id AS org_id, e.max_concurrent_jobs AS cap
      FROM organization o
      LEFT JOIN org_entitlement e ON e.org_id = o.id
      LEFT JOIN LATERAL (
        SELECT max(s.started_at) AS at FROM %1$I s
        WHERE s.org_id = o.id AND s.started_at > now() - interval '1 day'
      ) l ON true
      WHERE o.state IN ('trial', 'active')
        AND EXISTS (SELECT 1 FROM %1$I q WHERE q.org_id = o.id AND q.%2$I = 'queued')
        AND (e.max_concurrent_jobs IS NULL OR job_running_count(o.id, %3$L) < e.max_concurrent_jobs)
      ORDER BY l.at ASC NULLS FIRST,
               (SELECT min(q.created_at) FROM %1$I q WHERE q.org_id = o.id AND q.%2$I = 'queued') ASC,
               o.id
      LIMIT 50
    $q$, v_table, v_col, v_class)
  LOOP
    IF r.cap IS NOT NULL THEN
      IF NOT pg_try_advisory_xact_lock(
        hashtextextended('claim_next_job:' || v_class || ':' || r.org_id::text, 0)
      ) THEN
        CONTINUE;
      END IF;
      IF job_running_count(r.org_id, v_class) >= r.cap THEN
        CONTINUE;
      END IF;
    END IF;

    EXECUTE format(
      'SELECT id FROM %I WHERE org_id = $1 AND %I = ''queued'' ORDER BY created_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED',
      v_table, v_col)
      INTO v_id USING r.org_id;
    IF v_id IS NOT NULL THEN
      RETURN v_id;
    END IF;
  END LOOP;

  RETURN NULL;
END;
$fn$;

CREATE INDEX IF NOT EXISTS "analysis_job_org_state_created_idx"
  ON "analysis_job" ("org_id", "state", "created_at");
CREATE INDEX IF NOT EXISTS "analysis_job_org_id_started_at_idx"
  ON "analysis_job" ("org_id", "started_at");
