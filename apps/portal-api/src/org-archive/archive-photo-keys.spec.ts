// SPDX-License-Identifier: AGPL-3.0-or-later
import { collectPhotoKeys } from './archive-builder.js';
import type { LayerBatchFeature } from './layer-parquet.js';

const ORG = '11111111-1111-1111-1111-111111111111';
const KEY = `feature-attachment/o/${ORG}/22222222-2222-2222-2222-222222222222`;

async function* batches(): AsyncGenerator<LayerBatchFeature[]> {
  yield [
    {
      id: 'f1',
      geometry: null,
      properties: {
        photos: [{ name: 'p.jpg', mimeType: 'image/jpeg', sizeBytes: 9, key: KEY, url: `/api/portal/storage/${KEY}` }],
      },
    },
    { id: 'f2', geometry: null, properties: null },
  ];
}

describe('collectPhotoKeys', () => {
  it('notes photo keys in feature attributes and passes batches through', async () => {
    const keys = new Set<string>();
    const out: LayerBatchFeature[][] = [];
    for await (const b of collectPhotoKeys(batches(), keys)) out.push(b);
    expect([...keys]).toEqual([KEY]);
    expect(out).toHaveLength(1);
    expect(out[0]).toHaveLength(2);
  });
});
