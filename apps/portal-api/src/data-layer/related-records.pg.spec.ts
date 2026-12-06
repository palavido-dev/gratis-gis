// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Related records against a real observation log: the parent key
// check finds live parents (and not deleted ones), and a confirmed
// parent delete retires the parent and its related records, and
// theirs, in one transaction.

import { join } from 'node:path';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

import type { AuthUser, AuthSyncService } from '../auth/auth-sync.service.js';
import { DataLayerFeaturesService } from './features.service.js';
import { DataLayerEngine } from '../engine/data-layer.js';
import { EngineService } from '../engine/engine.service.js';
import { TileCacheService } from '../engine/tile-cache.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { ItemBboxRefreshService } from '../items/item-bbox-refresh.service.js';
import type { DerivedLayerCacheRefreshService } from '../derived-layers/cache-refresh.service.js';
import type { SharingService } from '../items/sharing.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error('REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the related records suite would silently skip.');
}

jest.setTimeout(180_000);

const ORG = '26000000-0000-4000-8000-000000000001';
const ALICE = '26000000-0000-4000-8000-000000000002';
const BOB = '26000000-0000-4000-8000-000000000003';
const ITEM = '26000000-0000-4000-8000-000000000004';
const SITES = 'sites';
const VISITS = 'visits';
const BOTTLES = 'bottles';

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

const point = (x: number) => ({ type: 'Point', coordinates: [x, 1] }) as never;

