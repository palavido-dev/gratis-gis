// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A feed refresh end to end on a real database: read from a fixture
// server, compare with the layer, write through the engine. Covers
// upsert without churn, the removal guard, empty and broken responses,
// replace, the secret staying out of every view, backing off and the
// owner notice after three failures in a row.

jest.mock('node:dns/promises', () => ({
  lookup: jest.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
}));

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';

import type { AuthSyncService } from '../auth/auth-sync.service.js';
import { DataLayerFeaturesService } from '../data-layer/features.service.js';
import type { DerivedLayerCacheRefreshService } from '../derived-layers/cache-refresh.service.js';
import { DataLayerEngine } from '../engine/data-layer.js';
import { EngineService } from '../engine/engine.service.js';
import { TileCacheService } from '../engine/tile-cache.service.js';
import type { ItemBboxRefreshService } from '../items/item-bbox-refresh.service.js';
import type { SharingService } from '../items/sharing.service.js';
import type { NotificationsService } from '../notifications/notifications.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import { FeedRefreshService, type FeedInput } from './feed-refresh.service.js';
import { FeedRunner } from './feed-runner.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error('REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the feed refresh suite would silently skip.');
}

jest.setTimeout(180_000);

const ORG = '40000000-0000-4000-8000-000000000001';
const ORG_B = '40000000-0000-4000-8000-000000000011';
const USER = '40000000-0000-4000-8000-000000000002';
const USER_B = '40000000-0000-4000-8000-000000000012';
const ITEM = '40000000-0000-4000-8000-000000000003';
const ITEM_B = '40000000-0000-4000-8000-000000000013';
const LAYER = 'gauges';
const SECRET = 'feed-key-PLAINTEXT-123';

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

const field = (name: string, type: string, nullable = true) => ({ name, type, label: name, nullable });

