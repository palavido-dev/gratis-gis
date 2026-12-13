// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  AreaExpiredError,
  DISTANCE_PRESETS,
  initialUnits,
  measureOpFor,
  percentOfArea,
  pickedAreaGeometry,
  profileUnitSystem,
  rememberUnits,
  screenCsv,
  applyLayerSettings,
  initialSelections,
  formatTotal,
  usableBreakdowns,
  figuresFor,
  figureValue,
  figureCount,
  fetchAggregateBatched,
  screenLayer,
  screenLayers,
  toMeters,
  type ScreenLayer,
} from './whats-here';
import { SQM_PER_ACRE } from './measure';

const landCover: ScreenLayer = {
  mapLayerId: 'm1',
  title: 'Land Cover',
  itemId: '11111111-1111-1111-1111-111111111111',
  layerKey: 'landcover',
  geometry: 'polygon',
  categoryFields: [{ name: 'CLASS', label: 'Class' }],
  numberFields: [
    { name: 'POP', label: 'Population' },
    { name: 'UNITS', label: 'Units' },
  ],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('whats-here units and shares', () => {
  it('converts distances to meters', () => {
    expect(toMeters(500, 'feet')).toBeCloseTo(152.4, 6);
    expect(toMeters(0.25, 'miles')).toBeCloseTo(402.336, 6);
    expect(toMeters(2, 'kilometers')).toBe(2000);
  });

  it('measures area for polygons, length for lines, nothing for points', () => {
    expect(measureOpFor('polygon')).toBe('area');
    expect(measureOpFor('line')).toBe('length');
    expect(measureOpFor('point')).toBeNull();
    expect(measureOpFor(null)).toBeNull();
  });

  it('gives a percent of the area for polygons only, capped at 100', () => {
    expect(percentOfArea(50, 200, 'polygon')).toBe(25);
    expect(percentOfArea(300, 200, 'polygon')).toBe(100);
    expect(percentOfArea(50, 200, 'line')).toBeNull();
    expect(percentOfArea(50, 0, 'polygon')).toBeNull();
  });

  it('sends one picked shape as is and several as a collection', () => {
    const a: GeoJSON.Point = { type: 'Point', coordinates: [0, 0] };
    expect(pickedAreaGeometry([])).toBeNull();
    expect(pickedAreaGeometry([a])).toBe(a);
    expect(pickedAreaGeometry([a, a])).toEqual({
      type: 'GeometryCollection',
      geometries: [a, a],
    });
  });
});

describe('screenLayer', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('asks for count and area with the area id, and sorts a breakdown by area', async () => {
    const urls: string[] = [];
    global.fetch = jest.fn(async (url: RequestInfo | URL) => {
      const u = String(url);
      urls.push(u);
      if (u.includes('groupBy=')) {
        return jsonResponse({
          truncated: false,
          groups: [
            { key: { CLASS: 'Urban' }, values: { count: 5, area: 100 } },
            { key: { CLASS: 'Crop' }, values: { count: 2, area: 900 } },
          ],
        });
      }
      return jsonResponse({ truncated: false, groups: [{ key: {}, values: { count: 7, area: 1000 } }] });
    }) as typeof fetch;

    const out = await screenLayer({
      layer: landCover,
      areaId: '0123456789abcdef0123456789abcdef',
      breakdownField: 'CLASS',
    });
    expect(out.total).toEqual({ value: null, count: 7, measure: 1000 });
    expect(out.breakdown!.rows.map((r) => r.value)).toEqual(['Crop', 'Urban']);
    const totals = new URL(urls.find((u) => !u.includes('groupBy='))!, 'http://x');
    expect(totals.searchParams.getAll('agg')).toEqual(['count', 'area']);
    expect(totals.searchParams.get('area')).toBe('0123456789abcdef0123456789abcdef');
  });

  it('turns a 410 into AreaExpiredError so the caller can register again', async () => {
    global.fetch = jest.fn(async () =>
      jsonResponse({ message: 'This area has expired. Pick it again.' }, 410),
    ) as typeof fetch;
    await expect(
      screenLayer({ layer: landCover, areaId: '0123456789abcdef0123456789abcdef' }),
    ).rejects.toBeInstanceOf(AreaExpiredError);
  });
});

