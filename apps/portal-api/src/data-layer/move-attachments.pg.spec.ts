// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The clean-up at the end of a copy, against real rows: stale files of earlier copies, orphans left by a
// replace, and a person's own files that are listed and removed only with their agreement.

import { join } from 'node:path';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

import type { PrismaService } from '../prisma/prisma.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import { DataLayerEngine } from '../engine/data-layer.js';
import { EngineService } from '../engine/engine.service.js';
import { TileCacheService } from '../engine/tile-cache.service.js';
import { AttachmentTrashService } from '../storage/attachment-trash.service.js';
import { DataLayerAttachmentsService } from './attachments.service.js';
import { currentMoveJobs, sortFiles, type LedgerFile } from './move-attachments.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error('REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the move attachments suite would silently skip.');
}

jest.setTimeout(120_000);

const ORG = '23000000-0000-4000-8000-000000000001';
const ME = '23000000-0000-4000-8000-000000000002';
const OTHER = '23000000-0000-4000-8000-000000000003';
const ITEM = '23000000-0000-4000-8000-000000000004';
const LAYER = 'lyr';
const SCOPE = `data_layer:${ITEM}:${LAYER}`;
const JOB_OLD = '23000000-0000-4000-8000-0000000000a1';
const JOB_NOW = '23000000-0000-4000-8000-0000000000a2';
const JOB_OTHERS = '23000000-0000-4000-8000-0000000000a3';
const RUN = 'run-1';
const LIVE = '23000000-0000-4000-8000-0000000000f1';
const GONE = '23000000-0000-4000-8000-0000000000f2';
const DELETED = '23000000-0000-4000-8000-0000000000f3';

const file = (n: number): string => `23000000-0000-4000-8000-00000000${String(n).padStart(4, '0')}`;

// One move: started from nothing, an earlier run finished (JOB_OLD), and the layer is copying again.
const SAME_MOVE = [
  { state: 'copying', from: 'none' },
  { state: 'copied', from: 'copying', evidence: { copyJobId: JOB_OLD } },
  { state: 'copying', from: 'copied' },
];
// An earlier move that was switched and switched back, and a new move started now: JOB_OLD belongs to the first move.
const SECOND_MOVE = [
  { state: 'copying', from: 'none' },
  { state: 'copied', from: 'copying', evidence: { copyJobId: JOB_OLD } },
  { state: 'verified', from: 'copied', evidence: { copyJobId: JOB_OLD } },
  { state: 'switched', from: 'verified', evidence: { copyJobId: JOB_OLD } },
  { state: 'switchedBack', from: 'switched' },
  { state: 'copying', from: 'switchedBack' },
];
const itemData = (history: unknown[], state = 'copying', runId = RUN, repeat: unknown = { allowed: true }) => ({
  version: 3,
  layers: [{
    id: LAYER,
    copyPoint: { copyJobId: JOB_NOW, syncVersion: 1, copiedAt: 'x', attachmentEdits: 0 },
    moveState: { state, runId, history },
    ...(repeat === undefined ? {} : { moveRepeat: repeat }),
  }],
});

describe('which copy jobs belong to the move in progress (pure)', () => {
  it('starts at the last copying step that came from nothing, abandoned or switched back', () => {
    expect([...currentMoveJobs(SAME_MOVE, 'now')].sort()).toEqual(['now', JOB_OLD].sort());
    expect([...currentMoveJobs(SECOND_MOVE, 'now')]).toEqual(['now']);
    expect([...currentMoveJobs([{ state: 'copying', from: 'abandoned' }], 'now')]).toEqual(['now']);
  });
});

