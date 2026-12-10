// SPDX-License-Identifier: AGPL-3.0-or-later
import { openDataDistributions } from './open-data-distributions.js';
import { recordsWhere } from './ogc/records-core.js';

const data = {
  version: 3,
  layers: [
    { id: 'a', name: 'Parcels', geometryType: 'polygon', fields: [] },
    { id: 'visits', name: 'Visits', geometryType: null, fields: [] },
  ],
};

describe('openDataDistributions', () => {
  it('lists every format and the OGC collection for each layer', () => {
    const out = openDataDistributions({ id: 'i', data, publicGeoBoundaryId: null }, 'https://x.test');
    expect(out).toHaveLength(10);
    expect(out.find((d) => d.format === 'shapefile')?.downloadURL).toBe(
      'https://x.test/api/public/open/items/i/layers/a/download?format=shapefile',
    );
    expect(out.some((d) => d.accessURL === 'https://x.test/api/public/ogc/collections/i__a')).toBe(true);
  });

  it('leaves out the downloads of a table when the item has a geographic limit', () => {
    const out = openDataDistributions({ id: 'i', data, publicGeoBoundaryId: 'b' }, 'https://x.test');
    expect(out.filter((d) => String(d.downloadURL).includes('/layers/visits/'))).toHaveLength(0);
  });

  it('uses the bare item id for a single-layer item', () => {
    const out = openDataDistributions(
      { id: 'i', data: { version: 3, layers: [data.layers[0]] }, publicGeoBoundaryId: null },
      'https://x.test',
    );
    expect(out.some((d) => d.accessURL === 'https://x.test/api/public/ogc/collections/i')).toBe(true);
  });
});

describe('recordsWhere', () => {
  it('only lists open data', () => {
    expect(recordsWhere({})).toMatchObject({ access: 'public', deletedAt: null, openData: true });
  });
});
