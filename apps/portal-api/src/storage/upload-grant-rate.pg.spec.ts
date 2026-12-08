// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The unused-upload-grant cap (#1236) against a real Postgres. The query
// runs on every presign, so its SQL is checked here, not only by shape:
// 100 unused grants refuse, grants whose upload was registered never
// count, and a grant older than an hour does not either.

import { join } from 'node:path';

import { HttpException } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';

import type { PrismaService } from '../prisma/prisma.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import { assertGrantRate, MAX_UNUSED_GRANTS_PER_HOUR } from './key-ownership.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

jest.setTimeout(180_000);

const MIGRATIONS = join(__dirname, '../../prisma/migrations');
const ORG = '7a000000-0000-4000-8000-00000000000a';
const DB = `gg_grant_rate_${process.pid}`;

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

d('unused upload grant cap against Postgres', () => {
  let pool: Pool;
  let client: PrismaClient;
  let prisma: PrismaService;
  let n = 0;

  /** `count` grants for `user`, `ageMs` old; `stored` also writes the storage_object row. */
  const grants = async (user: string, count: number, opts: { ageMs?: number; stored?: boolean } = {}) => {
    const at = new Date(Date.now() - (opts.ageMs ?? 0));
    for (let i = 0; i < count; i++) {
      const key = `feature-attachment/o/${ORG}/${String(++n).padStart(8, '0')}-0000-4000-8000-000000000000`;
      await pool.query(
        'INSERT INTO storage_upload_grant (key, user_id, created_at) VALUES ($1, $2, $3)',
        [key, user, at],
      );
      if (opts.stored) {
        await pool.query(
          `INSERT INTO storage_object (key, org_id, kind, bytes) VALUES ($1, $2, 'feature-attachment', 10)`,
          [key, ORG],
        );
      }
    }
  };
  const check = (user: string) => assertGrantRate(prisma, 'feature-attachment', user);

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    const url = databaseUrl(TEST_URL!, DB);
    applyTestMigrations(url, MIGRATIONS);
    pool = new Pool({ connectionString: url, max: 4 });
    await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, 'g', 'G')`, [ORG]);
    client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 4 }) });
    prisma = client as unknown as PrismaService;
  });

  afterAll(async () => {
    await client?.$disconnect();
    await pool?.end();
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.end();
  });

  it('refuses with 429 once 100 grants are unused', async () => {
    const u = '00000000-0000-4000-8000-000000000001';
    await grants(u, MAX_UNUSED_GRANTS_PER_HOUR - 1);
    await expect(check(u)).resolves.toBeUndefined();
    await grants(u, 1);
    const err = await check(u).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(429);
  });

  it('allows 150 grants whose uploads were all registered', async () => {
    const u = '00000000-0000-4000-8000-000000000002';
    await grants(u, 150, { stored: true });
    await expect(check(u)).resolves.toBeUndefined();
  });

  it('does not count a grant older than an hour', async () => {
    const u = '00000000-0000-4000-8000-000000000003';
    await grants(u, MAX_UNUSED_GRANTS_PER_HOUR + 20, { ageMs: 61 * 60 * 1000 });
    await expect(check(u)).resolves.toBeUndefined();
  });

  it("counts one person's grants only", async () => {
    const other = '00000000-0000-4000-8000-000000000004';
    await expect(check(other)).resolves.toBeUndefined();
  });
});
