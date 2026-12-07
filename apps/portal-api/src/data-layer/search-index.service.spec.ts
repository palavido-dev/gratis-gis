// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Pins the search-index reconciler's observable contract: the exact
// index names and DDL strings it emits (the planner only matches an
// index whose expression mirrors DataLayerEngine.searchFeatures'
// per-field arm, so the SQL text is load-bearing), the drop path for
// fields that stop being searchable, the invalid-index cleanup that
// must run before CREATE INDEX IF NOT EXISTS, and the refusal to
// drop anything we did not name ourselves.

import { createHash } from 'node:crypto';

import {
  DataLayerSearchIndexService,
  MAX_INDEXED_FIELDS_PER_LAYER,
  MAX_INDEXED_FIELDS_PER_ORG,
} from './search-index.service.js';
import { currentTenant, runAsOrg } from '../common/tenant-context.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { DataLayerLayerShape } from './tables.service.js';

const ITEM_ID = '11111111-1111-7111-8111-111111111111';
const LAYER_ID = 'layer-1';
const SCOPE = `data_layer:${ITEM_ID}:${LAYER_ID}`;

// Precomputed md5 halves. Hardcoded (not recomputed via crypto in
// the test) so an accidental change to the hash recipe fails loudly
// instead of the test recomputing itself into agreement.
const SCOPE_HASH = 'a92a2652d777b95a'; // md5(SCOPE).slice(0, 16)
const OWNER_HASH = 'de06d20060c639c5'; // md5('OWNER')
const OWNER_NAME_HASH = 'b7dbf2094628abee'; // md5('Owner Name')
const APN_HASH = '9e4f252eed3a6a6e'; // md5('APN')

/**
 * Prisma stand-in that answers the three raw reads the service does
 * (pg_indexes discovery, invalid-tree probe, orphan enumeration) and
 * records every raw DDL statement. Dispatch keys off distinctive
 * SQL fragments, not call order, so a reordering refactor cannot
 * silently green the suite.
 */
function makePrisma(state: {
  existing?: string[];
  invalid?: string[];
  allGgs?: string[];
  items?: Array<{ id: string; data: unknown }>;
  /** Throw from any statement containing this text. */
  failOn?: string;
}) {
  const executed: string[] = [];
  const sweepContexts: string[] = [];
  // The interactive transaction's client: the same stub.
  let tx: unknown;
  const prisma = {
    executed,
    sweepContexts,
    $executeRawUnsafe: jest.fn(async (sql: string) => {
      // Only the per-build timeout goes through here now. The DDL
      // itself goes through the owner-rights functions below.
      if (!sql.startsWith('SET LOCAL')) executed.push(sql);
      return 0;
    }),
    $transaction: jest.fn(
      async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(tx),
    ),
    $queryRaw: jest.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join('$');
        if (text.includes('gg_create_observation_text_index')) {
          const [name, field, scope] = values.map(String);
          if (state.failOn && field === state.failOn) {
            throw new Error('canceling statement due to statement timeout');
          }
          executed.push(`create ${name} field=${field} scope=${scope}`);
          return [{ created: true }];
        }
        if (text.includes('gg_drop_observation_index')) {
          executed.push(`drop ${String(values[0])}`);
          return [{ dropped: true }];
        }
        if (text.includes('pg_inherits')) {
          const like = String(values[0] ?? '');
          return (state.invalid ?? [])
            .filter((n) => n.startsWith(like.replace(/%$/, '')))
            .map((indexname) => ({ indexname }));
        }
        if (text.includes('FROM pg_indexes')) {
          const like = String(values[0] ?? '');
          const prefix = like.replace(/%$/, '');
          const pool =
            prefix === 'idx_ggs_'
              ? (state.allGgs ?? [])
              : (state.existing ?? []);
          return pool
            .filter((n) => n.startsWith(prefix))
            .map((indexname) => ({ indexname }));
        }
        throw new Error(`Unexpected $queryRaw in test: ${text}`);
      },
    ),
    item: {
      findMany: jest.fn(async (args?: { where?: { orgId?: string } }) => {
        // The install-wide orphan sweep reads items with no org filter.
        if (args?.where?.orgId === undefined) sweepContexts.push(currentTenant()?.kind ?? 'none');
        return state.items ?? [];
      }),
    },
  };
  tx = prisma;
  return prisma as unknown as PrismaService & typeof prisma;
}

function layer(
  fields: Array<{ name: string; searchable?: boolean }>,
): DataLayerLayerShape {
  return {
    id: LAYER_ID,
    geometryType: 'polygon',
    fields: fields.map((f) => ({
      name: f.name,
      type: 'string' as const,
      ...(f.searchable === true ? { searchable: true } : {}),
    })),
  };
}

