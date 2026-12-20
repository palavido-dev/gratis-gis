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

  it('drops the rules author record an archive carries on a data layer', () => {
    const { data } = cleanImportedItemData(
      { type: 'data_layer', data: { version: 3, layers: [], rulesSetBy: 'user-from-elsewhere' } },
      new Set(),
    );
    expect(data).not.toHaveProperty('rulesSetBy');
  });
});
