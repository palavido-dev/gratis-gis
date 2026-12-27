// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  CollectionLayerSwitchReportService,
  mapSwitchByRef,
  summarizeLayerSwitchReport,
} from './collection-layer-switch-report.service.js';

const layer = (itemId: string, editingEnabled?: boolean, layerKey?: string) => ({
  source: { kind: 'data-layer', itemId, ...(layerKey ? { layerKey } : {}) },
  interactions: editingEnabled === undefined ? {} : { editingEnabled },
});

describe('mapSwitchByRef', () => {
  it('reads true, false and a missing key', () => {
    const m = mapSwitchByRef({ layers: [layer('a', true), layer('b', false), layer('c')] });
    expect([...m.entries()]).toEqual([['a|', 'true'], ['b|', 'false'], ['c|', 'missing']]);
  });

  it('lets one ticked entry of a layer win, and ignores other layer kinds', () => {
    const m = mapSwitchByRef({
      layers: [layer('a', false), layer('a', true), layer('b'), layer('b', false), { source: { kind: 'geojson-url' } }],
    });
    expect(m.get('a|')).toBe('true');
    expect(m.get('b|')).toBe('false');
    expect(m.size).toBe(2);
  });
});

describe('layer switch report', () => {
  const collections = [
    { id: 'c1', title: 'Lends', ownerId: 'u1', data: { mapId: 'm1', collectorAccess: { actions: 'add-edit' }, collectorMapLayers: ['a|'] } },
    { id: 'c2', title: 'Own rights', ownerId: 'u1', data: { mapId: 'm1' } },
    { id: 'c3', title: 'Form first', ownerId: 'u1', data: { targets: [] } },
    { id: 'c4', title: 'Map gone', ownerId: 'u2', data: { mapId: 'gone' } },
  ];
  const maps: Record<string, unknown> = {
    m1: { data: { layers: [layer('a', false), layer('b', true)] }, deletedAt: null },
  };
  const prisma = {
    item: {
      findMany: jest.fn(async () => collections),
      findFirst: jest.fn(async (args: { where: { id: string } }) => maps[args.where.id] ?? null),
    },
  };
  const service = new CollectionLayerSwitchReportService(prisma as never);

  it('reports how crews can edit each layer today, with the map switch', async () => {
    const rows = await service.report('o');
    expect(rows.map((r) => r.collectionId)).toEqual(['c1', 'c2', 'c4']);
    expect(rows[0]).toMatchObject({
      lends: true,
      layers: [
        { ref: 'a|', mapSwitch: 'false', editableToday: 'lent' },
        { ref: 'b|', mapSwitch: 'true', editableToday: 'no' },
      ],
    });
    expect(rows[1]!.lends).toBe(false);
    expect(rows[1]!.layers.map((l) => l.editableToday)).toEqual(['own-rights', 'own-rights']);
    expect(rows[2]).toMatchObject({ mapReadable: false, layers: [] });
  });

  it('counts layers crews edit today that the map does not mark editable', async () => {
    const sum = summarizeLayerSwitchReport(await service.report('o'));
    expect(sum).toEqual({ collections: 3, lending: 1, editableLayers: 3, editableLayersSwitchOff: 2, collectionsWithSwitchOff: 2 });
  });
});
