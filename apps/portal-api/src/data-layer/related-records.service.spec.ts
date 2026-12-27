// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, ConflictException, UnprocessableEntityException } from '@nestjs/common';

import { DataLayerFeaturesService } from './features.service.js';
import { normalizeParentKey, normalizeRelationSettingsInData, recordsExistError } from './related-records.js';
import { compareRelatedNewestFirst } from '@gratis-gis/shared-types';
import type { AuthUser } from '../auth/auth-sync.service.js';
import type { DataLayerEngine } from '../engine/data-layer.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { DerivedLayerCacheRefreshService } from '../derived-layers/cache-refresh.service.js';
import type { ItemBboxRefreshService } from '../items/item-bbox-refresh.service.js';
import type { SharingService } from '../items/sharing.service.js';
import type { AuthSyncService } from '../auth/auth-sync.service.js';

/**
 * Related records on the server: a related table's parent key must
 * name a live feature of the parent layer, and deleting a parent
 * deals with its related records by the table's rule (Matt, Dec 6:
 * delete with a warning by default).
 */

const ITEM = '11111111-1111-7111-8111-111111111111';
const SITES = 'lyr_sites';
const VISITS = 'lyr_visits';
const BOTTLES = 'lyr_bottles';
const S1 = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaa1';
const S2 = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaa2';
const GONE = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaa9';
const V1 = 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbb1';
const V2 = 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbb2';
const B1 = 'cccccccc-cccc-7ccc-8ccc-ccccccccccc1';

type Row = { id: string; geometry: unknown; properties: Record<string, unknown> };

function makeUser(): AuthUser {
  return {
    id: 'user-1',
    orgId: 'org-1',
    username: 'u',
    orgRole: 'contributor',
    groupIds: [],
    capabilities: new Set(),
  } as unknown as AuthUser;
}

