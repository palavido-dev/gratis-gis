// SPDX-License-Identifier: AGPL-3.0-or-later
import { calculatedQuestionIds } from './calculated-questions.js';
import { BadRequestException } from '@nestjs/common';

import { DataLayerFeaturesService, FeatureConflictException } from './features.service.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import type { DataLayerEngine } from '../engine/data-layer.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { DerivedLayerCacheRefreshService } from '../derived-layers/cache-refresh.service.js';
import type { ItemBboxRefreshService } from '../items/item-bbox-refresh.service.js';
import type { SharingService } from '../items/sharing.service.js';
import type { AuthSyncService } from '../auth/auth-sync.service.js';

/**
 * The pick-list share check resolves lists as the layer OWNER sees
 * them. These stubs stand for "no owner, no lists", which makes every
 * coded-value-ref domain unresolvable and therefore unchecked. The
 * resolution contract itself is pinned in the describe block at the
 * end of this file.
 */
const SHARING_STUB = { visibleWhere: () => ({}) } as unknown as SharingService;
const AUTH_SYNC_STUB = {
  principalForUserId: async () => null,
} as unknown as AuthSyncService;

/**
 * Calculate Field scope coverage (#83 regression).
 *
 * The 'selection' scope used to pass `entityIds` into an engine args
 * type that had no such member, so the filter was silently dropped
 * and a selection-scoped calculate rewrote EVERY row in the layer.
 * These specs pin the repaired contract at the service boundary:
 * the engine read receives the selection as `entityIds`, and only
 * the rows the engine returned for that selection are written back.
 * The engine-side SQL threading is pinned separately in
 * `engine/data-layer.spec.ts`.
 */

const ITEM_ID = '11111111-1111-7111-8111-111111111111';
const LAYER_ID = '22222222-2222-7222-8222-222222222222';

const E1 = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaa1';
const E2 = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaa2';
const E3 = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaa3';
const E4 = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaa4';

function feature(id: string, value: number) {
  return {
    type: 'Feature' as const,
    id,
    geometry: { type: 'Point', coordinates: [-80.5, 39.2] },
    properties: {
      value,
      _global_id: id,
      _created_by: 'creator',
      _created_at: '2026-01-01T00:00:00.000Z',
      _edited_by: 'editor',
      _edited_at: '2026-02-01T00:00:00.000Z',
      _observation_id: `obs-head-${id}`,
    },
  };
}

const ALL_FEATURES = [
  feature(E1, 1),
  feature(E2, 2),
  feature(E3, 3),
  feature(E4, 4),
];

function makeUser(): AuthUser {
  return {
    id: 'user-1',
    orgId: 'org-1',
    orgSlug: 'org-1',
    username: 'calc-user',
    email: 'calc@example.test',
    orgRole: 'contributor',
    groupIds: [],
    capabilities: new Set(),
  } as unknown as AuthUser;
}

/**
 * Fake engine that honors the `entityIds` read filter the same way
 * the real SQL does (subset by id), so the assertion "only selected
 * entities get written" exercises the service's threading rather
 * than echoing its own inputs.
 */
/**
 * Prisma stub serving one v3 data_layer item, so `loadLayerSchema`
 * has something to read. `fields: null` stands for a layer that
 * declares no schema, which is the case where the validator has to
 * stay out of the way entirely.
 */
function makePrisma(fields: unknown[] | null) {
  // A real Prisma row always carries `updatedAt`; the schema memo
  // stamps the layer item with it, so the fixture has to as well.
  let updatedAt = new Date('2026-03-01T00:00:00.000Z');
  let syncVersion = 0;
  const findFirst = jest.fn(async () => ({
    data: {
      version: 3,
      layers: [
        {
          id: LAYER_ID,
          syncVersion,
          ...(fields ? { fields } : {}),
        },
      ],
    },
    updatedAt,
  }));
  // Serves both reads the schema loader issues: the memo's stamp
  // check (id plus updatedAt for the ids it asks about) and the
  // pick-list read, which finds nothing here.
  const findMany = jest.fn(async (args: { where?: { id?: { in?: string[] } } }) =>
    (args.where?.id?.in ?? []).filter((id) => id === ITEM_ID).map((id) => ({ id, updatedAt })),
  );
  // Optimistic bump used by insert/update/delete syncVersion stamping.
  const updateMany = jest.fn(async () => {
    syncVersion += 1;
    updatedAt = new Date(updatedAt.getTime() + 1);
    return { count: 1 };
  });
  // No form is linked to the layer, so no map answer rules apply.
  return { item: { findFirst, findMany, updateMany }, $queryRaw: jest.fn(async () => []) };
}

function makeService(fields: unknown[] | null = null, formPhotos?: { reconcileFormPhotos: jest.Mock }) {
  const listFeatures = jest.fn(
    async (args: { entityIds?: string[]; entity?: string }) => ({
      type: 'FeatureCollection' as const,
      features:
        args.entity !== undefined
          ? ALL_FEATURES.filter((f) => f.id === args.entity)
          : args.entityIds !== undefined && args.entityIds.length > 0
            ? ALL_FEATURES.filter((f) => args.entityIds!.includes(f.id))
            : ALL_FEATURES,
    }),
  );
  const writeFeaturesUpdate = jest.fn(
    async (updates: Array<{ globalId: string; expectedHeadObservationId?: string }>) => ({
      applied: updates.map((u) => ({ globalId: u.globalId, observationId: 'obs' })),
      conflicts: [] as Array<{ globalId: string; headObservationId: string | null }>,
    }),
  );
  const commitLayerSync = jest.fn(
    async (
      _itemId: string,
      _layerId: string,
      run: (ctx: {
        tx: object;
        source: { kind: string; details: { syncVersion: number } };
        syncVersion: number;
      }) => Promise<{ wrote: boolean; value: unknown }>,
    ) =>
      run({
        tx: {},
        source: { kind: 'data_layer:write', details: { syncVersion: 1 } },
        syncVersion: 1,
      }),
  );
  const writeFeatureUpdate = jest.fn(
    async (_args: Record<string, unknown>) => ({ observationId: 'obs' }),
  );
  const writeFeatureDelete = jest.fn(
    async (_args: Record<string, unknown>) => ({ observationId: 'obs' }),
  );
  const writeFeaturesCreateIdempotent = jest.fn(
    async (args: Array<{ globalId?: string }>) =>
      args.map((a, i) => ({ globalId: a.globalId ?? `new-${i}`, deduplicated: false })),
  );
  const engine = {
    listFeatures,
    writeFeaturesUpdate,
    writeFeatureUpdate,
    writeFeatureDelete,
    writeFeaturesCreateIdempotent,
    commitLayerSync,
    // The conflict guard asks whether the head is the client's base, or only route lines the portal filled in came after.
    headIsOrOnlyRouteFillsSince: jest.fn(
      async (_itemId: string, _layerId: string, _entity: string, base: string, head: unknown) => head === base,
    ),
  };
  const cacheRefresh = {
    notifySourceWrite: jest.fn(() => Promise.resolve()),
  };
  const bboxRefresh = {
    noteFeatureWrite: jest.fn(),
  };
  const service = new DataLayerFeaturesService(
    makePrisma(fields) as unknown as PrismaService,
    cacheRefresh as unknown as DerivedLayerCacheRefreshService,
    engine as unknown as DataLayerEngine,
    bboxRefresh as unknown as ItemBboxRefreshService,
    SHARING_STUB,
    AUTH_SYNC_STUB,
    undefined,
    formPhotos as never,
  );
  return {
    service,
    engine,
    listFeatures,
    writeFeaturesUpdate,
    writeFeatureUpdate,
    writeFeaturesCreateIdempotent,
  };
}

function calcArgs(
  overrides: Partial<Parameters<DataLayerFeaturesService['calculateField']>[0]> = {},
): Parameters<DataLayerFeaturesService['calculateField']>[0] {
  return {
    itemId: ITEM_ID,
    orgId: 'org-test',
    layerId: LAYER_ID,
    expression: '{{value}} * 2',
    outputName: 'doubled',
    outputType: 'number',
    scope: 'all',
    dryRun: false,
    user: makeUser(),
    ...overrides,
  };
}

/**
 * Aggregate option forwarding.
 *
 * This wrapper forwards to the engine by naming each key, so a key it
 * does not know about is silently dropped. TypeScript does not catch
 * it: the controllers pass a variable rather than an object literal,
 * so excess-property checking never runs. That is how `where` first
 * shipped as a filter that validated its input correctly, returned
 * 200, and answered with unfiltered numbers, and it is the same shape
 * as the #83 `entityIds` bug pinned above.
 *
 * Asserting on the object the engine RECEIVED, rather than on a
 * returned figure, is the point: a dropped option is invisible in the
 * result.
 */