describe('screenLayer sums', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('adds up the picked number fields and drops names not on the layer', async () => {
    const urls: string[] = [];
    global.fetch = jest.fn(async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return jsonResponse({
        truncated: false,
        groups: [{ key: {}, values: { count: 2, area: 10, 'sum:POP': 1500 } }],
      });
    }) as typeof fetch;
    const out = await screenLayer({
      layer: landCover,
      areaId: '0123456789abcdef0123456789abcdef',
      sumFields: ['POP', 'NOT_A_FIELD'],
    });
    expect(new URL(urls[0]!, 'http://x').searchParams.getAll('agg')).toEqual([
      'count',
      'area',
      'sum:POP',
    ]);
    expect(out.sumFields).toEqual(['POP']);
    expect(out.total.sums).toEqual({ POP: 1500 });
  });
});

describe('screenCsv sums', () => {
  it('adds a column per added-up field', () => {
    const csv = screenCsv({
      area: { squareMeters: SQM_PER_ACRE, distanceMeters: 0 },
      layers: [
        {
          layer: landCover,
          screen: { total: { value: null, count: 2, measure: 10, sums: { POP: 1500.5 } }, sumFields: ['POP'] },
        },
      ],
      areaUnit: 'acres',
      lengthUnit: 'feet',
      areaPerUnit: SQM_PER_ACRE,
      headers: {
        layer: 'Layer',
        category: 'Category',
        count: 'Count',
        area: 'Area',
        length: 'Length',
        percent: 'Percent of area',
        sum: (label) => `Total ${label}`,
      },
    });
    const [head, row] = csv.slice(1).split('\r\n');
    expect(head!.endsWith(',Total Population')).toBe(true);
    expect(row!.endsWith(',1500.5')).toBe(true);
  });

  it('can add one trailing column saying what the area is, such as a travel time', () => {
    const csv = screenCsv({
      area: { squareMeters: SQM_PER_ACRE, distanceMeters: 0 },
      layers: [{ layer: landCover, screen: { total: { value: null, count: 2, measure: 10, sums: {} } } }],
      areaUnit: 'acres',
      lengthUnit: 'feet',
      areaPerUnit: SQM_PER_ACRE,
      headers: {
        layer: 'Layer',
        category: 'Category',
        count: 'Count',
        area: 'Area',
        length: 'Length',
        percent: 'Percent of area',
        sum: (label) => `Total ${label}`,
      },
      context: { header: 'Area is', value: 'Driving 10 minutes from 1 Main St (estimate)' },
    });
    const [head, row] = csv.slice(1).split('\r\n');
    expect(head!.endsWith(',Area is')).toBe(true);
    expect(row!.endsWith(',Driving 10 minutes from 1 Main St (estimate)')).toBe(true);
  });
});

describe('screenCsv', () => {
  it('writes layers and their breakdowns in the units on screen', () => {
    const csv = screenCsv({
      area: { squareMeters: 2 * SQM_PER_ACRE, distanceMeters: 0 },
      layers: [
        {
          layer: landCover,
          screen: {
            total: { value: null, count: 3, measure: SQM_PER_ACRE },
            breakdown: {
              field: 'CLASS',
              truncated: false,
              rows: [{ value: '=cmd|calc', count: 1, measure: SQM_PER_ACRE }],
            },
          },
        },
      ],
      areaUnit: 'acres',
      lengthUnit: 'feet',
      areaPerUnit: SQM_PER_ACRE,
      headers: {
        layer: 'Layer',
        category: 'Category',
        count: 'Count',
        area: 'Area',
        length: 'Length',
        percent: 'Percent of area',
        sum: (label) => `Total ${label}`,
      },
    });
    expect(csv.startsWith('\uFEFF')).toBe(true);
    const lines = csv.slice(1).trim().split('\r\n');
    expect(lines[0]).toBe('Layer,Category,Count,Area (acres),Length (feet),Percent of area');
    expect(lines[1]).toBe('Land Cover,,3,1,,50');
    // A value that a spreadsheet would run as a formula stays text.
    expect(lines[2]).toBe(`Land Cover,"'=cmd|calc",1,1,,50`);
  });
});