function setup(opts: { visitRule?: string; bottleRule?: string } = {}) {
  const layers = [
    { id: SITES, label: 'Sites', geometryType: 'point', fields: [{ name: 'name', type: 'string', label: 'Name', nullable: true }] },
    {
      id: VISITS,
      label: 'Sampling visits',
      recordName: 'Sampling visit',
      geometryType: null,
      parentLayerId: SITES,
      parentFkColumn: 'parent_sites_id',
      ...(opts.visitRule ? { onParentDelete: opts.visitRule } : {}),
      fields: [{ name: 'notes', type: 'string', label: 'Notes', nullable: true }],
    },
    {
      id: BOTTLES,
      label: 'Bottles',
      geometryType: null,
      parentLayerId: VISITS,
      parentFkColumn: 'visit_id',
      ...(opts.bottleRule ? { onParentDelete: opts.bottleRule } : {}),
      fields: [{ name: 'code', type: 'string', label: 'Code', nullable: true }],
    },
  ];
  const updatedAt = new Date('2026-03-01T00:00:00.000Z');
  const prisma = {
    // No form is linked to the layer, so no map answer rules apply.
    $queryRaw: jest.fn(async () => []),
    item: {
      findFirst: jest.fn(async () => ({ data: { version: 3, layers }, ownerId: null, updatedAt })),
      findMany: jest.fn(async (args: { where?: { id?: { in?: string[] } } }) =>
        (args.where?.id?.in ?? []).filter((id) => id === ITEM).map((id) => ({ id, updatedAt })),
      ),
    },
  };
  const data: Record<string, Row[]> = {
    [SITES]: [
      { id: S1, geometry: { type: 'Point', coordinates: [0, 0] }, properties: { name: 'SW-03' } },
      { id: S2, geometry: { type: 'Point', coordinates: [1, 1] }, properties: { name: 'SW-04' } },
    ],
    [VISITS]: [
      { id: V1, geometry: null, properties: { parent_sites_id: S1, notes: 'dry' } },
      { id: V2, geometry: null, properties: { parent_sites_id: S1, notes: 'wet' } },
    ],
    [BOTTLES]: [{ id: B1, geometry: null, properties: { visit_id: V1, code: 'A' } }],
  };
  const listFeatures = jest.fn(
    async (args: {
      layerId: string;
      entity?: string;
      entityIds?: string[];
      parentFkAnyFilter?: { column: string; parentIds: string[] };
    }) => {
      let rows = data[args.layerId] ?? [];
      if (args.entity !== undefined) rows = rows.filter((r) => r.id === args.entity);
      if (args.entityIds !== undefined) rows = rows.filter((r) => args.entityIds!.includes(r.id));
      const any = args.parentFkAnyFilter;
      if (any) rows = rows.filter((r) => any.parentIds.includes(String(r.properties[any.column])));
      return { type: 'FeatureCollection' as const, features: rows.map((r) => ({ type: 'Feature', ...r })) };
    },
  );
  const writeFeaturesCreateIdempotent = jest.fn(async (args: Array<{ globalId?: string }>) =>
    args.map((a, i) => ({ globalId: a.globalId ?? `new-${i}`, deduplicated: false })),
  );
  const writeFeatureUpdate = jest.fn(async () => ({ observationId: 'obs' }));
  const writeFeatureDelete = jest.fn(async (_a: { layerId: string; globalId: string }) => ({ observationId: 'obs' }));
  const writeFeaturesDelete = jest.fn(async (a: Array<{ layerId: string; globalId: string }>) =>
    a.map((x) => ({ globalId: x.globalId, observationId: 'obs' })),
  );
  const commitLayerSync = jest.fn(
    async (_i: string, _l: string, run: (ctx: { tx: object; source: object; syncVersion: number }) => Promise<{ wrote: boolean; value: unknown }>) =>
      ({ syncVersion: 1, ...(await run({ tx: {}, source: {}, syncVersion: 1 })) }),
  );
  const commitLayersSync = jest.fn(
    async (_i: string, _ls: string[], run: (ctx: { tx: object; sourceFor: () => object }) => Promise<{ wroteLayers: Set<string>; value: unknown }>) =>
      run({ tx: {}, sourceFor: () => ({}) }),
  );
  const engine = {
    listFeatures,
    writeFeaturesCreateIdempotent,
    writeFeatureUpdate,
    writeFeatureDelete,
    writeFeaturesDelete,
    commitLayerSync,
    commitLayersSync,
    readLayerSyncVersion: jest.fn(async () => 1),
  };
  const service = new DataLayerFeaturesService(
    prisma as unknown as PrismaService,
    { notifySourceWrite: jest.fn(() => Promise.resolve()) } as unknown as DerivedLayerCacheRefreshService,
    engine as unknown as DataLayerEngine,
    { noteFeatureWrite: jest.fn() } as unknown as ItemBboxRefreshService,
    { visibleWhere: () => ({}) } as unknown as SharingService,
    { principalForUserId: async () => null } as unknown as AuthSyncService,
  );
  // readLayerSyncVersion goes to prisma; checkOnly needs it answered.
  jest.spyOn(service, 'readLayerSyncVersion').mockResolvedValue(1);
  return { service, engine };
}

async function caught(p: Promise<unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    await p;
  } catch (err) {
    if (err instanceof ConflictException || err instanceof UnprocessableEntityException || err instanceof BadRequestException) {
      return { status: err.getStatus(), body: err.getResponse() as Record<string, unknown> };
    }
    throw err;
  }
  throw new Error('expected a rejection');
}

