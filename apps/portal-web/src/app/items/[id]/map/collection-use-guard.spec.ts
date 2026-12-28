// SPDX-License-Identifier: AGPL-3.0-or-later

import type { MapLayer } from '@gratis-gis/shared-types';
import { dataLayerRef, otherEntryOf, takesEditingAway } from './collection-use-guard';

function entry(id: string, itemId: string, key: string, editable: boolean | undefined): MapLayer {
  return {
    id,
    source: { kind: 'data-layer', itemId, layerKey: key },
    interactions: editable === undefined ? {} : { editingEnabled: editable },
  } as unknown as MapLayer;
}

describe('takesEditingAway', () => {
  it('asks when a ticked layer is unticked or removed', () => {
    const layers = [entry('a', 'L1', 'k', true), entry('b', 'L2', 'k', false)];
    expect(takesEditingAway(layers, new Set(['a']))).toBe(true);
  });

  it('does not ask for a layer that is view only already, or has no tick stored', () => {
    const layers = [entry('a', 'L1', 'k', false), entry('b', 'L2', 'k', undefined)];
    expect(takesEditingAway(layers, new Set(['a', 'b']))).toBe(false);
  });

  it('does not ask when the same layer stays ticked on the map as another entry', () => {
    const layers = [entry('a', 'L1', 'k', true), entry('b', 'L1', 'k', true)];
    expect(takesEditingAway(layers, new Set(['a']))).toBe(false);
    expect(takesEditingAway(layers, new Set(['a', 'b']))).toBe(true);
  });

  it('treats another layer key of the same item as a different layer', () => {
    const layers = [entry('a', 'L1', 'x', true), entry('b', 'L1', 'y', true)];
    expect(takesEditingAway(layers, new Set(['a']))).toBe(true);
  });

  it('ignores entries that are not data layers', () => {
    const group = { id: 'g', source: { kind: 'group' }, interactions: { editingEnabled: true } } as unknown as MapLayer;
    expect(dataLayerRef(group)).toBeNull();
    expect(takesEditingAway([group], new Set(['g']))).toBe(false);
  });
});

describe('otherEntryOf', () => {
  it('finds the second entry of a layer drawn twice', () => {
    const layers = [entry('a', 'L1', 'k', true), entry('b', 'L1', 'k', false)];
    expect(otherEntryOf(layers, layers[0]!)?.id).toBe('b');
    expect(otherEntryOf([layers[0]!], layers[0]!)).toBeNull();
  });
});
