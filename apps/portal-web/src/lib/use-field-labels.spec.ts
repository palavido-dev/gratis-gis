// SPDX-License-Identifier: AGPL-3.0-or-later
import { fieldLabelMap } from './use-field-labels';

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
