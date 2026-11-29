// SPDX-License-Identifier: AGPL-3.0-or-later
//
// claim_next_job under the real row-level security and the two real
// kinds of login: the system login (BYPASSRLS, what the workers claim
// with) and an app login stamped for one org. The system login must see
// every org's queue and entitlements; the stamped app login must see its
// own org's rows only, so the function can't be used to look at or claim
// another org's jobs. Roles are throwaway, in a database of its own.

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { Pool } from 'pg';

import { applyTestMigrations } from '../apply-test-migrations.js';
import {
  POOL_TEST_ROLES,
  applyPoolTestPolicies,
  createPoolTestRoles,
  dropPoolTestRoles,
} from './pool-test-policies.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the job claim roles suite would silently skip.',
  );
}

jest.setTimeout(180_000);

const DB = 'gg_job_claim_roles';
const ROLES = POOL_TEST_ROLES.tests;

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

d('claim_next_job under row-level security', () => {
  const ownerUrl = TEST_URL ? databaseUrl(TEST_URL, DB) : '';
  let owner: Pool;
  let app: Pool;
  let system: Pool;
  const orgA = randomUUID();
  const orgB = randomUUID();
  const orgC = randomUUID();
  const jobA = randomUUID();
  const jobB = randomUUID();
  const quiet = <T extends Pool>(p: T): T => {
    p.on('error', () => undefined);
    return p;
  };

  async function insertJob(id: string, org: string, startedMinutesAgo?: number, status = 'queued') {
    const someone = randomUUID();
    await owner.query(
      `INSERT INTO import_job (id, item_id, layer_id, staging_id, source_file_name, source_layer_name,
         mode, created_by, org_id, status, started_at)
       VALUES ($1, $2, 'l', 's', 'f', 'n', 'append', $2, $3, $4::"ImportJobStatus",
         CASE WHEN $5::int IS NULL THEN NULL ELSE now() - make_interval(mins => $5::int) END)`,
      [id, someone, org, status, startedMinutesAgo ?? null],
    );
  }

  /** Claim as a login; an app login is stamped for `stampOrg`. */
  async function claim(pool: Pool, stampOrg: string | null): Promise<string | null> {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      if (stampOrg) await c.query(`SELECT set_config('gratis.org_id', $1, true)`, [stampOrg]);
      const r = await c.query(`SELECT claim_next_job('import_job') AS id`);
      await c.query('ROLLBACK');
      return r.rows[0].id;
    } finally {
      c.release();
    }
  }

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DB}`);
    const logins = await createPoolTestRoles(admin, TEST_URL!, DB, ROLES);
    await admin.end();
    applyTestMigrations(ownerUrl, join(__dirname, '../../../prisma/migrations'));
    owner = quiet(new Pool({ connectionString: ownerUrl, max: 2 }));
    await applyPoolTestPolicies(owner, ROLES);
    app = quiet(new Pool({ connectionString: logins.appUrl, max: 2 }));
    system = quiet(new Pool({ connectionString: logins.systemUrl, max: 2 }));
    for (const [id, slug] of [
      [orgA, 'a'],
      [orgB, 'b'],
      [orgC, 'c'],
    ]) {
      await owner.query(`INSERT INTO organization (id, slug, name) VALUES ($1, $2, $2)`, [
        id,
        `jc-${slug}`,
      ]);
    }
    // A started a job a minute ago, so B is next in turn.
    await insertJob(randomUUID(), orgA, 1, 'succeeded');
    await insertJob(jobA, orgA);
    await insertJob(jobB, orgB);
  });

  afterAll(async () => {
    await Promise.all([app?.end(), system?.end(), owner?.end()]);
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await dropPoolTestRoles(admin, ROLES);
    await admin.end();
  });

  it('the system login sees every org and takes turns', async () => {
    expect(await claim(system, null)).toBe(jobB);
  });

  it('the system login sees every org entitlement: an org at its cap is skipped', async () => {
    await owner.query(`INSERT INTO org_entitlement (org_id, max_concurrent_jobs) VALUES ($1, 1)`, [orgB]);
    await insertJob(randomUUID(), orgB, 5, 'running');
    expect(await claim(system, null)).toBe(jobA);
    await owner.query(`DELETE FROM org_entitlement WHERE org_id = $1`, [orgB]);
    await owner.query(`DELETE FROM import_job WHERE org_id = $1 AND status = 'running'`, [orgB]);
  });

  it('an app login stamped for org A claims only org A', async () => {
    expect(await claim(app, orgA)).toBe(jobA);
  });

  it('an app login stamped for org B claims only org B', async () => {
    expect(await claim(app, orgB)).toBe(jobB);
  });

  it('an app login stamped for an org with no queued jobs gets nothing, though others have some', async () => {
    expect(await claim(app, orgC)).toBeNull();
  });

  it('an app login with no stamp gets nothing', async () => {
    expect(await claim(app, null)).toBeNull();
  });
});