describe('DataLayerFeaturesService.aggregateFeatures option forwarding', () => {
  function makeAggService() {
    // The parameter is declared even though the fake ignores it:
    // without it jest types mock.calls as an empty tuple and the
    // assertions below cannot reach the argument, which is the only
    // thing worth asserting on here.
    const aggregateFeatures = jest.fn(
      async (_args: Record<string, unknown>) => ({
        groups: [] as Array<never>,
        truncated: false,
      }),
    );
    const service = new DataLayerFeaturesService(
      makePrisma(null) as unknown as PrismaService,
      { notifySourceWrite: jest.fn() } as unknown as DerivedLayerCacheRefreshService,
      { aggregateFeatures } as unknown as DataLayerEngine,
      { noteFeatureWrite: jest.fn() } as unknown as ItemBboxRefreshService,
      SHARING_STUB,
      AUTH_SYNC_STUB,
    );
    return { service, aggregateFeatures };
  }

  const WHERE = {
    combinator: 'all' as const,
    clauses: [{ field: 'status', op: '==', value: 'open' }],
  };

  it('passes every option through to the engine, including where', async () => {
    const { service, aggregateFeatures } = makeAggService();
    const asOf = new Date('2026-01-01T00:00:00.000Z');

    await service.aggregateFeatures(ITEM_ID, LAYER_ID, {
      aggs: [{ op: 'count', as: 'count' }],
      groupBy: ['status'],
      bbox: [-81, 38, -79, 40],
      where: WHERE,
      ownRowsOnly: { userId: 'user-1' },
      limit: 25,
      asOf,
    });

    expect(aggregateFeatures).toHaveBeenCalledTimes(1);
    expect(aggregateFeatures.mock.calls[0]![0]).toEqual({
      itemId: ITEM_ID,
      layerId: LAYER_ID,
      aggs: [{ op: 'count', as: 'count' }],
      groupBy: ['status'],
      bbox: [-81, 38, -79, 40],
      where: WHERE,
      ownRowsOnly: { userId: 'user-1' },
      limit: 25,
      asOf,
    });
  });

  it('omits the options the caller did not set rather than sending undefined', async () => {
    const { service, aggregateFeatures } = makeAggService();

    await service.aggregateFeatures(ITEM_ID, LAYER_ID, {
      aggs: [{ op: 'count', as: 'count' }],
    });

    const sent = aggregateFeatures.mock.calls[0]![0];
    expect(Object.keys(sent).sort()).toEqual(['aggs', 'itemId', 'layerId']);
  });

  // #27. Third time on this wrapper, after #83's entityIds and the
  // `where` incident: a new option is only actually wired once it is
  // named in BOTH the arg type and the spread. Dropped, the request
  // still returns 200, and the chart draws one bar per distinct
  // reading while the author believes they asked for a histogram.
  it('passes bin through to the engine', async () => {
    const { service, aggregateFeatures } = makeAggService();
    const bin = { field: 'iron', mode: 'count' as const, count: 20 };

    await service.aggregateFeatures(ITEM_ID, LAYER_ID, {
      aggs: [{ op: 'count', as: 'count' }],
      bin,
    });

    expect(aggregateFeatures.mock.calls[0]![0]).toMatchObject({ bin });
  });

  it('passes via through to the engine', async () => {
    const { service, aggregateFeatures } = makeAggService();
    const via = {
      myField: 'site_id',
      parentField: 'site_id',
      parentItemId: ITEM_ID,
      parentLayerId: LAYER_ID,
    };

    await service.aggregateFeatures(ITEM_ID, LAYER_ID, {
      aggs: [{ op: 'count', as: 'count' }],
      via,
    });

    expect(aggregateFeatures.mock.calls[0]![0]).toMatchObject({ via });
  });
});

describe('DataLayerFeaturesService.calculateField scope', () => {
  it('selection scope threads entityIds into the engine read and only writes the selected entities', async () => {
    const { service, listFeatures, writeFeaturesUpdate } = makeService();

    const out = await service.calculateField(
      calcArgs({ scope: 'selection', selectedIds: [E2, E4] }),
    );

    // The engine read carried the selection filter...
    expect(listFeatures).toHaveBeenCalledTimes(1);
    expect(listFeatures.mock.calls[0]![0]).toMatchObject({
      itemId: ITEM_ID,
      layerId: LAYER_ID,
      entityIds: [E2, E4],
    });
    // ...and the write-back touched exactly the selected entities,
    // nothing else in the layer.
    expect(writeFeaturesUpdate).toHaveBeenCalledTimes(1);
    const written = writeFeaturesUpdate.mock.calls[0]![0] as Array<{
      globalId: string;
      expectedHeadObservationId?: string;
      properties?: Record<string, unknown>;
    }>;
    expect(written.map((w) => w.globalId).sort()).toEqual([E2, E4]);
    expect(written.map((w) => w.expectedHeadObservationId).sort()).toEqual([
      `obs-head-${E2}`,
      `obs-head-${E4}`,
    ]);
    expect(written.map((w) => w.properties?.doubled).sort()).toEqual([4, 8]);
    expect(out.totalRows).toBe(2);
    expect(out.appliedRows).toBe(2);
  });

  it("scope 'all' reads without an entityIds filter and touches every row", async () => {
    const { service, listFeatures, writeFeaturesUpdate } = makeService();

    const out = await service.calculateField(calcArgs());

    expect(listFeatures.mock.calls[0]![0]).not.toHaveProperty('entityIds');
    // The row cap is enforced in SQL, not after loading the engine's
    // default 100,000 rows.
    expect(listFeatures.mock.calls[0]![0]).toMatchObject({ limit: 10_001 });
    const written = writeFeaturesUpdate.mock.calls[0]![0] as Array<{
      globalId: string;
    }>;
    expect(written).toHaveLength(4);
    expect(out.appliedRows).toBe(4);
  });

  it('rejects selection scope with an empty or missing selection instead of widening to the whole layer', async () => {
    const { service, listFeatures, writeFeaturesUpdate } = makeService();

    await expect(
      service.calculateField(calcArgs({ scope: 'selection' })),
    ).rejects.toThrow(BadRequestException);
    await expect(
      service.calculateField(calcArgs({ scope: 'selection', selectedIds: [] })),
    ).rejects.toThrow(BadRequestException);

    // The guard fired before any read or write could happen.
    expect(listFeatures).not.toHaveBeenCalled();
    expect(writeFeaturesUpdate).not.toHaveBeenCalled();
  });

  it('rejects non-UUID selection ids before they can reach the SQL layer', async () => {
    const { service, writeFeaturesUpdate } = makeService();

    await expect(
      service.calculateField(
        calcArgs({ scope: 'selection', selectedIds: [E1, 'not-a-uuid'] }),
      ),
    ).rejects.toThrow(BadRequestException);
    expect(writeFeaturesUpdate).not.toHaveBeenCalled();
  });

  it('dry run with a selection still reads only the selection and writes nothing', async () => {
    const { service, listFeatures, writeFeaturesUpdate } = makeService();

    const out = await service.calculateField(
      calcArgs({ scope: 'selection', selectedIds: [E3], dryRun: true }),
    );

    expect(listFeatures.mock.calls[0]![0]).toMatchObject({
      entityIds: [E3],
    });
    expect(writeFeaturesUpdate).not.toHaveBeenCalled();
    expect(out.totalRows).toBe(1);
    expect(out.appliedRows).toBe(0);
    expect(out.sample).toEqual([{ id: E3, oldValue: undefined, newValue: 6 }]);
  });
});

/**
 * Calculate Field against the layer's declared schema.
 *
 * Two holes this closes. The expression used to be checked against
 * field names harvested from the first returned row, with every type
 * recorded as 'unknown', so a reference to a field absent from row one
 * read as a typo and `acres + owner` type-checked. And `outputName`
 * was checked only against a name-shaped regex, so a calculation could
 * write a column the layer does not declare: the value lands in the
 * attributes, the attribute table renders declared fields and never
 * shows it, and the author concludes the run did nothing.
 */
