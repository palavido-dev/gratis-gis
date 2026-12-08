// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The storage hard stop against Postgres, with the real StorageService
// over an in-memory S3 and the install in `multi` mode: refusal before
// any byte is written, twenty parallel uploads that never pass the
// limit, a declared size smaller than the real one, what 100% blocks
// and what it never does, threshold events and re-arming, holds that
// run out, edit history counting, and one org never affecting another.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';

import { resetTenancyModeForTests } from '../common/tenancy.js';
import type { LeaderElectionService } from '../cron/leader-election.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import { MemoryS3, withMemoryS3 } from '../testing/memory-s3.js';
import { EntitlementService } from './entitlement.service.js';
import { layerScope, measureLayer } from './feature-usage.js';
import { storageKey } from './object-keys.js';
import { StorageLedgerService } from './storage-ledger.service.js';
import { STORAGE_LIMIT_CODE, StorageLimitReachedException } from './storage-quota.js';
import { StorageHoldSweepService } from './storage-hold-sweep.service.js';
import { StorageQuotaService } from './storage-quota.service.js';
import { StorageService } from './storage.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the storage quota pg suite would skip.',
  );
}

jest.setTimeout(180_000);

const MIGRATIONS = join(__dirname, '../../prisma/migrations');
const ORG_A = '6a000000-0000-4000-8000-00000000000a';
const ORG_B = '6b000000-0000-4000-8000-00000000000b';
const ORG_C = '6c000000-0000-4000-8000-00000000000c';
const ORG_D = '6d000000-0000-4000-8000-00000000000d';
const DB = `gg_storage_quota_${process.pid}`;
const LIMIT = 100_000;

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

