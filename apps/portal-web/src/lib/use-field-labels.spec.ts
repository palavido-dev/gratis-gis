// SPDX-License-Identifier: AGPL-3.0-or-later
import { fieldDisplayName, fieldLabelMap } from './use-field-labels';

describe('fieldLabelMap', () => {
  it('keeps real labels and drops blank, missing and same-as-name ones', () => {
    expect(
      fieldLabelMap([
        { name: 'situs', label: ' Site address ' },
        { name: 'owner', label: 'owner' },
        { name: 'zoning', label: '' },
        { name: 'x' },
        { label: 'no name' },
      ]),
    ).toEqual({ situs: 'Site address' });
    expect(fieldLabelMap(undefined)).toEqual({});
  });
});

describe('fieldDisplayName', () => {
  const fields = ['a', 'b', 'c', 'd'];
  const labels = { a: 'Owner', b: 'Owner', c: 'Acres' };
  it('adds the field name only when two fields share a label', () => {
    expect(fieldDisplayName('a', labels, fields)).toBe('Owner (a)');
    expect(fieldDisplayName('b', labels, fields)).toBe('Owner (b)');
    expect(fieldDisplayName('c', labels, fields)).toBe('Acres');
    expect(fieldDisplayName('d', labels, fields)).toBe('d');
  });
});