describe('DataLayerFeaturesService.calculateField schema enforcement', () => {
  const NUMERIC_SCHEMA = [
    { name: 'value', type: 'number', label: 'Value', nullable: true },
    { name: 'doubled', type: 'number', label: 'Doubled', nullable: true },
  ];

  it('writes to a field the layer declares', async () => {
    const { service, writeFeaturesUpdate } = makeService(NUMERIC_SCHEMA);
    const out = await service.calculateField(calcArgs());
    expect(out.appliedRows).toBe(4);
    expect(writeFeaturesUpdate).toHaveBeenCalled();
  });

  it('refuses to invent a column the layer does not declare', async () => {
    const { service, writeFeaturesUpdate } = makeService(NUMERIC_SCHEMA);
    await expect(
      service.calculateField(calcArgs({ outputName: 'not_a_field' })),
    ).rejects.toThrow(/no field called/i);
    expect(writeFeaturesUpdate).not.toHaveBeenCalled();
  });

  it('still allows any output name on a layer with no declared schema', async () => {
    // Schema-free v3 layers have nothing to disagree with and must
    // stay writable, so the pre-schema behaviour survives there.
    const { service } = makeService(null);
    const out = await service.calculateField(calcArgs({ outputName: 'anything' }));
    expect(out.appliedRows).toBe(4);
  });

  it('counts rows the target field cannot hold as errors and leaves them alone', async () => {
    // outputType is what the author asked the expression to produce.
    // It says nothing about the column's domain, so a value outside it
    // has to be caught after the expression runs, not before.
    const { service, writeFeaturesUpdate } = makeService([
      { name: 'value', type: 'number', label: 'Value', nullable: true },
      {
        name: 'grade',
        type: 'number',
        label: 'Grade',
        nullable: true,
        domain: { type: 'range', min: 0, max: 5 },
      },
    ]);
    const out = await service.calculateField(
      calcArgs({ outputName: 'grade', expression: '{{value}} * 2' }),
    );
    // values 1..4 double to 2, 4, 6, 8; only the first two fit 0..5.
    expect(out.appliedRows).toBe(2);
    expect(out.errors).toBe(2);
    expect(
      writeFeaturesUpdate.mock.calls[0]![0].map((u) => u.globalId),
    ).toEqual([E1, E2]);
  });

  it('rejects an expression referencing a field the schema does not declare', async () => {
    const { service } = makeService(NUMERIC_SCHEMA);
    await expect(
      service.calculateField(calcArgs({ expression: '{{missing}} * 2' })),
    ).rejects.toThrow(BadRequestException);
  });
});

describe('DataLayerFeaturesService.calculateField runs layer rules', () => {
  const FIELDS = [
    { name: 'value', type: 'number', label: 'Value', nullable: true },
    { name: 'doubled', type: 'number', label: 'Doubled', nullable: true },
    { name: 'flag', type: 'string', label: 'Flag', nullable: true },
  ];
  function withRules(rules: unknown[]) {
    const made = makeService(FIELDS);
    jest.spyOn(made.service, 'loadLayerSchema').mockResolvedValue({ fields: FIELDS, pickLists: {}, rules } as never);
    jest.spyOn(made.service as never, 'loadRuleSources').mockResolvedValue([] as never);
    return made;
  }

  it('recomputes a rule that reads the calculated field', async () => {
    const { service, writeFeaturesUpdate } = withRules([
      { id: 'f', kind: 'calculate', field: 'flag', trigger: 'both', overwrite: 'always', expression: "if({{doubled}} > 4, 'big', 'small')" },
    ]);
    const out = await service.calculateField(calcArgs());
    expect(out.appliedRows).toBe(4);
    const written = writeFeaturesUpdate.mock.calls[0]![0] as unknown as Array<{ properties: Record<string, unknown> }>;
    expect(written.map((w) => w.properties.flag)).toEqual(['small', 'small', 'big', 'big']);
  });

  it('refuses a calculation onto a field an always rule recalculates', async () => {
    const { service, writeFeaturesUpdate } = withRules([
      { id: 'f', name: 'Doubled rule', kind: 'calculate', field: 'doubled', trigger: 'both', overwrite: 'always', expression: '{{value}} * 3' },
    ]);
    await expect(service.calculateField(calcArgs())).rejects.toThrow(/always recalculates "doubled"/);
    expect(writeFeaturesUpdate).not.toHaveBeenCalled();
  });

  it('leaves a row a block constraint refuses and counts it', async () => {
    const { service, writeFeaturesUpdate } = withRules([
      { id: 'c', kind: 'constraint', trigger: 'both', message: 'Too big', expression: '{{doubled}} < 6' },
    ]);
    const out = await service.calculateField(calcArgs());
    expect(out.appliedRows).toBe(2);
    expect(out.errors).toBe(2);
    expect((writeFeaturesUpdate.mock.calls[0]![0] as Array<{ globalId: string }>).map((u) => u.globalId)).toEqual([E1, E2]);
  });
});

describe('DataLayerFeaturesService.applyFeedRules', () => {
  const FIELDS = [
    { name: 'code', type: 'string', label: 'Code', nullable: true },
    { name: 'size', type: 'number', label: 'Size', nullable: true },
    { name: 'band', type: 'string', label: 'Band', nullable: true },
  ];
  const rulesWith = (rules: unknown[]) => {
    const made = makeService(FIELDS);
    jest.spyOn(made.service, 'loadLayerSchema').mockResolvedValue({ fields: FIELDS, pickLists: {}, rules } as never);
    jest.spyOn(made.service as never, 'loadRuleSources').mockResolvedValue([] as never);
    return made.service;
  };
  const rows = [
    { properties: { code: 'a', size: 8 }, geometry: null },
    { properties: { code: 'b', size: 500 }, geometry: null },
    { properties: { code: 'c', size: 700 }, geometry: null },
  ];
  it('fills rule fields, leaves out refused rows and counts them by message', async () => {
    const service = rulesWith([
      { id: 'b', kind: 'calculate', field: 'band', trigger: 'both', overwrite: 'always', expression: "if({{size}} > 5, 'large', 'small')" },
      { id: 'c', kind: 'constraint', trigger: 'both', message: 'Size too big', expression: '{{size}} < 100' },
    ]);
    const out = await service.applyFeedRules(ITEM_ID, LAYER_ID, { creates: rows, updates: [] });
    expect(out.creates.map((c) => c.properties.band)).toEqual(['large']);
    expect(out.refused).toBe(2);
    expect(out.refusals).toEqual([{ message: 'Size too big', count: 2 }]);
  });
  it('lets a constraint read the parent key of a related child layer', async () => {
    const made = makeService(FIELDS);
    const rules = [{ id: 'k', kind: 'constraint', trigger: 'both', message: 'Needs a park', expression: 'not is_empty({{park_id}})' }];
    jest.spyOn(made.service, 'loadLayerSchema').mockResolvedValue({
      fields: FIELDS, pickLists: {}, rules, relations: { parent: { fkColumn: 'park_id' } },
    } as never);
    jest.spyOn(made.service as never, 'loadRuleSources').mockResolvedValue([] as never);
    const out = await made.service.applyFeedRules(ITEM_ID, LAYER_ID, {
      creates: [{ properties: { code: 'a', park_id: 'p1' }, geometry: null }, { properties: { code: 'b' }, geometry: null }],
      updates: [],
    });
    expect(out.creates).toHaveLength(1);
    expect(out.refused).toBe(1);
  });
  it('passes everything through on a layer with no rules', async () => {
    const out = await rulesWith([]).applyFeedRules(ITEM_ID, LAYER_ID, { creates: rows, updates: [] });
    expect(out.creates).toHaveLength(3);
    expect(out.refused).toBe(0);
  });
});

/**
 * updateFeature merges. Its docblock always said so; the code replaced
 * the whole bag, which meant a client sending only the keys it changed
 * silently cleared every other column. The field runtime's edit path
 * sends only the form's own keys, so on a paired submissions layer an
 * edit wiped submitted_at and submitted_by.
 */
describe('DataLayerFeaturesService.updateFeature merge semantics', () => {
  const SCHEMA = [
    { name: 'value', type: 'number', label: 'Value', nullable: true },
    { name: 'note', type: 'string', label: 'Note', nullable: true },
  ];

  it('keeps columns the patch does not mention', async () => {
    const { service, writeFeatureUpdate } = makeService(SCHEMA);
    await service.updateFeature(ITEM_ID, LAYER_ID, E1, { properties: { note: 'hi' } }, makeUser());
    const written = writeFeatureUpdate.mock.calls[0]![0] as { properties: Record<string, unknown> };
    expect(written.properties).toEqual({ value: 1, note: 'hi' });
  });

  it('never persists the underscore keys the read path inlines, even when echoed back', async () => {
    const { service, writeFeatureUpdate } = makeService(SCHEMA);
    await service.updateFeature(
      ITEM_ID,
      LAYER_ID,
      E1,
      { properties: { value: 5, _created_at: '1999-01-01T00:00:00.000Z' } },
      makeUser(),
    );
    const written = writeFeatureUpdate.mock.calls[0]![0] as { properties: Record<string, unknown> };
    expect(written.properties).toEqual({ value: 5 });
    expect(Object.keys(written.properties).some((k) => k.startsWith('_'))).toBe(false);
  });

  it('ignores a submitted_by in the patch, so the submitter cannot be changed', async () => {
    const { service, writeFeatureUpdate } = makeService([
      ...SCHEMA,
      { name: 'submitted_by', type: 'string', label: 'Submitted by', nullable: true },
    ]);
    await service.updateFeature(
      ITEM_ID,
      LAYER_ID,
      E1,
      { properties: { note: 'hi', submitted_by: 'someone-else' } },
      makeUser(),
    );
    const written = writeFeatureUpdate.mock.calls[0]![0] as { properties: Record<string, unknown> };
    expect(written.properties.submitted_by).toBeUndefined();
    expect(written.properties.note).toBe('hi');
  });

  it('a required field cleared explicitly is still refused', async () => {
    const { service } = makeService([
      { name: 'value', type: 'number', label: 'Value', nullable: false },
    ]);
    await expect(
      service.updateFeature(ITEM_ID, LAYER_ID, E1, { properties: { value: '' } }, makeUser()),
    ).rejects.toThrow(/required/);
  });
});