describe('screen units', () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
      },
    };
  });
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  it('follows the profile system, and the locale when nothing is saved', () => {
    expect(profileUnitSystem('en-US')).toBe('imperial');
    expect(profileUnitSystem('en')).toBe('imperial');
    expect(profileUnitSystem('pt-BR')).toBe('metric');
    expect(profileUnitSystem('de')).toBe('metric');
    store.set('gg-profile-units', 'metric');
    expect(profileUnitSystem('en-US')).toBe('metric');
    store.set('gg-profile-units', 'imperial');
    expect(profileUnitSystem('pt-BR')).toBe('imperial');
    store.set('gg-profile-units', 'metric');
    expect(initialUnits({ system: 'metric' })).toEqual({
      areaUnit: 'hectares',
      lengthUnit: 'meters',
    });
  });

  it('takes the author default over the system, and the user choice over both', () => {
    expect(
      initialUnits({ system: 'imperial', author: { areaUnit: 'square-miles' } }),
    ).toEqual({ areaUnit: 'square-miles', lengthUnit: 'feet' });
    rememberUnits({ areaUnit: 'hectares', lengthUnit: 'kilometers' });
    expect(
      initialUnits({ system: 'imperial', author: { areaUnit: 'square-miles' } }),
    ).toEqual({ areaUnit: 'hectares', lengthUnit: 'kilometers' });
  });

  it('ignores a stored unit it does not know', () => {
    store.set('gg-whats-here-units', JSON.stringify({ areaUnit: 'furlongs', lengthUnit: 'miles' }));
    expect(initialUnits({ system: 'imperial' })).toEqual({ areaUnit: 'acres', lengthUnit: 'miles' });
  });

  it('works with no storage at all', () => {
    delete (globalThis as { window?: unknown }).window;
    expect(initialUnits({ system: 'metric' })).toEqual({ areaUnit: 'hectares', lengthUnit: 'meters' });
  });

  it('offers metric distances to metric users', () => {
    expect(DISTANCE_PRESETS.metric.map((p) => p.meters)).toEqual([0, 25, 100, 500, 1000]);
  });
});