describe('related records: parent key on create', () => {
  it('accepts a record whose key names a live parent', async () => {
    const { service, engine } = setup();
    await service.insertFeatures(ITEM, VISITS, [{ properties: { parent_sites_id: S2, notes: 'x' } }], makeUser());
    expect(engine.writeFeaturesCreateIdempotent).toHaveBeenCalledTimes(1);
  });

  it('refuses a record with no key, with the code the apps branch on', async () => {
    const { service, engine } = setup();
    const r = await caught(service.insertFeatures(ITEM, VISITS, [{ properties: { notes: 'x' } }], makeUser()));
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('RELATED_PARENT_REQUIRED');
    expect(String(r.body.message)).toMatch(/A record in Sampling visit has to belong to a feature/);
    expect(engine.writeFeaturesCreateIdempotent).not.toHaveBeenCalled();
  });

  it('refuses a key that names no live parent, and names the row in a batch', async () => {
    const { service } = setup();
    const r = await caught(
      service.insertFeatures(
        ITEM,
        VISITS,
        [{ properties: { parent_sites_id: S1 } }, { properties: { parent_sites_id: GONE } }],
        makeUser(),
      ),
    );
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('RELATED_PARENT_MISSING');
    expect(r.body.parentId).toBe(GONE);
    expect(String(r.body.message)).toMatch(/^Row 2: /);
  });

  it('refuses a key that is not an id at all (the old site_gid text)', async () => {
    const { service } = setup();
    const r = await caught(service.insertFeatures(ITEM, VISITS, [{ properties: { parent_sites_id: 'SW-03' } }], makeUser()));
    expect(r.body.code).toBe('RELATED_PARENT_MISSING');
  });

  it('looks the keys up in one read of the parent layer', async () => {
    const { service, engine } = setup();
    await service.insertFeatures(
      ITEM,
      VISITS,
      [{ properties: { parent_sites_id: S1 } }, { properties: { parent_sites_id: S1 } }, { properties: { parent_sites_id: S2 } }],
      makeUser(),
    );
    const parentReads = engine.listFeatures.mock.calls.filter((c) => c[0].layerId === SITES);
    expect(parentReads).toHaveLength(1);
    expect(parentReads[0]![0].entityIds).toEqual([S1, S2]);
  });

  it('leaves layers that are not related tables alone', async () => {
    const { service, engine } = setup();
    await service.insertFeatures(ITEM, SITES, [{ properties: { name: 'new' }, geometry: { type: 'Point', coordinates: [0, 0] } }], makeUser());
    expect(engine.listFeatures).not.toHaveBeenCalled();
  });
});

describe('related records: parent key on update', () => {
  it('an edit that leaves the key alone is never refused, even on an orphan', async () => {
    const { service, engine } = setup();
    engine.listFeatures.mockResolvedValueOnce({
      type: 'FeatureCollection',
      features: [{ type: 'Feature', id: V1, geometry: null, properties: { parent_sites_id: GONE, _observation_id: 'h' } }],
    } as never);
    await service.updateFeature(ITEM, VISITS, V1, { properties: { notes: 'edited' } }, makeUser());
    expect(engine.writeFeatureUpdate).toHaveBeenCalledTimes(1);
  });

  it('moving a record to a parent that does not exist is refused', async () => {
    const { service, engine } = setup();
    const r = await caught(service.updateFeature(ITEM, VISITS, V1, { properties: { parent_sites_id: GONE } }, makeUser()));
    expect(r.body.code).toBe('RELATED_PARENT_MISSING');
    expect(engine.writeFeatureUpdate).not.toHaveBeenCalled();
  });

  it('clearing the key is refused', async () => {
    const { service } = setup();
    const r = await caught(service.updateFeature(ITEM, VISITS, V1, { properties: { parent_sites_id: null } }, makeUser()));
    expect(r.body.code).toBe('RELATED_PARENT_REQUIRED');
  });

  it('moving a record to another live parent is allowed', async () => {
    const { service, engine } = setup();
    await service.updateFeature(ITEM, VISITS, V1, { properties: { parent_sites_id: S2 } }, makeUser());
    expect(engine.writeFeatureUpdate).toHaveBeenCalledTimes(1);
  });
});

