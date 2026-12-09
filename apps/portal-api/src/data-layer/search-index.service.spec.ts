// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Pins the search-index reconciler's observable contract after the move
// from per-layer partial indexes to the feature_search table:
//
//   * a searchable field becomes a registry row, a wait for running
//     writers, one fill, and ready_at, in that order (the order is what
//     keeps a match from going missing);
//   * a field that stops being searchable loses its registry row first
//     and its stored values after;
//   * a failed fill is reported and does not stop the other fields, and
//     leaves the registry row so the write trigger keeps it current;
//   * the old idx_ggs partial indexes are dropped only once every field of
//     the layer is ready, and only if they carry our own name pattern;
//   * the install-wide orphan sweep runs as system work.
//
// The SQL itself is exercised against a real database in
// search-index.pg.spec.ts.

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

// Precomputed md5 half of the scope. Hardcoded (not recomputed via
// crypto in the test) so an accidental change to the hash recipe fails
// loudly instead of the test recomputing itself into agreement.
const SCOPE_HASH = 'a92a2652d777b95a'; // md5(SCOPE).slice(0, 16)
const OWNER_HASH = 'de06d20060c639c5'; // md5('OWNER')

/**
 * Prisma stand-in with a small in-memory registry. Dispatch keys off
 * distinctive SQL fragments, not call order, and every statement lands in
 * `log` in the order it ran, so the ordering the service promises is
 * asserted, not assumed.
 */
