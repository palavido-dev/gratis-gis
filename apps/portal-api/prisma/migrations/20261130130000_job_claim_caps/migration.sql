-- Hand-written, in the style of the surrounding migrations.
--
-- Fair job queues with a cap per organization (RB-14).
--
-- claim_next_job(queue) picks the next queued job of one of the four
-- worker queues (import_job, offline_package, script_run,
-- search_index_build). It is used only in many-org mode; one
-- organization keeps the statements it always ran (src/common/fair-queue.ts).
--
--  - Organizations take turns: the one whose last job started longest ago
--    goes first, and within it the oldest queued job.
--  - An organization whose entitlement sets max_concurrent_jobs is skipped
--    while that many of its jobs are running. Heavy queues (import_job,
--    offline_package) are counted together, light queues (script_run,
--    search_index_build) together. No entitlement row, or a null limit,
--    means no cap.
--  - For an organization with a cap the claim takes a transaction-level
--    advisory lock per (organization, class) and counts again after it, so
--    two workers claiming at once cannot both pass the check. A worker that
--    does not get the lock skips that organization for this round.
--    The count runs as its own statement, so it sees every job that
--    committed before the lock was granted.
--  - Only organizations whose state lets jobs run (trial, active) are claimed.
--
-- It returns the id of the claimed row, locked with FOR UPDATE SKIP LOCKED,
-- or null. The caller marks the row running in the same transaction, which
-- is when the advisory lock is released.

CREATE OR REPLACE FUNCTION claim_next_job(p_queue text) RETURNS uuid
LANGUAGE plpgsql
AS $fn$
DECLARE
  v_table text;
  v_col   text;
  v_class text;
  r       record;
  v_n     bigint;
  v_id    uuid;
BEGIN
  CASE p_queue
    WHEN 'import_job'          THEN v_table := 'import_job';          v_col := 'status'; v_class := 'heavy';
    WHEN 'offline_package'     THEN v_table := 'offline_package';     v_col := 'status'; v_class := 'heavy';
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
      ORDER BY l.at ASC NULLS FIRST,
               (SELECT min(q.created_at) FROM %1$I q WHERE q.org_id = o.id AND q.%2$I = 'queued') ASC,
               o.id
      LIMIT 50
    $q$, v_table, v_col)
  LOOP
    IF r.cap IS NOT NULL THEN
      IF NOT pg_try_advisory_xact_lock(
        hashtextextended('claim_next_job:' || v_class || ':' || r.org_id::text, 0)
      ) THEN
        CONTINUE;
      END IF;
      IF v_class = 'heavy' THEN
        SELECT (SELECT count(*) FROM import_job WHERE org_id = r.org_id AND status = 'running')
             + (SELECT count(*) FROM offline_package WHERE org_id = r.org_id AND status = 'building')
          INTO v_n;
      ELSE
        SELECT (SELECT count(*) FROM script_run WHERE org_id = r.org_id AND state = 'running')
             + (SELECT count(*) FROM search_index_build WHERE org_id = r.org_id AND status = 'running')
          INTO v_n;
      END IF;
      IF v_n >= r.cap THEN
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

-- Indexes for the "does this organization have a queued job" probe and the
-- oldest-first pick inside it.
CREATE INDEX IF NOT EXISTS "import_job_org_status_created_idx"
  ON "import_job" ("org_id", "status", "created_at");
CREATE INDEX IF NOT EXISTS "offline_package_org_status_created_idx"
  ON "offline_package" ("org_id", "status", "created_at");
CREATE INDEX IF NOT EXISTS "script_run_org_state_created_idx"
  ON "script_run" ("org_id", "state", "created_at");
CREATE INDEX IF NOT EXISTS "search_index_build_org_status_created_idx"
  ON "search_index_build" ("org_id", "status", "created_at");