describe('related records: deleting a parent', () => {
  it('without confirmation answers 409 with the counts and writes nothing', async () => {
    const { service, engine } = setup();
    const r = await caught(service.deleteFeature(ITEM, SITES, S1, makeUser()));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('RELATED_RECORDS_EXIST');
    expect(r.body.canConfirm).toBe(true);
    expect(r.body.related).toEqual([
      expect.objectContaining({ layerId: VISITS, recordName: 'Sampling visit', count: 2, onParentDelete: 'delete' }),
      expect.objectContaining({ layerId: BOTTLES, count: 1 }),
    ]);
    expect(engine.writeFeatureDelete).not.toHaveBeenCalled();
  });

  it('a dry run reports the counts so the app can warn first', async () => {
    const { service } = setup();
    const out = (await service.deleteFeature(ITEM, SITES, S1, makeUser(), { checkOnly: true })) as { related?: unknown[] };
    expect(out.related).toHaveLength(2);
  });

  it('with deleteRelated the parent, its records and theirs go in one transaction', async () => {
    const { service, engine } = setup();
    await service.deleteFeature(ITEM, SITES, S1, makeUser(), { deleteRelated: true });
    expect(engine.commitLayersSync).toHaveBeenCalledWith(ITEM, [SITES, VISITS, BOTTLES], expect.any(Function));
    expect(engine.writeFeatureDelete.mock.calls[0]![0].globalId).toBe(S1);
    const cascaded = engine.writeFeaturesDelete.mock.calls.flatMap((c) => c[0].map((d) => `${d.layerId}:${d.globalId}`));
    expect(cascaded.sort()).toEqual([`${BOTTLES}:${B1}`, `${VISITS}:${V1}`, `${VISITS}:${V2}`].sort());
  });

  it('a parent with no related records deletes as before, with no confirmation', async () => {
    const { service, engine } = setup();
    await service.deleteFeature(ITEM, SITES, S2, makeUser());
    expect(engine.commitLayerSync).toHaveBeenCalledTimes(1);
    expect(engine.commitLayersSync).not.toHaveBeenCalled();
  });

  it("a 'block' table refuses even a confirmed delete", async () => {
    const { service, engine } = setup({ visitRule: 'block' });
    const r = await caught(service.deleteFeature(ITEM, SITES, S1, makeUser(), { deleteRelated: true }));
    expect(r.status).toBe(409);
    expect(r.body.canConfirm).toBe(false);
    expect(engine.writeFeatureDelete).not.toHaveBeenCalled();
  });

  it("a 'keep' table is left alone, and so are its own related records", async () => {
    const { service, engine } = setup({ visitRule: 'keep' });
    await service.deleteFeature(ITEM, SITES, S1, makeUser());
    expect(engine.writeFeatureDelete).toHaveBeenCalledTimes(1);
    expect(engine.writeFeaturesDelete).not.toHaveBeenCalled();
  });
});

describe('related records: FeatureServer applyEdits', () => {
  it('a related row may name a parent added in the same request', async () => {
    const { service } = setup();
    const NEW = 'dddddddd-dddd-7ddd-8ddd-ddddddddddd1';
    const plan = await service.prepareEditBatch(
      ITEM,
      VISITS,
      makeUser(),
      { adds: [{ properties: { parent_sites_id: NEW.toUpperCase() }, geometry: null }], updates: [], deletes: [] },
      { isTable: true, pendingParentIds: new Set([NEW]) },
    );
    expect(plan.adds[0]!.ok).toBe(true);
  });

  it('a related row naming a missing parent fails that add only', async () => {
    const { service } = setup();
    const plan = await service.prepareEditBatch(
      ITEM,
      VISITS,
      makeUser(),
      {
        adds: [
          { properties: { parent_sites_id: S1 }, geometry: null },
          { properties: { parent_sites_id: GONE }, geometry: null },
        ],
        updates: [],
        deletes: [],
      },
      { isTable: true },
    );
    expect(plan.adds.map((a) => a.ok)).toEqual([true, false]);
  });

  it("deleting a parent cascades by the table's rule, as Esri composite relationships do", async () => {
    const { service, engine } = setup();
    const plan = await service.prepareEditBatch(ITEM, SITES, makeUser(), { adds: [], updates: [], deletes: [S1] }, {});
    expect(plan.deletes[0]!.ok).toBe(true);
    await service.commitEditPlans(ITEM, makeUser(), [plan], true);
    expect(engine.commitLayersSync.mock.calls[0]![1]).toEqual([SITES, VISITS, BOTTLES]);
    expect(engine.writeFeaturesDelete).toHaveBeenCalledTimes(2);
  });

  it("a 'block' table fails the delete", async () => {
    const { service } = setup({ visitRule: 'block' });
    const plan = await service.prepareEditBatch(ITEM, SITES, makeUser(), { adds: [], updates: [], deletes: [S1] }, {});
    expect(plan.deletes[0]!.ok).toBe(false);
  });
});

