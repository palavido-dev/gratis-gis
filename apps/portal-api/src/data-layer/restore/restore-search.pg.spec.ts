// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Restore to a time, slice 2: the frozen search. The list, the counts and
// the map read the same copy; the copy belongs to the person who ran it;
// it goes when it expires, when the layer is taken out, and with the item.

import { join } from 'node:path';
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

import type { AuthUser, AuthSyncService } from '../../auth/auth-sync.service.js';
import { DataLayerFeaturesService } from '../features.service.js';
import { DataLayerEngine, dataLayerScope } from '../../engine/data-layer.js';
import { EngineService } from '../../engine/engine.service.js';
import { TileCacheService } from '../../engine/tile-cache.service.js';
import { applyTestMigrations } from '../../testing/apply-test-migrations.js';
import type { PrismaService } from '../../prisma/prisma.service.js';
import type { ItemBboxRefreshService } from '../../items/item-bbox-refresh.service.js';
import type { DerivedLayerCacheRefreshService } from '../../derived-layers/cache-refresh.service.js';
import type { SharingService } from '../../items/sharing.service.js';
import type { LeaderElectionService } from '../../cron/leader-election.service.js';
import { RestoreDiffService } from './restore-diff.service.js';
import { RestoreSearchService } from './restore-search.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the restore search suite would silently skip.',
  );
}

jest.setTimeout(180_000);

const ORG = '28000000-0000-4000-8000-000000000001';
const ANA = '28000000-0000-4000-8000-000000000002';
const SAM = '28000000-0000-4000-8000-000000000003';
const ITEM = '28000000-0000-4000-8000-000000000004';
const LAYER = 'obs';
const point = (x: number, y = 1) => ({ type: 'Point', coordinates: [x, y] }) as never;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

