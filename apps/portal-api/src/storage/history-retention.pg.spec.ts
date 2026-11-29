// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Edit history retention against Postgres: what a cutoff deletes and
// what it never does, the usage ledger going down with it, and an org
// without a retention setting left alone.

import { join } from 'node:path';

import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';

import { resetTenancyModeForTests } from '../common/tenancy.js';
import type { LeaderElectionService } from '../cron/leader-election.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import { EntitlementService } from './entitlement.service.js';
import { layerScope, measureLayer } from './feature-usage.js';
import { HistoryRetentionService } from './history-retention.service.js';
import { StorageQuotaService } from './storage-quota.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the history retention pg suite would skip.',
  );
}

jest.setTimeout(180_000);

const MIGRATIONS = join(__dirname, '../../prisma/migrations');
const ORG_A = '7a000000-0000-4000-8000-00000000000a';
const ORG_B = '7b000000-0000-4000-8000-00000000000b';
const ITEM_A = '7a000000-0000-4000-8000-0000000000f1';
const ITEM_B = '7b000000-0000-4000-8000-0000000000f2';
const E1 = '7a000000-0000-4000-8000-0000000000e1';
const E2 = '7a000000-0000-4000-8000-0000000000e2';
const E3 = '7a000000-0000-4000-8000-0000000000e3';
const DB = `gg_history_retention_${process.pid}`;

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

d('history retention against Postgres (multi mode)', () => {
  let pool: Pool;
  let client: PrismaClient;
  let prisma: PrismaService;
  let entitlements: EntitlementService;
  let retention: HistoryRetentionService;
  let before: string | undefined;

  /** One observation `daysAgo` days back. */
  const put = async (
    scope: string,
    entity: string,
    kind: 'create' | 'update' | 'delete',
    daysAgo: number,
  ): Promise<void> => {
    await pool.query(
      `INSERT INTO observation (id, tx_time, valid_from, scope, entity, kind, attrs, author_sub, source)
       VALUES (gen_random_uuid(), now() - ($1 || ' days')::interval, now() - ($1 || ' days')::interval,
               $2, $3, $4, jsonb_build_object('note', repeat('x', 200)), 'seed', '{}'::jsonb)`,
      [String(daysAgo), scope, entity, kind],
    );
  };
  const countOf = async (scope: string, entity?: string): Promise<number> => {
    const r = await pool.query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM observation WHERE scope = $1 AND ($2::uuid IS NULL OR entity = $2::uuid)`,
      [scope, entity ?? null],
    );
    return Number(r.rows[0]!.n);
  };
  const historyBytes = async (org: string): Promise<number> => {
    const r = await pool.query<{ h: string }>(
      'SELECT history_bytes AS h FROM org_storage_usage WHERE org_id = $1',
      [org],
    );
    return Number(r.rows[0]?.h ?? 0);
  };

  beforeAll(async () => {
    before = process.env.GRATIS_TENANCY;
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    const url = databaseUrl(TEST_URL!, DB);
    applyTestMigrations(url, MIGRATIONS);
    pool = new Pool({ connectionString: url, max: 4 });
    await pool.query(
      `INSERT INTO organization (id, slug, name) VALUES ($1, 'a', 'A'), ($2, 'b', 'B')`,
      [ORG_A, ORG_B],
    );
    client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 6 }) });
    prisma = client as unknown as PrismaService;
    entitlements = new EntitlementService(prisma);
    const quota = new StorageQuotaService(prisma, entitlements);
    retention = new HistoryRetentionService(prisma, quota, {
      shouldRun: () => true,
    } as unknown as LeaderElectionService);

    const scopeA = layerScope(ITEM_A, 'sites');
    // E1: versions 60, 40, 20 and 2 days old.
    for (const days of [60, 40, 20, 2])
      await put(scopeA, E1, days === 60 ? 'create' : 'update', days);
    // E2: one version, 90 days old: it is the latest, so it stays.
    await put(scopeA, E2, 'create', 90);
    // E3: created 50 days ago, deleted 45 days ago.
    await put(scopeA, E3, 'create', 50);
    await put(scopeA, E3, 'delete', 45);
    // Org B has the same shape and no retention setting.
    const scopeB = layerScope(ITEM_B, 'sites');
    for (const days of [60, 40, 20, 2])
      await put(scopeB, E1, days === 60 ? 'create' : 'update', days);
    await measureLayer(prisma, { itemId: ITEM_A, layerKey: 'sites', orgId: ORG_A });
    await measureLayer(prisma, { itemId: ITEM_B, layerKey: 'sites', orgId: ORG_B });
  });

  afterAll(async () => {
    if (before === undefined) delete process.env.GRATIS_TENANCY;
    else process.env.GRATIS_TENANCY = before;
    resetTenancyModeForTests();
    await client?.$disconnect();
    await pool?.end();
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.end();
  });

  it('does nothing for an org with no retention setting', async () => {
    const out = await retention.run();
    expect(out).toEqual({ orgs: 0, layers: 0, deleted: 0 });
    expect(await countOf(layerScope(ITEM_A, 'sites'))).toBe(7);
  });

  it('refuses a retention under 7 days', async () => {
    expect(await retention.runOrg(ORG_A, 3)).toEqual({ layers: 0, deleted: 0 });
    expect(await countOf(layerScope(ITEM_A, 'sites'))).toBe(7);
  });

  it('keeps the version current at the cutoff and the latest, and drops what is older', async () => {
    const scopeA = layerScope(ITEM_A, 'sites');
    const bytesBefore = await historyBytes(ORG_A);
    await entitlements.put(ORG_A, { storageBytesLimit: null, historyRetentionDays: 30 });
    const out = await retention.run();
    expect(out.orgs).toBe(1);
    // E1: the 60 day version goes; 40 (current at the cutoff), 20 and 2 stay.
    expect(await countOf(scopeA, E1)).toBe(3);
    // E2: its only version stays.
    expect(await countOf(scopeA, E2)).toBe(1);
    // E3: the create goes; the delete marker is the latest and stays.
    expect(await countOf(scopeA, E3)).toBe(1);
    expect(out.deleted).toBe(2);
    // The ledger follows.
    expect(await historyBytes(ORG_A)).toBeLessThan(bytesBefore);
  });

  it('is a no-op when run again', async () => {
    const out = await retention.run();
    expect(out.deleted).toBe(0);
  });

  it("never touches another org's layers", async () => {
    expect(await countOf(layerScope(ITEM_B, 'sites'))).toBe(4);
  });
});
