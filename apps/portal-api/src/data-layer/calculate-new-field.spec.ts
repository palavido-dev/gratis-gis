// SPDX-License-Identifier: AGPL-3.0-or-later
import { newCalculatedField, withFieldAdded, withFieldRemoved } from './calculate-new-field.js';

describe('calculate into a new field', () => {
  const data = {
    version: 3,
    layers: [
      { id: 'a', fields: [{ name: 'x', type: 'number', label: 'X', nullable: true }] },
      { id: 'b', fields: [] },
    ],
  };
  it('builds a nullable field named and typed from the output', () => {
    expect(newCalculatedField('density', 'number', ' Density ')).toEqual({
      name: 'density',
      type: 'number',
      label: 'Density',
      nullable: true,
    });
    expect(newCalculatedField('flag', 'boolean').label).toBe('flag');
  });
  it('adds the field to the one layer only', () => {
    const out = withFieldAdded(data, 'a', newCalculatedField('d', 'number')) as typeof data;
    expect(out.layers[0]!.fields.map((f) => f.name)).toEqual(['x', 'd']);
    expect(out.layers[1]!.fields).toEqual([]);
    expect(data.layers[0]!.fields).toHaveLength(1);
  });
  it('removes it again', () => {
    const added = withFieldAdded(data, 'a', newCalculatedField('d', 'number'));
    const out = withFieldRemoved(added, 'a', 'd') as typeof data;
    expect(out.layers[0]!.fields.map((f) => f.name)).toEqual(['x']);
  });
});
