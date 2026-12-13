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
import { AssistantEditService, tuning } from './assistant-edit.service.js';
import { AssistantEditWorker } from './assistant-edit.worker.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error('REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the assistant edit suite would silently skip.');
}

jest.setTimeout(180_000);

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

d('assistant bulk edit engine', () => {
  let pool: Pool;
  let prismaClient: PrismaClient;
  let features: DataLayerFeaturesService;
  let svc: AssistantEditService;
  const DB = 'gg_assistant_edit';
  const alice = { id: ALICE, orgId: ORG, username: 'alice' } as AuthUser;
  const mallory = { id: MALLORY, orgId: OTHER_ORG, username: 'mallory' } as AuthUser;
  let ids: string[] = [];
  let rowScope = 'all';
  const ITEM2 = '26000000-0000-4000-8000-000000000005';
  let ids2: string[] = [];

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
      get: async (_u: unknown, id: string = ITEM) => {
        const r = await pool.query('SELECT org_id, type, title, data_json, updated_at FROM item WHERE id = $1', [id]);
        const row = r.rows[0]!;
        return { id, orgId: row.org_id, type: 'data_layer', title: row.title, data: row.data_json, updatedAt: row.updated_at, shares: [] };
      },
      update: async (_u: unknown, id: string, input: { data: unknown }) => {
        await pool.query('UPDATE item SET data_json = $2::jsonb, updated_at = now() WHERE id = $1', [id, JSON.stringify(input.data)]);
      },
      assertCanEditData: async () => undefined,
      assertLayerEditingEnabled: () => undefined,
    } as unknown as ItemsService;
    const sharing = {
      featureScopeFor: async (u: AuthUser) => ({ geoLimit: null, rowScope, userId: u.id }),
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
          layers: [{ id: PTS, geometryType: 'point', assistantEdit: 'review', syncVersion: 0, fields: [{ name: 'n', type: 'number', label: 'N', nullable: true }] }],
        }),
      ],
    );
    const rows = Array.from({ length: 12 }, (_, i) => ({ geometry: point(i), properties: { n: i + 1 } }));
    ids = ((await features.insertFeatures(ITEM, PTS, rows, alice)).globalIds as string[]).slice();
    await pool.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at) VALUES ($1, $2, $3, 'data-layer', 'Second', $4::jsonb, now())`,
      [
        ITEM2,
        ORG,
        ALICE,
        JSON.stringify({
          version: 3,
          layers: [
            {
              id: PTS,
              geometryType: 'point',
              assistantEdit: 'review',
              syncVersion: 0,
              fields: [
                { name: 'n', type: 'number', label: 'N', nullable: true },
                { name: 'out', type: 'number', label: 'Out', nullable: true },
              ],
            },
          ],
        }),
      ],
    );
    ids2 = ((await features.insertFeatures(ITEM2, PTS, rows, alice)).globalIds as string[]).slice();
    tuning.chunkRows = 5;
  });

  afterAll(async () => {
    tuning.chunkRows = 5_000;
    await prismaClient?.$disconnect();
    await pool?.end();
  });

  it('adds a field, then plans, applies and undoes a calculation across chunks', async () => {
    const addPlan = await svc.plan(alice, { itemId: ITEM, layerKey: PTS, operation: { kind: 'add_field', field: { name: 'doubled', type: 'number' } } });
    await svc.apply(alice, addPlan.batchId, addPlan.planHash);
    expect(await layerFields()).toContain('doubled');

    const op = { kind: 'calculate_field' as const, field: 'doubled', expression: '{{n}} * 2', outputType: 'number' as const };
    const plan = await svc.plan(alice, { itemId: ITEM, layerKey: PTS, operation: op });
    expect(plan.counts).toMatchObject({ matched: 12, willChange: 12, willFill: 12, willOverwrite: 0, errors: 0 });

    // Someone edits one row after the plan: it must be skipped, not overwritten.
    const edited = ids[3]!;
    await features.updateFeature(ITEM, PTS, edited, { properties: { n: 100 } }, alice, {});

    const done = await svc.apply(alice, plan.batchId, plan.planHash);
    expect(done.status).toBe('partial');
    expect((done.counts as { apply: Record<string, number> }).apply).toMatchObject({ applied: 11, skippedEdited: 1, journaled: 11 });
    const after = await current();
    expect(after.get(edited)).toMatchObject({ n: 100 });
    expect(after.get(edited)!['doubled']).toBeUndefined();
    expect(after.get(ids[0]!)).toMatchObject({ n: 1, doubled: 2 });

    // Re-running a finished batch's rows is a no-op (resume skips journaled rows).
    // A live worker (fresh heartbeat) keeps the batch: a second apply is refused, not run twice.
    await pool.query(`UPDATE assistant_edit_batch SET status = 'running', heartbeat_at = now() WHERE id = $1`, [plan.batchId]);
    await expect(svc.apply(alice, plan.batchId, plan.planHash)).rejects.toThrow(/already being applied/);
    // A stopped worker (stale heartbeat) is taken over and resumes from the journal.
    await pool.query(`UPDATE assistant_edit_batch SET heartbeat_at = now() - interval '10 minutes' WHERE id = $1`, [plan.batchId]);
    const again = await svc.apply(alice, plan.batchId, plan.planHash);
    expect((again.counts as { apply: Record<string, number> }).apply).toMatchObject({ applied: 11, journaled: 11 });

    // A human edits one calculated row, then undo: that row is left alone, the rest restored.
    const humanEdited = ids[5]!;
    await features.updateFeature(ITEM, PTS, humanEdited, { properties: { doubled: 999 } }, alice, {});
    const undone = await svc.undo(alice, plan.batchId);
    expect(undone).toMatchObject({ restored: 10, skippedEdited: 1 });
    const restored = await current();
    expect(restored.get(humanEdited)).toMatchObject({ doubled: 999 });
    expect(restored.get(ids[0]!)!['doubled']).toBeUndefined();
    expect((await svc.get(alice, plan.batchId)).status).toBe('undone');
  });

  it('refuses an expression that names an unknown field or a protected field', async () => {
    await expect(
      svc.plan(alice, { itemId: ITEM, layerKey: PTS, operation: { kind: 'calculate_field', field: 'doubled', expression: '{{nope}} * 2', outputType: 'number' } }),
    ).rejects.toThrow(/nope/);
    await expect(
      svc.plan(alice, { itemId: ITEM, layerKey: PTS, operation: { kind: 'calculate_field', field: '_hidden', expression: '{{n}}', outputType: 'number' } }),
    ).rejects.toThrow(/system or protected|no field/);
  });

  it('keeps batches inside their own org and dedupes a repeated request id', async () => {
    const input = { itemId: ITEM, layerKey: PTS, operation: { kind: 'calculate_field' as const, field: 'doubled', expression: '{{n}}', outputType: 'number' as const }, grantId: '26000000-0000-4000-8000-0000000000aa', requestId: 'r1' };
    const plan = await svc.plan(alice, input);
    await expect(svc.get(mallory, plan.batchId)).rejects.toThrow(/not found/i);
    expect((await svc.plan(alice, input)).batchId).toBe(plan.batchId);
    const mine = await svc.list(alice);
    expect(mine.map((b) => b.batchId)).toContain(plan.batchId);
    expect((await svc.list(mallory)).map((b) => b.batchId)).not.toContain(plan.batchId);
    // Only the connection that made a plan can ask where it stands.
    expect((await svc.getForGrant(alice, input.grantId, plan.batchId)).batchId).toBe(plan.batchId);
    await expect(svc.getForGrant(alice, '26000000-0000-4000-8000-0000000000bb', plan.batchId)).rejects.toThrow(/not found/i);
    await expect(svc.getForGrant(mallory, input.grantId, plan.batchId)).rejects.toThrow(/not found/i);
    // Another person, in another org, cannot approve, stop or undo it either.
    await expect(svc.approve(mallory, plan.batchId, plan.planHash)).rejects.toThrow(/not found/i);
    await expect(svc.cancel(mallory, plan.batchId)).rejects.toThrow(/not found/i);
    await expect(svc.undo(mallory, plan.batchId)).rejects.toThrow(/not found/i);
  });

  it('refuses a requestId reused for another request, reports a lapsed plan as expired, and plans for review only', async () => {
    const grantId = '26000000-0000-4000-8000-0000000000cc';
    const op = { kind: 'calculate_field' as const, field: 'doubled', expression: '{{n}}', outputType: 'number' as const };
    const first = await svc.plan(alice, { itemId: ITEM, layerKey: PTS, operation: op, grantId, requestId: 'same' });
    await expect(
      svc.plan(alice, { itemId: ITEM, layerKey: PTS, operation: { kind: 'add_field', field: { name: 'zzz1', type: 'number' } }, grantId, requestId: 'same' }),
    ).rejects.toThrow(/different request/);
    expect((await svc.plan(alice, { itemId: ITEM, layerKey: PTS, operation: op, grantId, requestId: 'same' })).batchId).toBe(first.batchId);
    // Door plans are always for review: nothing here may be applied without the person.
    const row = (await pool.query(`SELECT mode FROM assistant_edit_batch WHERE id = $1`, [first.batchId])).rows[0];
    expect(row.mode).toBe('review');
    await pool.query(`UPDATE assistant_edit_batch SET expires_at = now() - interval '1 minute' WHERE id = $1`, [first.batchId]);
    expect((await svc.getForGrant(alice, grantId, first.batchId)).status).toBe('expired');
  });

  it('needs the layer owner to have allowed assistants, at plan, approve and run, but not for undo', async () => {
    await clearQueue();
    const set = (mode: string | null, bump: number) =>
      pool.query(
        mode === null
          ? `UPDATE item SET data_json = data_json #- '{layers,0,assistantEdit}', updated_at = now() + interval '${bump} seconds' WHERE id = $1`
          : `UPDATE item SET data_json = jsonb_set(data_json, '{layers,0,assistantEdit}', '"${mode}"'), updated_at = now() + interval '${bump} seconds' WHERE id = $1`,
        [ITEM2],
      );
    const op = { kind: 'update_where' as const, field: 'out', where: '{{n}} > 0', value: 7 };
    // Off (absent): the plan is refused with a message the assistant can pass on.
    await set(null, 20);
    await expect(svc.plan(alice, { itemId: ITEM2, layerKey: PTS, operation: op })).rejects.toThrow(/owner of this layer has not allowed/);
    // On: it plans, approves and runs.
    await set('review', 21);
    const plan = await svc.plan(alice, { itemId: ITEM2, layerKey: PTS, operation: op });
    // Switched off again before approval: refused at approve.
    await set('off', 22);
    await expect(svc.approve(alice, plan.batchId, plan.planHash)).rejects.toThrow(/owner of this layer has not allowed/);
    await set('review', 23);
    await svc.approve(alice, plan.batchId, plan.planHash);
    // Switched off while queued: the worker ends it, nothing is written.
    await set('off', 24);
    await runQueued();
    const ended = await svc.get(alice, plan.batchId);
    expect(['failed', 'partial']).toContain(ended.status);
    expect((await rowsOf(ITEM2)).get(ids2[0]!)).not.toMatchObject({ out: 7 });
    // Undo of an approved change still works with the layer closed.
    await set('review', 25);
    const plan2 = await svc.plan(alice, { itemId: ITEM2, layerKey: PTS, operation: op });
    await svc.approve(alice, plan2.batchId, plan2.planHash);
    await runQueued();
    await set('off', 26);
    await expect(svc.undo(alice, plan2.batchId)).resolves.toBeDefined();
    await set('review', 27);
  });

  it('refuses to add a field whose name was taken between the plan and the apply', async () => {
    const plan = await svc.plan(alice, { itemId: ITEM, layerKey: PTS, operation: { kind: 'add_field', field: { name: 'race', type: 'string' } } });
    await pool.query(
      `UPDATE item SET data_json = jsonb_set(data_json, '{layers,0,fields}', (data_json->'layers'->0->'fields') || '[{"name":"race","type":"string"}]'::jsonb), updated_at = now() + interval '1 second' WHERE id = $1`,
      [ITEM],
    );
    await expect(svc.apply(alice, plan.batchId, plan.planHash)).rejects.toThrow(/already has a field/);
    expect((await layerFields()).filter((n) => n === 'race')).toHaveLength(1);
  });

  it('undoes an added field only while it holds no values', async () => {
    const addPlan = await svc.plan(alice, { itemId: ITEM, layerKey: PTS, operation: { kind: 'add_field', field: { name: 'scratch', type: 'string' } } });
    await svc.apply(alice, addPlan.batchId, addPlan.planHash);
    await svc.undo(alice, addPlan.batchId);
    expect(await layerFields()).not.toContain('scratch');
  });

  it('maps values through the worker queue, updates where an expression holds, and cancels a queued batch', async () => {
    const addField = async (name: string, type: 'string' | 'boolean') => {
      const pl = await svc.plan(alice, { itemId: ITEM, layerKey: PTS, operation: { kind: 'add_field', field: { name, type } } });
      await svc.apply(alice, pl.batchId, pl.planHash);
    };
    await addField('grade', 'string');
    await addField('big', 'boolean');
    for (const [i, g] of ['A', 'A', 'A', 'A', 'B', 'B', 'B', 'B'].entries()) {
      await features.updateFeature(ITEM, PTS, ids[i]!, { properties: { grade: g } }, alice, {});
    }

    // Map values: only listed values change, the rest (and empty cells) are left alone.
    const map = await svc.plan(alice, { itemId: ITEM, layerKey: PTS, operation: { kind: 'map_values', field: 'grade', mapping: { A: 'Excellent', B: 'Good' } } });
    expect(map.counts).toMatchObject({ matched: 12, willChange: 8, willOverwrite: 8, errors: 0, nonEmptyInField: 8 });
    // R2: replacing every existing value asks once; the plan carries the flag and the R3 facts.
    expect(map.summary).toMatchObject({ confirmRequired: true, facts: { freeText: true, literalChars: 'ExcellentGood'.length, readsOtherLayer: false } });
    const queued = await svc.approve(alice, map.batchId, map.planHash);
    expect(queued.status).toBe('queued');
    const worker = new AssistantEditWorker(svc, { principalForUserId: async () => alice } as unknown as AuthSyncService);
    expect(await worker.tick()).toBe(true);
    expect(await worker.tick()).toBe(false);
    const ran = await svc.get(alice, map.batchId);
    expect(ran.status).toBe('applied');
    const after = await current();
    expect(after.get(ids[0]!)).toMatchObject({ grade: 'Excellent' });
    expect(after.get(ids[7]!)).toMatchObject({ grade: 'Good' });
    expect(after.get(ids[9]!)!['grade']).toBeUndefined();

    // Update where: a true/false expression picks the rows.
    const upd = await svc.plan(alice, { itemId: ITEM, layerKey: PTS, operation: { kind: 'update_where', field: 'big', where: '{{n}} > 5', value: true } });
    expect(upd.counts).toMatchObject({ willChange: 8, willFill: 8, nonEmptyInField: 0 });
    expect(upd.summary).toMatchObject({ confirmRequired: false });
    const updDone = await svc.apply(alice, upd.batchId, upd.planHash);
    expect(updDone.status).toBe('applied');
    expect([...(await current()).values()].filter((r) => r['big'] === true)).toHaveLength(8);
    await expect(
      svc.plan(alice, { itemId: ITEM, layerKey: PTS, operation: { kind: 'update_where', field: 'big', where: '{{nope}} > 5', value: true } }),
    ).rejects.toThrow(/nope/);

    // A queued batch can be cancelled before the worker takes it; the worker then has nothing to do.
    const again = await svc.plan(alice, { itemId: ITEM, layerKey: PTS, operation: { kind: 'map_values', field: 'grade', mapping: { Good: 'Fine' } } });
    await svc.approve(alice, again.batchId, again.planHash);
    expect((await svc.cancel(alice, again.batchId)).status).toBe('cancelled');
    expect(await worker.tick()).toBe(false);

    // A person who is gone ends their queued batch failed instead of running it.
    const gone = await svc.plan(alice, { itemId: ITEM, layerKey: PTS, operation: { kind: 'map_values', field: 'grade', mapping: { Good: 'Fine' } } });
    await svc.approve(alice, gone.batchId, gone.planHash);
    const orphaned = new AssistantEditWorker(svc, { principalForUserId: async () => null } as unknown as AuthSyncService);
    expect(await orphaned.tick()).toBe(true);
    expect((await svc.get(alice, gone.batchId)).status).toBe('failed');

    // Undo of the mapping restores the original values.
    await svc.undo(alice, map.batchId);
    expect((await current()).get(ids[0]!)).toMatchObject({ grade: 'A' });
  });

  const calc = { kind: 'calculate_field' as const, field: 'out', expression: '{{n}} * 2', outputType: 'number' as const };
  const live = async () => alice;
  async function queue(itemId: string, operation: Parameters<AssistantEditService['plan']>[1]['operation']) {
    const pl = await svc.plan(alice, { itemId, layerKey: PTS, operation });
    await svc.approve(alice, pl.batchId, pl.planHash);
    return pl;
  }
  async function clearQueue() {
    await pool.query(`UPDATE assistant_edit_batch SET status = 'failed' WHERE status IN ('queued', 'running')`);
  }

  it('fences a takeover: the worker that lost the batch stops without writing or finishing', async () => {
    await clearQueue();
    const pl = await queue(ITEM2, calc);
    const first = (await svc.claimNext())!;
    expect(first.id).toBe(pl.batchId);
    await pool.query(`UPDATE assistant_edit_batch SET heartbeat_at = now() - interval '10 minutes' WHERE id = $1`, [pl.batchId]);
    const second = (await svc.claimNext())!;
    expect(second.id).toBe(pl.batchId);
    expect(second.claimToken).not.toBe(first.claimToken);
    expect(second.runStartedAt!.getTime()).toBe(first.runStartedAt!.getTime());
    // The old worker wakes up: it stops at its first chunk. Nothing written, row untouched.
    const stale = await svc.runClaimed(first, live);
    expect(stale!.status).toBe('running');
    expect(await pool.query('SELECT 1 FROM assistant_edit_row WHERE batch_id = $1', [pl.batchId])).toHaveProperty('rowCount', 0);
    // A beat from the old holder does not count either.
    await pool.query(`UPDATE assistant_edit_batch SET heartbeat_at = now() - interval '10 minutes' WHERE id = $1`, [pl.batchId]);
    await svc.beat(first);
    expect((await pool.query('SELECT heartbeat_at < now() - interval \'5 minutes\' AS old FROM assistant_edit_batch WHERE id = $1', [pl.batchId])).rows[0].old).toBe(true);
    await pool.query(`UPDATE assistant_edit_batch SET heartbeat_at = now() WHERE id = $1`, [pl.batchId]);
    const done = (await svc.runClaimed(second, live))!;
    expect(done.status).toBe('applied');
    expect((done.counts as { apply: Record<string, number> }).apply).toMatchObject({ applied: 12, journaled: 12 });
  });

  it('stops a cancelled batch before its first chunk, and a run past the time limit', async () => {
    await clearQueue();
    const upd = { kind: 'update_where' as const, field: 'out', where: '{{n}} > 0', value: 1 };
    const a = await queue(ITEM2, upd);
    const claimedA = (await svc.claimNext())!;
    await svc.cancel(alice, a.batchId);
    const cancelled = (await svc.runClaimed(claimedA, live))!;
    expect(cancelled.status).toBe('cancelled');
    expect((await pool.query('SELECT count(*)::int AS n FROM assistant_edit_row WHERE batch_id = $1', [a.batchId])).rows[0].n).toBe(0);

    const b = await queue(ITEM2, upd);
    const claimedB = (await svc.claimNext())!;
    await pool.query(`UPDATE assistant_edit_batch SET run_started_at = now() - interval '7 hours' WHERE id = $1`, [b.batchId]);
    const late = (await svc.runClaimed({ ...claimedB, runStartedAt: new Date(Date.now() - 7 * 3_600_000) }, live))!;
    expect(late.status).toBe('partial');
    expect(late.error).toMatch(/longer than the time allowed/);
    expect((await pool.query('SELECT count(*)::int AS n FROM assistant_edit_row WHERE batch_id = $1', [b.batchId])).rows[0].n).toBe(0);
  });

  it('ends a queued batch whose person is disabled or lost write access, and stops a run when rights go mid-way', async () => {
    await clearQueue();
    const upd = { kind: 'update_where' as const, field: 'out', where: '{{n}} > 0', value: 2 };
    const worker = new AssistantEditWorker(svc, { principalForUserId: async () => alice } as unknown as AuthSyncService);

    const a = await queue(ITEM2, upd);
    await pool.query(`UPDATE "user" SET disabled_at = now() WHERE id = $1`, [ALICE]);
    expect(await worker.tick()).toBe(true);
    await pool.query(`UPDATE "user" SET disabled_at = NULL WHERE id = $1`, [ALICE]);
    const gone = await svc.get(alice, a.batchId);
    expect(gone.status).toBe('failed');
    expect(gone.error).toMatch(/can no longer run/);

    const b = await queue(ITEM2, upd);
    rowScope = 'own';
    expect(await worker.tick()).toBe(true);
    rowScope = 'all';
    expect((await svc.get(alice, b.batchId)).status).toBe('failed');

    // Rights lost during a run: the next check stops it, rows written so far stay journaled.
    const c = await queue(ITEM2, upd);
    const claimed = (await svc.claimNext())!;
    tuning.recheckMs = 0;
    let asked = 0;
    const out = (await svc.runClaimed(claimed, async () => (++asked > 2 ? null : alice)))!;
    tuning.recheckMs = 3 * 60 * 1000;
    expect(out.status).toBe('partial');
    expect(out.error).toMatch(/can no longer run/);
    expect((await pool.query('SELECT count(*)::int AS n FROM assistant_edit_row WHERE batch_id = $1', [c.batchId])).rows[0].n).toBeGreaterThan(0);
    expect((await pool.query('SELECT count(*)::int AS n FROM assistant_edit_row WHERE batch_id = $1', [c.batchId])).rows[0].n).toBeLessThan(12);
  });

  it('takes the plan instant under the item lock, so a write in flight is seen by the plan', async () => {
    await clearQueue();
    const holder = await pool.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM item WHERE id = $1 FOR UPDATE', [ITEM2]);
    let settled = false;
    const planning = svc.plan(alice, { itemId: ITEM2, layerKey: PTS, operation: calc }).then((v) => {
      settled = true;
      return v;
    });
    await new Promise((r) => setTimeout(r, 400));
    expect(settled).toBe(false);
    const releasedAt = Date.now();
    await holder.query('COMMIT');
    holder.release();
    const plan = await planning;
    const at = (await pool.query('SELECT plan_as_of FROM assistant_edit_batch WHERE id = $1', [plan.batchId])).rows[0].plan_as_of as Date;
    expect(at.getTime()).toBeGreaterThanOrEqual(releasedAt - 5);
  });

  it('serves orgs in turn and skips a batch whose layer is busy instead of stalling behind it', async () => {
    await clearQueue();
    const x = await queue(ITEM, { kind: 'update_where', field: 'grade', where: '{{n}} > 1000', value: 'x' });
    const claimedX = (await svc.claimNext())!;
    expect(claimedX.id).toBe(x.batchId); // X is now running with a fresh heartbeat on ITEM
    const a = await queue(ITEM, { kind: 'update_where', field: 'grade', where: '{{n}} > 2000', value: 'x' });
    const b = await queue(ITEM2, { kind: 'update_where', field: 'out', where: '{{n}} > 3000', value: 1 });
    const next = (await svc.claimNext())!;
    expect(next.id).toBe(b.batchId); // A is older but its layer is busy
    expect((await svc.get(alice, a.batchId)).status).toBe('queued');
    await clearQueue();
  });

  async function rowsOf(item: string) {
    const fc = await features.listFeatures(item, PTS, {});
    return new Map(fc.features.map((f) => [String(f.id), f.properties as Record<string, unknown>]));
  }
  const runQueued = async () => {
    const worker = new AssistantEditWorker(svc, { principalForUserId: async () => alice } as unknown as AuthSyncService);
    expect(await worker.tick()).toBe(true);
  };

  it('updates named rows: unknown ids are counted, an edited row is skipped, undo restores the rest', async () => {
    await clearQueue();
    const target = [ids2[0]!, ids2[1]!, ids2[2]!, ids2[3]!];
    const missing = '26000000-0000-4000-8000-0000000000ee';
    const plan = await svc.plan(alice, { itemId: ITEM2, layerKey: PTS, operation: { kind: 'update_rows', ids: [...target, missing], set: { out: 99 } } });
    expect(plan.counts).toMatchObject({ requested: 5, matched: 4, notFound: 1, willChange: 4, errors: 0 });
    expect(plan.summary).toMatchObject({ confirmRequired: false });
    const before = await rowsOf(ITEM2);
    await features.updateFeature(ITEM2, PTS, target[1]!, { properties: { n: 50 } }, alice, {});
    await svc.approve(alice, plan.batchId, plan.planHash);
    await runQueued();
    const done = await svc.get(alice, plan.batchId);
    expect(done.status).toBe('partial');
    expect((done.counts as { apply: Record<string, number> }).apply).toMatchObject({ applied: 3, skippedEdited: 1, notFound: 1 });
    const after = await rowsOf(ITEM2);
    expect(after.get(target[0]!)).toMatchObject({ out: 99 });
    expect(after.get(target[1]!)).toMatchObject({ n: 50, out: before.get(target[1]!)!['out'] });
    await svc.undo(alice, plan.batchId);
    const restored = await rowsOf(ITEM2);
    expect(restored.get(target[0]!)!['out']).toEqual(before.get(target[0]!)!['out']);
  });

  it('refuses what a row edit may not do: unknown or protected fields, blanks without allowClearing, values the field cannot hold', async () => {
    const ids = [ids2[4]!];
    await expect(svc.plan(alice, { itemId: ITEM2, layerKey: PTS, operation: { kind: 'update_rows', ids, set: { nope: 1 } } })).rejects.toThrow(/no field called "nope"/);
    await expect(svc.plan(alice, { itemId: ITEM2, layerKey: PTS, operation: { kind: 'update_rows', ids, set: { _hidden: 1 } } })).rejects.toThrow(/system or protected/);
    await expect(svc.plan(alice, { itemId: ITEM2, layerKey: PTS, operation: { kind: 'update_rows', ids, set: { out: null } } })).rejects.toThrow(/allowClearing/);
    await expect(svc.plan(alice, { itemId: ITEM2, layerKey: PTS, operation: { kind: 'update_rows', ids: ['not-an-id'], set: { out: 1 } } })).rejects.toThrow(/not a feature id/);
    const bad = await svc.plan(alice, { itemId: ITEM2, layerKey: PTS, operation: { kind: 'update_rows', ids, set: { out: 'abc' } } });
    expect(bad.counts).toMatchObject({ errors: 1, willChange: 0 });
    const clear = await svc.plan(alice, { itemId: ITEM2, layerKey: PTS, operation: { kind: 'update_rows', ids, set: { out: null }, allowClearing: true } });
    expect(clear.summary).toMatchObject({ confirmRequired: true });
  });

  it('adds rows with fixed ids, writes each once across a resume, and undoes by deleting them', async () => {
    await clearQueue();
    const base = Object.keys(Object.fromEntries(await rowsOf(ITEM2))).length;
    await expect(
      svc.plan(alice, { itemId: ITEM2, layerKey: PTS, operation: { kind: 'add_rows', features: [{ properties: { n: 'x' }, geometry: point(1) }] } }),
    ).rejects.toThrow(/not valid/);
    const plan = await svc.plan(alice, {
      itemId: ITEM2,
      layerKey: PTS,
      operation: { kind: 'add_rows', features: [{ properties: { n: 100, out: 1 }, geometry: point(5) }, { properties: { n: 101 }, geometry: point(6) }] },
    });
    expect(plan.counts).toMatchObject({ requested: 2, willAdd: 2 });
    await expect(
      svc.plan(alice, { itemId: ITEM2, layerKey: PTS, operation: { kind: 'add_rows', features: [{ globalId: '26000000-0000-4000-8000-0000000000aa', properties: { n: 1 } }] } }),
    ).rejects.toThrow(/cannot choose ids/);
    await expect(
      svc.plan(alice, { itemId: ITEM2, layerKey: PTS, operation: { kind: 'add_rows', features: [{ properties: { n: 1 }, geometry: { type: 'Point', coordinates: [Number.NaN, 1] } as never }] } }),
    ).rejects.toThrow(/finite/);
    const stored = (await pool.query('SELECT operation FROM assistant_edit_batch WHERE id = $1', [plan.batchId])).rows[0].operation as { features: Array<{ globalId: string }> };
    expect(stored.features.every((f) => typeof f.globalId === 'string')).toBe(true);
    await svc.approve(alice, plan.batchId, plan.planHash);
    await runQueued();
    expect((await svc.get(alice, plan.batchId)).status).toBe('applied');
    expect((await rowsOf(ITEM2)).size).toBe(base + 2);
    // Run it again after a crash: the same ids are there already, nothing is written twice.
    await pool.query(`UPDATE assistant_edit_batch SET status = 'running', heartbeat_at = now() - interval '10 minutes' WHERE id = $1`, [plan.batchId]);
    await svc.apply(alice, plan.batchId, plan.planHash);
    expect((await rowsOf(ITEM2)).size).toBe(base + 2);
    await svc.undo(alice, plan.batchId);
    expect((await rowsOf(ITEM2)).size).toBe(base);
  });

  it('deletes named rows only with the plan marked for approval, and undo brings them back with their values', async () => {
    await clearQueue();
    const gone = [ids2[5]!, ids2[6]!];
    const before = await rowsOf(ITEM2);
    const plan = await svc.plan(alice, { itemId: ITEM2, layerKey: PTS, operation: { kind: 'delete_rows', ids: [...gone, '26000000-0000-4000-8000-0000000000ef'] } });
    expect(plan.counts).toMatchObject({ requested: 3, matched: 2, notFound: 1, willDelete: 2 });
    expect(plan.summary).toMatchObject({ confirmRequired: true });
    // The page tells the person that an undone delete makes them the creator.
    expect((plan as { undoRecreates?: boolean }).undoRecreates).toBe(true);
    await svc.approve(alice, plan.batchId, plan.planHash);
    await runQueued();
    const after = await rowsOf(ITEM2);
    expect(after.has(gone[0]!)).toBe(false);
    expect(after.has(gone[1]!)).toBe(false);
    const undone = await svc.undo(alice, plan.batchId);
    expect(undone).toMatchObject({ restored: 2, skippedEdited: 0 });
    const back = await rowsOf(ITEM2);
    expect(back.get(gone[0]!)).toMatchObject({ n: before.get(gone[0]!)!['n'] });
    // The journal keeps who made each deleted row and when.
    const kept = (await pool.query(`SELECT before FROM assistant_edit_row WHERE batch_id = $1 AND op = 'delete' LIMIT 1`, [plan.batchId])).rows[0].before as {
      _meta: { createdBy: string | null; createdAt: string | null };
    };
    expect(kept._meta.createdBy).toBe(ALICE);
    expect(kept._meta.createdAt).toBeTruthy();
  });

  it('asks once when an edit by id would replace most of a field on a small layer', async () => {
    const some = await svc.plan(alice, { itemId: ITEM2, layerKey: PTS, operation: { kind: 'update_rows', ids: ids2.slice(0, 2), set: { out: 777 } } });
    expect(some.summary).toMatchObject({ confirmRequired: false });
    const most = await svc.plan(alice, { itemId: ITEM2, layerKey: PTS, operation: { kind: 'update_rows', ids: ids2.slice(0, 10), set: { out: 777 } } });
    expect(most.summary).toMatchObject({ confirmRequired: true });
  });

  it('refuses to delete rows on a layer where people edit only their own rows', async () => {
    await pool.query(`UPDATE item SET data_json = jsonb_set(data_json, '{layers,0,editingPolicy}', '"own-rows-only"'), updated_at = now() + interval '2 seconds' WHERE id = $1`, [ITEM2]);
    try {
      await expect(
        svc.plan(alice, { itemId: ITEM2, layerKey: PTS, operation: { kind: 'delete_rows', ids: [ids2[7]!] } }),
      ).rejects.toThrow(/only their own rows/);
    } finally {
      await pool.query(`UPDATE item SET data_json = data_json #- '{layers,0,editingPolicy}', updated_at = now() + interval '3 seconds' WHERE id = $1`, [ITEM2]);
    }
  });

  it('keeps a parent that has related records: not deleted by a plan, and not removed by the undo of an add', async () => {
    await clearQueue();
    await pool.query(
      `UPDATE item SET data_json = jsonb_set(data_json, '{layers}', (data_json->'layers') || $2::jsonb), updated_at = now() + interval '4 seconds' WHERE id = $1`,
      [ITEM2, JSON.stringify([{ id: 'kids', geometryType: null, parentLayerId: PTS, parentFkColumn: 'pts_id', syncVersion: 0, fields: [{ name: 'note', type: 'string', label: 'Note', nullable: true }] }])],
    );
    const plan = await svc.plan(alice, { itemId: ITEM2, layerKey: PTS, operation: { kind: 'add_rows', features: [{ properties: { n: 500 }, geometry: point(9) }] } });
    await svc.approve(alice, plan.batchId, plan.planHash);
    await runQueued();
    const added = (await pool.query(`SELECT entity FROM assistant_edit_row WHERE batch_id = $1`, [plan.batchId])).rows[0].entity as string;
    await features.insertFeatures(ITEM2, 'kids', [{ properties: { note: 'hello', pts_id: added } }], alice);
    // A plan to delete the parent is refused while it has a child.
    await expect(
      svc.plan(alice, { itemId: ITEM2, layerKey: PTS, operation: { kind: 'delete_rows', ids: [added] } }),
    ).rejects.toThrow(/related records/);
    // Undoing the add leaves it alone, and counts it.
    const undone = await svc.undo(alice, plan.batchId);
    expect(undone).toMatchObject({ restored: 0, skippedRelated: 1 });
    expect((await rowsOf(ITEM2)).has(added)).toBe(true);
  });
});