describe('the author totals (#858)', () => {
  const layer = (id: string) => ({
    ...landCover,
    mapLayerId: id,
    numberFields: [
      { name: 'POP', label: 'Population' },
      { name: 'HH', label: 'Households' },
    ],
  });
  const settings = [
    {
      mapLayerId: 'a',
      fields: [
        { name: 'POP', label: 'Residents', format: { prefix: 'R$ ', decimals: 1 } },
        { name: 'HH' },
      ],
      detailBy: 'CLASS',
    },
    { mapLayerId: 'b', hidden: true },
  ];

  it('hides layers, renames totals and attaches formats', () => {
    const out = applyLayerSettings([layer('a'), layer('b'), layer('c')], settings);
    expect(out.map((l) => l.mapLayerId)).toEqual(['a', 'c']);
    expect(out[0]!.numberFields[0]!.label).toBe('Residents');
    expect(out[0]!.numberFields[1]!.label).toBe('Households');
    expect(out[0]!.numberFormats).toEqual({ POP: { prefix: 'R$ ', decimals: 1 } });
    expect(out[1]!.numberFormats).toBeUndefined();
  });

  it('opens on the author totals and detail field', () => {
    expect(initialSelections(settings)).toEqual({
      sums: { a: ['POP', 'HH'] },
      breakdowns: { a: 'CLASS' },
      parts: {},
      amounts: {},
    });
    expect(initialSelections(undefined)).toEqual({ sums: {}, breakdowns: {}, parts: {}, amounts: {} });
  });

  it('drops a Detail by field the layer no longer has', () => {
    const layers = [{ mapLayerId: 'a', categoryFields: [{ name: 'CLASS', label: 'Class' }] }];
    expect(usableBreakdowns({ a: 'CLASS', b: 'X' }, layers)).toEqual({ a: 'CLASS', b: 'X' });
    expect(usableBreakdowns({ a: 'GONE' }, layers)).toEqual({});
  });

  it('keeps the fields of a two field Detail by that the layer still has', () => {
    const layers = [
      {
        mapLayerId: 'a',
        categoryFields: [
          { name: 'NAME', label: 'Name' },
          { name: 'ADDRESS', label: 'Address' },
        ],
      },
    ];
    expect(usableBreakdowns({ a: 'NAME,ADDRESS' }, layers)).toEqual({ a: 'NAME,ADDRESS' });
    expect(usableBreakdowns({ a: 'NAME,GONE' }, layers)).toEqual({ a: 'NAME' });
    expect(usableBreakdowns({ a: 'GONE,ALSO' }, layers)).toEqual({});
  });

  it('prints a formatted total in the panel, and plain numbers with the unit in the header in the spreadsheet', () => {
    const [l] = applyLayerSettings([layer('a')], settings);
    const fmt = l!.numberFormats!.POP;
    expect(formatTotal(1500.25, fmt, 'en-US')).toBe('R$ 1,500.3');
    expect(formatTotal(null, fmt, 'en-US')).toBe('–');
    const csv = screenCsv({
      area: { squareMeters: SQM_PER_ACRE, distanceMeters: 0 },
      layers: [
        {
          layer: l!,
          screen: { total: { value: null, count: 1, measure: 1, sums: { POP: 1500.25, HH: 3 } }, sumFields: ['POP', 'HH'] },
        },
      ],
      areaUnit: 'acres',
      lengthUnit: 'feet',
      areaPerUnit: SQM_PER_ACRE,
      headers: {
        layer: 'Layer', category: 'Category', count: 'Count', area: 'Area', length: 'Length',
        percent: 'Percent', sum: (x) => `Total ${x}`,
      },
    });
    const [head, row] = csv.slice(1).split('\r\n');
    expect(head!.endsWith(',Total Residents (R$),Total Households')).toBe(true);
    expect(row!.endsWith(',1500.25,3')).toBe(true);
  });
});

describe('screenCsv area headline (#860)', () => {
  const base = {
    lengthUnit: 'feet' as const,
    headers: {
      layer: 'Layer',
      category: 'Category',
      count: 'Count',
      area: 'Area',
      length: 'Length',
      percent: 'Percent',
      sum: (l: string) => l,
      areaLabel: 'Area (readable)',
      areaExact: 'Exact area (m²)',
    },
  };
  const layer = {
    layer: landCover,
    screen: { total: { value: null, count: 3, measure: SQM_PER_ACRE } },
  };
  it('keeps the header on line 1 and adds the area to each row in pt-BR', () => {
    const csv = screenCsv({
      ...base,
      layers: [layer],
      area: { squareMeters: 1_840_880.8, distanceMeters: 0 },
      areaUnit: 'hectares',
      areaPerUnit: 10_000,
      headline: { locale: 'pt-BR', system: 'metric' },
    });
    const [head, row] = csv.slice(1).split('\r\n');
    expect(head!.startsWith('Layer,')).toBe(true);
    expect(head!.endsWith(',Area (readable),Exact area (m²)')).toBe(true);
    expect(row!.endsWith(',"1,84 km²",1840880.8')).toBe(true);
  });
  it('uses square miles for an imperial en-US reader', () => {
    const csv = screenCsv({
      ...base,
      layers: [layer],
      area: { squareMeters: 1_840_880.8, distanceMeters: 0 },
      areaUnit: 'acres',
      areaPerUnit: SQM_PER_ACRE,
      headline: { locale: 'en-US', system: 'imperial' },
    });
    expect(csv.slice(1).split('\r\n')[1]!.endsWith(',0.71 mi²,1840880.8')).toBe(true);
  });
});

