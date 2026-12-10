// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Travel time batches against real PostgreSQL (#1359): the guarantees the
// design leans on and that a mock cannot show. One active batch per
// organization (the partial unique index), a claim that two workers
// cannot both win, the sweep that ends a dead worker's batch, the trim
// and purge of finished rows, and row-level security as a login that
// cannot bypass it. The service runs as superuser (RLS out of the way),
// so each query must still name its org.

import { join } from 'node:path';

import { ConflictException } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';

import type { PrismaService } from '../prisma/prisma.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import type { TravelTimeJobParams } from './travel-time-job.js';
import { TravelTimeJobsService } from './travel-time-jobs.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error('REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the travel time suite would silently skip.');
}

jest.setTimeout(240_000);

const DB = 'gg_travel_time_jobs';
const ROLE = 'gg_tt_app';
const ORG_A = '72000000-0000-4000-8000-00000000000a';
const ORG_B = '72000000-0000-4000-8000-00000000000b';
const USER_A = '72000000-0000-4000-8000-0000000000a1';
const USER_B = '72000000-0000-4000-8000-0000000000b1';

const params = (n = 3): TravelTimeJobParams => ({
  title: 'T',
  mode: 'auto',
  direction: 'from',
  minutes: [5, 10],
  layerId: 'layer-1',
  points: Array.from({ length: n }, (_, i) => ({ id: `p${i}`, label: `Place ${i}`, lon: -81.6, lat: 38.3 })),
});