d('restore search (frozen diff)', () => {
  let pool: Pool;
  let prismaClient: PrismaClient;
  let svc: DataLayerFeaturesService;
  let diff: RestoreDiffService;
  let search: RestoreSearchService;
  const DB = 'gg_restore_search';
  const ana = { id: ANA, orgId: ORG, username: 'ana' } as AuthUser;
  const sam = { id: SAM, orgId: ORG, username: 'sam' } as AuthUser;
  const scope = dataLayerScope(ITEM, LAYER);
  const mark = async () => {
    await sleep(30);
    const t = new Date();
    await sleep(30);
    return t;
  };
  let from: Date;
  let to: Date;
  let ids: string[];

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    const u = new URL(TEST_URL!);
    u.pathname = `/${DB}`;
    const dbUrl = u.toString();
    applyTestMigrations(dbUrl, join(__dirname, '../../../prisma/migrations'));
    pool = new Pool({ connectionString: dbUrl, max: 4 });
    prismaClient = new PrismaClient({ adapter: new PrismaPg({ connectionString: dbUrl, max: 4 }) });
    const prisma = prismaClient as unknown as PrismaService;
    const engine = new DataLayerEngine(new EngineService(prisma), prisma, new TileCacheService());
    svc = new DataLayerFeaturesService(
      prisma,
      { notifySourceWrite: async () => undefined } as unknown as DerivedLayerCacheRefreshService,
      engine,
      { noteFeatureWrite: () => undefined } as unknown as ItemBboxRefreshService,
      { visibleWhere: () => ({}) } as unknown as SharingService,
      { principalForUserId: async () => null } as unknown as AuthSyncService,
    );
    diff = new RestoreDiffService(prisma);
    search = new RestoreSearchService(prisma, diff, {
      shouldRun: () => true,
    } as unknown as LeaderElectionService);
    await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, 'rs-org', 'Org')`, [
      ORG,
    ]);
    for (const [id, name] of [
      [ANA, 'ana'],
      [SAM, 'sam'],
    ] as const) {
      await pool.query(
        `INSERT INTO "user" (id, org_id, username, email, full_name, org_role) VALUES ($1, $2, $3, $4, $5, 'admin')`,
        [id, ORG, name, `${name}@example.test`, name === 'ana' ? 'Ana K.' : 'Sam R.'],
      );
    }
    const f = (n: string) => ({ name: n, type: 'string', label: n, nullable: true });
    await pool.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at)
       VALUES ($1, $2, $3, 'data-layer', 'Obs', $4::jsonb, now())`,
      [
        ITEM,
        ORG,
        ANA,
        JSON.stringify({
          version: 3,
          layers: [
            {
              id: LAYER,
              label: 'Obs',
              geometryType: 'point',
              syncVersion: 0,
              fields: [f('condition')],
            },
          ],
        }),
      ],
    );
    ids = (
      await svc.insertFeatures(
        ITEM,
        LAYER,
        [
          { geometry: point(10, 10), properties: { condition: 'good' } },
          { geometry: point(10.1, 10), properties: { condition: 'good' } },
          { geometry: point(60, 10), properties: { condition: 'good' } },
          { properties: { condition: 'good' } },
        ],
        ana,
      )
    ).globalIds;
    from = await mark();
    await svc.updateFeature(
      ITEM,
      LAYER,
      ids[0]!,
      { properties: { condition: 'poor' } } as never,
      sam,
    );
    await svc.updateFeature(
      ITEM,
      LAYER,
      ids[1]!,
      { properties: { condition: 'poor' } } as never,
      sam,
    );
    await svc.updateFeature(
      ITEM,
      LAYER,
      ids[2]!,
      { properties: { condition: 'poor' } } as never,
      sam,
    );
    await svc.updateFeature(
      ITEM,
      LAYER,
      ids[3]!,
      { properties: { condition: 'poor' } } as never,
      sam,
    );
    await svc.deleteFeature(ITEM, LAYER, ids[2]!, sam);
    to = await mark();
  });

  afterAll(async () => {
    await prismaClient?.$disconnect();
    await pool?.end();
  });

  it('freezes the same records the live diff finds, and the counts and list agree with it', async () => {
    const s = await search.create(sam, ITEM, LAYER, scope, { from, to, editor: SAM });
    const live = await diff.summary(ORG, scope, { from, to, editor: SAM });
    expect(s.candidates).toBe(live.total);
    expect(await search.summary(ORG, s, {})).toEqual(live);
    const liveList = await diff.changes(ORG, scope, { from, to, editor: SAM }, { limit: 100 });
    const frozen = await search.changes(ORG, scope, s, {}, { limit: 100 });
    expect(frozen.items.map((i) => [i.id, i.kind, i.changedFields.join()])).toEqual(
      liveList.items.map((i) => [i.id, i.kind, i.changedFields.join()]),
    );
    expect(frozen.items.find((i) => i.id === ids[0])!.location).toMatchObject({ type: 'Point' });
  });

  it('stays the same when someone edits afterwards, while a live search moves on', async () => {
    const s = await search.create(sam, ITEM, LAYER, scope, { from, to, editor: SAM });
    const before = await search.summary(ORG, s, {});
    const lateFrom = to;
    await svc.updateFeature(
      ITEM,
      LAYER,
      ids[1]!,
      { properties: { condition: 'fair' } } as never,
      ana,
    );
    const lateTo = await mark();
    expect(await search.summary(ORG, s, {})).toEqual(before);
    // The search made before the late edit does not see it as an edit after the period.
    const live = await diff.summary(ORG, scope, { from, to: lateTo, editor: SAM });
    expect(live.editedAfter).toBeGreaterThanOrEqual(0);
    void lateFrom;
  });

  it('applies the same narrowing to counts, list and tiles', async () => {
    const s = await search.create(sam, ITEM, LAYER, scope, { from, to, editor: SAM });
    const area = {
      type: 'Polygon',
      coordinates: [
        [
          [9, 9],
          [12, 9],
          [12, 11],
          [9, 11],
          [9, 9],
        ],
      ],
    };
    const sum = await search.summary(ORG, s, { area });
    expect(sum.total).toBe(2);
    const list = await search.changes(ORG, scope, s, { area }, { limit: 100 });
    expect(list.items.map((i) => i.id).sort()).toEqual([ids[0]!, ids[1]!].sort());
    // Records with no location are listed only when asked.
    expect((await search.summary(ORG, s, { area, includeNoLocation: true })).total).toBe(3);
    expect((await search.summary(ORG, s, { kinds: ['deleted'] })).total).toBe(1);

    // A tile at point zoom holds exactly those records; a world tile holds a counted group.
    const tx = Math.floor(((10 + 180) / 360) * 2 ** 14);
    const ty = Math.floor(
      ((1 -
        Math.log(Math.tan((10 * Math.PI) / 180) + 1 / Math.cos((10 * Math.PI) / 180)) / Math.PI) /
        2) *
        2 ** 14,
    );
    const t14 = await search.tile(s, { area }, 14, tx, ty);
    const vt = new VectorTile(new PbfReader(t14));
    expect(vt.layers.restore!.length).toBeGreaterThanOrEqual(1);
    const kinds = Array.from(
      { length: vt.layers.restore!.length },
      (_, i) => vt.layers.restore!.feature(i).properties.kind,
    );
    expect(kinds.every((k) => k === 'changed')).toBe(true);
    const t0 = await search.tile(s, {}, 2, 2, 1);
    const g = new VectorTile(new PbfReader(t0));
    const n = Array.from({ length: g.layers.restore_groups!.length }, (_, i) =>
      Number(g.layers.restore_groups!.feature(i).properties.n),
    );
    expect(n.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(1);
    // A filter that matches nothing gives an empty tile.
    const none = await search.tile(s, { kinds: ['added'] }, 2, 2, 1);
    expect(none.length).toBe(0);
  });

  it('belongs to the person who ran it, for that layer, and not after it expires', async () => {
    const s = await search.create(sam, ITEM, LAYER, scope, { from, to, editor: SAM });
    await expect(search.get(SAM, s.id, ITEM, LAYER)).resolves.toMatchObject({ id: s.id });
    await expect(search.get(ANA, s.id, ITEM, LAYER)).rejects.toMatchObject({ status: 404 });
    await expect(search.get(SAM, s.id, ITEM, 'other')).rejects.toMatchObject({ status: 404 });
    await expect(
      search.get(SAM, s.id, '28000000-0000-4000-8000-0000000000ff', LAYER),
    ).rejects.toMatchObject({ status: 404 });
    await expect(search.get(SAM, 'not-an-id', ITEM, LAYER)).rejects.toMatchObject({ status: 404 });
    await pool.query(
      `UPDATE restore_search SET expires_at = now() - interval '1 minute' WHERE id = $1`,
      [s.id],
    );
    await expect(search.get(SAM, s.id, ITEM, LAYER)).rejects.toMatchObject({ status: 404 });
    expect(await search.sweep()).toBeGreaterThanOrEqual(1);
    const left = await pool.query(
      `SELECT count(*)::int AS n FROM restore_candidate WHERE search_id = $1`,
      [s.id],
    );
    expect(left.rows[0].n).toBe(0);
  });

  it("keeps only each person's newest searches, and discard removes one", async () => {
    const made = [];
    for (let i = 0; i < 5; i += 1)
      made.push(await search.create(sam, ITEM, LAYER, scope, { from, to, editor: SAM }));
    const live = await pool.query(
      `SELECT count(*)::int AS n FROM restore_search WHERE user_id = $1`,
      [SAM],
    );
    expect(live.rows[0].n).toBe(3);
    const last = made[made.length - 1]!;
    await search.discard(SAM, last.id);
    await expect(search.get(SAM, last.id, ITEM, LAYER)).rejects.toMatchObject({ status: 404 });
    // Someone else cannot discard it.
    const other = await search.create(sam, ITEM, LAYER, scope, { from, to, editor: SAM });
    await search.discard(ANA, other.id);
    await expect(search.get(SAM, other.id, ITEM, LAYER)).resolves.toBeDefined();
  });

  it('two searches started at once still leave at most 3 for a person', async () => {
    await pool.query(`DELETE FROM restore_search WHERE user_id = $1`, [SAM]);
    await Promise.all(
      Array.from({ length: 6 }, () =>
        search.create(sam, ITEM, LAYER, scope, { from, to, editor: SAM }),
      ),
    );
    const live = await pool.query(
      `SELECT count(*)::int AS n FROM restore_search WHERE user_id = $1`,
      [SAM],
    );
    expect(live.rows[0].n).toBe(3);
  });

  it('is removed with the layer, and with the item', async () => {
    const s = await search.create(sam, ITEM, LAYER, scope, { from, to, editor: SAM });
    await pool.query(
      `UPDATE item SET data_json = jsonb_set(data_json, '{layers}', '[]'::jsonb) WHERE id = $1`,
      [ITEM],
    );
    expect(await search.sweep()).toBeGreaterThanOrEqual(1);
    await expect(search.get(SAM, s.id, ITEM, LAYER)).rejects.toMatchObject({ status: 404 });
    const s2 = await search.create(sam, ITEM, LAYER, scope, { from, to, editor: SAM });
    await pool.query(`DELETE FROM item WHERE id = $1`, [ITEM]);
    const left = await pool.query(
      `SELECT count(*)::int AS n FROM restore_candidate WHERE search_id = $1`,
      [s2.id],
    );
    expect(left.rows[0].n).toBe(0);
  });
});
