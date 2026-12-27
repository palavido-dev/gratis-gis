// SPDX-License-Identifier: AGPL-3.0-or-later
import { ItemsController } from './items.controller.js';

const OWNER = '10000000-0000-4000-8000-000000000001';
const READER = '10000000-0000-4000-8000-000000000002';
const DC = '40000000-0000-4000-8000-000000000001';
const MAP = '50000000-0000-4000-8000-0000000000aa';
const OPEN = '60000000-0000-4000-8000-00000000000a';
const SHUT = '60000000-0000-4000-8000-00000000000b';

const entry = (itemId: string, setBy: string) => ({
  source: { kind: 'data-layer', itemId, layerKey: 'sites' },
  interactions: { editingEnabled: true },
  editableSetBy: setBy,
});

const collection = {
  id: DC,
  type: 'data_collection',
  ownerId: OWNER,
  orgId: 'o',
  access: 'private',
  shares: [{ principalType: 'user', principalId: READER, permission: 'view' }],
  data: {
    mapId: MAP,
    layerMarks: 'map',
    collectorAccess: { actions: 'add-edit' },
    collectorMapLayers: [`${OPEN}|sites`, `${SHUT}|sites`],
  },
};

function build(canManage: boolean) {
  const layer = (id: string) => ({
    id,
    type: 'data_layer',
    orgId: 'o',
    shares: [],
    title: id === OPEN ? 'Hydrants' : 'Secret layer',
    data: { version: 3, layers: [{ id: 'sites', geometryType: 'point' }] },
  });
  const items = {
    getForReader: jest.fn(async () => collection),
    get: jest.fn(async (u: { id: string }, id: string) => {
      if (id === SHUT && u.id === READER) throw new Error('not found');
      return layer(id);
    }),
    assertCanEditData: jest.fn(async () => undefined),
  };
  const sharing = {
    canRead: () => true,
    canConfigure: (_u: unknown, i: { id: string }) => (i.id === DC ? canManage : canManage),
    featureScopeFor: async () => ({ rowScope: 'all', geoLimit: null }),
  };
  const prisma = {
    $executeRaw: jest.fn(async () => 1),
    user: { findFirst: jest.fn(async () => ({ id: 'x', fullName: 'X' })) },
    itemShare: { findMany: jest.fn(async () => []) },
    item: {
      findFirst: jest.fn(async () => ({
        data: { layers: [entry(OPEN, OWNER), entry(SHUT, OWNER)] },
      })),
      findMany: jest.fn(async () => [
        { id: OPEN, title: 'Hydrants', data: layer(OPEN).data },
        { id: SHUT, title: 'Secret layer', data: layer(SHUT).data },
      ]),
    },
  };
  const authSync = {
    principalForUserId: async (id: string) => ({ id, orgId: 'o', orgRole: 'member' }),
  };
  const controller = new ItemsController(
    items as never,
    {} as never,
    {} as never,
    {} as never,
    sharing as never,
    prisma as never,
    undefined,
    authSync as never,
  );
  return { controller, items };
}

describe('GET /items/:id for a data collection: the per-layer summary', () => {
  it('goes to the owner, naming the layers they can open and only counting the rest', async () => {
    const { controller } = build(true);
    const out = (await controller.get(
      { id: OWNER, orgId: 'o', orgRole: 'member' } as never,
      DC,
      'layerSummary',
    )) as {
      collectorLayerSummary?: { rows: Array<{ title: string; state: string }>; hidden: number };
    };
    expect(out.collectorLayerSummary?.rows.map((r) => [r.title, r.state])).toEqual([
      ['Hydrants (sites)', 'crews'],
      ['Secret layer (sites)', 'crews'],
    ]);
    expect(out.collectorLayerSummary?.hidden).toBe(0);
  });

  it('is read as the person viewing: a manager who cannot open a layer sees it only as a count', async () => {
    const { controller } = build(true);
    const out = (await controller.get(
      { id: READER, orgId: 'o', orgRole: 'member' } as never,
      DC,
      'layerSummary',
    )) as {
      collectorLayerSummary?: { rows: Array<{ title: string }>; hidden: number };
    };
    expect(out.collectorLayerSummary?.rows.map((r) => r.title)).toEqual(['Hydrants (sites)']);
    expect(out.collectorLayerSummary?.hidden).toBe(1);
    expect(JSON.stringify(out.collectorLayerSummary)).not.toContain('Secret');
  });

  it('is worked out only when the page asks for it', async () => {
    const { controller } = build(true);
    const out = (await controller.get(
      { id: OWNER, orgId: 'o', orgRole: 'member' } as never,
      DC,
    )) as Record<string, unknown>;
    expect(out.collectorLayerSummary).toBeUndefined();
  });

  it('is not sent to someone who only reads the collection', async () => {
    const { controller } = build(false);
    const out = (await controller.get(
      { id: READER, orgId: 'o', orgRole: 'member' } as never,
      DC,
      'layerSummary',
    )) as Record<string, unknown>;
    expect(out.collectorLayerSummary).toBeUndefined();
  });
});
