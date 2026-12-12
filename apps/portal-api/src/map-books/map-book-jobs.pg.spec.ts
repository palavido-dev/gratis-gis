// SPDX-License-Identifier: AGPL-3.0-or-later
//
// PDF map book jobs against real PostgreSQL: the guarantees the design
// leans on and that a mock cannot show. One active book per
// organization (the partial unique index), a claim that two workers
// cannot both win, the sweep that ends a dead worker's book, the
// expiry and purge of finished rows, and row-level security as a login
// that cannot bypass it.

import { join } from 'node:path';

import { ConflictException } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';

import { resetTenancyModeForTests } from '../common/tenancy.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import { MapBookJobsService } from './map-book-jobs.service.js';
import { parseMapBookRequest, planMapBook } from './map-book-request.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the map book suite would silently skip.',
  );
}

jest.setTimeout(240_000);

const DB = 'gg_map_book_jobs';
const ROLE = 'gg_mb_app';
const ORG_A = '73000000-0000-4000-8000-00000000000a';
const ORG_B = '73000000-0000-4000-8000-00000000000b';
const USER_A = '73000000-0000-4000-8000-0000000000a1';
const USER_B = '73000000-0000-4000-8000-0000000000b1';
const MAP = '73000000-0000-4000-8000-0000000000c1';

const request = parseMapBookRequest({
  title: 'Sampling sites',
  mapId: MAP,
  scaleUnits: 400,
  source: {
    kind: 'area',
    polygons: [
      [
        [
          [-78.5, 38.04],
          [-78.44, 38.04],
          [-78.44, 38.01],
          [-78.5, 38.01],
          [-78.5, 38.04],
        ],
      ],
    ],
  },
});
const plan = planMapBook(request);

