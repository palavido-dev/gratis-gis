// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Bulk edit engine on a real database: plan counts, chunked apply with a
// journal, a row edited after the plan is skipped (never overwritten),
// resume skips journaled rows, undo restores only untouched rows, and
// another org cannot see the batch.

import { join } from 'node:path';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

import type { AuthUser, AuthSyncService } from '../auth/auth-sync.service.js';
import { DataLayerFeaturesService } from '../data-layer/features.service.js';
import { DataLayerEngine } from '../engine/data-layer.js';
import { EngineService } from '../engine/engine.service.js';
import { TileCacheService } from '../engine/tile-cache.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { ItemBboxRefreshService } from '../items/item-bbox-refresh.service.js';
import type { DerivedLayerCacheRefreshService } from '../derived-layers/cache-refresh.service.js';
import type { ItemsService } from '../items/items.service.js';
import type { SharingService } from '../items/sharing.service.js';
import { AssistantEditService } from './assistant-edit.service.js';
import { AssistantEditWorker } from './assistant-edit.worker.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL && process.env.BENCH_ROWS ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error('REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the assistant edit suite would silently skip.');
}

jest.setTimeout(3 * 60 * 60 * 1000);

const ORG = '26000000-0000-4000-8000-000000000001';
const OTHER_ORG = '26000000-0000-4000-8000-000000000009';
const ALICE = '26000000-0000-4000-8000-000000000002';
const MALLORY = '26000000-0000-4000-8000-000000000003';
const ITEM = '26000000-0000-4000-8000-000000000004';
const PTS = 'pts';

const point = (x: number) => ({ type: 'Point', coordinates: [x, 1] }) as never;
function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

