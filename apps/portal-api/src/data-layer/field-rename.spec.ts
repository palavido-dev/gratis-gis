// SPDX-License-Identifier: AGPL-3.0-or-later
import { moveFieldValue, renameProblem, withFieldRenamed } from './field-rename.js';

describe('field rename', () => {
  const fields = [{ name: 'old_name' }, { name: 'other' }];
  it('accepts a free, well-formed name', () => {
    expect(renameProblem(fields, 'old_name', 'new_name')).toBeNull();
  });
  it('refuses bad names, a missing field and a taken name', () => {
    expect(renameProblem(fields, 'old_name', '9x')).not.toBeNull();
    expect(renameProblem(fields, 'old_name', '_hidden')).not.toBeNull();
    expect(renameProblem(fields, 'nope', 'x')).toMatch(/no field/);
    expect(renameProblem(fields, 'old_name', 'OTHER')).toMatch(/already/);
    expect(renameProblem(fields, 'old_name', 'old_name')).not.toBeNull();
  });
  it('renames in the one layer and keeps the field metadata', () => {
    const data = {
      layers: [
        { id: 'a', fields: [{ name: 'old_name', type: 'string', label: 'Old', nullable: false, domain: { type: 'coded-value', values: [] } }] },
        { id: 'b', fields: [{ name: 'old_name', type: 'string', label: 'Old', nullable: true }] },
      ],
    };
    const out = withFieldRenamed(data, 'a', 'old_name', 'new_name') as typeof data;
    expect(out.layers[0]!.fields[0]).toMatchObject({ name: 'new_name', label: 'Old', nullable: false });
    expect(out.layers[0]!.fields[0]).toHaveProperty('domain');
    expect(out.layers[1]!.fields[0]!.name).toBe('old_name');
  });
  it('moves a related table sort and summary field along with the rename', () => {
    const data = { layers: [{ id: 'a', relatedSortField: 'old_name', relatedSummaryField: 'other', fields: [{ name: 'old_name' }] }] };
    const out = withFieldRenamed(data, 'a', 'old_name', 'new_name') as { layers: Array<Record<string, unknown>> };
    expect(out.layers[0]!.relatedSortField).toBe('new_name');
    expect(out.layers[0]!.relatedSummaryField).toBe('other');
  });
  it('moves the value, but never overwrites a newer value under the new name', () => {
    expect(moveFieldValue({ a: 1, k: 'x' }, 'a', 'b')).toEqual({ b: 1, k: 'x' });
    // first run: the current value under the old name wins over a stray
    expect(moveFieldValue({ a: 1, b: 2 }, 'a', 'b')).toEqual({ b: 1 });
    // resume: a value already under the new name is newer and is kept
    expect(moveFieldValue({ a: 1, b: 2 }, 'a', 'b', true)).toEqual({ b: 2 });
    expect(moveFieldValue({ a: 1 }, 'a', 'b', true)).toEqual({ b: 1 });
  });
  it('follows the layer\'s own tile field list', () => {
    const data = { layers: [{ id: 'L', fields: [{ name: 'old_name' }], tiles: { fields: ['old_name', 'other'], minZoom: 3 } }] };
    const out = withFieldRenamed(data, 'L', 'old_name', 'new_name') as { layers: Array<{ tiles: { fields: string[]; minZoom: number } }> };
    expect(out.layers[0]!.tiles).toEqual({ fields: ['new_name', 'other'], minZoom: 3 });
  });
});