d('map book jobs in Postgres', () => {
  const url = (() => {
    if (!TEST_URL) return '';
    const u = new URL(TEST_URL);
    u.pathname = `/${DB}`;
    return u.toString();
  })();
  let pool: Pool;
  let client: PrismaClient;
  let svc: MapBookJobsService;

  const queue = (org: string, user: string) =>
    svc.enqueue({ orgId: org, userId: user, request, plan });
  const clear = () => pool.query(`DELETE FROM map_book_job`);

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    applyTestMigrations(url, join(__dirname, '../../prisma/migrations'));
    pool = new Pool({ connectionString: url, max: 4 });
    pool.on('error', () => undefined);
    await pool.query(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => undefined);
    await pool.query(`CREATE ROLE ${ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    await pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON map_book_job TO ${ROLE}`);
    for (const [org, slug, user] of [
      [ORG_A, 'mb-a', USER_A],
      [ORG_B, 'mb-b', USER_B],
    ] as const) {
      await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, $2, $2)`, [
        org,
        slug,
      ]);
      await pool.query(
        `INSERT INTO "user" (id, org_id, username, email, full_name, org_role) VALUES ($1, $2, $3, $3 || '@example.test', $3, 'contributor')`,
        [user, org, slug],
      );
    }
    client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 4 }) });
    svc = new MapBookJobsService(client as unknown as PrismaService);
  });

  afterAll(async () => {
    await client?.$disconnect();
    await pool?.end();
    if (TEST_URL) {
      const admin = new Pool({ connectionString: TEST_URL, max: 1 });
      await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
      await admin.end();
    }
  });

  beforeEach(clear);

  it('stores the plan and counts the steps', async () => {
    const job = await queue(ORG_A, USER_A);
    expect(job.pageCount).toBe(plan.pages.length);
    expect(job.total).toBe(plan.pages.length + 2);
    expect(Array.isArray(job.pages)).toBe(true);
    expect(svc.toWire(job).scaleLabel).toBe(plan.scaleLabel);
  });

  it('allows one active book per organization, and a double click makes a 409', async () => {
    await queue(ORG_A, USER_A);
    await expect(queue(ORG_A, USER_A)).rejects.toBeInstanceOf(ConflictException);
    const both = await Promise.allSettled([queue(ORG_B, USER_B), queue(ORG_B, USER_B)]);
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(both.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect((await svc.activeHolder(ORG_A))?.userId).toBe(USER_A);
  });

  it('lets a new book start once the last one has ended', async () => {
    const job = await queue(ORG_A, USER_A);
    expect((await svc.claimNext())?.id).toBe(job.id);
    expect(await svc.finish(job.id, 'failed', 'x')).toBe(true);
    await expect(queue(ORG_A, USER_A)).resolves.toBeDefined();
  });

  it('gives a queued book to one of the workers racing for it', async () => {
    await queue(ORG_A, USER_A);
    const got = await Promise.all([svc.claimNext(), svc.claimNext(), svc.claimNext()]);
    expect(got.filter((j) => j !== null)).toHaveLength(1);
    const row = await pool.query(`SELECT state FROM map_book_job`);
    expect(row.rows[0].state).toBe('running');
  });

  it('takes the oldest waiting book first', async () => {
    const a = await queue(ORG_A, USER_A);
    await new Promise((r) => setTimeout(r, 20));
    await queue(ORG_B, USER_B);
    expect((await svc.claimNext())?.id).toBe(a.id);
  });

  it('ends a running book whose worker stopped beating, and leaves a fresh one alone', async () => {
    const stale = await queue(ORG_A, USER_A);
    const fresh = await queue(ORG_B, USER_B);
    await svc.claimNext();
    await svc.claimNext();
    await pool.query(
      `UPDATE map_book_job SET heartbeat_at = now() - interval '10 minutes' WHERE id = $1`,
      [stale.id],
    );
    const ended = await svc.recoverStale();
    expect(ended.map((r) => r.id)).toEqual([stale.id]);
    const rows = await pool.query(`SELECT id, state, error FROM map_book_job`);
    const byId = Object.fromEntries(rows.rows.map((r) => [r.id, r]));
    expect(byId[stale.id].state).toBe('failed');
    expect(byId[stale.id].error).toMatch(/stopped partway/);
    expect(byId[fresh.id].state).toBe('running');
  });

  it('turns a cancel request into a cancelled book when the worker is gone', async () => {
    const job = await queue(ORG_A, USER_A);
    await svc.claimNext();
    const asked = await svc.requestCancel(ORG_A, USER_A, job.id);
    expect(asked?.state).toBe('cancel_requested');
    expect(await svc.shouldStop(job.id)).toBe(true);
    await pool.query(`UPDATE map_book_job SET heartbeat_at = now() - interval '10 minutes'`);
    await svc.recoverStale();
    const row = await pool.query(`SELECT state FROM map_book_job`);
    expect(row.rows[0].state).toBe('cancelled');
  });

  it('cancels a waiting book at once', async () => {
    const job = await queue(ORG_A, USER_A);
    expect((await svc.requestCancel(ORG_A, USER_A, job.id))?.state).toBe('cancelled');
  });

  it('keeps the progress a worker reports and lets only a running book become ready', async () => {
    const job = await queue(ORG_A, USER_A);
    await svc.claimNext();
    await svc.beat(job.id, 3, 9);
    await svc.addWarnings(job.id, { outside: 2 });
    const mid = await pool.query(`SELECT processed, total, warnings FROM map_book_job`);
    expect(mid.rows[0]).toMatchObject({ processed: 3, total: 9, warnings: expect.anything() });
    expect(mid.rows[0].warnings.outside).toBe(2);
    expect(await svc.markReady(job.id, `org-export/o/${ORG_A}/k`, 1234)).toBe(true);
    const done = await pool.query(`SELECT state, size_bytes, expires_at FROM map_book_job`);
    expect(done.rows[0].state).toBe('succeeded');
    expect(Number(done.rows[0].size_bytes)).toBe(1234);
    expect(done.rows[0].expires_at).not.toBeNull();
    // A second finish does nothing.
    expect(await svc.markReady(job.id, 'other', 1)).toBe(false);
  });

  it('expires a finished book, then deletes old rows', async () => {
    const job = await queue(ORG_A, USER_A);
    await svc.claimNext();
    await svc.markReady(job.id, `org-export/o/${ORG_A}/k`, 10, -1000);
    const due = await svc.dueForExpiry();
    expect(due.map((r) => r.id)).toEqual([job.id]);
    await svc.markExpired(job.id);
    const row = await pool.query(`SELECT state, storage_key FROM map_book_job`);
    expect(row.rows[0]).toMatchObject({ state: 'expired', storage_key: null });
    expect(await svc.purgeOld()).toBe(0);
    await pool.query(`UPDATE map_book_job SET finished_at = now() - interval '31 days'`);
    expect(await svc.purgeOld()).toBe(1);
  });

  it('finds uploads that no finished book owns', async () => {
    const job = await queue(ORG_A, USER_A);
    await svc.claimNext();
    await svc.setPendingKey(job.id, `org-export/o/${ORG_A}/up`);
    expect(await svc.orphanedPendingKeys()).toEqual([]);
    // Cancelled while uploading: markReady is refused and the key is an orphan.
    await svc.requestCancel(ORG_A, USER_A, job.id);
    await svc.finish(job.id, 'cancelled');
    expect(await svc.markReady(job.id, 'k', 1)).toBe(false);
    expect(await svc.orphanedPendingKeys()).toEqual([
      { id: job.id, orgId: ORG_A, key: `org-export/o/${ORG_A}/up` },
    ]);
    await svc.clearPendingKey(job.id);
    expect(await svc.orphanedPendingKeys()).toEqual([]);
  });

  it('leaves the book of a suspended organization queued when there are many', async () => {
    const prior = process.env.GRATIS_TENANCY;
    try {
      await pool.query(`UPDATE organization SET state = 'suspended' WHERE id = $1`, [ORG_A]);
      await queue(ORG_A, USER_A);
      const b = await queue(ORG_B, USER_B);
      process.env.GRATIS_TENANCY = 'multi';
      resetTenancyModeForTests();
      expect((await svc.claimNext())?.id).toBe(b.id);
      expect(await svc.claimNext()).toBeNull();
    } finally {
      if (prior === undefined) delete process.env.GRATIS_TENANCY;
      else process.env.GRATIS_TENANCY = prior;
      resetTenancyModeForTests();
      await pool.query(`UPDATE organization SET state = 'active' WHERE id = $1`, [ORG_A]);
    }
  });

  it("deletes only a finished book of the caller's own org", async () => {
    const job = await queue(ORG_A, USER_A);
    await svc.delete(ORG_A, job.id);
    expect((await pool.query(`SELECT 1 FROM map_book_job`)).rowCount).toBe(1);
    await svc.claimNext();
    await svc.finish(job.id, 'failed', 'x');
    await svc.delete(ORG_B, job.id);
    expect((await pool.query(`SELECT 1 FROM map_book_job`)).rowCount).toBe(1);
    await svc.delete(ORG_A, job.id);
    expect((await pool.query(`SELECT 1 FROM map_book_job`)).rowCount).toBe(0);
  });

  it("shows a person only their own org's books, and an admin the whole org", async () => {
    const a = await queue(ORG_A, USER_A);
    await queue(ORG_B, USER_B);
    expect((await svc.listForUser(ORG_A, USER_A)).map((r) => r.id)).toEqual([a.id]);
    expect(await svc.getForUser(ORG_B, USER_B, a.id)).toBeNull();
    expect(await svc.getForUser(ORG_A, USER_B, a.id)).toBeNull();
    expect((await svc.getForUser(ORG_A, USER_B, a.id, true))?.id).toBe(a.id);
    expect(await svc.requestCancel(ORG_B, USER_B, a.id)).toBeNull();
  });

  it("keeps one org's books invisible to a login of another (row-level security)", async () => {
    await queue(ORG_A, USER_A);
    await queue(ORG_B, USER_B);
    const c = new Client({ connectionString: url });
    await c.connect();
    try {
      await c.query(`SET ROLE ${ROLE}`);
      await c.query(
        "SELECT set_config('gratis.org_id', $1, false), set_config('gratis.ctx', 'org', false)",
        [ORG_B],
      );
      const seen = await c.query(`SELECT DISTINCT org_id FROM map_book_job`);
      expect(seen.rows.map((r) => r.org_id)).toEqual([ORG_B]);
      await expect(
        c.query(
          `INSERT INTO map_book_job (org_id, user_id, title, map_id) VALUES ($1, $2, 'x', $3)`,
          [ORG_A, USER_A, MAP],
        ),
      ).rejects.toThrow();
      const upd = await c.query(`UPDATE map_book_job SET state = 'cancelled' WHERE org_id = $1`, [
        ORG_A,
      ]);
      expect(upd.rowCount).toBe(0);
    } finally {
      await c.end();
    }
  });
});
