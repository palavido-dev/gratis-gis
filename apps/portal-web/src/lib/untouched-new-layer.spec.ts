// SPDX-License-Identifier: AGPL-3.0-or-later
import type { DataLayerSublayer } from '@gratis-gis/shared-types';
import { isUntouchedNewLayer } from './untouched-new-layer';

function layer(over: Partial<DataLayerSublayer> = {}): DataLayerSublayer {
  return {
    id: 'lyr_1',
    label: 'New point layer',
    name: 'new_point_layer',
    geometryType: 'point',
    fields: [],
    editingEnabled: true,
    attachmentsEnabled: false,
    ...over,
  } as DataLayerSublayer;
}

const check = (l: DataLayerSublayer, all: DataLayerSublayer[] = [l]) =>
  isUntouchedNewLayer(l, 'New point layer', 'new_point_layer', all);

describe('isUntouchedNewLayer', () => {
  it('accepts a layer exactly as Add layer makes it', () => {
    expect(check(layer())).toBe(true);
  });

  it.each([
    ['renamed label', { label: 'Hydrants' }],
    ['edited name', { name: 'hydrants' }],
    [
      'a field',
      { fields: [{ name: 'a', type: 'string', label: 'A', nullable: true }] },
    ],
    ['editing off', { editingEnabled: false }],
    ['attachments on', { attachmentsEnabled: true }],
    ['own-rows-only editing', { editingPolicy: 'own-rows-only' }],
    ['assistant review', { assistantEdit: 'review' }],
    ['a rule', { rules: [{ id: 'r' }] }],
    ['child layers', { childLayerIds: ['tbl_1'] }],
    ['tile settings', { tiles: {} }],
    ['a parent link', { parentLayerId: 'lyr_0' }],
  ] as const)('rejects %s', (_n, over) => {
    expect(check(layer(over as unknown as Partial<DataLayerSublayer>))).toBe(false);
  });

  it('rejects a layer a table points at', () => {
    const l = layer();
    const table = layer({ id: 'tbl_1', geometryType: null, parentLayerId: 'lyr_1' });
    expect(check(l, [l, table])).toBe(false);
  });
});
