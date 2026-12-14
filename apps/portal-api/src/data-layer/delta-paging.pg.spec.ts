// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Conformance for the delta sync protocol (docs/sync-protocol.md).
// Runs the real service and engine against a migrated Postgres in its
// own database.
//
// - A single write batch shares one syncVersion. A batch larger than
//   the page must still page completely with the (since, after)
//   cursor, with no row skipped and none repeated.
// - Row scope is decided by the entity's create observation, so a
//   supervisor's edit or delete of a field worker's row reaches that
//   worker.
// - A geo limit is decided per entity: a feature moved out of the
//   clip arrives as a delete, and a feature never inside stays
//   invisible.
// - The optional bbox (the area a device cached) works the same way,
//   alone or together with the geo limit.

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { BadRequestException } from '@nestjs/common';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { DataLayerFeaturesService } from './features.service.js';
import { DataLayerEngine, type DeltaChange } from '../engine/data-layer.js';
import { EngineService } from '../engine/engine.service.js';
import { TileCacheService } from '../engine/tile-cache.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { ItemBboxRefreshService } from '../items/item-bbox-refresh.service.js';
import type { DerivedLayerCacheRefreshService } from '../derived-layers/cache-refresh.service.js';
import type { SharingService } from '../items/sharing.service.js';
import type { AuthSyncService } from '../auth/auth-sync.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the delta paging suite would silently skip.',
  );
}

jest.setTimeout(240_000);

const DB = 'gg_delta_paging';
const ORG = '40000000-0000-4000-8000-000000000001';
const WORKER = '40000000-0000-4000-8000-000000000002';
const SUPERVISOR = '40000000-0000-4000-8000-000000000005';
const ITEM = '40000000-0000-4000-8000-000000000003';
const BULK = 'layer-bulk';
const SCOPED = 'layer-scoped';
const KIDS = 'layer-kids';

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