describe('averages, minimum and maximum (#853)', () => {
  const layer = {
    ...landCover,
    mapLayerId: 'a',
    numberFields: [
      { name: 'PRICE', label: 'Price' },
      { name: 'UNITS', label: 'Units' },
    ],
  };
  const settings = [
    {
      mapLayerId: 'a',
      fields: [{ name: 'PRICE', stats: ['average', 'total', 'max'] as const, weightBy: 'UNITS' }],
    },
  ];

  it('lists figures in a fixed order, weighting only the average', () => {
    const [l] = applyLayerSettings([layer], settings as never);
    expect(figuresFor(l!, ['PRICE', 'UNITS']).map((f) => f.key)).toEqual([
      'sum:PRICE',
      'wavg:PRICE:UNITS',
      'max:PRICE',
      'sum:UNITS',
    ]);
  });

  it('ignores a weight that is not a number field on the layer', () => {
    const [l] = applyLayerSettings(
      [layer],
      [{ mapLayerId: 'a', fields: [{ name: 'PRICE', stats: ['average'], weightBy: 'NOPE' }] }],
    );
    expect(figuresFor(l!, ['PRICE']).map((f) => f.key)).toEqual(['avg:PRICE']);
  });

  it('leaves a saved app with no stats on its totals alone', () => {
    const [l] = applyLayerSettings([layer], [{ mapLayerId: 'a', fields: [{ name: 'PRICE' }] }]);
    expect(figuresFor(l!, ['PRICE']).map((f) => f.key)).toEqual(['sum:PRICE']);
  });

  it('reads a value and the "n of m" count from a row', () => {
    const [l] = applyLayerSettings([layer], settings as never);
    const avg = figuresFor(l!, ['PRICE']).find((f) => f.stat === 'average')!;
    const row = { value: null, count: 16, measure: null, figures: { [avg.key]: 200, 'n:PRICE': 14 } };
    expect(figureValue(row, avg)).toBe(200);
    expect(figureCount(row, avg)).toBe(14);
    expect(figureCount(row, figuresFor(l!, ['PRICE'])[0]!)).toBeNull();
  });

  it('writes each figure as its own spreadsheet column with the count behind an average', () => {
    const [l] = applyLayerSettings([layer], settings as never);
    const csv = screenCsv({
      area: { squareMeters: SQM_PER_ACRE, distanceMeters: 0 },
      layers: [
        {
          layer: l!,
          screen: {
            total: {
              value: null,
              count: 16,
              measure: 1,
              sums: { PRICE: 3000 },
              figures: { 'sum:PRICE': 3000, 'wavg:PRICE:UNITS': 187.5, 'max:PRICE': 400, 'n:PRICE': 14 },
            },
            sumFields: ['PRICE'],
          },
        },
      ],
      areaUnit: 'acres',
      lengthUnit: 'feet',
      areaPerUnit: SQM_PER_ACRE,
      headers: {
        layer: 'Layer', category: 'Category', count: 'Count', area: 'Area', length: 'Length',
        percent: 'Percent', sum: (x) => `Total ${x}`,
        stat: (st, x, w) => `${st} ${x}${w ? ` by ${w}` : ''}`,
        valuesOf: (x) => `With a value ${x}`,
      },
    });
    const [head, row] = csv.slice(1).split('\r\n');
    expect(head!.endsWith(',Total Price,average Price by Units,With a value Price,max Price')).toBe(true);
    expect(row!.endsWith(',3000,187.5,14,400')).toBe(true);
  });
});