d('storage hard stop against Postgres (multi mode)', () => {
  let url: string;
  let pool: Pool;
  let client: PrismaClient;
  let prisma: PrismaService;
  let ledger: StorageLedgerService;
  let entitlements: EntitlementService;
  let quota: StorageQuotaService;
  let storage: StorageService;
  let sweeper: StorageHoldSweepService;
  let s3: MemoryS3;
  let before: string | undefined;

  const usedOf = async (org: string): Promise<number> => {
    const r = await pool.query<{ u: string }>(
      'SELECT bytes + feature_bytes + history_bytes AS u FROM org_storage_usage WHERE org_id = $1',
      [org],
    );
    return Number(r.rows[0]?.u ?? 0);
  };
  const heldOf = async (org: string): Promise<number> => {
    const r = await pool.query<{ h: string }>(
      'SELECT COALESCE(SUM(bytes), 0) AS h FROM org_storage_hold WHERE org_id = $1',
      [org],
    );
    return Number(r.rows[0]?.h ?? 0);
  };
  const setLimit = async (org: string, limit: number | null, grace = 5): Promise<void> => {
    await entitlements.put(org, { storageBytesLimit: limit, storageGracePct: grace });
  };
  const eventsOf = async (org: string): Promise<number[]> => {
    const r = await pool.query<{ threshold: number }>(
      'SELECT threshold FROM org_usage_event WHERE org_id = $1 ORDER BY created_at, threshold',
      [org],
    );
    return r.rows.map((x) => x.threshold);
  };
  /** Upload `n` bytes the way a browser does: presign, PUT, record. */
  const presignAndFinish = async (
    org: string,
    n: number,
    kind: 'item-file' | 'feature-attachment' = 'item-file',
  ): Promise<string> => {
    const signed = await storage.presignUpload(kind, { orgId: org }, 'text/plain', n);
    s3.put(signed.key, Buffer.alloc(n));
    await storage.settleUpload(signed.key, { orgId: org }, n);
    await storage.recordStoredSize(signed.key, { orgId: org }, n);
    return signed.key;
  };

  beforeAll(async () => {
    before = process.env.GRATIS_TENANCY;
    process.env.GRATIS_TENANCY = 'multi';
    resetTenancyModeForTests();
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    url = databaseUrl(TEST_URL!, DB);
    applyTestMigrations(url, MIGRATIONS);
    pool = new Pool({ connectionString: url, max: 6 });
    await pool.query(
      `INSERT INTO organization (id, slug, name) VALUES ($1, 'a', 'A'), ($2, 'b', 'B'), ($3, 'c', 'C'), ($4, 'd', 'D')`,
      [ORG_A, ORG_B, ORG_C, ORG_D],
    );
    client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 12 }) });
    prisma = client as unknown as PrismaService;
    ledger = new StorageLedgerService(prisma);
    entitlements = new EntitlementService(prisma);
    quota = new StorageQuotaService(prisma, entitlements);
    s3 = new MemoryS3();
    storage = withMemoryS3(new StorageService(new ConfigService(), ledger, quota), s3);
    sweeper = new StorageHoldSweepService(quota, storage, {
      shouldRun: () => true,
    } as unknown as LeaderElectionService);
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

  it('an org with no entitlement row has no limit', async () => {
    await expect(presignAndFinish(ORG_C, 5_000_000)).resolves.toBeTruthy();
    expect(await heldOf(ORG_C)).toBe(0);
  });

  it('at 99% a 2% upload is refused at the start with 413 storage_limit_reached', async () => {
    await setLimit(ORG_A, LIMIT);
    await presignAndFinish(ORG_A, 99_000);
    const err = await storage
      .presignUpload('item-file', { orgId: ORG_A }, 'text/plain', 2_000)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageLimitReachedException);
    const e = err as StorageLimitReachedException;
    expect(e.getStatus()).toBe(413);
    expect(e.getResponse()).toMatchObject({ code: STORAGE_LIMIT_CODE, limit: LIMIT });
    // Nothing was held for the refused request.
    expect(await heldOf(ORG_A)).toBe(0);
    // A server-side write is refused before any byte is written.
    const objectsBefore = s3.objects.size;
    await expect(
      storage.uploadBuffer('item-file', { orgId: ORG_A }, Buffer.alloc(2_000)),
    ).rejects.toBeInstanceOf(StorageLimitReachedException);
    expect(s3.objects.size).toBe(objectsBefore);
    expect(await usedOf(ORG_A)).toBe(99_000);
  });

  it('what 100% blocks: uploads. What it never blocks: reading, deleting, and then uploading again', async () => {
    // Fill to exactly the limit.
    const key = await presignAndFinish(ORG_A, 1_000);
    expect(await usedOf(ORG_A)).toBe(LIMIT);
    await expect(
      storage.presignUpload('item-file', { orgId: ORG_A }, 'text/plain', 1),
    ).rejects.toBeInstanceOf(StorageLimitReachedException);
    await expect(quota.assertRoom(ORG_A, 1)).rejects.toBeInstanceOf(StorageLimitReachedException);
    // Reading works.
    await expect(storage.headObjectSize(key, { orgId: ORG_A })).resolves.toBe(1_000);
    // Deleting works, and after it uploads work again.
    await expect(storage.deleteObject(key, { orgId: ORG_A })).resolves.toBe(true);
    expect(await usedOf(ORG_A)).toBe(99_000);
    await expect(presignAndFinish(ORG_A, 500)).resolves.toBeTruthy();
  });

  it('field photos may use the grace past the limit, then stop', async () => {
    // Used is now 99,500 of 100,000; grace is 5% = 5,000 more.
    await presignAndFinish(ORG_A, 4_000, 'feature-attachment');
    expect(await usedOf(ORG_A)).toBe(103_500);
    // Another photo that would pass limit + grace is refused.
    await expect(
      storage.presignUpload('feature-attachment', { orgId: ORG_A }, 'image/jpeg', 2_000),
    ).rejects.toBeInstanceOf(StorageLimitReachedException);
    // The same size of a file item is refused: only photos get the grace.
    await expect(
      storage.presignUpload('item-file', { orgId: ORG_A }, 'text/plain', 10),
    ).rejects.toBeInstanceOf(StorageLimitReachedException);
  });

  it('20 parallel uploads that together exceed the limit never pass limit plus grace', async () => {
    await setLimit(ORG_B, LIMIT, 5);
    // 20 photos of 9,000 declared bytes: 180,000 asked for.
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        storage.presignUpload('feature-attachment', { orgId: ORG_B }, 'image/jpeg', 9_000),
      ),
    );
    const ok = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r) => r.status === 'rejected');
    expect(refused.length).toBeGreaterThan(0);
    for (const r of refused) {
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(StorageLimitReachedException);
    }
    // What is held never passes limit + grace (105,000): 11 x 9,000 = 99,000.
    expect(await heldOf(ORG_B)).toBe(ok.length * 9_000);
    expect(await heldOf(ORG_B)).toBeLessThanOrEqual(105_000);
    expect(ok.length).toBe(11);
    // Every accepted upload finishes; what is stored is exactly what was held.
    for (const r of ok) {
      const signed = (r as PromiseFulfilledResult<{ key: string }>).value;
      s3.put(signed.key, Buffer.alloc(9_000));
      await storage.settleUpload(signed.key, { orgId: ORG_B }, 9_000);
      await storage.recordStoredSize(signed.key, { orgId: ORG_B }, 9_000);
    }
    expect(await usedOf(ORG_B)).toBe(ok.length * 9_000);
    expect(await heldOf(ORG_B)).toBe(0);
    expect(await usedOf(ORG_B)).toBeLessThanOrEqual(105_000);
  });

  it('20 parallel server-side writes (file items) never pass the limit', async () => {
    await setLimit(ORG_D, 50_000);
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        storage.uploadBuffer('item-file', { orgId: ORG_D }, Buffer.alloc(4_000)),
      ),
    );
    const stored = results.filter((r) => r.status === 'fulfilled').length;
    // 12 x 4,000 is the most that fits. recordStoredSize writes the ledger
    // and drops the hold in one transaction, so a write racing with a
    // finishing one never sees its bytes twice (#991).
    expect(stored).toBe(12);
    expect(await usedOf(ORG_D)).toBe(48_000);
    expect(await usedOf(ORG_D)).toBeLessThanOrEqual(50_000);
    expect(await heldOf(ORG_D)).toBe(0);
  });

  it('exports are never blocked and never counted, even for an org over its limit', async () => {
    await setLimit(ORG_A, 1);
    const used = await usedOf(ORG_A);
    expect(used).toBeGreaterThan(1);
    const dir = await mkdtemp(join(tmpdir(), 'quota-export-'));
    const file = join(dir, 'export.zip');
    await writeFile(file, Buffer.alloc(3_000));
    const out = await storage.uploadExportArchive(ORG_A, file);
    expect(out.sizeBytes).toBe(3_000);
    expect(s3.objects.has(out.key)).toBe(true);
    expect(await usedOf(ORG_A)).toBe(used);
    expect(await heldOf(ORG_A)).toBe(0);
    await rm(dir, { recursive: true, force: true });
    await setLimit(ORG_A, 200_000);
  });

  it('a declared size smaller than the real one is caught at completion: object removed, usage unchanged', async () => {
    await setLimit(ORG_A, 200_000);
    const startUsed = await usedOf(ORG_A);
    await setLimit(ORG_A, startUsed + 1_000);
    const signed = await storage.presignUpload('item-file', { orgId: ORG_A }, 'text/plain', 10);
    // The store holds far more than the 10 bytes the client declared.
    s3.put(signed.key, Buffer.alloc(5_000));
    const err = await storage.recordUploaded(signed.key, { orgId: ORG_A }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageLimitReachedException);
    expect(s3.objects.has(signed.key)).toBe(false);
    expect(await usedOf(ORG_A)).toBe(startUsed);
    expect(await heldOf(ORG_A)).toBe(0);
  });

  it('a real size within the limit is charged at the real size, not the declared one', async () => {
    const startUsed = await usedOf(ORG_A);
    const signed = await storage.presignUpload('item-file', { orgId: ORG_A }, 'text/plain', 10);
    s3.put(signed.key, Buffer.alloc(500));
    await expect(storage.recordUploaded(signed.key, { orgId: ORG_A })).resolves.toBe(500);
    expect(await usedOf(ORG_A)).toBe(startUsed + 500);
    expect(await heldOf(ORG_A)).toBe(0);
  });

  const K = {
    crashed: storageKey('item-file', ORG_B),
    other: storageKey('item-file', ORG_B),
    old: storageKey('item-file', ORG_B),
    new: storageKey('item-file', ORG_B),
    r500: storageKey('item-file', ORG_B),
    r400: storageKey('item-file', ORG_B),
    nohold: storageKey('item-file', ORG_B),
  };
  const expireHolds = async (org: string): Promise<void> => {
    await pool.query(
      "UPDATE org_storage_hold SET expires_at = now() - interval '1 minute' WHERE org_id = $1",
      [org],
    );
  };

  it('a hold whose upload never happened is dropped by the sweep', async () => {
    await setLimit(ORG_B, 1_000_000);
    await quota.reserve(ORG_B, K.crashed, 7_000);
    expect(await heldOf(ORG_B)).toBeGreaterThanOrEqual(7_000);
    await expireHolds(ORG_B);
    const out = await sweeper.sweep();
    expect(out.dropped).toBeGreaterThanOrEqual(1);
    expect(await heldOf(ORG_B)).toBe(0);
  });

  it('an upload that landed but was never finalized is counted by the sweep, not lost when its hold expires', async () => {
    await setLimit(ORG_B, 1_000_000);
    const startUsed = await usedOf(ORG_B);
    const signed = await storage.presignUpload('item-file', { orgId: ORG_B }, 'text/plain', 6_000);
    s3.put(signed.key, Buffer.alloc(6_000)); // the browser PUT, then the tab closed
    await expireHolds(ORG_B);
    // Expired, but still counted until the sweep has looked at it.
    expect(await heldOf(ORG_B)).toBe(6_000);
    await expect(quota.reserve(ORG_B, K.other, 1)).resolves.toBe(true);
    await quota.release(ORG_B, K.other);
    const out = await sweeper.sweep();
    expect(out.recorded).toBe(1);
    expect(await heldOf(ORG_B)).toBe(0);
    expect(await usedOf(ORG_B)).toBe(startUsed + 6_000);
    // The object is in the ledger, so the daily reconcile has nothing to find.
    const row = await pool.query('SELECT bytes FROM storage_object WHERE key = $1', [signed.key]);
    expect(Number(row.rows[0].bytes)).toBe(6_000);
  });

  it('an expired hold keeps blocking room until the sweep has dealt with it', async () => {
    await setLimit(ORG_B, (await usedOf(ORG_B)) + 1_000);
    await quota.reserve(ORG_B, K.old, 900);
    await expireHolds(ORG_B);
    await expect(quota.reserve(ORG_B, K.new, 900)).rejects.toBeInstanceOf(
      StorageLimitReachedException,
    );
    await sweeper.sweep(); // no object under the key: the hold is dropped
    await expect(quota.reserve(ORG_B, K.new, 900)).resolves.toBe(true);
    await quota.release(ORG_B, K.new);
  });

  it('settle holds the extra it found room for, so a second decision cannot take it, and a repeat settle changes nothing', async () => {
    await setLimit(ORG_B, (await usedOf(ORG_B)) + 1_000);
    // An object with no hold (it expired and was lost to nothing) and a real size of 600.
    const key = K.nohold;
    s3.put(key, Buffer.alloc(600));
    await quota.settle(ORG_B, key, 600);
    expect(await heldOf(ORG_B)).toBe(600);
    // Only 400 is left now: 500 is refused, 400 is not.
    await expect(quota.reserve(ORG_B, K.r500, 500)).rejects.toBeInstanceOf(
      StorageLimitReachedException,
    );
    await expect(quota.reserve(ORG_B, K.r400, 400)).resolves.toBe(true);
    // The org is now full, and settling the same key again (an item save
    // followed by its record step) is a no-op, never a refusal.
    await expect(quota.settle(ORG_B, key, 600)).resolves.toBeUndefined();
    expect(await heldOf(ORG_B)).toBe(1_000);
    await quota.release(ORG_B, key);
    await quota.release(ORG_B, K.r400);
  });

  it('the ledger write and the hold release land together, never one without the other (#991)', async () => {
    await setLimit(ORG_C, (await usedOf(ORG_C)) + 100_000);
    const signed = await storage.presignUpload('item-file', { orgId: ORG_C }, 'text/plain', 700);
    s3.put(signed.key, Buffer.alloc(700));
    await storage.settleUpload(signed.key, { orgId: ORG_C }, 700);
    expect(await heldOf(ORG_C)).toBe(700);
    // Lock the hold row so the release has to wait. While it waits the
    // ledger write must not be visible yet: the two commit together, so no
    // moment shows the bytes both in the ledger and in the hold. (With the
    // old two-step code the ledger row committed first and this fails.)
    const locker = await pool.connect();
    let finish: Promise<void> | undefined;
    try {
      await locker.query('BEGIN');
      await locker.query(
        'SELECT 1 FROM org_storage_hold WHERE org_id = $1 AND key = $2 FOR UPDATE',
        [ORG_C, signed.key],
      );
      const usedBefore = await usedOf(ORG_C);
      finish = storage.recordStoredSize(signed.key, { orgId: ORG_C }, 700);
      await new Promise((r) => setTimeout(r, 500));
      expect(await heldOf(ORG_C)).toBe(700);
      expect(await usedOf(ORG_C)).toBe(usedBefore);
    } finally {
      await locker.query('COMMIT');
      locker.release();
    }
    await finish;
    expect(await heldOf(ORG_C)).toBe(0);
    expect(await usedOf(ORG_C)).toBeGreaterThanOrEqual(700);
  });

  it('a second settle after the ledger has the bytes never refuses, even over the limit', async () => {
    const signed = await storage.presignUpload('item-file', { orgId: ORG_B }, 'text/plain', 100);
    s3.put(signed.key, Buffer.alloc(100));
    await storage.settleUpload(signed.key, { orgId: ORG_B }, 100);
    await storage.recordStoredSize(signed.key, { orgId: ORG_B }, 100);
    await setLimit(ORG_B, 1); // now far over
    await expect(storage.settleUpload(signed.key, { orgId: ORG_B }, 100)).resolves.toBeUndefined();
    expect(s3.objects.has(signed.key)).toBe(true);
    await setLimit(ORG_B, 10_000_000);
  });

  it("one org's limit and holds never touch another org", async () => {
    await setLimit(ORG_A, 1); // org A is far over its limit
    await expect(presignAndFinish(ORG_B, 10)).resolves.toBeTruthy();
    // A hold with the same key name in two orgs is two holds.
    await setLimit(ORG_A, 10_000_000);
    await setLimit(ORG_B, 10_000_000);
    await quota.reserve(ORG_A, 'same-key', 11);
    await quota.reserve(ORG_B, 'same-key', 22);
    expect(await heldOf(ORG_A)).toBe(11);
    expect(await heldOf(ORG_B)).toBe(22);
    await quota.release(ORG_A, 'same-key');
    expect(await heldOf(ORG_A)).toBe(0);
    expect(await heldOf(ORG_B)).toBe(22);
    await quota.release(ORG_B, 'same-key');
  });

  it('writes one event per mark crossed, and again only after re-arming', async () => {
    await pool.query('DELETE FROM org_usage_event');
    await pool.query('UPDATE org_storage_usage SET threshold_level = 0');
    const org = ORG_C;
    await pool.query('DELETE FROM storage_object WHERE org_id = $1', [org]);
    await pool.query(
      'UPDATE org_storage_usage SET bytes = 0, objects = 0, history_bytes = 0, feature_bytes = 0 WHERE org_id = $1',
      [org],
    );
    await setLimit(org, 10_000);
    const set = async (bytes: number): Promise<void> => {
      await pool.query('UPDATE org_storage_usage SET bytes = $2 WHERE org_id = $1', [org, bytes]);
      await quota.evaluateThresholds(org);
    };
    await set(7_900);
    expect(await eventsOf(org)).toEqual([]);
    await set(8_100);
    expect(await eventsOf(org)).toEqual([80]);
    await set(8_500); // still past 80, nothing new
    expect(await eventsOf(org)).toEqual([80]);
    await set(9_600);
    expect(await eventsOf(org)).toEqual([80, 95]);
    await set(10_000);
    expect(await eventsOf(org)).toEqual([80, 95, 100]);
    await set(10_400); // over the limit: still one 100 event
    expect(await eventsOf(org)).toEqual([80, 95, 100]);
    // Drop to 94%: 100 re-arms (below 95), nothing is announced on the way down.
    await set(9_400);
    expect(await eventsOf(org)).toEqual([80, 95, 100]);
    await set(10_000);
    expect(await eventsOf(org)).toEqual([80, 95, 100, 100]);
    // Down below 75% re-arms everything.
    await set(7_000);
    await set(8_200);
    expect(await eventsOf(org)).toEqual([80, 95, 100, 100, 80]);
  });

  it('edit history counts toward storage', async () => {
    const item = '6a000000-0000-4000-8000-0000000000f9';
    await pool.query(
      `INSERT INTO "user" (id, org_id, username, email, full_name, org_role)
       VALUES ('6a000000-0000-4000-8000-0000000000a1', $1, 'u', 'u@example.test', 'U', 'admin')`,
      [ORG_A],
    );
    const scope = layerScope(item, 'sites');
    const entity = '6a000000-0000-4000-8000-0000000000e1';
    await pool.query(
      `INSERT INTO observation (id, valid_from, scope, entity, kind, attrs, author_sub, source)
       SELECT gen_random_uuid(), clock_timestamp() + (g || ' ms')::interval, $1, $2,
              CASE WHEN g = 1 THEN 'create' ELSE 'update' END,
              jsonb_build_object('note', repeat('x', 200), 'rev', g), 'seed', '{}'::jsonb
         FROM generate_series(1, 11) g`,
      [scope, entity],
    );
    const m = await measureLayer(prisma, { itemId: item, layerKey: 'sites', orgId: ORG_A });
    expect(m.featureCount).toBe(1);
    const row = await pool.query<{ history_count: string; history_bytes: string }>(
      'SELECT history_count, history_bytes FROM layer_storage_usage WHERE item_id = $1',
      [item],
    );
    // One live version and ten earlier ones.
    expect(Number(row.rows[0]!.history_count)).toBe(10);
    expect(Number(row.rows[0]!.history_bytes)).toBe(10 * (m.avgRowBytes + 28));
    const usage = await ledger.usage(ORG_A);
    expect(usage.historyBytes).toBe(10 * (m.avgRowBytes + 28));
    expect(usage.totalBytes).toBe(usage.objectBytes + usage.featureBytes + usage.historyBytes);
    // And it counts against the limit.
    expect(await usedOf(ORG_A)).toBe(usage.totalBytes);
  });
});

