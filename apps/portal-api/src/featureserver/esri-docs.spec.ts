// SPDX-License-Identifier: AGPL-3.0-or-later
import { layerDoc } from './esri-docs.js';
import type { EsriLayerSchema } from './esri-fields.js';

const schema: EsriLayerSchema = {
  oidField: 'OBJECTID',
  globalIdField: 'GlobalID',
  fields: [],
  byLower: new Map(),
  displayField: '',
};

const base = { index: 2, name: 'Signs', description: '', geometryType: null, schema, extent: null, editable: false };

describe('layerDoc', () => {
  it('names the layer inside the item next to its FeatureServer number', () => {
    const doc = layerDoc({ ...base, layerId: 'signs' });
    expect(doc.id).toBe(2);
    expect(doc.gratisLayerId).toBe('signs');
  });

  it('leaves the key out when the id is not known', () => {
    expect('gratisLayerId' in layerDoc(base)).toBe(false);
  });
});