d('feed refresh end to end', () => {
  let pool: Pool;
  let prisma: PrismaClient;
  let server: Server;
  let port = 0;
  let body = '';
  let status = 200;
  let hits: Array<{ key: string | undefined }> = [];
  const notified: Array<{ userId: string; type: string; payload: Record<string, unknown> }> = [];
  let feeds: FeedRefreshService;
  let features: DataLayerFeaturesService;
  let runner: FeedRunner;
  let engine: DataLayerEngine;
  const dbUrl = TEST_URL ? databaseUrl(TEST_URL, 'gg_feed_refresh') : '';
  const previousDatabaseUrl = process.env.DATABASE_URL;
  const previousKey = process.env.CREDENTIAL_ENCRYPTION_KEY;
  const realFetch = globalThis.fetch;

  const gj = (rows: Array<[string, number, number?, number?]>) =>
    JSON.stringify({
      type: 'FeatureCollection',
      features: rows.map(([id, level, x = 1, y = 2]) => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [x, y] },
        properties: { id, level },
      })),
    });

  const base: FeedInput = {
    url: 'https://feed.example.test/gauges.geojson',
    format: 'geojson',
    authPlacement: 'header',
    authName: 'x-api-key',
    secret: SECRET,
    intervalMinutes: 60,
    mode: 'upsert',
    keyField: 'id',
    removeMissing: true,
    maxDropPercent: 50,
  };

  async function run() {
    const row = await prisma.feedRefresh.findFirstOrThrow({ where: { itemId: ITEM, layerId: LAYER } });
    const result = await runner.execute(row);
    const stored = await feeds.finish(row, result);
    return { result, stored };
  }

  async function live(): Promise<Array<{ id: string; level: unknown }>> {
    const all = await features.readAllFeatures(ITEM, LAYER, 1000);
    return (all ?? []).map((f) => ({ id: String(f.properties.id), level: f.properties.level })).sort((a, b) => a.id.localeCompare(b.id));
  }

  async function observations(): Promise<number> {
    const r = await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM observation WHERE scope = $1`, [`data_layer:${ITEM}:${LAYER}`]);
    return Number(r.rows[0]!.n);
  }

  async function cursor(): Promise<number> {
    const row = await pool.query<{ data_json: { layers: Array<{ syncVersion?: number }> } }>('SELECT data_json FROM item WHERE id = $1', [ITEM]);
    return row.rows[0]!.data_json.layers[0]!.syncVersion ?? 0;
  }

  beforeAll(async () => {
    process.env.CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
    server = createServer((req, res) => {
      hits.push({ key: req.headers['x-api-key'] as string | undefined });
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      if (u.hostname === 'feed.example.test') {
        u.protocol = 'http:';
        u.host = `127.0.0.1:${port}`;
      }
      return realFetch(u.toString(), init);
    }) as typeof fetch;

    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query('DROP DATABASE IF EXISTS gg_feed_refresh');
    await admin.query('CREATE DATABASE gg_feed_refresh');
    await admin.end();
    applyTestMigrations(dbUrl, join(__dirname, '../../prisma/migrations'));
    process.env.DATABASE_URL = dbUrl;
    pool = new Pool({ connectionString: dbUrl, max: 4 });
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: dbUrl, max: 4 }) });
    const prismaService = prisma as unknown as PrismaService;
    engine = new DataLayerEngine(new EngineService(prismaService), prismaService, new TileCacheService());
    features = new DataLayerFeaturesService(
      prismaService,
      { notifySourceWrite: async () => undefined } as unknown as DerivedLayerCacheRefreshService,
      engine,
      { noteFeatureWrite: () => undefined } as unknown as ItemBboxRefreshService,
      { visibleWhere: () => ({}) } as unknown as SharingService,
      { principalForUserId: async () => null } as unknown as AuthSyncService,
    );
    feeds = new FeedRefreshService(prismaService);
    runner = new FeedRunner(prismaService, feeds, features, undefined, {
      notify: async (userId: string, type: string, payload: Record<string, unknown>) => {
        notified.push({ userId, type, payload });
      },
    } as unknown as NotificationsService);

    for (const [org, slug, user, item] of [
      [ORG, 'feed-a', USER, ITEM],
      [ORG_B, 'feed-b', USER_B, ITEM_B],
    ] as const) {
      await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, $2, $2)`, [org, slug]);
      await pool.query(
        `INSERT INTO "user" (id, org_id, username, email, full_name, org_role) VALUES ($1, $2, $3, $4, $3, 'admin')`,
        [user, org, `user-${slug}`, `${slug}@example.test`],
      );
      await pool.query(
        `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at) VALUES ($1, $2, $3, 'data-layer', $4, $5::jsonb, now())`,
        [
          item,
          org,
          user,
          `Gauges ${slug}`,
          JSON.stringify({
            version: 3,
            layers: [{ id: LAYER, syncVersion: 0, geometryType: 'point', fields: [field('id', 'string', false), field('level', 'number')] }],
          }),
        ],
      );
    }
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (previousKey === undefined) delete process.env.CREDENTIAL_ENCRYPTION_KEY;
    else process.env.CREDENTIAL_ENCRYPTION_KEY = previousKey;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma?.$disconnect();
    await pool?.end();
  });

  it('stores the key encrypted and never shows it', async () => {
    const view = await feeds.upsert(ORG, USER, ITEM, LAYER, base);
    expect(view.hasSecret).toBe(true);
    expect(JSON.stringify(view)).not.toContain(SECRET);
    const raw = await pool.query<{ encrypted_secret: string; secret_iv: string }>(
      'SELECT encrypted_secret, secret_iv FROM feed_refresh WHERE item_id = $1',
      [ITEM],
    );
    expect(raw.rows[0]!.encrypted_secret).toMatch(/^v2\./);
    expect(JSON.stringify(raw.rows[0])).not.toContain(SECRET);
    // Saving again without a key keeps the stored one.
    const again = await feeds.upsert(ORG, USER, ITEM, LAYER, { ...base, secret: undefined });
    expect(again.hasSecret).toBe(true);
  });

  it('will not send a stored key to a different origin', async () => {
    await feeds.upsert(ORG, USER, ITEM, LAYER, base);
    const moved = { ...base, secret: undefined, url: 'https://elsewhere.example.test/feed.geojson' };
    await expect(feeds.upsert(ORG, USER, ITEM, LAYER, moved)).rejects.toThrow(/different site/);
    // Typing the key again, or clearing it, is allowed.
    await expect(feeds.upsert(ORG, USER, ITEM, LAYER, { ...moved, secret: 'fresh' })).resolves.toBeTruthy();
    const cleared = await feeds.upsert(ORG, USER, ITEM, LAYER, { ...moved, secret: null, authPlacement: null });
    expect(cleared.hasSecret).toBe(false);
    // Put the shared feed back as the other tests expect it.
    await feeds.upsert(ORG, USER, ITEM, LAYER, base);
  });

  it('adds the features of the first run, sending the key as a header', async () => {
    body = gj([['a', 1], ['b', 2], ['c', 3]]);
    const { result, stored } = await run();
    expect(result).toMatchObject({ status: 'ok', added: 3, updated: 0, removed: 0 });
    expect(hits.at(-1)!.key).toBe(SECRET);
    expect(await live()).toEqual([{ id: 'a', level: 1 }, { id: 'b', level: 2 }, { id: 'c', level: 3 }]);
    expect(stored.failureCount).toBe(0);
    expect(stored.lastStatus).toBe('ok');
  });

  it('writes nothing, and leaves no history, when the feed has not changed', async () => {
    const before = { obs: await observations(), cursor: await cursor() };
    const { result } = await run();
    expect(result).toMatchObject({ status: 'ok', added: 0, updated: 0, removed: 0, unchanged: 3 });
    expect({ obs: await observations(), cursor: await cursor() }).toEqual(before);
  });

  it('updates what changed, adds what is new and removes what dropped out', async () => {
    body = gj([['a', 1], ['b', 20], ['d', 4]]);
    const { result } = await run();
    expect(result).toMatchObject({ status: 'ok', added: 1, updated: 1, removed: 1, unchanged: 1 });
    expect(await live()).toEqual([{ id: 'a', level: 1 }, { id: 'b', level: 20 }, { id: 'd', level: 4 }]);
  });

  it('skips a refresh that would remove too much and leaves the layer as it was', async () => {
    const before = await live();
    body = gj([['a', 1]]);
    const { result, stored } = await run();
    expect(result.status).toBe('skipped');
    expect(result.error).toMatch(/remove 2 of 3/);
    expect(await live()).toEqual(before);
    expect(stored.failureCount).toBe(1);
  });

  it('never wipes the layer for an empty response', async () => {
    const before = await live();
    body = gj([]);
    const { result } = await run();
    expect(result.status).toBe('skipped');
    expect(result.error).toMatch(/returned no features/);
    expect(await live()).toEqual(before);
  });

  it('never wipes the layer for a broken response or a server error', async () => {
    const before = await live();
    body = '<html>maintenance</html>';
    expect((await run()).result.status).toBe('failed');
    body = '';
    status = 503;
    const { result } = await run();
    status = 200;
    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/503/);
    expect(await live()).toEqual(before);
  });

  it('tells the owner once after three failures in a row, and backs off', async () => {
    // Two failures are already recorded by the runs above (skipped, skipped, failed, failed = 4).
    const row = await prisma.feedRefresh.findFirstOrThrow({ where: { itemId: ITEM } });
    expect(row.failureCount).toBeGreaterThanOrEqual(3);
    await prisma.feedRefresh.update({ where: { id: row.id }, data: { failureCount: 2, ownerNotifiedAt: null, nextRunAt: new Date(0) } });
    body = '<html>down</html>';
    const claimed = await feeds.claimDue(5);
    expect(claimed.map((c) => c.id)).toEqual([row.id]);
    await runner.runClaimed(claimed[0]!);
    expect(notified).toHaveLength(1);
    expect(notified[0]).toMatchObject({ userId: USER, type: 'feed_refresh_failing' });
    expect(JSON.stringify(notified[0])).not.toContain(SECRET);
    const after = await prisma.feedRefresh.findFirstOrThrow({ where: { id: row.id } });
    expect(after.failureCount).toBe(3);
    expect(after.ownerNotifiedAt).not.toBeNull();
    expect(after.runningSince).toBeNull();
    // Third failure: the next try is later than one interval.
    expect(after.nextRunAt.getTime() - Date.now()).toBeGreaterThan(61 * 60_000);
    // A fourth does not send a second notice.
    await prisma.feedRefresh.update({ where: { id: row.id }, data: { nextRunAt: new Date(0) } });
    await runner.runClaimed((await feeds.claimDue(5))[0]!);
    expect(notified).toHaveLength(1);
  });

  it('recovers: a good run clears the failures and the notice', async () => {
    body = gj([['a', 1], ['b', 20], ['d', 4]]);
    const { result, stored } = await run();
    expect(result.status).toBe('ok');
    expect(stored.failureCount).toBe(0);
    expect(stored.ownerNotifiedAt).toBeNull();
  });

  it('leaves out rows that do not fit the layer and keeps their stored features', async () => {
    body = JSON.stringify({
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', geometry: { type: 'Point', coordinates: [1, 2] }, properties: { id: 'a', level: 1 } },
        { type: 'Feature', geometry: { type: 'Point', coordinates: [1, 2] }, properties: { id: 'b', level: 'high' } },
        { type: 'Feature', geometry: { type: 'Point', coordinates: [1, 2] }, properties: { id: 'd', level: 4 } },
      ],
    });
    const { result } = await run();
    expect(result.status).toBe('ok');
    expect(result.removed).toBe(0);
    expect(result.note).toMatch(/1 rows left out/);
    expect((await live()).map((f) => f.id)).toEqual(['a', 'b', 'd']);
  });

  it('claims nothing while a run is in progress, and one feed per organization', async () => {
    const other = await feeds.upsert(ORG_B, USER_B, ITEM_B, LAYER, { ...base, secret: 'k2' });
    expect(other.hasSecret).toBe(true);
    await prisma.feedRefresh.updateMany({ data: { nextRunAt: new Date(0), runningSince: null } });
    const first = await feeds.claimDue(5);
    expect(first.map((r) => r.orgId).sort()).toEqual([ORG, ORG_B].sort());
    expect(await feeds.claimDue(5)).toEqual([]);
    await prisma.feedRefresh.updateMany({ data: { runningSince: null } });
  });

  it('does not claim a feed that is switched off', async () => {
    await prisma.feedRefresh.updateMany({ data: { nextRunAt: new Date(0), runningSince: null, enabled: false } });
    expect(await feeds.claimDue(5)).toEqual([]);
    await prisma.feedRefresh.updateMany({ data: { enabled: true } });
  });

  it('replace mode swaps the whole layer, and does nothing when nothing changed', async () => {
    await feeds.upsert(ORG, USER, ITEM, LAYER, { ...base, mode: 'replace', keyField: null, removeMissing: false, secret: undefined });
    body = gj([['x', 1], ['y', 2], ['z', 3]]);
    const first = await run();
    expect(first.result).toMatchObject({ status: 'ok', added: 3, removed: 3 });
    expect((await live()).map((f) => f.id)).toEqual(['x', 'y', 'z']);
    const before = { obs: await observations(), cursor: await cursor() };
    const second = await run();
    expect(second.result).toMatchObject({ status: 'ok', added: 0, removed: 0, unchanged: 3 });
    expect({ obs: await observations(), cursor: await cursor() }).toEqual(before);
  });

  it('keeps one organization out of the other', async () => {
    // The second org's layer holds none of the first org's rows.
    const all = await features.readAllFeatures(ITEM_B, LAYER, 1000);
    expect(all).toEqual([]);
    const count = await pool.query('SELECT count(*)::int AS n FROM feed_refresh WHERE org_id = $1', [ORG_B]);
    expect(count.rows[0].n).toBe(1);
  });

  it('removes the feed with its layer', async () => {
    await pool.query('DELETE FROM item WHERE id = $1', [ITEM_B]);
    const left = await pool.query('SELECT count(*)::int AS n FROM feed_refresh WHERE item_id = $1', [ITEM_B]);
    expect(left.rows[0].n).toBe(0);
  });

  it('pauses the feed and tells the owner and admins when the person who set it up can no longer change the layer', async () => {
    await feeds.upsert(ORG, USER, ITEM, LAYER, base);
    const BOSS = '40000000-0000-4000-8000-0000000000aa';
    await pool.query(
      `INSERT INTO "user" (id, org_id, username, email, full_name, org_role) VALUES ($1, $2, 'boss', 'boss@example.test', 'boss', 'admin')`,
      [BOSS, ORG],
    );
    try {
      for (const [role, disabled] of [['contributor', false], ['admin', true]] as const) {
        await pool.query(`UPDATE item SET owner_id = $1 WHERE id = $2`, [BOSS, ITEM]);
        await pool.query(`UPDATE "user" SET org_role = $1::"OrgRole", disabled_at = $2 WHERE id = $3`, [
          role,
          disabled ? new Date() : null,
          USER,
        ]);
        await pool.query(`UPDATE feed_refresh SET enabled = true, failure_count = 0 WHERE item_id = $1`, [ITEM]);
        notified.length = 0;
        hits = [];
        body = gj([['zz', 9]]);
        const row = await prisma.feedRefresh.findFirstOrThrow({ where: { itemId: ITEM, layerId: LAYER } });
        await runner.runClaimed(row);
        const after = await prisma.feedRefresh.findFirstOrThrow({ where: { itemId: ITEM, layerId: LAYER } });
        expect(after.enabled).toBe(false);
        expect(after.lastStatus).toBe('failed');
        expect(after.lastError).toMatch(/paused/);
        expect(hits).toHaveLength(0);
        expect(notified.map((n) => n.userId)).toEqual([BOSS]);
        expect(await live()).not.toContainEqual({ id: 'zz', level: 9 });
      }
      // An admin saves the paused feed again: it now runs as them and works.
      await pool.query(`UPDATE item SET owner_id = $1 WHERE id = $2`, [BOSS, ITEM]);
      await pool.query(`UPDATE "user" SET org_role = 'contributor', disabled_at = NULL WHERE id = $1`, [USER]);
      const resaved = await feeds.upsert(ORG, BOSS, ITEM, LAYER, { ...base, secret: undefined, removeMissing: false });
      expect(resaved.enabled).toBe(true);
      notified.length = 0;
      hits = [];
      const again = await prisma.feedRefresh.findFirstOrThrow({ where: { itemId: ITEM, layerId: LAYER } });
      expect(again.createdBy).toBe(BOSS);
      await runner.runClaimed(again);
      const ran = await prisma.feedRefresh.findFirstOrThrow({ where: { itemId: ITEM, layerId: LAYER } });
      expect(ran.enabled).toBe(true);
      expect(ran.lastStatus).toBe('ok');
      expect(await live()).toContainEqual({ id: 'zz', level: 9 });
    } finally {
      await pool.query(`UPDATE item SET owner_id = $1 WHERE id = $2`, [USER, ITEM]);
      await pool.query(`UPDATE "user" SET org_role = 'admin', disabled_at = NULL WHERE id = $1`, [USER]);
      await pool.query(`DELETE FROM "user" WHERE id = $1`, [BOSS]);
      notified.length = 0;
      hits = [];
      await feeds.upsert(ORG, USER, ITEM, LAYER, base);
    }
  });
});
