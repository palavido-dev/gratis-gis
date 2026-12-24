// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Restore to a time, the writer, against a real database and the real write
// path. The numbered tests are the list in design 14.6: the cases where a
// record was edited again after the mistake, which must not lose anyone's
// good work.

import { join } from 'node:path';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';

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
import {
  RestoreSearchService,
  RESTORE_SEARCHES_PER_ORG,
  type RestoreSearchRow,
} from './restore-search.service.js';
import { RestoreApplyService, type RestoreSelection } from './restore-apply.service.js';
import type { RestoreOptions } from './restore-plan.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the restore apply suite would silently skip.',
  );
}

jest.setTimeout(240_000);

const ORG = '29100000-0000-4000-8000-000000000001';
const ORG2 = '29100000-0000-4000-8000-000000000011';
const ANA = '29100000-0000-4000-8000-000000000002';
const SAM = '29100000-0000-4000-8000-000000000003';
const OUTSIDER = '29100000-0000-4000-8000-000000000013';
const ITEM = '29100000-0000-4000-8000-000000000004';
const KEY = 'feature-attachment/' + '33333333-3333-4333-8333-333333333333';
const SITES = 'sites';
const VISITS = 'visits';
const point = (x: number, y = 1) => ({ type: 'Point', coordinates: [x, y] }) as never;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

