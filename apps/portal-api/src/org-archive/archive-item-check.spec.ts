// SPDX-License-Identifier: AGPL-3.0-or-later
import { cleanImportedItemData } from './archive-item-check.js';

describe('cleanImportedItemData', () => {
  it('drops the setter record an archive carries on a data collection', () => {
    const { data } = cleanImportedItemData(
      {
        type: 'data_collection',
        data: { collectorAccess: { actions: 'add', rows: 'own' }, collectorAccessSetBy: 'user-from-elsewhere' },
      },
      new Set(),
    );
    expect(data).toEqual({ collectorAccess: { actions: 'add', rows: 'own' } });
  });

  it('drops the marker of a collection that follows the map, so an imported one keeps its old rule', () => {
    const { data } = cleanImportedItemData({ type: 'data_collection', data: { mapId: 'm', layerMarks: 'map' } }, new Set());
    expect(data).toEqual({ mapId: 'm' });
  });

  it('drops who ticked a map layer, which names a user of the source install', () => {
    const { data } = cleanImportedItemData(
      {
        type: 'map',
        data: { layers: [{ id: 'a', source: { kind: 'data-layer', itemId: 'x' }, interactions: { editingEnabled: true }, editableSetBy: 'user-from-elsewhere' }] },
      },
      new Set(),
    );
    const layer = (data as { layers: Array<Record<string, unknown>> }).layers[0]!;
    expect(layer).not.toHaveProperty('editableSetBy');
    expect(layer.interactions).toEqual({ editingEnabled: true });
  });

  it('drops the copy point an archive carries on a layer, and the older source fields for it', () => {
    const { data } = cleanImportedItemData(
      {
        type: 'data_layer',
        data: {
          version: 3,
          layers: [
            {
              id: 'a',
              syncVersion: 9,
              attachmentEdits: 2,
              moveState: { state: 'verified', history: [] },
              copyPoint: { syncVersion: 9, copiedAt: '2026-12-01T00:00:00Z', attachmentEdits: 2, copyJobId: 'j' },
              source: { format: 'fgdb', copySyncVersion: 9, copiedAt: '2026-12-01T00:00:00Z', fileName: 'x.zip' },
            },
          ],
        },
      },
      new Set(),
    );
    const layer = (data as { layers: Array<Record<string, unknown>> }).layers[0]!;
    expect(layer).not.toHaveProperty('copyPoint');
    expect(layer).not.toHaveProperty('moveState');
    expect(layer.source).toEqual({ format: 'fgdb', fileName: 'x.zip' });
    expect(layer.syncVersion).toBe(9);
  });

  it('drops the rules author record an archive carries on a data layer', () => {
    const { data } = cleanImportedItemData(
      { type: 'data_layer', data: { version: 3, layers: [], rulesSetBy: 'user-from-elsewhere' } },
      new Set(),
    );
    expect(data).not.toHaveProperty('rulesSetBy');
  });

  it('drops the recorded rule tables an archive carries, since they name items of another install (#1659)', () => {
    const { data } = cleanImportedItemData(
      {
        type: 'data_layer',
        data: { version: 3, layers: [], ruleSources: { L1: { species: { itemId: 'other-install', kind: 'pick_list' } } } },
      },
      new Set(),
    );
    expect(data).not.toHaveProperty('ruleSources');
  });
});
