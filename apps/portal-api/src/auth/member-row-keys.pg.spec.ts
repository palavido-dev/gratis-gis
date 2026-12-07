// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A person can have one member row in each organization. The unique
// keys on the user table: username per organization, and the login's
// subject per organization. Also that the migration leaves existing
// rows alone (subject starts empty).

import { join } from 'node:path';

import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';

import { applyTestMigrations } from '../testing/apply-test-migrations.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error('REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the member row keys suite would silently skip.');
}

jest.setTimeout(180_000);

const DB = 'gg_member_row_keys';
const ORG_A = '60000000-0000-4000-8000-00000000000a';
const ORG_B = '60000000-0000-4000-8000-00000000000b';

d('member row keys', () => {
  const url = (() => {
    if (!TEST_URL) return '';
    const u = new URL(TEST_URL);
    u.pathname = `/${DB}`;
    return u.toString();
  })();
  let prisma: PrismaClient;
  let n = 0;
  const row = (orgId: string, username: string, subject: string | null = null) => ({
    id: `60000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
    orgId,
    username,
    subject,
    email: `${username}@example.org`,
    fullName: username,
    orgRole: 'viewer' as const,
  });

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    applyTestMigrations(url, join(__dirname, '../../prisma/migrations'));
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 2 }) });
    await prisma.organization.create({ data: { id: ORG_A, slug: 'mrk-a', name: 'A' } });
    await prisma.organization.create({ data: { id: ORG_B, slug: 'mrk-b', name: 'B' } });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    if (TEST_URL) {
      const admin = new Pool({ connectionString: TEST_URL, max: 1 });
      await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
      await admin.end();
    }
  });

  it('allows the same username and subject in two organizations', async () => {
    await prisma.user.create({ data: row(ORG_A, 'pat', 'sub-pat') });
    await prisma.user.create({ data: row(ORG_B, 'pat', 'sub-pat') });
    expect(await prisma.user.count({ where: { username: 'pat' } })).toBe(2);
  });

  it('refuses a second row with the same username in one organization', async () => {
    await prisma.user.create({ data: row(ORG_A, 'dup') });
    await expect(prisma.user.create({ data: row(ORG_A, 'dup') })).rejects.toThrow();
  });

  it('refuses a second row for the same login in one organization', async () => {
    await prisma.user.create({ data: row(ORG_A, 'one', 'sub-same') });
    await expect(prisma.user.create({ data: row(ORG_A, 'two', 'sub-same') })).rejects.toThrow();
  });

  it('lets any number of rows have no subject yet', async () => {
    await prisma.user.create({ data: row(ORG_A, 'nosub1') });
    await prisma.user.create({ data: row(ORG_A, 'nosub2') });
    expect(await prisma.user.count({ where: { orgId: ORG_A, subject: null } })).toBeGreaterThanOrEqual(2);
  });
});
