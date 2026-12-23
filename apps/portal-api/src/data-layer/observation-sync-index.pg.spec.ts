// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The delta index: the migration declares it on the parent only, and the
// worker builds and attaches one per partition without a lock that blocks
// writes.

import { join } from 'node:path';

import { Client, Pool } from 'pg';

import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import { ADVISORY_LOCK_KEY, buildSyncVersionIndexes } from './observation-sync-index.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error('REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the delta index suite would silently skip.');
}

jest.setTimeout(180_000);

const DB = 'gg_sync_index';

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

d('observation delta index', () => {
  const url = TEST_URL ? databaseUrl(TEST_URL, DB) : '';
  let pool: Pool;

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    applyTestMigrations(url, join(__dirname, '../../prisma/migrations'));
    pool = new Pool({ connectionString: url, max: 2 });
  });

  afterAll(async () => {
    await pool?.end();
    if (TEST_URL) {
      const admin = new Pool({ connectionString: TEST_URL, max: 1 });
      await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
      await admin.end();
    }
  });

  /** One dedicated connection, as the worker uses; `options` sets its starting timeouts. */
  async function run(options?: string): Promise<{ attached: number | null; timeout: string }> {
    const c = new Client({ connectionString: url, ...(options ? { options } : {}) });
    await c.connect();
    try {
      const attached = await buildSyncVersionIndexes(c);
      const timeout = (await c.query('SHOW statement_timeout')).rows[0].statement_timeout as string;
      return { attached, timeout };
    } finally {
      await c.end();
    }
  }

  const parentValid = async () =>
    (await pool.query(
      `SELECT indisvalid FROM pg_index WHERE indexrelid = 'public.observation_scope_syncversion_idx'::regclass`,
    )).rows[0]?.indisvalid as boolean | undefined;

  it('the migration leaves the parent index declared but not valid', async () => {
    expect(await parentValid()).toBe(false);
  });

  it('builds and attaches every partition, then does nothing on a second run', async () => {
    const parts = (await pool.query(
      `SELECT count(*)::int AS n FROM pg_inherits WHERE inhparent = 'public.observation'::regclass`,
    )).rows[0].n as number;
    expect(parts).toBeGreaterThan(0);
    expect((await run()).attached).toBe(parts);
    expect(await parentValid()).toBe(true);
    expect((await run()).attached).toBe(0);
  });

  it('attaches again a partition whose index was detached', async () => {
    const part = (await pool.query(
      `SELECT c.relname AS name FROM pg_inherits h JOIN pg_class c ON c.oid = h.inhrelid
        WHERE h.inhparent = 'public.observation'::regclass ORDER BY c.relname LIMIT 1`,
    )).rows[0].name as string;
    const idx = `${part.slice(0, 40)}_scope_syncversion_idx`;
    await pool.query(`ALTER INDEX public.observation_scope_syncversion_idx DETACH PARTITION public."${idx}"`);
    expect(await parentValid()).toBe(false);
    expect((await run()).attached).toBe(1);
    expect(await parentValid()).toBe(true);
  });

  it('turns the statement timeout off on its connection (the app roles carry 30 s)', async () => {
    const r = await run('-c statement_timeout=30000');
    expect(r.timeout).toBe('0');
  });

  it('skips the pass when another worker holds the lock', async () => {
    const other = new Client({ connectionString: url });
    await other.connect();
    try {
      await other.query(`SELECT pg_advisory_lock(${ADVISORY_LOCK_KEY})`);
      expect((await run()).attached).toBeNull();
    } finally {
      await other.end();
    }
    expect((await run()).attached).toBe(0);
  });

  it('the delta query can use it', async () => {
    const plan = (await pool.query(
      `SET enable_seqscan = off;
       EXPLAIN SELECT o.id FROM observation o
        WHERE o.scope = 'x'
          AND COALESCE((o.source->'details'->>'syncVersion')::bigint, 0) > 5
        ORDER BY COALESCE((o.source->'details'->>'syncVersion')::bigint, 0), o.tx_time, o.id LIMIT 10`,
    )) as unknown as Array<{ rows: Array<Record<string, string>> }> | { rows: Array<Record<string, string>> };
    const last = Array.isArray(plan) ? plan[plan.length - 1]! : plan;
    expect(last.rows.map((r) => r['QUERY PLAN']).join('\n')).toContain('observation_scope_syncversion_idx');
  });
});