describe('DataLayerFeaturesService GPS review fields on a peer row', () => {
  const SCHEMA = [
    { name: 'note', type: 'string', label: 'Note', nullable: true },
    { name: 'gps_accuracy_m', type: 'number', label: 'GPS accuracy', nullable: true },
    { name: 'gps_below_requirement', type: 'boolean', label: 'Below', nullable: true },
  ];
  const LOCKED = new Set(['gps_accuracy_m', 'gps_below_requirement']);
  const patch = { properties: { note: 'hi', gps_below_requirement: false, gps_accuracy_m: 1 } };

  it("a collector can change them on a row they created", async () => {
    const { service, writeFeatureUpdate } = makeService(SCHEMA);
    const me = { ...makeUser(), id: 'creator' } as AuthUser;
    await service.updateFeature(ITEM_ID, LAYER_ID, E1, patch, me, { ownRowOnlyFields: LOCKED });
    const written = writeFeatureUpdate.mock.calls[0]![0] as { properties: Record<string, unknown> };
    expect(written.properties.gps_below_requirement).toBe(false);
    expect(written.properties.gps_accuracy_m).toBe(1);
  });

  it("a peer's row keeps its flag while the other keys apply", async () => {
    const { service, writeFeatureUpdate } = makeService(SCHEMA);
    await service.updateFeature(ITEM_ID, LAYER_ID, E1, patch, makeUser(), { ownRowOnlyFields: LOCKED });
    const written = writeFeatureUpdate.mock.calls[0]![0] as { properties: Record<string, unknown> };
    expect(written.properties.note).toBe('hi');
    expect(written.properties.gps_below_requirement).toBeUndefined();
    expect(written.properties.gps_accuracy_m).toBeUndefined();
  });

  it('the layer owner or an admin (no lock passed) can change them on any row', async () => {
    const { service, writeFeatureUpdate } = makeService(SCHEMA);
    await service.updateFeature(ITEM_ID, LAYER_ID, E1, patch, makeUser());
    const written = writeFeatureUpdate.mock.calls[0]![0] as { properties: Record<string, unknown> };
    expect(written.properties.gps_below_requirement).toBe(false);
  });

  it('applyEdits updates on a peer row drop the keys too, in any letter case', async () => {
    const { service } = makeService(SCHEMA);
    const plan = await service.prepareEditBatch(
      ITEM_ID,
      LAYER_ID,
      makeUser(),
      {
        adds: [],
        deletes: [],
        updates: [{ globalId: E1, properties: { note: 'x', GPS_Below_Requirement: false } }],
      } as never,
      { ownRowOnlyFields: LOCKED },
    );
    const w = plan.updateWrites[0]!;
    expect(w.properties.note).toBe('x');
    expect(w.properties.gps_below_requirement).toBeUndefined();
    expect(w.properties.GPS_Below_Requirement).toBeUndefined();
  });
});

/**
 * Optimistic concurrency for the field client. `baseObservationId` is
 * the `_observation_id` the client read; the service checks it against
 * the read (cheap, before validation) and threads it into the engine
 * write as `expectedHeadObservationId`, which is the check that holds
 * under a race. Absent, the head the service read and merged onto is
 * the expected head, so a concurrent edit to another field is not
 * reverted by this write's property bag; on conflict the service reads
 * again and re-merges once.
 */
