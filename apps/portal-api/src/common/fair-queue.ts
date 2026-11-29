// SPDX-License-Identifier: AGPL-3.0-or-later
import { Prisma } from '@prisma/client';

import { isMultiTenant } from './tenancy.js';

/**
 * Which queued job a worker claims next.
 *
 * One organization: the oldest queued job, exactly the statement each
 * queue has always run.
 *
 * Many organizations: the organizations take turns. The next job comes
 * from the organization whose last job started longest ago (one that
 * has not started any in the last day goes first), and within it the
 * oldest. One organization that queues a hundred jobs then waits its
 * turn after each, instead of making everyone else wait for all of
 * them. Only jobs started in the last day are looked at. Each waiting
 * organization's last start is one probe of the (org_id, started_at)
 * index on its table (migration 20261125110000), so a claim does not
 * read the whole table.
 *
 * Two workers on different replicas can pick jobs of the same
 * organization at the same moment. Each still claims a different row
 * (SKIP LOCKED), so no job runs twice; the turn order is only a little
 * less even for that moment.
 *
 * An organization whose entitlement sets `max_concurrent_jobs` is
 * skipped while that many of its jobs run (heavy queues together, light
 * queues together; no entitlement or a null limit means no cap). The
 * claim takes an advisory lock per organization and class and counts
 * again, so workers claiming at once cannot push it over the cap. Data
 * exports are not capped.
 *
 * Only jobs of an organization whose state lets jobs run (`trial` or
 * `active`, see org-state/org-state.ts) are claimed. A job of a
 * read-only or suspended org stays queued and runs after the org is
 * active again. This applies in many-org mode only; one organization
 * keeps the statements it always ran. Data exports are the exception: a
 * read-only or suspended org can always take its data out, so its exports
 * run; only an org still being set up or being deleted has none claimed.
 *
 * Each statement selects the claimed row's `id` with
 * `FOR UPDATE SKIP LOCKED`, so it can stand alone in a transaction or
 * sit inside `UPDATE ... WHERE id = (...)`. The table names are fixed
 * here, never taken from input.
 */
export type JobQueue =
  'import_job'
  | 'offline_package'
  | 'analysis_job'
  | 'script_run'
  | 'search_index_build'
  | 'org_export';

const ONE_ORG: Record<JobQueue, Prisma.Sql> = {
  import_job: Prisma.sql`
          SELECT id
          FROM import_job
          WHERE status = 'queued'
          ORDER BY created_at ASC
          LIMIT 1
          FOR UPDATE SKIP LOCKED`,
  offline_package: Prisma.sql`
          SELECT id
          FROM offline_package
          WHERE status = 'queued'
          ORDER BY created_at ASC
          LIMIT 1
          FOR UPDATE SKIP LOCKED`,
  analysis_job: Prisma.sql`
          SELECT id
          FROM analysis_job
          WHERE state = 'queued'
          ORDER BY created_at
          LIMIT 1
          FOR UPDATE SKIP LOCKED`,
  script_run: Prisma.sql`
        SELECT id FROM script_run
        WHERE state = 'queued'
        ORDER BY created_at
        FOR UPDATE SKIP LOCKED
        LIMIT 1`,
  search_index_build: Prisma.sql`
        SELECT id FROM search_index_build
        WHERE status = 'queued'
        ORDER BY created_at
        LIMIT 1
        FOR UPDATE SKIP LOCKED`,
  org_export: Prisma.sql`
          SELECT id
          FROM org_export
          WHERE status = 'queued'
          ORDER BY created_at ASC
          LIMIT 1
          FOR UPDATE SKIP LOCKED`,
};

/**
 * The worker queues pick through the database function
 * `claim_next_job` (migrations 20261130130000 and 20261130140000), which takes turns between
 * organizations and skips an organization at its running cap. Its result
 * is the claimed row's id, locked, or no row.
 */
const CLAIM_FN: ReadonlySet<JobQueue> = new Set<JobQueue>([
  'import_job',
  'offline_package',
  'analysis_job',
  'script_run',
  'search_index_build',
]);

const TAKING_TURNS_EXPORT = Prisma.sql`
    SELECT q.id FROM org_export q
    JOIN organization o ON o.id = q.org_id AND o.state IN ('trial', 'active', 'read_only', 'suspended')
    LEFT JOIN LATERAL (
      SELECT max(s.started_at) AS at FROM org_export s
      WHERE s.org_id = q.org_id AND s.started_at > now() - interval '1 day'
    ) l ON true
    WHERE q.status = 'queued'
    ORDER BY l.at ASC NULLS FIRST, q.created_at ASC
    LIMIT 1
    FOR UPDATE OF q SKIP LOCKED`;

/** The statement that picks the next job of `queue` (see above). */
export function nextQueuedJobSql(queue: JobQueue): Prisma.Sql {
  if (!isMultiTenant()) return ONE_ORG[queue];
  if (CLAIM_FN.has(queue)) {
    return Prisma.sql`SELECT c AS id FROM (SELECT claim_next_job(${queue}::text) AS c) s WHERE c IS NOT NULL`;
  }
  return TAKING_TURNS_EXPORT;
}

/** Queued and running jobs of one organization, per queue. */
export interface OrgJobCounts {
  queue: JobQueue;
  queued: number;
  running: number;
}

type RawCounts = { queue: string; queued: number; running: number };

/**
 * What an organization has waiting and running in each queue, for the
 * operator's usage view. The statuses that count as running are the
 * ones the claim counts against the cap.
 */
export async function orgJobCounts(
  prisma: { $queryRaw: <T>(q: Prisma.Sql) => Promise<T> },
  orgId: string,
): Promise<OrgJobCounts[]> {
  const rows = await prisma.$queryRaw<RawCounts[]>(Prisma.sql`
    SELECT 'import_job' AS queue,
           count(*) FILTER (WHERE status = 'queued')::int AS queued,
           count(*) FILTER (WHERE status = 'running')::int AS running
      FROM import_job WHERE org_id = ${orgId}::uuid AND status IN ('queued', 'running')
    UNION ALL
    SELECT 'offline_package',
           count(*) FILTER (WHERE status = 'queued')::int,
           count(*) FILTER (WHERE status = 'building')::int
      FROM offline_package WHERE org_id = ${orgId}::uuid AND status IN ('queued', 'building')
    UNION ALL
    SELECT 'script_run',
           count(*) FILTER (WHERE state = 'queued')::int,
           count(*) FILTER (WHERE state = 'running')::int
      FROM script_run WHERE org_id = ${orgId}::uuid AND state IN ('queued', 'running')
    UNION ALL
    SELECT 'search_index_build',
           count(*) FILTER (WHERE status = 'queued')::int,
           count(*) FILTER (WHERE status = 'running')::int
      FROM search_index_build WHERE org_id = ${orgId}::uuid AND status IN ('queued', 'running')
    UNION ALL
    SELECT 'org_export',
           count(*) FILTER (WHERE status = 'queued')::int,
           count(*) FILTER (WHERE status = 'building')::int
      FROM org_export WHERE org_id = ${orgId}::uuid AND status IN ('queued', 'building')
    UNION ALL
    SELECT 'analysis_job',
           count(*) FILTER (WHERE state = 'queued')::int,
           count(*) FILTER (WHERE state IN ('running', 'cancel_requested'))::int
      FROM analysis_job WHERE org_id = ${orgId}::uuid AND state IN ('queued', 'running', 'cancel_requested')
  `);
  return rows.map((r) => ({ queue: r.queue as JobQueue, queued: r.queued, running: r.running }));
}
