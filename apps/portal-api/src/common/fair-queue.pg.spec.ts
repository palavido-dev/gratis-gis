// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The claim statements of the four job queues against the repo's
// migrations: oldest first with one organization, organizations
// taking turns with many.

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool, type PoolClient } from 'pg';

import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import { nextQueuedJobSql, orgJobCounts, type JobQueue } from './fair-queue.js';
import { resetTenancyModeForTests } from './tenancy.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the fair queue suite would silently skip.',
  );
}

jest.setTimeout(180_000);

const DB = 'gg_fair_queue';

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

type Row = {
  org: string;
  status: 'queued' | 'done' | 'running';
  createdMinutesAgo: number;
  startedMinutesAgo?: number;
};

function statusFor(queue: JobQueue, s: Row['status']): string {
  if (s === 'queued') return 'queued';
  if (s === 'running') return queue === 'offline_package' ? 'building' : 'running';
  return queue === 'offline_package' ? 'ready' : 'succeeded';
}

/** Insert one job row; foreign keys are off for this session. */
async function insertJob(c: PoolClient, queue: JobQueue, row: Row): Promise<string> {
  const id = randomUUID();
  // $5 and $6: minutes ago; a null start stays null.
  const created = `now() - make_interval(mins => $5::int)`;
  const started = `now() - make_interval(mins => $6::int)`;
  const minutes = [row.createdMinutesAgo, row.startedMinutesAgo ?? null];
  const someone = randomUUID();
  switch (queue) {
    case 'import_job':
      await c.query(
        `INSERT INTO import_job (id, item_id, layer_id, staging_id, source_file_name, source_layer_name,
           mode, created_by, org_id, status, created_at, started_at)
         VALUES ($1, $2, 'l', 's', 'f', 'n', 'append', $2, $3, $4::"ImportJobStatus", ${created}, ${started})`,
        [id, someone, row.org, statusFor('import_job', row.status), ...minutes],
      );
      break;
    case 'offline_package':
      await c.query(
        `INSERT INTO offline_package (id, org_id, item_id, area_id, created_by, bbox, min_zoom, max_zoom,
           source_url, status, created_at, started_at)
         VALUES ($1, $2, $3, 'a', $3, '{0,0,1,1}', 0, 1, 'x', $4::"OfflinePackageStatus", ${created}, ${started})`,
        [id, row.org, someone, statusFor('offline_package', row.status), ...minutes],
      );
      break;
    case 'analysis_job':
      await c.query(
        `INSERT INTO analysis_job (id, org_id, user_id, kind, source_item_id, state, created_at, started_at)
         VALUES ($1, $2, $3, 'contours', $3, $4, ${created}, ${started})`,
        [id, row.org, someone, statusFor('analysis_job', row.status), ...minutes],
      );
      break;
    case 'script_run':
      await c.query(
        `INSERT INTO script_run (id, script_id, org_id, user_id, state, created_at, started_at)
         VALUES ($1, $2, $3, $2, $4, ${created}, ${started})`,
        [id, someone, row.org, statusFor('script_run', row.status), ...minutes],
      );
      break;
    case 'search_index_build':
      await c.query(
        `INSERT INTO search_index_build (id, org_id, requested_by, status, created_at, started_at)
         VALUES ($1, $2, $3, $4, ${created}, ${started})`,
        [id, row.org, someone, statusFor('search_index_build', row.status), ...minutes],
      );
      break;
    case 'org_export':
      await c.query(
        `INSERT INTO org_export (id, org_id, requested_by, scope, formats, status, created_at, started_at)
         VALUES ($1, $2, $3, 'org', '{csv}', $4::"OrgExportStatus", ${created}, ${started})`,
        [id, row.org, someone, row.status === 'queued' ? 'queued' : 'ready', ...minutes],
      );
      break;
  }
  return id;
}