describe('sorting the files of a layer (pure)', () => {
  const f = (id: string, featureId: string, copyJobId: string | null): LedgerFile => ({
    id, featureId, fileName: id, sizeBytes: 1, sha256: null, copyJobId, createdBy: 'u', createdAt: new Date(0),
  });
  it('removes stale tagged files of live features, tagged orphans, and lists personal orphans apart', () => {
    const files = [
      f('kept', 'live', 'now'),
      f('stale', 'live', 'old'),
      f('mine-live', 'live', null),
      f('orphan-owned', 'gone', 'old'),
      f('orphan-personal', 'gone', null),
      f('orphan-others-copy', 'gone', 'theirs'),
      f('live-others-copy', 'live', 'theirs'),
    ];
    const plan = sortFiles(files, new Set(['gone']), 'now', new Set(['old', 'now']));
    expect(plan.stale.map((x) => x.id)).toEqual(['stale']);
    expect(plan.orphanOwned.map((x) => x.id)).toEqual(['orphan-owned']);
    expect(plan.orphanPersonal.map((x) => x.id)).toEqual(['orphan-personal', 'orphan-others-copy']);
  });
});

d('move attachments clean-up', () => {
  let pool: Pool;
  let prismaClient: PrismaClient;
  let svc: DataLayerAttachmentsService;
  const deletedObjects: string[] = [];
  const dbUrl = (() => {
    const url = new URL(TEST_URL!);
    url.pathname = '/gg_move_attach';
    return url.toString();
  })();
  const previousDatabaseUrl = process.env.DATABASE_URL;

  async function att(n: number, featureId: string, jobId: string | null, createdBy = ME, sha: string | null = null) {
    await pool.query(
      `INSERT INTO feature_attachment (id, item_id, layer_id, feature_id, file_name, mime, size_bytes, storage_key, storage_url, created_by, copy_job_id, sha256)
       VALUES ($1, $2, $3, $4, $5, 'image/jpeg', 10, $6, 'u', $7, $8, $9)`,
      [file(n), ITEM, LAYER, featureId, `f${n}.jpg`, `feature-attachment/${ORG}/k${n}`, createdBy, jobId, sha],
    );
  }
  const remaining = async (): Promise<string[]> =>
    (await pool.query<{ id: string }>('SELECT id FROM feature_attachment ORDER BY id')).rows.map((r) => r.id);

  async function job(id: string, createdBy: string, status = 'succeeded', guard = true) {
    await pool.query(
      `INSERT INTO import_job (id, item_id, layer_id, staging_id, source_file_name, source_layer_name, mode, guard_edits, created_by, org_id, status)
       VALUES ($1, $2, $3, 's', 'x.gdb', 'x', 'replace', $4, $5, $6, $7::"ImportJobStatus")`,
      [id, ITEM, LAYER, guard, createdBy, ORG, status],
    );
  }

  async function obs(entity: string, kind: string, at: string) {
    await pool.query(
      `INSERT INTO observation (id, tx_time, valid_from, scope, entity, kind, attrs, author_sub, source)
       VALUES (gen_random_uuid(), $2, $2, $1, $3, $4, '{}'::jsonb, 'test', '{}'::jsonb)`,
      [SCOPE, at, entity, kind],
    );
  }

  beforeAll(async () => {
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query('DROP DATABASE IF EXISTS gg_move_attach');
    await admin.query('CREATE DATABASE gg_move_attach');
    await admin.end();
    applyTestMigrations(dbUrl, join(__dirname, '../../prisma/migrations'));
    process.env.DATABASE_URL = dbUrl;
    pool = new Pool({ connectionString: dbUrl, max: 4 });
    prismaClient = new PrismaClient({ adapter: new PrismaPg({ connectionString: dbUrl, max: 4 }) });
    const prisma = prismaClient as unknown as PrismaService;
    const engine = new DataLayerEngine(new EngineService(prisma), prisma, new TileCacheService());
    svc = new DataLayerAttachmentsService(prisma, {} as never, engine);
    const internals = svc as unknown as Record<string, unknown>;
    internals.formReferencedKeys = async () => new Set();
    internals.keptKeys = async () => new Set();
    internals.deleteRowAndObject = async (_o: unknown, r: { id: string }) => {
      await prisma.featureAttachment.delete({ where: { id: r.id } });
    };
    await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, 'ma-org', 'Ma Org')`, [ORG]);
    for (const [id, n] of [[ME, 'me'], [OTHER, 'other']] as const) {
      await pool.query(
        `INSERT INTO "user" (id, org_id, username, email, full_name, org_role) VALUES ($1, $2, $3, $4, $3, 'viewer')`,
        [id, ORG, n, `${n}@example.test`],
      );
    }
    await pool.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at) VALUES ($1, $2, $3, 'data-layer', 'L', $4::jsonb, now())`,
      [ITEM, ORG, ME, JSON.stringify(itemData(SAME_MOVE))],
    );
    await job(JOB_OLD, ME);
    await job(JOB_NOW, ME);
    await job(JOB_OTHERS, OTHER);
    await obs(LIVE, 'create', '2026-12-01T00:00:00Z');
    await obs(GONE, 'create', '2026-12-01T00:00:00Z');
    await obs(GONE, 'delete', '2026-12-02T00:00:00Z');
    await obs(DELETED, 'create', '2026-12-01T00:00:00Z');
    await obs(DELETED, 'delete', '2026-12-02T00:00:00Z');
    // 1 kept by this copy, 2 stale (earlier copy), 3 a person's own on a live feature, 4 an earlier copy's file
    // on a gone feature, 5 a person's own on a gone feature, 6 another person's copy on a live feature,
    // 7 another person's copy on a gone feature, 8 a file on a feature with no row at all (never existed).
    await att(1, LIVE, JOB_NOW, ME, 'a'.repeat(64));
    await att(2, LIVE, JOB_OLD);
    await att(3, LIVE, null, OTHER);
    await att(4, GONE, JOB_OLD);
    await att(5, GONE, null, OTHER);
    await att(6, LIVE, JOB_OTHERS, OTHER);
    await att(7, DELETED, JOB_OTHERS, OTHER);
    await att(8, '23000000-0000-4000-8000-0000000000f9', null, OTHER);
  });

  afterAll(async () => {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    await prismaClient?.$disconnect();
    await pool?.end();
  });

  it('lists the ledger a page at a time, with the sha256 and the copy that uploaded each file', async () => {
    const first = await svc.moveLedger(ITEM, LAYER, { limit: 3 });
    expect(first.files).toHaveLength(3);
    expect(first.nextCursor).toBe(first.files[2]!.id);
    const rest = await svc.moveLedger(ITEM, LAYER, { limit: 100, after: first.nextCursor! });
    expect(rest.files).toHaveLength(5);
    expect(rest.nextCursor).toBeNull();
    const one = first.files.find((f) => f.id === file(1))!;
    expect(one).toMatchObject({ featureId: LIVE, sha256: 'a'.repeat(64), copyJobId: JOB_NOW });
  });

  const ALL = { limit: 1000 };

  it('plans the clean-up without removing anything, and only for this person\'s finished copy', async () => {
    const plan = await svc.moveCleanUpPlan(ITEM, LAYER, ME, RUN, JOB_NOW, ALL);
    expect(plan.stale.map((f) => f.id)).toEqual([file(2)]);
    expect(plan.orphanOwned.map((f) => f.id)).toEqual([file(4)]);
    expect(plan.orphanPersonal.map((f) => f.id).sort()).toEqual([file(5), file(7), file(8)].sort());
    expect(plan.nextCursor).toBeNull();
    expect(await remaining()).toHaveLength(8);
    await expect(svc.moveCleanUpPlan(ITEM, LAYER, OTHER, RUN, JOB_NOW, ALL)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.moveCleanUpPlan(ITEM, LAYER, ME, RUN, JOB_OLD, ALL)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('plans a page at a time, so a big layer never loads whole', async () => {
    const seen: string[] = [];
    let after: string | undefined;
    let pages = 0;
    do {
      const p = await svc.moveCleanUpPlan(ITEM, LAYER, ME, RUN, JOB_NOW, { limit: 3, ...(after ? { after } : {}) });
      seen.push(...p.stale.map((f) => f.id), ...p.orphanOwned.map((f) => f.id), ...p.orphanPersonal.map((f) => f.id));
      after = p.nextCursor ?? undefined;
      pages += 1;
    } while (after);
    expect(pages).toBe(3);
    expect(seen.sort()).toEqual([file(2), file(4), file(5), file(7), file(8)].sort());
  });

  it('never removes a stale file that the add-in did not name, even on a feature that still exists', async () => {
    const res = await svc.moveCleanUp(ITEM, LAYER, ME, RUN, JOB_NOW, ALL, { staleIds: [], agreeOwnFileIds: [] });
    expect(res).toMatchObject({ removed: 1, staleLeft: 1, orphanPersonalLeft: 3 });
    // Only the copy's own orphan (4) went. The stale file on the live feature (2) is still there.
    expect(await remaining()).toEqual([file(1), file(2), file(3), file(5), file(6), file(7), file(8)]);
    expect(res.removedIds).toEqual([file(4)]);
  });

  it('keeps the removed file for 7 days instead of deleting its object', async () => {
    const t = (await pool.query<{ id: string; storage_key: string; deleted_by: string; sha256: string | null }>('SELECT * FROM feature_attachment_trash')).rows;
    expect(t.map((r) => r.id)).toEqual([file(4)]);
    expect(t[0]!.storage_key).toBe(`feature-attachment/${ORG}/k4`);
    expect(t[0]!.deleted_by).toBe(ME);
    expect(deletedObjects).toEqual([]);
    // Another delete path still sees the object as in use.
    const { isKeyReferencedElsewhere } = await import('../storage/key-ownership.js');
    expect(await isKeyReferencedElsewhere(prismaClient as unknown as PrismaService, `feature-attachment/${ORG}/k4`)).toBe(true);
  });

  it('refuses an id that is not in the page for its kind, and removes nothing when it does', async () => {
    await expect(svc.moveCleanUp(ITEM, LAYER, ME, RUN, JOB_NOW, ALL, { staleIds: [file(3)], agreeOwnFileIds: [] })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.moveCleanUp(ITEM, LAYER, ME, RUN, JOB_NOW, ALL, { staleIds: [], agreeOwnFileIds: [file(3)] })).rejects.toBeInstanceOf(BadRequestException);
    // A stale id named from a page that does not contain it.
    await expect(svc.moveCleanUp(ITEM, LAYER, ME, RUN, JOB_NOW, { limit: 1 }, { staleIds: [file(2)], agreeOwnFileIds: [] })).rejects.toBeInstanceOf(BadRequestException);
    expect(await remaining()).toHaveLength(7);
  });

  it('removes the named stale file and a person\'s own files only as far as they agreed', async () => {
    const res = await svc.moveCleanUp(ITEM, LAYER, ME, RUN, JOB_NOW, ALL, { staleIds: [file(2)], agreeOwnFileIds: [file(5)] });
    expect(res).toMatchObject({ removed: 2, staleLeft: 0, orphanPersonalLeft: 2, skipped: [] });
    // Left: 1 (this copy's), 3 (a person's file on a live feature), 6 (another person's copy), 7 and 8 (not agreed).
    expect(await remaining()).toEqual([file(1), file(3), file(6), file(7), file(8)]);
    expect(res.removedIds.sort()).toEqual([file(2), file(5)].sort());
  });

  it('puts removed files back within 7 days, skipping one whose feature is gone', async () => {
    // File 2 hangs on a live feature, file 4 and 5 on a gone one.
    const res = await svc.moveRestore(ORG, ITEM, LAYER, [file(2), file(4), file(9)]);
    expect(res.restored).toEqual([file(2)]);
    expect(res.skipped.map((s) => s.id)).toEqual([file(4)]);
    expect(res.notInTrash).toEqual([file(9)]);
    expect(await remaining()).toContain(file(2));
    expect((await pool.query('SELECT id FROM feature_attachment_trash WHERE id = $1', [file(2)])).rowCount).toBe(0);
    // Take it away again for the sweep test.
    await svc.moveCleanUp(ITEM, LAYER, ME, RUN, JOB_NOW, ALL, { staleIds: [file(2)], agreeOwnFileIds: [] });
  });

  it('lists the trash a page at a time, with who removed each file', async () => {
    const first = await svc.moveTrashList(ORG, ITEM, LAYER, { limit: 1 });
    expect(first.files).toHaveLength(1);
    expect(first.nextCursor).toBe(first.files[0]!.id);
    const all = await svc.moveTrashList(ORG, ITEM, LAYER, { limit: 100 });
    expect(all.files.map((f) => f.id)).toEqual([file(2), file(4), file(5)].sort());
    expect(all.files[0]).toMatchObject({ deletedBy: ME });
    const one = await svc.moveTrashFile(ORG, ITEM, LAYER, file(5));
    expect(one.row.storageKey).toBe(`feature-attachment/${ORG}/k5`);
    await expect(svc.moveTrashFile(ORG, ITEM, LAYER, file(1))).rejects.toThrow(/not in the trash/);
    await expect(svc.moveTrashFile(ORG, ITEM, '[other layer]', file(5))).rejects.toThrow(/not in the trash/);
  });

  it('counts a restored file as an attachment edit, a copy\'s own file as well', async () => {
    const edits = async () => Number((await pool.query<{ n: string | null }>(`SELECT data_json #>> '{layers,0,attachmentEdits}' AS n FROM item WHERE id = $1`, [ITEM])).rows[0]!.n ?? 0);
    const before = await edits();
    await pool.query(
      `INSERT INTO feature_attachment_trash (id, org_id, item_id, layer_id, feature_id, file_name, mime, size_bytes, storage_key, storage_url, created_at, created_by, deleted_by)
       VALUES ($1, $2, $3, $4, $5, 'own.jpg', 'image/jpeg', 1, $6, 'u', now(), $7, $7)`,
      [file(30), ORG, ITEM, LAYER, LIVE, `feature-attachment/${ORG}/k30`, OTHER],
    );
    const res = await svc.moveRestore(ORG, ITEM, LAYER, [file(30)]);
    expect(res.restored).toEqual([file(30)]);
    expect(await edits()).toBe(before + 1);
    await pool.query('DELETE FROM feature_attachment WHERE id = $1', [file(30)]);
    // A copy's own file counts too: putting it back changes the layer, so a repeat copy must not run over it.
    await pool.query(
      `INSERT INTO feature_attachment_trash (id, org_id, item_id, layer_id, feature_id, file_name, mime, size_bytes, storage_key, storage_url, created_at, created_by, deleted_by, copy_job_id)
       VALUES ($1, $2, $3, $4, $5, 'copy.jpg', 'image/jpeg', 1, $6, 'u', now(), $7, $7, $8)`,
      [file(31), ORG, ITEM, LAYER, LIVE, `feature-attachment/${ORG}/k31`, OTHER, '00000000-0000-4000-8000-0000000000c1'],
    );
    const mid = await edits();
    const res2 = await svc.moveRestore(ORG, ITEM, LAYER, [file(31)]);
    expect(res2.restored).toEqual([file(31)]);
    expect(await edits()).toBe(mid + 1);
    await pool.query('DELETE FROM feature_attachment WHERE id = $1', [file(31)]);
  });

  it('drops the trash rows with their item at once', async () => {
    const item2 = '23000000-0000-4000-8000-000000000044';
    await pool.query(`INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at) VALUES ($1, $2, $3, 'data-layer', 'Gone', '{}'::jsonb, now())`, [item2, ORG, ME]);
    await pool.query(
      `INSERT INTO feature_attachment_trash (id, org_id, item_id, layer_id, feature_id, file_name, mime, size_bytes, storage_key, storage_url, created_at, created_by, deleted_by)
       VALUES ($1, $2, $3, 'x', $4, 'f.jpg', 'image/jpeg', 1, 'k', 'u', now(), $5, $5)`,
      [file(31), ORG, item2, LIVE, ME],
    );
    await pool.query('DELETE FROM item WHERE id = $1', [item2]);
    expect((await pool.query('SELECT 1 FROM feature_attachment_trash WHERE id = $1', [file(31)])).rowCount).toBe(0);
  });

  it('sweeps trash older than 7 days: row and object go, younger ones stay', async () => {
    const sweep = new AttachmentTrashService(prismaClient as unknown as PrismaService, { deleteObject: async (k: string) => { deletedObjects.push(k); return true; } } as never, { shouldRun: () => true } as never);
    expect(await sweep.purgeExpired()).toEqual({ rows: 0, objects: 0 });
    await pool.query("UPDATE feature_attachment_trash SET deleted_at = now() - interval '8 days' WHERE id = $1", [file(2)]);
    expect(await sweep.purgeExpired()).toEqual({ rows: 1, objects: 1 });
    expect(deletedObjects).toEqual([`feature-attachment/${ORG}/k2`]);
    const left = (await pool.query<{ id: string }>('SELECT id FROM feature_attachment_trash ORDER BY id')).rows.map((r) => r.id);
    expect(left).toEqual([file(4), file(5)].sort());
  });

  it('is safe to run again', async () => {
    const res = await svc.moveCleanUp(ITEM, LAYER, ME, RUN, JOB_NOW, ALL, { staleIds: [], agreeOwnFileIds: [] });
    expect(res).toMatchObject({ removed: 0, removedIds: [], staleLeft: 0, orphanPersonalLeft: 2 });
  });

  // ---- who may run the plan and the clean-up, and for which move

  const setMove = (history: unknown[], state = 'copying', runId = RUN, repeat: unknown = { allowed: true }) =>
    pool.query(`UPDATE item SET data_json = $2::jsonb WHERE id = $1`, [ITEM, JSON.stringify(itemData(history, state, runId, repeat))]);

  it('refuses a call from another run and a layer that is not copying', async () => {
    await expect(svc.moveCleanUpPlan(ITEM, LAYER, ME, 'some-other-run', JOB_NOW, ALL)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.moveCleanUp(ITEM, LAYER, ME, 'some-other-run', JOB_NOW, ALL, { staleIds: [], agreeOwnFileIds: [] })).rejects.toBeInstanceOf(BadRequestException);
    for (const state of ['copied', 'verified', 'switched', 'abandoned']) {
      await setMove(SAME_MOVE, state);
      await expect(svc.moveCleanUpPlan(ITEM, LAYER, ME, RUN, JOB_NOW, ALL)).rejects.toBeInstanceOf(BadRequestException);
    }
    await setMove(SAME_MOVE);
  });

  it('refuses a layer that has no move state at all', async () => {
    await pool.query(`UPDATE item SET data_json = $2::jsonb WHERE id = $1`, [
      ITEM,
      JSON.stringify({ version: 3, layers: [{ id: LAYER, copyPoint: { copyJobId: JOB_NOW, syncVersion: 1, copiedAt: 'x', attachmentEdits: 0 } }] }),
    ]);
    await expect(svc.moveCleanUpPlan(ITEM, LAYER, ME, RUN, JOB_NOW, ALL)).rejects.toBeInstanceOf(BadRequestException);
    await setMove(SAME_MOVE);
  });

  it('on a layer that was moved, switched back and moved again, files of the first move are neither stale nor removed as its own orphans', async () => {
    await att(21, LIVE, JOB_OLD);
    await att(22, GONE, JOB_OLD);
    // Within one move, the earlier run's files count.
    const same = await svc.moveCleanUpPlan(ITEM, LAYER, ME, RUN, JOB_NOW, ALL);
    expect(same.stale.map((f) => f.id)).toContain(file(21));
    expect(same.orphanOwned.map((f) => f.id)).toContain(file(22));
    // After a switch back and a second move, they belong to the live copy of the first move.
    await setMove(SECOND_MOVE);
    const second = await svc.moveCleanUpPlan(ITEM, LAYER, ME, RUN, JOB_NOW, ALL);
    expect(second.stale.map((f) => f.id)).not.toContain(file(21));
    expect(second.orphanOwned.map((f) => f.id)).not.toContain(file(22));
    expect(second.orphanPersonal.map((f) => f.id)).toContain(file(22));
    const res = await svc.moveCleanUp(ITEM, LAYER, ME, RUN, JOB_NOW, ALL, { staleIds: [], agreeOwnFileIds: [] });
    expect(res.removed).toBe(0);
    await expect(svc.moveCleanUp(ITEM, LAYER, ME, RUN, JOB_NOW, ALL, { staleIds: [file(21)], agreeOwnFileIds: [] })).rejects.toBeInstanceOf(BadRequestException);
    expect(await remaining()).toEqual(expect.arrayContaining([file(21), file(22)]));
    await setMove(SAME_MOVE);
  });

  it('pages cover the files that existed at the first page: a file added later can neither shift a page nor be removed unseen', async () => {
    const first = await svc.moveCleanUpPlan(ITEM, LAYER, ME, RUN, JOB_NOW, { limit: 2 });
    const until = new Date(first.until);
    await new Promise((r) => setTimeout(r, 20));
    await att(30, LIVE, JOB_OLD);
    const seen: string[] = [...first.stale, ...first.orphanOwned, ...first.orphanPersonal].map((f) => f.id);
    let after = first.nextCursor ?? undefined;
    while (after) {
      const p = await svc.moveCleanUpPlan(ITEM, LAYER, ME, RUN, JOB_NOW, { limit: 2, after, until });
      expect(new Date(p.until).getTime()).toBe(until.getTime());
      seen.push(...p.stale.map((f) => f.id), ...p.orphanOwned.map((f) => f.id), ...p.orphanPersonal.map((f) => f.id));
      after = p.nextCursor ?? undefined;
    }
    expect(seen).not.toContain(file(30));
    // The stale list named from those pages still removes only what the person saw.
    await expect(svc.moveCleanUp(ITEM, LAYER, ME, RUN, JOB_NOW, { limit: 1000, until }, { staleIds: [file(30)], agreeOwnFileIds: [] })).rejects.toBeInstanceOf(BadRequestException);
    // Without the cutoff the new file is stale like any other of this move.
    const now = await svc.moveCleanUpPlan(ITEM, LAYER, ME, RUN, JOB_NOW, ALL);
    expect(now.stale.map((f) => f.id)).toContain(file(30));
  });

  it('follows the repeat flag: a layer the move did not make, or one a phone has read, is never cleaned up', async () => {
    await att(50, GONE, JOB_NOW);
    const before = await remaining();
    for (const repeat of [null, { allowed: false, reason: 'A phone has read this layer, so no.' }]) {
      await setMove(SAME_MOVE, 'copying', RUN, repeat);
      await expect(svc.moveCleanUpPlan(ITEM, LAYER, ME, RUN, JOB_NOW, ALL)).rejects.toBeInstanceOf(ConflictException);
      await expect(svc.moveCleanUp(ITEM, LAYER, ME, RUN, JOB_NOW, ALL, { staleIds: [], agreeOwnFileIds: [] })).rejects.toBeInstanceOf(ConflictException);
      expect(await remaining()).toEqual(before);
    }
    await expect(svc.moveCleanUpPlan(ITEM, LAYER, ME, RUN, JOB_NOW, ALL)).rejects.toThrow('A phone has read this layer, so no.');
    await setMove(SAME_MOVE);
  });

  it('reads the flag again under the item lock, so a phone read between the plan and the removal removes nothing', async () => {
    await att(51, GONE, JOB_NOW);
    const internals = svc as unknown as { featuresWithoutRow: (...a: unknown[]) => Promise<Set<string>> };
    const real = internals.featuresWithoutRow.bind(svc);
    try {
      internals.featuresWithoutRow = async (...a: unknown[]) => {
        const gone = await real(...a);
        await setMove(SAME_MOVE, 'copying', RUN, { allowed: false, reason: 'phone' });
        return gone;
      };
      const before = await remaining();
      await expect(svc.moveCleanUp(ITEM, LAYER, ME, RUN, JOB_NOW, ALL, { staleIds: [], agreeOwnFileIds: [] })).rejects.toBeInstanceOf(ConflictException);
      expect(await remaining()).toEqual(before);
    } finally {
      internals.featuresWithoutRow = real;
      await setMove(SAME_MOVE);
    }
  });

  it('reads the state and the run id again under the item lock right before removing, so a switch in between loses nothing', async () => {
    await att(40, LIVE, JOB_OLD);
    await att(41, GONE, JOB_NOW); // a copy orphan: the clean-up removes it without being asked
    const internals = svc as unknown as { featuresWithoutRow: (...a: unknown[]) => Promise<Set<string>> };
    const real = internals.featuresWithoutRow.bind(svc);
    try {
      for (const flip of [
        () => setMove(SAME_MOVE, 'verified'), // the move went on to verified, then switched
        () => setMove(SAME_MOVE, 'copying', 'a-newer-run'), // another computer started a new run
        () => setMove(SAME_MOVE, 'abandoned'),
      ]) {
        internals.featuresWithoutRow = async (...a: unknown[]) => {
          const gone = await real(...a);
          await flip(); // between the plan and the removal
          return gone;
        };
        const before = await remaining();
        await expect(svc.moveCleanUp(ITEM, LAYER, ME, RUN, JOB_NOW, ALL, { staleIds: [file(40)], agreeOwnFileIds: [] })).rejects.toBeInstanceOf(BadRequestException);
        expect(await remaining()).toEqual(before);
        await setMove(SAME_MOVE);
      }
    } finally {
      internals.featuresWithoutRow = real;
      await setMove(SAME_MOVE);
    }
    // And with nothing changing in between, the same call removes them.
    const res = await svc.moveCleanUp(ITEM, LAYER, ME, RUN, JOB_NOW, ALL, { staleIds: [file(40)], agreeOwnFileIds: [] });
    expect(res.removedIds).toEqual(expect.arrayContaining([file(40), file(41)]));
  });

  it('takes the cut-off from the database clock and refuses one in the future', async () => {
    const first = await svc.moveCleanUpPlan(ITEM, LAYER, ME, RUN, JOB_NOW, ALL);
    const db = (await pool.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now;
    // The cut-off is the database's own time (to the millisecond, rounded up), a moment before this read.
    expect(Math.abs(new Date(first.until).getTime() - db.getTime())).toBeLessThan(5000);
    const future = new Date(db.getTime() + 60_000);
    await expect(svc.moveCleanUpPlan(ITEM, LAYER, ME, RUN, JOB_NOW, { ...ALL, until: future })).rejects.toThrow(/in the future/);
    await expect(svc.moveCleanUp(ITEM, LAYER, ME, RUN, JOB_NOW, { ...ALL, until: future }, { staleIds: [], agreeOwnFileIds: [] })).rejects.toThrow(/in the future/);
    // The value the first page gave back is accepted.
    await expect(svc.moveCleanUpPlan(ITEM, LAYER, ME, RUN, JOB_NOW, { ...ALL, until: new Date(first.until) })).resolves.toBeDefined();
  });

  it('removes nothing when the page runs past its time limit, so a lost lock cannot leave half a page removed', async () => {
    await att(91, GONE, JOB_NOW);
    await att(92, GONE, JOB_NOW);
    await att(93, GONE, JOB_NOW);
    const internals = svc as unknown as {
      moveToTrash: (...a: unknown[]) => Promise<void>;
      cleanUpTimeoutMs: number;
    };
    const real = internals.moveToTrash.bind(svc);
    const realLimit = internals.cleanUpTimeoutMs;
    let calls = 0;
    internals.cleanUpTimeoutMs = 400;
    internals.moveToTrash = async (...a: unknown[]) => {
      calls += 1;
      // The second removal waits longer than the limit, like one stuck behind another person's delete.
      if (calls === 2) await new Promise((r) => setTimeout(r, 1200));
      return real(...a);
    };
    try {
      const before = await remaining();
      await expect(svc.moveCleanUp(ITEM, LAYER, ME, RUN, JOB_NOW, ALL, { staleIds: [], agreeOwnFileIds: [] })).rejects.toThrow();
      // The first removal was rolled back with the rest, and the loop did not carry on without the lock.
      expect(await remaining()).toEqual(before);
      expect(calls).toBeLessThanOrEqual(3);
    } finally {
      internals.moveToTrash = real;
      internals.cleanUpTimeoutMs = realLimit;
    }
    // Once nothing is slow the same page removes all three.
    const res = await svc.moveCleanUp(ITEM, LAYER, ME, RUN, JOB_NOW, ALL, { staleIds: [], agreeOwnFileIds: [] });
    expect(res.removedIds).toEqual(expect.arrayContaining([file(91), file(92), file(93)]));
  });
});
