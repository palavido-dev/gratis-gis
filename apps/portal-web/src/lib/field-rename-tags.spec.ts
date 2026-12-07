// SPDX-License-Identifier: AGPL-3.0-or-later
import type { DataLayerDataV3 } from '@gratis-gis/shared-types';

import { pendingRenames, stripRenameTags, tagRenames } from './field-rename-tags';

const f = (name: string) => ({ name, type: 'string' as const, label: name, nullable: true });
const mk = (...names: string[]): DataLayerDataV3 =>
  ({ version: 3, layers: [{ id: 'L', label: 'L', name: 'l', geometryType: 'point', fields: names.map(f) }] }) as unknown as DataLayerDataV3;

describe('rename tags', () => {
  const initial = mk('a', 'b');
  it('tags a field renamed in place, once', () => {
    const t1 = tagRenames(initial, mk('a', 'bx'), initial);
    expect(pendingRenames(t1, initial)).toEqual([{ layerId: 'L', from: 'b', to: 'bx' }]);
    // The builder spreads the field it edits, so the tag travels with it.
    const typed = { ...t1, layers: [{ ...t1.layers[0]!, fields: [t1.layers[0]!.fields[0]!, { ...t1.layers[0]!.fields[1]!, name: 'bxy' }] }] } as DataLayerDataV3;
    const t2 = tagRenames(t1, typed, initial);
    expect(pendingRenames(t2, initial)).toEqual([{ layerId: 'L', from: 'b', to: 'bxy' }]);
  });
  it('does not treat a reorder or a brand new field as a rename', () => {
    expect(pendingRenames(tagRenames(initial, mk('b', 'a'), initial), initial)).toEqual([]);
    expect(pendingRenames(tagRenames(mk('a'), mk('a', 'c'), mk('a')), mk('a'))).toEqual([]);
    const fresh = mk('a', 'b', 'n');
    expect(pendingRenames(tagRenames(fresh, mk('a', 'b', 'nn'), initial), initial)).toEqual([]);
  });
  it('renaming back cancels, and strip removes the bookkeeping', () => {
    const t = tagRenames(initial, mk('a', 'bx'), initial);
    const back = { ...t, layers: [{ ...t.layers[0]!, fields: [t.layers[0]!.fields[0]!, { ...t.layers[0]!.fields[1]!, name: 'b' }] }] };
    expect(pendingRenames(back as DataLayerDataV3, initial)).toEqual([]);
    expect(JSON.stringify(stripRenameTags(t))).not.toContain('origName');
  });
});