d('job queues take turns between organizations', () => {
  const url = TEST_URL ? databaseUrl(TEST_URL, DB) : '';
  let pool: Pool;
  let client: PrismaClient;
  const before = process.env.GRATIS_TENANCY;

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    applyTestMigrations(url, join(__dirname, '../../prisma/migrations'));
    pool = new Pool({ connectionString: url, max: 2 });
    pool.on('error', () => undefined);
    client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 2 }) });
  });

  afterAll(async () => {
    await client?.$disconnect();
    await pool?.end();
    if (before === undefined) delete process.env.GRATIS_TENANCY;
    else process.env.GRATIS_TENANCY = before;
    resetTenancyModeForTests();
    if (TEST_URL) {
      // No FORCE: it terminates sessions that have only just been told to
      // end, and a session that hears the terminate while closing emits an
      // error nobody listens for, which fails the suite after its tests
      // passed. Wait until the closed sessions have left instead.
      const admin = new Pool({ connectionString: TEST_URL, max: 1 });
      for (let attempt = 0; ; attempt++) {
        try {
          await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
          break;
        } catch (err) {
          if ((err as { code?: string }).code !== '55006' || attempt >= 50) throw err;
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      await admin.end();
    }
  });

  const QUEUES: JobQueue[] = [
    'import_job',
    'offline_package',
    'analysis_job',
    'script_run',
    'search_index_build',
    'org_export',
  ];

  it.each(QUEUES)('%s: oldest first with one organization, turns with many', async (queue) => {
    const orgA = randomUUID();
    const orgB = randomUUID();
    const c = await pool.connect();
    let aOldest: string;
    let bJob: string;
    try {
      await c.query(`SET session_replication_role = replica`);
      await c.query(`DELETE FROM ${queue}`);
      for (const [id, slug] of [
        [orgA, 'a'],
        [orgB, 'b'],
      ] as const) {
        await c.query(
          `INSERT INTO organization (id, slug, name) VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
          [id, `${slug}-${id.slice(0, 8)}`],
        );
      }
      // Org A started a job a minute ago and has more queued, older
      // than org B's one queued job.
      await insertJob(c, queue, {
        org: orgA,
        status: 'done',
        createdMinutesAgo: 30,
        startedMinutesAgo: 1,
      });
      aOldest = await insertJob(c, queue, { org: orgA, status: 'queued', createdMinutesAgo: 20 });
      if (queue !== 'search_index_build') {
        // One active build per org is a rule of that queue.
        await insertJob(c, queue, { org: orgA, status: 'queued', createdMinutesAgo: 19 });
      }
      bJob = await insertJob(c, queue, { org: orgB, status: 'queued', createdMinutesAgo: 5 });
    } finally {
      c.release();
    }

    const pick = async (): Promise<string | undefined> =>
      client.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<Array<{ id: string }>>(nextQueuedJobSql(queue));
        return rows[0]?.id;
      });

    delete process.env.GRATIS_TENANCY;
    resetTenancyModeForTests();
    expect(await pick()).toBe(aOldest);

    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
    expect(await pick()).toBe(bJob);
  });

  it.each(QUEUES.filter((q) => q !== 'org_export'))(
    '%s: with many organizations a job of a read-only org is not claimed',
    async (queue) => {
      const orgs = { active: randomUUID(), read_only: randomUUID(), suspended: randomUUID() };
      const c = await pool.connect();
      try {
        await c.query(`SET session_replication_role = replica`);
        await c.query(`DELETE FROM ${queue}`);
        for (const [state, id] of Object.entries(orgs)) {
          await c.query(
            `INSERT INTO organization (id, slug, name, state) VALUES ($1, $2, $2, $3)`,
            [id, `${state}-${id.slice(0, 8)}`, state],
          );
        }
        // The blocked orgs have the oldest jobs.
        await insertJob(c, queue, { org: orgs.read_only, status: 'queued', createdMinutesAgo: 50 });
        await insertJob(c, queue, { org: orgs.suspended, status: 'queued', createdMinutesAgo: 40 });
        const ok = await insertJob(c, queue, {
          org: orgs.active,
          status: 'queued',
          createdMinutesAgo: 5,
        });
        process.env.GRATIS_TENANCY = 'multi';
        resetTenancyModeForTests();
        const pick = (): Promise<string | undefined> =>
          client.$transaction(async (tx) => {
            const rows = await tx.$queryRaw<Array<{ id: string }>>(nextQueuedJobSql(queue));
            return rows[0]?.id;
          });
        expect(await pick()).toBe(ok);
        await c.query(`DELETE FROM ${queue} WHERE id = $1`, [ok]);
        expect(await pick()).toBeUndefined();
        await c.query(`UPDATE organization SET state = 'active' WHERE id = $1`, [orgs.read_only]);
        expect(await pick()).toBeDefined();
      } finally {
        c.release();
      }
    },
  );

  it('org_export: with many organizations a read-only or suspended org still has its export claimed, a deleting one does not', async () => {
    const orgs = {
      read_only: randomUUID(),
      suspended: randomUUID(),
      provisioning: randomUUID(),
      deleting: randomUUID(),
    };
    const c = await pool.connect();
    try {
      await c.query(`SET session_replication_role = replica`);
      await c.query(`DELETE FROM org_export`);
      for (const [state, id] of Object.entries(orgs)) {
        await c.query(`INSERT INTO organization (id, slug, name, state) VALUES ($1, $2, $2, $3)`, [
          id,
          `${state}-${id.slice(0, 8)}`,
          state,
        ]);
      }
      await insertJob(c, 'org_export', {
        org: orgs.deleting,
        status: 'queued',
        createdMinutesAgo: 50,
      });
      await insertJob(c, 'org_export', {
        org: orgs.provisioning,
        status: 'queued',
        createdMinutesAgo: 45,
      });
      const ro = await insertJob(c, 'org_export', {
        org: orgs.read_only,
        status: 'queued',
        createdMinutesAgo: 40,
      });
      const su = await insertJob(c, 'org_export', {
        org: orgs.suspended,
        status: 'queued',
        createdMinutesAgo: 30,
      });
      process.env.GRATIS_TENANCY = 'multi';
      resetTenancyModeForTests();
      const pick = (): Promise<string | undefined> =>
        client.$transaction(async (tx) => {
          const rows = await tx.$queryRaw<Array<{ id: string }>>(nextQueuedJobSql('org_export'));
          if (rows[0]) {
            await tx.$executeRaw`UPDATE org_export SET status = 'building', started_at = now() WHERE id = ${rows[0].id}::uuid`;
          }
          return rows[0]?.id;
        });
      expect(await pick()).toBe(ro);
      expect(await pick()).toBe(su);
      expect(await pick()).toBeUndefined();
    } finally {
      c.release();
    }
  });

  it.each(['org_export' as JobQueue])(
    '%s: with many organizations the claim looks up last starts in the (org_id, started_at) index',
    async (queue) => {
      process.env.GRATIS_TENANCY = 'multi';
      resetTenancyModeForTests();
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        // The test tables hold a handful of rows, where a sequential
        // scan is cheaper; turn it off to see which index the plan can use.
        await c.query('SET LOCAL enable_seqscan = off');
        const sql = nextQueuedJobSql(queue);
        const plan = await c.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql.text}`, sql.values);
        const text = plan.rows.map((r) => r['QUERY PLAN']).join('\n');
        expect(text).toContain(`${queue}_org_id_started_at_idx`);
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
    },
  );

  // ----- caps (RB-14) -----

  const CAPPED: JobQueue[] = [
    'import_job',
    'offline_package',
    'analysis_job',
    'script_run',
    'search_index_build',
  ];
  const RUNNING_VALUE: Record<string, string> = {
    import_job: 'running',
    offline_package: 'building',
    analysis_job: 'running',
    script_run: 'running',
    search_index_build: 'running',
  };
  const STATE_COL: Record<string, string> = {
    import_job: 'status',
    offline_package: 'status',
    analysis_job: 'state',
    script_run: 'state',
    search_index_build: 'status',
  };

  async function newOrg(c: PoolClient, cap: number | null | undefined, state = 'active') {
    const id = randomUUID();
    await c.query(`INSERT INTO organization (id, slug, name, state) VALUES ($1, $2, $2, $3)`, [
      id,
      `cap-${id.slice(0, 8)}`,
      state,
    ]);
    if (cap !== undefined) {
      await c.query(`INSERT INTO org_entitlement (org_id, max_concurrent_jobs) VALUES ($1, $2)`, [
        id,
        cap,
      ]);
    }
    return id;
  }

  /** Claim one job and mark it running, as the workers do. */
  const claim = (queue: JobQueue): Promise<string | undefined> =>
    client.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ id: string }>>(nextQueuedJobSql(queue));
      const id = rows[0]?.id;
      if (id) {
        await tx.$executeRawUnsafe(
          `UPDATE ${queue} SET ${STATE_COL[queue]} = '${RUNNING_VALUE[queue]}', started_at = now() WHERE id = $1::uuid`,
          id,
        );
      }
      return id;
    });

  // search_index_build allows one active build per org, so a cap of 1 or more
  // never binds there; the tests that need running plus queued rows skip it.
  const CAPPED_MANY = CAPPED.filter((q) => q !== 'search_index_build');

  it.each(CAPPED_MANY)('%s: an organization at its cap is skipped and resumes when a job ends', async (queue) => {
    const c = await pool.connect();
    try {
      await c.query(`SET session_replication_role = replica`);
      await c.query(`DELETE FROM ${queue}`);
      const a = await newOrg(c, 1);
      const b = await newOrg(c, undefined);
      const aRun = await insertJob(c, queue, { org: a, status: 'running', createdMinutesAgo: 10, startedMinutesAgo: 9 });
      const bJob = await insertJob(c, queue, { org: b, status: 'queued', createdMinutesAgo: 1 });
      const aQueued = await insertJob(c, queue, { org: a, status: 'queued', createdMinutesAgo: 8 });
      process.env.GRATIS_TENANCY = 'multi';
      resetTenancyModeForTests();
      // A is at its cap of 1, so B's younger job goes first.
      expect(await claim(queue)).toBe(bJob);
      // Only A's queued job is left, and A is still at cap.
      expect(await claim(queue)).toBeUndefined();
      await c.query(
        `UPDATE ${queue} SET ${STATE_COL[queue]} = '${queue === 'offline_package' ? 'ready' : 'succeeded'}' WHERE id = $1`,
        [aRun],
      );
      expect(await claim(queue)).toBe(aQueued);
    } finally {
      c.release();
    }
  });

  it.each(CAPPED_MANY)('%s: no entitlement or a null limit means no cap; zero holds the org', async (queue) => {
    const c = await pool.connect();
    try {
      await c.query(`SET session_replication_role = replica`);
      await c.query(`DELETE FROM ${queue}`);
      const none = await newOrg(c, undefined);
      const nul = await newOrg(c, null);
      const zero = await newOrg(c, 0);
      for (const org of [none, nul, zero]) {
        await insertJob(c, queue, { org, status: 'running', createdMinutesAgo: 20, startedMinutesAgo: 19 });
        await insertJob(c, queue, { org, status: 'queued', createdMinutesAgo: 10 });
      }
      process.env.GRATIS_TENANCY = 'multi';
      resetTenancyModeForTests();
      const first = await claim(queue);
      const second = await claim(queue);
      expect(first).toBeDefined();
      expect(second).toBeDefined();
      expect(await claim(queue)).toBeUndefined();
      const left = await c.query(
        `SELECT org_id FROM ${queue} WHERE ${STATE_COL[queue]} = 'queued'`,
      );
      expect(left.rows.map((r) => r.org_id)).toEqual([zero]);
    } finally {
      c.release();
    }
  });

  it('a heavy cap counts imports and offline package builds together', async () => {
    const c = await pool.connect();
    try {
      await c.query(`SET session_replication_role = replica`);
      await c.query(`DELETE FROM import_job`);
      await c.query(`DELETE FROM offline_package`);
      const a = await newOrg(c, 2);
      await insertJob(c, 'import_job', { org: a, status: 'running', createdMinutesAgo: 9, startedMinutesAgo: 9 });
      await insertJob(c, 'offline_package', { org: a, status: 'running', createdMinutesAgo: 9, startedMinutesAgo: 9 });
      await insertJob(c, 'import_job', { org: a, status: 'queued', createdMinutesAgo: 5 });
      await insertJob(c, 'offline_package', { org: a, status: 'queued', createdMinutesAgo: 5 });
      process.env.GRATIS_TENANCY = 'multi';
      resetTenancyModeForTests();
      expect(await claim('import_job')).toBeUndefined();
      expect(await claim('offline_package')).toBeUndefined();
    } finally {
      c.release();
    }
  });

  it('an analysis job counts against the same heavy cap as imports', async () => {
    const c = await pool.connect();
    try {
      await c.query(`SET session_replication_role = replica`);
      for (const t of ['import_job', 'offline_package', 'analysis_job']) {
        await c.query(`DELETE FROM ${t}`);
      }
      const a = await newOrg(c, 2);
      await insertJob(c, 'import_job', { org: a, status: 'running', createdMinutesAgo: 9, startedMinutesAgo: 9 });
      await insertJob(c, 'analysis_job', { org: a, status: 'running', createdMinutesAgo: 9, startedMinutesAgo: 9 });
      await insertJob(c, 'import_job', { org: a, status: 'queued', createdMinutesAgo: 5 });
      await insertJob(c, 'analysis_job', { org: a, status: 'queued', createdMinutesAgo: 5 });
      process.env.GRATIS_TENANCY = 'multi';
      resetTenancyModeForTests();
      expect(await claim('import_job')).toBeUndefined();
      expect(await claim('analysis_job')).toBeUndefined();
    } finally {
      c.release();
    }
  });

  it('the operator usage view counts analysis jobs, with a cancelling one as running', async () => {
    const c = await pool.connect();
    try {
      await c.query(`SET session_replication_role = replica`);
      await c.query(`DELETE FROM analysis_job`);
      const a = await newOrg(c, 2);
      await insertJob(c, 'analysis_job', { org: a, status: 'running', createdMinutesAgo: 9, startedMinutesAgo: 9 });
      await insertJob(c, 'analysis_job', { org: a, status: 'queued', createdMinutesAgo: 5 });
      await insertJob(c, 'analysis_job', { org: a, status: 'queued', createdMinutesAgo: 4 });
      await c.query(`UPDATE analysis_job SET state = 'cancel_requested' WHERE org_id = $1 AND state = 'running'`, [a]);
      const counts = await orgJobCounts(
        { $queryRaw: (async (q: { text: string; values: unknown[] }) => (await c.query(q.text, q.values)).rows) as never },
        a,
      );
      expect(counts.find((r) => r.queue === 'analysis_job')).toEqual({
        queue: 'analysis_job',
        queued: 2,
        running: 1,
      });
    } finally {
      c.release();
    }
  });

  it('50 organizations at their cap do not hide an org that can run', async () => {
    const c = await pool.connect();
    try {
      await c.query(`SET session_replication_role = replica`);
      await c.query(`DELETE FROM import_job`);
      for (let i = 0; i < 55; i++) {
        const org = await newOrg(c, 1);
        // A job started two days ago and still running: no start in the
        // last day, so such an org used to sort first every round.
        await insertJob(c, 'import_job', { org, status: 'running', createdMinutesAgo: 3000, startedMinutesAgo: 2900 });
        await insertJob(c, 'import_job', { org, status: 'queued', createdMinutesAgo: 2000 });
      }
      const free = await newOrg(c, undefined);
      const job = await insertJob(c, 'import_job', { org: free, status: 'queued', createdMinutesAgo: 1 });
      process.env.GRATIS_TENANCY = 'multi';
      resetTenancyModeForTests();
      expect(await claim('import_job')).toBe(job);
    } finally {
      c.release();
    }
  });

  it('one org with 50 queued jobs does not make another org wait past its second claim', async () => {
    const c = await pool.connect();
    try {
      await c.query(`SET session_replication_role = replica`);
      await c.query(`DELETE FROM import_job`);
      const a = await newOrg(c, 5);
      const b = await newOrg(c, 5);
      for (let i = 0; i < 50; i++) {
        await insertJob(c, 'import_job', { org: a, status: 'queued', createdMinutesAgo: 600 - i });
      }
      const bJob = await insertJob(c, 'import_job', { org: b, status: 'queued', createdMinutesAgo: 1 });
      process.env.GRATIS_TENANCY = 'multi';
      resetTenancyModeForTests();
      const order: Array<string | undefined> = [];
      order.push(await claim('import_job'));
      order.push(await claim('import_job'));
      expect(order.indexOf(bJob)).toBeLessThanOrEqual(1);
    } finally {
      c.release();
    }
  });

  it('two workers claiming at once never push an organization over its cap (200 rounds)', async () => {
    const c = await pool.connect();
    try {
      await c.query(`SET session_replication_role = replica`);
      await c.query(`DELETE FROM import_job`);
      const a = await newOrg(c, 1);
      process.env.GRATIS_TENANCY = 'multi';
      resetTenancyModeForTests();
      for (let i = 0; i < 200; i++) {
        await c.query(`DELETE FROM import_job WHERE org_id = $1`, [a]);
        for (let j = 0; j < 3; j++) {
          await insertJob(c, 'import_job', { org: a, status: 'queued', createdMinutesAgo: 10 - j });
        }
        await Promise.all([claim('import_job'), claim('import_job')]);
        const n = await c.query(
          `SELECT count(*)::int AS n FROM import_job WHERE org_id = $1 AND status = 'running'`,
          [a],
        );
        expect(n.rows[0].n).toBeLessThanOrEqual(1);
      }
    } finally {
      c.release();
    }
  });

  it('with 100k queued rows a claim stays fast', async () => {
    const c = await pool.connect();
    try {
      await c.query(`SET session_replication_role = replica`);
      await c.query(`DELETE FROM script_run`);
      const a = await newOrg(c, 3);
      const b = await newOrg(c, 3);
      for (const org of [a, b]) {
        await c.query(
          `INSERT INTO script_run (id, script_id, org_id, user_id, state, created_at)
           SELECT gen_random_uuid(), $1, $2, $1, 'queued', now() - make_interval(secs => g)
           FROM generate_series(1, 50000) g`,
          [randomUUID(), org],
        );
      }
      await c.query(`ANALYZE script_run`);
      process.env.GRATIS_TENANCY = 'multi';
      resetTenancyModeForTests();
      const t0 = Date.now();
      await claim('script_run');
      await claim('script_run');
      expect(Date.now() - t0).toBeLessThan(1500);
      await c.query(`DELETE FROM script_run`);
    } finally {
      c.release();
    }
  });
});