describe('fetchAggregateBatched (#853)', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('keeps every request to eight figures and joins the answers by group', async () => {
    const asked: string[][] = [];
    global.fetch = jest.fn(async (url: string) => {
      const aggs = new URL(url, 'http://x').searchParams.getAll('agg');
      asked.push(aggs);
      const values = Object.fromEntries(aggs.map((a, i) => [a, i]));
      return new Response(
        JSON.stringify({ groups: [{ key: {}, values }, ], truncated: false }),
        { status: 200 },
      );
    }) as never;
    const aggs = [
      { op: 'count' as const },
      ...Array.from({ length: 16 }, (_, i) => ({ op: 'sum' as const, field: `F${i}` })),
    ];
    const out = await fetchAggregateBatched({ itemId: 'i', layerId: 'l', aggs });
    expect(asked.length).toBe(3);
    for (const a of asked) {
      expect(a.length).toBeLessThanOrEqual(8);
      expect(a[0]).toBe('count');
    }
    expect(Object.keys(out.groups[0]!.values)).toHaveLength(17);
  });
});

describe('count only the part inside (#862)', () => {
  const poly = {
    ...landCover,
    mapLayerId: 'a',
    geometry: 'polygon' as const,
    numberFields: [
      { name: 'POP', label: 'Population' },
      { name: 'DENS', label: 'Density' },
    ],
  };

  it('scales only the fields marked as amounts, and area-weights a rate average', () => {
    const [l] = applyLayerSettings(
      [poly],
      [{ mapLayerId: 'a', fields: [{ name: 'POP' }, { name: 'DENS', stats: ['average'] }] }],
    );
    const inside = { part: 'inside' as const, amounts: ['POP'] };
    expect(figuresFor(l!, ['POP', 'DENS'], inside).map((f) => f.key)).toEqual([
      'sumInside:POP',
      'avgInside:DENS',
    ]);
    // Counting whole features is today's behaviour.
    expect(figuresFor(l!, ['POP', 'DENS'], { part: 'whole', amounts: ['POP'] }).map((f) => f.key)).toEqual([
      'sum:POP',
      'avg:DENS',
    ]);
  });

  it('never scales a rate total, and leaves points and lines alone', () => {
    const inside = { part: 'inside' as const, amounts: [] };
    expect(figuresFor(poly, ['DENS'], inside).map((f) => f.key)).toEqual(['sum:DENS']);
    const point = { ...poly, geometry: 'point' as const };
    expect(
      figuresFor(point, ['POP'], { part: 'inside', amounts: ['POP'] }).map((f) => f.key),
    ).toEqual(['sum:POP']);
  });

  it('reads the part-inside settings the author chose', () => {
    expect(
      initialSelections([
        { mapLayerId: 'a', countPart: 'inside', fields: [{ name: 'POP', amount: true }, { name: 'DENS' }] },
      ]),
    ).toEqual({
      sums: { a: ['POP', 'DENS'] },
      breakdowns: {},
      parts: { a: 'inside' },
      amounts: { a: ['POP'] },
    });
  });

  it('writes how amounts were counted and the share inside to the spreadsheet', () => {
    const csv = screenCsv({
      area: { squareMeters: SQM_PER_ACRE, distanceMeters: 0 },
      layers: [
        {
          layer: poly,
          screen: {
            part: 'inside',
            amounts: ['POP'],
            sumFields: ['POP'],
            total: {
              value: null,
              count: 2,
              measure: 62,
              wholeMeasure: 100,
              figures: { 'sumInside:POP': 620 },
            },
          },
        },
      ],
      areaUnit: 'acres',
      lengthUnit: 'feet',
      areaPerUnit: 1,
      headers: {
        layer: 'Layer', category: 'Category', count: 'Count', area: 'Area', length: 'Length',
        percent: 'Percent', sum: (x) => `Total ${x}`,
        method: 'Counted', insideShare: 'Inside %', methodWhole: 'Whole', methodInside: 'Part inside',
      },
    });
    const [head, row] = csv.slice(1).split('\r\n');
    expect(head!.endsWith(',Total Population,Counted,Inside %')).toBe(true);
    expect(row!.endsWith(',620,Part inside,62')).toBe(true);
  });
});

