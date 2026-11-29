// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The catalog check of the database lock (lock-checks.ts) must fail on
// the mistakes it exists for. Each case plants one in a migrated
// scratch database and expects a finding that names it.

import { join } from 'node:path';

import { Pool } from 'pg';

import { applyTestMigrations } from '../apply-test-migrations.js';
import { catalogProblems } from './lock-checks.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the lock catalog suite would silently skip.',
  );
}

jest.setTimeout(300_000);

const DB = 'gg_lock_catalog';

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

d('lock catalog check', () => {
  let owner: Pool;

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    applyTestMigrations(databaseUrl(TEST_URL!, DB), join(__dirname, '../../../prisma/migrations'));
    owner = new Pool({ connectionString: databaseUrl(TEST_URL!, DB), max: 2 });
  });

  afterAll(async () => {
    await owner?.end();
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.end();
  });

  it('the migrated schema has no finding', async () => {
    expect(await catalogProblems(owner)).toEqual([]);
  });

  it('a new table with an org id and no policy is flagged', async () => {
    await owner.query('CREATE TABLE planted_one (id uuid PRIMARY KEY, org_id uuid NOT NULL)');
    try {
      const problems = await catalogProblems(owner);
      expect(problems.some((p) => p.startsWith('planted_one: has an org id and no row-level security'))).toBe(true);
    } finally {
      await owner.query('DROP TABLE planted_one');
    }
  });

  it('a new table with no org id that is not listed is flagged', async () => {
    await owner.query('CREATE TABLE planted_two (id uuid PRIMARY KEY)');
    try {
      const problems = await catalogProblems(owner);
      expect(problems.some((p) => p.startsWith('planted_two: not locked and not in NOT_LOCKED'))).toBe(true);
    } finally {
      await owner.query('DROP TABLE planted_two');
    }
  });

  it('switching the lock off on a table is flagged', async () => {
    await owner.query('ALTER TABLE org_entitlement DISABLE ROW LEVEL SECURITY');
    try {
      const problems = await catalogProblems(owner);
      expect(problems.some((p) => p.startsWith('org_entitlement: has an org id and no row-level security'))).toBe(true);
    } finally {
      await owner.query('ALTER TABLE org_entitlement ENABLE ROW LEVEL SECURITY');
    }
  });

  it('a policy with no WITH CHECK, or not tied to the org, is flagged', async () => {
    await owner.query('CREATE POLICY planted_open ON org_export FOR INSERT WITH CHECK (true)');
    await owner.query('CREATE POLICY planted_nocheck ON org_export FOR UPDATE USING (org_id = (SELECT gg_org_id()))');
    try {
      const problems = await catalogProblems(owner);
      expect(problems.some((p) => p.startsWith('org_export.planted_open: policy does not compare'))).toBe(true);
      expect(problems.some((p) => p.startsWith('org_export.planted_nocheck: UPDATE policy has no WITH CHECK'))).toBe(true);
    } finally {
      await owner.query('DROP POLICY planted_open ON org_export');
      await owner.query('DROP POLICY planted_nocheck ON org_export');
    }
  });

  it('FORCE row level security is flagged: the owner must skip the lock', async () => {
    await owner.query('ALTER TABLE org_export FORCE ROW LEVEL SECURITY');
    try {
      const problems = await catalogProblems(owner);
      expect(problems.some((p) => p.startsWith('org_export: FORCE ROW LEVEL SECURITY is on'))).toBe(true);
    } finally {
      await owner.query('ALTER TABLE org_export NO FORCE ROW LEVEL SECURITY');
    }
  });

  it('a view or an owner-rights function is flagged, a partition of another table too', async () => {
    await owner.query('CREATE VIEW planted_view AS SELECT * FROM org_export');
    await owner.query(
      'CREATE FUNCTION planted_fn() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT count(*)::int FROM org_export $$',
    );
    await owner.query('CREATE TABLE planted_parent (id int, d date) PARTITION BY RANGE (d)');
    await owner.query("CREATE TABLE planted_child PARTITION OF planted_parent FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')");
    try {
      const problems = await catalogProblems(owner);
      expect(problems.some((p) => p.startsWith('view planted_view'))).toBe(true);
      expect(problems.some((p) => p.startsWith('function planted_fn'))).toBe(true);
      expect(problems.some((p) => p.startsWith('planted_child is a partition or child of planted_parent'))).toBe(true);
    } finally {
      await owner.query('DROP VIEW planted_view');
      await owner.query('DROP FUNCTION planted_fn()');
      await owner.query('DROP TABLE planted_parent CASCADE');
    }
  });

  it('a public branch with no stamp gate is flagged', async () => {
    await owner.query(
      "ALTER POLICY item_read ON item USING (org_id = (SELECT gg_org_id()) OR (access = 'public' AND deleted_at IS NULL))",
    );
    try {
      const problems = await catalogProblems(owner);
      expect(problems.some((p) => p.startsWith('item.item_read: a public branch without the gg_ctx() gate'))).toBe(true);
    } finally {
      await owner.query(
        "ALTER POLICY item_read ON item USING (org_id = (SELECT gg_org_id()) OR (access = 'public' AND deleted_at IS NULL AND (SELECT gg_ctx()) <> 'none'))",
      );
    }
  });

  it('switching the lock off on the organization table is flagged', async () => {
    await owner.query('ALTER TABLE organization DISABLE ROW LEVEL SECURITY');
    try {
      const problems = await catalogProblems(owner);
      expect(problems.some((p) => p.startsWith('organization: must be locked by its own id'))).toBe(true);
    } finally {
      await owner.query('ALTER TABLE organization ENABLE ROW LEVEL SECURITY');
    }
  });

  it('an owner-rights function that is not listed is flagged', async () => {
    await owner.query(
      'CREATE FUNCTION planted_definer() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT count(*)::int FROM "user" $$',
    );
    try {
      const problems = await catalogProblems(owner);
      expect(problems.some((p) => p.startsWith('function planted_definer'))).toBe(true);
    } finally {
      await owner.query('DROP FUNCTION planted_definer()');
    }
  });

  it('a table listed as not locked that is gone is flagged', async () => {
    await owner.query('ALTER TABLE user_capability_override RENAME TO renamed_away');
    try {
      const problems = await catalogProblems(owner);
      expect(problems.some((p) => p.startsWith('user_capability_override: listed here but the table does not exist'))).toBe(true);
      expect(problems.some((p) => p.startsWith('renamed_away: not locked and not in NOT_LOCKED'))).toBe(true);
    } finally {
      await owner.query('ALTER TABLE renamed_away RENAME TO user_capability_override');
    }
  });
});