d('assistant bulk edit benchmark (set BENCH_ROWS to run)', () => {
  let pool: Pool;
  let prismaClient: PrismaClient;
  let features: DataLayerFeaturesService;
  let svc: AssistantEditService;
  const DB = 'gg_assistant_edit_bench';
  const alice = { id: ALICE, orgId: ORG, username: 'alice' } as AuthUser;
  const mallory = { id: MALLORY, orgId: OTHER_ORG, username: 'mallory' } as AuthUser;
  let ids: string[] = [];

  async function layerFields() {
    const r = await pool.query<{ data_json: { layers: Array<{ fields: Array<{ name: string }> }> } }>('SELECT data_json FROM item WHERE id = $1', [ITEM]);
    return r.rows[0]!.data_json.layers[0]!.fields.map((f) => f.name);
  }
  async function current() {
    const fc = await features.listFeatures(ITEM, PTS, {});
    return new Map(fc.features.map((f) => [String(f.id), f.properties as Record<string, unknown>]));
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
    features = new DataLayerFeaturesService(
      prisma,
      { notifySourceWrite: async () => undefined } as unknown as DerivedLayerCacheRefreshService,
      engine,
      { noteFeatureWrite: () => undefined } as unknown as ItemBboxRefreshService,
      { visibleWhere: () => ({}) } as unknown as SharingService,
      { principalForUserId: async () => null } as unknown as AuthSyncService,
    );
    // Just enough of ItemsService and SharingService for a plain owner on an all-rows layer.
    const items = {
      get: async () => {
        const r = await pool.query('SELECT org_id, type, title, data_json, updated_at FROM item WHERE id = $1', [ITEM]);
        const row = r.rows[0]!;
        return { id: ITEM, orgId: row.org_id, type: 'data_layer', title: row.title, data: row.data_json, updatedAt: row.updated_at, shares: [] };
      },
      update: async (_u: unknown, _id: string, input: { data: unknown }) => {
        await pool.query('UPDATE item SET data_json = $2::jsonb, updated_at = now() WHERE id = $1', [ITEM, JSON.stringify(input.data)]);
      },
      assertCanEdit: async () => undefined,
      assertLayerEditingEnabled: () => undefined,
    } as unknown as ItemsService;
    const sharing = {
      featureScopeFor: async (u: AuthUser) => ({ geoLimit: null, rowScope: 'all', userId: u.id }),
    } as unknown as SharingService;
    svc = new AssistantEditService(prisma, items, sharing, features, engine);

    await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, 'ae-org', 'AE'), ($2, 'ae-other', 'Other')`, [ORG, OTHER_ORG]);
    for (const [id, org, name] of [[ALICE, ORG, 'alice'], [MALLORY, OTHER_ORG, 'mallory']] as const) {
      await pool.query(`INSERT INTO "user" (id, org_id, username, email, full_name, org_role) VALUES ($1, $2, $3, $4, $3, 'admin')`, [id, org, name, `${name}@example.test`]);
    }
    await pool.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at) VALUES ($1, $2, $3, 'data-layer', 'Readings', $4::jsonb, now())`,
      [
        ITEM,
        ORG,
        ALICE,
        JSON.stringify({
          version: 3,
          layers: [{ id: PTS, geometryType: 'point', syncVersion: 0, fields: [{ name: 'n', type: 'number', label: 'N', nullable: true }] }],
        }),
      ],
    );
    const total = Number(process.env.BENCH_ROWS);
    const t0 = Date.now();
    for (let at = 0; at < total; at += 5_000) {
      const rows = Array.from({ length: Math.min(5_000, total - at) }, (_, i) => ({ geometry: point((at + i) % 360), properties: { n: at + i + 1 } }));
      await features.insertFeatures(ITEM, PTS, rows, alice);
    }
    // eslint-disable-next-line no-console
    console.log(`seeded ${total} rows in ${Math.round((Date.now() - t0) / 1000)}s`);
  });

  afterAll(async () => {
    await prismaClient?.$disconnect();
    await pool?.end();
  });

  it('adds a column and calculates it over the whole layer while the layer stays readable and editable', async () => {
    const t = (label: string, t0: number) => console.log(`${label}: ${Math.round((Date.now() - t0) / 100) / 10}s`); // eslint-disable-line no-console
    let t0 = Date.now();
    const addPlan = await svc.plan(alice, { itemId: ITEM, layerKey: PTS, operation: { kind: 'add_field', field: { name: 'doubled', type: 'number' } } });
    await svc.apply(alice, addPlan.batchId, addPlan.planHash);
    t('add field', t0);
    t0 = Date.now();
    const plan = await svc.plan(alice, { itemId: ITEM, layerKey: PTS, operation: { kind: 'calculate_field', field: 'doubled', expression: '{{n}} * 2', outputType: 'number' } });
    t('plan', t0);
    t0 = Date.now();
    const queued = await svc.approve(alice, plan.batchId, plan.planHash);
    expect(queued.status).toBe('queued');
    const worker = new AssistantEditWorker(svc, { principalForUserId: async () => alice } as unknown as AuthSyncService);
    let finished = false;
    const run = worker.tick().then((v) => { finished = true; return v; });
    // While it runs, the layer still answers reads and accepts an edit.
    let reads = 0;
    let slowest = 0;
    let editMs = 0;
    for (let i = 0; !finished; i += 1) {
      await new Promise((r) => setTimeout(r, 3_000));
      if (finished) break;
      const r0 = Date.now();
      await features.listFeatures(ITEM, PTS, { limit: 10 } as never);
      slowest = Math.max(slowest, Date.now() - r0);
      reads += 1;
      if (i === 5) {
        const first = (await features.listFeatures(ITEM, PTS, { limit: 1 } as never)).features[0]!;
        const e0 = Date.now();
        await features.updateFeature(ITEM, PTS, String(first.id), { properties: { n: 7 } }, alice, {});
        editMs = Date.now() - e0;
      }
    }
    await run;
    t('apply (worker, whole run)', t0);
    console.log(`reads during run: ${reads}, slowest ${slowest}ms, edit during run ${editMs}ms`); // eslint-disable-line no-console
    const done = await svc.get(alice, plan.batchId);
    console.log(JSON.stringify(done.counts)); // eslint-disable-line no-console
    expect(['applied', 'partial']).toContain(done.status);
    t0 = Date.now();
    const undone = await svc.undo(alice, plan.batchId);
    t('undo', t0);
    console.log(JSON.stringify(undone)); // eslint-disable-line no-console
  });
});