describe('screenLayers, one combined request for every layer', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });
  const layer = (id: string, key: string) => ({
    ...landCover,
    mapLayerId: id,
    layerKey: key,
    numberFields: [{ name: 'POP', label: 'Population' }],
  });

  it('sends every layer and breakdown in one POST and reads each answer in order', async () => {
    const bodies: Array<{ areaId: string; requests: Array<{ layerKey: string; aggs: string[]; groupBy?: string }> }> = [];
    global.fetch = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      return new Response(
        JSON.stringify({
          results: body.requests.map((r: { layerKey: string; groupBy?: string }) =>
            r.layerKey === 'gone'
              ? { ok: false, status: 404, message: 'Not found.' }
              : {
                  ok: true,
                  truncated: false,
                  groups: r.groupBy
                    ? [{ key: { CLASS: 'Crop' }, values: { count: 2, area: 20 } }]
                    : [{ key: {}, values: { count: 5, area: 50 } }],
                },
          ),
        }),
        { status: 200 },
      );
    }) as never;

    const out = await screenLayers(
      [
        { layer: layer('a', 'one'), breakdownField: 'CLASS' },
        { layer: layer('b', 'gone') },
        { layer: layer('c', 'three') },
      ],
      'f'.repeat(32),
    );
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(bodies[0]!.areaId).toBe('f'.repeat(32));
    expect(bodies[0]!.requests.map((r) => `${r.layerKey}${r.groupBy ? '/' + r.groupBy : ''}`)).toEqual([
      'one',
      'one/CLASS',
      'gone',
      'three',
    ]);
    expect(out[0]).toMatchObject({ total: { count: 5, measure: 50 }, breakdown: { rows: [{ value: 'Crop', count: 2 }] } });
    // One unreadable layer is its own error and leaves the others alone.
    expect(out[1]).toBeInstanceOf(Error);
    expect(out[2]).toMatchObject({ total: { count: 5 } });
  });

  it('cuts a layer with many figures into entries of at most eight and joins them', async () => {
    const sizes: number[] = [];
    global.fetch = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      sizes.push(...body.requests.map((r: { aggs: string[] }) => r.aggs.length));
      return new Response(
        JSON.stringify({
          results: body.requests.map((r: { aggs: string[] }) => ({
            ok: true,
            truncated: false,
            groups: [{ key: {}, values: Object.fromEntries(r.aggs.map((a) => [a, 1])) }],
          })),
        }),
        { status: 200 },
      );
    }) as never;
    const many = {
      ...landCover,
      numberFields: Array.from({ length: 8 }, (_, i) => ({ name: `F${i}`, label: `F${i}` })),
    };
    await screenLayers(
      [{ layer: many, sumFields: many.numberFields.map((f) => f.name) }],
      'a'.repeat(32),
    );
    expect(sizes.every((n) => n <= 8)).toBe(true);
    expect(sizes.length).toBeGreaterThan(1);
  });

  it('raises AreaExpiredError when the area has gone, so the panel registers it again', async () => {
    global.fetch = jest.fn(
      async () => new Response(JSON.stringify({ message: 'This area has expired.' }), { status: 410 }),
    ) as never;
    await expect(screenLayers([{ layer: layer('a', 'one') }], 'a'.repeat(32))).rejects.toBeInstanceOf(
      AreaExpiredError,
    );
  });
});
