// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The create door's counting against real PostgreSQL: the guards, the
// repeat-request key, and the row-level security of the event table as a
// login that cannot bypass it. The service runs with RLS out of the way
// (superuser), so every query must still name its org.

import { join } from 'node:path';

import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';

import type { AuthUser } from '../auth/auth-sync.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import { AssistantCreateService, callerOf } from './assistant-create.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error('REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the create door suite would silently skip.');
}

jest.setTimeout(240_000);

const DB = 'gg_assistant_create';
const ROLE = 'gg_ac_app';
const ORG_A = '71000000-0000-4000-8000-00000000000a';
const ORG_B = '71000000-0000-4000-8000-00000000000b';
const USER_A = '71000000-0000-4000-8000-0000000000a1';
const USER_B = '71000000-0000-4000-8000-0000000000b1';
const GRANT_A = '71000000-0000-4000-8000-0000000000a9';
const GRANT_B = '71000000-0000-4000-8000-0000000000b9';

const asUser = (id: string, orgId: string, grantId: string): AuthUser =>
  ({ id, orgId, groupIds: [], authKind: 'mcp_call', mcpGrant: { id: grantId, client: 'Claude' } }) as unknown as AuthUser;

d('assistant create door in Postgres', () => {
  const url = (() => {
    if (!TEST_URL) return '';
    const u = new URL(TEST_URL);
    u.pathname = `/${DB}`;
    return u.toString();
  })();
  let pool: Pool;
  let client: PrismaClient;
  let door: AssistantCreateService;

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    applyTestMigrations(url, join(__dirname, '../../prisma/migrations'));
    pool = new Pool({ connectionString: url, max: 2 });
    await pool.query(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => undefined);
    await pool.query(`CREATE ROLE ${ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    await pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON assistant_create_event TO ${ROLE}`);
    for (const [org, slug, user] of [
      [ORG_A, 'ac-a', USER_A],
      [ORG_B, 'ac-b', USER_B],
    ] as const) {
      await pool.query(`INSERT INTO organization (id, slug, name, mcp_enabled, assistant_create_enabled) VALUES ($1, $2, $2, true, true)`, [org, slug]);
      await pool.query(
        `INSERT INTO "user" (id, org_id, username, email, full_name, org_role) VALUES ($1, $2, $3, $3 || '@example.test', $3, 'contributor')`,
        [user, org, slug],
      );
    }
    // Org A has tight limits of its own; org B keeps the defaults.
    await pool.query(`UPDATE organization SET assistant_create_limits = $1 WHERE id = $2`, [
      JSON.stringify({ perGrantPerHour: 2, perGrantPerDay: 100, perUserPerDay: 100, perOrgPerDay: 100, liveItemsPerUser: 3 }),
      ORG_A,
    ]);
    client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 2 }) });
    door = new AssistantCreateService(client as unknown as PrismaService, {} as never);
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

  it('counts per connection per hour using the org\'s own limit, and gives the count back when refused', async () => {
    const a = callerOf(asUser(USER_A, ORG_A, GRANT_A));
    expect((await door.reserve(a, undefined)).kind).toBe('reserved');
    expect((await door.reserve(a, undefined)).kind).toBe('reserved');
    await expect(door.reserve(a, undefined)).rejects.toMatchObject({ status: 429 });
    const n = await pool.query(`SELECT count(*)::int AS n FROM assistant_create_event WHERE org_id = $1`, [ORG_A]);
    expect(n.rows[0].n).toBe(2);
  });

  it('does not count one org against another', async () => {
    const b = callerOf(asUser(USER_B, ORG_B, GRANT_B));
    for (let i = 0; i < 5; i += 1) expect((await door.reserve(b, undefined)).kind).toBe('reserved');
  });

  it('returns the same item for a repeated request id, and never makes a second event', async () => {
    const b = callerOf(asUser(USER_B, ORG_B, GRANT_B));
    const first = await door.reserve(b, 'same-request');
    expect(first.kind).toBe('reserved');
    if (first.kind !== 'reserved') return;
    const item = await pool.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at) VALUES (gen_random_uuid(), $1, $2, 'data-layer', 'T', '{}', now()) RETURNING id`,
      [ORG_B, USER_B],
    );
    await door.stamp(b, first.reservation, item.rows[0].id);
    const again = await door.reserve(b, 'same-request');
    expect(again).toEqual({ kind: 'repeat', itemId: item.rows[0].id });
    const stamped = await pool.query(`SELECT tags, created_via_grant_id, created_via_batch_id, created_via_client FROM item WHERE id = $1`, [item.rows[0].id]);
    expect(stamped.rows[0].tags).toContain('made-by-assistant');
    expect(stamped.rows[0].created_via_grant_id).toBe(GRANT_B);
    expect(stamped.rows[0].created_via_client).toBe('Claude');
  });

  it('refuses a request id of the same connection while the first is still in flight', async () => {
    const b = callerOf(asUser(USER_B, ORG_B, GRANT_B));
    await door.reserve(b, 'in-flight');
    await expect(door.reserve(b, 'in-flight')).rejects.toMatchObject({ status: 409 });
  });

  it('stops at the live-item ceiling and ignores deleted items', async () => {
    const a = asUser(USER_A, ORG_A, GRANT_A);
    await pool.query(`DELETE FROM assistant_create_event WHERE org_id = $1`, [ORG_A]);
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const r = await pool.query(
        `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at, created_via_grant_id) VALUES (gen_random_uuid(), $1, $2, 'data-layer', 'L', '{}', now(), $3) RETURNING id`,
        [ORG_A, USER_A, GRANT_A],
      );
      ids.push(r.rows[0].id);
    }
    await expect(door.reserve(callerOf(a), undefined)).rejects.toMatchObject({ status: 429 });
    await pool.query(`UPDATE item SET deleted_at = now() WHERE id = $1`, [ids[0]]);
    expect((await door.reserve(callerOf(a), undefined)).kind).toBe('reserved');
  });

  it('keeps events of one org invisible to a login of another (row-level security)', async () => {
    const asApp = async (org: string): Promise<Client> => {
      const c = new Client({ connectionString: url });
      await c.connect();
      await c.query(`SET ROLE ${ROLE}`);
      await c.query("SELECT set_config('gratis.org_id', $1, false), set_config('gratis.ctx', 'org', false)", [org]);
      return c;
    };
    const c = await asApp(ORG_B);
    try {
      const seen = await c.query(`SELECT DISTINCT org_id FROM assistant_create_event`);
      expect(seen.rows.map((r) => r.org_id)).toEqual([ORG_B]);
      await expect(
        c.query(`INSERT INTO assistant_create_event (org_id, grant_id, user_id) VALUES ($1, $2, $3)`, [ORG_A, GRANT_A, USER_A]),
      ).rejects.toThrow();
    } finally {
      await c.end();
    }
  });
});
