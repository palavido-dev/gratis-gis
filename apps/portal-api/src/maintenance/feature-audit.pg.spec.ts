// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The nightly feature audit, against a real database: a planted row
// written by a user of another org is flagged, and the cases that look
// similar but are fine are not.

import { join } from 'node:path';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import type { ConfigService } from '@nestjs/config';

import type { PrismaService } from '../prisma/prisma.service.js';
import type { LeaderElectionService } from '../cron/leader-election.service.js';
import { AdminAuditService } from '../admin/admin-audit.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import {
  FEATURE_AUDIT_ACTION,
  FEATURE_AUDIT_OVERLAP_MS,
  FeatureAuditService,
} from './feature-audit.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error('REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the audit suite would skip.');
}

jest.setTimeout(180_000);

const id = (n: number): string => `33000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ORG_A = id(1);
const ORG_B = id(2);
const USER_A = id(11);
const USER_B = id(12);
const GROUP_A = id(21);
const L_CLEAN = id(31); // org A layer, written by A's user
const L_CROSS = id(32); // org A layer, written by B's user: flagged
const L_SHARED = id(33); // org A layer, B's user has a direct share
const L_GROUP = id(34); // org A layer, B's user is in a group with a share
const L_TRASHED_OLD = id(35); // trashed 90 days ago: flagged
const L_TRASHED_NEW = id(36); // trashed 5 days ago: fine
const L_GONE = id(37); // no item at all: flagged
const L_OSM = id(38); // written by osm-bot: counted, not flagged

const scopeOf = (item: string): string => `data_layer:${item}:layer1`;

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

d('feature audit', () => {
  const dbName = 'gg_feature_audit';
  const dbUrl = databaseUrl(TEST_URL!, dbName);
  let pool: Pool;
  let prisma: PrismaClient;
  let svc: FeatureAuditService;
  let entity = 1000;

  const write = (item: string, author: string, txTime: string | null = null) =>
    pool.query(
      `INSERT INTO observation (id, tx_time, valid_from, scope, entity, kind, attrs, author_sub, source)
       VALUES (gen_random_uuid(), COALESCE($1::timestamptz, now()), now(), $2, $3, 'create', '{}'::jsonb, $4, '{}'::jsonb)`,
      [txTime, scopeOf(item), id(entity++), author],
    );

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    applyTestMigrations(dbUrl, join(__dirname, '../../prisma/migrations'));
    pool = new Pool({ connectionString: dbUrl, max: 2 });
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: dbUrl, max: 4 }) });
    svc = new FeatureAuditService(
      prisma as unknown as PrismaService,
      { get: () => undefined } as unknown as ConfigService,
      { shouldRun: () => true } as unknown as LeaderElectionService,
      new AdminAuditService(prisma as unknown as PrismaService),
    );

    for (const [org, slug] of [
      [ORG_A, 'audit-a'],
      [ORG_B, 'audit-b'],
    ] as const) {
      await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, $2, $2)`, [
        org,
        slug,
      ]);
    }
    for (const [u, org, name] of [
      [USER_A, ORG_A, 'ann'],
      [USER_B, ORG_B, 'bob'],
    ] as const) {
      await pool.query(
        `INSERT INTO "user" (id, org_id, username, email, full_name, org_role)
         VALUES ($1, $2, $3, $3 || '@example.test', $3, 'admin')`,
        [u, org, name],
      );
    }
    await pool.query(`INSERT INTO "group" (id, org_id, title, owner_id) VALUES ($1, $2, 'g', $3)`, [
      GROUP_A,
      ORG_A,
      USER_A,
    ]);
    await pool.query(`INSERT INTO group_member (group_id, user_id) VALUES ($1, $2)`, [
      GROUP_A,
      USER_B,
    ]);
    const layers: Array<[string, string | null]> = [
      [L_CLEAN, null],
      [L_CROSS, null],
      [L_SHARED, null],
      [L_GROUP, null],
      [L_TRASHED_OLD, '90 days'],
      [L_TRASHED_NEW, '5 days'],
      [L_OSM, null],
    ];
    for (const [item, trashed] of layers) {
      await pool.query(
        `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at, deleted_at)
         VALUES ($1, $2, $3, 'data-layer', $4, '{}'::jsonb, now(),
                 CASE WHEN $5::text IS NULL THEN NULL ELSE now() - $5::interval END)`,
        [item, ORG_A, USER_A, `layer ${item}`, trashed],
      );
    }
    await pool.query(
      `INSERT INTO item_share (item_id, principal_type, principal_id, permission)
       VALUES ($1, 'user', $2, 'edit'), ($3, 'group', $4, 'edit')`,
      [L_SHARED, USER_B, L_GROUP, GROUP_A],
    );

    await write(L_CLEAN, USER_A);
    await write(L_CROSS, USER_B); // the planted cross-org row
    await write(L_SHARED, USER_B);
    await write(L_GROUP, USER_B);
    await write(L_TRASHED_OLD, USER_A);
    await write(L_TRASHED_NEW, USER_A);
    await write(L_GONE, USER_B);
    await write(L_OSM, 'osm-bot');
    // Older than the first run looks back (7 days): never read.
    await write(L_CLEAN, USER_B, new Date(Date.now() - 10 * 86_400_000).toISOString());
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
  });

  it('flags the planted cross-org row and the other bad cases, and nothing else', async () => {
    // `now` a few minutes ahead: the newest minute is left for the next run.
    const run = await svc.runOnce(new Date(Date.now() + 5 * 60_000));
    const flagged = run.findings.map((f) => `${f.kind} ${f.scope.split(':')[1]}`).sort();
    expect(flagged).toEqual(
      [
        `cross_org_author ${L_CROSS}`,
        `item_trashed_past_window ${L_TRASHED_OLD}`,
        `no_item ${L_GONE}`,
      ].sort(),
    );
    // The cross-org flag is filed under the layer's org; a layer with no
    // item is filed under the author's org.
    const events = await pool.query(
      `SELECT org_id, detail->>'kind' AS kind FROM admin_audit_event WHERE action = $1 ORDER BY 2`,
      [FEATURE_AUDIT_ACTION],
    );
    expect(events.rows.map((r) => `${r.kind} ${r.org_id}`)).toEqual(
      [`cross_org_author ${ORG_A}`, `item_trashed_past_window ${ORG_A}`, `no_item ${ORG_B}`].sort(),
    );
    expect(run.recorded).toBe(3);
    expect(run.nonUserAuthors).toEqual([{ author: 'osm-bot', pairs: 1 }]);
  });

  it('reads only rows written since the last run, and does not file a flag twice', async () => {
    const hour = 3_600_000;
    const again = await svc.runOnce(new Date(Date.now() + 10 * 60_000));
    // The window overlaps the last one by a couple of hours, so the same
    // rows are seen again; no new event is written for them.
    expect(again.findings).toHaveLength(3);
    expect(again.recorded).toBe(0);

    // The watermark moved: a run well after the overlap no longer sees
    // the rows from the first runs.
    await svc.runOnce(new Date(Date.now() + 6 * hour));
    const later = await svc.runOnce(new Date(Date.now() + 12 * hour));
    expect(later.pairs).toBe(0);
    expect(later.findings).toEqual([]);
  });

  it('flags a new cross-org row on the next run', async () => {
    const t = new Date(Date.now() + 20 * 3_600_000);
    await write(L_CLEAN, USER_B, t.toISOString());
    const run = await svc.runOnce(new Date(t.getTime() + 3_600_000));
    expect(run.findings.map((f) => `${f.kind} ${f.scope.split(':')[1]}`)).toEqual([
      `cross_org_author ${L_CLEAN}`,
    ]);
    expect(run.recorded).toBe(1);
  });
});