describe('index name generation', () => {
  it('is deterministic: prefix + scope hash + field hash', () => {
    expect(DataLayerSearchIndexService.indexName(SCOPE, 'OWNER')).toBe(
      `idx_ggs_${SCOPE_HASH}_${OWNER_HASH}`,
    );
    expect(DataLayerSearchIndexService.indexName(SCOPE, 'Owner Name')).toBe(
      `idx_ggs_${SCOPE_HASH}_${OWNER_NAME_HASH}`,
    );
  });

  it('stays inside the 63-char identifier limit and matches its own validator', () => {
    const name = DataLayerSearchIndexService.indexName(
      `data_layer:${ITEM_ID}:a-very-long-layer-key-created-by-the-form-designer`,
      'An Extremely Long Field Name From A CSV Header Row That Goes On',
    );
    expect(name.length).toBeLessThanOrEqual(63);
    expect(name).toMatch(DataLayerSearchIndexService.INDEX_NAME_RE);
  });

  it('collision-safe where the geocoder scheme is not: fields that sanitize alike hash apart', () => {
    const a = DataLayerSearchIndexService.indexName(SCOPE, 'Owner Name');
    const b = DataLayerSearchIndexService.indexName(SCOPE, 'Owner_Name');
    expect(a).not.toBe(b);
  });
});

describe('DDL goes through the owner-rights functions', () => {
  it('passes the name, the raw field and the scope as values, never as SQL text', async () => {
    const prisma = makePrisma({ existing: [] });
    const svc = new DataLayerSearchIndexService(prisma);
    await svc.reconcileItem(ITEM_ID, [layer([{ name: "Owner's Name", searchable: true }])]);
    expect(prisma.executed).toEqual([
      `create idx_ggs_${SCOPE_HASH}_${createdHash("Owner's Name")} field=Owner's Name scope=${SCOPE}`,
    ]);
    // Nothing in the app builds CREATE INDEX or DROP INDEX text any more.
    expect(prisma.$executeRawUnsafe.mock.calls.map((c: unknown[]) => String(c[0]))).toEqual([
      expect.stringMatching(/^SET LOCAL statement_timeout = \d+$/),
    ]);
  });
});

function createdHash(field: string): string {
  return createHash('md5').update(field).digest('hex').slice(0, 16);
}

describe('unsafe field rejection', () => {
  it('rejects what quote-doubling cannot make safe, allows the rest', () => {
    expect(DataLayerSearchIndexService.unsafeFieldReason('')).toMatch(/empty/);
    expect(
      DataLayerSearchIndexService.unsafeFieldReason('a'.repeat(201)),
    ).toMatch(/longer/);
    expect(
      DataLayerSearchIndexService.unsafeFieldReason('bad\\slash'),
    ).toMatch(/backslash/);
    expect(
      DataLayerSearchIndexService.unsafeFieldReason('tab\there'),
    ).toMatch(/control/);
    expect(DataLayerSearchIndexService.unsafeFieldReason('OWNER')).toBeNull();
    expect(
      DataLayerSearchIndexService.unsafeFieldReason('Owner Name'),
    ).toBeNull();
    expect(
      DataLayerSearchIndexService.unsafeFieldReason("Owner's Name"),
    ).toBeNull();
  });
});

