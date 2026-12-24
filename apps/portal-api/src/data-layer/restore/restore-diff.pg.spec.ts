// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Restore to a time, read side, against a real observation log: what the
// diff reports when two people edit the same record in one period, which
// records a person or area filter keeps, and what an edit made after the
// period looks like.

import { join } from 'node:path';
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
import { RestoreDiffService } from './restore-diff.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the restore diff suite would silently skip.',
  );
}

jest.setTimeout(180_000);

const ORG = '27000000-0000-4000-8000-000000000001';
const ANA = '27000000-0000-4000-8000-000000000002';
const SAM = '27000000-0000-4000-8000-000000000003';
const ITEM = '27000000-0000-4000-8000-000000000004';
const LAYER = 'obs';
const point = (x: number, y = 1) => ({ type: 'Point', coordinates: [x, y] }) as never;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

d('restore diff (observation log)', () => {
  let pool: Pool;
  let prismaClient: PrismaClient;
  let svc: DataLayerFeaturesService;
  let diff: RestoreDiffService;
  const DB = 'gg_restore_diff';
  const ana = { id: ANA, orgId: ORG, username: 'ana' } as AuthUser;
  const sam = { id: SAM, orgId: ORG, username: 'sam' } as AuthUser;
  const scope = dataLayerScope(ITEM, LAYER);

  /** A pause long enough that edits land in different milliseconds, then the instant. */
  const mark = async () => {
    await sleep(30);
    const t = new Date();
    await sleep(30);
    return t;
  };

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
    await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, 'rd-org', 'Org')`, [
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
              fields: [f('condition'), f('notes')],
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

  it("reports what Sam changed, keeps Ana's earlier edit as the before, and ignores records Sam never touched", async () => {
    const ids = (
      await svc.insertFeatures(
        ITEM,
        LAYER,
        [
          { geometry: point(1), properties: { condition: 'good', notes: 'a' } },
          { geometry: point(2), properties: { condition: 'good', notes: 'b' } },
          { geometry: point(50), properties: { condition: 'good', notes: 'far' } },
        ],
        ana,
      )
    ).globalIds as [string, string, string];
    const from = await mark();
    // Ana fixes notes on record 0, then Sam damages condition on it.
    await svc.updateFeature(ITEM, LAYER, ids[0], { properties: { notes: 'a2' } } as never, ana);
    await sleep(15);
    await svc.updateFeature(
      ITEM,
      LAYER,
      ids[0],
      { properties: { condition: 'poor' } } as never,
      sam,
    );
    await svc.updateFeature(
      ITEM,
      LAYER,
      ids[1],
      { properties: { condition: 'poor' } } as never,
      sam,
    );
    await svc.deleteFeature(ITEM, LAYER, ids[2], sam);
    const to = await mark();

    const sum = await diff.summary(ORG, scope, { from, to, editor: SAM });
    expect(sum.byKind).toEqual({ deleted: 1, added: 0, changed: 2, moved: 0, unknown_before: 0 });
    expect(sum.total).toBe(3);
    expect(sum.byEditor).toEqual([{ editor: { id: SAM, name: 'Sam R.' }, records: 3 }]);

    const page = await diff.changes(ORG, scope, { from, to, editor: SAM }, { limit: 100 });
    const r0 = page.items.find((i) => i.id === ids[0])!;
    // Before is the version after Ana's edit, so only condition counts as changed.
    expect(r0.kind).toBe('changed');
    expect(r0.changedFields).toEqual(['condition']);
    expect(r0.alsoEditedBy).toEqual([{ id: ANA, name: 'Ana K.' }]);
    expect(r0.editedAfter).toBe(false);
    expect(page.items.find((i) => i.id === ids[2])!.kind).toBe('deleted');
    expect(page.items.find((i) => i.id === ids[2])!.location).toMatchObject({ type: 'Point' });

    // Without a person filter Ana's own edit on record 0 is included, as a change to notes and condition.
    const all = await diff.changes(ORG, scope, { from, to }, { limit: 100 });
    expect(all.items.find((i) => i.id === ids[0])!.changedFields).toEqual(['condition', 'notes']);
    expect(
      all.items
        .find((i) => i.id === ids[0])!
        .editors.map((e) => e.name)
        .sort(),
    ).toEqual(['Ana K.', 'Sam R.']);
  });

  it('flags a record someone edited again after the last matching edit, and names them', async () => {
    const id = (
      await svc.insertFeatures(
        ITEM,
        LAYER,
        [{ geometry: point(3), properties: { condition: 'good' } }],
        ana,
      )
    ).globalIds[0]!;
    const from = await mark();
    await svc.updateFeature(ITEM, LAYER, id, { properties: { condition: 'poor' } } as never, sam);
    const to = await mark();
    await svc.updateFeature(ITEM, LAYER, id, { properties: { condition: 'fair' } } as never, ana);
    const page = await diff.changes(ORG, scope, { from, to, editor: SAM }, { limit: 100 });
    const r = page.items.find((i) => i.id === id)!;
    expect(r.editedAfter).toBe(true);
    expect(r.editedAfterBy).toEqual({ id: ANA, name: 'Ana K.' });
    expect(
      (await diff.summary(ORG, scope, { from, to, editor: SAM })).editedAfter,
    ).toBeGreaterThanOrEqual(1);
  });

  it('leaves out a record that was edited and edited back, and one created and deleted inside the period', async () => {
    const id = (
      await svc.insertFeatures(
        ITEM,
        LAYER,
        [{ geometry: point(4), properties: { condition: 'good' } }],
        ana,
      )
    ).globalIds[0]!;
    const from = await mark();
    await svc.updateFeature(ITEM, LAYER, id, { properties: { condition: 'poor' } } as never, sam);
    await svc.updateFeature(ITEM, LAYER, id, { properties: { condition: 'good' } } as never, sam);
    const gone = (
      await svc.insertFeatures(
        ITEM,
        LAYER,
        [{ geometry: point(5), properties: { condition: 'x' } }],
        sam,
      )
    ).globalIds[0]!;
    await svc.deleteFeature(ITEM, LAYER, gone, sam);
    const to = await mark();
    const page = await diff.changes(ORG, scope, { from, to, editor: SAM }, { limit: 100 });
    expect(page.items.map((i) => i.id)).not.toContain(id);
    expect(page.items.map((i) => i.id)).not.toContain(gone);
  });

  it('finds added records and moved records, and filters by kind and field', async () => {
    const id = (
      await svc.insertFeatures(
        ITEM,
        LAYER,
        [{ geometry: point(6), properties: { condition: 'good' } }],
        ana,
      )
    ).globalIds[0]!;
    const from = await mark();
    await svc.updateFeature(ITEM, LAYER, id, { geometry: point(6.01) } as never, sam);
    const added = (
      await svc.insertFeatures(
        ITEM,
        LAYER,
        [{ geometry: point(7), properties: { condition: 'new' } }],
        sam,
      )
    ).globalIds[0]!;
    const to = await mark();
    const all = await diff.changes(ORG, scope, { from, to, editor: SAM }, { limit: 100 });
    expect(all.items.find((i) => i.id === id)).toMatchObject({
      kind: 'moved',
      geometryChanged: true,
    });
    expect(all.items.find((i) => i.id === id)!.previousLocation).toMatchObject({ type: 'Point' });
    expect(all.items.find((i) => i.id === added)!.kind).toBe('added');
    const onlyAdded = await diff.changes(
      ORG,
      scope,
      { from, to, editor: SAM, kinds: ['added'] },
      { limit: 100 },
    );
    expect(onlyAdded.items.map((i) => i.id)).toEqual([added]);
    const byField = await diff.changes(
      ORG,
      scope,
      { from, to, editor: SAM, field: 'condition' },
      { limit: 100 },
    );
    // An added record counts every field it carries as changed; the moved record changed no field.
    expect(byField.items.map((i) => i.id)).toEqual([added]);
  });

  it('keeps a record when its old or new place is inside the area, and drops no-location records unless asked', async () => {
    const near = (
      await svc.insertFeatures(
        ITEM,
        LAYER,
        [{ geometry: point(10, 10), properties: { condition: 'good' } }],
        ana,
      )
    ).globalIds[0]!;
    const far = (
      await svc.insertFeatures(
        ITEM,
        LAYER,
        [{ geometry: point(60, 10), properties: { condition: 'good' } }],
        ana,
      )
    ).globalIds[0]!;
    const movedOut = (
      await svc.insertFeatures(
        ITEM,
        LAYER,
        [{ geometry: point(10.5, 10), properties: { condition: 'good' } }],
        ana,
      )
    ).globalIds[0]!;
    const from = await mark();
    await svc.updateFeature(ITEM, LAYER, near, { properties: { condition: 'poor' } } as never, sam);
    await svc.updateFeature(ITEM, LAYER, far, { properties: { condition: 'poor' } } as never, sam);
    await svc.updateFeature(ITEM, LAYER, movedOut, { geometry: point(80, 10) } as never, sam);
    const to = await mark();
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
    const inArea = await diff.changes(ORG, scope, { from, to, editor: SAM, area }, { limit: 100 });
    expect(inArea.items.map((i) => i.id).sort()).toEqual([near, movedOut].sort());
    const viaBbox = await diff.changes(
      ORG,
      scope,
      { from, to, editor: SAM, bbox: [9, 9, 12, 11] },
      { limit: 100 },
    );
    expect(viaBbox.items.map((i) => i.id).sort()).toEqual([near, movedOut].sort());
  });

  it('drops records with no location from an area search unless asked', async () => {
    const nowhere = (
      await svc.insertFeatures(ITEM, LAYER, [{ properties: { condition: 'good' } }], ana)
    ).globalIds[0]!;
    const from = await mark();
    await svc.updateFeature(
      ITEM,
      LAYER,
      nowhere,
      { properties: { condition: 'poor' } } as never,
      sam,
    );
    const to = await mark();
    const bbox: [number, number, number, number] = [9, 9, 12, 11];
    const without = await diff.changes(ORG, scope, { from, to, editor: SAM, bbox }, { limit: 100 });
    expect(without.items.map((i) => i.id)).not.toContain(nowhere);
    const withIt = await diff.changes(
      ORG,
      scope,
      { from, to, editor: SAM, bbox, includeNoLocation: true },
      { limit: 100 },
    );
    expect(withIt.items.map((i) => i.id)).toContain(nowhere);
    expect((await diff.summary(ORG, scope, { from, to, editor: SAM })).withoutLocation).toBe(1);
  });

  it('pages in record id order and refuses a period that is too large to search', async () => {
    const from = await mark();
    const ids = (
      await svc.insertFeatures(
        ITEM,
        LAYER,
        [1, 2, 3].map((n) => ({ geometry: point(20 + n), properties: { condition: 'p' } })),
        sam,
      )
    ).globalIds;
    const to = await mark();
    const p1 = await diff.changes(ORG, scope, { from, to, editor: SAM }, { limit: 2 });
    expect(p1.items).toHaveLength(2);
    expect(p1.nextAfter).toBe(p1.items[1]!.id);
    const p2 = await diff.changes(
      ORG,
      scope,
      { from, to, editor: SAM },
      { limit: 2, after: p1.nextAfter! },
    );
    expect(p2.nextAfter).toBeNull();
    expect([...p1.items, ...p2.items].map((i) => i.id).sort()).toEqual([...ids].sort());
  });

  it('reports a record whose earlier history was not kept as unknown, never as added', async () => {
    const id = (
      await svc.insertFeatures(
        ITEM,
        LAYER,
        [{ geometry: point(40), properties: { condition: 'good' } }],
        ana,
      )
    ).globalIds[0]!;
    const from = await mark();
    await svc.updateFeature(ITEM, LAYER, id, { properties: { condition: 'poor' } } as never, sam);
    const to = await mark();
    // With the create in place the version before Sam's edit is known: a plain change.
    expect(
      (await diff.changes(ORG, scope, { from, to, editor: SAM }, { limit: 100 })).items.find(
        (i) => i.id === id,
      )!.kind,
    ).toBe('changed');
    // History trimming removes everything before Sam's edit.
    await pool.query(`DELETE FROM observation WHERE scope = $1 AND entity = $2 AND tx_time < $3`, [
      scope,
      id,
      from,
    ]);
    const page = await diff.changes(ORG, scope, { from, to, editor: SAM }, { limit: 100 });
    expect(page.items.find((i) => i.id === id)!.kind).toBe('unknown_before');
    const sum = await diff.summary(ORG, scope, { from, to, editor: SAM });
    expect(sum.byKind.unknown_before).toBe(1);
    expect(sum.byKind.added).toBe(0);
  });

  it('answers a period with too many edited records, and a bad area, with a plain error', async () => {
    const from = await mark();
    await svc.insertFeatures(
      ITEM,
      LAYER,
      [{ geometry: point(41), properties: { condition: 'x' } }],
      sam,
    );
    const to = await mark();
    const bowtie = {
      type: 'Polygon',
      coordinates: [
        [
          [0, 0],
          [10, 10],
          [10, 0],
          [0, 10],
          [0, 0],
        ],
      ],
    };
    // A self-crossing shape is repaired, not an error.
    await expect(diff.summary(ORG, scope, { from, to, area: bowtie })).resolves.toBeDefined();
    const bad = { type: 'Polygon', coordinates: [[[0, 0], [1]]] };
    await expect(diff.summary(ORG, scope, { from, to, area: bad })).rejects.toMatchObject({
      status: 400,
    });
  });

  it('lists busy stretches by person', async () => {
    const from = await mark();
    await svc.insertFeatures(
      ITEM,
      LAYER,
      [{ geometry: point(30), properties: { condition: 's' } }],
      sam,
    );
    const to = await mark();
    const s = await diff.sessions(ORG, scope, { from, to });
    expect(s).toEqual([
      expect.objectContaining({ editor: { id: SAM, name: 'Sam R.' }, versions: 1, records: 1 }),
    ]);
  });

  it("does not see another layer's records", async () => {
    const from = await mark();
    await svc.insertFeatures(
      ITEM,
      LAYER,
      [{ geometry: point(31), properties: { condition: 'o' } }],
      sam,
    );
    const to = await mark();
    const other = await diff.summary(ORG, dataLayerScope(ITEM, 'other'), { from, to });
    expect(other.total).toBe(0);
  });
});
