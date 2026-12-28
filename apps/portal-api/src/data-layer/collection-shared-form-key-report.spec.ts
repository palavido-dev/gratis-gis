// SPDX-License-Identifier: AGPL-3.0-or-later
import { sharedFormKeys } from './collection-shared-form-key-report.service.js';

const A = '50000000-0000-4000-8000-00000000000a';
const B = '50000000-0000-4000-8000-00000000000b';
const F = '70000000-0000-4000-8000-000000000001';
const map = (...ids: string[]) => ({
  layers: ids.map((itemId) => ({ source: { kind: 'data-layer', itemId, layerKey: 'sites' } })),
});

describe('sharedFormKeys', () => {
  it('finds two layers with one key and a form saved under it', () => {
    const rows = sharedFormKeys(
      { mapId: 'm', formBindings: { sites: { formItemId: F } } },
      map(A, B),
    );
    expect(rows).toEqual([
      { layerKey: 'sites', formItemId: F, layers: [`${A}|sites`, `${B}|sites`], withOwnEntry: [] },
    ]);
  });
  it('says which layers already have their own entry', () => {
    const rows = sharedFormKeys(
      {
        mapId: 'm',
        formBindings: { sites: { formItemId: F } },
        layerForms: { [`${A}|sites`]: { formItemId: null } },
      },
      map(A, B),
    );
    expect(rows[0]!.withOwnEntry).toEqual([`${A}|sites`]);
  });
  it('ignores a key with one layer, or with no form saved under it', () => {
    expect(
      sharedFormKeys({ mapId: 'm', formBindings: { sites: { formItemId: F } } }, map(A)),
    ).toEqual([]);
    expect(sharedFormKeys({ mapId: 'm' }, map(A, B))).toEqual([]);
  });
  it('reads the targets of a collection with no map', () => {
    const d = {
      targets: [
        { dataLayerId: A, layerKey: 'sites' },
        { dataLayerId: B, layerKey: 'sites' },
      ],
      formBindings: { sites: { formItemId: F } },
    };
    expect(sharedFormKeys(d, null)).toHaveLength(1);
  });
});
