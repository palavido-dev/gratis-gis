// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The move state route against a real item row: the steps persist on the layer, the refusals are 409s,
// and nothing else on the item changes.

import { join } from 'node:path';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

import type { AuthUser } from '../auth/auth-sync.service.js';
import type { ItemsService } from '../items/items.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import { MoveStateController } from './move-state.controller.js';
import { endRepeatOnPhoneRead } from './move-repeat-db.js';
import { carryLayerSyncVersionsFrom, dropServerOwnedLayerKeys } from '../items/item-data-lock.js';
import { isOpenToOthers } from './move-start-check.js';
import { MoveExposureWarningService } from './move-exposure-warning.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error('REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the move state suite would silently skip.');
}

jest.setTimeout(120_000);

const ORG = '22000000-0000-4000-8000-000000000001';
const USER = '22000000-0000-4000-8000-000000000002';
const ITEM = '22000000-0000-4000-8000-000000000003';
const JOB = '22000000-0000-4000-8000-0000000000a1';
const OTHER = '22000000-0000-4000-8000-000000000009';

d('move state route', () => {
  let pool: Pool;
  let prismaClient: PrismaClient;
  let controller: MoveStateController;
  let allowed = true;
  let audited: Array<Record<string, unknown>> = [];
  const dbUrl = (() => {
    const url = new URL(TEST_URL!);
    url.pathname = '/gg_move_state';
    return url.toString();
  })();
  const previousDatabaseUrl = process.env.DATABASE_URL;
  const user = { id: USER, orgId: ORG, username: 'mover' } as unknown as AuthUser;

  async function stored() {
    const r = await pool.query<{ data: { layers: Array<Record<string, unknown>> } }>(
      'SELECT data_json AS data FROM item WHERE id = $1',
      [ITEM],
    );
    return r.rows[0]!.data;
  }

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query('DROP DATABASE IF EXISTS gg_move_state');
    await admin.query('CREATE DATABASE gg_move_state');
    await admin.end();
    applyTestMigrations(dbUrl, join(__dirname, '../../prisma/migrations'));
    process.env.DATABASE_URL = dbUrl;
    pool = new Pool({ connectionString: dbUrl, max: 4 });
    prismaClient = new PrismaClient({ adapter: new PrismaPg({ connectionString: dbUrl, max: 4 }) });
    await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, 'move-org', 'Move Org')`, [ORG]);
    await pool.query(
      `INSERT INTO "user" (id, org_id, username, email, full_name, org_role)
       VALUES ($1, $2, 'mover', 'mover@example.test', 'Mover', 'viewer')`,
      [USER, ORG],
    );
    await pool.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at)
       VALUES ($1, $2, $3, 'data-layer', 'Move layer', $4::jsonb, now())`,
      [
        ITEM,
        ORG,
        USER,
        JSON.stringify({
          version: 3,
          layers: [
            { id: 'one', syncVersion: 4, attachmentEdits: 0, copyPoint: { copyJobId: '22000000-0000-4000-8000-0000000000a1', syncVersion: 4, copiedAt: '2026-12-24T12:00:00Z', attachmentEdits: 0 }, fields: [] },
            { id: 'two', syncVersion: 0, fields: [] },
          ],
        }),
      ],
    );
    await pool.query(
      `INSERT INTO import_job (id, item_id, layer_id, staging_id, source_file_name, source_layer_name, mode, guard_edits, created_by, org_id, status, created_at)
       VALUES ($1, $2, 'one', 's', 'x.gdb', 'x', 'replace', true, $3, $4, 'succeeded'::"ImportJobStatus", now() + interval '1 hour')`,
      [JOB, ITEM, USER, ORG],
    );
    // Three live rows in layer one, and a fourth that was deleted: the server counts 3.
    for (const [n, kind] of [['1', 'create'], ['2', 'create'], ['3', 'create'], ['4', 'create'], ['4', 'delete']] as const) {
      await pool.query(
        `INSERT INTO observation (id, tx_time, valid_from, scope, entity, kind, attrs, author_sub, source)
         VALUES (gen_random_uuid(), now() - interval '1 minute' + ($3 || ' seconds')::interval, now() - interval '1 minute' + ($3 || ' seconds')::interval, $1, $2::uuid, $4, '{}'::jsonb, 't', '{}'::jsonb)`,
        [`data_layer:${ITEM}:one`, `22000000-0000-4000-8000-00000000010${n}`, kind === 'delete' ? '2' : '1', kind],
      );
    }
    const items = {
      get: async () => ({ type: 'data_layer', data: await stored() }),
      assertCanImportAllRows: async () => {
        if (!allowed) throw new ForbiddenException('no');
      },
    } as unknown as ItemsService;
    audited = [];
    controller = new MoveStateController(items, prismaClient as unknown as PrismaService, {
      record: async (e: Record<string, unknown>) => {
        audited.push(e);
      },
    } as never);
  });

  afterAll(async () => {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    await prismaClient?.$disconnect();
    await pool?.end();
  });

  const summary = { rowsCompared: 3, rowsDiffering: 0, hashSpec: '2' };
  let runId: string | undefined;
  const set = async (layer: string, state: string, from: string, extra: Record<string, unknown> = {}, who: AuthUser = user) => {
    const r = await controller.set(who, ITEM, layer, { state, from, ...(runId ? { runId } : {}), ...extra } as never);
    if (layer === 'one') runId = r.moveState?.runId;
    return r;
  };
  const bump = (field: 'syncVersion' | 'attachmentEdits') =>
    pool.query(
      `UPDATE item SET data_json = jsonb_set(data_json, '{layers,0,${field}}', to_jsonb(COALESCE((data_json #>> '{layers,0,${field}}')::int, 0) + 1)) WHERE id = $1`,
      [ITEM],
    );

  /** A new copy commit stamps the copy point with where the layer stands. */
  const restamp = () =>
    pool.query(
      `UPDATE item SET data_json = jsonb_set(jsonb_set(data_json, '{layers,0,copyPoint,syncVersion}', data_json #> '{layers,0,syncVersion}'), '{layers,0,copyPoint,attachmentEdits}', COALESCE(data_json #> '{layers,0,attachmentEdits}', '0'::jsonb)) WHERE id = $1`,
      [ITEM],
    );

  it('starts with no state, and only copying may begin', async () => {
    expect(await controller.get(user, ITEM, 'one')).toEqual({ moveState: null, incomplete: false, next: ['copying'] });
    await expect(set('one', 'switched', 'none')).rejects.toBeInstanceOf(ConflictException);
  });

  it('records each step with its evidence, and leaves the other layer alone', async () => {
    const a = await set('one', 'copying', 'none', { note: 'gap rows read as the instant after' });
    expect(a.incomplete).toBe(true);
    const b = await set('one', 'copied', 'copying');
    expect(b).toMatchObject({ incomplete: false, next: ['copying', 'verified', 'abandoned'] });
    const data = await stored();
    const one = data.layers.find((l) => l.id === 'one')! as { moveState: { state: string; history: Array<Record<string, unknown>> }; syncVersion: number };
    expect(one.syncVersion).toBe(4);
    expect(one.moveState.history.map((h) => h.state)).toEqual(['copying', 'copied']);
    expect(one.moveState.history[0]).toMatchObject({ by: USER, byName: 'mover', from: 'none', note: 'gap rows read as the instant after' });
    expect(one.moveState.history[1]).toMatchObject({ evidence: { copyJobId: JOB, syncVersion: 4, attachmentEdits: 0 } });
    expect(data.layers.find((l) => l.id === 'two')).toEqual({ id: 'two', syncVersion: 0, fields: [] });
  });

  it('answers a retried step without adding a second one', async () => {
    const again = await set('one', 'copied', 'copying');
    expect(again.moveState!.history).toHaveLength(2);
  });

  it('lets a verified label lapse when the layer changes, and refuses a switch on a changed layer', async () => {
    await expect(set('one', 'verified', 'copied', { summary: { ...summary, rowsCompared: 4 } })).rejects.toThrow(/covered 4 rows, but the layer has 3/);
    await bump('syncVersion');
    await expect(set('one', 'verified', 'copied', { summary })).rejects.toThrow(/changed since it was copied/);
    // Copying again after the edit, then a fresh copied, verified. A copied step is refused while the layer is
    // edited after the copy point, and accepted once a new copy has stamped it.
    await set('one', 'copying', 'copied');
    await expect(set('one', 'copied', 'copying')).rejects.toThrow(/edited after the copy/);
    await restamp();
    await set('one', 'copied', 'copying');
    await set('one', 'verified', 'copied', { summary });
    await bump('attachmentEdits');
    await expect(set('one', 'switched', 'verified')).rejects.toThrow(/changed since it was verified/);
  });

  it('refuses a step from a stale view, and another person\'s recent copy without take over', async () => {
    await expect(set('one', 'switched', 'copied')).rejects.toThrow(/Reload it/);
    await set('one', 'copying', 'verified');
    const other = { id: OTHER, orgId: ORG, username: 'other' } as unknown as AuthUser;
    await expect(set('one', 'copying', 'copying', {}, other)).rejects.toThrow(/takeOver/);
    const oldRun2 = runId;
    const taken = await set('one', 'copying', 'copying', { takeOver: true }, other);
    expect(taken.moveState!.history.at(-1)).toMatchObject({ by: OTHER, tookOver: true });
    // The first computer still holds the old run id and is refused.
    await expect(controller.set(user, ITEM, 'one', { state: 'copied', from: 'copying', runId: oldRun2 } as never)).rejects.toThrow(/not the copy run you started/);
  });

  it('lets a dead copy be abandoned, and hides who from a person who cannot change the layer', async () => {
    const s = await set('one', 'abandoned', 'copying');
    expect(s).toMatchObject({ incomplete: false, next: ['copying'] });
    allowed = false;
    const seen = await controller.get(user, ITEM, 'one');
    expect(seen.moveState!.history.every((h) => h.by === '' && h.byName === undefined)).toBe(true);
    expect(seen.moveState!.history.at(-1)!.state).toBe('abandoned');
    await expect(set('two', 'copying', 'none')).rejects.toBeInstanceOf(ForbiddenException);
    allowed = true;
    await expect(controller.get(user, ITEM, 'nope')).rejects.toThrow(/not part of this item/);
    expect((await stored()).layers.find((l) => l.id === 'two')).not.toHaveProperty('moveState');
  });

  it('refuses to start a copy on a layer others can already reach, and checks it with the state write', async () => {
    const MAP = '22000000-0000-4000-8000-0000000000c1';
    const PRIVATE_MAP = '22000000-0000-4000-8000-0000000000c2';
    const COLLECTION = '22000000-0000-4000-8000-0000000000c3';
    const mk = (id: string, access: string, data: unknown) =>
      pool.query(
        `INSERT INTO item (id, org_id, owner_id, type, title, access, data_json, updated_at)
         VALUES ($1, $2, $3, 'map', 't', $4::"ItemAccess", $5::jsonb, now())`,
        [id, ORG, USER, access, JSON.stringify(data)],
      );
    const start = () => set('one', 'copying', 'abandoned');
    const blocked = async () => {
      await expect(start()).rejects.toThrow(/already shared/);
    };
    // The layer itself: public, org wide, or with a share.
    for (const access of ['public', 'org']) {
      await pool.query(`UPDATE item SET access = $2::"ItemAccess" WHERE id = $1`, [ITEM, access]);
      await blocked();
    }
    await pool.query(`UPDATE item SET access = 'private' WHERE id = $1`, [ITEM]);
    await pool.query(
      `INSERT INTO item_share (item_id, principal_type, principal_id, permission) VALUES ($1, 'user', $2, 'view')`,
      [ITEM, OTHER],
    );
    await blocked();
    await pool.query(`DELETE FROM item_share WHERE item_id = $1`, [ITEM]);
    // A shared map that holds the layer.
    await mk(MAP, 'org', { layers: [{ source: { kind: 'data-layer', itemId: ITEM } }] });
    await blocked();
    await pool.query(`DELETE FROM item WHERE id = $1`, [MAP]);
    // A private map holds it, and a shared collection points at that map (two hops).
    await mk(PRIVATE_MAP, 'private', { layers: [{ source: { kind: 'data-layer', itemId: ITEM } }] });
    await start().then(
      (r) => expect(r.moveState!.state).toBe('copying'),
    );
    await set('one', 'abandoned', 'copying');
    await mk(COLLECTION, 'org', { mapId: PRIVATE_MAP });
    await blocked();
    await pool.query(`DELETE FROM item WHERE id = ANY($1::uuid[])`, [[COLLECTION, PRIVATE_MAP]]);
    // Nothing shared: a copy may start again.
    expect((await start()).moveState!.state).toBe('copying');
    await set('one', 'abandoned', 'copying');
  });

  it('releases an abandoned copy only on purpose, audits it, and lets a copy start again', async () => {
    await expect(controller.release(user, ITEM, 'one', { confirm: false })).rejects.toThrow(/Confirm/);
    expect(audited).toHaveLength(0);
    const out = await controller.release(user, ITEM, 'one', { confirm: true });
    expect(out).toEqual({ moveState: null, incomplete: false, next: ['copying'] });
    expect((await stored()).layers.find((l) => l.id === 'one')).not.toHaveProperty('moveState');
    expect(audited).toEqual([
      expect.objectContaining({ action: 'layer.move_release', targetId: ITEM, outcome: 'succeeded', detail: { layerId: 'one', from: 'abandoned' } }),
    ]);
    // Nothing left to release, and only an abandoned copy can be released at all.
    await expect(controller.release(user, ITEM, 'one', { confirm: true })).rejects.toThrow(/Only an abandoned copy/);
    runId = undefined;
    await set('one', 'copying', 'none');
    await expect(controller.release(user, ITEM, 'one', { confirm: true })).rejects.toThrow(/Only an abandoned copy/);
  });

  it('warns about an open move on a layer that is not private, and about nothing else', async () => {
    const svc = new MoveExposureWarningService(prismaClient as unknown as PrismaService, { shouldRun: () => true } as never);
    // The layer is private and in copying (from the previous test): nothing to warn about.
    expect(await svc.findExposed()).toEqual([]);
    await pool.query(`UPDATE item SET access = 'org' WHERE id = $1`, [ITEM]);
    expect(await svc.findExposed()).toEqual([ITEM]);
    // A settled move on a shared layer is fine.
    await pool.query(
      `UPDATE item SET data_json = jsonb_set(data_json, '{layers,0,moveState,state}', '"switched"') WHERE id = $1`,
      [ITEM],
    );
    expect(await svc.findExposed()).toEqual([]);
    await pool.query(`UPDATE item SET access = 'private' WHERE id = $1`, [ITEM]);
  });

  it('lists shared references first, so a limit cannot hide one behind private ones', async () => {
    const mk = (id: string, access: string) =>
      pool.query(
        `INSERT INTO item (id, org_id, owner_id, type, title, access, data_json, updated_at)
         VALUES ($1, $2, $3, 'map', 't', $4::"ItemAccess", $5::jsonb, now())`,
        [id, ORG, USER, access, JSON.stringify({ layers: [{ source: { itemId: ITEM } }] })],
      );
    // Three private mentions with low ids and one shared mention with the highest id, and a limit of two.
    const ids = [1, 2, 3, 4].map((n) => `22000000-0000-4000-8000-0000000000d${n}`);
    for (const [k, id] of ids.entries()) await mk(id, k === 3 ? 'org' : 'private');
    const row = { id: ITEM, orgId: ORG, access: 'private' };
    const open = await prismaClient.$transaction((tx) => isOpenToOthers(tx, row, 2));
    expect(open).toBe(true);
    await pool.query(`DELETE FROM item WHERE id = $1`, [ids[3]]);
    expect(await prismaClient.$transaction((tx) => isOpenToOthers(tx, row, 2))).toBe(false);
    await pool.query(`DELETE FROM item WHERE id = ANY($1::uuid[])`, [ids.slice(0, 3)]);
  });

  describe('the repeat flag', () => {
    const flagOf = async (layer: string) => (await stored()).layers.find((l) => l.id === layer) as { moveRepeat?: { allowed: boolean; reason?: string }; moveState?: { runId?: string } };

    it('is off for a layer that already had rows and a copy, and on for a layer nobody had used', async () => {
      expect((await flagOf('one')).moveRepeat).toMatchObject({ allowed: false });
      const a = await controller.set(user, ITEM, 'two', { state: 'copying', from: 'none' } as never);
      expect(a.moveState?.state).toBe('copying');
      expect((await flagOf('two')).moveRepeat).toEqual({ allowed: true });
    });

    it('ends for good when the move is abandoned, and a new copy does not turn it back on', async () => {
      const run = (await flagOf('two')).moveState?.runId;
      await controller.set(user, ITEM, 'two', { state: 'abandoned', from: 'copying', runId: run } as never);
      const off = (await flagOf('two')).moveRepeat;
      expect(off).toMatchObject({ allowed: false });
      expect(off?.reason).toMatch(/switched or abandoned/);
      await controller.set(user, ITEM, 'two', { state: 'copying', from: 'abandoned' } as never);
      expect((await flagOf('two')).moveRepeat).toEqual(off);
    });

    it('ends for good when a phone reads the layer, writes once, and then does nothing', async () => {
      await pool.query(
        `UPDATE item SET data_json = jsonb_set(data_json, '{layers}', (data_json->'layers') || '[{"id":"three","syncVersion":0,"fields":[]}]'::jsonb) WHERE id = $1`,
        [ITEM],
      );
      await controller.set(user, ITEM, 'three', { state: 'copying', from: 'none' } as never);
      expect((await flagOf('three')).moveRepeat).toEqual({ allowed: true });
      // Another layer's read changes nothing.
      await endRepeatOnPhoneRead(prismaClient as never, ITEM, 'two');
      expect((await flagOf('three')).moveRepeat).toEqual({ allowed: true });
      await endRepeatOnPhoneRead(prismaClient as never, ITEM, 'three');
      const ended = (await flagOf('three')).moveRepeat;
      expect(ended).toMatchObject({ allowed: false });
      expect(ended?.reason).toMatch(/phone has read/);
      const before = await pool.query(`SELECT updated_at FROM item WHERE id = $1`, [ITEM]);
      await endRepeatOnPhoneRead(prismaClient as never, ITEM, 'three');
      expect((await pool.query(`SELECT updated_at FROM item WHERE id = $1`, [ITEM])).rows[0]).toEqual(before.rows[0]);
    });

    it('cannot be written by a client: a settings save keeps the stored flag, and a new layer starts without one', () => {
      const saved = carryLayerSyncVersionsFrom({ layers: [{ id: 'x', moveRepeat: { allowed: false, reason: 'no' } }] }, { layers: [{ id: 'x', moveRepeat: { allowed: true } }] } as never) as { layers: Array<{ moveRepeat?: unknown }> };
      expect(saved.layers[0]!.moveRepeat).toEqual({ allowed: false, reason: 'no' });
      const fresh = dropServerOwnedLayerKeys({ layers: [{ id: 'x', moveRepeat: { allowed: true } }] }) as { layers: Array<Record<string, unknown>> };
      expect('moveRepeat' in fresh.layers[0]!).toBe(false);
      const kept = carryLayerSyncVersionsFrom({ layers: [{ id: 'x' }] }, { layers: [{ id: 'x', moveRepeat: { allowed: true } }] } as never) as { layers: Array<{ moveRepeat?: unknown }> };
      expect(kept.layers[0]!.moveRepeat).toBeUndefined();
    });
  });
});