describe('reconcileItem', () => {
  it('creates an index per searchable field and none for the rest', async () => {
    const prisma = makePrisma({ existing: [] });
    const svc = new DataLayerSearchIndexService(prisma);
    const res = await svc.reconcileItem(ITEM_ID, [
      layer([
        { name: 'OWNER', searchable: true },
        { name: 'APN', searchable: true },
        { name: 'NOTES' }, // not searchable: no index
      ]),
    ]);
    expect(res.created).toEqual([
      `idx_ggs_${SCOPE_HASH}_${OWNER_HASH}`,
      `idx_ggs_${SCOPE_HASH}_${APN_HASH}`,
    ]);
    expect(prisma.executed).toEqual([
      `create idx_ggs_${SCOPE_HASH}_${OWNER_HASH} field=OWNER scope=${SCOPE}`,
      `create idx_ggs_${SCOPE_HASH}_${APN_HASH} field=APN scope=${SCOPE}`,
    ]);
    expect(res.dropped).toEqual([]);
    expect(res.kept).toEqual([]);
  });

  it('keeps current indexes and drops the one whose field is no longer searchable', async () => {
    const ownerIdx = `idx_ggs_${SCOPE_HASH}_${OWNER_HASH}`;
    const apnIdx = `idx_ggs_${SCOPE_HASH}_${APN_HASH}`;
    const prisma = makePrisma({ existing: [ownerIdx, apnIdx] });
    const svc = new DataLayerSearchIndexService(prisma);
    // APN got unticked: only OWNER stays searchable.
    const res = await svc.reconcileItem(ITEM_ID, [
      layer([{ name: 'OWNER', searchable: true }, { name: 'APN' }]),
    ]);
    expect(res.kept).toEqual([ownerIdx]);
    expect(res.dropped).toEqual([apnIdx]);
    expect(res.created).toEqual([]);
    expect(prisma.executed).toEqual([
      `drop ${apnIdx}`,
    ]);
  });

  it('drops every index under the scope when no field is searchable any more', async () => {
    const ownerIdx = `idx_ggs_${SCOPE_HASH}_${OWNER_HASH}`;
    const apnIdx = `idx_ggs_${SCOPE_HASH}_${APN_HASH}`;
    const prisma = makePrisma({ existing: [ownerIdx, apnIdx] });
    const svc = new DataLayerSearchIndexService(prisma);
    const res = await svc.reconcileItem(ITEM_ID, [
      layer([{ name: 'OWNER' }, { name: 'APN' }]),
    ]);
    expect(new Set(res.dropped)).toEqual(new Set([ownerIdx, apnIdx]));
    expect(res.created).toEqual([]);
  });

  it('drops an invalid index tree first, then recreates it (IF NOT EXISTS would have kept the wreck)', async () => {
    const ownerIdx = `idx_ggs_${SCOPE_HASH}_${OWNER_HASH}`;
    const prisma = makePrisma({
      existing: [ownerIdx],
      invalid: [ownerIdx],
    });
    const svc = new DataLayerSearchIndexService(prisma);
    const res = await svc.reconcileItem(ITEM_ID, [
      layer([{ name: 'OWNER', searchable: true }]),
    ]);
    expect(res.droppedInvalid).toEqual([ownerIdx]);
    expect(res.created).toEqual([ownerIdx]);
    expect(res.kept).toEqual([]);
    expect(prisma.executed).toEqual([
      `drop ${ownerIdx}`,
      `create ${ownerIdx} field=OWNER scope=${SCOPE}`,
    ]);
  });

  it('refuses to drop an index name that fails the self-minted pattern', async () => {
    // Shaped to survive the LIKE prefix filter but not the strict
    // validator (uppercase hex is not something we ever mint).
    const impostor = `idx_ggs_${SCOPE_HASH}_ZZZZZZZZZZZZZZZZ`;
    const prisma = makePrisma({ existing: [impostor] });
    const svc = new DataLayerSearchIndexService(prisma);
    const res = await svc.reconcileItem(ITEM_ID, [layer([])]);
    expect(res.dropped).toEqual([]);
    expect(prisma.executed).toEqual([]);
  });

  it('skips unindexable field names and says why, instead of emitting broken DDL', async () => {
    const prisma = makePrisma({ existing: [] });
    const svc = new DataLayerSearchIndexService(prisma);
    const res = await svc.reconcileItem(ITEM_ID, [
      layer([
        { name: 'back\\slash', searchable: true },
        { name: 'OWNER', searchable: true },
      ]),
    ]);
    expect(res.skippedFields).toEqual([
      {
        scope: SCOPE,
        field: 'back\\slash',
        reason: 'field name contains a backslash',
      },
    ]);
    expect(res.created).toEqual([`idx_ggs_${SCOPE_HASH}_${OWNER_HASH}`]);
  });
});

describe('index build failures', () => {
  it('reports a failed build and still builds the other fields', async () => {
    // One build cancelled by the timeout used to abort the whole pass.
    const prisma = makePrisma({ existing: [], failOn: 'OWNER' });
    const svc = new DataLayerSearchIndexService(prisma);
    const res = await svc.reconcileItem(ITEM_ID, [
      layer([
        { name: 'OWNER', searchable: true },
        { name: 'APN', searchable: true },
      ]),
    ]);
    expect(res.created).toEqual([`idx_ggs_${SCOPE_HASH}_${APN_HASH}`]);
    expect(res.skippedFields).toEqual([
      expect.objectContaining({ scope: SCOPE, field: 'OWNER' }),
    ]);
    expect(res.skippedFields[0]!.reason).toMatch(/statement timeout/);
  });

  it('runs each build with its own statement timeout', async () => {
    const prisma = makePrisma({ existing: [] });
    const svc = new DataLayerSearchIndexService(prisma);
    await svc.reconcileItem(ITEM_ID, [layer([{ name: 'OWNER', searchable: true }])]);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.$executeRawUnsafe).toHaveBeenCalledWith(
      expect.stringMatching(/^SET LOCAL statement_timeout = \d+$/),
    );
  });
});

