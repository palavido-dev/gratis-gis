// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The last-admin guard on real Postgres, with the database lock on (the
 * app login is restricted by row-level security, system work runs on the
 * system login), as a hosted install runs it. Two things only a real
 * database shows:
 *  - the organization-wide lock really serializes two sign-ins, so of the
 *    last two admins one is lowered and one is kept;
 *  - the interactive transaction runs with the tenant context applied,
 *    so its count sees the other admins (without it the count is 0 and
 *    every admin would be "kept", which fails open).
 * Skipped unless TEST_DATABASE_URL is set.
 */
import { Pool } from 'pg';

import { resetTenancyModeForTests } from '../common/tenancy.js';
import { runAsSystem } from '../common/tenant-context.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  createLockLogins,
  createMigratedDatabase,
  dropDatabase,
  dropLockLogins,
  type LockLogins,
} from '../testing/isolation/harness.js';
import { lowerAdminUnlessLast, withAdminFloor } from './last-admin.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

jest.setTimeout(180_000);

const DB = 'gg_last_admin';
const ORG = '30000000-0000-4000-8000-00000000000a';
const OTHER_ORG = '30000000-0000-4000-8000-00000000000b';
const ids = (n: number) => `30000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;

d('last-admin guard on Postgres with the lock on', () => {
  let owner: Pool;
  let logins: LockLogins;
  let prisma: PrismaService;
  const saved: Record<string, string | undefined> = {};

  const roleOf = async (id: string) =>
    (await owner.query<{ org_role: string }>('SELECT org_role FROM "user" WHERE id = $1', [id])).rows[0]!.org_role;
  const lower = (userId: string, orgId = ORG) =>
    runAsSystem('auth-sync', () =>
      lowerAdminUnlessLast(prisma, { orgId, userId, newRole: 'viewer', emergencyUserId: null, emergencyUsername: undefined }),
    );
  const reset = async (rows: Array<[string, string, string]>) => {
    await owner.query('DELETE FROM "user"');
    for (const [id, org, role] of rows) {
      await owner.query(
        `INSERT INTO "user" (id, org_id, username, email, full_name, org_role) VALUES ($1::uuid, $2::uuid, $4::text, $4::text || '@x.test', $4::text, $3)`,
        [id, org, role, id],
      );
    }
  };

  beforeAll(async () => {
    const url = await createMigratedDatabase(TEST_URL!, DB);
    logins = createLockLogins(TEST_URL!, DB);
    owner = new Pool({ connectionString: url, max: 2 });
    await owner.query(`INSERT INTO organization (id, slug, name) VALUES ($1, 'la-a', 'A'), ($2, 'la-b', 'B')`, [ORG, OTHER_ORG]);
    for (const k of ['GRATIS_TENANCY', 'DATABASE_URL', 'SYSTEM_DATABASE_URL']) saved[k] = process.env[k];
    process.env.GRATIS_TENANCY = 'multi';
    process.env.DATABASE_URL = logins.appUrl;
    process.env.SYSTEM_DATABASE_URL = logins.systemUrl;
    resetTenancyModeForTests();
    prisma = new PrismaService();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await owner?.end();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetTenancyModeForTests();
    await dropDatabase(TEST_URL!, DB);
    if (logins) await dropLockLogins(TEST_URL!, logins);
  });

  it('two sign-ins at once leave one admin', async () => {
    await reset([[ids(1), ORG, 'admin'], [ids(2), ORG, 'admin']]);
    const out = await Promise.all([lower(ids(1)), lower(ids(2))]);
    expect([...out].sort()).toEqual(['kept', 'lowered']);
    const roles = [await roleOf(ids(1)), await roleOf(ids(2))];
    expect(roles.filter((r) => r === 'admin')).toHaveLength(1);
  });

  it('the transaction sees the other admins with row-level security on', async () => {
    await reset([[ids(1), ORG, 'admin'], [ids(2), ORG, 'admin']]);
    await expect(lower(ids(1))).resolves.toBe('lowered');
    expect(await roleOf(ids(1))).toBe('viewer');
  });

  it("an admin of another organization is not counted", async () => {
    await reset([[ids(1), ORG, 'admin'], [ids(3), OTHER_ORG, 'admin']]);
    await expect(lower(ids(1))).resolves.toBe('kept');
    expect(await roleOf(ids(1))).toBe('admin');
  });

  it('Admin > Users removals at once also leave one admin', async () => {
    await reset([[ids(1), ORG, 'admin'], [ids(2), ORG, 'admin']]);
    const demote = (id: string) =>
      runAsSystem('auth-sync', () =>
        withAdminFloor(prisma, { orgId: ORG, guard: true, target: { id } }, (tx) =>
          tx.user.update({ where: { id }, data: { orgRole: 'viewer' } }),
        ),
      );
    const out = await Promise.allSettled([demote(ids(1)), demote(ids(2))]);
    expect(out.map((o) => o.status).sort()).toEqual(['fulfilled', 'rejected']);
    const roles = [await roleOf(ids(1)), await roleOf(ids(2))];
    expect(roles.filter((r) => r === 'admin')).toHaveLength(1);
  });
});
