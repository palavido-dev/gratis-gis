-- Hand-written, in the style of the surrounding migrations.
--
-- Follow-up to 20261130140000_job_claim_analysis (RB-14), from the weekly
-- review (L7).
--
-- claim_next_job started from every trial or active organization and
-- probed the queue once per organization, so a poll cost grew with the
-- number of organizations on the install, not with how much was waiting.
-- It now starts from the organizations that have a queued row, read from a
-- small partial index per queue table, so the work follows the queue.
-- Which job is picked, the turn order, the running cap and the 50 place
-- limit are unchanged.
--
-- Plain CREATE INDEX: the queue tables are small and the indexes only
-- cover queued rows.

CREATE INDEX IF NOT EXISTS "import_job_queued_org_idx"
  ON "import_job" ("org_id", "created_at") WHERE "status" = 'queued';
CREATE INDEX IF NOT EXISTS "offline_package_queued_org_idx"
  ON "offline_package" ("org_id", "created_at") WHERE "status" = 'queued';
CREATE INDEX IF NOT EXISTS "analysis_job_queued_org_idx"
  ON "analysis_job" ("org_id", "created_at") WHERE "state" = 'queued';
CREATE INDEX IF NOT EXISTS "script_run_queued_org_idx"
  ON "script_run" ("org_id", "created_at") WHERE "state" = 'queued';
CREATE INDEX IF NOT EXISTS "search_index_build_queued_org_idx"
  ON "search_index_build" ("org_id", "created_at") WHERE "status" = 'queued';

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
      FROM (SELECT DISTINCT q0.org_id FROM %1$I q0 WHERE q0.%2$I = 'queued') qo
      JOIN organization o ON o.id = qo.org_id
      LEFT JOIN org_entitlement e ON e.org_id = o.id
      LEFT JOIN LATERAL (
        SELECT max(s.started_at) AS at FROM %1$I s
        WHERE s.org_id = o.id AND s.started_at > now() - interval '1 day'
      ) l ON true
      WHERE o.state IN ('trial', 'active')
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
