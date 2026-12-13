// SPDX-License-Identifier: AGPL-3.0-or-later
import { stripUserIdBatches, stripUserIds } from './anonymous-feature-strip.js';

const feature = () => ({
  id: 'f1',
  properties: {
    name: 'Pothole',
    _global_id: 'f1',
    _created_by: 'user-a',
    _created_at: '2026-12-01T00:00:00Z',
    _edited_by: 'user-b',
    _edited_at: '2026-12-02T00:00:00Z',
  },
});

describe('stripUserIds', () => {
  it('drops creator and editor ids and keeps everything else', () => {
    const out = stripUserIds(feature());
    expect(out.properties).toEqual({
      name: 'Pothole',
      _global_id: 'f1',
      _created_at: '2026-12-01T00:00:00Z',
      _edited_at: '2026-12-02T00:00:00Z',
    });
  });

  it('handles collections, pages, search results and arrays, without mutating the input', () => {
    const fc = { type: 'FeatureCollection', features: [feature(), feature()] };
    const out = stripUserIds(fc);
    expect(out.features.every((f) => !('_created_by' in f.properties) && !('_edited_by' in f.properties))).toBe(true);
    expect('_created_by' in fc.features[0]!.properties).toBe(true);
    const search = stripUserIds({ results: [feature()], truncated: false });
    expect('_edited_by' in search.results[0]!.properties).toBe(false);
    expect('_created_by' in stripUserIds([feature()])[0]!.properties).toBe(false);
  });

  it('passes other values through', () => {
    expect(stripUserIds(null)).toBeNull();
    expect(stripUserIds('x')).toBe('x');
    expect(stripUserIds({ bbox: [1, 2, 3, 4] })).toEqual({ bbox: [1, 2, 3, 4] });
  });

  it('strips streamed batches', async () => {
    async function* batches() {
      yield [feature()];
      yield [feature(), feature()];
    }
    const seen: unknown[][] = [];
    for await (const b of stripUserIdBatches(batches())) seen.push(b);
    expect(seen.flat()).toHaveLength(3);
    for (const f of seen.flat() as Array<ReturnType<typeof feature>>) {
      expect('_created_by' in f.properties).toBe(false);
    }
  });
});
