// SPDX-License-Identifier: AGPL-3.0-or-later
import { rewriteJson, withLayerFormKeysRewritten, type Rewriter } from './object-refs.js';

const OLD_LAYER = '50000000-0000-4000-8000-00000000000a';
const NEW_LAYER = '51111111-0000-4000-8000-00000000000a';
const OLD_FORM = '70000000-0000-4000-8000-000000000001';
const NEW_FORM = '71111111-0000-4000-8000-000000000001';
const OTHER = '50000000-0000-4000-8000-00000000000b';

const rw: Rewriter = {
  objects: new Map(),
  ids: new Map([
    [OLD_LAYER, NEW_LAYER],
    [OLD_FORM, NEW_FORM],
  ]),
};

describe('importing a data collection with per-layer forms', () => {
  it('translates the layer id inside each key and the form id inside each value', () => {
    const data = {
      mapId: 'x',
      layerForms: { [`${OLD_LAYER}|sites`]: { formItemId: OLD_FORM }, [`${OLD_LAYER}|valves`]: { formItemId: null } },
    };
    const out = withLayerFormKeysRewritten(rewriteJson(data, rw), rw) as typeof data;
    expect(out.layerForms).toEqual({
      [`${NEW_LAYER}|sites`]: { formItemId: NEW_FORM },
      [`${NEW_LAYER}|valves`]: { formItemId: null },
    });
  });

  it('keeps the key of a layer that is not in the archive, and other data as it was', () => {
    const data = { mapId: 'x', formBindings: { sites: { formItemId: OLD_FORM } }, layerForms: { [`${OTHER}|sites`]: { formItemId: OLD_FORM } } };
    const out = withLayerFormKeysRewritten(rewriteJson(data, rw), rw) as typeof data;
    expect(Object.keys(out.layerForms)).toEqual([`${OTHER}|sites`]);
    expect(out.formBindings.sites.formItemId).toBe(NEW_FORM);
  });

  it('does nothing for a collection with no layerForms', () => {
    const data = { mapId: 'x' };
    expect(withLayerFormKeysRewritten(data, rw)).toBe(data);
  });
});
