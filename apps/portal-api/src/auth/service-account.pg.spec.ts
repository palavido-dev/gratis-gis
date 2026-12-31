// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The database itself refuses to give a service account a sign-in, the admin role or the protected flag, so a
// code path that was missed (or an older version after a rollback) cannot turn one into a login.

import { join } from 'node:path';

import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';

import { applyTestMigrations } from '../testing/apply-test-migrations.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error('REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the service account suite would silently skip.');
}

jest.setTimeout(180_000);

const DB = 'gg_service_account';
const ORG = '61000000-0000-4000-8000-00000000000a';
const SVC = '61000000-0000-4000-8000-000000000001';

d('service account rows', () => {
  const url = (() => {
    if (!TEST_URL) return '';
    const u = new URL(TEST_URL);
    u.pathname = `/${DB}`;
    return u.toString();
  })();
  let prisma: PrismaClient;

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    applyTestMigrations(url, join(__dirname, '../../prisma/migrations'));
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 2 }) });
    await prisma.organization.create({ data: { id: ORG, slug: 'svc-org', name: 'Svc' } });
    await prisma.user.create({
      data: { id: SVC, orgId: ORG, username: 'svc.nightly.aaaaaa', email: 'service-1@local.gratisgis', fullName: 'Nightly', orgRole: 'viewer', kind: 'service' },
    });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    if (TEST_URL) {
      const admin = new Pool({ connectionString: TEST_URL, max: 1 });
      await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
      await admin.end();
    }
  });

  it('refuses a login being written to the row (a takeover)', async () => {
    await expect(prisma.user.update({ where: { id: SVC }, data: { subject: 'sub-takeover' } })).rejects.toThrow();
  });

  it('refuses the admin role, and the protected flag', async () => {
    await expect(prisma.user.update({ where: { id: SVC }, data: { orgRole: 'admin' } })).rejects.toThrow();
    await expect(prisma.user.update({ where: { id: SVC }, data: { isProtected: true } })).rejects.toThrow();
  });

  it('refuses a service account created with a login or as an admin', async () => {
    const base = { orgId: ORG, email: 'x@local.gratisgis', fullName: 'x', kind: 'service' };
    await expect(prisma.user.create({ data: { ...base, id: '61000000-0000-4000-8000-000000000002', username: 'svc.a', orgRole: 'admin' } })).rejects.toThrow();
    await expect(prisma.user.create({ data: { ...base, id: '61000000-0000-4000-8000-000000000003', username: 'svc.b', orgRole: 'viewer', subject: 'sub' } })).rejects.toThrow();
  });

  it('still lets a person have all of those, and lets the service account change in other ways', async () => {
    await prisma.user.create({
      data: { id: '61000000-0000-4000-8000-000000000004', orgId: ORG, username: 'ana', email: 'ana@example.org', fullName: 'Ana', orgRole: 'admin', subject: 'sub-ana', isProtected: true },
    });
    await expect(prisma.user.update({ where: { id: SVC }, data: { orgRole: 'contributor', disabledAt: new Date() } })).resolves.toBeDefined();
  });

  it('refuses a made-up kind', async () => {
    await expect(prisma.user.update({ where: { id: SVC }, data: { kind: 'robot' } })).rejects.toThrow();
  });
});