function makePrisma(state: {
  /** scope -> field -> ready */
  registry?: Record<string, Record<string, boolean>>;
  /** idx_ggs names found by pg_indexes, whatever prefix is asked for. */
  legacy?: string[];
  items?: Array<{ id: string; data: unknown }>;
  /** Make the fill of this field fail. */
  failFill?: string;
}) {
  const log: string[] = [];
  const sweepContexts: string[] = [];
  const registry = new Map<string, Map<string, boolean>>();
  for (const [scope, fields] of Object.entries(state.registry ?? {})) {
    registry.set(scope, new Map(Object.entries(fields)));
  }
  const text = (strings: TemplateStringsArray) => strings.join('$');

  const exec = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const t = text(strings);
    if (t.includes('INSERT INTO feature_search_field')) {
      const [scope, field] = values.map(String) as [string, string];
      log.push(`register ${scope} ${field}`);
      const m = registry.get(scope) ?? new Map<string, boolean>();
      if (!m.has(field)) m.set(field, false);
      registry.set(scope, m);
      return 1;
    }
    if (t.includes('INSERT INTO feature_search AS fs')) {
      const field = String(values[0]);
      if (state.failFill && field === state.failFill) {
        throw new Error('canceling statement due to statement timeout');
      }
      log.push(`fill ${String(values[2])} ${field}`);
      return 1;
    }
    if (t.includes('UPDATE feature_search_field SET ready_at')) {
      const [scope, field] = values.map(String) as [string, string];
      log.push(`ready ${scope} ${field}`);
      registry.get(scope)?.set(field, true);
      return 1;
    }
    if (t.includes('DELETE FROM feature_search_field')) {
      const [scope, field] = values.map(String) as [string, string | undefined];
      log.push(`unregister ${scope}${field ? ` ${field}` : ''}`);
      if (field) registry.get(scope)?.delete(field);
      else registry.delete(scope);
      return 1;
    }
    if (t.includes('DELETE FROM feature_search ')) {
      const [scope, field] = values.map(String) as [string, string | undefined];
      log.push(`clear ${scope}${field ? ` ${field}` : ''}`);
      return 1;
    }
    throw new Error(`Unexpected $executeRaw in test: ${t}`);
  };

  let tx: unknown;
  const prisma = {
    log,
    sweepContexts,
    $executeRaw: jest.fn(exec),
    $executeRawUnsafe: jest.fn(async (_sql: string) => 0),
    $transaction: jest.fn(
      async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(tx),
    ),
    $queryRaw: jest.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const t = text(strings);
        if (t.includes('pg_snapshot_xmax')) {
          log.push('wait-start');
          return [{ x: '100' }];
        }
        if (t.includes('pg_snapshot_xmin')) {
          log.push('wait-done');
          return [{ ok: true }];
        }
        if (t.includes('FROM feature_search_field') && t.includes('ready_at IS NOT NULL AS ready')) {
          const m = registry.get(String(values[0]));
          return [...(m ?? [])].map(([field, ready]) => ({ field, ready }));
        }
        if (t.includes('SELECT DISTINCT scope FROM feature_search_field')) {
          return [...registry.keys()].map((scope) => ({ scope }));
        }
        if (t.includes('gg_drop_observation_index')) {
          log.push(`drop ${String(values[0])}`);
          return [{ dropped: true }];
        }
        if (t.includes('FROM pg_indexes')) {
          const prefix = String(values[0] ?? '').replace(/%$/, '');
          return (state.legacy ?? [])
            .filter((n) => n.startsWith(prefix))
            .map((indexname) => ({ indexname }));
        }
        throw new Error(`Unexpected $queryRaw in test: ${t}`);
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

describe('legacy index names', () => {
  it('keeps the scope hash recipe the old indexes were named with', () => {
    expect(DataLayerSearchIndexService.scopeHash(SCOPE)).toBe(SCOPE_HASH);
  });

  it('matches its own validator and nothing else', () => {
    const re = DataLayerSearchIndexService.INDEX_NAME_RE;
    expect(re.test(`idx_ggs_${SCOPE_HASH}_${OWNER_HASH}`)).toBe(true);
    expect(re.test(`idx_ggs_${SCOPE_HASH}_${OWNER_HASH}; DROP TABLE x`)).toBe(false);
    expect(re.test('observation_pkey')).toBe(false);
  });
});

describe('field name check', () => {
  it('refuses only an empty or oversized name, because names are bound values', () => {
    expect(DataLayerSearchIndexService.unsafeFieldReason('')).toMatch(/empty/);
    expect(DataLayerSearchIndexService.unsafeFieldReason('x'.repeat(201))).toMatch(/200/);
    for (const ok of ['OWNER', "O'Brien", 'Owner Name', 'a\\b', 'tab\tname', '名前']) {
      expect(DataLayerSearchIndexService.unsafeFieldReason(ok)).toBeNull();
    }
  });
});

describe('reconcileItem', () => {
  it('fills each searchable field in order: register, wait for writers, fill, ready', async () => {
    const prisma = makePrisma({});
    const svc = new DataLayerSearchIndexService(prisma);
    const res = await svc.reconcileItem(ITEM_ID, [
      layer([
        { name: 'OWNER', searchable: true },
        { name: 'NOTES' },
      ]),
    ]);
    expect(res.created).toEqual([`${SCOPE}:OWNER`]);
    expect(prisma.log).toEqual([
      `register ${SCOPE} OWNER`,
      'wait-start',
      'wait-done',
      `fill ${SCOPE} OWNER`,
      `ready ${SCOPE} OWNER`,
    ]);
  });

  it('never sends a field name as SQL text', async () => {
    const prisma = makePrisma({});
    const svc = new DataLayerSearchIndexService(prisma);
    const nasty = `x'); DROP TABLE observation; --`;
    await svc.reconcileItem(ITEM_ID, [layer([{ name: nasty, searchable: true }])]);
    for (const call of prisma.$executeRaw.mock.calls) {
      expect(call[0].join('$')).not.toContain('DROP TABLE');
    }
    expect(prisma.log).toContain(`register ${SCOPE} ${nasty}`);
  });

  it('keeps a finished field and does not refill it', async () => {
    const prisma = makePrisma({ registry: { [SCOPE]: { OWNER: true } } });
    const svc = new DataLayerSearchIndexService(prisma);
    const res = await svc.reconcileItem(ITEM_ID, [layer([{ name: 'OWNER', searchable: true }])]);
    expect(res.kept).toEqual([`${SCOPE}:OWNER`]);
    expect(res.created).toEqual([]);
    expect(prisma.log).toEqual([]);
  });

  it('finishes a field whose first fill was interrupted', async () => {
    const prisma = makePrisma({ registry: { [SCOPE]: { OWNER: false } } });
    const svc = new DataLayerSearchIndexService(prisma);
    const res = await svc.reconcileItem(ITEM_ID, [layer([{ name: 'OWNER', searchable: true }])]);
    expect(res.created).toEqual([`${SCOPE}:OWNER`]);
    expect(prisma.log).toContain(`ready ${SCOPE} OWNER`);
  });

  it('unregisters before it clears values, so the trigger stops first', async () => {
    const prisma = makePrisma({ registry: { [SCOPE]: { OWNER: true, APN: true } } });
    const svc = new DataLayerSearchIndexService(prisma);
    const res = await svc.reconcileItem(ITEM_ID, [layer([{ name: 'OWNER', searchable: true }, { name: 'APN' }])]);
    expect(res.dropped).toEqual([`${SCOPE}:APN`]);
    expect(prisma.log).toEqual([`unregister ${SCOPE} APN`, `clear ${SCOPE} APN`]);
  });

  it('clears everything when no field is searchable any more', async () => {
    const prisma = makePrisma({ registry: { [SCOPE]: { OWNER: true, APN: true } } });
    const svc = new DataLayerSearchIndexService(prisma);
    const res = await svc.reconcileItem(ITEM_ID, [layer([{ name: 'OWNER' }])]);
    expect(res.dropped.sort()).toEqual([`${SCOPE}:APN`, `${SCOPE}:OWNER`]);
  });

  it('skips empty or oversized names and says why', async () => {
    const prisma = makePrisma({});
    const svc = new DataLayerSearchIndexService(prisma);
    const res = await svc.reconcileItem(ITEM_ID, [
      layer([
        { name: 'OWNER', searchable: true },
        { name: 'x'.repeat(201), searchable: true },
      ]),
    ]);
    expect(res.created).toEqual([`${SCOPE}:OWNER`]);
    expect(res.skippedFields).toHaveLength(1);
    expect(res.skippedFields[0]!.reason).toMatch(/200/);
  });
});

describe('fill failures', () => {
  it('reports a failed fill, builds the other fields, and keeps the registry row', async () => {
    const prisma = makePrisma({ failFill: 'APN' });
    const svc = new DataLayerSearchIndexService(prisma);
    const res = await svc.reconcileItem(ITEM_ID, [
      layer([
        { name: 'OWNER', searchable: true },
        { name: 'APN', searchable: true },
        { name: 'CITY', searchable: true },
      ]),
    ]);
    expect(res.created).toEqual([`${SCOPE}:OWNER`, `${SCOPE}:CITY`]);
    expect(res.skippedFields).toHaveLength(1);
    expect(res.skippedFields[0]).toMatchObject({ scope: SCOPE, field: 'APN' });
    expect(res.skippedFields[0]!.reason).toMatch(/search fill failed.*statement timeout/);
    // Registered, never marked ready: the trigger keeps it current and the
    // next pass refills it.
    expect(prisma.log).toContain(`register ${SCOPE} APN`);
    expect(prisma.log).not.toContain(`ready ${SCOPE} APN`);
  });

  it('runs each fill with its own statement timeout', async () => {
    const prisma = makePrisma({});
    const svc = new DataLayerSearchIndexService(prisma);
    await svc.reconcileItem(ITEM_ID, [
      layer([
        { name: 'OWNER', searchable: true },
        { name: 'APN', searchable: true },
      ]),
    ]);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(prisma.$executeRawUnsafe).toHaveBeenCalledTimes(2);
    expect(String(prisma.$executeRawUnsafe.mock.calls[0]![0])).toMatch(
      /^SET LOCAL statement_timeout = \d+$/,
    );
  });
});

describe('legacy indexes', () => {
  const legacy = `idx_ggs_${SCOPE_HASH}_${OWNER_HASH}`;

  it('drops the old partial indexes once every field of the layer is ready', async () => {
    const prisma = makePrisma({ registry: { [SCOPE]: { OWNER: true } }, legacy: [legacy] });
    const svc = new DataLayerSearchIndexService(prisma);
    const res = await svc.reconcileItem(ITEM_ID, [layer([{ name: 'OWNER', searchable: true }])]);
    expect(res.dropped).toEqual([legacy]);
    expect(prisma.log).toEqual([`drop ${legacy}`]);
  });

  it('keeps them while a fill failed, so search keeps its old speed', async () => {
    const prisma = makePrisma({ failFill: 'OWNER', legacy: [legacy] });
    const svc = new DataLayerSearchIndexService(prisma);
    const res = await svc.reconcileItem(ITEM_ID, [layer([{ name: 'OWNER', searchable: true }])]);
    expect(res.dropped).toEqual([]);
    expect(prisma.log.some((l) => l.startsWith('drop '))).toBe(false);
  });

  it('refuses to drop a name that fails the self-minted pattern', async () => {
    const prisma = makePrisma({
      registry: { [SCOPE]: { OWNER: true } },
      legacy: [`idx_ggs_${SCOPE_HASH}_not-hex`],
    });
    const svc = new DataLayerSearchIndexService(prisma);
    const res = await svc.reconcileItem(ITEM_ID, [layer([{ name: 'OWNER', searchable: true }])]);
    expect(res.dropped).toEqual([]);
    expect(prisma.log).toEqual([]);
  });
});

describe('buildForOrg orphan sweep', () => {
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

  it('drops search data and legacy indexes of layers that no longer exist, keeps the rest', async () => {
    const orphanIdx = 'idx_ggs_0123456789abcdef_fedcba9876543210';
    const orphanScope = 'data_layer:22222222-2222-7222-8222-222222222222:gone';
    const prisma = makePrisma({
      registry: { [SCOPE]: { OWNER: true }, [orphanScope]: { OWNER: true } },
      legacy: [orphanIdx],
      items: [item],
    });
    const svc = new DataLayerSearchIndexService(prisma);
    const res = await svc.buildForOrg('org-1');
    expect(res.kept).toEqual([`${SCOPE}:OWNER`]);
    expect(res.orphansDropped).toEqual([orphanIdx]);
    expect(prisma.log).toEqual([
      `unregister ${orphanScope}`,
      `clear ${orphanScope}`,
      `drop ${orphanIdx}`,
    ]);
    expect(res.scannedItems).toBe(1);
    expect(res.indexedLayers).toBe(1);
  });

  it('runs the install-wide sweep as system work, though the build itself runs as the org', async () => {
    const orphanIdx = 'idx_ggs_0123456789abcdef_fedcba9876543210';
    const prisma = makePrisma({ legacy: [orphanIdx], items: [] });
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
    const prisma = makePrisma({ legacy: [a, b], items: [] });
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
  it('fills at most the per-layer cap and reports the rest as skipped', async () => {
    const prisma = makePrisma({});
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
    const prisma = makePrisma({ items });
    const svc = new DataLayerSearchIndexService(prisma);
    const res = await svc.buildForOrg('org-1');
    expect(res.created).toHaveLength(MAX_INDEXED_FIELDS_PER_ORG);
    const orgSkips = res.skippedFields.filter((f) =>
      /per organization/.test(f.reason),
    );
    expect(orgSkips).toHaveLength(itemCount * perItem - MAX_INDEXED_FIELDS_PER_ORG);
  });
});