describe('buildForOrg orphan sweep', () => {
  it('drops idx_ggs indexes whose scope hash matches no known layer, keeps the rest', async () => {
    const knownIdx = `idx_ggs_${SCOPE_HASH}_${OWNER_HASH}`;
    const orphanIdx = 'idx_ggs_0123456789abcdef_fedcba9876543210';
    const item = {
      id: ITEM_ID,
      data: {
        version: 3,
        layers: [
          {
            id: LAYER_ID,
            geometryType: 'polygon',
            fields: [{ name: 'OWNER', type: 'string', searchable: true }],
          },
        ],
      },
    };
    const prisma = makePrisma({
      existing: [knownIdx],
      allGgs: [knownIdx, orphanIdx],
      items: [item],
    });
    const svc = new DataLayerSearchIndexService(prisma);
    const res = await svc.buildForOrg('org-1');
    expect(res.kept).toEqual([knownIdx]);
    expect(res.orphansDropped).toEqual([orphanIdx]);
    expect(prisma.executed).toEqual([
      `drop ${orphanIdx}`,
    ]);
    expect(res.scannedItems).toBe(1);
    expect(res.indexedLayers).toBe(1);
  });
});

describe('buildForOrg orphan sweep context', () => {
  it('runs the install-wide sweep as system work, though the build itself runs as the org', async () => {
    const orphanIdx = 'idx_ggs_0123456789abcdef_fedcba9876543210';
    const prisma = makePrisma({ existing: [], allGgs: [orphanIdx], items: [] });
    const svc = new DataLayerSearchIndexService(prisma);
    const res = await runAsOrg('11111111-1111-4111-8111-111111111111', () =>
      svc.buildForOrg('11111111-1111-4111-8111-111111111111'),
    );
    expect(res.orphansDropped).toEqual([orphanIdx]);
    expect(prisma.sweepContexts).toEqual(['system']);
  });

  it('keeps sweeping when one drop is refused', async () => {
    const a = 'idx_ggs_0123456789abcdef_fedcba9876543210';
    const b = 'idx_ggs_1123456789abcdef_fedcba9876543210';
    const prisma = makePrisma({ existing: [], allGgs: [a, b], items: [] });
    const original = prisma.$queryRaw.getMockImplementation()!;
    prisma.$queryRaw.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (strings.join('$').includes('gg_drop_observation_index') && values[0] === a) {
        throw new Error('gg_drop_observation_index: not permitted for this layer');
      }
      return original(strings, ...values);
    });
    const svc = new DataLayerSearchIndexService(prisma);
    const res = await svc.buildForOrg('org-1');
    expect(res.orphansDropped).toEqual([b]);
  });
});

describe('searchable field caps (06-5)', () => {
  it('indexes at most the per-layer cap and reports the rest as skipped', async () => {
    const prisma = makePrisma({ existing: [] });
    const svc = new DataLayerSearchIndexService(prisma);
    const n = MAX_INDEXED_FIELDS_PER_LAYER + 3;
    const res = await svc.reconcileItem(ITEM_ID, [
      layer(
        Array.from({ length: n }, (_, i) => ({
          name: `F${i}`,
          searchable: true,
        })),
      ),
    ]);
    expect(res.created).toHaveLength(MAX_INDEXED_FIELDS_PER_LAYER);
    expect(res.skippedFields.map((f) => f.field)).toEqual([
      `F${n - 3}`,
      `F${n - 2}`,
      `F${n - 1}`,
    ]);
    expect(res.skippedFields[0]!.reason).toMatch(/per layer/);
  });

  it('stops at the per-org cap across the items of one pass', async () => {
    const perItem = MAX_INDEXED_FIELDS_PER_LAYER;
    const itemCount = Math.ceil(MAX_INDEXED_FIELDS_PER_ORG / perItem) + 1;
    const items = Array.from({ length: itemCount }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      data: {
        version: 3,
        layers: [
          {
            id: 'l',
            geometryType: 'point',
            fields: Array.from({ length: perItem }, (_, j) => ({
              name: `F${j}`,
              type: 'string',
              searchable: true,
            })),
          },
        ],
      },
    }));
    const prisma = makePrisma({ existing: [], items });
    const svc = new DataLayerSearchIndexService(prisma);
    const res = await svc.buildForOrg('org-1');
    expect(res.created).toHaveLength(MAX_INDEXED_FIELDS_PER_ORG);
    const orgSkips = res.skippedFields.filter((f) =>
      /per organization/.test(f.reason),
    );
    expect(orgSkips).toHaveLength(itemCount * perItem - MAX_INDEXED_FIELDS_PER_ORG);
  });
});
