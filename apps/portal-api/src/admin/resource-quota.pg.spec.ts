// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Storage reservations from two real Postgres sessions. The staging
 * disk is shared by every org, so `reserve` takes one install-wide
 * advisory lock before it adds up the live holds. Without that lock two
 * imports read the same held total and both pass with room for one.
 * ops.spec.ts checks the lock statement with a mock; this suite proves
 * the lock serializes two separate connections on migrated Postgres.
 * Skipped unless TEST_DATABASE_URL is set.
 */
import { join } from 'node:path';

import { ConflictException } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';

import type { PrismaService } from '../prisma/prisma.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import { ResourceQuotaService } from './resource-quota.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the storage reservation suite would silently skip.',
  );
}

jest.setTimeout(180_000);

const DB = 'gg_quota_race';
const ORG_A = '20000000-0000-4000-8000-00000000000a';
const ORG_B = '20000000-0000-4000-8000-00000000000b';
const FREE = 150n;

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

/** A service on its own connection pool, so each one is a separate session. */
function sessionService(url: string): { client: PrismaClient; service: ResourceQuotaService } {
  const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 1 }) });
  const service = new ResourceQuotaService(client as unknown as PrismaService);
  // The staging disk is the one thing not under test: pin it so the
  // outcome depends only on the held total read inside the lock.
  jest
    .spyOn(service as unknown as { freeBytes(): Promise<bigint | null> }, 'freeBytes')
    .mockResolvedValue(FREE);
  return { client, service };
}

d('storage reservations across two Postgres sessions', () => {
  const url = databaseUrl(TEST_URL ?? 'postgresql://localhost/none', DB);
  let pool: Pool;
  let a: ReturnType<typeof sessionService>;
  let b: ReturnType<typeof sessionService>;

  const held = async () => {
    const { rows } = await pool.query<{ n: string; bytes: string }>(
      'SELECT count(*)::text AS n, COALESCE(sum(bytes), 0)::text AS bytes FROM storage_reservation',
    );
    return { rows: Number(rows[0]!.n), bytes: BigInt(rows[0]!.bytes) };
  };

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    applyTestMigrations(url, join(__dirname, '../../prisma/migrations'));
    pool = new Pool({ connectionString: url, max: 3 });
    await pool.query(
      `INSERT INTO organization (id, slug, name) VALUES
         ($1, 'quota-a', 'Quota A'), ($2, 'quota-b', 'Quota B')`,
      [ORG_A, ORG_B],
    );
    a = sessionService(url);
    b = sessionService(url);
  });

  afterAll(async () => {
    await a?.client.$disconnect();
    await b?.client.$disconnect();
    await pool?.end();
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`).catch(() => undefined);
    await admin.end();
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM storage_reservation');
  });

  it('waits for a session that holds the reservation lock', async () => {
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(
        `SELECT pg_advisory_xact_lock(hashtextextended('storage_reservation', 0))`,
      );
      let settled = false;
      const pending = a.service.reserve(ORG_A, 10n, 'held-open').finally(() => {
        settled = true;
      });
      await new Promise((r) => setTimeout(r, 500));
      expect(settled).toBe(false);
      expect((await held()).rows).toBe(0);
      await holder.query('COMMIT');
      await expect(pending).resolves.toEqual({ id: expect.any(String) });
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
    expect((await held()).rows).toBe(1);
  });

  it('lets only one of two concurrent holds through when the disk fits one', async () => {
    // 100 + 100 is over the 150 free bytes; 100 alone fits. Two orgs,
    // because the disk is install-wide. Repeat so a lucky schedule
    // cannot pass the test without the lock.
    for (let round = 0; round < 10; round += 1) {
      await pool.query('DELETE FROM storage_reservation');
      const results = await Promise.allSettled([
        a.service.reserve(ORG_A, 100n, `race-a-${round}`),
        b.service.reserve(ORG_B, 100n, `race-b-${round}`),
      ]);
      const ok = results.filter((r) => r.status === 'fulfilled');
      const refused = results.filter(
        (r): r is PromiseRejectedResult =>
          r.status === 'rejected' && r.reason instanceof ConflictException,
      );
      expect({ round, ok: ok.length, refused: refused.length }).toEqual({ round, ok: 1, refused: 1 });
      expect(await held()).toEqual({ rows: 1, bytes: 100n });
    }
  });

  it('keeps one row when two sessions reserve the same purpose', async () => {
    const results = await Promise.allSettled([
      a.service.reserve(ORG_A, 40n, 'same-upload'),
      b.service.reserve(ORG_A, 40n, 'same-upload'),
    ]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await held()).toEqual({ rows: 1, bytes: 40n });
  });

  it('drops a hold left by a crashed upload before it counts the disk', async () => {
    await pool.query(
      `INSERT INTO storage_reservation (id, org_id, bytes, purpose, created_at)
       VALUES (gen_random_uuid(), $1, 140, 'crashed-upload', now() - interval '71 minutes')`,
      [ORG_B],
    );
    await expect(a.service.reserve(ORG_A, 100n, 'after-crash')).resolves.toEqual({
      id: expect.any(String),
    });
    const { rows } = await pool.query<{ purpose: string }>(
      'SELECT purpose FROM storage_reservation ORDER BY purpose',
    );
    expect(rows.map((r) => r.purpose)).toEqual(['after-crash']);
  });
});