d('related records (observation log)', () => {
  let pool: Pool;
  let prismaClient: PrismaClient;
  let service: DataLayerFeaturesService;
  const DB = 'gg_related_records';
  const alice = { id: ALICE, orgId: ORG, username: 'alice' } as AuthUser;
  const bob = { id: BOB, orgId: ORG, username: 'bob' } as AuthUser;
  /** Bob's reach on related tables when his share covers his own rows only. */
  const bobOwnRows = async () => ({ canWrite: true, shareScope: { ownRowsOnly: { userId: BOB } } });

  async function ids(layer: string): Promise<string[]> {
    const fc = await service.listFeatures(ITEM, layer, {});
    return fc.features.map((f) => String(f.id)).sort();
  }

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    const dbUrl = databaseUrl(TEST_URL!, DB);
    applyTestMigrations(dbUrl, join(__dirname, '../../prisma/migrations'));
    pool = new Pool({ connectionString: dbUrl, max: 4 });
    prismaClient = new PrismaClient({ adapter: new PrismaPg({ connectionString: dbUrl, max: 4 }) });
    const prisma = prismaClient as unknown as PrismaService;
    const engine = new DataLayerEngine(new EngineService(prisma), prisma, new TileCacheService());
    service = new DataLayerFeaturesService(
      prisma,
      { notifySourceWrite: async () => undefined } as unknown as DerivedLayerCacheRefreshService,
      engine,
      { noteFeatureWrite: () => undefined } as unknown as ItemBboxRefreshService,
      { visibleWhere: () => ({}) } as unknown as SharingService,
      { principalForUserId: async () => null } as unknown as AuthSyncService,
    );
    await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, 'rel-org', 'Rel Org')`, [ORG]);
    await pool.query(
      `INSERT INTO "user" (id, org_id, username, email, full_name, org_role) VALUES ($1, $2, 'alice', 'alice@example.test', 'alice', 'admin')`,
      [ALICE, ORG],
    );
    await pool.query(
      `INSERT INTO "user" (id, org_id, username, email, full_name, org_role) VALUES ($1, $2, 'bob', 'bob@example.test', 'bob', 'contributor')`,
      [BOB, ORG],
    );
    const f = (name: string) => [{ name, type: 'string', label: name, nullable: true }];
    await pool.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at)
       VALUES ($1, $2, $3, 'data-layer', 'Stormwater', $4::jsonb, now())`,
      [
        ITEM,
        ORG,
        ALICE,
        JSON.stringify({
          version: 3,
          layers: [
            { id: SITES, label: 'Sites', geometryType: 'point', syncVersion: 0, fields: f('name') },
            { id: VISITS, label: 'Sampling visits', recordName: 'Sampling visit', geometryType: null, parentLayerId: SITES, parentFkColumn: 'site_id', syncVersion: 0, fields: f('notes') },
            { id: BOTTLES, label: 'Bottles', geometryType: null, parentLayerId: VISITS, parentFkColumn: 'visit_id', syncVersion: 0, fields: f('code') },
          ],
        }),
      ],
    );
  });

  afterAll(async () => {
    await prismaClient?.$disconnect();
    await pool?.end();
  });

  it('checks keys against live parents, and a deleted parent no longer counts', async () => {
    const sites = await service.insertFeatures(ITEM, SITES, [
      { geometry: point(1), properties: { name: 'SW-03' } },
      { geometry: point(2), properties: { name: 'SW-04' } },
    ], alice);
    const [s1, s2] = sites.globalIds as [string, string];
    await service.insertFeatures(ITEM, VISITS, [{ properties: { site_id: s1, notes: 'dry' } }], alice);
    await service.deleteFeature(ITEM, SITES, s2, alice);
    await expect(
      service.insertFeatures(ITEM, VISITS, [{ properties: { site_id: s2, notes: 'late' } }], alice),
    ).rejects.toMatchObject({ response: { code: 'RELATED_PARENT_MISSING' } });
  });

  it('a confirmed delete retires the parent, its visits and their bottles together', async () => {
    const site = (await service.insertFeatures(ITEM, SITES, [{ geometry: point(5), properties: { name: 'SW-09' } }], alice)).globalIds[0]!;
    const visits = (await service.insertFeatures(ITEM, VISITS, [
      { properties: { site_id: site, notes: 'a' } },
      { properties: { site_id: site, notes: 'b' } },
    ], alice)).globalIds;
    const bottle = (await service.insertFeatures(ITEM, BOTTLES, [{ properties: { visit_id: visits[0], code: 'A1' } }], alice)).globalIds[0]!;
    const otherVisits = await ids(VISITS);

    await expect(service.deleteFeature(ITEM, SITES, site, alice)).rejects.toMatchObject({
      response: { code: 'RELATED_RECORDS_EXIST', related: [
        expect.objectContaining({ layerId: VISITS, count: 2 }),
        expect.objectContaining({ layerId: BOTTLES, count: 1 }),
      ] },
    });
    expect(await ids(SITES)).toContain(site);

    await service.deleteFeature(ITEM, SITES, site, alice, { deleteRelated: true });
    expect(await ids(SITES)).not.toContain(site);
    expect(await ids(VISITS)).toEqual(otherVisits.filter((v) => !visits.includes(v)));
    expect(await ids(BOTTLES)).not.toContain(bottle);
  });

  it('stores keys lowercase without braces, so an ArcGIS-style key still finds its records', async () => {
    const site = (await service.insertFeatures(ITEM, SITES, [{ geometry: point(7), properties: { name: 'SW-11' } }], alice)).globalIds[0]!;
    const braced = `{${site.toUpperCase()}}`;
    const visit = (await service.insertFeatures(ITEM, VISITS, [{ properties: { site_id: braced, notes: 'x' } }], alice)).globalIds[0]!;
    const fc = await service.listFeatures(ITEM, VISITS, { entity: visit });
    expect(fc.features[0]?.properties.site_id).toBe(site);
    await expect(service.deleteFeature(ITEM, SITES, site, alice)).rejects.toMatchObject({
      response: { code: 'RELATED_RECORDS_EXIST', related: [expect.objectContaining({ layerId: VISITS, count: 1 })] },
    });
    await service.deleteFeature(ITEM, SITES, site, alice, { deleteRelated: true });
    expect(await ids(VISITS)).not.toContain(visit);
  });

  it('cascades only within the caller\'s reach, and refuses when someone else\'s records hang off the parent', async () => {
    const site = (await service.insertFeatures(ITEM, SITES, [{ geometry: point(8), properties: { name: 'SW-12' } }], bob)).globalIds[0]!;
    const mine = (await service.insertFeatures(ITEM, VISITS, [{ properties: { site_id: site, notes: 'bob' } }], bob)).globalIds[0]!;
    const theirs = (await service.insertFeatures(ITEM, VISITS, [{ properties: { site_id: site, notes: 'alice' } }], alice)).globalIds[0]!;

    const dry = (await service.deleteFeature(ITEM, SITES, site, bob, { checkOnly: true, cascadeScopeFor: bobOwnRows })) as {
      related?: Array<{ layerId: string; count: number; othersCount?: number }>;
    };
    expect(dry.related).toEqual([expect.objectContaining({ layerId: VISITS, count: 2, othersCount: 1 })]);
    await expect(
      service.deleteFeature(ITEM, SITES, site, bob, { deleteRelated: true, cascadeScopeFor: bobOwnRows }),
    ).rejects.toMatchObject({ response: { code: 'RELATED_RECORDS_EXIST', canConfirm: false } });
    // A table the caller cannot edit at all counts every record as someone else's.
    await expect(
      service.deleteFeature(ITEM, SITES, site, bob, { deleteRelated: true, cascadeScopeFor: async () => ({ canWrite: false }) }),
    ).rejects.toMatchObject({ response: { related: [expect.objectContaining({ count: 2, othersCount: 2 })] } });
    expect(await ids(SITES)).toContain(site);
    expect(await ids(VISITS)).toEqual(expect.arrayContaining([mine, theirs]));

    // applyEdits plans the same refusal.
    const plan = await service.prepareEditBatch(ITEM, SITES, bob, { adds: [], updates: [], deletes: [site] }, {
      cascadeScopeFor: bobOwnRows,
    });
    expect(plan.deletes[0]).toMatchObject({ ok: false, code: 1000 });

    // Once Alice's visit is gone, Bob's own cascade goes through.
    await service.deleteFeature(ITEM, VISITS, theirs, alice);
    await service.deleteFeature(ITEM, SITES, site, bob, { deleteRelated: true, cascadeScopeFor: bobOwnRows });
    expect(await ids(SITES)).not.toContain(site);
    expect(await ids(VISITS)).not.toContain(mine);
  });
});