d('delta sync protocol on migrated PostGIS', () => {
  let pool: Pool;
  let prismaClient: PrismaClient;
  let service: DataLayerFeaturesService;
  let engine: DataLayerEngine;
  // Built lazily: describe.skip still runs this body without a URL.
  let dbUrl = '';

  const worker = { id: WORKER, orgId: ORG, username: 'worker' } as AuthUser;
  const supervisor = { id: SUPERVISOR, orgId: ORG, username: 'boss' } as AuthUser;
  const point = (x: number, y = 0) => ({ type: 'Point' as const, coordinates: [x, y] as [number, number] });

  /** Walk every page the way a conforming client does. */
  async function walk(
    layerId: string,
    since: number,
    limit: number,
    opts: {
      ownRowsOnly?: boolean;
      userId?: string;
      geoLimit?: unknown;
      bbox?: [number, number, number, number];
      parentFkAnyFilter?: { column: string; parentIds: string[] };
    } = {},
  ): Promise<{ changes: DeltaChange[]; head: number; pages: number }> {
    const changes: DeltaChange[] = [];
    let after: string | undefined;
    let cursor = since;
    for (let pages = 1; pages < 1000; pages += 1) {
      const body = await service.listDelta(ITEM, layerId, cursor, {
        limit,
        ...(after !== undefined ? { after } : {}),
        ...(opts.ownRowsOnly ? { ownRowsOnly: true, userId: opts.userId! } : {}),
        ...(opts.geoLimit !== undefined
          ? { geoLimit: opts.geoLimit as never }
          : {}),
        ...(opts.bbox !== undefined ? { bbox: opts.bbox } : {}),
        ...(opts.parentFkAnyFilter !== undefined
          ? { parentFkAnyFilter: opts.parentFkAnyFilter, isTable: true }
          : {}),
      });
      changes.push(...body.changes);
      if (!body.truncated) return { changes, head: body.syncVersion, pages };
      expect(body.nextSince).toBe(body.changes[body.changes.length - 1]!.syncVersion);
      expect(body.nextAfter).toBe(body.changes[body.changes.length - 1]!.observationId);
      cursor = body.nextSince!;
      after = body.nextAfter!;
    }
    throw new Error('delta walk did not finish');
  }

  beforeAll(async () => {
    dbUrl = databaseUrl(TEST_URL!, DB);
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    applyTestMigrations(dbUrl, join(__dirname, '../../prisma/migrations'));
    pool = new Pool({ connectionString: dbUrl, max: 4 });
    prismaClient = new PrismaClient({
      adapter: new PrismaPg({ connectionString: dbUrl, max: 4 }),
    });
    const prisma = prismaClient as unknown as PrismaService;
    engine = new DataLayerEngine(
      new EngineService(prisma),
      prisma,
      new TileCacheService(),
    );
    service = new DataLayerFeaturesService(
      prisma,
      { notifySourceWrite: async () => undefined } as unknown as DerivedLayerCacheRefreshService,
      engine,
      { noteFeatureWrite: () => undefined } as unknown as ItemBboxRefreshService,
      { visibleWhere: () => ({}) } as unknown as SharingService,
      { principalForUserId: async () => null } as unknown as AuthSyncService,
    );
    await pool.query(
      `INSERT INTO organization (id, slug, name) VALUES ($1, 'delta-org', 'Delta Org')`,
      [ORG],
    );
    for (const [id, name] of [[WORKER, 'worker'], [SUPERVISOR, 'boss']] as const) {
      await pool.query(
        `INSERT INTO "user" (id, org_id, username, email, full_name, org_role)
         VALUES ($1, $2, $3, $4, $3, 'viewer')`,
        [id, ORG, name, `${name}@example.test`],
      );
    }
    const fields = [{ name: 'value', type: 'number', label: 'Value', nullable: true }];
    await pool.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at)
       VALUES ($1, $2, $3, 'data-layer', 'Delta layer', $4::jsonb, now())`,
      [
        ITEM,
        ORG,
        WORKER,
        JSON.stringify({
          version: 3,
          layers: [
            { id: BULK, syncVersion: 0, fields },
            { id: SCOPED, syncVersion: 0, fields },
            {
              id: KIDS,
              geometryType: null,
              parentLayerId: SCOPED,
              parentFkColumn: 'parent_id',
              syncVersion: 0,
              fields: [{ name: 'note', type: 'string', label: 'Note', nullable: true }],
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

  it('pages a single-version import larger than the page completely', async () => {
    const big = Array.from({ length: 2_500 }, (_, i) => ({
      geometry: point(i / 100),
      properties: { value: i },
    }));
    const created = await service.insertFeatures(ITEM, BULK, big, worker);
    expect(created.inserted).toBe(2_500);
    // A second, smaller batch after the big one.
    await service.insertFeatures(
      ITEM,
      BULK,
      [{ geometry: point(99), properties: { value: -1 } }],
      worker,
    );

    const all = await walk(BULK, 0, 1_000);
    expect(all.pages).toBe(3);
    expect(all.head).toBe(2);
    expect(all.changes).toHaveLength(2_501);
    const ids = new Set(all.changes.map((c) => c.observationId));
    expect(ids.size).toBe(2_501);
    expect(new Set(all.changes.map((c) => c.entity)).size).toBe(2_501);
    expect(all.changes.slice(0, 2_500).every((c) => c.syncVersion === 1)).toBe(true);
    expect(all.changes[2_500]!.syncVersion).toBe(2);
    // Rows carry what a full read inlines.
    const first = all.changes[0]!;
    expect(first.createdBy).toBe(WORKER);
    expect(first.createdAt).toBe(first.txTime);

    // The old since-only walk (since = last.syncVersion) loses the
    // rest of version 1. This is the bug the cursor fixes.
    const page1 = await service.listDelta(ITEM, BULK, 0, { limit: 1_000 });
    expect(page1.truncated).toBe(true);
    const legacy = await service.listDelta(ITEM, BULK, page1.changes[999]!.syncVersion, {
      limit: 1_000,
    });
    expect(legacy.changes).toHaveLength(1);
  });

  it('refuses an after that is not a row of this layer at since', async () => {
    const page1 = await service.listDelta(ITEM, BULK, 0, { limit: 10 });
    await expect(
      service.listDelta(ITEM, BULK, 2, { limit: 10, after: page1.nextAfter! }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.listDelta(ITEM, BULK, 1, {
        limit: 10,
        after: '00000000-0000-4000-8000-000000000099',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('own rows: scope follows the create, so a supervisor edit and delete reach the worker', async () => {
    const mine = await service.insertFeatures(
      ITEM,
      SCOPED,
      [
        { geometry: point(1, 1), properties: { value: 1 } },
        { geometry: point(2, 2), properties: { value: 2 } },
      ],
      worker,
    );
    const theirs = await service.insertFeatures(
      ITEM,
      SCOPED,
      [{ geometry: point(3, 3), properties: { value: 3 } }],
      supervisor,
    );
    const [editMe, deleteMe] = mine.globalIds;
    const [theirRow] = theirs.globalIds;
    const seeded = (await service.listDelta(ITEM, SCOPED, 0, { limit: 1 })).syncVersion;

    const principal = { sub: SUPERVISOR, displayName: 'boss' };
    await engine.commitLayerSync(ITEM, SCOPED, async ({ tx, source }) => {
      await engine.writeFeatureUpdate(
        {
          itemId: ITEM,
          layerId: SCOPED,
          globalId: editMe!,
          principal,
          source,
          properties: { value: 10 },
          geometry: point(1, 1),
        },
        tx,
      );
      await engine.writeFeatureDelete(
        { itemId: ITEM, layerId: SCOPED, globalId: deleteMe!, principal, source },
        tx,
      );
      return { wrote: true, value: null };
    });
    // The worker edits the supervisor's row; that must not leak to
    // the worker's own-rows delta.
    await engine.commitLayerSync(ITEM, SCOPED, async ({ tx, source }) => {
      await engine.writeFeatureUpdate(
        {
          itemId: ITEM,
          layerId: SCOPED,
          globalId: theirRow!,
          principal: { sub: WORKER, displayName: 'worker' },
          source,
          properties: { value: 30 },
          geometry: point(3, 3),
        },
        tx,
      );
      return { wrote: true, value: null };
    });

    const own = await walk(SCOPED, seeded, 1_000, { ownRowsOnly: true, userId: WORKER });
    const byEntity = new Map(own.changes.map((c) => [c.entity, c]));
    expect(byEntity.get(editMe!)?.kind).toBe('update');
    expect(byEntity.get(editMe!)?.authorSub).toBe(SUPERVISOR);
    expect(byEntity.get(editMe!)?.createdBy).toBe(WORKER);
    expect(byEntity.get(deleteMe!)?.kind).toBe('delete');
    expect(byEntity.has(theirRow!)).toBe(false);
  });

  it('own rows: a re-created id follows its new creator', async () => {
    // The worker creates and deletes a feature; the supervisor then
    // creates one with the same id. Each observation belongs to the
    // create it follows, so the worker keeps its own create and delete
    // and never receives the supervisor's create.
    const gid = randomUUID();
    const before = (await service.listDelta(ITEM, SCOPED, 0, { limit: 1 })).syncVersion;
    const create = (sub: string) =>
      engine.commitLayerSync(ITEM, SCOPED, async ({ tx, source }) => {
        await engine.writeFeaturesCreateIdempotent(
          [
            {
              itemId: ITEM,
              layerId: SCOPED,
              globalId: gid,
              principal: { sub, displayName: sub },
              source,
              properties: { value: 7 },
              geometry: point(4, 4),
            },
          ],
          tx,
        );
        return { wrote: true, value: null };
      });
    await create(WORKER);
    await engine.commitLayerSync(ITEM, SCOPED, async ({ tx, source }) => {
      await engine.writeFeatureDelete(
        {
          itemId: ITEM,
          layerId: SCOPED,
          globalId: gid,
          principal: { sub: WORKER, displayName: 'worker' },
          source,
        },
        tx,
      );
      return { wrote: true, value: null };
    });
    await create(SUPERVISOR);

    const kinds = async (userId: string) =>
      (await walk(SCOPED, before, 1_000, { ownRowsOnly: true, userId })).changes
        .filter((c) => c.entity === gid)
        .map((c) => `${c.kind}:${c.authorSub}:${c.createdBy}`);
    expect(await kinds(WORKER)).toEqual([
      `create:${WORKER}:${WORKER}`,
      `delete:${WORKER}:${WORKER}`,
    ]);
    expect(await kinds(SUPERVISOR)).toEqual([
      `create:${SUPERVISOR}:${SUPERVISOR}`,
    ]);
  });

  it('child table under an area share: only rows of parents in the area, a re-parent out arrives as a delete', async () => {
    const parents = await service.insertFeatures(
      ITEM,
      SCOPED,
      [
        { geometry: point(1, 1), properties: { value: 1 } },
        { geometry: point(80, 80), properties: { value: 2 } },
      ],
      worker,
    );
    const [parentIn, parentOut] = parents.globalIds as [string, string];
    const made = await service.insertFeatures(
      ITEM,
      KIDS,
      [
        { geometry: null, properties: { parent_id: parentIn, note: 'a' } },
        { geometry: null, properties: { parent_id: parentOut, note: 'b' } },
        { geometry: null, properties: { parent_id: parentIn, note: 'c' } },
      ],
      worker,
    );
    const [stays, outside, reparented] = made.globalIds;
    const seeded = (await service.listDelta(ITEM, KIDS, 0, { limit: 1 })).syncVersion;
    const principal = { sub: SUPERVISOR, displayName: 'boss' };
    await engine.commitLayerSync(ITEM, KIDS, async ({ tx, source }) => {
      for (const [globalId, parent, note] of [
        [stays!, parentIn, 'a2'],
        [outside!, parentOut, 'b2'],
        [reparented!, parentOut, 'c2'],
      ] as const) {
        await engine.writeFeatureUpdate(
          { itemId: ITEM, layerId: KIDS, globalId, principal, source, properties: { parent_id: parent, note }, geometry: null },
          tx,
        );
      }
      return { wrote: true, value: null };
    });
    const clip = { column: 'parent_id', parentIds: [parentIn] };

    // From the start: the two rows of the parent in the area only.
    const full = await walk(KIDS, 0, 1_000, { parentFkAnyFilter: clip });
    expect(new Set(full.changes.map((c) => c.entity))).toEqual(new Set([stays, reparented]));

    // Incremental: the edit of a row still inside, and the row that moved
    // to a parent outside as a delete. The row that was never inside is
    // not sent at all.
    const delta = await walk(KIDS, seeded, 1_000, { parentFkAnyFilter: clip });
    const byEntity = new Map(delta.changes.map((c) => [c.entity, c]));
    expect(delta.changes).toHaveLength(2);
    expect(byEntity.get(stays!)?.kind).toBe('update');
    expect(byEntity.get(stays!)?.properties).toMatchObject({ note: 'a2' });
    expect(byEntity.get(reparented!)?.kind).toBe('delete');
    expect(byEntity.get(reparented!)?.properties).toBeNull();
    expect(byEntity.has(outside!)).toBe(false);

    // The response names the parents the reader can see, so a client notices
    // a parent entering or leaving the area, or an edited share area (which
    // no child row shows). Same parents, any order: same fingerprint.
    const fp = async (ids: string[]) =>
      (await service.listDelta(ITEM, KIDS, 0, { limit: 5, parentFkAnyFilter: { column: 'parent_id', parentIds: ids }, isTable: true }))
        .clipFingerprint;
    expect(await fp([parentIn])).toMatch(/^[0-9a-f]{16}$/);
    expect(await fp([parentIn, parentOut])).toBe(await fp([parentOut, parentIn]));
    expect(await fp([parentIn, parentOut])).not.toBe(await fp([parentIn]));
    // Also on the "nothing changed" answer, which is where a moved parent shows.
    const head = (await service.listDelta(ITEM, KIDS, 0, { limit: 1 })).syncVersion;
    const idle = await service.listDelta(ITEM, KIDS, head, {
      parentFkAnyFilter: { column: 'parent_id', parentIds: [parentIn] },
      isTable: true,
    });
    expect(idle.changes).toHaveLength(0);
    expect(idle.clipFingerprint).toBe(await fp([parentIn]));
    // A table with no area limit carries none.
    expect((await service.listDelta(ITEM, KIDS, 0, { limit: 5, isTable: true })).clipFingerprint).toBeUndefined();

    // No parent in the area: nothing at all.
    const none = await walk(KIDS, 0, 1_000, { parentFkAnyFilter: { column: 'parent_id', parentIds: [] } });
    expect(none.changes).toHaveLength(0);
  });

  it('geo limit: a feature moved out of the clip arrives as a delete', async () => {
    const clip = {
      type: 'Polygon',
      coordinates: [[[-10, -10], [10, -10], [10, 10], [-10, 10], [-10, -10]]],
    };
    const made = await service.insertFeatures(
      ITEM,
      SCOPED,
      [
        { geometry: point(5, 5), properties: { value: 5 } },
        { geometry: point(50, 50), properties: { value: 50 } },
      ],
      worker,
    );
    const [moving, outsider] = made.globalIds;
    const seeded = (await service.listDelta(ITEM, SCOPED, 0, { limit: 1 })).syncVersion;
    const principal = { sub: SUPERVISOR, displayName: 'boss' };
    await engine.commitLayerSync(ITEM, SCOPED, async ({ tx, source }) => {
      for (const [globalId, x] of [[moving!, 60], [outsider!, 55]] as const) {
        await engine.writeFeatureUpdate(
          {
            itemId: ITEM,
            layerId: SCOPED,
            globalId,
            principal,
            source,
            properties: { value: x },
            geometry: point(x, x),
          },
          tx,
        );
      }
      return { wrote: true, value: null };
    });

    const clipped = await walk(SCOPED, seeded, 1_000, { geoLimit: clip });
    const rows = clipped.changes.filter((c) => c.entity === moving || c.entity === outsider);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.entity).toBe(moving);
    expect(rows[0]!.kind).toBe('delete');
    expect(rows[0]!.geometry).toBeNull();
    expect(rows[0]!.properties).toBeNull();
  });

  it('bbox: only changes in the cached area, and a move out arrives as a delete', async () => {
    const made = await service.insertFeatures(
      ITEM,
      SCOPED,
      [
        { geometry: point(-5, -5), properties: { value: 1 } },
        { geometry: point(-7, -7), properties: { value: 2 } },
        { geometry: point(-70, -70), properties: { value: 3 } },
      ],
      worker,
    );
    const [stays, leaves, far] = made.globalIds;
    const seeded = (await service.listDelta(ITEM, SCOPED, 0, { limit: 1 })).syncVersion;
    const principal = { sub: SUPERVISOR, displayName: 'boss' };
    await engine.commitLayerSync(ITEM, SCOPED, async ({ tx, source }) => {
      for (const [globalId, x] of [[stays!, -6], [leaves!, -40], [far!, -71]] as const) {
        await engine.writeFeatureUpdate(
          {
            itemId: ITEM,
            layerId: SCOPED,
            globalId,
            principal,
            source,
            properties: { value: x },
            geometry: point(x, x),
          },
          tx,
        );
      }
      return { wrote: true, value: null };
    });
    const area: [number, number, number, number] = [-10, -10, -1, -1];

    const kinds = (changes: DeltaChange[]) =>
      new Map(
        changes
          .filter((c) => c.entity === stays || c.entity === leaves || c.entity === far)
          .map((c) => [c.entity, c.kind]),
      );
    const boxed = kinds((await walk(SCOPED, seeded, 1_000, { bbox: area })).changes);
    expect(boxed.get(stays!)).toBe('update');
    expect(boxed.get(leaves!)).toBe('delete');
    expect(boxed.has(far!)).toBe(false);

    // Without a bbox every change comes back, as before.
    const whole = kinds((await walk(SCOPED, seeded, 1_000)).changes);
    expect([...whole.values()]).toEqual(['update', 'update', 'update']);

    // With a geo limit as well, a row has to be inside both.
    const clip = {
      type: 'Polygon',
      coordinates: [[[-6.5, -6.5], [0, -6.5], [0, 0], [-6.5, 0], [-6.5, -6.5]]],
    };
    const both = kinds(
      (await walk(SCOPED, seeded, 1_000, { bbox: area, geoLimit: clip })).changes,
    );
    expect(both.get(stays!)).toBe('update');
    expect(both.has(leaves!)).toBe(false);
    expect(both.has(far!)).toBe(false);
  });

  it('geo limit: a tombstone of a feature the caller never saw is not sent', async () => {
    const clip = {
      type: 'Polygon',
      coordinates: [[[-10, -10], [10, -10], [10, 10], [-10, 10], [-10, -10]]],
    };
    const made = await service.insertFeatures(
      ITEM,
      SCOPED,
      [
        { geometry: point(80, 80), properties: { value: 80 } },
        { geometry: point(3, 3), properties: { value: 3 } },
      ],
      supervisor,
    );
    const [hidden, seen] = made.globalIds;
    const principal = { sub: SUPERVISOR, displayName: 'boss' };
    await engine.commitLayerSync(ITEM, SCOPED, async ({ tx, source }) => {
      for (const globalId of [hidden!, seen!]) {
        await engine.writeFeatureDelete(
          { itemId: ITEM, layerId: SCOPED, globalId, principal, source },
          tx,
        );
      }
      return { wrote: true, value: null };
    });

    const clipped = await walk(SCOPED, 0, 1_000, { geoLimit: clip });
    // Nothing about the (80, 80) feature: no create, no tombstone,
    // so neither its id nor its creator reaches this caller.
    expect(clipped.changes.filter((c) => c.entity === hidden)).toEqual([]);
    const visible = clipped.changes.filter((c) => c.entity === seen);
    expect(visible.map((c) => c.kind)).toEqual(['create', 'delete']);
  });
});