describe('DataLayerFeaturesService.updateFeature / deleteFeature conflict guard', () => {
  const SCHEMA = [{ name: 'value', type: 'number', label: 'Value', nullable: true }];

  it('without a base id the engine write is guarded by the head it merged onto', async () => {
    const { service, writeFeatureUpdate } = makeService(SCHEMA);
    await service.updateFeature(ITEM_ID, LAYER_ID, E1, { properties: { value: 2 } }, makeUser());
    const written = writeFeatureUpdate.mock.calls[0]![0] as Record<string, unknown>;
    expect(written.expectedHeadObservationId).toBe(`obs-head-${E1}`);
  });

  it('without a base id a lost race re-reads and writes once more instead of a 409', async () => {
    const { service, writeFeatureUpdate } = makeService(SCHEMA);
    writeFeatureUpdate.mockResolvedValueOnce({ conflict: true, headObservationId: 'other' } as never);
    await service.updateFeature(ITEM_ID, LAYER_ID, E1, { properties: { value: 2 } }, makeUser());
    expect(writeFeatureUpdate).toHaveBeenCalledTimes(2);
  });

  it('a current base id is threaded into the engine write', async () => {
    const { service, writeFeatureUpdate } = makeService(SCHEMA);
    await service.updateFeature(
      ITEM_ID, LAYER_ID, E1, { properties: { value: 2 } }, makeUser(),
      { baseObservationId: `obs-head-${E1}` },
    );
    const written = writeFeatureUpdate.mock.calls[0]![0] as Record<string, unknown>;
    expect(written.expectedHeadObservationId).toBe(`obs-head-${E1}`);
  });

  it('a stale base id is refused with 409 carrying the current feature, before anything is written', async () => {
    const { service, writeFeatureUpdate } = makeService(SCHEMA);
    let caught: unknown;
    try {
      await service.updateFeature(
        ITEM_ID, LAYER_ID, E1, { properties: { value: 2 } }, makeUser(),
        { baseObservationId: 'obs-from-yesterday' },
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(FeatureConflictException);
    const body = (caught as FeatureConflictException).getResponse() as Record<string, unknown>;
    expect(body.statusCode).toBe(409);
    expect(body.code).toBe('feature-conflict');
    expect((body.current as { id: string }).id).toBe(E1);
    expect(writeFeatureUpdate).not.toHaveBeenCalled();
  });

  it('a race the engine catches is reported the same way, with the post-race feature', async () => {
    const { service, writeFeatureUpdate } = makeService(SCHEMA);
    writeFeatureUpdate.mockResolvedValueOnce({ conflict: true, headObservationId: 'someone-else' } as never);
    let caught: unknown;
    try {
      await service.updateFeature(
        ITEM_ID, LAYER_ID, E1, { properties: { value: 2 } }, makeUser(),
        { baseObservationId: `obs-head-${E1}` },
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(FeatureConflictException);
    const body = (caught as FeatureConflictException).getResponse() as Record<string, unknown>;
    expect((body.current as { id: string }).id).toBe(E1);
  });

  it('delete follows the same rule and reports a feature deleted in between as null', async () => {
    const { service, engine } = makeService(SCHEMA);
    engine.writeFeatureDelete.mockResolvedValueOnce({ conflict: true, headObservationId: 'tombstone' } as never);
    // After the race the read finds nothing: the other party deleted it.
    engine.listFeatures.mockResolvedValueOnce({ type: 'FeatureCollection', features: [feature(E1, 1)] } as never);
    engine.listFeatures.mockResolvedValueOnce({ type: 'FeatureCollection', features: [] } as never);
    let caught: unknown;
    try {
      await service.deleteFeature(ITEM_ID, LAYER_ID, E1, makeUser(), { baseObservationId: `obs-head-${E1}` });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(FeatureConflictException);
    const body = (caught as FeatureConflictException).getResponse() as Record<string, unknown>;
    expect(body.current).toBeNull();
    expect(body.message).toMatch(/deleted/);
  });
});

/**
 * Submission bookkeeping on create. submitted_by comes from the token,
 * never the body: the client sends it so its offline queue can render
 * the row, but trusting it would let anyone with edit rights attribute
 * an observation to any user id. submitted_at is client-authoritative
 * (capture time) and only filled when absent, so a record queued
 * before the client learned to send it does not fail the required
 * check on every sync forever.
 */
describe('DataLayerFeaturesService.insertFeatures submission stamp', () => {
  const PAIRED = [
    { name: 'submitted_at', type: 'date', label: 'Submitted at', nullable: false },
    { name: 'submitted_by', type: 'string', label: 'Submitted by', nullable: true },
    { name: 'issue', type: 'string', label: 'Issue', nullable: true },
  ];

  it('overwrites a client-supplied submitted_by with the caller', async () => {
    const { service, writeFeaturesCreateIdempotent } = makeService(PAIRED);
    await service.insertFeatures(
      ITEM_ID,
      LAYER_ID,
      [{ properties: { issue: 'x', submitted_by: 'someone-else', submitted_at: '2026-01-01T00:00:00.000Z' } }],
      makeUser(),
    );
    const args = writeFeaturesCreateIdempotent.mock.calls[0]![0] as Array<{ properties: Record<string, unknown> }>;
    expect(args[0]!.properties.submitted_by).toBe('user-1');
    expect(args[0]!.properties.submitted_at).toBe('2026-01-01T00:00:00.000Z');
  });

  it('fills a missing submitted_at rather than failing the required check', async () => {
    const { service, writeFeaturesCreateIdempotent } = makeService(PAIRED);
    await service.insertFeatures(ITEM_ID, LAYER_ID, [{ properties: { issue: 'x' } }], makeUser());
    const args = writeFeaturesCreateIdempotent.mock.calls[0]![0] as Array<{ properties: Record<string, unknown> }>;
    expect(typeof args[0]!.properties.submitted_at).toBe('string');
    expect(Number.isNaN(Date.parse(args[0]!.properties.submitted_at as string))).toBe(false);
  });

  it.each([null, '', '   '])(
    'treats submitted_at=%j as blank, the way the field runtime stamp does',
    async (blank) => {
      // shared-types' stampSubmissionMetadata fills null, undefined
      // and whitespace-only strings; a form that renders the column
      // as an input and submits it empty sends ''.
      const { service, writeFeaturesCreateIdempotent } = makeService(PAIRED);
      await service.insertFeatures(
        ITEM_ID,
        LAYER_ID,
        [{ properties: { issue: 'x', submitted_at: blank } }],
        makeUser(),
      );
      const args = writeFeaturesCreateIdempotent.mock.calls[0]![0] as Array<{
        properties: Record<string, unknown>;
      }>;
      const stamped = args[0]!.properties.submitted_at;
      expect(typeof stamped).toBe('string');
      expect(Number.isNaN(Date.parse(stamped as string))).toBe(false);
    },
  );

  it('does not invent the columns on a layer that does not declare them', async () => {
    const { service, writeFeaturesCreateIdempotent } = makeService([
      { name: 'species', type: 'string', label: 'Species', nullable: true },
    ]);
    await service.insertFeatures(ITEM_ID, LAYER_ID, [{ properties: { species: 'oak' } }], makeUser());
    const args = writeFeaturesCreateIdempotent.mock.calls[0]![0] as Array<{ properties: Record<string, unknown> }>;
    expect(args[0]!.properties).toEqual({ species: 'oak' });
  });
});

/**
 * The forwarding contract for pageFeatures.
 *
 * `DataLayerFeaturesService.pageFeatures` rebuilds the engine's
 * argument object key by key, so an option can be added to the
 * signature and never reach the engine. That has happened three
 * times, and it does not fail loudly: the query runs, returns rows,
 * and answers a slightly different question than the caller asked.
 * TypeScript cannot catch it, because dropping an optional key still
 * type checks.
 *
 * So these assert on the object the ENGINE RECEIVED, not on the rows
 * that came back. A test that checked the rows would pass against a
 * stub that ignores its arguments entirely.
 */
describe('pageFeatures forwards every option to the engine', () => {
  function makePager() {
    // The parameter is typed so `mock.calls[0][0]` is inspectable:
    // asserting on the object the engine RECEIVED is the entire point
    // of these cases, and an untyped mock records `never[]`.
    const pageFeatures = jest.fn(async (_args: Record<string, unknown>) => ({
      features: [] as Array<{ id: string; properties: Record<string, unknown> }>,
      count: 0,
      truncated: false,
    }));
    const service = new DataLayerFeaturesService(
      makePrisma(null) as unknown as PrismaService,
      { notifySourceWrite: jest.fn() } as unknown as DerivedLayerCacheRefreshService,
      { pageFeatures } as unknown as DataLayerEngine,
      { noteFeatureWrite: jest.fn() } as unknown as ItemBboxRefreshService,
      SHARING_STUB,
      AUTH_SYNC_STUB,
    );
    return { service, pageFeatures };
  }

  const WHERE = {
    combinator: 'all' as const,
    clauses: [{ field: 'status', op: '==' as const, value: 'open' }],
  };

  it('passes the attribute predicate through', async () => {
    const { service, pageFeatures } = makePager();
    await service.pageFeatures(ITEM_ID, LAYER_ID, { where: WHERE });
    expect(pageFeatures.mock.calls[0]![0]).toMatchObject({ where: WHERE });
    expect(pageFeatures).toHaveBeenCalledTimes(1);
  });

  it('omits the key entirely when there is no predicate', async () => {
    // exactOptionalPropertyTypes: an explicit `where: undefined` is
    // not the same as an absent key, and the engine branches on
    // `!== undefined`.
    const { service, pageFeatures } = makePager();
    await service.pageFeatures(ITEM_ID, LAYER_ID, {});
    expect('where' in (pageFeatures.mock.calls[0]![0] as object)).toBe(false);
  });

  it('carries every other option in the same call', async () => {
    const { service, pageFeatures } = makePager();
    // The fourth occurrence of the dropped-key trap was `via` and
    // `asOf` on THIS wrapper (2026-08-25): engine correct, both
    // controllers correct, pg specs green, and the live endpoint
    // answered the whole layer. If you add a key to the wrapper,
    // add it here in the SAME commit.
    const via = {
      myField: 'site',
      parentField: 'key',
      parentItemId: ITEM_ID,
      parentLayerId: 'parent-layer',
      parentWhere: WHERE,
    };
    const asOf = new Date('2026-08-01T00:00:00Z');
    await service.pageFeatures(ITEM_ID, LAYER_ID, {
      bbox: [-81, 38, -79, 40],
      q: 'creek',
      sort: 'name',
      dir: 'desc',
      limit: 250,
      entityIds: [E1],
      isTable: true,
      where: WHERE,
      ownRowsOnly: { userId: 'user-1' },
      asOf,
      via,
      geometry: 'centroid',
    });
    expect(pageFeatures.mock.calls[0]![0]).toEqual({
      itemId: ITEM_ID,
      layerId: LAYER_ID,
      bbox: [-81, 38, -79, 40],
      q: 'creek',
      sort: 'name',
      dir: 'desc',
      limit: 250,
      entityIds: [E1],
      isTable: true,
      where: WHERE,
      ownRowsOnly: { userId: 'user-1' },
      asOf,
      via,
      geometry: 'centroid',
    });
  });
});

/**
 * The same forwarding contract for filteredExtent (#77). Written in
 * the same commit that adds the wrapper, per the rule the via/asOf
 * incident bought: a key added to a wrapper is added to its
 * forwarding spec before anything else calls it.
 */
describe('filteredExtent forwards every option to the engine', () => {
  it('carries every option in the same call', async () => {
    const filteredExtent = jest.fn(
      async (_args: Record<string, unknown>) => null,
    );
    const service = new DataLayerFeaturesService(
      makePrisma(null) as unknown as PrismaService,
      { notifySourceWrite: jest.fn() } as unknown as DerivedLayerCacheRefreshService,
      { filteredExtent } as unknown as DataLayerEngine,
      { noteFeatureWrite: jest.fn() } as unknown as ItemBboxRefreshService,
      SHARING_STUB,
      AUTH_SYNC_STUB,
    );
    const WHERE = {
      combinator: 'all' as const,
      clauses: [{ field: 'status', op: '==' as const, value: 'open' }],
    };
    const via = {
      myField: 'site',
      parentField: 'key',
      parentItemId: ITEM_ID,
      parentLayerId: 'parent-layer',
    };
    const asOf = new Date('2026-08-01T00:00:00Z');
    const geoLimit = { type: 'Point', coordinates: [0, 0] };
    const boundaryClip = { type: 'Point', coordinates: [1, 1] };
    await service.filteredExtent(ITEM_ID, LAYER_ID, {
      where: WHERE,
      via,
      geoLimit,
      boundaryClip,
      ownRowsOnly: { userId: 'user-1' },
      asOf,
    });
    expect(filteredExtent.mock.calls[0]![0]).toEqual({
      itemId: ITEM_ID,
      layerId: LAYER_ID,
      where: WHERE,
      via,
      geoLimit,
      boundaryClip,
      ownRowsOnly: { userId: 'user-1' },
      asOf,
    });
  });
});

/**
 * The same forwarding contract for mvtTile.
 *
 * This one is not hypothetical. `where` and `via` were threaded
 * through both controllers, both validated the input and both set
 * `opts.where`, and the tile still came back byte-for-byte identical
 * to the unfiltered one, because this method rebuilds the engine's
 * argument object key by key and the new keys were not in the list.
 *
 * TypeScript cannot catch it: `opts` reaches the method as a variable
 * rather than a fresh object literal, so excess property checking
 * does not apply and the extra keys are simply ignored. Nothing
 * throws, the endpoint answers 200, and the map draws a tile that is
 * quietly wrong.
 *
 * It was caught by comparing the byte count of a filtered tile
 * against an unfiltered one over an area that actually has features.
 * A zero-byte tile compares equal to a zero-byte tile, so the first
 * version of that check proved nothing either.
 */
describe('mvtTile forwards every option to the engine', () => {
  function makeTiler() {
    const mvtTile = jest.fn(async (_args: Record<string, unknown>) => ({
      mvt: Buffer.alloc(0),
      etag: '"x"',
    }));
    const service = new DataLayerFeaturesService(
      makePrisma(null) as unknown as PrismaService,
      { notifySourceWrite: jest.fn() } as unknown as DerivedLayerCacheRefreshService,
      { mvtTile } as unknown as DataLayerEngine,
      { noteFeatureWrite: jest.fn() } as unknown as ItemBboxRefreshService,
      SHARING_STUB,
      AUTH_SYNC_STUB,
    );
    return { service, mvtTile };
  }

  const WHERE = {
    combinator: 'all' as const,
    clauses: [{ field: 'status', op: '==' as const, value: 'open' }],
  };
  const VIA = {
    myField: 'site',
    parentField: 'key',
    parentItemId: ITEM_ID,
    parentLayerId: 'sites',
  };

  it('passes the attribute predicate through', async () => {
    const { service, mvtTile } = makeTiler();
    await service.mvtTile(ITEM_ID, LAYER_ID, 9, 141, 194, { where: WHERE });
    expect(mvtTile.mock.calls[0]![0]).toMatchObject({ where: WHERE });
  });

  it('passes the relate through', async () => {
    const { service, mvtTile } = makeTiler();
    await service.mvtTile(ITEM_ID, LAYER_ID, 9, 141, 194, { via: VIA });
    expect(mvtTile.mock.calls[0]![0]).toMatchObject({ via: VIA });
  });

  it('omits both keys entirely when neither is given', async () => {
    // exactOptionalPropertyTypes: an explicit `undefined` is not the
    // same as an absent key, and the engine branches on `!== undefined`.
    const { service, mvtTile } = makeTiler();
    await service.mvtTile(ITEM_ID, LAYER_ID, 9, 141, 194, {});
    const args = mvtTile.mock.calls[0]![0] as object;
    expect('where' in args).toBe(false);
    expect('via' in args).toBe(false);
  });

  it('carries every option in the same call', async () => {
    const { service, mvtTile } = makeTiler();
    await service.mvtTile(ITEM_ID, LAYER_ID, 9, 141, 194, {
      isTable: true,
      fields: [{ name: 'status', type: 'text' }],
      ownRowsOnly: { userId: 'user-1' },
      where: WHERE,
      via: VIA,
      maxFeaturesPerTile: 250,
      zoomRange: { min: 0, max: 24 },
      labelPoints: true,
    });
    expect(mvtTile.mock.calls[0]![0]).toEqual({
      itemId: ITEM_ID,
      layerId: LAYER_ID,
      z: 9,
      x: 141,
      y: 194,
      isTable: true,
      fields: [{ name: 'status', type: 'text' }],
      ownRowsOnly: { userId: 'user-1' },
      where: WHERE,
      via: VIA,
      // The tile settings cap is forwarded (it changes bytes and so
      // must reach the cache key); the zoom range is not, because it
      // is decided here before the engine is asked.
      maxFeaturesPerTile: 250,
      labelPoints: true,
    });
  });

  it('answers an empty tile outside the zoom range without asking the engine', async () => {
    const { service, mvtTile } = makeTiler();
    const below = await service.mvtTile(ITEM_ID, LAYER_ID, 9, 141, 194, {
      zoomRange: { min: 10, max: 14 },
    });
    const above = await service.mvtTile(ITEM_ID, LAYER_ID, 15, 141, 194, {
      zoomRange: { min: 10, max: 14 },
    });
    expect(below.mvt.length).toBe(0);
    expect(above.mvt.length).toBe(0);
    expect(mvtTile).not.toHaveBeenCalled();
    await service.mvtTile(ITEM_ID, LAYER_ID, 10, 141, 194, {
      zoomRange: { min: 10, max: 14 },
    });
    expect(mvtTile).toHaveBeenCalledTimes(1);
  });
});

/**
 * Pick lists referenced by a coded-value-ref domain are resolved AS
 * THE LAYER OWNER SEES THEM, through SharingService.visibleWhere.
 *
 * Asserting on the where clause the prisma stub RECEIVED, not on the
 * validation outcome: an unresolvable list degrades to "unchecked",
 * which is indistinguishable in the outcome from "checked and the
 * value was fine". Before this, lists were read by id with no share
 * check, and the accept-or-reject answer was an oracle for the
 * membership of any list an author could name.
 */
describe('DataLayerFeaturesService.loadLayerSchema pick-list resolution', () => {
  const PL = '33333333-3333-7333-8333-333333333333';
  const OWNER = { id: 'owner-1', orgId: 'org-1' } as unknown as AuthUser;
  const SCHEMA = [
    {
      name: 'kind',
      type: 'string',
      label: 'Kind',
      nullable: true,
      domain: { type: 'coded-value-ref', pickListItemId: PL },
    },
  ];

  function makeSchemaService(opts: { owner: AuthUser | null }) {
    // Mutable stamps so a test can "edit" the item or the list between
    // calls the way a real write bumps `updatedAt`.
    const stamps = new Map<string, Date>([
      [ITEM_ID, new Date('2026-03-01T00:00:00.000Z')],
      [PL, new Date('2026-03-02T00:00:00.000Z')],
    ]);
    const findFirst = jest.fn(async () => ({
      ownerId: 'owner-1',
      data: { version: 3, layers: [{ id: LAYER_ID, fields: SCHEMA }] },
      updatedAt: stamps.get(ITEM_ID)!,
    }));
    // The stamp check selects `updatedAt` without `data`; the pick-list
    // read selects `data`. Telling them apart by the select is how a
    // test can count pick-list reads separately from stamp checks.
    const findMany = jest.fn(
      async (args: {
        where: { id?: { in?: string[] }; AND?: unknown[] };
        select: { data?: boolean; updatedAt?: boolean };
      }) => {
        if (!args.select.data) {
          return (args.where.id?.in ?? [])
            .filter((id) => stamps.has(id))
            .map((id) => ({ id, updatedAt: stamps.get(id)! }));
        }
        // A list whose stamp was deleted is gone from this stub's
        // world, so the pick-list read finds nothing either.
        const listStamp = stamps.get(PL);
        if (!listStamp) return [];
        return [
          {
            id: PL,
            data: { version: 3, entries: [{ code: 'tree', label: 'Tree' }] },
            updatedAt: listStamp,
          },
        ];
      },
    );
    const pickListReads = () =>
      findMany.mock.calls.filter(([args]) => args.select.data === true);
    const stampChecks = () =>
      findMany.mock.calls.filter(([args]) => args.select.data !== true);
    const visibleWhere = jest.fn(() => ({ MARKER: 'visible-to-owner' }));
    const principalForUserId = jest.fn(async () => opts.owner);
    const service = new DataLayerFeaturesService(
      { item: { findFirst, findMany } } as unknown as PrismaService,
      { notifySourceWrite: jest.fn() } as unknown as DerivedLayerCacheRefreshService,
      {} as unknown as DataLayerEngine,
      { noteFeatureWrite: jest.fn() } as unknown as ItemBboxRefreshService,
      { visibleWhere } as unknown as SharingService,
      { principalForUserId } as unknown as AuthSyncService,
    );
    return {
      service,
      stamps,
      findFirst,
      findMany,
      pickListReads,
      stampChecks,
      visibleWhere,
      principalForUserId,
    };
  }

  it('reads the list through the owner visibility clause, not by id alone', async () => {
    const { service, findMany, visibleWhere, principalForUserId } = makeSchemaService({
      owner: OWNER,
    });
    const schema = await service.loadLayerSchema(ITEM_ID, LAYER_ID);
    expect(principalForUserId).toHaveBeenCalledWith('owner-1');
    expect(visibleWhere).toHaveBeenCalledWith(OWNER);
    const where = (findMany.mock.calls[0]![0] as { where: { AND: unknown[] } }).where;
    expect(where.AND).toEqual([
      { id: { in: [PL] }, type: 'pick_list', deletedAt: null },
      { MARKER: 'visible-to-owner' },
    ]);
    expect(schema.pickLists[PL]).toEqual([{ code: 'tree' }]);
  });

  it('resolves nothing when the owner cannot be built, and never queries lists', async () => {
    // A deleted owner has no visibility; the domain goes unchecked
    // rather than being read as though anyone could see it.
    const { service, findMany } = makeSchemaService({ owner: null });
    const schema = await service.loadLayerSchema(ITEM_ID, LAYER_ID);
    expect(findMany).not.toHaveBeenCalled();
    expect(schema.pickLists).toEqual({});
    expect(schema.fields).toHaveLength(1);
  });

  it('warns about a dangling reference once per layer and list, not per write', async () => {
    // The schema is loaded on every write, so without the dedupe an
    // unfixed reference logs a line per edit for as long as it stays
    // unfixed. The unknown-keys warning below it already dedupes; this
    // one did not.
    const { service } = makeSchemaService({ owner: null });
    const warn = jest
      .spyOn((service as unknown as { log: { warn: (m: string) => void } }).log, 'warn')
      .mockImplementation(() => undefined);
    await service.loadLayerSchema(ITEM_ID, LAYER_ID);
    await service.loadLayerSchema(ITEM_ID, LAYER_ID);
    const dangling = warn.mock.calls.filter(([m]) => m.includes('references pick list'));
    expect(dangling).toHaveLength(1);
    expect(dangling[0]![0]).toContain(PL);
    warn.mockRestore();
  });

  /**
   * The memo is validated, not trusted: a hit costs exactly one stamp
   * read and nothing else, and any stamp that moved rebuilds. Time is
   * driven through `Date.now` because the TTL is read from the
   * environment once at module load and is not a constructor knob.
   */
  describe('memo', () => {
    let now = Date.parse('2026-04-01T00:00:00.000Z');
    let nowSpy: jest.SpiedFunction<typeof Date.now>;
    beforeEach(() => {
      now = Date.parse('2026-04-01T00:00:00.000Z');
      nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    });
    afterEach(() => nowSpy.mockRestore());

    it('answers the second call from one stamp read, without the owner or the list', async () => {
      const s = makeSchemaService({ owner: OWNER });
      const first = await s.service.loadLayerSchema(ITEM_ID, LAYER_ID);
      expect(s.findFirst).toHaveBeenCalledTimes(1);
      expect(s.principalForUserId).toHaveBeenCalledTimes(1);
      expect(s.pickListReads()).toHaveLength(1);

      const second = await s.service.loadLayerSchema(ITEM_ID, LAYER_ID);
      expect(second).toBe(first);
      expect(s.findFirst).toHaveBeenCalledTimes(1);
      expect(s.principalForUserId).toHaveBeenCalledTimes(1);
      expect(s.pickListReads()).toHaveLength(1);
      expect(s.stampChecks()).toHaveLength(1);
      // The one read asks about every item the schema was built from,
      // the layer and the list together, not one query each.
      const [args] = s.stampChecks()[0]!;
      expect(args.where).toEqual({ id: { in: expect.arrayContaining([ITEM_ID, PL]) } });
      expect(args.where.id!.in).toHaveLength(2);
    });

    it('rebuilds when the pick list was edited, and when the layer was', async () => {
      const s = makeSchemaService({ owner: OWNER });
      await s.service.loadLayerSchema(ITEM_ID, LAYER_ID);
      s.stamps.set(PL, new Date('2026-03-03T00:00:00.000Z'));
      await s.service.loadLayerSchema(ITEM_ID, LAYER_ID);
      expect(s.principalForUserId).toHaveBeenCalledTimes(2);
      expect(s.pickListReads()).toHaveLength(2);

      // Settled again: the rebuilt entry is reused.
      await s.service.loadLayerSchema(ITEM_ID, LAYER_ID);
      expect(s.pickListReads()).toHaveLength(2);

      s.stamps.set(ITEM_ID, new Date('2026-03-04T00:00:00.000Z'));
      await s.service.loadLayerSchema(ITEM_ID, LAYER_ID);
      expect(s.findFirst).toHaveBeenCalledTimes(3);
      expect(s.pickListReads()).toHaveLength(3);
    });

    it('rebuilds when a stamped item is gone, even with the others unchanged', async () => {
      // A hard-deleted list comes back as a missing row rather than a
      // moved stamp; that must read as stale, not as "nothing changed".
      const s = makeSchemaService({ owner: OWNER });
      await s.service.loadLayerSchema(ITEM_ID, LAYER_ID);
      s.stamps.delete(PL);
      await s.service.loadLayerSchema(ITEM_ID, LAYER_ID);
      expect(s.findFirst).toHaveBeenCalledTimes(2);
    });

    it('rebuilds after the TTL even when every stamp still matches', async () => {
      // A sharing change on the list does not touch its updatedAt, so
      // the TTL is the only thing that lets the owner's visibility be
      // re-evaluated.
      const s = makeSchemaService({ owner: OWNER });
      await s.service.loadLayerSchema(ITEM_ID, LAYER_ID);
      now += 59_000;
      await s.service.loadLayerSchema(ITEM_ID, LAYER_ID);
      expect(s.principalForUserId).toHaveBeenCalledTimes(1);
      now += 2_000;
      await s.service.loadLayerSchema(ITEM_ID, LAYER_ID);
      expect(s.principalForUserId).toHaveBeenCalledTimes(2);
      // An expired entry is dropped before the rebuild, so it does not
      // pay a stamp read it is going to ignore.
      expect(s.stampChecks()).toHaveLength(1);
    });

    it('does not memoise a layer with no declared fields', async () => {
      // There is nothing to save: the empty answer is one read, the
      // same as the stamp check would be.
      const findFirst = jest.fn(async () => ({
        ownerId: 'owner-1',
        data: { version: 3, layers: [{ id: LAYER_ID }] },
        updatedAt: new Date('2026-03-01T00:00:00.000Z'),
      }));
      const findMany = jest.fn(async () => []);
      const service = new DataLayerFeaturesService(
        { item: { findFirst, findMany } } as unknown as PrismaService,
        { notifySourceWrite: jest.fn() } as unknown as DerivedLayerCacheRefreshService,
        {} as unknown as DataLayerEngine,
        { noteFeatureWrite: jest.fn() } as unknown as ItemBboxRefreshService,
        SHARING_STUB,
        AUTH_SYNC_STUB,
      );
      await service.loadLayerSchema(ITEM_ID, LAYER_ID);
      await service.loadLayerSchema(ITEM_ID, LAYER_ID);
      expect(findFirst).toHaveBeenCalledTimes(2);
      expect(findMany).not.toHaveBeenCalled();
    });
  });
});

describe('DataLayerFeaturesService.listDelta idle poll', () => {
  it('answers a client already at the layer syncVersion without querying the log', async () => {
    // The delta query reads the whole scope; an idle poll must not.
    const { service, engine } = makeService();
    const listDeltaSince = jest.fn(async () => []);
    (engine as unknown as { listDeltaSince: typeof listDeltaSince }).listDeltaSince =
      listDeltaSince;
    const out = await service.listDelta(ITEM_ID, LAYER_ID, 0);
    expect(out).toEqual({ syncVersion: 0, since: 0, changes: [], truncated: false });
    expect(listDeltaSince).not.toHaveBeenCalled();
    await service.listDelta(ITEM_ID, LAYER_ID, -1);
    expect(listDeltaSince).toHaveBeenCalledTimes(1);
  });
});

describe('form photo registry hooks (#1135)', () => {
  const SCHEMA = [{ name: 'photos', type: 'string', label: 'Photos', nullable: true }];
  const KEY = 'feature-attachment/o/0a1b2c3d-0000-4000-8000-0000000000bb/f1';

  it('an update hands the registry the saved attributes and the ones before', async () => {
    const formPhotos = { reconcileFormPhotos: jest.fn(async (_a: unknown) => ({ added: 0, removed: 0 })) };
    const { service } = makeService(SCHEMA, formPhotos);
    const user = makeUser();
    await service.updateFeature(ITEM_ID, LAYER_ID, E1, { properties: { photos: JSON.stringify([{ key: KEY }]) } }, user);
    expect(formPhotos.reconcileFormPhotos).toHaveBeenCalledTimes(1);
    const arg = formPhotos.reconcileFormPhotos.mock.calls[0]![0] as {
      itemId: string;
      layerId: string;
      userId: string;
      features: Array<{ featureId: string; properties: Record<string, unknown>; previous: Record<string, unknown> }>;
    };
    expect(arg).toMatchObject({ itemId: ITEM_ID, layerId: LAYER_ID, userId: user.id });
    expect(arg.features[0]).toMatchObject({ featureId: E1 });
    expect(arg.features[0]!.properties.photos).toContain(KEY);
    expect(arg.features[0]!.previous).toBeDefined();
  });

  it('an insert registers only the rows it wrote, not a deduplicated retry', async () => {
    const formPhotos = { reconcileFormPhotos: jest.fn(async (_a: unknown) => ({ added: 0, removed: 0 })) };
    const { service, writeFeaturesCreateIdempotent } = makeService(SCHEMA, formPhotos);
    writeFeaturesCreateIdempotent.mockImplementationOnce(async () => [
      { globalId: 'g1', deduplicated: false },
      { globalId: 'g2', deduplicated: true },
    ]);
    await service.insertFeatures(
      ITEM_ID,
      LAYER_ID,
      [
        { geometry: null, properties: { photos: 'a' } },
        { geometry: null, properties: { photos: 'b' } },
      ] as never,
      makeUser(),
    );
    const arg = formPhotos.reconcileFormPhotos.mock.calls[0]![0] as { features: Array<{ featureId: string }> };
    expect(arg.features.map((f) => f.featureId)).toEqual(['g1']);
  });

  it('a registry failure never fails the save (it never throws, and a service without it works)', async () => {
    const { service } = makeService(SCHEMA);
    await expect(
      service.updateFeature(ITEM_ID, LAYER_ID, E1, { properties: { photos: 'x' } }, makeUser()),
    ).resolves.toBeDefined();
  });
});

describe('computed values into a scaled decimal (#1263)', () => {
  const SCHEMA = [
    { name: 'm', type: 'number', label: 'M', nullable: true, storage: { numberKind: 'decimal', precision: 6, scale: 2 } },
  ];
  const noisy = 0.1 + 0.2;

  it('an insert that names its computed fields stores the rounded value; a typed one is refused', async () => {
    const { service, writeFeaturesCreateIdempotent } = makeService(SCHEMA);
    await service.insertFeatures(
      ITEM_ID,
      LAYER_ID,
      [{ geometry: null, properties: { m: noisy } }] as never,
      makeUser(),
      { roundComputed: ['m'] },
    );
    const written = writeFeaturesCreateIdempotent.mock.calls[0]![0] as Array<{ properties: Record<string, unknown> }>;
    expect(written[0]!.properties.m).toBe(0.3);

    const second = makeService(SCHEMA);
    await expect(
      second.service.insertFeatures(ITEM_ID, LAYER_ID, [{ geometry: null, properties: { m: noisy } }] as never, makeUser()),
    ).rejects.toThrow(/digits/);
  });

  it('a patch that names its computed fields rounds; without them it is refused', async () => {
    const { service, writeFeatureUpdate } = makeService(SCHEMA);
    await service.updateFeature(ITEM_ID, LAYER_ID, E1, { properties: { m: noisy } }, makeUser(), { roundComputed: ['m'] });
    const written = writeFeatureUpdate.mock.calls[0]![0] as { properties: Record<string, unknown> };
    expect(written.properties.m).toBe(0.3);
    await expect(
      service.updateFeature(ITEM_ID, LAYER_ID, E1, { properties: { m: noisy } }, makeUser()),
    ).rejects.toThrow(/digits/);
  });
});

describe('calculatedQuestionIds', () => {
  it('finds calculated questions at the top and in non-repeat groups, not inside repeats', () => {
    const form = {
      questions: [
        { id: 'a', type: 'number', calculate: { op: 'add' } },
        { id: 'b', type: 'number' },
        { id: 'g', type: 'group', children: [{ id: 'c', type: 'number', calculate: {} }] },
        { id: 'r', type: 'group', repeat: { min: 0 }, children: [{ id: 'd', type: 'number', calculate: {} }] },
      ],
    };
    expect(calculatedQuestionIds(form)).toEqual(['a', 'c']);
    expect(calculatedQuestionIds(null)).toEqual([]);
  });
});

describe('DataLayerFeaturesService.addPhotoAnswers', () => {
  const K1 = 'feature-attachment/aaaa-1.jpg';
  const K2 = 'feature-attachment/bbbb-2.jpg';
  const desc = (key: string) => ({ name: 'p.jpg', mimeType: 'image/jpeg', sizeBytes: 1, url: `/u/${key}`, key });
  const scope = { rowScope: 'own', userId: 'user-1' } as never;

  function withRead(reads: Array<Record<string, unknown>>) {
    const made = makeService(null);
    let i = 0;
    (made.service as unknown as { dataLayer: { listFeatures: unknown } }).dataLayer.listFeatures = jest.fn(async () => ({
      type: 'FeatureCollection',
      features: [{ type: 'Feature', id: E1, geometry: null, properties: reads[Math.min(i++, reads.length - 1)] }],
    }));
    return made;
  }

  it('writes the merged list guarded by the head it was read at', async () => {
    const { service } = withRead([{ photo: [], _observation_id: 'obs-1' }]);
    const update = jest.spyOn(service, 'updateFeature').mockResolvedValue({} as never);
    await service.addPhotoAnswers(ITEM_ID, LAYER_ID, E1, new Map([['photo', [desc(K1)]]]), makeUser(), { shareScope: scope });
    expect(update).toHaveBeenCalledTimes(1);
    const opts = update.mock.calls[0]![5] as { baseObservationId?: string };
    expect(opts.baseObservationId).toBe('obs-1');
  });

  it('reads and merges again when the head moves between the read and the write, so no photo is dropped', async () => {
    const { service } = withRead([
      { photo: [], _observation_id: 'obs-1' },
      { photo: [desc(K2)], _observation_id: 'obs-2' },
    ]);
    const update = jest
      .spyOn(service, 'updateFeature')
      .mockRejectedValueOnce(new FeatureConflictException(null))
      .mockResolvedValueOnce({} as never);
    await service.addPhotoAnswers(ITEM_ID, LAYER_ID, E1, new Map([['photo', [desc(K1)]]]), makeUser(), { shareScope: scope });
    expect(update).toHaveBeenCalledTimes(2);
    const second = update.mock.calls[1]![3] as { properties: { photo: Array<{ key: string }> } };
    expect(second.properties.photo.map((d) => d.key)).toEqual([K2, K1]);
    expect((update.mock.calls[1]![5] as { baseObservationId?: string }).baseObservationId).toBe('obs-2');
  });

  it('answers the conflict after three tries', async () => {
    const { service } = withRead([{ photo: [], _observation_id: 'obs-1' }]);
    const update = jest
      .spyOn(service, 'updateFeature')
      .mockRejectedValue(new FeatureConflictException(null));
    await expect(
      service.addPhotoAnswers(ITEM_ID, LAYER_ID, E1, new Map([['photo', [desc(K1)]]]), makeUser(), { shareScope: scope }),
    ).rejects.toBeInstanceOf(FeatureConflictException);
    expect(update).toHaveBeenCalledTimes(3);
  });
});

/**
 * A client-supplied globalId becomes the feature's entity id, which the
 * engine only takes in UUID form. A bad one used to reach the engine's
 * validation and come back as an unexplained 500 for the whole request
 * (a QGIS clone sent its GeoPackage row number, "44"). It is a 400 that
 * names the row, before anything is written.
 */
describe('DataLayerFeaturesService.insertFeatures globalId check', () => {
  it.each(['44', 'not-a-uuid', '', '0190a5b0-0000-7000-8000-00000000000'])(
    'rejects globalId %j with a 400 and writes nothing',
    async (bad) => {
      const { service, writeFeaturesCreateIdempotent } = makeService([
        { name: 'issue', type: 'string', label: 'Issue', nullable: true },
      ]);
      await expect(
        service.insertFeatures(
          ITEM_ID,
          LAYER_ID,
          [{ properties: { issue: 'x' }, globalId: bad }],
          makeUser(),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(writeFeaturesCreateIdempotent).not.toHaveBeenCalled();
    },
  );

  it('names the offending row in a bulk append and writes none of them', async () => {
    const { service, writeFeaturesCreateIdempotent } = makeService([
      { name: 'issue', type: 'string', label: 'Issue', nullable: true },
    ]);
    await expect(
      service.insertFeatures(
        ITEM_ID,
        LAYER_ID,
        [
          { properties: { issue: 'a' }, globalId: '0190a5b0-0000-7000-8000-000000000001' },
          { properties: { issue: 'b' } },
          { properties: { issue: 'c' }, globalId: '44' },
        ],
        makeUser(),
      ),
    ).rejects.toThrow(/features\[2\]\.globalId/);
    expect(writeFeaturesCreateIdempotent).not.toHaveBeenCalled();
  });

  it.each([
    '0190a5b0-0000-7000-8000-000000000001',
    '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
  ])('still accepts the UUID %s, v4 included', async (good) => {
    const { service, writeFeaturesCreateIdempotent } = makeService([
      { name: 'issue', type: 'string', label: 'Issue', nullable: true },
    ]);
    await service.insertFeatures(
      ITEM_ID,
      LAYER_ID,
      [{ properties: { issue: 'x' }, globalId: good }],
      makeUser(),
    );
    expect(writeFeaturesCreateIdempotent).toHaveBeenCalledTimes(1);
  });
});
