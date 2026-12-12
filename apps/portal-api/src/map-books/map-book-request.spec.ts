// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  MapBookInputError,
  MapBookTooMuchError,
  mapBookMaxPages,
  parseMapBookRequest,
  planMapBook,
} from './map-book-request.js';

const MAP = '11111111-1111-4111-8111-111111111111';
const LAYER = '22222222-2222-4222-8222-222222222222';

/** A box about 5 km by 3 km near Charlottesville. */
const AREA = [
  [
    [
      [-78.5, 38.04],
      [-78.44, 38.04],
      [-78.44, 38.01],
      [-78.5, 38.01],
      [-78.5, 38.04],
    ],
  ],
];

const base = {
  title: 'Sampling sites',
  mapId: MAP,
  scaleUnits: 400,
  source: { kind: 'area', polygons: AREA },
};

describe('parseMapBookRequest', () => {
  it('fills in the defaults', () => {
    const r = parseMapBookRequest(base);
    expect(r.paper).toEqual({ size: 'letter', orientation: 'landscape' });
    expect(r.system).toBe('imperial');
    expect(r.overlap).toBe(0.1);
    expect(r.adjacentLabels).toBe(true);
    expect(r.index).toBeNull();
    expect(r.exclude).toEqual([]);
  });

  it.each([
    ['no title', { ...base, title: '  ' }, /title is required/],
    ['not an object', 'x', /as an object/],
    ['a map that is not an id', { ...base, mapId: 'nope' }, /must be an id/],
    ['a scale that is not listed', { ...base, scaleUnits: 123 }, /scaleUnits must be one of/],
    [
      'a metric scale on imperial',
      { ...base, system: 'metric', scaleUnits: 400 },
      /scaleUnits must be one of/,
    ],
    ['unknown paper', { ...base, paper: { size: 'poster' } }, /paper\.size/],
    ['overlap too big', { ...base, overlap: 0.9 }, /overlap/],
    ['no source', { ...base, source: undefined }, /Say what the book covers/],
    [
      'a source kind that does not exist',
      { ...base, source: { kind: 'strip' } },
      /area, features or strips/,
    ],
    [
      'an area with no polygons',
      { ...base, source: { kind: 'area', polygons: [] } },
      /at least one polygon/,
    ],
    [
      'a point past the poles',
      {
        ...base,
        source: {
          kind: 'area',
          polygons: [
            [
              [
                [0, 0],
                [1, 0],
                [1, 95],
                [0, 0],
              ],
            ],
          ],
        },
      },
      /longitude and latitude/,
    ],
    [
      'a ring with too few points',
      {
        ...base,
        source: {
          kind: 'area',
          polygons: [
            [
              [
                [0, 0],
                [1, 1],
              ],
            ],
          ],
        },
      },
      /at least 4 points/,
    ],
    ['a long subtitle', { ...base, cover: { subtitle: 'x'.repeat(300) } }, /subtitle is too long/],
    ['an index with no layers', { ...base, index: { layers: [] } }, /at least one layer/],
    [
      'an index layer twice',
      {
        ...base,
        index: {
          layers: [
            { itemId: LAYER, layerKey: 'a', field: 'n' },
            { itemId: LAYER, layerKey: 'a', field: 'm' },
          ],
        },
      },
      /only once/,
    ],
    [
      'an index layer with no field',
      { ...base, index: { layers: [{ itemId: LAYER, layerKey: 'a' }] } },
      /field is required/,
    ],
  ])('refuses %s', (_name, body, message) => {
    expect(() => parseMapBookRequest(body)).toThrow(MapBookInputError);
    expect(() => parseMapBookRequest(body)).toThrow(message);
  });

  it('keeps a language the portal has and prints English for anything else', () => {
    expect(parseMapBookRequest({ ...base, locale: 'pt-BR' }).locale).toBe('pt-BR');
    expect(parseMapBookRequest({ ...base, locale: 'de' }).locale).toBe('de');
    expect(parseMapBookRequest({ ...base, locale: 'xx' }).locale).toBe('en');
    expect(parseMapBookRequest(base).locale).toBe('en');
  });

  it('refuses a boundary with too many vertices', () => {
    const ring = Array.from({ length: 100_001 }, (_, i) => [i / 1e6, 0]);
    const body = { ...base, source: { kind: 'area', polygons: [[ring, ring, ring]] } };
    expect(() => parseMapBookRequest(body)).toThrow(/too detailed/);
  });

  it('accepts an index of several layers and keeps one field each', () => {
    const r = parseMapBookRequest({
      ...base,
      index: {
        layout: 'per-layer',
        layers: [
          { itemId: LAYER, layerKey: 'a', field: 'Point ID' },
          { itemId: LAYER, layerKey: 'b', field: 'Well' },
        ],
      },
    });
    expect(r.index?.layers.map((l) => l.field)).toEqual(['Point ID', 'Well']);
  });
});