describe('normalizeRelationSettingsInData', () => {
  const base = () => ({
    version: 3,
    layers: [
      { id: 'a', label: 'Sites', geometryType: 'point', fields: [] },
      {
        id: 'b',
        label: 'Visits',
        geometryType: null,
        parentLayerId: 'a',
        parentFkColumn: 'site_id',
        fields: [{ name: 'visited_at', type: 'date', label: 'Visited', nullable: true }],
      } as Record<string, unknown>,
    ],
  });

  it('passes a payload with no relationship settings through untouched', () => {
    const d = base();
    expect(normalizeRelationSettingsInData(d)).toBe(d);
  });

  it('trims the record name and keeps valid settings', () => {
    const d = base();
    Object.assign(d.layers[1]!, { recordName: '  Sampling visit ', onParentDelete: 'keep', relatedSortField: 'visited_at' });
    const out = normalizeRelationSettingsInData(d) as { layers: Array<Record<string, unknown>> };
    expect(out.layers[1]).toMatchObject({ recordName: 'Sampling visit', onParentDelete: 'keep', relatedSortField: 'visited_at' });
  });

  it('refuses an unknown delete rule, a sort field the layer lacks, and an overlong name', () => {
    for (const bad of [
      { onParentDelete: 'cascade' },
      { relatedSortField: 'nope' },
      { recordName: 'x'.repeat(61) },
    ]) {
      const d = base();
      Object.assign(d.layers[1]!, bad);
      expect(() => normalizeRelationSettingsInData(d)).toThrow(BadRequestException);
    }
  });

  it('refuses a loop and a parent that is not in the item', () => {
    const loop = base();
    Object.assign(loop.layers[0]!, { parentLayerId: 'b', parentFkColumn: 'visit_id' });
    expect(() => normalizeRelationSettingsInData(loop)).toThrow(/loop/);
    const stray = base();
    Object.assign(stray.layers[1]!, { parentLayerId: 'zzz' });
    expect(() => normalizeRelationSettingsInData(stray)).toThrow(/not part of this item/);
  });

  it('drops settings left on a layer that is not a related table', () => {
    const d = base();
    Object.assign(d.layers[0]!, { recordName: 'Site' });
    const out = normalizeRelationSettingsInData(d) as { layers: Array<Record<string, unknown>> };
    expect(out.layers[0]).not.toHaveProperty('recordName');
  });
});

describe('compareRelatedNewestFirst', () => {
  const row = (p: Record<string, unknown>) => ({ properties: p });

  it('orders by the sort field newest first, blanks last, then by created time', () => {
    const rows = [
      row({ d: '2026-11-18', _created_at: '1' }),
      row({ d: null, _created_at: '9' }),
      row({ d: '2026-12-06', _created_at: '2' }),
      row({ d: '2026-11-18', _created_at: '3' }),
    ];
    const sorted = rows.sort(compareRelatedNewestFirst('d')).map((r) => `${r.properties.d}/${r.properties._created_at}`);
    expect(sorted).toEqual(['2026-12-06/2', '2026-11-18/3', '2026-11-18/1', 'null/9']);
  });

  it('falls back to created time with no sort field, and compares numbers as numbers', () => {
    expect([row({ _created_at: 'a' }), row({ _created_at: 'b' })].sort(compareRelatedNewestFirst(undefined))[0]!.properties._created_at).toBe('b');
    expect([row({ n: 9 }), row({ n: 10 })].sort(compareRelatedNewestFirst('n'))[0]!.properties.n).toBe(10);
  });
});

describe('normalizeParentKey', () => {
  it('lowercases a GUID and strips the braces ArcGIS writes', () => {
    expect(normalizeParentKey('{0B6E69AA-1111-4222-8333-444455556666}')).toBe('0b6e69aa-1111-4222-8333-444455556666');
    expect(normalizeParentKey(' 0B6E69AA-1111-4222-8333-444455556666 ')).toBe('0b6e69aa-1111-4222-8333-444455556666');
  });
  it('leaves anything that is not a GUID as sent, so the key check can name it', () => {
    expect(normalizeParentKey('SW-03')).toBe('SW-03');
    expect(normalizeParentKey(null)).toBeNull();
    expect(normalizeParentKey(42)).toBe(42);
  });
});

describe('recordsExistError', () => {
  it('cannot be confirmed when some related records are not the caller\'s', () => {
    const body = recordsExistError([
      { layerId: 'v', label: 'Sampling visits', recordName: 'Sampling visit', count: 3, onParentDelete: 'delete', othersCount: 1 },
    ]).getResponse() as { canConfirm: boolean; message: string };
    expect(body.canConfirm).toBe(false);
    expect(body.message).toContain('1 of them is not yours');
  });
});