d('travel time batches in Postgres', () => {
  const url = (() => {
    if (!TEST_URL) return '';
    const u = new URL(TEST_URL);
    u.pathname = `/${DB}`;
    return u.toString();
  })();
  let pool: Pool;
  let client: PrismaClient;
  let svc: TravelTimeJobsService;

  const newItem = async (org: string, owner: string): Promise<string> => {
    const r = await pool.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at) VALUES (gen_random_uuid(), $1, $2, 'data-layer', 'R', '{}', now()) RETURNING id`,
      [org, owner],
    );
    return r.rows[0].id as string;
  };
  const queue = async (org: string, user: string, n = 3) =>
    svc.enqueue({ orgId: org, userId: user, params: params(n), targetItemId: await newItem(org, user) });
  const clear = () => pool.query(`DELETE FROM travel_time_job`);

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    applyTestMigrations(url, join(__dirname, '../../prisma/migrations'));
    pool = new Pool({ connectionString: url, max: 4 });
    // An idle connection ended by the server is not a test failure.
    pool.on('error', () => undefined);
    await pool.query(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => undefined);
    await pool.query(`CREATE ROLE ${ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    await pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON travel_time_job TO ${ROLE}`);
    for (const [org, slug, user] of [
      [ORG_A, 'tt-a', USER_A],
      [ORG_B, 'tt-b', USER_B],
    ] as const) {
      await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, $2, $2)`, [org, slug]);
      await pool.query(
        `INSERT INTO "user" (id, org_id, username, email, full_name, org_role) VALUES ($1, $2, $3, $3 || '@example.test', $3, 'contributor')`,
        [user, org, slug],
      );
    }
    client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 4 }) });
    svc = new TravelTimeJobsService(client as unknown as PrismaService);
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

  it('allows one active batch per organization, and a double click makes a 409', async () => {
    await queue(ORG_A, USER_A);
    await expect(queue(ORG_A, USER_A)).rejects.toBeInstanceOf(ConflictException);
    const both = await Promise.allSettled([queue(ORG_B, USER_B), queue(ORG_B, USER_B)]);
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(both.filter((r) => r.status === 'rejected')).toHaveLength(1);
    // Another organization is not held up by it.
    expect(await svc.hasActive(ORG_A)).toBe(true);
  });

  it('lets a new batch start once the last one has ended', async () => {
    const job = await queue(ORG_A, USER_A);
    const claimed = await svc.claimNext();
    expect(claimed?.id).toBe(job.id);
    expect(await svc.finish(job.id, 'succeeded')).toBe(true);
    await expect(queue(ORG_A, USER_A)).resolves.toBeDefined();
  });

  it('gives a queued batch to one of two workers racing for it', async () => {
    await queue(ORG_A, USER_A);
    const got = await Promise.all([svc.claimNext(), svc.claimNext(), svc.claimNext()]);
    expect(got.filter((j) => j !== null)).toHaveLength(1);
    const row = await pool.query(`SELECT state FROM travel_time_job`);
    expect(row.rows[0].state).toBe('running');
  });

  it('takes the oldest waiting batch first', async () => {
    const a = await queue(ORG_A, USER_A);
    await new Promise((r) => setTimeout(r, 20));
    await queue(ORG_B, USER_B);
    expect((await svc.claimNext())?.id).toBe(a.id);
  });

  it('ends a running batch whose worker stopped beating, and leaves a fresh one alone', async () => {
    const stale = await queue(ORG_A, USER_A);
    const fresh = await queue(ORG_B, USER_B);
    await svc.claimNext();
    await svc.claimNext();
    await pool.query(`UPDATE travel_time_job SET heartbeat_at = now() - interval '10 minutes' WHERE id = $1`, [stale.id]);
    const ended = await svc.recoverStale();
    expect(ended.map((r) => r.id)).toEqual([stale.id]);
    const rows = await pool.query(`SELECT id, state, error FROM travel_time_job ORDER BY id`);
    const byId = Object.fromEntries(rows.rows.map((r) => [r.id, r]));
    expect(byId[stale.id].state).toBe('failed');
    expect(byId[stale.id].error).toMatch(/stopped partway/);
    expect(byId[fresh.id].state).toBe('running');
  });

  it('tells a worker to stop once its batch is no longer running', async () => {
    const job = await queue(ORG_A, USER_A);
    await svc.claimNext();
    expect(await svc.shouldStop(job.id)).toBe(false);
    await pool.query(`UPDATE travel_time_job SET heartbeat_at = now() - interval '10 minutes'`);
    await svc.recoverStale();
    expect(await svc.shouldStop(job.id)).toBe(true);
    // The worker that lost its batch cannot bring it back to life.
    await svc.beat(job.id, 3, 3, { outside: 0, failed: 0 });
    expect(await svc.finish(job.id, 'succeeded')).toBe(false);
    const row = await pool.query(`SELECT state, processed FROM travel_time_job`);
    expect(row.rows[0]).toMatchObject({ state: 'failed', processed: 0 });
  });

  it('cancels a waiting batch at once and trashes its empty layer', async () => {
    const job = await queue(ORG_A, USER_A);
    const wire = await svc.requestCancel(ORG_A, USER_A, job.id);
    expect(wire?.state).toBe('cancelled');
    const item = await pool.query(`SELECT deleted_at FROM item WHERE id = $1`, [job.targetItemId]);
    expect(item.rows[0].deleted_at).not.toBeNull();
    const row = await pool.query(`SELECT params FROM travel_time_job WHERE id = $1`, [job.id]);
    expect(row.rows[0].params.points).toEqual([]);
  });

  it('drops the places from a finished batch and deletes old ones', async () => {
    const job = await queue(ORG_A, USER_A, 5);
    await svc.claimNext();
    await svc.finish(job.id, 'succeeded', { processed: 5, drawn: 5 });
    const row = await pool.query(`SELECT params, total FROM travel_time_job WHERE id = $1`, [job.id]);
    expect(row.rows[0].params.points).toEqual([]);
    expect(row.rows[0].params.title).toBe('T');
    expect(row.rows[0].total).toBe(5);
    expect(await svc.purgeOld()).toBe(0);
    await pool.query(`UPDATE travel_time_job SET finished_at = now() - interval '31 days' WHERE id = $1`, [job.id]);
    expect(await svc.purgeOld()).toBe(1);
  });

  it('shows a person only their own org\'s batches, and an admin the whole org', async () => {
    const a = await queue(ORG_A, USER_A);
    await queue(ORG_B, USER_B);
    expect((await svc.listForUser(ORG_A, USER_A)).map((r) => r.id)).toEqual([a.id]);
    expect(await svc.getForUser(ORG_B, USER_B, a.id)).toBeNull();
    expect(await svc.getForUser(ORG_A, USER_B, a.id)).toBeNull();
    expect((await svc.getForUser(ORG_A, USER_B, a.id, true))?.id).toBe(a.id);
    expect(await svc.requestCancel(ORG_B, USER_B, a.id)).toBeNull();
  });

  it('keeps one org\'s batches invisible to a login of another (row-level security)', async () => {
    await queue(ORG_A, USER_A);
    await queue(ORG_B, USER_B);
    const c = new Client({ connectionString: url });
    await c.connect();
    try {
      await c.query(`SET ROLE ${ROLE}`);
      await c.query("SELECT set_config('gratis.org_id', $1, false), set_config('gratis.ctx', 'org', false)", [ORG_B]);
      const seen = await c.query(`SELECT DISTINCT org_id FROM travel_time_job`);
      expect(seen.rows.map((r) => r.org_id)).toEqual([ORG_B]);
      await expect(
        c.query(`INSERT INTO travel_time_job (org_id, user_id) VALUES ($1, $2)`, [ORG_A, USER_A]),
      ).rejects.toThrow();
      const upd = await c.query(`UPDATE travel_time_job SET state = 'cancelled' WHERE org_id = $1`, [ORG_A]);
      expect(upd.rowCount).toBe(0);
    } finally {
      await c.end();
    }
  });
});