describe('planMapBook: area', () => {
  it('numbers pages row by row and says the scale in words', () => {
    const plan = planMapBook(parseMapBookRequest(base));
    expect(plan.scaleLabel).toBe('1 inch = 400 ft');
    expect(plan.scaleDen).toBe(4800);
    expect(plan.pages.length).toBeGreaterThan(4);
    expect(plan.pages.map((p) => p.page)).toEqual(plan.pages.map((_, i) => i + 1));
    expect(plan.pages[0]!.id).toBe('r0c0');
    expect(plan.warnings).toEqual({});
  });

  it('leaves out the pages that were clicked off', () => {
    const all = planMapBook(parseMapBookRequest(base));
    const less = planMapBook(parseMapBookRequest({ ...base, exclude: ['r0c0'] }));
    expect(less.pages).toHaveLength(all.pages.length - 1);
    expect(less.pages.find((p) => p.id === 'r0c0')).toBeUndefined();
  });

  it('says how many pages it would be when over the cap, and makes none', () => {
    const big = { ...base, scaleUnits: 100, source: { kind: 'area', polygons: AREA } };
    const req = parseMapBookRequest(big);
    expect(() => planMapBook(req, 20)).toThrow(/pages and a book can have up to 20/);
  });

  it('refuses an area where no page falls', () => {
    const req = parseMapBookRequest({
      ...base,
      source: { kind: 'area', polygons: AREA },
      exclude: planMapBook(parseMapBookRequest(base)).pages.map((p) => p.id),
    });
    expect(() => planMapBook(req)).toThrow(/No pages fall/);
  });

  it('turns an area the grid cannot take into a plain message', () => {
    const req = parseMapBookRequest({
      ...base,
      source: {
        kind: 'area',
        polygons: [
          [
            [
              [0, 85],
              [1, 85],
              [1, 86],
              [0, 86],
              [0, 85],
            ],
          ],
        ],
      },
    });
    expect(() => planMapBook(req)).toThrow(/polar/);
  });

  it('warns when the scale drifts across a page', () => {
    const req = parseMapBookRequest({
      ...base,
      system: 'metric',
      scaleUnits: 1000,
      source: {
        kind: 'area',
        polygons: [
          [
            [
              [-90, 60],
              [-86, 60],
              [-86, 61],
              [-90, 61],
              [-90, 60],
            ],
          ],
        ],
      },
    });
    const plan = planMapBook(req);
    expect(plan.warnings.scaleDriftPercent).toBeGreaterThan(0.25);
  });
});

describe('planMapBook: features', () => {
  const items = [
    { id: 'a', label: 'MP-10', bbox: [-78.49, 38.02, -78.488, 38.022] },
    { id: 'b', label: 'MP-2', bbox: [-78.47, 38.02, -78.468, 38.022] },
    { id: 'p', label: 'Point', bbox: [-78.46, 38.03, -78.46, 38.03] },
  ];
  const feat = { ...base, source: { kind: 'features', items } };

  it('makes one page per feature in natural name order', () => {
    const plan = planMapBook(parseMapBookRequest(feat));
    expect(plan.pages.map((p) => p.label)).toEqual(['MP-2', 'MP-10', 'Point']);
    expect(plan.pages.every((p) => p.bearing === 0)).toBe(true);
  });

  it('counts the features that cannot have a page', () => {
    const req = parseMapBookRequest({
      ...base,
      source: {
        kind: 'features',
        items: [
          ...items,
          { id: 'pole', label: 'Pole', bbox: [0, 89, 1, 90] },
          { id: 'huge', label: 'Huge', bbox: [-100, 10, -70, 50] },
        ],
      },
    });
    const plan = planMapBook(req);
    expect(plan.pages).toHaveLength(3);
    expect(plan.warnings.skipped).toEqual({ polar: 1, 'too-big': 1 });
  });

  it('refuses a book where nothing can have a page', () => {
    const req = parseMapBookRequest({
      ...base,
      source: { kind: 'features', items: [{ id: 'pole', label: 'Pole', bbox: [0, 89, 1, 90] }] },
    });
    expect(() => planMapBook(req)).toThrow(/None of those features/);
  });

  it('refuses a feature list with a repeated id or a bad box', () => {
    expect(() =>
      parseMapBookRequest({ ...base, source: { kind: 'features', items: [items[0], items[0]] } }),
    ).toThrow(/appears twice/);
    expect(() =>
      parseMapBookRequest({
        ...base,
        source: { kind: 'features', items: [{ id: 'x', bbox: [1, 2] }] },
      }),
    ).toThrow(/bounding box/);
  });

  it('refuses more pages than the cap', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      id: `f${i}`,
      label: `F${i}`,
      bbox: [-78.5 + i * 0.001, 38, -78.5 + i * 0.001, 38],
    }));
    const req = parseMapBookRequest({ ...base, source: { kind: 'features', items: many } });
    expect(() => planMapBook(req, 10)).toThrow(/30 pages and a book can have up to 10/);
  });
});

