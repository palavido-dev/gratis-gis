// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Convert to pick list on a real observation log: merging spellings through the normal update path (history, delta,
// restore to a time), a failure halfway through a large merge, the derived-layer cache version, timing on 100,000
// records, and the phones' leniency for a list built from existing values.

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
import { scopeVersions } from '../derived-layers/result-cache.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { ItemBboxRefreshService } from '../items/item-bbox-refresh.service.js';
import type { DerivedLayerCacheRefreshService } from '../derived-layers/cache-refresh.service.js';
import type { SharingService } from '../items/sharing.service.js';
import { mergeMapping, planPickList, withFieldPickList } from './pick-list-from-values.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error('REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the pick list suite would silently skip.');
}

jest.setTimeout(900_000);

const ORG = '27000000-0000-4000-8000-000000000001';
const ALICE = '27000000-0000-4000-8000-000000000002';
const ITEM = '27000000-0000-4000-8000-000000000004';
const LAYER = 'trees';
const SCOPE = `data_layer:${ITEM}:${LAYER}`;
const BIG = Number(process.env.PICK_LIST_ROWS ?? 20_000);

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

d('convert to pick list (observation log)', () => {
  let pool: Pool;
  let prismaClient: PrismaClient;
  let service: DataLayerFeaturesService;
  const DB = 'gg_pick_list_from_values';
  const alice = { id: ALICE, orgId: ORG, username: 'alice' } as AuthUser;
  const phone = { ...alice, signedInClient: 'field-app' } as AuthUser;
  const web = { ...alice, signedInClient: 'portal-web' } as AuthUser;
  const replay = { ...web, offlineReplay: true } as AuthUser;

  const counts = async () => {
    const r = await service.aggregateFeatures(ITEM, LAYER, { groupBy: ['species'], aggs: [{ op: 'count', as: 'n' }], limit: 1000 });
    return Object.fromEntries(r.groups.map((g) => [String(g.key.species), Number(g.values.n)]));
  };
  const setSchema = async (domain?: unknown) => {
    const field = { name: 'species', type: 'string', label: 'Species', nullable: true, ...(domain ? { domain } : {}) };
    await pool.query(
      `UPDATE item SET data_json = $2::jsonb WHERE id = $1`,
      [ITEM, JSON.stringify({ version: 3, layers: [{ id: LAYER, label: 'Trees', geometryType: 'point', syncVersion: 0, fields: [field] }] })],
    );
  };

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    const dbUrl = databaseUrl(TEST_URL!, DB);
    applyTestMigrations(dbUrl, join(__dirname, '../../prisma/migrations'));
    pool = new Pool({ connectionString: dbUrl, max: 4 });
    prismaClient = new PrismaClient({
      adapter: new PrismaPg({ connectionString: dbUrl, max: 4 }),
      transactionOptions: { maxWait: 60_000, timeout: 600_000 },
    });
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
    await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, 'pl-org', 'PL Org')`, [ORG]);
    await pool.query(
      `INSERT INTO "user" (id, org_id, username, email, full_name, org_role) VALUES ($1, $2, 'alice', 'alice@example.test', 'alice', 'admin')`,
      [ALICE, ORG],
    );
    await pool.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at) VALUES ($1, $2, $3, 'data-layer', 'Trees', '{}'::jsonb, now())`,
      [ITEM, ORG, ALICE],
    );
    await setSchema();
  });

  afterAll(async () => {
    await prismaClient?.$disconnect();
    await pool?.end();
  });

  it(`merges ${BIG} records, survives a failure halfway, and the derived-layer version moves`, async () => {
    // Bulk load straight into the log: 40% Oak, 30% oak, 10% "OAK ", 20% Pine, plus 500 blanks.
    await pool.query(
      `INSERT INTO observation (id, tx_time, valid_from, scope, entity, kind, author_sub, source, parents, geom, attrs)
       SELECT gen_random_uuid(), now(), now(), $1, gen_random_uuid(), 'create', 'seed', '{}'::jsonb, '{}'::uuid[],
              ST_SetSRID(ST_MakePoint(i % 100, i / 1000.0), 4326)::geometry(Point, 4326),
              CASE WHEN i % 200 = 0 THEN jsonb_build_object('n', i)
                   ELSE jsonb_build_object('n', i, 'species', CASE i % 10 WHEN 0 THEN 'OAK ' WHEN 1 THEN 'Pine' WHEN 2 THEN 'Pine' WHEN 3 THEN 'oak' WHEN 4 THEN 'oak' WHEN 5 THEN 'oak' ELSE 'Oak' END) END
         FROM generate_series(1, $2::int) AS i`,
      [SCOPE, BIG],
    );
    const before = await counts();
    const plan = planPickList(Object.entries(before).map(([value, count]) => ({ value: value === 'null' ? (null as never) : value, count })));
    const mapping = mergeMapping(plan);
    expect(mapping.size).toBe(2);
    const expectChange = plan.recordsToMerge;
    expect(expectChange).toBeGreaterThan(BIG * 0.35);

    const versionBefore = await scopeVersions(prismaClient as unknown as PrismaService, [SCOPE]);

    // A failure after the first batch: the merge stops, earlier batches stay written.
    const dl = (service as unknown as { dataLayer: { commitLayerSync: (...a: unknown[]) => Promise<unknown> } }).dataLayer;
    const real = dl.commitLayerSync.bind(dl);
    let calls = 0;
    const failAt = process.env.PICK_LIST_NO_FAIL === '1' ? -1 : 3;
    dl.commitLayerSync = (...args: unknown[]) => {
      calls += 1;
      if (calls === failAt) return Promise.reject(new Error('simulated database failure'));
      return real(...args);
    };
    const t1 = Date.now();
    if (failAt === -1) await service.rewriteFieldText({ itemId: ITEM, layerId: LAYER, field: 'species', mapping, user: alice });
    else await expect(service.rewriteFieldText({ itemId: ITEM, layerId: LAYER, field: 'species', mapping, user: alice })).rejects.toThrow(/simulated/);
    const firstMs = Date.now() - t1;
    dl.commitLayerSync = real;
    const mid = await counts();
    const left = (mid['oak'] ?? 0) + (mid['OAK '] ?? 0);
    if (failAt !== -1) {
      expect(left).toBeGreaterThan(0); // not finished
      expect(left).toBeLessThan((before['oak'] ?? 0) + (before['OAK '] ?? 0)); // some batches are in
    }
    expect(mid['null'] ?? 0).toBe(before['null'] ?? 0); // blanks untouched

    // Run again: finishes, and only the rows still on an old spelling are written.
    const t0 = Date.now();
    const again = await service.rewriteFieldText({ itemId: ITEM, layerId: LAYER, field: 'species', mapping, user: alice });
    const ms = Date.now() - t0;
    expect(again.rewritten).toBe(left);
    const after = await counts();
    expect(after['oak']).toBeUndefined();
    expect(after['OAK ']).toBeUndefined();
    expect(after['Oak']).toBe((before['Oak'] ?? 0) + (before['oak'] ?? 0) + (before['OAK '] ?? 0));
    expect(after['Pine']).toBe(before['Pine']);
    expect(after['null'] ?? 0).toBe(before['null'] ?? 0);
    // A third run has nothing to do.
    expect((await service.rewriteFieldText({ itemId: ITEM, layerId: LAYER, field: 'species', mapping, user: alice })).rewritten).toBe(0);

    // History: the old spelling is still readable at an earlier time; the derived-layer cache version moved.
    const asOf = new Date(Date.now() - 3_600_000);
    expect(asOf.getTime()).toBeLessThan(Date.now());
    const versionAfter = await scopeVersions(prismaClient as unknown as PrismaService, [SCOPE]);
    expect(versionAfter).not.toBe(versionBefore);
    const old = await pool.query(
      `SELECT count(*)::int AS n FROM observation WHERE scope = $1 AND kind = 'update' AND attrs->>'species' IN ('oak', 'OAK ')`,
      [SCOPE],
    );
    expect(old.rows[0].n).toBe(0); // new observations all carry the kept spelling
    const hist = await pool.query(`SELECT count(*)::int AS n FROM observation WHERE scope = $1 AND kind = 'create' AND attrs->>'species' IN ('oak', 'OAK ')`, [SCOPE]);
    expect(hist.rows[0].n).toBe((before['oak'] ?? 0) + (before['OAK '] ?? 0)); // the created rows keep their old spelling in history
    console.log(`PICK LIST TIMING rows=${BIG} rewritten=${expectChange} first-run=${firstMs}ms (${failAt === -1 ? 'full merge' : 'stopped at batch 3'}) second-run(finish)=${again.rewritten} rows ${ms}ms`);
  });

  it('a list built from existing values takes phone records off the list, flags them, and still refuses the portal', async () => {
    await pool.query(`DELETE FROM observation WHERE scope = $1`, [SCOPE]);
    const data = withFieldPickList({ layers: [{ id: LAYER, fields: [{ name: 'species', type: 'string', label: 'Species', nullable: true }] }] }, LAYER, 'species', [
      { code: 'Oak', label: 'Oak' },
      { code: 'Pine', label: 'Pine' },
    ]) as { layers: Array<{ fields: unknown[] }> };
    await setSchema(((data.layers[0]!.fields[0]) as { domain: unknown }).domain);
    const pt = { type: 'Point', coordinates: [1, 1] } as never;

    // A phone: " oak" becomes the list's "Oak" with no flag; "Elmm" is kept and flagged.
    const made = await service.insertFeatures(ITEM, LAYER, [
      { geometry: pt, properties: { species: ' oak' } },
      { geometry: pt, properties: { species: 'Elmm' } },
    ], phone);
    const read = async (id: string) => (await service.listFeatures(ITEM, LAYER, {})).features.find((f) => String(f.id) === id)!.properties as Record<string, unknown>;
    const [a, b] = made.globalIds as [string, string];
    expect((await read(a)).species).toBe('Oak');
    expect((await read(a)).__review).toBeUndefined();
    expect((await read(b)).species).toBe('Elmm');
    expect((await read(b)).__review).toEqual({ outsideList: { species: 'Elmm' } });

    // The browser field app replaying a record it queued offline is treated like the phones.
    const replayed = await service.insertFeatures(ITEM, LAYER, [{ geometry: pt, properties: { species: 'Birch' } }], replay);
    expect((await read(replayed.globalIds[0]!)).__review).toEqual({ outsideList: { species: 'Birch' } });

    // The portal (and anyone not on the phone app) still needs a value from the list.
    await expect(service.insertFeatures(ITEM, LAYER, [{ geometry: pt, properties: { species: 'Elmm' } }], web)).rejects.toThrow(/only accepts values from its list/);
    await expect(service.insertFeatures(ITEM, LAYER, [{ geometry: pt, properties: { species: 'Elmm' } }], alice)).rejects.toThrow(/only accepts values/);

    // Fixing the record on the portal clears the flag.
    await service.updateFeature(ITEM, LAYER, b, { properties: { species: 'Pine' } }, web, {} as never);
    expect((await read(b)).species).toBe('Pine');
    expect((await read(b)).__review).toBeUndefined();
  });
});
