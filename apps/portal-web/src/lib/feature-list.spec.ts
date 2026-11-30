// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  FEATURE_LIST_SERVER_MAX,
  buildFeatureListParams,
  clampPageSize,
  geometryBbox,
  listFooter,
  nextLimit,
  rowSubtitle,
  rowTitle,
  zoomBox,
} from './feature-list';

describe('feature list query (#851)', () => {
  it('sends the page cross-filter, extent, relate and snapshot the other reads send', () => {
    const p = buildFeatureListParams({
      limit: 50,
      bbox: [-120, 35, -119, 36],
      where: '{"combinator":"all","clauses":[]}',
      via: '{"sourceId":"a"}',
      asOf: '2026-08-01T00:00:00Z',
      sortField: 'name',
      sortDir: 'desc',
    });
    expect(Object.fromEntries(p)).toEqual({
      limit: '50',
      bbox: '-120,35,-119,36',
      where: '{"combinator":"all","clauses":[]}',
      via: '{"sourceId":"a"}',
      at: '2026-08-01T00:00:00Z',
      sort: 'name',
      dir: 'desc',
    });
  });

  it('sends only what is set, and never a limit above the server ceiling', () => {
    expect(Object.fromEntries(buildFeatureListParams({ limit: 50 }))).toEqual({ limit: '50' });
    expect(buildFeatureListParams({ limit: 99999 }).get('limit')).toBe('5000');
  });

  it('keeps the page size in range', () => {
    expect(clampPageSize(undefined)).toBe(50);
    expect(clampPageSize(3)).toBe(10);
    expect(clampPageSize(9999)).toBe(200);
  });
});

describe('feature list paging (#851)', () => {
  it('asks for more only while the server says there is more', () => {
    expect(nextLimit(50, 50, false)).toBeNull();
    expect(nextLimit(50, 50, true)).toBe(100);
    expect(nextLimit(100, 50, true)).toBe(200);
    let l = 50;
    let reads = 1;
    while (nextLimit(l, 50, true) !== null) {
      l = nextLimit(l, 50, true) as number;
      reads++;
    }
    expect(l).toBe(FEATURE_LIST_SERVER_MAX);
    expect(reads).toBeLessThanOrEqual(8);
  });

  it('stops at the server ceiling and says so instead of stopping silently', () => {
    expect(nextLimit(4980, 50, true)).toBe(FEATURE_LIST_SERVER_MAX);
    expect(nextLimit(FEATURE_LIST_SERVER_MAX, 50, true)).toBeNull();
    expect(listFooter({ loading: false, rows: 5000, limit: 5000, truncated: true })).toBe('ceiling');
    expect(listFooter({ loading: true, rows: 50, limit: 50, truncated: true })).toBe('loading-more');
    expect(listFooter({ loading: false, rows: 20, limit: 50, truncated: false })).toBe('none');
  });
});

describe('feature list rows (#851)', () => {
  it('uses the title field, then falls back when it is empty', () => {
    expect(rowTitle({ titleField: 'name' }, { name: 'Elm Park' })).toBe('Elm Park');
    expect(rowTitle({ titleField: 'name' }, { name: '  ' })).toBeNull();
    expect(rowTitle({ titleField: 'id' }, { id: 7 })).toBe('7');
  });

  it('evaluates a title expression, and a broken one falls back to the field', () => {
    expect(
      rowTitle(
        { titleExpression: "concat({{name}}, ' (', {{status}}, ')')", titleField: 'name' },
        { name: 'Elm Park', status: 'open' },
      ),
    ).toBe('Elm Park (open)');
    expect(
      rowTitle({ titleExpression: 'nope(', titleField: 'name' }, { name: 'Elm Park' }),
    ).toBe('Elm Park');
  });

  it('reads the second line from its field', () => {
    expect(rowSubtitle({ subtitleField: 'status' }, { status: 'open' })).toBe('open');
    expect(rowSubtitle({}, { status: 'open' })).toBeNull();
  });
});

describe('feature list zoom (#851)', () => {
  it('finds the bounds of points, lines and polygons', () => {
    expect(geometryBbox({ type: 'Point', coordinates: [1, 2] })).toEqual([1, 2, 1, 2]);
    expect(
      geometryBbox({ type: 'LineString', coordinates: [[0, 0], [3, 4]] }),
    ).toEqual([0, 0, 3, 4]);
    expect(
      geometryBbox({
        type: 'Polygon',
        coordinates: [[[0, 0], [2, 0], [2, 1], [0, 0]]],
      }),
    ).toEqual([0, 0, 2, 1]);
    expect(geometryBbox(null)).toBeNull();
  });

  it('gives a point a box to fly to and leaves a big shape alone', () => {
    const [w, s, e, n] = zoomBox([1, 2, 1, 2]);
    expect(e - w).toBeGreaterThan(0);
    expect(n - s).toBeGreaterThan(0);
    expect(zoomBox([0, 0, 1, 1])).toEqual([0, 0, 1, 1]);
  });
});