describe('planMapBook: strips', () => {
  /** A line about 12 km long running east and a little north. */
  const line = Array.from({ length: 13 }, (_, i) => [-78.6 + i * 0.012, 38.0 + i * 0.002]);
  const strips = (extra: Record<string, unknown> = {}) =>
    parseMapBookRequest({
      ...base,
      source: { kind: 'strips', lines: [{ name: 'Line A', coordinates: line }], ...extra },
    });

  it('cuts pages along the line, west end first, rotated with the line', () => {
    const plan = planMapBook(strips());
    expect(plan.pages.length).toBeGreaterThan(2);
    expect(plan.pages.map((p) => p.page)).toEqual(plan.pages.map((_, i) => i + 1));
    expect(plan.pages[0]!.center[0]).toBeLessThan(plan.pages[1]!.center[0]);
    // The line runs a little north of east, so north is turned off the top of the page.
    expect(plan.pages[0]!.bearing).not.toBe(0);
    expect(plan.pages[0]!.ring).toHaveLength(5);
    expect(plan.pages[0]!.neighbours).toEqual({ e: 2 });
    expect(plan.pages[1]!.neighbours).toEqual({ w: 1, e: 3 });
    expect(plan.scaleLabel).toBe('1 inch = 400 ft');
    expect(plan.pages[0]!.label).toBe('Line A');
  });

  it('reverses and runs down the page when asked', () => {
    const fwd = planMapBook(strips());
    const rev = planMapBook(strips({ reverse: true }));
    expect(rev.pages[0]!.center[0]).toBeGreaterThan(fwd.pages[0]!.center[0]);
    const down = planMapBook(strips({ direction: 'down' }));
    expect(down.pages[1]!.neighbours).toEqual({ n: 1, s: 3 });
  });

  it('labels each of several lines and numbers the pages on', () => {
    const two = parseMapBookRequest({
      ...base,
      source: {
        kind: 'strips',
        lines: [
          { name: 'North', coordinates: line },
          { name: 'South', coordinates: line.map(([x, y]) => [x, y! - 0.1]) },
        ],
      },
    });
    const plan = planMapBook(two);
    const labels = [...new Set(plan.pages.map((p) => p.label))];
    expect(labels).toEqual(['Line 1 of 2: North', 'Line 2 of 2: South']);
    expect(plan.pages.map((p) => p.page)).toEqual(plan.pages.map((_, i) => i + 1));
  });

  it('says how many pages when over the cap', () => {
    expect(() => planMapBook(strips(), 2)).toThrow(/more than 2 pages and a book can have up to 2/);
  });

  it('stops with too much to preview when planning runs out of time', () => {
    expect(() => planMapBook(strips(), undefined, -1)).toThrow(MapBookTooMuchError);
  });

  it('refuses lines with too many points', () => {
    const big = Array.from({ length: 20_001 }, (_, i) => [-78 + i * 1e-6, 38]);
    expect(() =>
      parseMapBookRequest({ ...base, source: { kind: 'strips', lines: [{ coordinates: big }] } }),
    ).toThrow(/too detailed/);
  });

  it('refuses bad input in plain words', () => {
    expect(() => parseMapBookRequest({ ...base, source: { kind: 'strips', lines: [] } })).toThrow(
      MapBookInputError,
    );
    expect(() => strips({ direction: 'sideways' })).toThrow(/across or down/);
    expect(() =>
      parseMapBookRequest({
        ...base,
        source: { kind: 'strips', lines: [{ coordinates: [[0, 0]] }, { coordinates: 5 }] },
      }),
    ).toThrow(MapBookInputError);
    expect(() =>
      planMapBook(
        parseMapBookRequest({
          ...base,
          source: { kind: 'strips', lines: [{ coordinates: [[-78, 38]] }] },
        }),
      ),
    ).toThrow(/too short/);
  });
});

describe('mapBookMaxPages', () => {
  it('is 250 unless the operator sets a sensible number', () => {
    expect(mapBookMaxPages({})).toBe(250);
    expect(mapBookMaxPages({ MAP_BOOK_MAX_PAGES: '400' } as never)).toBe(400);
    expect(mapBookMaxPages({ MAP_BOOK_MAX_PAGES: '0' } as never)).toBe(250);
    expect(mapBookMaxPages({ MAP_BOOK_MAX_PAGES: '99999' } as never)).toBe(250);
    expect(mapBookMaxPages({ MAP_BOOK_MAX_PAGES: 'lots' } as never)).toBe(250);
  });
});