d('restore apply and undo', () => {
  let pool: Pool;
  let prismaClient: PrismaClient;
  let svc: DataLayerFeaturesService;
  let search: RestoreSearchService;
  let applier: RestoreApplyService;
  const cacheRefresh = { notifySourceWrite: jest.fn(async () => undefined) };
  const bboxRefresh = { noteFeatureWrite: jest.fn() };
  const DB = 'gg_restore_apply';
  const ana = { id: ANA, orgId: ORG, username: 'ana' } as AuthUser;
  const sam = { id: SAM, orgId: ORG, username: 'sam' } as AuthUser;
  const opts = (o: Partial<RestoreOptions> = {}): RestoreOptions => ({
    mode: 'fields',
    removeAdded: false,
    includeEditedAfter: false,
    ...o,
  });

  const mark = async () => {
    await sleep(30);
    const t = new Date();
    await sleep(30);
    return t;
  };
  const make = async (props: Record<string, unknown>, x = 10, layer = SITES): Promise<string> =>
    (await svc.insertFeatures(ITEM, layer, [{ geometry: point(x), properties: props }], ana))
      .globalIds[0]!;
  const live = async (id: string, layer = SITES) =>
    (await svc.listFeatures(ITEM, layer, {})).features.find((f) => String(f.id) === id);
  const versions = async (id: string) =>
    (await pool.query(`SELECT count(*)::int AS n FROM observation WHERE entity = $1`, [id])).rows[0]
      .n as number;
  const upd = (id: string, props: Record<string, unknown>, who: AuthUser, layer = SITES) =>
    svc.updateFeature(ITEM, layer, id, { properties: props } as never, who);
  const find = async (
    user: AuthUser,
    from: Date,
    to: Date,
    editor?: string,
    layer = SITES,
  ): Promise<RestoreSearchRow> => {
    const made = await search.create(user, ITEM, layer, dataLayerScope(ITEM, layer), {
      from,
      to,
      ...(editor ? { editor } : {}),
    });
    return search.get(user.id, made.id, ITEM, layer);
  };
  const apply = (
    user: AuthUser,
    s: RestoreSearchRow,
    sel: RestoreSelection,
    o: RestoreOptions = opts(),
    layer = SITES,
  ) => applier.apply(user, ITEM, layer, s, sel, o);
  const rowOf = async (runId: string, id: string) =>
    (
      await pool.query(`SELECT * FROM restore_run_row WHERE run_id = $1 AND entity = $2`, [
        runId,
        id,
      ])
    ).rows[0];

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
      cacheRefresh as unknown as DerivedLayerCacheRefreshService,
      engine,
      bboxRefresh as unknown as ItemBboxRefreshService,
      { visibleWhere: () => ({}) } as unknown as SharingService,
      { principalForUserId: async () => null } as unknown as AuthSyncService,
    );
    const diff = new RestoreDiffService(prisma);
    search = new RestoreSearchService(prisma, diff, {
      shouldRun: () => true,
    } as unknown as LeaderElectionService);
    applier = new RestoreApplyService(
      prisma,
      search,
      diff,
      svc,
      engine,
      cacheRefresh as unknown as DerivedLayerCacheRefreshService,
      bboxRefresh as unknown as ItemBboxRefreshService,
    );
    await pool.query(
      `INSERT INTO organization (id, slug, name) VALUES ($1, 'ra-org', 'Org'), ($2, 'ra-org2', 'Org2')`,
      [ORG, ORG2],
    );
    for (const [id, org, name, full] of [
      [ANA, ORG, 'ana', 'Ana K.'],
      [SAM, ORG, 'sam', 'Sam R.'],
      [OUTSIDER, ORG2, 'out', 'Out S.'],
    ] as const) {
      await pool.query(
        `INSERT INTO "user" (id, org_id, username, email, full_name, org_role) VALUES ($1, $2, $3, $4, $5, 'admin')`,
        [id, org, name, `${name}@example.test`, full],
      );
    }
    const f = (n: string) => ({ name: n, type: 'string', label: n, nullable: true });
    await pool.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at)
       VALUES ($1, $2, $3, 'data-layer', 'Sites', $4::jsonb, now())`,
      [
        ITEM,
        ORG,
        ANA,
        JSON.stringify({
          version: 3,
          layers: [
            {
              id: SITES,
              label: 'Sites',
              geometryType: 'point',
              syncVersion: 0,
              fields: [f('name'), f('condition'), f('notes')],
            },
            {
              id: VISITS,
              label: 'Visits',
              recordName: 'Visit',
              geometryType: null,
              parentLayerId: SITES,
              parentFkColumn: 'site_id',
              syncVersion: 0,
              fields: [f('visit_notes')],
            },
          ],
        }),
      ],
    );
  });

  afterAll(async () => {
    await prismaClient?.$disconnect();
    await pool?.end();
  });

  beforeEach(async () => {
    // Keep each test inside its own limits.
    await pool.query(`DELETE FROM restore_search`);
  });

  it("1. Ana edits Notes, then Sam edits Condition: restoring Sam leaves Ana's Notes", async () => {
    const id = await make({ condition: 'good', notes: 'n0' });
    const from = await mark();
    await upd(id, { notes: 'ana was here' }, ana);
    await upd(id, { condition: 'poor' }, sam);
    const to = await mark();
    const s = await find(sam, from, to, SAM);
    const { run } = await apply(sam, s, { entities: [id] });
    expect(run.status).toBe('applied');
    expect(run.counts.restored).toBe(1);
    const f = await live(id);
    expect(f!.properties.condition).toBe('good');
    expect(f!.properties.notes).toBe('ana was here');
    const row = await rowOf(run.id, id);
    expect(row.fields).toEqual(['condition']);
  });

  it('2. Sam edits Condition, then Ana edits Condition: the field is left alone and flagged', async () => {
    const id = await make({ condition: 'good' });
    const from = await mark();
    await upd(id, { condition: 'poor' }, sam);
    await upd(id, { condition: 'fair' }, ana);
    const to = await mark();
    const s = await find(sam, from, to, SAM);
    const before = await versions(id);
    const { run } = await apply(sam, s, { entities: [id] });
    expect((await live(id))!.properties.condition).toBe('fair');
    expect(await versions(id)).toBe(before);
    const row = await rowOf(run.id, id);
    expect(row.action).toBe('none');
    expect(row.reason).toBe('changed_again');
    expect(row.left_fields).toEqual(['condition']);
    expect(row.left_by).toBe('Ana K.');
  });

  it('3. Sam edits Condition, Ana later fixes it to the right value: nothing is written', async () => {
    const id = await make({ condition: 'good' });
    const from = await mark();
    await upd(id, { condition: 'poor' }, sam);
    await upd(id, { condition: 'good' }, ana);
    const to = await mark();
    const s = await find(sam, from, to, SAM);
    const before = await versions(id);
    const { run } = await apply(sam, s, { entities: [id] });
    expect(await versions(id)).toBe(before);
    expect((await rowOf(run.id, id)).reason).toBe('nothing_to_do');
  });

  it('4. Edited by Sam, then by Ana after the period: flagged and left alone, unless ticked', async () => {
    const id = await make({ condition: 'good', notes: 'n0' });
    const from = await mark();
    await upd(id, { condition: 'poor' }, sam);
    const to = await mark();
    await upd(id, { notes: 'ana fixed notes' }, ana);
    const s = await find(sam, from, to, SAM);
    const before = await versions(id);
    const r1 = await apply(sam, s, { entities: [id] });
    expect(await versions(id)).toBe(before);
    expect((await live(id))!.properties.condition).toBe('poor');
    expect((await rowOf(r1.run.id, id)).reason).toBe('edited_after');
    // Ticked: the field Sam changed is put back and Ana's notes stay.
    const s2 = await find(sam, from, to, SAM);
    const r2 = await apply(sam, s2, { entities: [id] }, opts({ includeEditedAfter: true }));
    expect(r2.run.counts.restored).toBe(1);
    const f = await live(id);
    expect(f!.properties.condition).toBe('good');
    expect(f!.properties.notes).toBe('ana fixed notes');
  });

  it('5. Edited while the review screen was open: the head guard skips it and says so', async () => {
    const id = await make({ condition: 'good' });
    const from = await mark();
    await upd(id, { condition: 'poor' }, sam);
    const to = await mark();
    const s = await find(sam, from, to, SAM);
    await upd(id, { condition: 'fair' }, ana); // after the list was made
    const { run } = await apply(sam, s, { entities: [id] });
    expect((await live(id))!.properties.condition).toBe('fair');
    expect((await rowOf(run.id, id)).reason).toBe('changed_since_review');
    expect(run.counts.skipped_changed_since_review).toBe(1);
  });

  it('6. Sam deletes, nobody edits: the record returns with the same id, its attachment and its children', async () => {
    const site = await make({ condition: 'good', notes: 'keep me' }, 20);
    const kids = (
      await svc.insertFeatures(
        ITEM,
        VISITS,
        [
          { properties: { site_id: site, visit_notes: 'a' } },
          { properties: { site_id: site, visit_notes: 'b' } },
        ],
        ana,
      )
    ).globalIds;
    await prismaClient.featureAttachment.create({
      data: {
        itemId: ITEM,
        layerId: SITES,
        featureId: site,
        fileName: 'a.jpg',
        mime: 'image/jpeg',
        sizeBytes: 5,
        storageKey: KEY,
        storageUrl: 'u',
        createdBy: ANA,
      },
    });
    const from = await mark();
    await svc.deleteFeature(ITEM, SITES, site, sam, { deleteRelated: true });
    const to = await mark();
    expect(await live(site)).toBeUndefined();
    const sSites = await find(sam, from, to, SAM, SITES);
    const rSites = await apply(sam, sSites, { entities: [site] }, opts(), SITES);
    expect(rSites.run.counts.restored).toBe(1);
    const sVisits = await find(sam, from, to, SAM, VISITS);
    const rVisits = await apply(sam, sVisits, { filters: {} }, opts(), VISITS);
    expect(rVisits.run.counts.restored).toBe(2);
    const back = await live(site);
    expect(back!.properties.notes).toBe('keep me');
    expect(back!.geometry).toEqual({ type: 'Point', coordinates: [20, 1] });
    // The same id, once: no duplicate.
    expect(
      (await svc.listFeatures(ITEM, SITES, {})).features.filter((f) => String(f.id) === site),
    ).toHaveLength(1);
    const visits = (await svc.listFeatures(ITEM, VISITS, {})).features.filter((f) =>
      kids.includes(String(f.id)),
    );
    expect(visits.map((v) => v.properties.site_id)).toEqual([site, site]);
    expect(await prismaClient.featureAttachment.count({ where: { featureId: site } })).toBe(1);
  });

  it('7. A field removed since, or whose type changed since, is dropped and reported', async () => {
    const a = await make({ condition: 'good', notes: 'n0' });
    const b = await make({ condition: 'good' });
    const from = await mark();
    await upd(a, { condition: 'poor', notes: 'oops' }, sam);
    await upd(b, { condition: 'poor' }, sam);
    const to = await mark();
    const s = await find(sam, from, to, SAM);
    // "notes" is removed from the layer afterwards.
    const f = (n: string, type = 'string') => ({ name: n, type, label: n, nullable: true });
    const setFields = async (fs: unknown[]) => {
      const item = (await pool.query(`SELECT data_json FROM item WHERE id = $1`, [ITEM])).rows[0]
        .data_json;
      item.layers[0].fields = fs;
      await pool.query(
        `UPDATE item SET data_json = $2::jsonb, updated_at = now() + interval '1 second' WHERE id = $1`,
        [ITEM, JSON.stringify(item)],
      );
    };
    await setFields([f('condition')]);
    const r1 = await apply(sam, s, { entities: [a] });
    const fa = await live(a);
    expect(fa!.properties.condition).toBe('good');
    expect(fa!.properties.notes).toBe('oops'); // not written: the field no longer exists
    expect((await rowOf(r1.run.id, a)).fields).toEqual(['condition']);
    // "condition" becomes a number: the old text no longer fits, so the record is skipped.
    await setFields([f('condition', 'number'), f('notes')]);
    const s2 = await find(sam, from, to, SAM);
    const r2 = await apply(sam, s2, { entities: [b] });
    expect((await live(b))!.properties.condition).toBe('poor');
    expect((await rowOf(r2.run.id, b)).reason).toBe('fields_gone');
    await setFields([f('condition'), f('notes')]);
  });

  it('8. Undo: a restore is taken back, but not over edits made since', async () => {
    const plain = await make({ condition: 'good', notes: 'n0' }, 31);
    const edited = await make({ condition: 'good', notes: 'n0' }, 32);
    const again = await make({ condition: 'good', notes: 'n0' }, 33);
    const gone = await make({ condition: 'good', notes: 'n0' }, 34);
    const goneEdited = await make({ condition: 'good', notes: 'n0' }, 35);
    const from = await mark();
    for (const id of [plain, edited, again]) await upd(id, { condition: 'poor' }, sam);
    await svc.deleteFeature(ITEM, SITES, gone, sam);
    await svc.deleteFeature(ITEM, SITES, goneEdited, sam);
    const to = await mark();
    const s = await find(sam, from, to, SAM);
    const { run } = await apply(sam, s, { filters: {} });
    expect(run.counts.restored).toBe(5);
    for (const id of [plain, edited, again, gone, goneEdited])
      expect((await live(id))!.properties.condition).toBe('good');
    // Edits after the restore.
    await upd(edited, { notes: 'later note' }, ana); // a field the restore did not write
    await upd(again, { condition: 'fair' }, ana); // the field the restore wrote
    await upd(goneEdited, { notes: 'edited after return' }, ana); // a record the restore brought back
    const undone = await applier.undo(sam, run.id, ITEM, SITES);
    expect(undone.run.status).toBe('undone');
    expect((await live(plain))!.properties.condition).toBe('poor');
    const e = await live(edited);
    expect(e!.properties.condition).toBe('poor');
    expect(e!.properties.notes).toBe('later note'); // Ana's edit survives the undo
    expect((await live(again))!.properties.condition).toBe('fair'); // changed again: left
    expect(await live(gone)).toBeUndefined(); // brought back, untouched: removed again
    expect(await live(goneEdited)).toBeDefined(); // edited since: kept
    expect((await rowOf(run.id, again)).undo_status).toBe('skipped');
    expect((await rowOf(run.id, goneEdited)).undo_reason).toBe('edited_since');
    // Undone once.
    await expect(applier.undo(sam, run.id, ITEM, SITES)).rejects.toMatchObject({ status: 409 });
  });

  it('9. A search or a run of another person or organization cannot be read, applied or undone', async () => {
    const id = await make({ condition: 'good' });
    const from = await mark();
    await upd(id, { condition: 'poor' }, sam);
    const to = await mark();
    const s = await find(sam, from, to, SAM);
    await expect(search.get(ANA, s.id, ITEM, SITES)).rejects.toMatchObject({ status: 404 });
    await expect(search.get(OUTSIDER, s.id, ITEM, SITES)).rejects.toMatchObject({ status: 404 });
    // The list of ids must come from this search.
    const other = await make({ condition: 'x' }, 50);
    await expect(apply(sam, s, { entities: [id, other] })).rejects.toMatchObject({ status: 400 });
    const { run } = await apply(sam, s, { entities: [id] });
    // The controller checks that the caller may restore the layer (same organization,
    // owner or admin); past that check any such person may read and undo a run, so
    // the service itself only binds the run to the item and layer.
    expect((await applier.getRun(ANA, run.id, ITEM, SITES)).by.id).toBe(SAM);
    // Another layer's URL does not reach it either.
    await expect(applier.getRun(SAM, run.id, ITEM, VISITS)).rejects.toMatchObject({ status: 404 });
  });

  it('another person who may restore the layer can undo it, once, and the run says who', async () => {
    const id = await make({ condition: 'good' }, 61);
    const from = await mark();
    await upd(id, { condition: 'poor' }, sam);
    const to = await mark();
    const s = await find(sam, from, to, SAM);
    const { run } = await apply(sam, s, { entities: [id] });
    // Two undos at the same moment: one runs, the other is refused.
    const results = await Promise.allSettled([
      applier.undo(ana, run.id, ITEM, SITES),
      applier.undo(sam, run.id, ITEM, SITES),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r) => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect((refused[0] as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
    const after = await applier.getRun(SAM, run.id, ITEM, SITES);
    expect(after.status).toBe('undone');
    expect(after.undoCounts).toEqual({ undone: 1, skipped: 0 });
    expect([ANA, SAM]).toContain(after.undoneBy?.id);
    // A run of another layer is not reachable by its id.
    await expect(applier.undo(ana, run.id, ITEM, VISITS)).rejects.toMatchObject({ status: 404 });
  });

  it("lists a layer's restores, newest first, by search, with who ran them and who may undo", async () => {
    const id = await make({ condition: 'good' }, 60);
    const from = await mark();
    await upd(id, { condition: 'poor' }, sam);
    const to = await mark();
    const s = await find(sam, from, to, SAM);
    const { run } = await apply(sam, s, { entities: [id] });
    const mine = await applier.listRuns(sam, ITEM, SITES, { searchId: s.id });
    expect(mine.items.map((r) => r.id)).toEqual([run.id]);
    expect(mine.items[0]).toMatchObject({ mine: true, searchId: s.id });
    expect(mine.items[0]!.by.id).toBe(SAM);
    // Another person who may restore the layer sees it but may not undo it.
    const theirs = await applier.listRuns(ana, ITEM, SITES, {});
    expect(theirs.items.find((r) => r.id === run.id)?.mine).toBe(false);
    // Not another layer's, and not a made-up search id.
    expect((await applier.listRuns(sam, ITEM, VISITS, {})).items.some((r) => r.id === run.id)).toBe(
      false,
    );
    await expect(applier.listRuns(sam, ITEM, SITES, { searchId: 'nope' })).rejects.toMatchObject({
      status: 400,
    });
  });

  it('a deleted record comes back with the mistaken edits made before the delete taken out', async () => {
    const id = await make({ condition: 'good', notes: 'n0' }, 91);
    const from = await mark();
    await upd(id, { condition: 'poor' }, sam);
    await svc.deleteFeature(ITEM, SITES, id, sam);
    const to = await mark();
    const s = await find(sam, from, to, SAM);
    const { run } = await apply(sam, s, { entities: [id] });
    expect(run.counts.restored).toBe(1);
    expect((await live(id))!.properties).toMatchObject({ condition: 'good', notes: 'n0' });
    expect((await rowOf(run.id, id)).fields).toEqual(['condition']);
  });

  it('a good edit made between the mistaken edit and the delete survives the restore', async () => {
    const id = await make({ condition: 'good', notes: 'n0' }, 92);
    const other = await make({ condition: 'good', notes: 'n0' }, 93);
    const from = await mark();
    await upd(id, { condition: 'poor' }, sam);
    await upd(id, { notes: 'ana fixed notes' }, ana);
    await svc.deleteFeature(ITEM, SITES, id, sam);
    // And a field somebody else changed in between is left, and flagged.
    await upd(other, { condition: 'poor' }, sam);
    await upd(other, { condition: 'fair' }, ana);
    await svc.deleteFeature(ITEM, SITES, other, sam);
    const to = await mark();
    const s = await find(sam, from, to, SAM);
    const { run } = await apply(sam, s, { entities: [id, other] });
    expect((await live(id))!.properties).toMatchObject({
      condition: 'good',
      notes: 'ana fixed notes',
    });
    expect((await live(other))!.properties.condition).toBe('fair');
    const row = await rowOf(run.id, other);
    expect(row.left_fields).toEqual(['condition']);
    expect(row.left_by).toBe('Ana K.');
    expect(run.counts.partly).toBe(1);
  });

  it('good edits and a move between two mistaken edits survive, for a deleted record and for an edited one', async () => {
    const run2 = async (id: string, del: boolean) => {
      const from = await mark();
      await upd(id, { condition: 'B' }, sam);
      await svc.updateFeature(
        ITEM,
        SITES,
        id,
        { properties: { notes: 'ana' }, geometry: point(50) } as never,
        ana,
      );
      await upd(id, { condition: 'C' }, sam);
      if (del) await svc.deleteFeature(ITEM, SITES, id, sam);
      const to = await mark();
      const s = await find(sam, from, to, SAM);
      return apply(sam, s, { entities: [id] });
    };
    const deleted = await make({ condition: 'A', notes: 'n0' }, 94);
    const r1 = await run2(deleted, true);
    expect(r1.run.counts.restored).toBe(1);
    const a = await live(deleted);
    expect(a!.properties).toMatchObject({ condition: 'A', notes: 'ana' });
    expect((a!.geometry as { coordinates: number[] }).coordinates[0]).toBe(50);
    expect((await rowOf(r1.run.id, deleted)).fields).toEqual(['condition']);
    expect((await rowOf(r1.run.id, deleted)).geometry).toBe(false);

    const edited = await make({ condition: 'A', notes: 'n0' }, 95);
    const r2 = await run2(edited, false);
    expect(r2.run.counts.restored).toBe(1);
    const b = await live(edited);
    expect(b!.properties).toMatchObject({ condition: 'A', notes: 'ana' });
    expect((b!.geometry as { coordinates: number[] }).coordinates[0]).toBe(50);
    expect((await rowOf(r2.run.id, edited)).fields).toEqual(['condition']);
  });

  it('a restore stops at its next chunk when an undo has started in between', async () => {
    const ids: string[] = [];
    const r = await svc.insertFeatures(
      ITEM,
      SITES,
      Array.from({ length: 300 }, (_, j) => ({
        geometry: point(300 + j),
        properties: { condition: 'good' },
      })),
      ana,
    );
    ids.push(...r.globalIds);
    const from = await mark();
    for (const id of ids) await upd(id, { condition: 'poor' }, sam);
    const to = await mark();
    const s = await find(sam, from, to, SAM);
    const dl = (applier as unknown as { dataLayer: DataLayerEngine }).dataLayer;
    const real = dl.commitLayerSync.bind(dl) as (...a: unknown[]) => Promise<unknown>;
    let calls = 0;
    let runId = '';
    let undone: Awaited<ReturnType<RestoreApplyService['undo']>> | null = null;
    const spy = jest.spyOn(dl, 'commitLayerSync').mockImplementation((async (
      ...args: unknown[]
    ) => {
      calls += 1;
      if (calls === 2) {
        // The restore looks stuck: its run is old enough to be undone.
        const run = (
          await pool.query(`SELECT id FROM restore_run ORDER BY created_at DESC LIMIT 1`)
        ).rows[0].id as string;
        await pool.query(
          `UPDATE restore_run SET last_progress_at = now() - interval '20 minutes' WHERE id = $1`,
          [run],
        );
        runId = run;
        undone = await applier.undo(sam, run, ITEM, SITES);
      }
      return real(...args);
    }) as never);
    try {
      const out = await apply(sam, s, { entities: ids });
      expect(out.run.status).toBe('undone');
    } finally {
      spy.mockRestore();
    }
    expect(undone!.run.status).toBe('undone');
    // The first chunk was restored then undone; the second never wrote.
    const wrote = await pool.query(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE undo_status = 'undone')::int AS u
       FROM restore_run_row WHERE written_obs IS NOT NULL AND run_id = $1`,
      [runId],
    );
    expect(wrote.rows[0]).toEqual({ n: 250, u: 250 });
    const good = (await svc.listFeatures(ITEM, SITES, {})).features.filter(
      (f) =>
        (f.properties as { condition?: string }).condition === 'good' && ids.includes(String(f.id)),
    );
    expect(good).toHaveLength(0);
  });

  it('refuses at write time a record whose head moved after it was read', async () => {
    const id = await make({ condition: 'good' }, 94);
    const from = await mark();
    await upd(id, { condition: 'poor' }, sam);
    const to = await mark();
    const s = await find(sam, from, to, SAM);
    const stale = (
      await pool.query(
        `SELECT id, tx_time, attrs FROM observation WHERE entity = $1 ORDER BY tx_time DESC LIMIT 1`,
        [id],
      )
    ).rows[0];
    await upd(id, { condition: 'fair' }, ana); // lands after the read the writer will be shown
    // The writer is shown the old head, as if Ana's edit landed between its read and its write.
    const real = (
      applier as unknown as { heads: (...a: unknown[]) => Promise<Map<string, unknown>> }
    ).heads.bind(applier);
    const spy = jest.spyOn(applier as never, 'heads' as never).mockImplementationOnce((async (
      ...a: unknown[]
    ) => {
      const m = await real(...a);
      m.set(id, {
        id: stale.id,
        kind: 'update',
        txTime: stale.tx_time,
        authorSub: SAM,
        attrs: stale.attrs,
        geometry: null,
        geometryKey: null,
      });
      return m;
    }) as never);
    // The search must have the old head too, so it is built before Ana's edit would matter: rebuild it against the stale head.
    await pool.query(
      `UPDATE restore_candidate SET head_obs = $2 WHERE search_id = $1 AND entity = $3`,
      [s.id, stale.id, id],
    );
    const before = await versions(id);
    const { run } = await apply(sam, s, { entities: [id] });
    spy.mockRestore();
    expect(await versions(id)).toBe(before);
    expect((await live(id))!.properties.condition).toBe('fair');
    expect((await rowOf(run.id, id)).reason).toBe('changed_since_review');
  });

  it('a retry of the same restore says it was restored already', async () => {
    const id = await make({ condition: 'good' }, 95);
    const from = await mark();
    await upd(id, { condition: 'poor' }, sam);
    const to = await mark();
    const s = await find(sam, from, to, SAM);
    await apply(sam, s, { entities: [id] });
    const again = await apply(sam, s, { entities: [id] });
    expect(again.run.counts.skipped_restored_already).toBe(1);
    expect((await rowOf(again.run.id, id)).reason).toBe('restored_already');
  });

  it('after an undo, restoring the same search again says it was changed by the undo', async () => {
    const id = await make({ condition: 'good' }, 99);
    const from = await mark();
    await upd(id, { condition: 'poor' }, sam);
    const to = await mark();
    const s = await find(sam, from, to, SAM);
    const first = await apply(sam, s, { entities: [id] });
    await applier.undo(sam, first.run.id, ITEM, SITES);
    // A search made now sees the undo's version as newer than the period.
    const fresh = await find(sam, from, to, SAM);
    const seen = await search.changes(ORG, dataLayerScope(ITEM, SITES), fresh, {}, { limit: 50 });
    const row = seen.items.find((i) => i.id === id)!;
    expect(row.editedAfter).toBe(true);
    expect(row.editedAfterVia).toBe('undo');
    const again = await apply(sam, s, { entities: [id] });
    expect(again.run.counts.skipped_undone).toBe(1);
    expect((await rowOf(again.run.id, id)).reason).toBe('undone');
    expect((await live(id))!.properties.condition).toBe('poor');
  });

  it('derived layers and the extent are told about restore and undo writes', async () => {
    const id = await make({ condition: 'good' }, 96);
    const gone = await make({ condition: 'good' }, 97);
    const from = await mark();
    await upd(id, { condition: 'poor' }, sam);
    await svc.deleteFeature(ITEM, SITES, gone, sam);
    const to = await mark();
    const s = await find(sam, from, to, SAM);
    cacheRefresh.notifySourceWrite.mockClear();
    bboxRefresh.noteFeatureWrite.mockClear();
    const { run } = await apply(sam, s, { filters: {} });
    expect(cacheRefresh.notifySourceWrite).toHaveBeenCalledWith(
      ITEM,
      SITES,
      expect.arrayContaining([expect.objectContaining({ condition: 'good' })]),
    );
    const kinds = bboxRefresh.noteFeatureWrite.mock.calls.map(
      (c) => (c as unknown as [string, { kind: string }])[1].kind,
    );
    expect(kinds).toEqual(expect.arrayContaining(['update', 'insert']));
    bboxRefresh.noteFeatureWrite.mockClear();
    await applier.undo(sam, run.id, ITEM, SITES);
    const undoKinds = bboxRefresh.noteFeatureWrite.mock.calls.map(
      (c) => (c as unknown as [string, { kind: string }])[1].kind,
    );
    expect(undoKinds).toEqual(expect.arrayContaining(['update', 'delete']));
  });

  it('a run cut short while applying can be seen as partial and undone', async () => {
    const id = await make({ condition: 'good' }, 98);
    const from = await mark();
    await upd(id, { condition: 'poor' }, sam);
    const to = await mark();
    const s = await find(sam, from, to, SAM);
    const { run } = await apply(sam, s, { entities: [id] });
    await pool.query(`UPDATE restore_run SET status = 'applying' WHERE id = $1`, [run.id]);
    await expect(applier.undo(sam, run.id, ITEM, SITES)).rejects.toMatchObject({ status: 409 }); // still running
    await pool.query(
      `UPDATE restore_run SET last_progress_at = now() - interval '20 minutes' WHERE id = $1`,
      [run.id],
    );
    expect((await applier.getRun(SAM, run.id, ITEM, SITES)).status).toBe('partial');
    const undone = await applier.undo(sam, run.id, ITEM, SITES);
    expect(undone.run.status).toBe('undone');
    expect(undone.run.undoCounts).toEqual({ undone: 1, skipped: 0 });
    expect((await live(id))!.properties.condition).toBe('poor');
  });

  it('an undo that stopped long ago can be taken over, a recent one cannot, and a lost claim stops the loop', async () => {
    const id = await make({ condition: 'good' }, 62);
    const from = await mark();
    await upd(id, { condition: 'poor' }, sam);
    const to = await mark();
    const s = await find(sam, from, to, SAM);
    const { run } = await apply(sam, s, { entities: [id] });
    // An undo is running (it began just now): nobody else may start one.
    await pool.query(
      `UPDATE restore_run SET status = 'undoing', undone_by = $2, last_progress_at = now() WHERE id = $1`,
      [run.id, SAM],
    );
    await expect(applier.undo(ana, run.id, ITEM, SITES)).rejects.toMatchObject({ status: 409 });
    // Its last sign of life was long ago: it counts as stuck and is taken over.
    await pool.query(
      `UPDATE restore_run SET last_progress_at = now() - interval '20 minutes' WHERE id = $1`,
      [run.id],
    );
    const out = await applier.undo(ana, run.id, ITEM, SITES);
    expect(out.run.status).toBe('undone');
    expect(out.run.undoneBy?.id).toBe(ANA);
    expect((await live(id))!.properties.condition).toBe('poor');
  });

  it("names records by the layer's name field, a deleted one by its last live version", async () => {
    // An earlier test changes the layer's fields; this one needs a name field.
    await pool.query(
      `UPDATE item SET data_json = jsonb_set(data_json, '{layers,0,fields}', $2::jsonb) WHERE id = $1`,
      [
        ITEM,
        JSON.stringify(
          ['name', 'condition', 'notes'].map((n) => ({
            name: n,
            type: 'string',
            label: n,
            nullable: true,
          })),
        ),
      ],
    );
    const named = await make({ name: 'Pump 3', condition: 'good' }, 63);
    const plain = await make({ condition: 'good' }, 64);
    const from = await mark();
    await svc.deleteFeature(ITEM, SITES, named, sam);
    await upd(plain, { condition: 'poor' }, sam);
    const to = await mark();
    const s = await find(sam, from, to, SAM);
    const { run } = await apply(sam, s, { entities: [named, plain] });
    const rows = await applier.runRows(SAM, run.id, ITEM, SITES, { limit: 10, orgId: ORG });
    const by = new Map(rows.items.map((r) => [r.id, r.name]));
    expect(by.get(named)).toBe('Pump 3');
    expect(by.get(plain)).toBeNull();
    // Without an organization the names are simply left out.
    const bare = await applier.runRows(SAM, run.id, ITEM, SITES, { limit: 10 });
    expect(bare.items.every((r) => r.name === null)).toBe(true);
  });

  it('compares one record: before, the mistaken version and now, field by field', async () => {
    const id = await make({ condition: 'good', notes: 'n0' }, 65);
    const from = await mark();
    await upd(id, { condition: 'poor' }, sam);
    const to = await mark();
    await upd(id, { notes: 'n1' }, ana); // after the period
    const s = await find(sam, from, to, SAM);
    const c = await search.compare(ORG, `data_layer:${ITEM}:${SITES}`, s, id);
    expect(c.kind).toBe('changed');
    expect(c.before?.deleted).toBe(false);
    expect(c.mistaken?.by?.id).toBe(SAM);
    expect(c.now?.by?.id).toBe(ANA);
    const byName = new Map(c.fields.map((f) => [f.name, f]));
    expect(byName.get('condition')).toMatchObject({
      before: 'good',
      mistaken: 'poor',
      now: 'poor',
      changedInPeriod: true,
      changedSince: false,
    });
    // Changed after the period, not in it.
    expect(byName.get('notes')).toMatchObject({ changedInPeriod: false, changedSince: true });
    expect(c.geometry.changedInPeriod).toBe(false);
    // A record that is not in this search is not found.
    const other = await make({ condition: 'x' }, 66);
    await expect(
      search.compare(ORG, `data_layer:${ITEM}:${SITES}`, s, other),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('whole mode puts a record back as it was, but not one somebody else edited', async () => {
    const clean = await make({ condition: 'good', notes: 'n0' }, 41);
    const shared = await make({ condition: 'good', notes: 'n0' }, 42);
    const from = await mark();
    await upd(clean, { condition: 'poor', notes: 'x' }, sam);
    await upd(shared, { condition: 'poor' }, sam);
    await upd(shared, { notes: 'ana' }, ana);
    const to = await mark();
    const s = await find(sam, from, to, SAM);
    const { run } = await apply(sam, s, { entities: [clean, shared] }, opts({ mode: 'whole' }));
    const f = await live(clean);
    expect(f!.properties).toMatchObject({ condition: 'good', notes: 'n0' });
    expect((await live(shared))!.properties).toMatchObject({ condition: 'poor', notes: 'ana' });
    expect((await rowOf(run.id, shared)).reason).toBe('edited_by_others');
  });

  it('moves a record back to where it was, and leaves one that was moved again', async () => {
    const a = await make({ condition: 'good' }, 61);
    const b = await make({ condition: 'good' }, 62);
    const from = await mark();
    await svc.updateFeature(ITEM, SITES, a, { geometry: point(70) } as never, sam);
    await svc.updateFeature(ITEM, SITES, b, { geometry: point(71) } as never, sam);
    await svc.updateFeature(ITEM, SITES, b, { geometry: point(72) } as never, ana);
    const to = await mark();
    const s = await find(sam, from, to, SAM);
    await apply(sam, s, { entities: [a, b] });
    expect((await live(a))!.geometry).toEqual({ type: 'Point', coordinates: [61, 1] });
    expect((await live(b))!.geometry).toEqual({ type: 'Point', coordinates: [72, 1] });
  });

  it('removes added records only when asked, and not ones edited since', async () => {
    const from = await mark();
    const keep = await make({ condition: 'new' }, 81);
    const edited = await make({ condition: 'new' }, 82);
    const to = await mark();
    await upd(edited, { notes: 'ana' }, ana);
    const s = await find(ana, from, to, ANA);
    const r0 = await apply(ana, s, { filters: {} });
    expect(r0.run.counts.skipped_remove_added_off).toBe(1);
    expect(r0.run.counts.skipped_edited_after).toBe(1);
    expect(await live(keep)).toBeDefined();
    const s2 = await find(ana, from, to, ANA);
    const r1 = await apply(
      ana,
      s2,
      { filters: {} },
      opts({ removeAdded: true, includeEditedAfter: true }),
    );
    expect(await live(keep)).toBeUndefined();
    expect(await live(edited)).toBeDefined();
    expect((await rowOf(r1.run.id, edited)).reason).toBe('edited_by_others');
  });

  describe('in the background (more than 500 records)', () => {
    const seedMistakes = async (n: number, base: number) => {
      const r = await svc.insertFeatures(
        ITEM,
        SITES,
        Array.from({ length: n }, (_, j) => ({
          geometry: point(base + j),
          properties: { condition: 'good' },
        })),
        ana,
      );
      const from = await mark();
      for (const id of r.globalIds) await upd(id, { condition: 'poor' }, sam);
      const to = await mark();
      return { ids: r.globalIds, from, to };
    };
    const conditions = async (ids: string[]) => {
      const all = (await svc.listFeatures(ITEM, SITES, {})).features;
      const want = new Set(ids);
      return all
        .filter((f) => want.has(String(f.id)))
        .map((f) => (f.properties as { condition?: string }).condition);
    };

    it('queues a big restore, a worker writes it in chunks, and a big undo goes the same way', async () => {
      const { ids, from, to } = await seedMistakes(600, 2000);
      const s = await find(sam, from, to, SAM);
      const out = await apply(sam, s, { entities: ids });
      expect(out.run.status).toBe('queued');
      expect(out.run.background).toBe(true);
      expect(out.run.counts.selected).toBe(600);
      expect(new Set(await conditions(ids))).toEqual(new Set(['poor']));
      // A queued restore cannot be undone yet.
      await expect(applier.undo(sam, out.run.id, ITEM, SITES)).rejects.toMatchObject({
        status: 409,
      });

      const job = (await applier.claimJob())!;
      expect(job).toMatchObject({ id: out.run.id, work: 'apply', userId: SAM, orgId: ORG });
      expect(await applier.claimJob()).toBeNull();
      expect((await applier.getRun(SAM, out.run.id, ITEM, SITES)).status).toBe('applying');
      await applier.runJob(job, sam);
      const done = await applier.getRun(SAM, out.run.id, ITEM, SITES);
      expect(done.status).toBe('applied');
      expect(done.background).toBe(false);
      expect(done.counts.restored).toBe(600);
      expect(new Set(await conditions(ids))).toEqual(new Set(['good']));
      const pick = await pool.query(`SELECT 1 FROM restore_run_pick WHERE run_id = $1`, [
        out.run.id,
      ]);
      expect(pick.rowCount).toBe(0);

      const undoing = await applier.undo(sam, out.run.id, ITEM, SITES);
      expect(undoing.run.status).toBe('undoing');
      expect(undoing.run.background).toBe(true);
      expect(undoing.run.undoProgress).toEqual({ done: 0, total: 600 });
      const ujob = (await applier.claimJob())!;
      expect(ujob).toMatchObject({ id: out.run.id, work: 'undo', userId: SAM });
      await applier.runJob(ujob, sam);
      const undone = await applier.getRun(SAM, out.run.id, ITEM, SITES);
      expect(undone.status).toBe('undone');
      expect(undone.undoCounts).toEqual({ undone: 600, skipped: 0 });
      expect(new Set(await conditions(ids))).toEqual(new Set(['poor']));
    });

    it('cancels a waiting restore, and a worker that lost its hold writes nothing more', async () => {
      const { ids, from, to } = await seedMistakes(510, 4000);
      const s = await find(sam, from, to, SAM);
      const first = await apply(sam, s, { entities: ids });
      const cancelled = await applier.cancel(sam, first.run.id, ITEM, SITES);
      expect(cancelled.run.status).toBe('cancelled');
      expect(cancelled.run.note).toMatch(/Stopped by/);
      expect(await applier.claimJob()).toBeNull();
      await expect(applier.cancel(sam, first.run.id, ITEM, SITES)).rejects.toMatchObject({
        status: 409,
      });

      const s2 = await find(sam, from, to, SAM);
      const out = await apply(sam, s2, { entities: ids });
      const old = (await applier.claimJob())!;
      // Its worker went quiet: another worker takes the run over.
      await pool.query(
        `UPDATE restore_run SET last_progress_at = now() - interval '5 minutes' WHERE id = $1`,
        [out.run.id],
      );
      const fresh = (await applier.claimJob())!;
      expect(fresh.id).toBe(out.run.id);
      expect(fresh.claim).not.toBe(old.claim);
      await applier.runJob(old, sam);
      expect((await applier.getRun(SAM, out.run.id, ITEM, SITES)).counts.restored).toBe(0);
      expect(new Set(await conditions(ids))).toEqual(new Set(['poor']));
      await applier.runJob(fresh, sam);
      const done = await applier.getRun(SAM, out.run.id, ITEM, SITES);
      expect(done.status).toBe('applied');
      expect(done.counts.restored).toBe(510);
      expect(new Set(await conditions(ids))).toEqual(new Set(['good']));
    });

    it('never says applied for a run whose chosen records are missing, and saves run and records together', async () => {
      const { ids, from, to } = await seedMistakes(505, 8000);
      const s = await find(sam, from, to, SAM);
      // The records cannot be saved: nothing is left behind, so no worker can find a run without them.
      const before = (await pool.query(`SELECT count(*)::int AS n FROM restore_run`)).rows[0].n;
      await pool.query(`ALTER TABLE restore_run_pick RENAME TO restore_run_pick_off`);
      try {
        await expect(apply(sam, s, { entities: ids })).rejects.toBeDefined();
      } finally {
        await pool.query(`ALTER TABLE restore_run_pick_off RENAME TO restore_run_pick`);
      }
      expect((await pool.query(`SELECT count(*)::int AS n FROM restore_run`)).rows[0].n).toBe(
        before,
      );
      expect(await applier.claimJob()).toBeNull();

      // A run that somehow has no records (kept apart from the run) ends with a note, never as applied.
      const out = await apply(sam, s, { entities: ids });
      await pool.query(`DELETE FROM restore_run_pick WHERE run_id = $1`, [out.run.id]);
      const job = (await applier.claimJob())!;
      await applier.runJob(job, sam);
      const run = await applier.getRun(SAM, out.run.id, ITEM, SITES);
      expect(run.status).toBe('partial');
      expect(run.note).toMatch(/Nothing was changed/);
      expect(run.counts.restored).toBe(0);
      expect(new Set(await conditions(ids))).toEqual(new Set(['poor']));
    });

    it('asks again before each chunk whether the person may still restore, and a background undo can be stopped', async () => {
      const { ids, from, to } = await seedMistakes(600, 10_000);
      const s = await find(sam, from, to, SAM);
      const out = await apply(sam, s, { entities: ids });
      const job = (await applier.claimJob())!;
      let asked = 0;
      await expect(
        applier.runJob(job, sam, async () => {
          asked += 1;
          return asked === 1; // yes before the first chunk, no before the second
        }),
      ).rejects.toThrow(/no longer has access/);
      await applier.failJob(job, 'The restore stopped because the person no longer has access.');
      const run = await applier.getRun(SAM, out.run.id, ITEM, SITES);
      expect(run.status).toBe('partial');
      expect(run.counts.restored).toBe(250);
      expect(run.note).toMatch(/no longer has access/);

      // What it did can be undone (250 records, so in the request).
      const undone = await applier.undo(sam, out.run.id, ITEM, SITES);
      expect(undone.run.status).toBe('undone');
      expect(undone.run.undoCounts).toEqual({ undone: 250, skipped: 0 });
    });

    it('stops a waiting background undo, which stays as it was and can be undone again', async () => {
      const { ids, from, to } = await seedMistakes(520, 12_000);
      const s = await find(sam, from, to, SAM);
      const out = await apply(sam, s, { entities: ids });
      await applier.runJob((await applier.claimJob())!, sam);
      const undoing = await applier.undo(sam, out.run.id, ITEM, SITES);
      expect(undoing.run).toMatchObject({ status: 'undoing', background: true });
      const stopped = await applier.cancel(sam, out.run.id, ITEM, SITES);
      expect(stopped.run.status).toBe('partial');
      expect(stopped.run.note).toMatch(/undo was stopped/);
      expect(await applier.claimJob()).toBeNull();
      expect(new Set(await conditions(ids))).toEqual(new Set(['good']));
      // Undo again: it goes to the worker and finishes.
      const again = await applier.undo(sam, out.run.id, ITEM, SITES);
      expect(again.run.background).toBe(true);
      await applier.runJob((await applier.claimJob())!, sam);
      expect((await applier.getRun(SAM, out.run.id, ITEM, SITES)).status).toBe('undone');
      expect(new Set(await conditions(ids))).toEqual(new Set(['poor']));
    });

    it('a job that cannot go on ends as partial with a note, and can still be undone', async () => {
      const { ids, from, to } = await seedMistakes(505, 6000);
      const s = await find(sam, from, to, SAM);
      const out = await apply(sam, s, { entities: ids });
      const job = (await applier.claimJob())!;
      await applier.failJob(job, 'The restore stopped because the person no longer has access.');
      const run = await applier.getRun(SAM, out.run.id, ITEM, SITES);
      expect(run.status).toBe('partial');
      expect(run.note).toMatch(/no longer has access/);
      expect(run.background).toBe(false);
    });
  });

  it('refuses more than it can restore at once, and an empty or doubled choice', async () => {
    const s = await find(
      sam,
      new Date(Date.now() - 2 * 86_400_000),
      new Date(Date.now() - 86_400_000),
      SAM,
    );
    await expect(apply(sam, s, { entities: [] })).rejects.toMatchObject({ status: 400 });
    await expect(apply(sam, s, { entities: ['x'], filters: {} } as never)).rejects.toMatchObject({
      status: 400,
    });
    await expect(apply(sam, s, { filters: {} })).rejects.toMatchObject({ status: 400 }); // nothing matches
  });

  it('at the organization limit, closes only an idle search and tells its owner why', async () => {
    const from = new Date(Date.now() - 3600_000);
    const to = new Date();
    const seed = async (n: number, idleMinutes: number) => {
      for (let i = 0; i < n; i += 1) {
        await pool.query(
          `INSERT INTO restore_search (org_id, item_id, layer_key, user_id, from_time, to_time, expires_at, last_used_at)
           VALUES ($1,$2,$3,$4,$5,$6, now() + interval '1 day', now() - ($7 || ' minutes')::interval)`,
          [ORG, ITEM, SITES, ANA, from, to, String(idleMinutes + i)],
        );
      }
    };
    await seed(RESTORE_SEARCHES_PER_ORG, 1);
    // All in use: refuse, plainly, and close nothing.
    await expect(find(sam, from, to, SAM)).rejects.toMatchObject({ status: 429 });
    expect(
      (await pool.query(`SELECT count(*)::int AS n FROM restore_search WHERE closed_at IS NULL`))
        .rows[0].n,
    ).toBe(RESTORE_SEARCHES_PER_ORG);
    // One has been idle for a while: it is closed, and only that one.
    await pool.query(
      `UPDATE restore_search SET last_used_at = now() - interval '3 hours'
       WHERE id = (SELECT id FROM restore_search ORDER BY last_used_at ASC LIMIT 1)`,
    );
    const closed = (
      await pool.query(`SELECT id FROM restore_search ORDER BY last_used_at ASC LIMIT 1`)
    ).rows[0].id as string;
    const s = await find(sam, from, to, SAM);
    expect(s.id).toBeDefined();
    expect(
      (await pool.query(`SELECT closed_at FROM restore_search WHERE id = $1`, [closed])).rows[0]
        .closed_at,
    ).not.toBeNull();
    expect(
      (await pool.query(`SELECT count(*)::int AS n FROM restore_search WHERE closed_at IS NULL`))
        .rows[0].n,
    ).toBe(RESTORE_SEARCHES_PER_ORG);
    // Its owner reads "closed to make room", not "expired".
    await pool.query(`UPDATE restore_search SET user_id = $2 WHERE id = $1`, [closed, SAM]);
    await expect(search.get(SAM, closed, ITEM, SITES)).rejects.toMatchObject({
      status: 404,
      response: { message: expect.stringContaining('closed to make room') },
    });
  });
});
